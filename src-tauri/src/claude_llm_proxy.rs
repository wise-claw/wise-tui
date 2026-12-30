//! 执行环境 → LLM API 本地 HTTP 代理：转发上游并捕获请求/响应供前端展示。

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_LENGTH, HOST};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

pub const CLAUDE_LLM_PROXY_RECORD_EVENT: &str = "claude-llm-proxy-record";
pub const CLAUDE_LLM_PROXY_COUNT_EVENT: &str = "claude-llm-proxy-count";

const DEFAULT_UPSTREAM: &str = "https://api.anthropic.com";
const CONFIG_SETTINGS_KEY: &str = "claude_llm_proxy_config";
const MAX_RECORDS: usize = 200;
const MAX_BODY_CAPTURE: usize = 512 * 1024;
const READ_BUF: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLlmProxyCountPayload {
    pub execution_engine: String,
    pub record_count: usize,
}

#[derive(Default)]
struct EngineProxyState {
    proxy: Mutex<Option<Arc<ProxyInner>>>,
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    config: Mutex<ClaudeLlmProxyPersisted>,
    /// 按窗口 label 记录当前打开了流量记录面板的引用计数。
    /// 仅向引用计数 > 0 的窗口推送完整抓包 body，其余窗口只收极小的 count 事件。
    record_stream_windows: Mutex<HashMap<String, usize>>,
}

static CLAUDE: OnceLock<EngineProxyState> = OnceLock::new();
static CODEX: OnceLock<EngineProxyState> = OnceLock::new();

fn engine_key(engine: Option<&str>) -> Result<&'static str, String> {
    match engine.unwrap_or("claude") {
        "claude" => Ok("claude"),
        "codex" | "codex-rpc" => Ok("codex"),
        other => Err(format!("当前执行环境 {other} 暂未接入 LLM 流量代理")),
    }
}

fn engine_state(engine: &str) -> &'static EngineProxyState {
    if engine == "codex" {
        CODEX.get_or_init(Default::default)
    } else {
        CLAUDE.get_or_init(Default::default)
    }
}

fn proxy_cell(engine: &str) -> &'static Mutex<Option<Arc<ProxyInner>>> {
    &engine_state(engine).proxy
}

fn listener_task_cell(
    engine: &str,
) -> &'static Mutex<Option<tauri::async_runtime::JoinHandle<()>>> {
    &engine_state(engine).task
}

fn persisted_config_cell(engine: &str) -> &'static Mutex<ClaudeLlmProxyPersisted> {
    &engine_state(engine).config
}

fn set_window_record_stream_in_map(
    map: &mut HashMap<String, usize>,
    window_label: &str,
    active: bool,
) {
    let label = window_label.trim();
    if label.is_empty() {
        return;
    }
    if active {
        *map.entry(label.to_string()).or_insert(0) += 1;
    } else if let Some(count) = map.get_mut(label) {
        if *count <= 1 {
            map.remove(label);
        } else {
            *count -= 1;
        }
    }
}

fn set_window_record_stream(engine: &str, window_label: &str, active: bool) {
    let mut map = engine_state(engine)
        .record_stream_windows
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    set_window_record_stream_in_map(&mut map, window_label, active);
}

fn active_record_stream_windows(engine: &str) -> Vec<String> {
    let map = engine_state(engine)
        .record_stream_windows
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.iter()
        .filter(|(_, count)| **count > 0)
        .map(|(label, _)| label.clone())
        .collect()
}

pub(crate) fn forget_window_records_stream(window_label: &str) {
    let label = window_label.trim();
    if label.is_empty() {
        return;
    }
    for cell in [&CLAUDE, &CODEX] {
        if let Some(state) = cell.get() {
            state
                .record_stream_windows
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(label);
        }
    }
}

