//! 本机 CLI → Wise 主工作区的 UI 动作：在内置浏览器（网页标签页）打开或刷新 URL，
//! 以及开启/关闭定时自动刷新。
//!
//! 与协作数据命令不同，这条通道不写数据库，也不进 `management::command` 的
//! SQLite 事务；它只向主工作区窗口派发一个事件，由前端复用
//! `openRepositoryFile(url)` 及 `WebPageTabSurface` 的既有链路执行。属于「Agent / 脚本 →
//! 本机 App」的 Channel 能力，持有本机管理凭据即可调用，不依赖正在执行的任务。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::AppHandle;

use super::error::{codes, CResult, CollabError};
use crate::main_window;

/// 主窗监听的事件名；与 `src/constants/wiseOpenWebEvents.ts` 保持一致。
pub const OPEN_WEB_EVENT: &str = "wise-open-web-preview";
/// 主窗监听的「刷新 / 自动刷新网页」事件名；与 `src/constants/wiseOpenWebEvents.ts` 一致。
pub const RELOAD_WEB_EVENT: &str = "wise-reload-web-preview";

const MAX_URL_CHARS: usize = 2048;
/// 自动刷新间隔上限（秒）：1 小时。0 表示关闭自动刷新。
pub const MAX_AUTO_REFRESH_SECONDS: u64 = 3600;
const MAX_LOCAL_PREVIEW_ENTRIES: usize = 128;
pub const MAX_LOCAL_PREVIEW_BYTES: u64 = 50 * 1024 * 1024;

/// 前端 `normalizeWebPreviewInput` 同样会拒绝这些协议；这里做纵深防御，
/// 避免事件被其它来源 emit 时把危险地址直接送进原生子 webview。
const BLOCKED_SCHEMES: &[&str] = &["javascript", "data", "file", "vbscript", "blob"];

fn is_allowed_local_preview_extension(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some(
            "png"
                | "jpg"
                | "jpeg"
                | "webp"
                | "gif"
                | "svg"
                | "bmp"
                | "avif"
                | "ico"
                | "html"
                | "htm"
        )
    )
}

pub fn is_local_preview_html(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("html" | "htm")
    )
}

pub fn local_preview_content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("avif") => "image/avif",
        Some("ico") => "image/x-icon",
        Some("html" | "htm") => "text/html; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn resolve_local_preview_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let candidate = if lower.starts_with("file://") {
        tauri::Url::parse(trimmed).ok()?.to_file_path().ok()?
    } else if trimmed.starts_with('/') {
        PathBuf::from(trimmed)
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        let home = std::env::var_os("HOME")?;
        PathBuf::from(home).join(rest)
    } else {
        let bytes = trimmed.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            PathBuf::from(trimmed)
        } else {
            return None;
        }
    };
    if !is_allowed_local_preview_extension(&candidate) || !candidate.is_file() {
        return None;
    }
    let canonical = std::fs::canonicalize(&candidate).unwrap_or(candidate);
    if !is_allowed_local_preview_extension(&canonical) || !canonical.is_file() {
        return None;
    }
    Some(canonical)
}

fn local_preview_registry() -> &'static Mutex<VecDeque<(String, PathBuf)>> {
    static REG: OnceLock<Mutex<VecDeque<(String, PathBuf)>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(VecDeque::new()))
}

/// 将已存在的本地图片 / HTML 文件注册到本机桥的受控预览路由，返回 `http://127.0.0.1:<port>/v1/local-preview/<token>`。
/// 仅允许白名单图片与 HTML 扩展名且文件必须实际存在，避免暴露任意本地文件。
pub fn register_local_preview_file(raw: &str, port: u16) -> Option<String> {
    let canonical = resolve_local_preview_path(raw)?;
    let mut reg = local_preview_registry().lock().ok()?;
    if let Some((existing_token, _)) = reg.iter().find(|(_, p)| p == &canonical) {
        return Some(format!(
            "http://127.0.0.1:{port}/v1/local-preview/{existing_token}"
        ));
    }
    let token = uuid::Uuid::new_v4().simple().to_string();
    if reg.len() >= MAX_LOCAL_PREVIEW_ENTRIES {
        reg.pop_front();
    }
    reg.push_back((token.clone(), canonical));
    Some(format!("http://127.0.0.1:{port}/v1/local-preview/{token}"))
}

pub fn maybe_rewrite_local_preview_url(raw: &str) -> Option<String> {
    let port = super::bridge::port()?;
    register_local_preview_file(raw, port)
}

pub fn lookup_local_preview_file(token: &str) -> Option<PathBuf> {
    if token.is_empty() || !token.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let reg = local_preview_registry().lock().ok()?;
    reg.iter()
        .find(|(t, _)| t == token)
        .map(|(_, p)| p.clone())
        .filter(|p| p.is_file())
}

fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// 生成内置浏览器查看本地图片时的轻量预览页（自适应缩放 + 点击切换 100% 原始尺寸 + 显示分辨率）。
pub fn render_local_image_viewer_html(token: &str, filename: &str) -> String {
    let title = escape_html(filename);
    let safe_token = escape_html(token);
    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>{title}</title>
<style>
  :root {{ color-scheme: light dark; }}
  * {{ box-sizing: border-box; }}
  html, body {{ margin: 0; padding: 0; width: 100%; height: 100%; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; background: #14161a; color: #e5e7eb; }}
  @media (prefers-color-scheme: light) {{
    html, body {{ background: #f3f4f6; color: #111827; }}
    .bar {{ background: rgba(255,255,255,0.88); border-bottom-color: rgba(15,23,42,0.08); }}
    .btn {{ background: rgba(15,23,42,0.06); color: #111827; }}
    .btn:hover {{ background: rgba(15,23,42,0.12); }}
  }}
  .bar {{ position: fixed; top: 0; left: 0; right: 0; height: 40px; padding: 0 14px; display: flex; align-items: center; justify-content: space-between; gap: 12px; background: rgba(20,22,26,0.86); backdrop-filter: blur(10px); border-bottom: 1px solid rgba(255,255,255,0.08); z-index: 10; font-size: 12px; }}
  .name {{ font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }}
  .meta {{ display: flex; align-items: center; gap: 10px; flex-shrink: 0; opacity: 0.85; }}
  .btn {{ border: 0; border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer; background: rgba(255,255,255,0.1); color: inherit; }}
  .btn:hover {{ background: rgba(255,255,255,0.18); }}
  .stage {{ width: 100%; min-height: 100%; padding: 56px 20px 24px; display: flex; align-items: center; justify-content: center; overflow: auto; }}
  .stage.fit img {{ max-width: 100%; max-height: calc(100vh - 80px); width: auto; height: auto; cursor: zoom-in; }}
  .stage.actual {{ align-items: flex-start; justify-content: safe center; }}
  .stage.actual img {{ max-width: none; max-height: none; cursor: zoom-out; }}
  img {{ display: block; border-radius: 6px; box-shadow: 0 12px 36px rgba(0,0,0,0.28); background: repeating-conic-gradient(#80808022 0% 25%, transparent 0% 50%) 50% / 16px 16px; }}
</style>
</head>
<body>
  <div class="bar">
    <div class="name">{title}</div>
    <div class="meta">
      <span id="dims"></span>
      <button id="toggle" class="btn" type="button">100% 原始尺寸</button>
    </div>
  </div>
  <div id="stage" class="stage fit">
    <img id="img" src="/v1/local-preview/{safe_token}/raw" alt="{title}" />
  </div>
  <script>
    const stage = document.getElementById('stage');
    const img = document.getElementById('img');
    const dims = document.getElementById('dims');
    const btn = document.getElementById('toggle');
    function syncDims() {{
      if (img.naturalWidth && img.naturalHeight) {{
        dims.textContent = img.naturalWidth + ' × ' + img.naturalHeight;
      }}
    }}
    function toggleZoom() {{
      const actual = stage.classList.toggle('actual');
      stage.classList.toggle('fit', !actual);
      btn.textContent = actual ? '适应窗口' : '100% 原始尺寸';
    }}
    img.addEventListener('load', syncDims);
    if (img.complete) syncDims();
    img.addEventListener('click', toggleZoom);
    btn.addEventListener('click', toggleZoom);
  </script>
</body>
</html>"#
    )
}

fn validate_url(raw: &str) -> CResult<String> {
    let url = raw.trim();
    if url.is_empty() {
        return Err(CollabError::new(codes::INVALID_PAYLOAD, "url 不能为空"));
    }
    if url.chars().count() > MAX_URL_CHARS {
        return Err(CollabError::new(
            codes::INVALID_PAYLOAD,
            format!("url 超过 {MAX_URL_CHARS} 字符"),
        ));
    }
    if url.chars().any(char::is_control) {
        return Err(CollabError::new(
            codes::INVALID_PAYLOAD,
            "url 不能包含控制字符",
        ));
    }
    if let Some(preview_url) = maybe_rewrite_local_preview_url(url) {
        return Ok(preview_url);
    }
    let lower = url.to_ascii_lowercase();
    if BLOCKED_SCHEMES
        .iter()
        .any(|scheme| lower.starts_with(&format!("{scheme}:")))
    {
        return Err(CollabError::new(
            codes::INVALID_PAYLOAD,
            "不支持该协议，只允许 http / https / about:blank 或网址/搜索词",
        ));
    }
    Ok(url.to_string())
}

/// 解析可选的自动刷新间隔（秒）：
/// - 未传入字段：`Ok(None)`（保持页面当前自动刷新配置不变）；
/// - `null` 或 `0`：`Ok(Some(0))`（显式关闭自动刷新）；
/// - `1..=3600`：`Ok(Some(n))`（开启定时自动刷新）。
fn parse_interval_seconds(body: &Value) -> CResult<Option<u64>> {
    let raw = body
        .get("intervalSeconds")
        .or_else(|| body.get("autoRefreshSeconds"))
        .or_else(|| body.get("interval"));
    let Some(val) = raw else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(Some(0));
    }
    if let Some(false) = val.as_bool() {
        return Ok(Some(0));
    }
    let n = val.as_u64().ok_or_else(|| {
        CollabError::new(
            codes::INVALID_PAYLOAD,
            format!("intervalSeconds 须为 0..={MAX_AUTO_REFRESH_SECONDS} 的整数（0 表示关闭）"),
        )
    })?;
    if n > MAX_AUTO_REFRESH_SECONDS {
        return Err(CollabError::new(
            codes::INVALID_PAYLOAD,
            format!("intervalSeconds 不能超过 {MAX_AUTO_REFRESH_SECONDS} 秒"),
        ));
    }
    Ok(Some(n))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenWebRequest {
    pub url: String,
    pub focus: bool,
    pub reload: bool,
    pub interval_seconds: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReloadWebRequest {
    pub url: Option<String>,
    pub all: bool,
    pub focus: bool,
    pub reload: bool,
    pub interval_seconds: Option<u64>,
}

/// 从管理请求体中解析出待打开的 URL 与是否聚焦窗口（兼容旧调用）。
///
/// 裸域名、中文搜索词、`about:blank` 等输入原样透传，交由前端统一的
/// `normalizeWebPreviewInput` 归一化（补协议 / 转搜索 / 生成新标签页地址）。
pub fn open_web_payload(body: &Value) -> CResult<(String, bool)> {
    let req = parse_open_web_request(body)?;
    Ok((req.url, req.focus))
}

pub fn parse_open_web_request(body: &Value) -> CResult<OpenWebRequest> {
    let raw = body
        .get("url")
        .and_then(Value::as_str)
        .ok_or_else(|| CollabError::new(codes::INVALID_PAYLOAD, "缺少 url：wise open <url>"))?;
    let url = validate_url(raw)?;
    let focus = body.get("focus").and_then(Value::as_bool).unwrap_or(true);
    let reload = body.get("reload").and_then(Value::as_bool).unwrap_or(false);
    let interval_seconds = parse_interval_seconds(body)?;
    Ok(OpenWebRequest {
        url,
        focus,
        reload,
        interval_seconds,
    })
}

pub fn parse_reload_web_request(body: &Value) -> CResult<ReloadWebRequest> {
    let url = match body.get("url") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            if raw.trim().is_empty() {
                None
            } else {
                Some(validate_url(raw)?)
            }
        }
        Some(_) => {
            return Err(CollabError::new(
                codes::INVALID_PAYLOAD,
                "url 必须是字符串",
            ));
        }
    };
    let all = body.get("all").and_then(Value::as_bool).unwrap_or(false);
    let focus = body.get("focus").and_then(Value::as_bool).unwrap_or(false);
    let interval_seconds = parse_interval_seconds(body)?;
    // 默认仅关闭自动刷新（intervalSeconds=0）时不额外触发一次刷新；其余情况默认立即刷新一次。
    let default_reload = !matches!(interval_seconds, Some(0));
    let reload = body
        .get("reload")
        .and_then(Value::as_bool)
        .unwrap_or(default_reload);
    Ok(ReloadWebRequest {
        url,
        all,
        focus,
        reload,
        interval_seconds,
    })
}

fn focus_window_if_requested(app: &AppHandle, focus: bool) -> bool {
    if !focus {
        return false;
    }
    // macOS 上 App 可能整体隐藏（Dock / ⌘H），仅 show 单个窗口不够。
    #[cfg(target_os = "macos")]
    let _ = app.show();
    match main_window::focus_main_workspace_window(app) {
        Ok(()) => true,
        Err(e) => {
            eprintln!("[open_web] 聚焦主窗口失败：{e}");
            false
        }
    }
}

/// 派发「打开网页」事件。聚焦窗口失败只降级（事件已送达），不返回错误。
pub fn dispatch(app: &AppHandle, body: &Value) -> CResult<Value> {
    let req = parse_open_web_request(body)?;
    let mut payload = json!({
        "url": req.url,
        "focus": req.focus,
        "reload": req.reload,
        "source": "wise-cli",
    });
    if let Some(secs) = req.interval_seconds {
        payload["intervalSeconds"] = json!(secs);
    }
    main_window::emit_to_focused_main_workspace_window(app, OPEN_WEB_EVENT, payload);
    let focused = focus_window_if_requested(app, req.focus);
    let mut out = json!({
        "opened": true,
        "url": req.url,
        "focused": focused,
        "reload": req.reload,
    });
    if let Some(secs) = req.interval_seconds {
        out["intervalSeconds"] = json!(secs);
    }
    Ok(out)
}

/// 派发「刷新 / 自动刷新网页」事件。默认不抢焦点，避免 Agent 在对话中刷新预览时打断输入。
pub fn dispatch_reload(app: &AppHandle, body: &Value) -> CResult<Value> {
    let req = parse_reload_web_request(body)?;
    let mut payload = json!({
        "all": req.all,
        "focus": req.focus,
        "reload": req.reload,
        "source": "wise-cli",
    });
    if let Some(ref url) = req.url {
        payload["url"] = json!(url);
    }
    if let Some(secs) = req.interval_seconds {
        payload["intervalSeconds"] = json!(secs);
    }
    main_window::emit_to_focused_main_workspace_window(app, RELOAD_WEB_EVENT, payload);
    let focused = focus_window_if_requested(app, req.focus);
    let mut out = json!({
        "reloaded": req.reload,
        "all": req.all,
        "focused": focused,
    });
    if let Some(url) = req.url {
        out["url"] = json!(url);
    }
    if let Some(secs) = req.interval_seconds {
        out["intervalSeconds"] = json!(secs);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_http_urls_trims_and_defaults_to_focus() {
        let (url, focus) =
            open_web_payload(&json!({ "url": "  https://example.com/a?b=1  " })).unwrap();
        assert_eq!(url, "https://example.com/a?b=1");
        assert!(focus);
    }

    #[test]
    fn accepts_blank_new_tab_bare_host_and_search_text() {
        for input in ["about:blank", "example.com", "谷歌官网", "localhost:5173"] {
            assert_eq!(open_web_payload(&json!({ "url": input })).unwrap().0, input);
        }
        let (_, focus) = open_web_payload(&json!({ "url": "https://example.com", "focus": false })).unwrap();
        assert!(!focus);
    }

    #[test]
    fn rejects_dangerous_schemes_control_chars_and_bad_payloads() {
        for body in [
            json!({ "url": "javascript:alert(1)" }),
            json!({ "url": "DATA:text/html,x" }),
            json!({ "url": "file:///etc/passwd" }),
            json!({ "url": "https://example.com\nX" }),
            json!({ "url": "   " }),
            json!({ "url": "x".repeat(MAX_URL_CHARS + 1) }),
            json!({}),
            json!({ "url": 42 }),
        ] {
            assert!(
                open_web_payload(&body).is_err(),
                "should reject: {body}"
            );
        }
    }

    #[test]
    fn open_web_supports_reload_and_interval_seconds() {
        let req = parse_open_web_request(&json!({
            "url": "localhost:5173",
            "reload": true,
            "intervalSeconds": 10,
            "focus": false,
        }))
        .unwrap();
        assert_eq!(req.url, "localhost:5173");
        assert!(req.reload);
        assert!(!req.focus);
        assert_eq!(req.interval_seconds, Some(10));
    }

    #[test]
    fn reload_web_defaults_and_interval_controls() {
        let empty = parse_reload_web_request(&json!({})).unwrap();
        assert_eq!(empty.url, None);
        assert!(!empty.all);
        assert!(!empty.focus);
        assert!(empty.reload);
        assert_eq!(empty.interval_seconds, None);

        let disable = parse_reload_web_request(&json!({ "intervalSeconds": 0 })).unwrap();
        assert!(!disable.reload);
        assert_eq!(disable.interval_seconds, Some(0));

        let with_url = parse_reload_web_request(&json!({
            "url": "https://example.com",
            "interval": 30,
            "all": true,
            "focus": true,
        }))
        .unwrap();
        assert_eq!(with_url.url.as_deref(), Some("https://example.com"));
        assert!(with_url.all);
        assert!(with_url.focus);
        assert!(with_url.reload);
        assert_eq!(with_url.interval_seconds, Some(30));
    }

    #[test]
    fn reload_web_rejects_invalid_interval_and_url() {
        for body in [
            json!({ "intervalSeconds": 3601 }),
            json!({ "intervalSeconds": -1 }),
            json!({ "intervalSeconds": "10" }),
            json!({ "url": "javascript:alert(1)" }),
            json!({ "url": 123 }),
        ] {
            assert!(
                parse_reload_web_request(&body).is_err(),
                "should reject: {body}"
            );
        }
    }
}
