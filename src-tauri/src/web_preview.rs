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
use std::collections::{HashMap, VecDeque};
#[cfg(not(target_os = "macos"))]
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::webview::{Color, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};

pub const WEB_PREVIEW_LABEL_PREFIX: &str = "web-preview-";

/// The opener's default window listener calls preventDefault on _blank
/// links even in remote previews, before WebKit can create the child tab.
/// Keep the upstream listener intact for every other Wise surface.
pub(crate) fn workbench_link_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri::plugin::Plugin;
    let builder = tauri::plugin::Builder::new("wise-workbench-links");
    let Some(init) = tauri_plugin_opener::init::<R>().initialization_script_2() else {
        return builder.build();
    };
    builder
        .js_init_script(format!(
            "if (!window.__TAURI_INTERNALS__.metadata.currentWebview.label.startsWith('{WEB_PREVIEW_LABEL_PREFIX}')) {{\n{}\n}}",
            init.script
        ))
        .build()
}

/// 内嵌浏览器（Wise 浏览）专用持久化存储标识（固定 UUID v5 布局，不可随意变更）：
/// - macOS 14+ 映射到独立持久化 `WKWebsiteDataStore::dataStoreForIdentifier`，
///   所有 `web-preview-*` 标签页与窗口共享 Cookie / localStorage / IndexedDB 登录态，
///   跨标签关闭与应用重启持续保留，且与主应用 `defaultDataStore` 隔离（清除登录态不会误伤主应用数据）。
/// - macOS < 14 由 wry 自动回退 `defaultDataStore`。
#[cfg(target_os = "macos")]
const WEB_PREVIEW_DATA_STORE_ID: [u8; 16] = [
    0x57, 0x69, 0x73, 0x65, // "Wise"
    0x57, 0x65, 0x50, 0x72, // "WePr" (version 5 nibble = 0x50)
    0x8b, 0x65, 0x65, 0x70, // variant 1 (0x80..0xbf) + "eep"
    0x41, 0x75, 0x74, 0x68, // "Auth"
];

/// macOS WKWebView 默认 UA 不含 `Version/... Safari/...`，Google / GitHub / 部分 SSO 登录页会拦截裸 WebView。
/// 补齐标准桌面 Safari UA 以保证常见站点登录流程正常。
#[cfg(target_os = "macos")]
const WEB_PREVIEW_MACOS_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

/// Windows (WebView2) / Linux (WebKitGTK) 专用持久化用户数据目录名：
/// - Linux WebKitGTK 仅在显式提供 `data_directory` 时才启用 Cookie 持久化文件；
/// - Windows WebView2 使用独立用户数据目录，与主应用隔离且跨重启保留登录态。
#[cfg(not(target_os = "macos"))]
const WEB_PREVIEW_PROFILE_DIR_NAME: &str = "web-preview-profile";

const NAVIGATION_EVENT: &str = "web-preview://navigation";
const PAGE_LOAD_EVENT: &str = "web-preview://page-load";
const TITLE_EVENT: &str = "web-preview://title";
const NEW_WINDOW_EVENT: &str = "web-preview://new-window";
const CLOSE_TAB_EVENT: &str = "web-preview://close-tab";
const LOAD_ERROR_EVENT: &str = "web-preview://load-error";
const PROCESS_TERMINATED_EVENT: &str = "web-preview://process-terminated";
const PREVIEW_ACTION_SCHEME: &str = "wise-preview-action";
pub const AUTOMATION_EVENT: &str = "web-preview://automation";

/// 渲染进程异常退出的自动恢复熔断窗口：60 秒内最多自动 reload 2 次。
const CRASH_WINDOW: Duration = Duration::from_secs(60);
const MAX_AUTO_CRASH_RECOVERIES: usize = 2;

/// 历史栈上限：防止长会话无限增长。
const HISTORY_MAX_ENTRIES: usize = 256;

#[derive(Clone, Debug)]
pub(crate) struct PreviewLoadError {
    pub url: String,
    pub domain: String,
    pub code: isize,
    pub message: String,
    pub seq: u64,
    #[allow(dead_code)]
    pub at_ms: u64,
}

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

#[derive(Clone, Default)]
pub(crate) struct PreviewRuntimeMeta {
    pub window_label: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub visible: bool,
    pub last_finished_ms: u64,
    pub page_load_seq: u64,
    pub last_load_error: Option<PreviewLoadError>,
    crash_timestamps: VecDeque<Instant>,
    created_seq: u64,
    initial_url: String,
    popup_seq: u64,
    popup_url: String,
}

fn runtime_metas() -> &'static Mutex<HashMap<String, PreviewRuntimeMeta>> {
    static METAS: OnceLock<Mutex<HashMap<String, PreviewRuntimeMeta>>> = OnceLock::new();
    METAS.get_or_init(|| Mutex::new(HashMap::new()))
}

