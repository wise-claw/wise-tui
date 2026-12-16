//! Localhost HTTP bridge for the Wise Chrome page-monitor extension.
//!
//! Binds `127.0.0.1` only. The extension polls `/v1/active-monitor` and posts
//! CDP-equivalent issues to `/v1/issues`, which are re-emitted as
//! `chrome-devtools-issue` for the existing frontend auto-fix pipeline.
//! Selected page text/images can be posted to `/v1/requirements` without an
//! active monitor session; they are re-emitted as `wise-chrome-requirement`.

use axum::extract::{DefaultBodyLimit, State as AxumState};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::chrome_devtools_monitor::{ChromeDevtoolsIssue, VitalsThresholds};

pub const DEFAULT_BRIDGE_PORT: u16 = 17321;
const EVENT_ISSUE: &str = "chrome-devtools-issue";
const EVENT_REQUIREMENT: &str = "wise-chrome-requirement";
const MAX_SELECTION_IMAGES: usize = 8;
const MAX_SELECTION_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_SELECTION_TEXT_CHARS: usize = 50_000;
const MAX_SELECTION_B64_CHARS: usize = (MAX_SELECTION_IMAGE_BYTES * 4) / 3 + 64;
const MAX_SELECTION_BODY_BYTES: usize = 50 * 1024 * 1024;

