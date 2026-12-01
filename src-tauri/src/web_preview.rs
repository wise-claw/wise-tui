//! 应用内网页预览（web tab）：在主工作区窗口内嵌入子 webview 浏览任意 http(s) 页面。
//!
//! 与文件编辑器的只读文档预览 tab 同一心智模型：标签条内打开、⌘W 关闭、分屏各自独立。
//! 渲染走原生子 webview（而非 iframe），不受目标站点 X-Frame-Options / CSP frame-ancestors
//! 限制；子 webview 不匹配任何 capability 的 remote URL，远程页面拿不到 Tauri IPC，
//! 所有控制（导航/历史/缩放/几何）都由本模块的命令驱动，且只允许操作 `web-preview-`
//! 前缀的 label，避免触碰 main / mascot / hud 等应用自身 webview。
//!
//! 前进/后退可用性由本模块维护的每标签历史栈推断：
//! - `on_navigation` 对**所有框架**触发（wry 不过滤 iframe），故仅记录与当前条目同源的
//!   导航（覆盖 SPA pushState / hash），跨源 iframe 噪声被丢弃；
//! - `on_page_load`（didCommit/didFinish）仅主框架触发，作为权威信号无条件记录，
//!   跨源链接跳转与重定向最终态由它入栈，重复 URL 去重。

use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::webview::{Color, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};

pub const WEB_PREVIEW_LABEL_PREFIX: &str = "web-preview-";

const NAVIGATION_EVENT: &str = "web-preview://navigation";
const PAGE_LOAD_EVENT: &str = "web-preview://page-load";
const TITLE_EVENT: &str = "web-preview://title";
const NEW_WINDOW_EVENT: &str = "web-preview://new-window";

/// 历史栈上限：防止长会话无限增长。
const HISTORY_MAX_ENTRIES: usize = 256;

#[derive(Default)]
struct PreviewHistory {
    entries: Vec<String>,
    index: usize,
}

impl PreviewHistory {
    fn flags(&self) -> (bool, bool) {
        (self.index > 0, self.index + 1 < self.entries.len())
    }
}

fn histories() -> &'static Mutex<HashMap<String, PreviewHistory>> {
    static HISTORIES: OnceLock<Mutex<HashMap<String, PreviewHistory>>> = OnceLock::new();
    HISTORIES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn same_origin(a: &str, b: &str) -> bool {
    match (Url::parse(a), Url::parse(b)) {
        (Ok(x), Ok(y)) => x.origin() == y.origin(),
        _ => false,
    }
}

/// 记录一次导航并返回 (can_go_back, can_go_forward)。
/// `same_origin_only` 为 true 时（on_navigation 路径）仅接受与当前条目同源的 URL，
/// 过滤 iframe 子框架噪声；主框架 page-load 事件传 false 无条件记录。
fn record_navigation(history: &mut PreviewHistory, url: &str, same_origin_only: bool) -> (bool, bool) {
    let current = history.entries.get(history.index).cloned();
    if let Some(current_url) = &current {
        if current_url == url {
            return history.flags();
        }
        if same_origin_only && !same_origin(current_url, url) {
            return history.flags();
        }
    }
    if history.index > 0 && history.entries[history.index - 1] == url {
        history.index -= 1;
    } else if history.index + 1 < history.entries.len() && history.entries[history.index + 1] == url {
        history.index += 1;
    } else {
        history.entries.truncate(history.index + 1);
        history.entries.push(url.to_string());
        history.index = history.entries.len() - 1;
        if history.entries.len() > HISTORY_MAX_ENTRIES {
            history.entries.remove(0);
            history.index -= 1;
        }
    }
    history.flags()
}

fn history_flags(label: &str) -> (bool, bool) {
    histories()
        .lock()
        .ok()
        .and_then(|map| map.get(label).map(|h| h.flags()))
        .unwrap_or((false, false))
}