static WINDOW_EVENT_SEQ: AtomicU64 = AtomicU64::new(1);
static CLOSE_ACTION_NONCE_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_close_action_nonce() -> String {
    let seq = CLOSE_ACTION_NONCE_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{:x}-{seq}", now_epoch_ms())
}

fn build_close_tab_shortcut_init_js(nonce: &str) -> String {
    format!(
        r#"(function(){{
  if (window.__wiseCloseTabShortcutInstalled) return;
  window.__wiseCloseTabShortcutInstalled = true;
  window.addEventListener('keydown', function(ev) {{
    if (!ev || !ev.isTrusted || ev.defaultPrevented || ev.isComposing || ev.repeat) return;
    if (ev.altKey || ev.shiftKey) return;
    if (!(ev.metaKey || ev.ctrlKey)) return;
    if (ev.code !== 'KeyW' && ev.key !== 'w' && ev.key !== 'W') return;
    ev.preventDefault();
    ev.stopPropagation();
    try {{ window.location.href = '{PREVIEW_ACTION_SCHEME}://close-tab/{nonce}'; }} catch (_) {{}}
  }}, true);
}})();"#
    )
}

fn state_notify() -> &'static tokio::sync::Notify {
    static NOTIFY: OnceLock<tokio::sync::Notify> = OnceLock::new();
    NOTIFY.get_or_init(tokio::sync::Notify::new)
}

/// 通知正在等待标签页创建/页面加载/新窗口的自动化协程立即唤醒（<1ms 响应，替代纯轮询）。
pub(crate) fn notify_state_change() {
    state_notify().notify_waiters();
}

pub(crate) async fn wait_state_change_or_timeout(timeout: Duration) {
    let notified = state_notify().notified();
    let _ = tokio::time::timeout(timeout, notified).await;
}

fn active_label_slot() -> &'static Mutex<Option<String>> {
    static ACTIVE: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(None))
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn set_active_preview_label(label: &str) {
    if let Ok(mut slot) = active_label_slot().lock() {
        *slot = Some(label.to_string());
    }
}

pub(crate) fn current_new_window_seq(label: &str) -> u64 {
    runtime_metas()
        .lock()
        .ok()
        .and_then(|metas| metas.get(label).map(|meta| meta.popup_seq))
        .unwrap_or_default()
}

fn record_new_window_event(label: &str, url: &str) {
    if let Ok(mut metas) = runtime_metas().lock() {
        if let Some(meta) = metas.get_mut(label) {
            meta.popup_seq = WINDOW_EVENT_SEQ.fetch_add(1, Ordering::Relaxed);
            meta.popup_url = url.to_owned();
        }
    }
    notify_state_change();
}

// Compare the creation URL, which survives redirects. Never choose a tab
// merely because it became active or another window happened to open it.
pub(crate) fn new_window_candidate(source: &str, previous: u64) -> Option<(String, bool)> {
    let metas = runtime_metas().lock().ok()?;
    let opener = metas.get(source)?;
    if opener.popup_seq <= previous || opener.popup_url.is_empty() {
        return None;
    }
    let mut candidates = metas.iter().filter(|(_, tab)| {
        tab.created_seq > opener.popup_seq
            && tab.window_label == opener.window_label
            && tab.initial_url == opener.popup_url
            && !tab.url.starts_with("about:blank")
    });
    let (label, tab) = candidates.next()?;
    if candidates.next().is_some() {
        return None;
    }
    Some((label.clone(), tab.loading))
}

