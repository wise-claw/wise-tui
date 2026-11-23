//! 应用内快捷键：仅在主窗口或 HUD 窗聚焦时注册，并在回调里再次校验聚焦状态，
//! 避免在其他应用中误触。
//!
//! - `filename` / `content`：macOS 为 ⌘J / ⌘K，其余平台为 Ctrl+J / Ctrl+K，
//!   避免占用 ⌘F / ⌘⇧F，让 Monaco 编辑器在聚焦时能正常触发自身内查找。
//! - `new_session`：⌘N / Ctrl+N，新建会话；刻意做成「应用内」，避免在别的 App 里误触。
//!   HUD 模式下主窗已隐藏，改由 HUD 窗聚焦驱动注册，并派发给 HUD 输入面。
//! - `close_multi_pane`：⌥⇧K / Alt+Shift+K，关闭多屏回到单屏；仅主窗聚焦时生效。
//!
//! 双重保险：
//! 1. 主窗口 / HUD 窗 `Focused` 事件驱动注册/注销（见 `sync_in_app_shortcuts_for_focus`）。
//! 2. 回调里再查一次聚焦状态兜底，应对 `Focused` 事件漏报/延迟。

use keyboard_types::{Code, Modifiers};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// 仅在主工作区窗口处于前台时返回 `true`。
///
/// 全局快捷键插件按下时不会自动校验窗口聚焦状态，因此即便
/// `Focused` 事件出现延迟/漏报（例如系统弹窗抢焦点、最小化恢复、
/// 辅助窗口跨屏切换），也得在回调里再次确认。
/// 必须使用 `app.windows()` 而非 `app.webview_windows()`：当主窗口挂载
/// `web_preview` 子 WebView 后，`webview_windows()` 会把该窗口过滤掉。
fn main_window_focused(app: &AppHandle) -> bool {
    if let Some(win) = crate::main_window::resolve_main_workspace_window_for_focus(app) {
        if win.is_focused().unwrap_or(false) {
            return true;
        }
    }
    // 兜底：再扫一遍，避免 `resolve_main_workspace_window_for_focus`
    // 出于辅助窗口策略没挑中刚聚焦的那个主窗。
    for (label, win) in app.windows() {
        if crate::main_window::is_main_workspace_window_label(&label)
            && win.is_focused().unwrap_or(false)
        {
            return true;
        }
    }
    false
}

/// HUD 模式下主窗被 hide，只有 HUD 持有焦点；两者任一聚焦即视为应用内。
fn in_app_shortcuts_active(main_focused: bool, hud_focused: bool) -> bool {
    main_focused || hud_focused
}

fn composer_surface_focused(app: &AppHandle) -> bool {
    in_app_shortcuts_active(
        main_window_focused(app),
        crate::wise_hud::hud_is_focused(app),
    )
}

struct InAppSearchShortcutState {
    filename: Shortcut,
    content: Shortcut,
    new_session: Shortcut,
    close_multi_pane: Shortcut,
    registered_shortcuts: Vec<Shortcut>,
}

impl InAppSearchShortcutState {
    fn new() -> Self {
        // 文件名 / 内容搜索走 ⌘J / ⌘K（macOS）或 Ctrl+J / Ctrl+K（其余平台），
        // 释放 ⌘F / ⌘⇧F 给 Monaco 编辑器自身处理内查找。
        #[cfg(target_os = "macos")]
        let search_mods = Modifiers::SUPER;
        #[cfg(not(target_os = "macos"))]
        let search_mods = Modifiers::CONTROL;

        #[cfg(target_os = "macos")]
        let new_session_mods = Modifiers::SUPER;
        #[cfg(not(target_os = "macos"))]
        let new_session_mods = Modifiers::CONTROL;

        Self {
            filename: Shortcut::new(Some(search_mods), Code::KeyJ),
            content: Shortcut::new(Some(search_mods), Code::KeyK),
            new_session: Shortcut::new(Some(new_session_mods), Code::KeyN),
            close_multi_pane: Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyK),
            registered_shortcuts: Vec::new(),
        }
    }
}

pub fn init(app: &AppHandle) {
    app.manage(Mutex::new(InAppSearchShortcutState::new()));
}

fn with_state<F, R>(app: &AppHandle, f: F) -> Result<R, String>
where
    F: FnOnce(&mut InAppSearchShortcutState) -> Result<R, String>,
{
    let state = app.state::<Mutex<InAppSearchShortcutState>>();
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard)
}

fn register_one_shortcut<F>(
    app: &AppHandle,
    registered_shortcuts: &mut Vec<Shortcut>,
    shortcut: Shortcut,
    label: &str,
    handler: F,
) where
    F: Fn(&AppHandle, &Shortcut, tauri_plugin_global_shortcut::ShortcutEvent)
        + Send
        + Sync
        + 'static,
{
    if registered_shortcuts.contains(&shortcut) {
        return;
    }
    if app.global_shortcut().is_registered(shortcut.clone()) {
        let _ = app.global_shortcut().unregister(shortcut.clone());
    }
    match app.global_shortcut().on_shortcut(shortcut.clone(), handler) {
        Ok(()) => {
            registered_shortcuts.push(shortcut);
        }
        Err(error) => {
            eprintln!("[in_app_shortcuts] failed to register {label}: {error}");
        }
    }
}