#[derive(Debug, Clone)]
struct ActiveExtensionMonitor {
    session_id: String,
    url: String,
    vitals: VitalsThresholds,
    synthetic_interval_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveMonitorSnapshot {
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub port: u16,
    pub service: String,
    /// Monotonic token; extension reloads tabs when this increases.
    pub reload_token: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vitals: Option<VitalsThresholds>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synthetic_interval_secs: Option<u64>,
}

fn empty_snapshot(port: u16, reload_token: u64) -> ActiveMonitorSnapshot {
    ActiveMonitorSnapshot {
        active: false,
        session_id: None,
        url: None,
        port,
        service: "wise-page-monitor".into(),
        reload_token,
        vitals: None,
        synthetic_interval_secs: None,
    }
}

fn snapshot_from(
    port: u16,
    reload_token: u64,
    active: Option<&ActiveExtensionMonitor>,
) -> ActiveMonitorSnapshot {
    match active {
        Some(a) => ActiveMonitorSnapshot {
            active: true,
            session_id: Some(a.session_id.clone()),
            url: Some(a.url.clone()),
            port,
            service: "wise-page-monitor".into(),
            reload_token,
            vitals: Some(a.vitals),
            synthetic_interval_secs: Some(a.synthetic_interval_secs),
        },
        None => empty_snapshot(port, reload_token),
    }
}

const MAX_PENDING_EXTENSION_CMDS: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionCommandRequest {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tab_url: Option<String>,
    method: String,
    #[serde(default)]
    params: serde_json::Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnqueueExtensionCommandPayload {
    #[serde(default)]
    tab_url: Option<String>,
    method: String,
    #[serde(default)]
    params: serde_json::Value,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionCommandReply {
    id: String,
    ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    result: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

pub(crate) fn is_allowed_extension_cdp_method(method: &str) -> bool {
    matches!(
        method.trim(),
        "Accessibility.getFullAXTree"
            | "Page.captureScreenshot"
            | "Page.navigate"
            | "Page.reload"
            | "Runtime.evaluate"
            | "DOM.getDocument"
            | "DOM.querySelector"
            | "Input.dispatchMouseEvent"
            | "Input.dispatchKeyEvent"
            | "Input.insertText"
    )
}

#[derive(Default)]
struct ExtensionCommands {
    queue: VecDeque<ExtensionCommandRequest>,
    waiters: HashMap<String, oneshot::Sender<ExtensionCommandReply>>,
}

// The HTTP future can be dropped on disconnect, before the timeout branch runs.
struct PendingCommand<'a> {
    commands: &'a Mutex<ExtensionCommands>,
    id: String,
}

impl Drop for PendingCommand<'_> {
    fn drop(&mut self) {
        let mut commands = self.commands.lock().unwrap_or_else(|e| e.into_inner());
        commands.waiters.remove(&self.id);
        commands.queue.retain(|item| item.id != self.id);
    }
}

fn enqueue_command(
    commands: &Mutex<ExtensionCommands>,
    request: ExtensionCommandRequest,
) -> Option<(PendingCommand<'_>, oneshot::Receiver<ExtensionCommandReply>)> {
    let mut state = commands.lock().unwrap_or_else(|e| e.into_inner());
    // Count dispatched commands too. Publish a command only after its waiter exists.
    if state.waiters.len() >= MAX_PENDING_EXTENSION_CMDS
        || state.queue.len() >= MAX_PENDING_EXTENSION_CMDS
    {
        return None;
    }
    let (tx, rx) = oneshot::channel();
    let id = request.id.clone();
    state.waiters.insert(id.clone(), tx);
    state.queue.push_back(request);
    Some((PendingCommand { commands, id }, rx))
}

#[derive(Clone)]
struct BridgeInner {
    app: AppHandle,
    port: u16,
    /// Single active extension monitor.
    active: Arc<Mutex<Option<ActiveExtensionMonitor>>>,
    reload_token: Arc<Mutex<u64>>,
    /// Pending CDP commands queued for the Chrome extension to execute on a logged-in tab.
    commands: Arc<Mutex<ExtensionCommands>>,
}

struct RunningBridge {
    port: u16,
    active: Arc<Mutex<Option<ActiveExtensionMonitor>>>,
    reload_token: Arc<Mutex<u64>>,
    /// Held open while the bridge runs; sending/dropping triggers graceful shutdown.
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl Drop for RunningBridge {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

static BRIDGE: Mutex<Option<RunningBridge>> = Mutex::new(None);

fn with_cors(mut res: Response) -> Response {
    let headers = res.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("content-type, authorization"),
    );
    res
}

fn session_matches_active(
    active: &Mutex<Option<ActiveExtensionMonitor>>,
    session_id: &str,
) -> bool {
    active
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|a| a.session_id == session_id))
        .unwrap_or(false)
}

async fn options_ok() -> Response {
    with_cors(StatusCode::NO_CONTENT.into_response())
}

async fn health(AxumState(inner): AxumState<BridgeInner>) -> Response {
    with_cors(
        Json(serde_json::json!({
            "ok": true,
            "service": "wise-page-monitor",
            "port": inner.port,
        }))
        .into_response(),
    )
}

async fn active_monitor(AxumState(inner): AxumState<BridgeInner>) -> Response {
    let reload_token = inner
        .reload_token
        .lock()
        .ok()
        .map(|g| *g)
        .unwrap_or(0);
    let snap = match inner.active.lock() {
        Ok(guard) => snapshot_from(inner.port, reload_token, guard.as_ref()),
        Err(_) => empty_snapshot(inner.port, reload_token),
    };
    with_cors(Json(snap).into_response())
}

async fn post_issue(
    AxumState(inner): AxumState<BridgeInner>,
    Json(mut issue): Json<ChromeDevtoolsIssue>,
) -> Response {
    let session_id = issue.session_id.trim().to_string();
    if session_id.is_empty() {
        return with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "ok": false, "error": "sessionId required" })),
            )
                .into_response(),
        );
    }
    let session_allowed = session_matches_active(&inner.active, &session_id);
    if !session_allowed {
        return with_cors(
            (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "ok": false,
                    "error": "session is not the active page monitor"
                })),
            )
                .into_response(),
        );
    }
    let kind = issue.kind.trim().to_ascii_lowercase();
    let allowed_kind = matches!(
        kind.as_str(),
        "page-error"
            | "console-error"
            | "console-warning"
            | "network-http"
            | "network-failed"
            | "page-crash"
            | "page-vitals"
            | "long-task"
            | "slow-request"
            | "breadcrumb"
            | "page-timing"
            | "blank-screen"
            | "vitals-alert"
            | "synthetic-check"
    );
    if !allowed_kind || issue.message.trim().is_empty() {
        return with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "ok": false, "error": "invalid issue payload" })),
            )
                .into_response(),
        );
    }
    issue.session_id = session_id;
    issue.kind = kind;
    let _ = inner.app.emit(EVENT_ISSUE, issue);
    with_cors(Json(serde_json::json!({ "ok": true })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvidencePayload {
    session_id: String,
    image_jpeg: String,
}

async fn post_evidence(
    AxumState(inner): AxumState<BridgeInner>,
    Json(payload): Json<EvidencePayload>,
) -> Response {
    let session_id = payload.session_id.trim().to_string();
    if session_id.is_empty() {
        return with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "ok": false, "error": "sessionId required" })),
            )
                .into_response(),
        );
    }
    let session_allowed = session_matches_active(&inner.active, &session_id);
    if !session_allowed {
        return with_cors(
            (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "ok": false,
                    "error": "session is not the active page monitor"
                })),
            )
                .into_response(),
        );
    }
    match crate::chrome_devtools_monitor::save_page_monitor_jpeg_evidence(
        &session_id,
        &payload.image_jpeg,
    ) {
        Ok(path) => with_cors(Json(serde_json::json!({ "ok": true, "path": path })).into_response()),
        Err(error) => with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "ok": false, "error": error })),
            )
                .into_response(),
        ),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceLocationPayload {
    session_id: String,
    url: String,
    line: Option<u32>,
    column: Option<u32>,
}