/// 校验本地 HTML 文件 URL：仅允许指向实际存在的 `.html` / `.htm` 普通文件，
/// 阻止通过 `file://` 读取 `/etc/passwd` 或任意非 HTML 本地文件。
fn is_allowed_local_html_file_url(url: &Url) -> bool {
    if url.scheme() != "file" {
        return false;
    }
    let Ok(path) = url.to_file_path() else {
        return false;
    };
    let ext_ok = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("html") || s.eq_ignore_ascii_case("htm"))
        .unwrap_or(false);
    ext_ok && path.is_file()
}

fn parse_http_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "无效的 URL".to_string())?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        // 新标签页起始地址；fragment 用于前端区分多个 blank tab。
        "about" if parsed.path() == "blank" => Ok(parsed),
        "file" if is_allowed_local_html_file_url(&parsed) => Ok(parsed),
        _ => Err("仅支持 http / https、about:blank 或本地 .html 文件地址".to_string()),
    }
}

/// 校验 label 前缀与字符集，并取回对应子 webview。所有命令共用此闸门，
/// 保证远程页面 / 前端调用都无法借本模块操作应用自身的 webview。
fn preview_webview(app: &AppHandle, label: &str) -> Result<tauri::Webview, String> {
    validate_label(label)?;
    app.get_webview(label)
        .ok_or_else(|| "网页预览不存在或已关闭".to_string())
}