pub(crate) fn clear_active_preview_label_if(label: &str) {
    if let Ok(mut slot) = active_label_slot().lock() {
        if slot.as_deref() == Some(label) {
            *slot = None;
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPreviewTabInfo {
    pub label: String,
    pub window_label: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub visible: bool,
    pub active: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutomationStatePayload {
    label: String,
    active: bool,
    action: String,
    detail: Option<String>,
    timestamp: u64,
}

pub(crate) fn emit_automation_state(
    app: &AppHandle,
    label: &str,
    active: bool,
    action: &str,
    detail: Option<&str>,
) {
    let window_label = runtime_metas()
        .lock()
        .ok()
        .and_then(|m| m.get(label).map(|meta| meta.window_label.clone()))
        .or_else(|| app.get_webview(label).map(|wv| wv.window().label().to_string()))
        .unwrap_or_else(|| "main".to_string());
    let payload = AutomationStatePayload {
        label: label.to_string(),
        active,
        action: action.to_string(),
        detail: detail.map(str::to_string),
        timestamp: now_epoch_ms(),
    };
    let _ = app.emit_to(&window_label, AUTOMATION_EVENT, payload);
}

/// 通知前端关闭与指定子 webview 对应的标签页（例如由 `wise web close` 触发的后端关闭）。
pub(crate) fn emit_close_tab(app: &AppHandle, label: &str) {
    let window_label = runtime_metas()
        .lock()
        .ok()
        .and_then(|m| m.get(label).map(|meta| meta.window_label.clone()))
        .or_else(|| app.get_webview(label).map(|wv| wv.window().label().to_string()))
        .unwrap_or_else(|| "main".to_string());
    let _ = app.emit_to(
        &window_label,
        CLOSE_TAB_EVENT,
        CloseTabPayload {
            label: label.to_string(),
        },
    );
}

pub(crate) fn list_preview_tabs(app: &AppHandle) -> Vec<WebPreviewTabInfo> {
    let active_label = active_label_slot()
        .lock()
        .ok()
        .and_then(|s| s.clone());
    let metas = runtime_metas()
        .lock()
        .ok()
        .map(|m| m.clone())
        .unwrap_or_default();
    let mut tabs: Vec<WebPreviewTabInfo> = app
        .webviews()
        .into_iter()
        .filter(|(label, _)| label.starts_with(WEB_PREVIEW_LABEL_PREFIX))
        .map(|(label, wv)| {
            let meta = metas.get(&label);
            let url = meta
                .map(|m| m.url.clone())
                .filter(|u| !u.is_empty())
                .unwrap_or_else(|| tracked_url(&label));
            let title = meta.map(|m| m.title.clone()).unwrap_or_default();
            let loading = meta.map(|m| m.loading).unwrap_or(false);
            let visible = meta.map(|m| m.visible).unwrap_or(true);
            let window_label = meta
                .map(|m| m.window_label.clone())
                .filter(|w| !w.is_empty())
                .unwrap_or_else(|| wv.window().label().to_string());
            let (can_go_back, can_go_forward) = history_flags(&label);
            let active = active_label.as_deref() == Some(label.as_str());
            WebPreviewTabInfo {
                label,
                window_label,
                url,
                title,
                loading,
                visible,
                active,
                can_go_back,
                can_go_forward,
            }
        })
        .collect();
    tabs.sort_by(|a, b| b.active.cmp(&a.active).then_with(|| b.visible.cmp(&a.visible)).then_with(|| a.label.cmp(&b.label)));
    tabs
}

pub(crate) fn resolve_target_preview_label(
    app: &AppHandle,
    requested: Option<&str>,
) -> Result<String, String> {
    if let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = if raw.starts_with(WEB_PREVIEW_LABEL_PREFIX) {
            raw.to_string()
        } else {
            format!("{WEB_PREVIEW_LABEL_PREFIX}{raw}")
        };
        validate_label(&candidate)?;
        if app.get_webview(&candidate).is_some() {
            return Ok(candidate);
        }
        return Err(format!("内置浏览器标签页不存在或已关闭：{candidate}"));
    }
    if let Some(active) = active_label_slot().lock().ok().and_then(|s| s.clone()) {
        if app.get_webview(&active).is_some() {
            return Ok(active);
        }
    }
    let tabs = list_preview_tabs(app);
    if let Some(tab) = tabs
        .iter()
        .find(|t| t.visible && !t.url.starts_with("about:blank"))
        .or_else(|| tabs.iter().find(|t| !t.url.starts_with("about:blank")))
        .or_else(|| tabs.first())
    {
        return Ok(tab.label.clone());
    }
    Err("当前没有已打开的内置浏览器标签页，请先执行 `wise web open <url>`".to_string())
}

pub(crate) fn preview_webview_checked(
    app: &AppHandle,
    label: &str,
) -> Result<tauri::Webview, String> {
    preview_webview(app, label)
}

pub(crate) fn parse_preview_url(raw: &str) -> Result<Url, String> {
    parse_http_url(raw)
}

pub(crate) fn last_page_load_finished_ms(label: &str) -> u64 {
    runtime_metas()
        .lock()
        .ok()
        .and_then(|m| m.get(label).map(|meta| meta.last_finished_ms))
        .unwrap_or(0)
}

pub(crate) fn page_load_seq(label: &str) -> u64 {
    runtime_metas()
        .lock()
        .ok()
        .and_then(|m| m.get(label).map(|meta| meta.page_load_seq))
        .unwrap_or(0)
}

/// 纯函数：判定 WebContent 进程崩溃后是否允许自动重新加载（60s 滑动窗口内最多 2 次）。
pub(crate) fn should_auto_recover_process_crash(
    timestamps: &mut VecDeque<Instant>,
    now: Instant,
) -> (bool, usize) {
    while let Some(front) = timestamps.front() {
        if now.saturating_duration_since(*front) > CRASH_WINDOW {
            timestamps.pop_front();
        } else {
            break;
        }
    }
    timestamps.push_back(now);
    let count = timestamps.len();
    (count <= MAX_AUTO_CRASH_RECOVERIES, count)
}

pub(crate) fn record_load_error(
    app: &AppHandle,
    window_label: &str,
    label: &str,
    url: String,
    domain: String,
    code: isize,
    message: String,
) {
    let at_ms = now_epoch_ms();
    if let Ok(mut metas) = runtime_metas().lock() {
        let Some(meta) = metas.get_mut(label) else {
            return;
        };
        meta.loading = false;
        meta.page_load_seq = meta.page_load_seq.wrapping_add(1);
        let seq = meta.page_load_seq;
        meta.last_load_error = Some(PreviewLoadError {
            url: url.clone(),
            domain: domain.clone(),
            code,
            message: message.clone(),
            seq,
            at_ms,
        });
    }
    notify_state_change();
    let _ = app.emit_to(
        window_label,
        LOAD_ERROR_EVENT,
        LoadErrorPayload {
            label: label.to_string(),
            url,
            domain,
            code,
            message,
        },
    );
}

pub(crate) fn last_load_error_since(label: &str, after_seq: u64) -> Option<PreviewLoadError> {
    runtime_metas()
        .lock()
        .ok()
        .and_then(|m| {
            m.get(label)
                .and_then(|meta| meta.last_load_error.as_ref())
                .filter(|err| err.seq > after_seq)
                .cloned()
        })
}

pub(crate) fn clear_load_error(label: &str) {
    if let Ok(mut metas) = runtime_metas().lock() {
        if let Some(meta) = metas.get_mut(label) {
            meta.last_load_error = None;
        }
    }
}

/// 处理 WebContent 渲染进程崩溃：清理自动化运行时缓存并按熔断策略决定是否自动 reload。
pub(crate) fn handle_process_terminated(
    app: &AppHandle,
    window_label: &str,
    label: &str,
) -> bool {
    crate::web_automation::on_webview_process_terminated(label);
    let now = Instant::now();
    let at_ms = now_epoch_ms();
    let (recovered, crash_count, url) = {
        let Ok(mut metas) = runtime_metas().lock() else {
            return false;
        };
        let Some(meta) = metas.get_mut(label) else {
            return false;
        };
        let (should_reload, count) = should_auto_recover_process_crash(&mut meta.crash_timestamps, now);
        meta.page_load_seq = meta.page_load_seq.wrapping_add(1);
        let seq = meta.page_load_seq;
        if should_reload {
            meta.loading = true;
            meta.last_load_error = None;
        } else {
            meta.loading = false;
            meta.last_load_error = Some(PreviewLoadError {
                url: meta.url.clone(),
                domain: "WebKitProcess".to_string(),
                code: -1,
                message: "网页渲染进程多次异常退出，请手动重试或重新加载".to_string(),
                seq,
                at_ms,
            });
        }
        (should_reload, count, meta.url.clone())
    };
    notify_state_change();
    let error = if recovered {
        None
    } else {
        Some("网页渲染进程多次异常退出，请手动重试或重新加载".to_string())
    };
    let _ = app.emit_to(
        window_label,
        PROCESS_TERMINATED_EVENT,
        ProcessTerminatedPayload {
            label: label.to_string(),
            url,
            recovered,
            crash_count,
            error,
        },
    );
    recovered
}

/// 返回后端追踪的标签页 URL（来自创建/导航/页面加载回调）。
/// 禁止改用 wry 的 `Webview::url()`：macOS 上 WKWebView 在首次导航提交前或关闭过程中
/// `URL()` 为 nil，wry 0.57 的 `url_from_webview` 直接 `unwrap()` 会使整个应用 panic。
pub(crate) fn tracked_url(label: &str) -> String {
    runtime_metas()
        .lock()
        .ok()
        .and_then(|m| m.get(label).map(|meta| meta.url.clone()))
        .unwrap_or_default()
}

pub(crate) fn webview_tracked_url(webview: &tauri::Webview) -> String {
    tracked_url(webview.label())
}

/// 比较追踪 URL 与给定 URL，未知（空）时不视为变化，避免 panic 的替代逻辑误报。
pub(crate) fn tracked_url_changed(webview: &tauri::Webview, previous: &str) -> bool {
    let current = webview_tracked_url(webview);
    !current.is_empty() && current != previous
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
struct CloseTabPayload {
    label: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoadErrorPayload {
    label: String,
    url: String,
    domain: String,
    code: isize,
    message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessTerminatedPayload {
    label: String,
    url: String,
    recovered: bool,
    crash_count: usize,
    error: Option<String>,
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

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPreviewClearResult {
    /// "site" | "all"
    scope: String,
    /// 按站点清理或回退逐条删 Cookie 时移除的 Cookie 数量（整库清理时为 None）。
    cleared_cookies: Option<usize>,
}

/// 判断 Cookie 的 domain 是否归属于目标主机（兼容 `.example.com` 通配父域）。
fn cookie_matches_host(cookie_domain: &str, host: &str) -> bool {
    let domain = cookie_domain.trim().trim_start_matches('.').to_ascii_lowercase();
    let host = host.trim().trim_start_matches('.').to_ascii_lowercase();
    if domain.is_empty() || host.is_empty() {
        return false;
    }
    if host == domain {
        return true;
    }
    host.ends_with(&format!(".{domain}"))
}

#[cfg(target_os = "macos")]
fn macos_major_version() -> Option<u32> {
    let mut buf = [0u8; 64];
    let mut len = buf.len();
    let name = b"kern.osproductversion\0";
    let rc = unsafe {
        libc::sysctlbyname(
            name.as_ptr() as *const libc::c_char,
            buf.as_mut_ptr() as *mut libc::c_void,
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || len == 0 {
        return None;
    }
    let slice = &buf[..len.saturating_sub(1)];
    let version = std::str::from_utf8(slice).ok()?;
    version.split('.').next()?.parse::<u32>().ok()
}

/// macOS 14+ 才支持 `WKWebsiteDataStore::dataStoreForIdentifier` 独立存储；
/// 低版本会回退共享 `defaultDataStore`，此时不可调用 `clear_all_browsing_data` 以免误清主应用 localStorage。
#[cfg(target_os = "macos")]
fn has_isolated_web_preview_store() -> bool {
    macos_major_version().map(|v| v >= 14).unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
fn web_preview_profile_dir(app: &AppHandle) -> Option<PathBuf> {
    let base = app
        .path()
        .app_local_data_dir()
        .ok()
        .or_else(|| dirs::data_local_dir().map(|d| d.join("com.wise.desktop")))?;
    let dir = base.join(WEB_PREVIEW_PROFILE_DIR_NAME);
    if let Err(err) = std::fs::create_dir_all(&dir) {
        eprintln!("[web_preview] create profile dir failed: {err}");
        return None;
    }
    Some(dir)
}

/// 为内嵌浏览器子 webview 配置跨标签/跨重启共享的持久化存储（非无痕）。
fn apply_persistent_session_config<R: tauri::Runtime>(
    app: &AppHandle<R>,
    builder: WebviewBuilder<R>,
) -> WebviewBuilder<R> {
    let builder = builder.incognito(false);
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        builder
            .data_store_identifier(WEB_PREVIEW_DATA_STORE_ID)
            .user_agent(WEB_PREVIEW_MACOS_USER_AGENT)
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(dir) = web_preview_profile_dir(app) {
            builder.data_directory(dir)
        } else {
            builder
        }
    }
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
    if let Ok(mut metas) = runtime_metas().lock() {
        metas.insert(
            label.clone(),
            PreviewRuntimeMeta {
                window_label: window_label.clone(),
                url: parsed.as_str().to_string(),
                title: String::new(),
                loading: parsed.scheme() != "about",
                visible: true,
                last_finished_ms: 0,
                page_load_seq: 1,
                created_seq: WINDOW_EVENT_SEQ.fetch_add(1, Ordering::Relaxed),
                initial_url: parsed.as_str().to_owned(),
                ..Default::default()
            },
        );
    }
    set_active_preview_label(&label);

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
    let close_action_nonce = next_close_action_nonce();
    let close_action_path = format!("/{close_action_nonce}");
    let close_tab_init_js = build_close_tab_shortcut_init_js(&close_action_nonce);

    let builder = apply_persistent_session_config(
        &app,
        WebviewBuilder::new(&label, WebviewUrl::External(parsed)),
    )
    .background_color(if dark {
            Color(24, 24, 26, 255)
        } else {
            Color(255, 255, 255, 255)
        })
        .devtools(cfg!(debug_assertions))
        .initialization_script(crate::web_automation::compacted_early_diagnostics_js())
        .initialization_script(&close_tab_init_js)
        .on_navigation(move |url| {
            // 子 WebView 内按 ⌘W / Ctrl+W 通过带随机 nonce 的内部 scheme 通知宿主关当前 tab，
            // 始终拦截返回 false，不触发真实页面跳转。
            if url.scheme() == PREVIEW_ACTION_SCHEME {
                if url.host_str() == Some("close-tab") && url.path() == close_action_path {
                    crate::main_window::focus_primary_webview_of_focused_main_workspace_window(
                        &nav_app,
                    );
                    let _ = nav_app.emit_to(
                        &nav_window,
                        CLOSE_TAB_EVENT,
                        CloseTabPayload {
                            label: nav_label.clone(),
                        },
                    );
                }
                return false;
            }
            // on_navigation 会拦截包含 iframe 在内的所有框架导航：放行子框架常见的
            // about / blob / data / javascript 协议（如富文本编辑器 UEditor 的脚本 iframe），
            // 同时继续阻止 tauri / ipc / 非白名单 file 等敏感协议。
            let scheme_ok = matches!(
                url.scheme(),
                "http" | "https" | "about" | "blob" | "data" | "javascript"
            ) || (allow_local_html && is_allowed_local_html_file_url(url));
            if !scheme_ok {
                return false;
            }
            // 仅对同源 http(s)/本地 HTML 导航更新历史并通知前端地址栏；
            // about:blank / about:srcdoc / blob / data / javascript 及跨源 iframe 静默放行，
            // 避免子框架覆盖地址栏或把页面误判为空白起始页；跨源主框架跳转由 on_page_load 权威上报。
            let trackable = matches!(url.scheme(), "http" | "https")
                || (allow_local_html && is_allowed_local_html_file_url(url));
            if !trackable {
                return true;
            }
            let nav_update = histories().lock().ok().and_then(|mut map| {
                let history = map.get_mut(&nav_label)?;
                if let Some(current_url) = history.entries.get(history.index) {
                    if !same_origin(current_url, url.as_str()) {
                        return None;
                    }
                }
                Some(record_navigation(history, url.as_str(), true))
            });
            if let Some((can_go_back, can_go_forward)) = nav_update {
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
            }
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
            if let Ok(mut metas) = runtime_metas().lock() {
                // A final load callback can arrive after close. Never recreate a removed tab.
                let Some(meta) = metas.get_mut(&load_label) else { return };
                meta.url = url.clone();
                meta.loading = event == "started";
                meta.last_load_error = None;
                meta.page_load_seq = meta.page_load_seq.wrapping_add(1);
                if event == "finished" {
                    meta.last_finished_ms = now_epoch_ms();
                }
            }
            notify_state_change();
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
            if let Ok(mut metas) = runtime_metas().lock() {
                if let Some(meta) = metas.get_mut(&title_label) {
                    meta.title = title.clone();
                }
            }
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
            record_new_window_event(&new_window_label, url.as_str());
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
        .map_err(|e| {
            if app.get_webview(&label).is_none() {
                cleanup_preview_state(&label);
            }
            format!("创建网页预览失败：{e}")
        })?;
    #[cfg(target_os = "macos")]
    if let Some(wv) = app.get_webview(&label) {
        crate::web_preview_macos::install_delegate_proxy(
            &wv,
            app.clone(),
            window_label.clone(),
            label.clone(),
        );
    }
    notify_state_change();
    Ok(())
}

#[tauri::command]
pub fn web_preview_navigate(app: AppHandle, label: String, url: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    let parsed = parse_http_url(&url)?;
    set_active_preview_label(&label);
    if let Ok(mut metas) = runtime_metas().lock() {
        if let Some(meta) = metas.get_mut(&label) {
            meta.url = parsed.as_str().to_string();
            meta.loading = true;
            meta.last_load_error = None;
            meta.page_load_seq = meta.page_load_seq.wrapping_add(1);
        }
    }
    notify_state_change();
    webview.navigate(parsed).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_go_back(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    #[cfg(target_os = "macos")]
    {
        return crate::web_preview_macos::native_go_back(&webview);
    }
    #[cfg(not(target_os = "macos"))]
    webview.eval("history.back()").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_go_forward(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    #[cfg(target_os = "macos")]
    {
        return crate::web_preview_macos::native_go_forward(&webview);
    }
    #[cfg(not(target_os = "macos"))]
    webview.eval("history.forward()").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_reload(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    clear_load_error(&label);
    if let Ok(mut metas) = runtime_metas().lock() {
        if let Some(meta) = metas.get_mut(&label) {
            meta.loading = true;
            meta.page_load_seq = meta.page_load_seq.wrapping_add(1);
        }
    }
    notify_state_change();
    #[cfg(target_os = "macos")]
    {
        return crate::web_preview_macos::native_reload(&webview);
    }
    #[cfg(not(target_os = "macos"))]
    webview.eval("location.reload()").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn web_preview_stop(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    if let Ok(mut metas) = runtime_metas().lock() {
        if let Some(meta) = metas.get_mut(&label) {
            meta.loading = false;
        }
    }
    notify_state_change();
    #[cfg(target_os = "macos")]
    {
        return crate::web_preview_macos::native_stop(&webview);
    }
    #[cfg(not(target_os = "macos"))]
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
    if let Ok(mut metas) = runtime_metas().lock() {
        if let Some(meta) = metas.get_mut(&label) {
            meta.visible = visible;
        }
    }
    if visible {
        set_active_preview_label(&label);
        webview.show().map_err(|e| e.to_string())
    } else {
        webview.hide().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn web_preview_focus(app: AppHandle, label: String) -> Result<(), String> {
    let webview = preview_webview(&app, &label)?;
    set_active_preview_label(&label);
    webview.set_focus().map_err(|e| e.to_string())
}

/// 读取页面当前状态：
/// - macOS 直接读取原生 `WKWebView` 属性（零 JS 执行、零 nil 解包崩溃）；
/// - 其它平台通过 `eval_with_callback` 读取并超时回退追踪 URL。
#[tauri::command]
pub async fn web_preview_read_state(app: AppHandle, label: String) -> Result<WebPreviewState, String> {
    let webview = preview_webview(&app, &label)?;
    let (hist_back, hist_fwd) = history_flags(&label);
    #[cfg(target_os = "macos")]
    {
        let (mut url, title, is_loading, native_back, native_fwd) =
            crate::web_preview_macos::native_read_state(&webview)
                .await
                .unwrap_or_default();
        if url.is_empty() {
            url = tracked_url(&label);
        }
        return Ok(WebPreviewState {
            url,
            title,
            ready_state: if is_loading { "loading" } else { "complete" }.to_string(),
            can_go_back: native_back || hist_back,
            can_go_forward: native_fwd || hist_fwd,
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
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
            url = tracked_url(&label);
        }
        Ok(WebPreviewState {
            url,
            title,
            ready_state,
            can_go_back: hist_back,
            can_go_forward: hist_fwd,
        })
    }
}

#[tauri::command]
pub fn web_preview_close(app: AppHandle, label: String) -> Result<(), String> {
    validate_label(&label)?;
    if let Some(webview) = app.get_webview(&label) {
        let _ = webview.close();
    }
    cleanup_preview_state(&label);
    Ok(())
}

fn cleanup_preview_state(label: &str) {
    if let Ok(mut map) = histories().lock() {
        map.remove(label);
    }
    if let Ok(mut metas) = runtime_metas().lock() {
        metas.remove(label);
    }
    clear_active_preview_label_if(label);
    crate::web_automation::cleanup_label_state(label);
}

/// 窗口销毁也需要回收自动化状态。先收集候选项，避免持锁调用窗口管理器。
pub(crate) fn prune_orphaned_histories(app: &AppHandle) {
    let mut labels = std::collections::HashSet::new();
    if let Ok(map) = histories().lock() {
        labels.extend(map.keys().cloned());
    }
    if let Ok(metas) = runtime_metas().lock() {
        labels.extend(metas.keys().cloned());
    }
    for label in labels {
        if label.starts_with(WEB_PREVIEW_LABEL_PREFIX) && app.get_webview(&label).is_none() {
            cleanup_preview_state(&label);
        }
    }
}

/// 前端重载时清掉本窗口残留的子 webview，不影响其它主窗。
#[tauri::command]
pub fn web_preview_close_all(app: AppHandle, window_label: String) -> Result<(), String> {
    for (webview_label, webview) in app.webviews() {
        if webview_label.starts_with(WEB_PREVIEW_LABEL_PREFIX)
            && webview.window().label() == window_label
        {
            if webview.close().is_ok() {
                cleanup_preview_state(&webview_label);
            }
        }
    }
    prune_orphaned_histories(&app);
    Ok(())
}

/// 清除内嵌浏览器的登录态与站点数据：
/// - 传入 `url`（http/https）时仅清理该站点域名及其父域 Cookie，并清理目标标签页的 Web Storage；
/// - 未传入 `url` 时清理内嵌浏览器独立持久化存储中的全部登录态（Cookie / localStorage / IndexedDB / 缓存）。
///   若当前平台为 macOS < 14（回退共享 defaultDataStore），则仅逐条删除 HTTP(S) Cookie，避免误伤主应用数据。
#[tauri::command]
pub async fn web_preview_clear_browsing_data(
    app: AppHandle,
    label: Option<String>,
    url: Option<String>,
) -> Result<WebPreviewClearResult, String> {
    let target_webview = if let Some(ref lbl) = label {
        validate_label(lbl)?;
        app.get_webview(lbl)
    } else {
        app.webviews()
            .into_iter()
            .find(|(k, _)| k.starts_with(WEB_PREVIEW_LABEL_PREFIX))
            .map(|(_, v)| v)
    };

    if let Some(raw_url) = url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let parsed = Url::parse(raw_url).map_err(|_| "无效的站点地址".to_string())?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("仅支持清理 http / https 站点的登录态".to_string());
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| "站点地址缺少主机名".to_string())?
            .to_string();
        let webview = target_webview
            .ok_or_else(|| "当前没有活动的浏览器标签页可用于清理站点登录态".to_string())?;

        let all_cookies = webview
            .cookies()
            .map_err(|e| format!("读取浏览器 Cookie 失败：{e}"))?;
        let mut removed = 0usize;
        for cookie in all_cookies {
            let domain_matches = cookie
                .domain()
                .map(|d| cookie_matches_host(d, &host))
                .unwrap_or(false);
            if domain_matches && webview.delete_cookie(cookie).is_ok() {
                removed += 1;
            }
        }
        // 同步清理当前页面同源的 localStorage / sessionStorage（很多现代站点把 token 存在这里）。
        let _ = webview.eval(
            "try{localStorage.clear();}catch(e){}try{sessionStorage.clear();}catch(e){}",
        );
        return Ok(WebPreviewClearResult {
            scope: "site".to_string(),
            cleared_cookies: Some(removed),
        });
    }

    if let Some(webview) = target_webview {
        #[cfg(target_os = "macos")]
        {
            if has_isolated_web_preview_store() {
                webview
                    .clear_all_browsing_data()
                    .map_err(|e| format!("清除浏览器登录态失败：{e}"))?;
                return Ok(WebPreviewClearResult {
                    scope: "all".to_string(),
                    cleared_cookies: None,
                });
            }
            let all_cookies = webview
                .cookies()
                .map_err(|e| format!("读取浏览器 Cookie 失败：{e}"))?;
            let mut removed = 0usize;
            for cookie in all_cookies {
                if webview.delete_cookie(cookie).is_ok() {
                    removed += 1;
                }
            }
            return Ok(WebPreviewClearResult {
                scope: "all".to_string(),
                cleared_cookies: Some(removed),
            });
        }
        #[cfg(not(target_os = "macos"))]
        {
            webview
                .clear_all_browsing_data()
                .map_err(|e| format!("清除浏览器登录态失败：{e}"))?;
            return Ok(WebPreviewClearResult {
                scope: "all".to_string(),
                cleared_cookies: None,
            });
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Some(dir) = web_preview_profile_dir(&app) {
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::create_dir_all(&dir);
        }
        return Ok(WebPreviewClearResult {
            scope: "all".to_string(),
            cleared_cookies: None,
        });
    }

    #[cfg(target_os = "macos")]
    {
        Err("请先打开任意内嵌浏览器标签页后再清除登录态".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flags(h: &PreviewHistory) -> (bool, bool) {
        h.flags()
    }

    #[test]
    fn popup_matching_uses_opener_creation_order_window_and_original_url() {
        let source = "web-preview-test-opener";
        let other = "web-preview-test-other";
        let url = "https://example.org/path?source=one";
        let add = |label: &str, window: &str, initial: &str| {
            runtime_metas().lock().unwrap().insert(
                label.into(),
                PreviewRuntimeMeta {
                    window_label: window.into(),
                    created_seq: WINDOW_EVENT_SEQ.fetch_add(1, Ordering::Relaxed),
                    initial_url: initial.into(),
                    url: "https://example.org/redirect".into(),
                    ..Default::default()
                },
            );
        };
        add(source, "test-main", url);
        add(other, "test-main", url);
        record_new_window_event(source, url);
        assert_eq!(current_new_window_seq(other), 0);
        add("popup-unrelated", "test-main", "https://example.org/path?source=two");
        add("popup-other-window", "test-second", url);
        assert_eq!(new_window_candidate(source, 0), None);
        add("popup-correct", "test-main", url);
        assert_eq!(new_window_candidate(source, 0), Some(("popup-correct".into(), false)));
        assert_eq!(new_window_candidate(source, current_new_window_seq(source)), None);
        add("popup-ambiguous", "test-main", url);
        assert_eq!(new_window_candidate(source, 0), None);
        for label in [source, other, "popup-unrelated", "popup-other-window", "popup-correct", "popup-ambiguous"] {
            cleanup_preview_state(label);
        }
    }

    #[test]
    fn cleanup_releases_preview_history_and_metadata() {
        let label = "web-preview-test-cleanup";
        histories()
            .lock()
            .unwrap()
            .insert(label.into(), PreviewHistory::default());
        runtime_metas()
            .lock()
            .unwrap()
            .insert(label.into(), PreviewRuntimeMeta::default());
        cleanup_preview_state(label);
        assert!(!histories().lock().unwrap().contains_key(label));
        assert!(!runtime_metas().lock().unwrap().contains_key(label));
        cleanup_preview_state(label);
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

    #[test]
    fn cookie_domain_matching() {
        assert!(cookie_matches_host("github.com", "github.com"));
        assert!(cookie_matches_host(".github.com", "github.com"));
        assert!(cookie_matches_host(".github.com", "gist.github.com"));
        assert!(cookie_matches_host(".bilibili.com", "www.bilibili.com"));
        assert!(cookie_matches_host("GITHUB.COM", "api.github.com"));
        assert!(!cookie_matches_host("github.com", "notgithub.com"));
        assert!(!cookie_matches_host("sub.github.com", "github.com"));
        assert!(!cookie_matches_host("", "github.com"));
        assert!(!cookie_matches_host(".github.com", ""));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn persistent_data_store_id_is_valid_uuid_v5() {
        assert_eq!(WEB_PREVIEW_DATA_STORE_ID.len(), 16);
        assert_eq!(WEB_PREVIEW_DATA_STORE_ID[6] & 0xf0, 0x50);
        assert_eq!(WEB_PREVIEW_DATA_STORE_ID[8] & 0xc0, 0x80);
        assert!(macos_major_version().is_some());
    }

    #[test]
    fn crash_recovery_circuit_breaker_limits_per_window() {
        let mut q = VecDeque::new();
        let t0 = Instant::now();
        assert_eq!(should_auto_recover_process_crash(&mut q, t0), (true, 1));
        assert_eq!(
            should_auto_recover_process_crash(&mut q, t0 + Duration::from_secs(10)),
            (true, 2)
        );
        assert_eq!(
            should_auto_recover_process_crash(&mut q, t0 + Duration::from_secs(20)),
            (false, 3)
        );
        // 超过 60s 滑动窗口后恢复自动重启配额
        assert_eq!(
            should_auto_recover_process_crash(&mut q, t0 + Duration::from_secs(90)),
            (true, 1)
        );
    }
}