async fn post_source_location(
    AxumState(inner): AxumState<BridgeInner>,
    Json(payload): Json<SourceLocationPayload>,
) -> Response {
    let session_id = payload.session_id.trim().to_string();
    if session_id.is_empty() {
        return with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "ok": false, "error": "sessionId required" })),
            )
                .into_response(),
        );
    }
    if !session_matches_active(&inner.active, &session_id) {
        return with_cors(
            (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "ok": false,
                    "error": "session is not the active page monitor"
                })),
            )
                .into_response(),
        );
    }
    let orig = crate::chrome_devtools_monitor::resolve_orig_source_location(
        payload.url.trim(),
        payload.line.unwrap_or(0),
        payload.column.unwrap_or(0),
    )
    .await;
    with_cors(Json(serde_json::json!({ "ok": true, "orig": orig })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequirementImagePayload {
    #[serde(default)]
    alt: String,
    #[serde(default)]
    mime: String,
    #[serde(default, alias = "data_base64")]
    data_base64: String,
    #[serde(default)]
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequirementPayload {
    #[serde(default)]
    text: String,
    #[serde(default, alias = "page_url")]
    page_url: String,
    #[serde(default, alias = "page_title")]
    page_title: String,
    #[serde(default)]
    images: Vec<RequirementImagePayload>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ChromeSelectionImage {
    alt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ChromeSelectionRequirementEvent {
    text: String,
    page_url: String,
    page_title: String,
    images: Vec<ChromeSelectionImage>,
}

fn image_ext_for_mime(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

fn parse_inline_data_url(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    if !meta.to_ascii_lowercase().contains(";base64") {
        return None;
    }
    let mime = meta
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !mime.starts_with("image/") {
        return None;
    }
    let b64: String = data.chars().filter(|c| !c.is_whitespace()).collect();
    if b64.is_empty() {
        return None;
    }
    Some((mime, b64))
}

fn decode_selection_image(mime: &str, data_base64: &str) -> Option<(Vec<u8>, &'static str)> {
    let trimmed = data_base64.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (mime_resolved, b64) = if let Some((parsed_mime, data)) = parse_inline_data_url(trimmed) {
        (parsed_mime, data)
    } else {
        (
            mime.trim().to_ascii_lowercase(),
            trimmed.chars().filter(|c| !c.is_whitespace()).collect(),
        )
    };
    let ext = image_ext_for_mime(&mime_resolved)?;
    if b64.len() > MAX_SELECTION_B64_CHARS {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&b64)
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(b64.replace('\n', "")))
        .ok()?;
    if bytes.is_empty() || bytes.len() > MAX_SELECTION_IMAGE_BYTES {
        return None;
    }
    Some((bytes, ext))
}

fn http_image_url(raw: &str) -> Option<String> {
    let url = raw.trim();
    if url.is_empty() || url.len() > 2048 {
        return None;
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        Some(url.to_string())
    } else {
        None
    }
}

fn persist_selection_image(dest_dir: &Path, bytes: &[u8], ext: &str) -> Option<String> {
    if fs::create_dir_all(dest_dir).is_err() {
        return None;
    }
    let name = format!("{}-selection.{ext}", Uuid::new_v4());
    let path = dest_dir.join(name);
    fs::write(&path, bytes).ok()?;
    Some(path.to_string_lossy().into_owned())
}

fn materialize_selection_images(
    images: &[RequirementImagePayload],
    dest_dir: &Path,
) -> Vec<ChromeSelectionImage> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for img in images.iter().take(MAX_SELECTION_IMAGES) {
        let alt = img.alt.trim().to_string();
        let mut path = None;
        if let Some((bytes, ext)) = decode_selection_image(&img.mime, &img.data_base64) {
            path = persist_selection_image(dest_dir, &bytes, ext);
        }
        let url = if path.is_none() {
            http_image_url(&img.url)
        } else {
            None
        };
        let key = path
            .clone()
            .or_else(|| url.clone())
            .unwrap_or_default();
        if key.is_empty() || !seen.insert(key) {
            continue;
        }
        out.push(ChromeSelectionImage { alt, path, url });
    }
    out
}

fn build_requirement_event(
    payload: RequirementPayload,
    dest_dir: &Path,
) -> Result<ChromeSelectionRequirementEvent, String> {
    let text = payload
        .text
        .trim()
        .chars()
        .take(MAX_SELECTION_TEXT_CHARS)
        .collect::<String>();
    let page_url = payload.page_url.trim().to_string();
    let page_title = payload.page_title.trim().to_string();
    let images = materialize_selection_images(&payload.images, dest_dir);
    if text.is_empty() && images.is_empty() {
        return Err("empty selection".into());
    }
    Ok(ChromeSelectionRequirementEvent {
        text,
        page_url,
        page_title,
        images,
    })
}

fn selection_images_dir() -> Result<PathBuf, String> {
    let dir = crate::wise_paths::wise_dir()?
        .join("composer-images")
        .join("chrome-selection");
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir chrome-selection: {e}"))?;
    Ok(dir)
}

async fn post_requirement(
    AxumState(inner): AxumState<BridgeInner>,
    Json(payload): Json<RequirementPayload>,
) -> Response {
    let dest = match selection_images_dir() {
        Ok(dir) => dir,
        Err(error) => {
            return with_cors(
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "ok": false, "error": error })),
                )
                    .into_response(),
            );
        }
    };
    match build_requirement_event(payload, &dest) {
        Ok(event) => {
            let _ = inner.app.emit(EVENT_REQUIREMENT, event);
            let _ = crate::main_window::focus_main_workspace_window(&inner.app);
            with_cors(Json(serde_json::json!({ "ok": true })).into_response())
        }
        Err(error) => with_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "ok": false, "error": error })),
            )
                .into_response(),
        ),
    }
}