fn validate_label(label: &str) -> Result<(), String> {
    if !label.starts_with(WEB_PREVIEW_LABEL_PREFIX)
        || label.len() > 100
        || !label
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("非法的网页预览标识".to_string());
    }
    Ok(())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NavigationPayload {
    label: String,
    url: String,
    can_go_back: bool,
    can_go_forward: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PageLoadPayloadOut {
    label: String,
    url: String,
    /// "started" | "finished"
    event: String,
}

#[derive(Clone, Serialize)]
struct TitlePayload {
    label: String,
    title: String,
}

#[derive(Clone, Serialize)]
struct NewWindowPayload {
    label: String,
    url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPreviewState {
    url: String,
    title: String,
    ready_state: String,
    can_go_back: bool,
    can_go_forward: bool,
}

/// 创建子 webview。幂等：label 已存在时直接返回（前端 keep-alive 重挂载复用）。
#[tauri::command]
pub fn web_preview_create(
    app: AppHandle,
    window_label: String,
    label: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    dark: bool,
) -> Result<(), String> {
    validate_label(&label)?;
    let parsed = parse_http_url(&url)?;
    if app.get_webview(&label).is_some() {
        return Ok(());
    }
    let window = app
        .get_window(&window_label)
        .ok_or_else(|| "目标窗口不存在".to_string())?;

    {
        let mut map = histories().lock().map_err(|_| "历史栈锁损坏".to_string())?;
        let entry = map.entry(label.clone()).or_default();
        if entry.entries.is_empty() {
            entry.entries.push(parsed.as_str().to_string());
        }
    }

    let nav_app = app.clone();
    let nav_label = label.clone();
    let nav_window = window_label.clone();
    let load_app = app.clone();
    let load_label = label.clone();
    let load_window = window_label.clone();
    let title_app = app.clone();
    let title_label = label.clone();
    let title_window = window_label.clone();
    let new_window_app = app.clone();
    let new_window_label = label.clone();
    let new_window_window = window_label.clone();
    let allow_local_html = parsed.scheme() == "file";

    let builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed))
        .background_color(if dark {
            Color(24, 24, 26, 255)
        } else {
            Color(255, 255, 255, 255)
        })
        .devtools(cfg!(debug_assertions))
        .on_navigation(move |url| {
            // 远程网页只允许 http(s)/about；本地 HTML 预览页额外允许同为 .html/.htm 的本地文件导航。
            let scheme_ok = matches!(url.scheme(), "http" | "https" | "about")
                || (allow_local_html && is_allowed_local_html_file_url(url));
            if !scheme_ok {
                return false;
            }
            let (can_go_back, can_go_forward) = histories()
                .lock()
                .ok()
                .and_then(|mut map| {
                    map.get_mut(&nav_label)
                        .map(|history| record_navigation(history, url.as_str(), true))
                })
                .unwrap_or((false, false));
            let _ = nav_app.emit_to(
                &nav_window,
                NAVIGATION_EVENT,
                NavigationPayload {
                    label: nav_label.clone(),
                    url: url.as_str().to_string(),
                    can_go_back,
                    can_go_forward,
                },
            );
            true
        })
        .on_page_load(move |_webview, payload| {
            let event = match payload.event() {
                PageLoadEvent::Started => "started",
                PageLoadEvent::Finished => "finished",
            };
            let url = payload.url().as_str().to_string();
            let (can_go_back, can_go_forward) = histories()
                .lock()
                .ok()
                .and_then(|mut map| {
                    map.get_mut(&load_label)
                        .map(|history| record_navigation(history, &url, false))
                })
                .unwrap_or((false, false));
            let _ = load_app.emit_to(
                &load_window,
                NAVIGATION_EVENT,
                NavigationPayload {
                    label: load_label.clone(),
                    url: url.clone(),
                    can_go_back,
                    can_go_forward,
                },
            );
            let _ = load_app.emit_to(
                &load_window,
                PAGE_LOAD_EVENT,
                PageLoadPayloadOut {
                    label: load_label.clone(),
                    url,
                    event: event.to_string(),
                },
            );
        })
        .on_document_title_changed(move |_webview, title| {
            let _ = title_app.emit_to(
                &title_window,
                TITLE_EVENT,
                TitlePayload {
                    label: title_label.clone(),
                    title,
                },
            );
        })
        .on_new_window(move |url, _features| {
            // target=_blank / window.open：不在子 webview 内弹窗，交回前端开新标签页。
            let _ = new_window_app.emit_to(
                &new_window_window,
                NEW_WINDOW_EVENT,
                NewWindowPayload {
                    label: new_window_label.clone(),
                    url: url.as_str().to_string(),
                },
            );
            NewWindowResponse::Deny
        });

    window
        .add_child(
            builder,
            LogicalPosition::new(x.max(0.0), y.max(0.0)),
            LogicalSize::new(width.max(1.0), height.max(1.0)),
        )
        .map_err(|e| format!("创建网页预览失败：{e}"))?;
    Ok(())
}