pub fn register_search_shortcuts(app: &AppHandle) -> Result<(), String> {
    with_state(app, |state| {
        let filename = state.filename.clone();
        let content = state.content.clone();
        let new_session = state.new_session.clone();
        let close_multi_pane = state.close_multi_pane.clone();
        let app_for_filename = app.clone();
        let app_for_content = app.clone();
        let app_for_new_session = app.clone();
        let app_for_close_multi_pane = app.clone();

        register_one_shortcut(
            app,
            &mut state.registered_shortcuts,
            filename,
            "filename-search",
            move |_app, _shortcut, event| {
                if event.state() != ShortcutState::Pressed {
                    return;
                }
                if !main_window_focused(&app_for_filename) {
                    return;
                }
                crate::main_window::focus_primary_webview_of_focused_main_workspace_window(
                    &app_for_filename,
                );
                crate::main_window::emit_to_focused_main_workspace_window(
                    &app_for_filename,
                    "global-open-filename-search",
                    (),
                );
            },
        );

        register_one_shortcut(
            app,
            &mut state.registered_shortcuts,
            content,
            "content-search",
            move |_app, _shortcut, event| {
                if event.state() != ShortcutState::Pressed {
                    return;
                }
                if !main_window_focused(&app_for_content) {
                    return;
                }
                crate::main_window::focus_primary_webview_of_focused_main_workspace_window(
                    &app_for_content,
                );
                crate::main_window::emit_to_focused_main_workspace_window(
                    &app_for_content,
                    "global-open-content-search",
                    (),
                );
            },
        );

        register_one_shortcut(
            app,
            &mut state.registered_shortcuts,
            new_session,
            "new-session",
            move |_app, _shortcut, event| {
                if event.state() != ShortcutState::Pressed {
                    return;
                }
                // 全局快捷键插件不会替我们校验窗口聚焦；为避免在别的
                // App 里误触，最后一道兜底就是这里再查一次输入面状态。
                if !composer_surface_focused(&app_for_new_session) {
                    return;
                }
                if !crate::wise_hud::hud_is_visible(&app_for_new_session) {
                    crate::main_window::focus_primary_webview_of_focused_main_workspace_window(
                        &app_for_new_session,
                    );
                }
                // HUD 开着时只打 HUD，否则只打当前聚焦主窗，避免多窗/HMR 下重复建会话。
                crate::wise_hud::emit_to_active_composer_surface(
                    &app_for_new_session,
                    "global-create-new-session",
                    (),
                );
            },
        );

        register_one_shortcut(
            app,
            &mut state.registered_shortcuts,
            close_multi_pane,
            "close-multi-pane",
            move |_app, _shortcut, event| {
                if event.state() != ShortcutState::Pressed {
                    return;
                }
                if !main_window_focused(&app_for_close_multi_pane) {
                    return;
                }
                crate::main_window::focus_primary_webview_of_focused_main_workspace_window(
                    &app_for_close_multi_pane,
                );
                crate::main_window::emit_to_focused_main_workspace_window(
                    &app_for_close_multi_pane,
                    "global-close-multi-pane",
                    (),
                );
            },
        );

        Ok(())
    })
}

pub fn unregister_search_shortcuts(app: &AppHandle) -> Result<(), String> {
    with_state(app, |state| {
        if state.registered_shortcuts.is_empty() {
            return Ok(());
        }
        for shortcut in state.registered_shortcuts.drain(..) {
            let _ = app.global_shortcut().unregister(shortcut);
        }
        Ok(())
    })
}

pub fn set_main_window_search_shortcuts_active(app: &AppHandle, active: bool) -> Result<(), String> {
    if active {
        register_search_shortcuts(app)
    } else {
        unregister_search_shortcuts(app)
    }
}

/// 按真实聚焦状态同步注册，避免主窗 blur 与 HUD focus 的事件先后顺序把快捷键误注销。
pub fn sync_in_app_shortcuts_for_focus(app: &AppHandle) -> Result<(), String> {
    set_main_window_search_shortcuts_active(app, composer_surface_focused(app))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_uses_j_k_with_platform_modifier() {
        let state = InAppSearchShortcutState::new();
        #[cfg(target_os = "macos")]
        let search_mods = Modifiers::SUPER;
        #[cfg(not(target_os = "macos"))]
        let search_mods = Modifiers::CONTROL;
        assert_eq!(state.filename, Shortcut::new(Some(search_mods), Code::KeyJ));
        assert_eq!(state.content, Shortcut::new(Some(search_mods), Code::KeyK));
    }

    #[test]
    fn new_session_uses_platform_modifier() {
        let state = InAppSearchShortcutState::new();
        #[cfg(target_os = "macos")]
        let new_session_mods = Modifiers::SUPER;
        #[cfg(not(target_os = "macos"))]
        let new_session_mods = Modifiers::CONTROL;
        assert_eq!(
            state.new_session,
            Shortcut::new(Some(new_session_mods), Code::KeyN)
        );
    }

    #[test]
    fn in_app_shortcuts_stay_registered_while_hud_focused() {
        assert!(in_app_shortcuts_active(true, false));
        assert!(in_app_shortcuts_active(false, true));
        assert!(in_app_shortcuts_active(true, true));
        assert!(!in_app_shortcuts_active(false, false));
    }
}