async fn post_extension_cmd(
    AxumState(inner): AxumState<BridgeInner>,
    Json(payload): Json<EnqueueExtensionCommandPayload>,
) -> Response {
    let method = payload.method.trim().to_string();
    if !is_allowed_extension_cdp_method(&method) {
        return with_cors(
            (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "ok": false,
                    "error": format!("CDP method not allowed via extension bridge: {method}")
                })),
            )
                .into_response(),
        );
    }
    let req = ExtensionCommandRequest {
        id: Uuid::new_v4().to_string(),
        tab_url: payload.tab_url.filter(|s| !s.trim().is_empty()),
        method,
        params: if payload.params.is_null() {
            serde_json::json!({})
        } else {
            payload.params
        },
    };
    let Some((_pending, rx)) = enqueue_command(&inner.commands, req) else {
        return with_cors(
            (
                StatusCode::TOO_MANY_REQUESTS,
                Json(serde_json::json!({ "ok": false, "error": "extension command queue full" })),
            )
                .into_response(),
        );
    };
    let wait_ms = payload.timeout_ms.unwrap_or(15_000).clamp(1_000, 30_000);
    match tokio::time::timeout(Duration::from_millis(wait_ms), rx).await {
        Ok(Ok(reply)) => with_cors(Json(reply).into_response()),
        Ok(Err(_)) => with_cors(
            (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "ok": false, "error": "extension bridge channel closed" })),
            )
                .into_response(),
        ),
        Err(_) => {
            with_cors(
                (
                    StatusCode::GATEWAY_TIMEOUT,
                    Json(serde_json::json!({
                        "ok": false,
                        "error": "等待 Chrome 扩展执行命令超时，请确认已安装并启用 Wise 页面监控扩展"
                    })),
                )
                    .into_response(),
            )
        }
    }
}