#[tauri::command]
pub fn web_preview_navigate(app: AppHandle, label: String, url: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    let parsed = parse_http_url(&url)?;
    webview.navigate(parsed).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_go_back(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    webview.eval("history.back()").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_go_forward(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    webview.eval("history.forward()").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_reload(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    webview.eval("location.reload()").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_stop(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    webview.eval("window.stop()").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_set_zoom(app: AppHandle, label: String, zoom: f64) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    let clamped = zoom.clamp(0.5, 3.0);
    webview.set_zoom(clamped).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_set_bounds(
    app: AppHandle,
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    if width < 1.0 || height < 1.0 {
        return webview.hide().map_err(|e| e.to_string());
    }
    webview
        .set_position(LogicalPosition::new(x.max(0.0), y.max(0.0)))
        .map_err(|e| e.to_string())?;
    webview
        .set_size(LogicalSize::new(width, height))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_set_visible(app: AppHandle, label: String, visible: bool) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    if visible {
        webview.show().map_err(|e| e.to_string())
    } else {
        webview.hide().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn web_preview_focus(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    webview.set_focus().map_err(|e| e.to_string())
}

/// 读取页面当前状态：URL / 标题 / readyState 来自页面内 JS（eval_with_callback 跨平台），
/// 前进/后退可用性来自本模块历史栈。eval 超时（页面崩溃 / 卡死）时回退 webview.url()。
#[tauri::command]
pub async fn web_preview_read_state(app: AppHandle, label: String) -> Result<WebPreviewState, String> {
    let webview = preview_webview(&app, &label)?;
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    // eval_with_callback 要求 Fn（可能多次调用），oneshot Sender 只能消费一次，用 Mutex<Option> 取走。
    let tx = Mutex::new(Some(tx));
    webview
        .eval_with_callback(
            "JSON.stringify({url:location.href,title:document.title||'',readyState:document.readyState})",
            move |result| {
                if let Ok(mut guard) = tx.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(result);
                    }
                }
            },
        )
        .map_err(|e| e.to_string())?;
    let raw = tokio::time::timeout(Duration::from_millis(2000), rx)
        .await
        .ok()
        .and_then(|r| r.ok());
    let mut url = String::new();
    let mut title = String::new();
    let mut ready_state = String::new();
    if let Some(raw) = raw {
        // 回调结果是「JSON 序列化后的 JS 返回值」：JS 返回字符串时外层还有一层引号。
        let parsed: Option<serde_json::Value> = serde_json::from_str(&raw).ok();
        let inner = match parsed {
            Some(serde_json::Value::String(s)) => serde_json::from_str(&s).ok(),
            other => other,
        };
        if let Some(serde_json::Value::Object(map)) = inner {
            if let Some(serde_json::Value::String(v)) = map.get("url") {
                url = v.clone();
            }
            if let Some(serde_json::Value::String(v)) = map.get("title") {
                title = v.clone();
            }
            if let Some(serde_json::Value::String(v)) = map.get("readyState") {
                ready_state = v.clone();
            }
        }
    }
    if url.is_empty() {
        url = webview.url().map(|u| u.as_str().to_string()).unwrap_or_default();
    }
    let (can_go_back, can_go_forward) = history_flags(&label);
    Ok(WebPreviewState {
        url,
        title,
        ready_state,
        can_go_back,
        can_go_forward,
    })
}

#[tauri::command]
pub fn web_preview_close(app: AppHandle, label: String) -> Result<(), String> {
    validate_label(&label)?;
    if let Some(webview) = app.get_webview(&label) {
        let _ = webview.close();
    }
    if let Ok(mut map) = histories().lock() {
        map.remove(&label);
    }
    Ok(())
}

/// 关闭指定窗口内的全部网页预览子 webview。前端运行时初始化时调用：
/// Vite HMR / 前端重载会丢失内存 registry，残留的子 webview 必须清掉再重建。
/// 按窗口过滤，避免多主窗（main / main-dock-*）互相清理对方的预览。
/// 清理已不存在子 webview 的历史栈条目（供窗口销毁时调用，避免辅助窗关闭后 HISTORIES 残留）。
pub(crate) fn prune_orphaned_histories(app: &AppHandle) {
    if let Ok(mut map) = histories().lock() {
        map.retain(|label, _| {
            !label.starts_with(WEB_PREVIEW_LABEL_PREFIX) || app.get_webview(label).is_some()
        });
    }
}

#[tauri::command]
pub fn web_preview_close_all(app: AppHandle, window_label: String) -> Result<(), String> {
    for (webview_label, webview) in app.webviews() {
        if webview_label.starts_with(WEB_PREVIEW_LABEL_PREFIX)
            && webview.window().label() == window_label
        {
            let _ = webview.close();
        }
    }
    prune_orphaned_histories(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flags(h: &PreviewHistory) -> (bool, bool) {
        h.flags()
    }

    #[test]
    fn push_then_back_then_forward() {
        let mut h = PreviewHistory::default();
        assert_eq!(record_navigation(&mut h, "https://a.dev/", false), (false, false));
        assert_eq!(record_navigation(&mut h, "https://a.dev/p2", false), (true, false));
        assert_eq!(record_navigation(&mut h, "https://a.dev/p3", false), (true, false));
        // 后退：命中前一条目
        assert_eq!(record_navigation(&mut h, "https://a.dev/p2", false), (true, true));
        assert_eq!(h.index, 1);
        // 前进：命中后一条目
        assert_eq!(record_navigation(&mut h, "https://a.dev/p3", false), (true, false));
        assert_eq!(h.index, 2);
    }

    #[test]
    fn reload_same_url_does_not_push() {
        let mut h = PreviewHistory::default();
        record_navigation(&mut h, "https://a.dev/", false);
        record_navigation(&mut h, "https://a.dev/p2", false);
        let before = h.entries.len();
        record_navigation(&mut h, "https://a.dev/p2", false);
        assert_eq!(h.entries.len(), before);
        assert_eq!(flags(&h), (true, false));
    }

    #[test]
    fn new_navigation_truncates_forward() {
        let mut h = PreviewHistory::default();
        record_navigation(&mut h, "https://a.dev/", false);
        record_navigation(&mut h, "https://a.dev/p2", false);
        record_navigation(&mut h, "https://a.dev/", false); // back
        assert_eq!(flags(&h), (false, true));
        record_navigation(&mut h, "https://a.dev/other", false);
        assert_eq!(flags(&h), (true, false));
        assert_eq!(h.entries.len(), 2);
    }

    #[test]
    fn same_origin_only_filters_cross_origin_iframes() {
        let mut h = PreviewHistory::default();
        record_navigation(&mut h, "https://a.dev/", false);
        // on_navigation 路径：跨源 iframe 不入栈
        record_navigation(&mut h, "https://ads.example/x", true);
        assert_eq!(h.entries.len(), 1);
        // 同源 SPA pushState 入栈
        record_navigation(&mut h, "https://a.dev/spa", true);
        assert_eq!(h.entries.len(), 2);
        // 主框架 page-load 路径：跨源跳转入栈
        record_navigation(&mut h, "https://b.dev/", false);
        assert_eq!(h.entries.len(), 3);
    }

    #[test]
    fn history_cap() {
        let mut h = PreviewHistory::default();
        for i in 0..(HISTORY_MAX_ENTRIES + 10) {
            record_navigation(&mut h, &format!("https://a.dev/{i}"), false);
        }
        assert_eq!(h.entries.len(), HISTORY_MAX_ENTRIES);
        assert_eq!(h.index, HISTORY_MAX_ENTRIES - 1);
        assert_eq!(flags(&h), (true, false));
    }

    #[test]
    fn label_validation() {
        assert!(validate_label("web-preview-abc-123").is_ok());
        assert!(validate_label("main").is_err());
        assert!(validate_label("web-preview-../main").is_err());
        assert!(validate_label("web-preview-").is_ok());
    }

    #[test]
    fn url_validation() {
        assert!(parse_http_url("https://example.com").is_ok());
        assert!(parse_http_url("http://example.com").is_ok());
        assert!(parse_http_url("about:blank").is_ok());
        assert!(parse_http_url("about:blank#wabc-1").is_ok());
        assert!(parse_http_url("about:srcdoc").is_err());
        assert!(parse_http_url("file:///etc/passwd").is_err());
        assert!(parse_http_url("file:///nonexistent-wise-preview.html").is_err());
        assert!(parse_http_url("javascript:alert(1)").is_err());
        assert!(parse_http_url("tauri://localhost").is_err());
        assert!(parse_http_url("not a url").is_err());

        let tmp_path = std::env::temp_dir().join("wise-web-preview-local-test.html");
        let _ = std::fs::write(&tmp_path, "<!doctype html><title>ok</title>");
        if let Ok(file_url) = Url::from_file_path(&tmp_path) {
            assert!(parse_http_url(file_url.as_str()).is_ok());
        }
        let _ = std::fs::remove_file(&tmp_path);
    }
}