fn config_settings_key(engine: &str) -> &str {
    if engine == "codex" {
        "codex_llm_proxy_config"
    } else {
        CONFIG_SETTINGS_KEY
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeLlmProxyPersisted {
    #[serde(default)]
    listening: bool,
    #[serde(default)]
    upstream: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLlmProxyConfigView {
    /// 用户是否开启监听（持久化）
    pub listening: bool,
    /// 用户配置的上游 base URL（持久化）
    pub upstream: String,
    /// 本地监听进程是否在运行
    pub running: bool,
    pub port: Option<u16>,
    pub local_proxy_url: Option<String>,
    pub record_count: usize,
    /// 上游为空时，从 Claude settings 推断的默认值（供 UI 占位）
    pub suggested_upstream: String,
    pub configured_upstream: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLlmProxyRecord {
    #[serde(default)]
    pub execution_engine: String,
    pub id: String,
    pub timestamp_ms: i64,
    pub method: String,
    pub path: String,
    /// 实际转发到的完整 URL（便于区分 `/` 探测与 `/v1/messages` 等 API）
    pub upstream_url: String,
    pub status_code: Option<u16>,
    pub request_body_preview: String,
    pub response_body_preview: String,
    pub request_bytes: u64,
    pub response_bytes: u64,
    pub duration_ms: u64,
    /// 上游 RTT：发出请求至收到 HTTP 响应头（毫秒）。
    #[serde(default)]
    pub rtt_ms: Option<u64>,
    /// 上游响应 body 首字节到达代理（毫秒）。
    #[serde(default)]
    pub first_byte_ms: Option<u64>,
    /// 流式 SSE 中首个模型输出 token（text/thinking delta）到达延迟（毫秒）。
    #[serde(default)]
    pub ttft_ms: Option<u64>,
    pub is_streaming: bool,
    pub request_truncated: bool,
    pub response_truncated: bool,
    pub upstream: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLlmProxyStatus {
    pub listening: bool,
    pub running: bool,
    pub port: Option<u16>,
    pub upstream: String,
    pub record_count: usize,
    pub local_proxy_url: Option<String>,
    pub suggested_upstream: String,
    pub configured_upstream: Option<String>,
}

/// 内存驻留压缩记录：请求/响应体预览经 zstd 压缩后通常缩小 80–90%，
/// 将 200 条 × 1MB 峰值内存从 ~200MB/引擎压降至 ~20–30MB，对外接口完全一致。
struct StoredProxyRecord {
    meta: ClaudeLlmProxyRecord,
    request_body_zstd: Vec<u8>,
    response_body_zstd: Vec<u8>,
}

fn compress_preview_zstd(text: &str) -> Vec<u8> {
    if text.is_empty() {
        return Vec::new();
    }
    use std::io::Write;
    let Ok(mut encoder) = zstd::stream::write::Encoder::new(Vec::new(), 1) else {
        return text.as_bytes().to_vec();
    };
    if encoder.write_all(text.as_bytes()).is_err() {
        return text.as_bytes().to_vec();
    }
    encoder
        .finish()
        .unwrap_or_else(|_| text.as_bytes().to_vec())
}

fn decompress_preview_zstd(compressed: &[u8]) -> String {
    if compressed.is_empty() {
        return String::new();
    }
    use std::io::Read;
    let Ok(decoder) = zstd::stream::read::Decoder::new(compressed) else {
        return String::from_utf8_lossy(compressed).into_owned();
    };
    let mut limited = decoder.take((MAX_BODY_CAPTURE.saturating_add(4096)) as u64);
    let mut out = Vec::new();
    match limited.read_to_end(&mut out) {
        Ok(_) => String::from_utf8_lossy(&out).into_owned(),
        Err(_) => String::from_utf8_lossy(compressed).into_owned(),
    }
}

impl StoredProxyRecord {
    fn from_record(mut record: ClaudeLlmProxyRecord) -> Self {
        let req = std::mem::take(&mut record.request_body_preview);
        let resp = std::mem::take(&mut record.response_body_preview);
        Self {
            meta: record,
            request_body_zstd: compress_preview_zstd(&req),
            response_body_zstd: compress_preview_zstd(&resp),
        }
    }

    fn to_record(&self) -> ClaudeLlmProxyRecord {
        let mut rec = self.meta.clone();
        rec.request_body_preview = decompress_preview_zstd(&self.request_body_zstd);
        rec.response_body_preview = decompress_preview_zstd(&self.response_body_zstd);
        rec
    }
}

struct ProxyInner {
    engine: String,
    port: u16,
    upstream: Mutex<String>,
    records: Mutex<VecDeque<StoredProxyRecord>>,
    client: reqwest::Client,
}

fn find_headers_body_split(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn header_value<'a>(headers: &'a str, key: &str) -> Option<&'a str> {
    let lk = key.to_ascii_lowercase();
    for line in headers.lines() {
        let line = line.trim();
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        if k.trim().to_ascii_lowercase() == lk {
            return Some(v.trim());
        }
    }
    None
}

fn parse_content_length(headers: &str) -> Option<usize> {
    header_value(headers, "content-length")?.parse().ok()
}

fn is_chunked(headers: &str) -> bool {
    header_value(headers, "transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false)
}

fn read_claude_env_from_settings(path: &Path, key: &str) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("env")?
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn is_local_proxy_base_url(url: &str) -> bool {
    let t = url.trim().to_ascii_lowercase();
    t.starts_with("http://127.0.0.1:")
        || t.starts_with("http://localhost:")
        || t.starts_with("http://[::1]:")
}

fn codex_provider_config(config: &str) -> (String, Option<String>) {
    let doc = config.parse::<toml_edit::DocumentMut>().unwrap_or_default();
    let provider = doc
        .get("model_provider")
        .and_then(|v| v.as_str())
        .unwrap_or("openai")
        .to_string();
    let base = doc
        .get("model_providers")
        .and_then(|v| v.get(&provider))
        .and_then(|v| v.get("base_url"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    (provider, base)
}

fn resolve_upstream_base(engine: &str, project_path: Option<&str>) -> String {
    if engine == "codex" {
        let envelope = crate::codex_config_dir::read_codex_profile_envelope();
        let (_, base) = codex_provider_config(&envelope.config);
        return base
            .or_else(|| {
                std::env::var("OPENAI_BASE_URL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or_else(|| {
                if envelope
                    .auth
                    .get("tokens")
                    .and_then(|t| t.get("access_token"))
                    .and_then(|v| v.as_str())
                    .is_some()
                {
                    "https://chatgpt.com/backend-api/codex".into()
                } else {
                    "https://api.openai.com/v1".into()
                }
            });
    }
    if let Ok(v) = std::env::var("ANTHROPIC_BASE_URL") {
        let t = v.trim();
        if !t.is_empty() && !is_local_proxy_base_url(t) {
            return t.to_string();
        }
    }
    let user_settings = crate::claude_config_dir::user_claude_dir().join("settings.json");
    if let Some(v) = read_claude_env_from_settings(&user_settings, "ANTHROPIC_BASE_URL") {
        return v;
    }
    if let Some(pp) = project_path.map(str::trim).filter(|s| !s.is_empty()) {
        let project_settings = PathBuf::from(pp).join(".claude").join("settings.json");
        if let Some(v) = read_claude_env_from_settings(&project_settings, "ANTHROPIC_BASE_URL") {
            return v;
        }
    }
    DEFAULT_UPSTREAM.to_string()
}

fn normalize_upstream_base(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn effective_upstream(
    engine: &str,
    persisted: &ClaudeLlmProxyPersisted,
    project_path: Option<&str>,
) -> String {
    let custom = normalize_upstream_base(&persisted.upstream);
    if !custom.is_empty() {
        return custom;
    }
    normalize_upstream_base(&resolve_upstream_base(engine, project_path))
}

/// 本地 FCC / OpenCode 等旁路抓包地址：切换模型档案时不改写用户显式配置的上游。
fn should_sync_llm_proxy_upstream_on_model_change(persisted_upstream: &str) -> bool {
    let current = normalize_upstream_base(persisted_upstream);
    if current.is_empty() {
        return true;
    }
    !crate::claude_config_dir::is_local_fcc_proxy_base_url(&current)
}

/// Claude 模型档案切换后，将 LLM 代理上游对齐到新的 `ANTHROPIC_BASE_URL`（监听中则重启代理）。
pub(crate) fn sync_upstream_on_claude_model_change(
    app: &AppHandle,
    db: &crate::wise_db::WiseDb,
    project_path: Option<&str>,
) {
    let engine = "claude";
    let persisted = persisted_config_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if !should_sync_llm_proxy_upstream_on_model_change(&persisted.upstream) {
        return;
    }

    let new_upstream = normalize_upstream_base(&resolve_upstream_base(engine, project_path));
    if new_upstream.is_empty() {
        return;
    }

    let current = normalize_upstream_base(&persisted.upstream);
    let running_upstream = proxy_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|inner| {
            inner
                .upstream
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        });
    let running_stale = running_upstream
        .as_ref()
        .map(|u| normalize_upstream_base(u) != new_upstream)
        .unwrap_or(false);

    if current == new_upstream && !running_stale {
        return;
    }

    let updated = ClaudeLlmProxyPersisted {
        listening: persisted.listening,
        upstream: new_upstream.clone(),
    };
    *persisted_config_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = updated.clone();
    if let Err(e) = save_persisted_to_db(db, engine, &updated) {
        eprintln!("claude llm proxy upstream sync save failed: {e}");
    }

    if updated.listening {
        if let Err(e) = start_proxy_listener(app, engine, new_upstream) {
            eprintln!("claude llm proxy upstream sync restart failed: {e}");
        }
    }
}

fn load_persisted_from_db(db: &crate::wise_db::WiseDb, engine: &str) -> ClaudeLlmProxyPersisted {
    let Ok(Some(raw)) = db.get_setting(config_settings_key(engine)) else {
        return ClaudeLlmProxyPersisted::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_persisted_to_db(
    db: &crate::wise_db::WiseDb,
    engine: &str,
    cfg: &ClaudeLlmProxyPersisted,
) -> Result<(), String> {
    let raw = serde_json::to_string(cfg).map_err(|e| e.to_string())?;
    db.set_setting(config_settings_key(engine), &raw)
}

fn build_config_view(
    _app: &AppHandle,
    engine: &str,
    project_path: Option<&str>,
) -> ClaudeLlmProxyConfigView {
    let persisted = persisted_config_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let suggested = resolve_upstream_base(engine, project_path);
    let cell = proxy_cell(engine).lock().unwrap_or_else(|e| e.into_inner());
    if let Some(inner) = cell.as_ref() {
        let count = inner
            .records
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        let upstream = inner
            .upstream
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let port = inner.port;
        return ClaudeLlmProxyConfigView {
            listening: persisted.listening,
            upstream: if persisted.upstream.trim().is_empty() {
                upstream.clone()
            } else {
                persisted.upstream.clone()
            },
            running: true,
            port: Some(port),
            local_proxy_url: Some(format!("http://127.0.0.1:{port}")),
            record_count: count,
            suggested_upstream: suggested,
            configured_upstream: (!persisted.upstream.is_empty()).then_some(persisted.upstream),
        };
    }
    let upstream_display = effective_upstream(engine, &persisted, project_path);
    ClaudeLlmProxyConfigView {
        listening: persisted.listening,
        upstream: if persisted.upstream.trim().is_empty() {
            upstream_display.clone()
        } else {
            persisted.upstream.clone()
        },
        running: false,
        port: None,
        local_proxy_url: None,
        record_count: 0,
        suggested_upstream: suggested,
        configured_upstream: (!persisted.upstream.is_empty()).then_some(persisted.upstream),
    }
}

fn stop_proxy_listener(engine: &str) {
    if let Some(handle) = listener_task_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
    {
        handle.abort();
    }
    *proxy_cell(engine).lock().unwrap_or_else(|e| e.into_inner()) = None;
}

fn start_proxy_listener(
    app: &AppHandle,
    engine: &str,
    upstream: String,
) -> Result<Arc<ProxyInner>, String> {
    stop_proxy_listener(engine);

    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    drop(listener);

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())?;

    let inner = Arc::new(ProxyInner {
        engine: engine.to_string(),
        port,
        upstream: Mutex::new(upstream),
        records: Mutex::new(VecDeque::new()),
        client,
    });

    let app_clone = app.clone();
    let inner_c = inner.clone();
    let handle = tauri::async_runtime::spawn(run_proxy_listener(app_clone, inner_c));
    *listener_task_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(handle);
    *proxy_cell(engine).lock().unwrap_or_else(|e| e.into_inner()) = Some(inner.clone());
    Ok(inner)
}

fn build_upstream_url(upstream: &str, path: &str) -> Result<String, String> {
    let base = upstream.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("upstream 为空".into());
    }
    let path = path.trim();
    let path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    let path = if base.ends_with("/v1") && path.starts_with("/v1/") {
        &path[3..]
    } else {
        path.as_str()
    };
    Ok(format!("{base}{path}"))
}

fn looks_like_gzip(raw: &[u8]) -> bool {
    raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b
}

/// 预览文本：优先 UTF-8；若仍为 gzip 魔数则尝试解压（reqwest 未解压时的兜底）。
fn decode_preview_bytes(raw: &[u8]) -> Vec<u8> {
    if !looks_like_gzip(raw) {
        return raw.to_vec();
    }
    use std::io::Read;
    let dec = flate2::read::GzDecoder::new(raw);
    let mut limited = dec.take((MAX_BODY_CAPTURE + 1) as u64);
    let mut out = Vec::new();
    if limited.read_to_end(&mut out).is_ok() && !out.is_empty() {
        return out;
    }
    raw.to_vec()
}

fn preview_body(raw: &[u8], truncated: &mut bool) -> String {
    let decoded = decode_preview_bytes(raw);
    if decoded.len() > MAX_BODY_CAPTURE {
        *truncated = true;
        String::from_utf8_lossy(&decoded[..MAX_BODY_CAPTURE]).into_owned()
    } else {
        String::from_utf8_lossy(&decoded).into_owned()
    }
}

fn push_record(inner: &ProxyInner, app: &AppHandle, record: ClaudeLlmProxyRecord) {
    let stream_targets = active_record_stream_windows(&inner.engine);
    if !stream_targets.is_empty() {
        for label in stream_targets {
            if app.get_window(&label).is_some() {
                let _ = app.emit_to(&label, CLAUDE_LLM_PROXY_RECORD_EVENT, &record);
            }
        }
    }
    let stored = StoredProxyRecord::from_record(record);
    let record_count = {
        let mut q = inner.records.lock().unwrap_or_else(|e| e.into_inner());
        q.push_front(stored);
        while q.len() > MAX_RECORDS {
            q.pop_back();
        }
        q.len()
    };
    // 仅广播极小的 recordCount 增量给全部主工作区窗口，避免未打开流量面板的窗口持有完整抓包记录。
    crate::main_window::emit_to_main_workspace_windows(
        app,
        CLAUDE_LLM_PROXY_COUNT_EVENT,
        ClaudeLlmProxyCountPayload {
            execution_engine: inner.engine.clone(),
            record_count,
        },
    );
}

fn parse_request_line(first_line: &str) -> Option<(Method, String)> {
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?;
    let target = parts.next()?.to_string();
    let _ = parts.next()?;
    let method = Method::from_bytes(method.as_bytes()).ok()?;
    Some((method, target))
}

/// 从请求行 target（可能是 `/v1/messages` 或绝对 URL）提取用于展示的路径。
fn request_target_display_path(request_target: &str) -> String {
    let t = request_target.trim();
    if t.starts_with("http://") || t.starts_with("https://") {
        if let Ok(url) = reqwest::Url::parse(t) {
            let mut out = url.path().to_string();
            if out.is_empty() {
                out = "/".to_string();
            }
            if let Some(q) = url.query() {
                out.push('?');
                out.push_str(q);
            }
            return out;
        }
    }
    t.to_string()
}

/// 根路径连通性探测（HEAD/GET/OPTIONS `/`），不是 Anthropic Messages API。
fn is_proxy_noise_request(method: &Method, request_target: &str) -> bool {
    let path = request_target_display_path(request_target);
    let path_only = path
        .split('?')
        .next()
        .unwrap_or(path.as_str())
        .trim_end_matches('/');
    let is_root = path_only.is_empty() || path_only == "/";
    if !is_root {
        return false;
    }
    matches!(method.as_str(), "HEAD" | "GET" | "OPTIONS" | "TRACE")
}

fn resolve_forward_url(inner: &ProxyInner, request_target: &str) -> Result<String, String> {
    let t = request_target.trim();
    if t.starts_with("http://") || t.starts_with("https://") {
        return Ok(t.to_string());
    }
    let upstream = inner
        .upstream
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    build_upstream_url(&upstream, t)
}

fn header_block_to_map(headers: &str) -> HeaderMap {
    let mut map = HeaderMap::new();
    for line in headers.lines().skip(1) {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let name = k.trim();
        let value = v.trim();
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("transfer-encoding")
            || name.eq_ignore_ascii_case("keep-alive")
            || name.eq_ignore_ascii_case("proxy-connection")
        {
            continue;
        }
        if let (Ok(n), Ok(val)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            map.insert(n, val);
        }
    }
    map
}

const PROXY_SOCKET_READ_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_PROXY_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;

async fn read_http_message(
    socket: &mut tokio::net::TcpStream,
    initial: &[u8],
) -> Result<(String, Vec<u8>), String> {
    let mut all = initial.to_vec();
    let mut buf = vec![0u8; READ_BUF];
    let split = find_headers_body_split(&all).ok_or_else(|| "无效 HTTP 头".to_string())?;
    let headers = String::from_utf8_lossy(&all[..split]).into_owned();
    let body_start = split + 4;

    if is_chunked(&headers) {
        while find_headers_body_split(&all).is_some() {
            let body = &all[body_start..];
            if body.ends_with(b"\r\n0\r\n\r\n") || body.ends_with(b"\r\n0\r\n") {
                break;
            }
            if body.len() > MAX_PROXY_REQUEST_BODY_BYTES {
                return Err("chunked 请求体超过上限".to_string());
            }
            let n = tokio::time::timeout(PROXY_SOCKET_READ_TIMEOUT, socket.read(&mut buf))
                .await
                .map_err(|_| "读取 chunked body 超时".to_string())?
                .map_err(|e| format!("读取 chunked body 失败: {e}"))?;
            if n == 0 {
                break;
            }
            all.extend_from_slice(&buf[..n]);
        }
        return Ok((headers, all[body_start..].to_vec()));
    }

    let cl = parse_content_length(&headers).unwrap_or(0);
    if cl > MAX_PROXY_REQUEST_BODY_BYTES {
        return Err("请求体超过上限".to_string());
    }
    while all.len() < body_start + cl {
        let n = tokio::time::timeout(PROXY_SOCKET_READ_TIMEOUT, socket.read(&mut buf))
            .await
            .map_err(|_| "读取 body 超时".to_string())?
            .map_err(|e| format!("读取 body 失败: {e}"))?;
        if n == 0 {
            break;
        }
        all.extend_from_slice(&buf[..n]);
    }
    let end = (body_start + cl).min(all.len());
    Ok((headers, all[body_start..end].to_vec()))
}

fn http_reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        n if (200..300).contains(&n) => "OK",
        n if (400..500).contains(&n) => "Client Error",
        n if (500..600).contains(&n) => "Server Error",
        _ => "Unknown",
    }
}

fn should_skip_proxy_response_header(name: &HeaderName) -> bool {
    let n = name.as_str();
    name == HOST
        || name == CONTENT_LENGTH
        || n.eq_ignore_ascii_case("transfer-encoding")
        || n.eq_ignore_ascii_case("connection")
        || n.eq_ignore_ascii_case("keep-alive")
        || n.eq_ignore_ascii_case("proxy-connection")
}

/// 手写 HTTP/1.1 响应头；`content_length` 为 `None` 时表示流式/未知长度（不写 Content-Length）。
fn write_http_response_head(
    status: u16,
    headers: &HeaderMap,
    content_length: Option<usize>,
) -> String {
    let mut out = format!(
        "HTTP/1.1 {} {}\r\nConnection: close\r\n",
        status,
        http_reason_phrase(status)
    );
    for (k, v) in headers.iter() {
        if should_skip_proxy_response_header(k) {
            continue;
        }
        if let Ok(s) = v.to_str() {
            out.push_str(&format!("{k}: {s}\r\n"));
        }
    }
    if let Some(len) = content_length {
        out.push_str(&format!("Content-Length: {len}\r\n"));
    }
    out.push_str("\r\n");
    out
}

fn http_response_prefix(status: u16, headers: &HeaderMap, body_len: usize) -> Vec<u8> {
    write_http_response_head(status, headers, Some(body_len)).into_bytes()
}

fn sse_capture_has_first_token(capture: &[u8]) -> bool {
    let s = String::from_utf8_lossy(capture);
    if s.contains("response.output_text.delta")
        || s.contains("response.reasoning_summary_text.delta")
    {
        return true;
    }
    if s.contains("text_delta") {
        return true;
    }
    if s.contains("thinking_delta") {
        return true;
    }
    if s.contains("content_block_delta") && (s.contains("\"text\"") || s.contains("thinking")) {
        return true;
    }
    // OpenAI 兼容流
    if s.contains(r#""delta":{"content""#) || s.contains(r#""delta": {"content""#) {
        return true;
    }
    // 兼容网关：thinking 块 type 命名差异
    if s.contains(r#""type":"thinking""#) || s.contains(r#""type": "thinking""#) {
        return true;
    }
    // message_delta 携带可见 text
    if s.contains("message_delta") && s.contains("\"text\"") {
        return true;
    }
    // text 内容块开始（早于首个 text_delta）
    if s.contains("content_block_start")
        && (s.contains(r#""type":"text""#) || s.contains(r#""type": "text""#))
    {
        return true;
    }
    // 部分国产模型 reasoning 字段
    if s.contains("reasoning_content") || s.contains("reasoning_delta") {
        return true;
    }
    false
}

async fn handle_proxy_connection(
    mut socket: tokio::net::TcpStream,
    inner: Arc<ProxyInner>,
    app: AppHandle,
) {
    let mut buf = vec![0u8; READ_BUF];
    let n = match tokio::time::timeout(PROXY_SOCKET_READ_TIMEOUT, socket.read(&mut buf)).await {
        Ok(Ok(0)) | Ok(Err(_)) | Err(_) => return,
        Ok(Ok(n)) => n,
    };
    let (headers, body) = match read_http_message(&mut socket, &buf[..n]).await {
        Ok(v) => v,
        Err(e) => {
            let msg = format!(r#"{{"error":"{}"}}"#, e.replace('"', "\\\""));
            let resp = http_response_prefix(400, &HeaderMap::new(), msg.len());
            let _ = socket.write_all(&resp).await;
            let _ = socket.write_all(msg.as_bytes()).await;
            return;
        }
    };

    // 计时从请求体读完后开始，不含本地 socket 收包；duration = 上游往返 + 整段流式传输。
    let started = Instant::now();

    let first_line = headers.lines().next().unwrap_or_default();
    let Some((method, path)) = parse_request_line(first_line) else {
        let body = br#"{"error":"bad request line"}"#;
        let resp = http_response_prefix(400, &HeaderMap::new(), body.len());
        let _ = socket.write_all(&resp).await;
        let _ = socket.write_all(body).await;
        return;
    };

    let upstream_url = match resolve_forward_url(&inner, &path) {
        Ok(u) => u,
        Err(e) => {
            let msg = format!(r#"{{"error":"{}"}}"#, e.replace('"', "\\\""));
            let resp = http_response_prefix(502, &HeaderMap::new(), msg.len());
            let _ = socket.write_all(&resp).await;
            let _ = socket.write_all(msg.as_bytes()).await;
            return;
        }
    };

    let header_map = header_block_to_map(&headers);
    let is_streaming_req = header_value(&headers, "accept")
        .map(|v| v.contains("text/event-stream"))
        .unwrap_or(false)
        || body
            .windows(b"\"stream\":true".len())
            .any(|w| w == b"\"stream\":true");

    let mut req_truncated = false;
    let request_preview = preview_body(&body, &mut req_truncated);
    let request_bytes = body.len() as u64;
    let display_path = request_target_display_path(&path);
    let skip_record = is_proxy_noise_request(&method, &path);

    // 先完成预览与长度统计，再将 body 直接 move 进上游请求，消除最高 32MB 请求体的整块克隆。
    let mut req = inner.client.request(method.clone(), &upstream_url);
    req = req.headers(header_map);
    if !body.is_empty() {
        req = req.body(body);
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            let rtt_ms = Some(started.elapsed().as_millis() as u64);
            if !skip_record {
                let record = ClaudeLlmProxyRecord {
                    execution_engine: inner.engine.clone(),
                    id: Uuid::new_v4().to_string(),
                    timestamp_ms: chrono::Utc::now().timestamp_millis(),
                    method: method.to_string(),
                    path: display_path.clone(),
                    upstream_url: upstream_url.clone(),
                    status_code: None,
                    request_body_preview: request_preview,
                    response_body_preview: format!("upstream error: {e}"),
                    request_bytes,
                    response_bytes: 0,
                    duration_ms: started.elapsed().as_millis() as u64,
                    rtt_ms,
                    first_byte_ms: None,
                    ttft_ms: None,
                    is_streaming: is_streaming_req,
                    request_truncated: req_truncated,
                    response_truncated: false,
                    upstream: inner
                        .upstream
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone(),
                };
                push_record(&inner, &app, record);
            }
            let msg = format!(r#"{{"error":"{}"}}"#, e.to_string().replace('"', "\\\""));
            let resp = http_response_prefix(502, &HeaderMap::new(), msg.len());
            let _ = socket.write_all(&resp).await;
            let _ = socket.write_all(msg.as_bytes()).await;
            return;
        }
    };

    let rtt_ms = Some(started.elapsed().as_millis() as u64);

    let upstream_label = inner
        .upstream
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();

    let status = resp.status().as_u16();
    let resp_headers = resp.headers().clone();
    let is_streaming_resp = resp_headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.contains("text/event-stream"))
        .unwrap_or(false)
        || is_streaming_req;

    let mut capture: Vec<u8> = Vec::new();
    let mut resp_truncated = false;
    let mut total_response_bytes: u64 = 0;
    let mut stream = resp.bytes_stream();
    let mut status_line_written = false;
    let mut first_byte_ms: Option<u64> = None;
    let mut ttft_ms: Option<u64> = None;
    let mut sse_scan_offset: usize = 0;
    const SSE_SCAN_OVERLAP_BYTES: usize = 64;

    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                if !status_line_written {
                    let msg = format!(r#"{{"error":"{}"}}"#, e.to_string().replace('"', "\\\""));
                    let resp = http_response_prefix(502, &HeaderMap::new(), msg.len());
                    let _ = socket.write_all(&resp).await;
                    let _ = socket.write_all(msg.as_bytes()).await;
                }
                break;
            }
        };
        if first_byte_ms.is_none() {
            first_byte_ms = Some(started.elapsed().as_millis() as u64);
        }
        if capture.len() < MAX_BODY_CAPTURE {
            let remain = MAX_BODY_CAPTURE - capture.len();
            let take = chunk.len().min(remain);
            capture.extend_from_slice(&chunk[..take]);
            if chunk.len() > remain {
                resp_truncated = true;
            }
        } else {
            resp_truncated = true;
        }
        if ttft_ms.is_none() && is_streaming_resp {
            // 增量滑动窗口扫描（仅扫描新到达部分 + 64B 跨块重叠），避免每 chunk 从头全量扫描 capture。
            let scan_start = sse_scan_offset.saturating_sub(SSE_SCAN_OVERLAP_BYTES);
            let slice_to_scan = if scan_start < capture.len() {
                &capture[scan_start..]
            } else {
                &chunk[..]
            };
            if sse_capture_has_first_token(slice_to_scan) {
                ttft_ms = Some(started.elapsed().as_millis() as u64);
            }
            sse_scan_offset = capture.len();
        }
        total_response_bytes += chunk.len() as u64;

        if !status_line_written {
            // 流式：先写头，再逐块写 body（reqwest 已解码 chunked，勿转发 Transfer-Encoding）
            let prefix = write_http_response_head(status, &resp_headers, None);
            let _ = socket.write_all(prefix.as_bytes()).await;
            status_line_written = true;
        }
        if let Err(_) = socket.write_all(&chunk).await {
            break;
        }
    }

    if !status_line_written {
        let head = write_http_response_head(status, &resp_headers, Some(capture.len()));
        let _ = socket.write_all(head.as_bytes()).await;
        if !capture.is_empty() {
            let _ = socket.write_all(&capture).await;
        }
    }

    let response_preview = preview_body(&capture, &mut resp_truncated);

    if !skip_record {
        let record = ClaudeLlmProxyRecord {
            execution_engine: inner.engine.clone(),
            id: Uuid::new_v4().to_string(),
            timestamp_ms: chrono::Utc::now().timestamp_millis(),
            method: method.to_string(),
            path: display_path,
            upstream_url: upstream_url.clone(),
            status_code: Some(status),
            request_body_preview: request_preview,
            response_body_preview: response_preview,
            request_bytes,
            response_bytes: total_response_bytes,
            duration_ms: started.elapsed().as_millis() as u64,
            rtt_ms,
            first_byte_ms,
            ttft_ms,
            is_streaming: is_streaming_resp,
            request_truncated: req_truncated,
            response_truncated: resp_truncated,
            upstream: upstream_label,
        };
        push_record(&inner, &app, record);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::Method;

    #[test]
    fn environment_keys_preserve_legacy_and_reject_unsupported_engines() {
        assert_eq!(engine_key(None).unwrap(), "claude");
        assert_eq!(engine_key(Some("codex-rpc")).unwrap(), "codex");
        assert!(engine_key(Some("cursor")).is_err());
        assert!(!std::ptr::eq(engine_state("claude"), engine_state("codex")));
    }

    #[test]
    fn record_stream_refcounts_per_window_and_cleans_up() {
        let mut map = HashMap::new();
        set_window_record_stream_in_map(&mut map, "main", true);
        set_window_record_stream_in_map(&mut map, "main", true);
        set_window_record_stream_in_map(&mut map, "main-dock-1", true);
        assert_eq!(map.get("main"), Some(&2));
        assert_eq!(map.get("main-dock-1"), Some(&1));

        set_window_record_stream_in_map(&mut map, "main", false);
        assert_eq!(map.get("main"), Some(&1));
        set_window_record_stream_in_map(&mut map, "main", false);
        assert!(!map.contains_key("main"));

        set_window_record_stream_in_map(&mut map, "main-dock-1", false);
        assert!(map.is_empty());

        // Safe when decrementing an unknown window
        set_window_record_stream_in_map(&mut map, "missing", false);
        assert!(map.is_empty());
    }

    #[test]
    fn forget_window_records_stream_removes_window_entry() {
        set_window_record_stream("claude", "test-forget-win", true);
        set_window_record_stream("codex", "test-forget-win", true);
        assert!(active_record_stream_windows("claude").contains(&"test-forget-win".to_string()));
        assert!(active_record_stream_windows("codex").contains(&"test-forget-win".to_string()));

        forget_window_records_stream("test-forget-win");
        assert!(!active_record_stream_windows("claude").contains(&"test-forget-win".to_string()));
        assert!(!active_record_stream_windows("codex").contains(&"test-forget-win".to_string()));
    }

    #[test]
    fn configurations_are_persisted_independently_without_losing_claude_settings() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            [],
        )
        .unwrap();
        let db = crate::wise_db::WiseDb(Mutex::new(conn));
        let claude = ClaudeLlmProxyPersisted {
            listening: true,
            upstream: "https://claude.example".into(),
        };
        let codex = ClaudeLlmProxyPersisted {
            listening: false,
            upstream: "https://codex.example/v1".into(),
        };
        save_persisted_to_db(&db, "claude", &claude).unwrap();
        save_persisted_to_db(&db, "codex", &codex).unwrap();
        assert!(load_persisted_from_db(&db, "claude").listening);
        assert_eq!(
            load_persisted_from_db(&db, "claude").upstream,
            claude.upstream
        );
        assert!(!load_persisted_from_db(&db, "codex").listening);
        assert_eq!(
            load_persisted_from_db(&db, "codex").upstream,
            codex.upstream
        );
    }

    #[test]
    fn codex_uses_only_the_selected_provider() {
        let config = r#"model_provider = "company.api"
[model_providers."company.api"]
base_url = "https://company.example/api/v1"
[model_providers.other]
base_url = "https://other.example/v1"
"#;
        assert_eq!(
            codex_provider_config(config),
            (
                "company.api".into(),
                Some("https://company.example/api/v1".into())
            )
        );
        assert_eq!(codex_provider_config(""), ("openai".into(), None));
    }

    #[test]
    fn codex_capture_provider_preserves_auth_and_keeps_secrets_out_of_arguments() {
        let config = r#"model_provider = "company.api"
[model_providers."company.api"]
name = "Company"
base_url = "https://company.example/v1"
env_key = "COMPANY_API_KEY"
wire_api = "responses"
[model_providers."company.api".http_headers]
Authorization = "Bearer test-secret"
[model_providers."company.api".env_http_headers]
X-Tenant = "TENANT_ID"
"#;
        let (args, env) = codex_proxy_overrides(config, "http://127.0.0.1:1234");
        let override_doc = args.join("\n").parse::<toml_edit::DocumentMut>().unwrap();
        assert_eq!(
            override_doc["model_provider"].as_str(),
            Some("wise_llm_capture")
        );
        let provider = &override_doc["model_providers"]["wise_llm_capture"];
        assert_eq!(provider["env_key"].as_str(), Some("COMPANY_API_KEY"));
        assert_eq!(provider["base_url"].as_str(), Some("http://127.0.0.1:1234"));
        assert_eq!(provider["supports_websockets"].as_bool(), Some(false));
        assert_eq!(
            provider["env_http_headers"]["X-Tenant"].as_str(),
            Some("TENANT_ID")
        );
        assert!(!args.join(" ").contains("test-secret"));
        assert_eq!(env[0].1, "Bearer test-secret");
        let (builtin, _) = codex_proxy_overrides("", "http://127.0.0.1:1234");
        let builtin_doc = builtin
            .join("\n")
            .parse::<toml_edit::DocumentMut>()
            .unwrap();
        assert_eq!(
            builtin_doc["model_providers"]["wise_llm_capture"]["requires_openai_auth"].as_bool(),
            Some(true)
        );
    }

    #[test]
    fn forward_urls_preserve_api_prefix_and_query_without_duplicate_v1() {
        assert_eq!(
            build_upstream_url("https://api.example/v1", "/responses?stream=true").unwrap(),
            "https://api.example/v1/responses?stream=true"
        );
        assert_eq!(
            build_upstream_url("https://api.example/v1/", "/v1/responses").unwrap(),
            "https://api.example/v1/responses"
        );
        assert_eq!(
            build_upstream_url("https://chatgpt.com/backend-api/codex", "/responses").unwrap(),
            "https://chatgpt.com/backend-api/codex/responses"
        );
        assert_eq!(
            build_upstream_url("https://api.anthropic.com", "/v1/messages").unwrap(),
            "https://api.anthropic.com/v1/messages"
        );
    }

    #[test]
    fn responses_sse_detects_output_and_reasoning_tokens() {
        assert!(sse_capture_has_first_token(
            br#"data: {"type":"response.output_text.delta","delta":"Hi"}"#
        ));
        assert!(sse_capture_has_first_token(
            br#"data: {"type":"response.reasoning_summary_text.delta","delta":"Think"}"#
        ));
        assert!(!sse_capture_has_first_token(
            br#"data: {"type":"response.created","response":{}}"#
        ));
    }

    #[test]
    fn display_path_from_absolute_target() {
        assert_eq!(
            request_target_display_path(
                "https://coding.dashscope.aliyuncs.com/apps/anthropic/v1/messages?beta=true"
            ),
            "/apps/anthropic/v1/messages?beta=true"
        );
    }

    #[test]
    fn noise_request_filters_root_head() {
        assert!(is_proxy_noise_request(&Method::HEAD, "/"));
        assert!(is_proxy_noise_request(&Method::GET, "/"));
        assert!(!is_proxy_noise_request(
            &Method::POST,
            "/v1/messages?beta=true"
        ));
        assert!(!is_proxy_noise_request(
            &Method::POST,
            "https://api.anthropic.com/v1/messages"
        ));
    }

    #[test]
    fn http_response_head_uses_valid_status_line_for_errors() {
        let head = write_http_response_head(401, &HeaderMap::new(), Some(12));
        assert!(head.starts_with("HTTP/1.1 401 Unauthorized\r\n"));
        assert!(head.contains("Content-Length: 12\r\n"));
        assert!(!head.contains("401 OK"));

        let stream_head = write_http_response_head(200, &HeaderMap::new(), None);
        assert!(stream_head.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(!stream_head.contains("Content-Length:"));
    }

    #[test]
    fn sync_upstream_on_model_change_skips_local_proxy() {
        assert!(should_sync_llm_proxy_upstream_on_model_change(""));
        assert!(should_sync_llm_proxy_upstream_on_model_change(
            "https://ark.cn-beijing.volces.com/api/coding"
        ));
        assert!(!should_sync_llm_proxy_upstream_on_model_change(
            "http://127.0.0.1:8082"
        ));
        assert!(!should_sync_llm_proxy_upstream_on_model_change(
            "http://localhost:8082"
        ));
    }

    #[test]
    fn preview_body_decodes_gzip_payload() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;

        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(br#"{"type":"message","content":[]}"#)
            .unwrap();
        let gz = enc.finish().unwrap();

        let mut truncated = false;
        let preview = preview_body(&gz, &mut truncated);
        assert!(preview.contains("message"));
        assert!(!preview.contains('\u{FFFD}'));
    }
    #[test]
    fn sse_capture_detects_content_block_start_text() {
        let sample = br#"event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#;
        assert!(sse_capture_has_first_token(sample));
    }

    #[test]
    fn sse_capture_detects_text_delta() {
        let sample = br#"event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}"#;
        assert!(sse_capture_has_first_token(sample));
        assert!(!sse_capture_has_first_token(
            b"event: message_start\ndata: {}\n\n"
        ));
    }
}

async fn run_proxy_listener(app: AppHandle, inner: Arc<ProxyInner>) {
    let port = inner.port;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = match TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("claude llm proxy bind failed: {e}");
            return;
        }
    };
    // JoinSet 托管所有活跃连接：stop_proxy_listener abort listener 时 drop JoinSet 自动终止滞留连接并释放 Arc<ProxyInner>。
    let mut connections = tokio::task::JoinSet::new();
    loop {
        while connections.try_join_next().is_some() {}
        let accept = listener.accept().await;
        let Ok((socket, _)) = accept else {
            continue;
        };
        let inner_c = inner.clone();
        let app_c = app.clone();
        connections.spawn(async move {
            handle_proxy_connection(socket, inner_c, app_c).await;
        });
    }
}

/// 用户已开启 LLM 流量监听且本地代理进程在运行。
pub(crate) fn llm_proxy_listening_and_running() -> bool {
    engine_proxy_url("claude").is_some()
}

fn engine_proxy_url(engine: &str) -> Option<String> {
    let listening = persisted_config_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .listening;
    if !listening {
        return None;
    }
    proxy_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|inner| format!("http://127.0.0.1:{}", inner.port))
}

/// LLM 流量监听开启时，将 `ANTHROPIC_BASE_URL` 指向 Wise 本地代理（由 `configure_claude_child_process` 消费）。
pub(crate) fn claude_spawn_anthropic_base_url_override() -> Option<String> {
    if !llm_proxy_listening_and_running() {
        return None;
    }
    engine_proxy_url("claude")
}

/// 临时 Provider 沿用原有认证配置，不改写磁盘档案，也不覆盖 Codex 保留的内置 Provider。
/// 静态认证头通过环境变量注入，避免出现在命令行参数中。
fn codex_proxy_overrides(config: &str, local: &str) -> (Vec<String>, Vec<(String, String)>) {
    use toml_edit::{InlineTable, Value};
    let doc = config.parse::<toml_edit::DocumentMut>().unwrap_or_default();
    let (provider_id, _) = codex_provider_config(config);
    let source = doc
        .get("model_providers")
        .and_then(|v| v.get(&provider_id))
        .cloned()
        .and_then(|v| v.into_value().ok());
    let mut provider = source
        .as_ref()
        .and_then(Value::as_inline_table)
        .cloned()
        .unwrap_or_default();
    if !provider.contains_key("name") {
        provider.insert("name", Value::from(format!("Wise · {provider_id}")));
    }
    if !provider.contains_key("wire_api") {
        provider.insert("wire_api", Value::from("responses"));
    }
    if source.is_none() {
        provider.insert("requires_openai_auth", Value::from(true));
    }
    provider.insert("base_url", Value::from(local));
    provider.insert("supports_websockets", Value::from(false));
    let mut env = Vec::new();
    if let Some(headers) = provider.remove("http_headers") {
        let mut env_headers = provider
            .remove("env_http_headers")
            .and_then(|v| v.as_inline_table().cloned())
            .unwrap_or_else(InlineTable::new);
        if let Some(headers) = headers.as_inline_table() {
            for (index, (name, value)) in headers.iter().enumerate() {
                if let Some(value) = value.as_str() {
                    let key = format!("WISE_LLM_PROXY_HEADER_{index}");
                    env.push((key.clone(), value.to_string()));
                    env_headers.insert(name, Value::from(key));
                }
            }
        }
        provider.insert("env_http_headers", Value::InlineTable(env_headers));
    }
    if let Some(token) = provider
        .remove("experimental_bearer_token")
        .and_then(|v| v.as_str().map(str::to_string))
    {
        let key = "WISE_LLM_PROXY_BEARER_TOKEN";
        env.push((key.into(), token));
        provider.insert("env_key", Value::from(key));
    }
    // Inline table 会递归转换嵌套表；fmt 移除原始换行，保持 -c 值可解析。
    provider.fmt();
    (
        vec![
            "model_provider=\"wise_llm_capture\"".into(),
            format!("model_providers.wise_llm_capture={provider}"),
        ],
        env,
    )
}

pub(crate) fn codex_spawn_config_overrides() -> (Vec<String>, Vec<(String, String)>) {
    let Some(local) = engine_proxy_url("codex") else {
        return (Vec::new(), Vec::new());
    };
    let config = persisted_config_cell("codex")
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if config.upstream.trim().is_empty() {
        if let Some(inner) = proxy_cell("codex")
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            *inner.upstream.lock().unwrap_or_else(|e| e.into_inner()) =
                effective_upstream("codex", &config, None);
        }
    }
    codex_proxy_overrides(
        &crate::codex_config_dir::read_codex_profile_envelope().config,
        &local,
    )
}

#[tauri::command]
pub(crate) fn list_claude_llm_proxy_records(
    execution_engine: Option<String>,
) -> Result<Vec<ClaudeLlmProxyRecord>, String> {
    let engine = engine_key(execution_engine.as_deref())?;
    let inner = {
        let cell = proxy_cell(engine).lock().unwrap_or_else(|e| e.into_inner());
        cell.as_ref().cloned()
    };
    let Some(inner) = inner else {
        return Ok(Vec::new());
    };
    let records = inner
        .records
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .map(StoredProxyRecord::to_record)
        .collect();
    Ok(records)
}

#[tauri::command]
pub(crate) fn set_claude_llm_proxy_records_stream(
    window: tauri::Window,
    execution_engine: Option<String>,
    active: bool,
) -> Result<(), String> {
    let engine = engine_key(execution_engine.as_deref())?;
    set_window_record_stream(engine, window.label(), active);
    Ok(())
}

#[tauri::command]
pub(crate) fn clear_claude_llm_proxy_records(
    app: AppHandle,
    execution_engine: Option<String>,
) -> Result<(), String> {
    let engine = engine_key(execution_engine.as_deref())?;
    let cell = proxy_cell(engine).lock().unwrap_or_else(|e| e.into_inner());
    if let Some(inner) = cell.as_ref() {
        inner
            .records
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
    drop(cell);
    crate::main_window::emit_to_main_workspace_windows(
        &app,
        CLAUDE_LLM_PROXY_COUNT_EVENT,
        ClaudeLlmProxyCountPayload {
            execution_engine: engine.to_string(),
            record_count: 0,
        },
    );
    Ok(())
}

fn config_view_to_status(view: ClaudeLlmProxyConfigView) -> ClaudeLlmProxyStatus {
    ClaudeLlmProxyStatus {
        listening: view.listening,
        running: view.running,
        port: view.port,
        upstream: view.upstream,
        record_count: view.record_count,
        local_proxy_url: view.local_proxy_url,
        suggested_upstream: view.suggested_upstream,
        configured_upstream: view.configured_upstream,
    }
}

#[tauri::command]
pub(crate) fn get_claude_llm_proxy_status(
    app: AppHandle,
    project_path: Option<String>,
    execution_engine: Option<String>,
) -> Result<ClaudeLlmProxyStatus, String> {
    let engine = engine_key(execution_engine.as_deref())?;
    Ok(config_view_to_status(build_config_view(
        &app,
        engine,
        project_path.as_deref(),
    )))
}

#[tauri::command]
pub(crate) fn get_claude_llm_proxy_config(
    app: AppHandle,
    project_path: Option<String>,
    execution_engine: Option<String>,
) -> Result<ClaudeLlmProxyConfigView, String> {
    let engine = engine_key(execution_engine.as_deref())?;
    Ok(build_config_view(&app, engine, project_path.as_deref()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetClaudeLlmProxyConfigInput {
    #[serde(default)]
    pub execution_engine: Option<String>,
    pub listening: bool,
    #[serde(default)]
    pub upstream: Option<String>,
    #[serde(default)]
    pub project_path: Option<String>,
}

#[tauri::command]
pub(crate) fn set_claude_llm_proxy_config(
    app: AppHandle,
    db: tauri::State<crate::wise_db::WiseDb>,
    input: SetClaudeLlmProxyConfigInput,
) -> Result<ClaudeLlmProxyConfigView, String> {
    let engine = engine_key(input.execution_engine.as_deref())?;
    let upstream_raw = input.upstream.unwrap_or_default();
    let upstream_persisted = normalize_upstream_base(&upstream_raw);
    let project_path = input.project_path.as_deref();

    if input.listening {
        let effective = effective_upstream(
            engine,
            &ClaudeLlmProxyPersisted {
                listening: true,
                upstream: upstream_persisted.clone(),
            },
            project_path,
        );
        if effective.is_empty() {
            return Err("请填写上游地址，或在当前执行环境中配置 Provider 地址".into());
        }
        start_proxy_listener(&app, engine, effective)?;
    } else {
        stop_proxy_listener(engine);
    }

    let persisted = ClaudeLlmProxyPersisted {
        listening: input.listening,
        upstream: upstream_persisted,
    };
    *persisted_config_cell(engine)
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = persisted.clone();
    save_persisted_to_db(&db, engine, &persisted)?;

    Ok(build_config_view(&app, engine, project_path))
}

pub(crate) fn bootstrap_from_db(app: &AppHandle) {
    let Some(db) = app.try_state::<crate::wise_db::WiseDb>() else {
        return;
    };
    for engine in ["claude", "codex"] {
        let persisted = load_persisted_from_db(&db, engine);
        *persisted_config_cell(engine)
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = persisted.clone();
        if persisted.listening {
            let upstream = effective_upstream(engine, &persisted, None);
            if !upstream.is_empty() {
                let _ = start_proxy_listener(app, engine, upstream);
            }
        }
    }
}