async fn get_next_extension_cmd(AxumState(inner): AxumState<BridgeInner>) -> Response {
    let next = inner
        .commands
        .lock()
        .ok()
        .and_then(|mut state| state.queue.pop_front());
    match next {
        Some(cmd) => with_cors(Json(serde_json::json!({ "pending": true, "command": cmd })).into_response()),
        None => with_cors(Json(serde_json::json!({ "pending": false })).into_response()),
    }
}

async fn post_extension_cmd_result(
    AxumState(inner): AxumState<BridgeInner>,
    Json(reply): Json<ExtensionCommandReply>,
) -> Response {
    let sender = inner
        .commands
        .lock()
        .ok()
        .and_then(|mut state| state.waiters.remove(reply.id.trim()));
    if let Some(tx) = sender {
        let _ = tx.send(reply);
        return with_cors(Json(serde_json::json!({ "ok": true })).into_response());
    }
    with_cors(
        (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "ok": false, "error": "command waiter not found or timed out" })),
        )
            .into_response(),
    )
}

async fn bind_listener(preferred: u16) -> Result<(tokio::net::TcpListener, u16), String> {
    for offset in 0u16..=16 {
        let port = preferred.saturating_add(offset);
        if port == 0 {
            break;
        }
        if let Ok(listener) = tokio::net::TcpListener::bind(format!("127.0.0.1:{port}")).await {
            return Ok((listener, port));
        }
    }
    Err(format!(
        "无法绑定页面监控扩展桥端口（尝试 {preferred}–{}）",
        preferred.saturating_add(16)
    ))
}

/// Ensure the localhost bridge is running. Returns the bound port.
pub async fn ensure_started(app: AppHandle) -> Result<u16, String> {
    {
        let guard = BRIDGE.lock().map_err(|_| "扩展桥状态锁失败".to_string())?;
        if let Some(running) = guard.as_ref() {
            return Ok(running.port);
        }
    }

    let (listener, port) = bind_listener(DEFAULT_BRIDGE_PORT).await?;
    let active = Arc::new(Mutex::new(None::<ActiveExtensionMonitor>));
    let reload_token = Arc::new(Mutex::new(0u64));
    let inner = BridgeInner {
        app,
        port,
        active: active.clone(),
        reload_token: reload_token.clone(),
        commands: Arc::default(),
    };

    let router = Router::new()
        .route("/", get(health).options(options_ok))
        .route("/health", get(health).options(options_ok))
        .route(
            "/v1/active-monitor",
            get(active_monitor).options(options_ok),
        )
        .route("/v1/issues", post(post_issue).options(options_ok))
        .route("/v1/evidence", post(post_evidence).options(options_ok))
        .route(
            "/v1/source-location",
            post(post_source_location).options(options_ok),
        )
        .route(
            "/v1/requirements",
            post(post_requirement).options(options_ok),
        )
        .route(
            "/v1/extension-cmd",
            post(post_extension_cmd).options(options_ok),
        )
        .route(
            "/v1/extension-cmd/next",
            get(get_next_extension_cmd).options(options_ok),
        )
        .route(
            "/v1/extension-cmd/result",
            post(post_extension_cmd_result).options(options_ok),
        )
        .layer(DefaultBodyLimit::max(MAX_SELECTION_BODY_BYTES))
        .with_state(inner);

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let serve = axum::serve(listener, router).with_graceful_shutdown(async {
        let _ = shutdown_rx.await;
    });

    tauri::async_runtime::spawn(async move {
        if let Err(e) = serve.await {
            eprintln!("[chrome_page_monitor_bridge] server error: {e}");
        }
        if let Ok(mut guard) = BRIDGE.lock() {
            *guard = None;
        }
    });

    // Brief yield so the listener is accepting before callers probe.
    tokio::task::yield_now().await;

    let mut guard = BRIDGE.lock().map_err(|_| "扩展桥状态锁失败".to_string())?;
    *guard = Some(RunningBridge {
        port,
        active,
        reload_token,
        shutdown_tx: Some(shutdown_tx),
    });
    Ok(port)
}

pub fn set_active_monitor(
    session_id: &str,
    url: &str,
    vitals: VitalsThresholds,
    synthetic_interval_secs: u64,
) -> Result<(), String> {
    let sid = session_id.trim();
    let u = url.trim();
    if sid.is_empty() || u.is_empty() {
        return Err("sessionId/url 不能为空".into());
    }
    let guard = BRIDGE.lock().map_err(|_| "扩展桥状态锁失败".to_string())?;
    let Some(running) = guard.as_ref() else {
        return Err("扩展桥未启动".into());
    };
    let mut map = running
        .active
        .lock()
        .map_err(|_| "扩展桥状态锁失败".to_string())?;
    *map = Some(ActiveExtensionMonitor {
        session_id: sid.to_string(),
        url: u.to_string(),
        vitals,
        synthetic_interval_secs,
    });
    if let Ok(mut token) = running.reload_token.lock() {
        *token = 0;
    }
    Ok(())
}

pub fn request_reload(session_id: &str) -> Result<(), String> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return Err("sessionId 不能为空".into());
    }
    let guard = BRIDGE.lock().map_err(|_| "扩展桥状态锁失败".to_string())?;
    let Some(running) = guard.as_ref() else {
        return Err("扩展桥未启动".into());
    };
    let active = running
        .active
        .lock()
        .map_err(|_| "扩展桥状态锁失败".to_string())?;
    let Some(active_sid) = active.as_ref().map(|a| a.session_id.as_str()) else {
        return Err("当前没有扩展模式的活动监控".into());
    };
    if active_sid != sid {
        return Err("session 不是当前扩展监控目标".into());
    }
    drop(active);
    let mut token = running
        .reload_token
        .lock()
        .map_err(|_| "扩展桥状态锁失败".to_string())?;
    *token = token.saturating_add(1).max(1);
    Ok(())
}

pub fn clear_active_monitor(session_id: &str) {
    let Ok(guard) = BRIDGE.lock() else {
        return;
    };
    let Some(running) = guard.as_ref() else {
        return;
    };
    let Ok(mut map) = running.active.lock() else {
        return;
    };
    if map
        .as_ref()
        .is_some_and(|a| a.session_id == session_id.trim())
    {
        *map = None;
    }
}

pub fn bridge_port() -> Option<u16> {
    BRIDGE.lock().ok().and_then(|g| g.as_ref().map(|r| r.port))
}

pub fn active_monitor_snapshot() -> ActiveMonitorSnapshot {
    let fallback_port = bridge_port().unwrap_or(DEFAULT_BRIDGE_PORT);
    let Ok(guard) = BRIDGE.lock() else {
        return empty_snapshot(fallback_port, 0);
    };
    let Some(running) = guard.as_ref() else {
        return empty_snapshot(fallback_port, 0);
    };
    let reload_token = running
        .reload_token
        .lock()
        .ok()
        .map(|g| *g)
        .unwrap_or(0);
    let active = running.active.lock().ok();
    snapshot_from(running.port, reload_token, active.as_ref().and_then(|g| g.as_ref()))
}

const EXTENSION_DIR_NAME: &str = "wise-page-monitor";

/// Resolve the *source* unpacked Chrome extension (bundled resource, then dev tree).
/// User-facing load path must go through [`download_extension`] — never open the repo copy.
pub fn resolve_extension_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    // 1) Bundled resource (packaged app)
    if let Ok(resource) = app.path().resource_dir() {
        let bundled = resource.join("browser-extensions").join(EXTENSION_DIR_NAME);
        if bundled.join("manifest.json").is_file() {
            return Ok(bundled);
        }
        let alt = resource.join(EXTENSION_DIR_NAME);
        if alt.join("manifest.json").is_file() {
            return Ok(alt);
        }
    }

    // 2) Dev: repo-relative from CARGO_MANIFEST_DIR / cwd (source only)
    let candidates = [
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../browser-extensions")
            .join(EXTENSION_DIR_NAME),
        std::env::current_dir()
            .unwrap_or_default()
            .join("browser-extensions")
            .join(EXTENSION_DIR_NAME),
        std::env::current_dir()
            .unwrap_or_default()
            .join("../browser-extensions")
            .join(EXTENSION_DIR_NAME),
    ];
    for path in candidates {
        if path.join("manifest.json").is_file() {
            return path.canonicalize().or(Ok(path));
        }
    }
    Err("未找到 Chrome 扩展资源 browser-extensions/wise-page-monitor".into())
}

fn extension_download_dest() -> Result<std::path::PathBuf, String> {
    let downloads = dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .ok_or_else(|| "无法解析下载目录".to_string())?;
    Ok(downloads.join(EXTENSION_DIR_NAME))
}

fn should_skip_extension_entry(name: &std::ffi::OsStr) -> bool {
    let Some(s) = name.to_str() else {
        return true;
    };
    matches!(s, "README.md" | ".DS_Store" | ".git" | ".gitignore")
}

fn copy_extension_dir(source: &std::path::Path, dest: &std::path::Path) -> Result<(), String> {
    if !source.is_dir() {
        return Err(format!("{} 不是目录", source.display()));
    }
    if dest.exists() {
        std::fs::remove_dir_all(dest).map_err(|e| format!("清理旧扩展目录失败：{e}"))?;
    }
    std::fs::create_dir_all(dest).map_err(|e| format!("创建下载目录失败：{e}"))?;
    for entry in std::fs::read_dir(source).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        if should_skip_extension_entry(&name) {
            continue;
        }
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            continue;
        }
        let s = entry.path();
        let d = dest.join(&name);
        if ft.is_dir() {
            copy_extension_dir(&s, &d)?;
        } else if ft.is_file() {
            if let Some(parent) = d.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::copy(&s, &d).map_err(|e| format!("复制 {} 失败：{e}", s.display()))?;
        }
    }
    Ok(())
}

/// Copy the app-bundled extension into the user Downloads folder for Chrome「加载已解压扩展」.
/// Returns the destination path (never the repo / resource path).
pub fn download_extension(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let source = resolve_extension_dir(app)?;
    let dest = extension_download_dest()?;
    // Avoid copying onto itself if Downloads somehow points at the source.
    let same = match (source.canonicalize(), dest.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if same {
        return Ok(dest);
    }
    copy_extension_dir(&source, &dest)?;
    if !dest.join("manifest.json").is_file() {
        return Err("扩展下载不完整：缺少 manifest.json".into());
    }
    Ok(dest)
}

#[cfg(test)]
mod extension_command_tests {
    #[test]
    fn cancelled_commands_release_payload_and_waiter_even_after_dispatch() {
        use super::{
            enqueue_command, ExtensionCommandRequest, ExtensionCommands, MAX_PENDING_EXTENSION_CMDS,
        };
        let commands = std::sync::Mutex::new(ExtensionCommands::default());
        let request = |id: usize| ExtensionCommandRequest {
            id: id.to_string(),
            tab_url: None,
            method: "Page.reload".into(),
            params: serde_json::json!({}),
        };
        for id in 0..1000 {
            let pending = enqueue_command(&commands, request(id)).unwrap();
            drop(pending);
        }
        assert!(commands.lock().unwrap().queue.is_empty());
        let mut active = Vec::new();
        for id in 0..MAX_PENDING_EXTENSION_CMDS {
            active.push(enqueue_command(&commands, request(id)).unwrap());
            commands.lock().unwrap().queue.pop_front().unwrap();
        }
        assert!(enqueue_command(&commands, request(1001)).is_none());
        drop(active);
        assert!(commands.lock().unwrap().waiters.is_empty());
    }
}

#[cfg(test)]
mod extension_export_tests {
    use super::{copy_extension_dir, should_skip_extension_entry};
    use std::ffi::OsStr;
    use std::fs;
    use std::path::PathBuf;

    #[test]
    fn skips_readme_and_junk() {
        assert!(should_skip_extension_entry(OsStr::new("README.md")));
        assert!(should_skip_extension_entry(OsStr::new(".DS_Store")));
        assert!(!should_skip_extension_entry(OsStr::new("manifest.json")));
    }

    #[test]
    fn copy_extension_dir_writes_manifest() {
        let root = std::env::temp_dir().join(format!(
            "wise-page-monitor-export-{}",
            std::process::id()
        ));
        let source = root.join("src");
        let dest = root.join("out");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(source.join("icons")).unwrap();
        fs::write(source.join("manifest.json"), r#"{"manifest_version":3}"#).unwrap();
        fs::write(source.join("README.md"), "skip me").unwrap();
        fs::write(source.join("background.js"), "// ok").unwrap();
        fs::write(source.join("icons").join("icon16.png"), b"png").unwrap();

        copy_extension_dir(&source, &dest).unwrap();
        assert!(dest.join("manifest.json").is_file());
        assert!(dest.join("background.js").is_file());
        assert!(dest.join("icons").join("icon16.png").is_file());
        assert!(!dest.join("README.md").exists());

        let _ = fs::remove_dir_all(&root);
        let _: PathBuf = root;
    }
}

#[cfg(test)]
mod requirement_ingest_tests {
    use super::{
        build_requirement_event, decode_selection_image, http_image_url, image_ext_for_mime,
        RequirementImagePayload, RequirementPayload,
    };
    use std::fs;

    const PNG_1X1: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    #[test]
    fn mime_whitelist() {
        assert_eq!(image_ext_for_mime("image/png"), Some("png"));
        assert_eq!(image_ext_for_mime("IMAGE/JPEG"), Some("jpg"));
        assert_eq!(image_ext_for_mime("image/svg+xml"), None);
        assert_eq!(image_ext_for_mime("text/html"), None);
    }

    #[test]
    fn http_url_rejects_javascript_and_data() {
        assert_eq!(
            http_image_url("https://cdn.example.com/a.png").as_deref(),
            Some("https://cdn.example.com/a.png")
        );
        assert!(http_image_url("javascript:alert(1)").is_none());
        assert!(http_image_url("data:image/png;base64,aaa").is_none());
        assert!(http_image_url("").is_none());
    }

    #[test]
    fn decode_accepts_raw_base64_and_data_url() {
        let raw = decode_selection_image("image/png", PNG_1X1).expect("raw");
        assert_eq!(raw.1, "png");
        assert!(!raw.0.is_empty());
        let wrapped = format!("data:image/png;base64,{PNG_1X1}");
        let from_url = decode_selection_image("", &wrapped).expect("data url");
        assert_eq!(from_url.0, raw.0);
    }

    #[test]
    fn empty_payload_rejected() {
        let dir = std::env::temp_dir().join(format!(
            "wise-chrome-req-empty-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let err = build_requirement_event(
            RequirementPayload {
                text: "  ".into(),
                page_url: "https://example.com".into(),
                page_title: "Demo".into(),
                images: vec![],
            },
            &dir,
        )
        .unwrap_err();
        assert_eq!(err, "empty selection");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn text_only_ok() {
        let dir = std::env::temp_dir().join(format!(
            "wise-chrome-req-text-{}",
            std::process::id()
        ));
        let event = build_requirement_event(
            RequirementPayload {
                text: "  把按钮改蓝  ".into(),
                page_url: "https://example.com/app".into(),
                page_title: "设计稿".into(),
                images: vec![],
            },
            &dir,
        )
        .unwrap();
        assert_eq!(event.text, "把按钮改蓝");
        assert_eq!(event.page_url, "https://example.com/app");
        assert!(event.images.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inline_image_persisted_and_url_passthrough() {
        let dir = std::env::temp_dir().join(format!(
            "wise-chrome-req-img-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let event = build_requirement_event(
            RequirementPayload {
                text: "".into(),
                page_url: "https://example.com".into(),
                page_title: "Shot".into(),
                images: vec![
                    RequirementImagePayload {
                        alt: "按钮".into(),
                        mime: "image/png".into(),
                        data_base64: PNG_1X1.into(),
                        url: "".into(),
                    },
                    RequirementImagePayload {
                        alt: "远端".into(),
                        mime: "".into(),
                        data_base64: "".into(),
                        url: "https://cdn.example.com/b.png".into(),
                    },
                    RequirementImagePayload {
                        alt: "坏".into(),
                        mime: "image/svg+xml".into(),
                        data_base64: "aaa".into(),
                        url: "javascript:alert(1)".into(),
                    },
                ],
            },
            &dir,
        )
        .unwrap();
        assert_eq!(event.images.len(), 2);
        let saved = event.images[0].path.as_deref().unwrap();
        assert!(saved.ends_with(".png"));
        assert!(fs::read(saved).is_ok());
        assert_eq!(
            event.images[1].url.as_deref(),
            Some("https://cdn.example.com/b.png")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deserialize_snake_case_aliases() {
        let payload: RequirementPayload = serde_json::from_str(
            r#"{"text":"hi","page_url":"https://example.com","page_title":"T","images":[{"alt":"a","data_base64":"","url":"https://cdn.example.com/x.png"}]}"#,
        )
        .unwrap();
        assert_eq!(payload.page_url, "https://example.com");
        assert_eq!(payload.page_title, "T");
        assert_eq!(payload.images[0].url, "https://cdn.example.com/x.png");
    }
}
