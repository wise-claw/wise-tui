//! 主工作区窗口：支持多开（类似 VS Code New Window），共享后端数据、按窗口隔离 tabs。

use std::fs;

use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::app_state_commands::load_repositories;
use crate::wise_db::WiseDb;
use crate::wise_paths::{self, sanitize_window_label_for_filename};

pub const PRIMARY_MAIN_WINDOW_LABEL: &str = "main";
pub const AUX_MAIN_WINDOW_LABEL_PREFIX: &str = "main-dock";

pub fn is_main_workspace_window_label(label: &str) -> bool {
    label == PRIMARY_MAIN_WINDOW_LABEL || label.starts_with(AUX_MAIN_WINDOW_LABEL_PREFIX)
}

pub fn is_primary_main_workspace_window_label(label: &str) -> bool {
    label == PRIMARY_MAIN_WINDOW_LABEL
}

#[cfg(target_os = "macos")]
struct ManualOverlayDragState {
    win: tauri::Window,
    start_mouse_screen: (f64, f64),
    start_window_origin: (f64, f64),
    did_move_manually: bool,
}

#[cfg(target_os = "macos")]
thread_local! {
    static LAST_LEFT_MOUSE_DOWN: std::cell::RefCell<
        Option<objc2::rc::Retained<objc2_app_kit::NSEvent>>,
    > = const { std::cell::RefCell::new(None) };
    static MANUAL_OVERLAY_DRAG: std::cell::RefCell<Option<ManualOverlayDragState>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(any(target_os = "macos", test))]
fn compute_manual_drag_origin(
    start_origin: (f64, f64),
    start_mouse: (f64, f64),
    current_mouse: (f64, f64),
) -> (f64, f64) {
    (
        start_origin.0 + (current_mouse.0 - start_mouse.0),
        start_origin.1 + (current_mouse.1 - start_mouse.1),
    )
}

#[cfg(target_os = "macos")]
fn clear_manual_overlay_drag_macos(lock_window: bool) {
    let prev = MANUAL_OVERLAY_DRAG.with(|slot| slot.borrow_mut().take());
    if lock_window {
        if let Some(state) = prev {
            if let Ok(ptr) = state.win.ns_window() {
                if !ptr.is_null() {
                    unsafe {
                        let obj = ptr as *const objc2::runtime::AnyObject;
                        let _: () = objc2::msg_send![obj, setMovable: false];
                        let _: () = objc2::msg_send![obj, setMovableByWindowBackground: false];
                    }
                }
            }
        }
    }
}

/// 在主线程捕获真实的 `LeftMouseDown` / `LeftMouseDragged` / `LeftMouseUp` 事件：
/// 1) 保留原始 `LeftMouseDown` 供 `performWindowDragWithEvent:` 优先走系统 WindowServer 原生拖动；
/// 2) 当异步 IPC 晚到或未聚焦首击导致 `performWindowDragWithEvent:` 静默未接管时，
///    由 `LeftMouseDragged` 立即接管并直接驱动 `setFrameOrigin:`，确保顶栏拖动始终灵敏不失灵。
#[cfg(target_os = "macos")]
fn ensure_overlay_drag_event_monitor_macos() {
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, Ordering};
    use block2::RcBlock;
    use objc2::Message;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType};
    use objc2_foundation::{NSPoint, NSRect};

    static MONITOR_INSTALLED: AtomicBool = AtomicBool::new(false);
    if MONITOR_INSTALLED.swap(true, Ordering::Relaxed) {
        return;
    }

    let block = RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
        let ev = unsafe { event.as_ref() };
        match ev.r#type() {
            NSEventType::LeftMouseDown => {
                let retained = ev.retain();
                LAST_LEFT_MOUSE_DOWN.with(|slot| {
                    *slot.borrow_mut() = Some(retained);
                });
                clear_manual_overlay_drag_macos(false);
            }
            NSEventType::LeftMouseDragged => {
                if NSEvent::pressedMouseButtons() & 1 == 0 {
                    clear_manual_overlay_drag_macos(true);
                } else {
                    let mut should_disarm = false;
                    MANUAL_OVERLAY_DRAG.with(|slot| {
                        let mut guard = slot.borrow_mut();
                        let Some(state) = guard.as_mut() else {
                            return;
                        };
                        let Ok(ptr) = state.win.ns_window() else {
                            should_disarm = true;
                            return;
                        };
                        if ptr.is_null() {
                            should_disarm = true;
                            return;
                        }
                        unsafe {
                            let ns_window = ptr as *const objc2::runtime::AnyObject;
                            let frame: NSRect = objc2::msg_send![ns_window, frame];
                            // 若 WindowServer 已异步移动窗口，立即退出手动兜底，避免与系统拖动冲突。
                            if !state.did_move_manually
                                && ((frame.origin.x - state.start_window_origin.0).abs() >= 1.0
                                    || (frame.origin.y - state.start_window_origin.1).abs() >= 1.0)
                            {
                                should_disarm = true;
                                return;
                            }
                            let screen = NSEvent::mouseLocation();
                            let (next_x, next_y) = compute_manual_drag_origin(
                                state.start_window_origin,
                                state.start_mouse_screen,
                                (screen.x, screen.y),
                            );
                            if (next_x - frame.origin.x).abs() >= 0.5
                                || (next_y - frame.origin.y).abs() >= 0.5
                            {
                                let origin = NSPoint { x: next_x, y: next_y };
                                let _: () = objc2::msg_send![ns_window, setFrameOrigin: origin];
                                state.did_move_manually = true;
                            }
                        }
                    });
                    if should_disarm {
                        clear_manual_overlay_drag_macos(false);
                    }
                }
            }
            NSEventType::LeftMouseUp => {
                LAST_LEFT_MOUSE_DOWN.with(|slot| {
                    *slot.borrow_mut() = None;
                });
                clear_manual_overlay_drag_macos(true);
            }
            _ => {}
        }
        event.as_ptr()
    });
    unsafe {
        let _monitor = NSEvent::addLocalMonitorForEventsMatchingMask_handler(
            NSEventMask::LeftMouseDown
                | NSEventMask::LeftMouseDragged
                | NSEventMask::LeftMouseUp,
            &block,
        );
    }
    std::mem::forget(block);
}

#[cfg(target_os = "macos")]
fn cached_left_mouse_down_event_macos() -> Option<objc2::rc::Retained<objc2_app_kit::NSEvent>> {
    use objc2::Message;
    LAST_LEFT_MOUSE_DOWN.with(|slot| slot.borrow().as_ref().map(|ev| ev.retain()))
}

#[cfg(any(target_os = "macos", test))]
fn is_point_within_window_bounds(x: f64, y: f64, width: f64, height: f64) -> bool {
    const MARGIN: f64 = 12.0;
    x >= -MARGIN && x <= width + MARGIN && y >= -MARGIN && y <= height + MARGIN
}

/// Overlay 标题栏会在按下时自己拖窗口；再叠 `data-tauri-drag-region` 就会瞬移。
/// 空闲时关掉系统标题栏拖动，仅在 LeftMouseDown 触发 `start_overlay_window_drag` 时临时开放 `movable`。
#[cfg(target_os = "macos")]
pub fn disable_native_overlay_titlebar_drag(win: &tauri::Window) {
    let win = win.clone();
    let _ = win.clone().run_on_main_thread(move || {
        use objc2_app_kit::NSEvent;
        ensure_overlay_drag_event_monitor_macos();
        // 左键按下拖动中不要重新锁死 movable，避免点击未聚焦窗口顶栏时 Focused 竞态打断拖动。
        if NSEvent::pressedMouseButtons() & 1 != 0 {
            return;
        }
        let Ok(ptr) = win.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        unsafe {
            let obj = ptr as *const objc2::runtime::AnyObject;
            let _: () = objc2::msg_send![obj, setMovable: false];
            let _: () = objc2::msg_send![obj, setMovableByWindowBackground: false];
        }
    });
}

/// Overlay 顶栏在 `LeftMouseDown` 后调用 `performWindowDragWithEvent:`。
/// macOS 26/27 AppKit 要求 `isMovable == true` 且优先传入真实的 `LeftMouseDown` 事件；
/// 先复用 `NSApp.currentEvent` 或主线程监听器缓存的真实 `LeftMouseDown`（仅校验坐标在窗口范围内，
/// 允许按下后立即快速拖动导致的位移），仅在拿不到有效真实事件时才退回合成修正事件。
#[cfg(target_os = "macos")]
fn perform_overlay_chrome_drag(
    win: &tauri::Window,
    ns_window: *const objc2::runtime::AnyObject,
    event: Option<&objc2_app_kit::NSEvent>,
    cached_left_down: Option<&objc2_app_kit::NSEvent>,
) {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSEvent, NSEventType};
    use objc2_foundation::{NSPoint, NSRect};

    unsafe {
        clear_manual_overlay_drag_macos(false);
        // 必须在 performWindowDragWithEvent: 前恢复 movable=true，否则 macOS AppKit 会拒绝拖动窗口。
        let _: () = objc2::msg_send![ns_window, setMovable: true];

        let target_window_number: isize = objc2::msg_send![ns_window, windowNumber];
        let frame: NSRect = objc2::msg_send![ns_window, frame];
        let start_mouse = NSEvent::mouseLocation();

        let is_valid_left_down = |candidate: &NSEvent| -> bool {
            if candidate.r#type() != NSEventType::LeftMouseDown {
                return false;
            }
            if candidate.windowNumber() != target_window_number {
                return false;
            }
            let loc = candidate.locationInWindow();
            is_point_within_window_bounds(loc.x, loc.y, frame.size.width, frame.size.height)
        };
        let is_valid_left_dragged = |candidate: &NSEvent| -> bool {
            candidate.r#type() == NSEventType::LeftMouseDragged
                && candidate.windowNumber() == target_window_number
        };

        let direct_event = event
            .filter(|current| is_valid_left_down(current))
            .or_else(|| cached_left_down.filter(|cached| is_valid_left_down(cached)))
            .or_else(|| event.filter(|current| is_valid_left_dragged(current)));

        if let Some(current) = direct_event {
            let _: () = objc2::msg_send![ns_window, performWindowDragWithEvent: current];
        } else {
            let grab: NSPoint = objc2::msg_send![ns_window, convertPointFromScreen: start_mouse];
            let source_event = cached_left_down
                .filter(|cached| cached.windowNumber() == target_window_number)
                .or(event);
            let flags = source_event
                .map(|current| current.modifierFlags())
                .unwrap_or(objc2_app_kit::NSEventModifierFlags::empty());
            let timestamp = source_event.map(|current| current.timestamp()).unwrap_or(0.0);
            let event_number = source_event
                .filter(|current| {
                    matches!(
                        current.r#type(),
                        NSEventType::LeftMouseDown
                            | NSEventType::LeftMouseDragged
                            | NSEventType::LeftMouseUp
                    )
                })
                .map(|current| current.eventNumber())
                .unwrap_or(0isize);
            let corrected: *mut AnyObject = objc2::msg_send![
                objc2::class!(NSEvent),
                mouseEventWithType: 1usize,
                location: grab,
                modifierFlags: flags,
                timestamp: timestamp,
                windowNumber: target_window_number,
                context: std::ptr::null::<AnyObject>(),
                eventNumber: event_number,
                clickCount: 1isize,
                pressure: 1.0f32
            ];
            if !corrected.is_null() {
                let _: () = objc2::msg_send![ns_window, performWindowDragWithEvent: corrected];
            } else if let Some(current) = event {
                let _: () = objc2::msg_send![ns_window, performWindowDragWithEvent: current];
            }
        }

        // 若 performWindowDragWithEvent: 为同步模态循环且返回时鼠标已松开，立刻恢复锁定；
        // 若返回时左键仍按下，则挂起主线程 LeftMouseDragged 兜底：若 WindowServer 未异步接管，
        // 下一个鼠标移动事件会立刻通过 setFrameOrigin: 驱动窗口跟随，彻底避免失灵。
        if NSEvent::pressedMouseButtons() & 1 == 0 {
            let _: () = objc2::msg_send![ns_window, setMovable: false];
        } else {
            let post_frame: NSRect = objc2::msg_send![ns_window, frame];
            let post_mouse = NSEvent::mouseLocation();
            MANUAL_OVERLAY_DRAG.with(|slot| {
                *slot.borrow_mut() = Some(ManualOverlayDragState {
                    win: win.clone(),
                    start_mouse_screen: (post_mouse.x, post_mouse.y),
                    start_window_origin: (post_frame.origin.x, post_frame.origin.y),
                    did_move_manually: false,
                });
            });
        }
    }
}

/// Overlay 顶栏在按下或拖动开始时调用 `performWindowDragWithEvent:`。
#[cfg(target_os = "macos")]
fn start_overlay_window_drag_macos(win: &tauri::Window) {
    use objc2::MainThreadMarker;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSApplication, NSEvent};

    ensure_overlay_drag_event_monitor_macos();
    if NSEvent::pressedMouseButtons() & 1 == 0 {
        return;
    }
    let Ok(ptr) = win.ns_window() else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    let ns_window = ptr as *const AnyObject;
    let mtm = unsafe { MainThreadMarker::new_unchecked() };
    let app = NSApplication::sharedApplication(mtm);
    let current = app.currentEvent();
    let cached = cached_left_mouse_down_event_macos();
    perform_overlay_chrome_drag(win, ns_window, current.as_deref(), cached.as_deref());
}

#[cfg(target_os = "macos")]
fn set_overlay_drag_cursor_macos(kind: &str) {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

    static MODE: AtomicU8 = AtomicU8::new(0);
    static MONITOR_INSTALLED: AtomicBool = AtomicBool::new(false);

    fn apply(mode: u8) {
        use objc2::runtime::AnyObject;
        unsafe {
            let class = objc2::class!(NSCursor);
            let cursor: *const AnyObject = match mode {
                2 => objc2::msg_send![class, closedHandCursor],
                0 => objc2::msg_send![class, arrowCursor],
                _ => objc2::msg_send![class, openHandCursor],
            };
            if !cursor.is_null() {
                let _: () = objc2::msg_send![cursor, set];
            }
        }
    }

    let mode: u8 = match kind {
        "grabbing" => 2,
        "reset" => 0,
        _ => 1,
    };
    MODE.store(mode, Ordering::Relaxed);
    apply(mode);

    if MONITOR_INSTALLED.swap(true, Ordering::Relaxed) {
        return;
    }
    use std::ptr::NonNull;
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask};

    let block = RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
        let current = MODE.load(Ordering::Relaxed);
        if current != 0 {
            apply(current);
        }
        event.as_ptr()
    });
    unsafe {
        let _monitor = NSEvent::addLocalMonitorForEventsMatchingMask_handler(
            NSEventMask::MouseMoved | NSEventMask::LeftMouseDragged,
            &block,
        );
    }
    std::mem::forget(block);
}

/// Overlay 顶栏在 mousedown 当下调用：用当前光标窗口坐标开始拖，避免单击偏移。
#[tauri::command]
pub fn start_overlay_window_drag(window: tauri::Window) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let window = window.clone();
        window
            .clone()
            .run_on_main_thread(move || {
                start_overlay_window_drag_macos(&window);
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.start_dragging().map_err(|e| e.to_string())
    }
}

/// Overlay 顶栏拖动结束（mouseup / blur）后恢复关闭原生标题栏拖动。
#[tauri::command]
pub fn end_overlay_window_drag(window: tauri::Window) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            use objc2_app_kit::NSEvent;
            if NSEvent::pressedMouseButtons() & 1 == 0 {
                clear_manual_overlay_drag_macos(false);
            }
            disable_native_overlay_titlebar_drag(&win);
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
    }
    Ok(())
}

/// Overlay 标题栏会盖住 CSS cursor；悬停拖区时改用系统开/合掌光标。
#[tauri::command]
pub fn set_overlay_drag_cursor(
    window: tauri::Window,
    kind: String,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let window = window.clone();
        window
            .clone()
            .run_on_main_thread(move || {
                set_overlay_drag_cursor_macos(&kind);
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, kind);
        Ok(())
    }
}

pub fn workspace_window_selection_storage_key(window_label: &str) -> String {
    format!(
        "wise.workspace.windowSelection.v1:{}",
        sanitize_window_label_for_filename(window_label)
    )
}

pub fn workspace_window_multi_pane_storage_key(window_label: &str) -> String {
    format!(
        "wise.mainLayout.multiPaneState.v1:{}",
        sanitize_window_label_for_filename(window_label)
    )
}

/// 辅助窗销毁后清理按窗隔离的 tabs 与侧栏选中快照。
pub fn cleanup_aux_main_workspace_window_assets(app: &AppHandle, window_label: &str) {
    if !window_label.starts_with(AUX_MAIN_WINDOW_LABEL_PREFIX) {
        return;
    }
    if let Ok(path) = wise_paths::wise_tabs_json_for_window(Some(window_label)) {
        crate::app_state_commands::forget_tabs_file_cache(&path);
        if path.exists() {
            let _ = fs::remove_file(path);
        }
    }
    if let Some(db) = app.try_state::<WiseDb>() {
        let selection_key = workspace_window_selection_storage_key(window_label);
        let _ = db.delete_setting(&selection_key);
        let multi_pane_key = workspace_window_multi_pane_storage_key(window_label);
        let _ = db.delete_setting(&multi_pane_key);
    }
}

fn initial_window_title(app: &AppHandle, repository_id: Option<i64>) -> String {
    let Some(repo_id) = repository_id else {
        return "Wise".to_string();
    };
    load_repositories(app)
        .into_iter()
        .find(|repo| repo.id == repo_id)
        .map(|repo| {
            let name = repo.name.trim();
            if name.is_empty() {
                "Wise".to_string()
            } else {
                format!("Wise — {name}")
            }
        })
        .unwrap_or_else(|| "Wise".to_string())
}

fn focus_window(win: &tauri::Window) -> Result<(), String> {
    let _ = win.unminimize();
    win.show().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())
}

/// 窗口内挂有 `web_preview` 子 WebView 时，聚焦宿主窗口不会自动把键盘焦点交回主 WebView；
/// 显式聚焦与窗口同名的主 WebView，保证快捷键与输入聚焦落回 Wise 主界面。
pub fn focus_main_workspace_primary_webview(app: &AppHandle, win: &tauri::Window) {
    if let Some(webview) = app.get_webview(win.label()) {
        let _ = webview.set_focus();
    }
}

/// 聚焦当前聚焦主工作区窗口内的主 WebView（若当前焦点在内嵌浏览器子 WebView 中则收回焦点）。
pub fn focus_primary_webview_of_focused_main_workspace_window(app: &AppHandle) {
    if let Some(win) = resolve_main_workspace_window_for_focus(app) {
        if win.is_focused().unwrap_or(false) {
            focus_main_workspace_primary_webview(app, &win);
        }
    }
}

/// 解析应接收全局快捷键/前台操作的主工作区窗口。
/// 必须使用 `app.windows()` 而非 `app.webview_windows()`：当主窗口通过 `window.add_child`
/// 挂载内嵌浏览器（`web_preview`）子 WebView 后，Tauri 会把该窗口的 `is_webview_window()`
/// 判为 `false`，导致 `webview_windows()` / `get_webview_window("main")` 返回空。
pub fn resolve_main_workspace_window_for_focus(app: &AppHandle) -> Option<tauri::Window> {
    let mut focused: Option<tauri::Window> = None;
    let mut primary: Option<tauri::Window> = None;
    let mut any_aux: Option<tauri::Window> = None;

    for (label, window) in app.windows() {
        if !is_main_workspace_window_label(&label) {
            continue;
        }
        if window.is_focused().unwrap_or(false) {
            focused = Some(window);
            break;
        }
        if label == PRIMARY_MAIN_WINDOW_LABEL {
            primary = Some(window);
        } else if any_aux.is_none() {
            any_aux = Some(window);
        }
    }

    focused.or(primary).or(any_aux)
}

/// 聚焦最近使用的主工作区窗口；优先已聚焦窗口，其次 `main`，再其它辅助窗。
pub fn focus_main_workspace_window(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let win = resolve_main_workspace_window_for_focus(app).ok_or_else(|| "未找到 Wise 主窗口".to_string())?;
    focus_window(&win)?;
    focus_main_workspace_primary_webview(app, &win);
    Ok(())
}

/// 仅向当前应接收快捷键的主工作区窗口派发事件（避免多开窗口全部响应）。
pub fn emit_to_focused_main_workspace_window<S: serde::Serialize + Clone>(
    app: &AppHandle,
    event: &str,
    payload: S,
) {
    if let Some(win) = resolve_main_workspace_window_for_focus(app) {
        let _ = app.emit_to(win.label(), event, payload);
        return;
    }
    let _ = app.emit(event, payload);
}

/// HUD 等非主窗必须打到 `main`：桥接只在主窗 label 上 listen，不能走「当前聚焦窗」。
pub fn emit_to_primary_main_workspace_window<S: serde::Serialize + Clone>(
    app: &AppHandle,
    event: &str,
    payload: S,
) {
    if app.get_window(PRIMARY_MAIN_WINDOW_LABEL).is_some() {
        let _ = app.emit_to(PRIMARY_MAIN_WINDOW_LABEL, event, payload);
        return;
    }
    let _ = app.emit(event, payload);
}

/// 向全部主工作区窗口（`main` 与 `main-dock-*`）派发事件，跳过 mascot / hud / dynamic-island 等辅助 WebView，
/// 避免高频流式输出被序列化并广播到非工作区进程。
pub fn emit_to_main_workspace_windows<S: serde::Serialize + Clone>(
    app: &AppHandle,
    event: &str,
    payload: S,
) {
    let mut sent = false;
    for (label, _) in app.windows() {
        if !is_main_workspace_window_label(&label) {
            continue;
        }
        let _ = app.emit_to(&label, event, payload.clone());
        sent = true;
    }
    if !sent {
        let _ = app.emit(event, payload);
    }
}

pub fn open_main_workspace_window(
    app: &AppHandle,
    repository_id: Option<i64>,
) -> Result<String, String> {
    let label = format!(
        "{AUX_MAIN_WINDOW_LABEL_PREFIX}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis()
    );
    let mut route = String::from("index.html");
    if let Some(repo_id) = repository_id {
        route.push_str(&format!("?dockRepoId={repo_id}"));
    }

    let title = initial_window_title(app, repository_id);
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(route.into()))
        .title(title)
        .inner_size(1060.0, 700.0)
        // 与主窗口 tauri.conf.json 的 `dragDropEnabled:false` 对齐：禁用 Tauri 原生拖拽拦截，
        // 否则辅助窗口内 webview 的 HTML5 dragover/drop 事件会被抑制，文件树/系统文件拖到会话输入框均无法放入。
        .disable_drag_drop_handler();

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .hidden_title(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay);
    }

    let win = builder
        .build()
        .map_err(|e| e.to_string())?;
    let window = win.as_ref().window();
    #[cfg(target_os = "macos")]
    disable_native_overlay_titlebar_drag(&window);
    focus_window(&window)?;
    Ok(label)
}

/// 关闭当前聚焦的主工作区窗口；主窗在 macOS 上为隐藏应用。
pub fn close_focused_main_workspace_window(app: &AppHandle) -> Result<(), String> {
    for (label, win) in app.windows() {
        if !is_main_workspace_window_label(&label) || !win.is_focused().unwrap_or(false) {
            continue;
        }
        if is_primary_main_workspace_window_label(&label) {
            #[cfg(target_os = "macos")]
            {
                app.hide().map_err(|e| e.to_string())?;
            }
            #[cfg(not(target_os = "macos"))]
            {
                win.close().map_err(|e| e.to_string())?;
            }
        } else {
            win.close().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    focus_main_workspace_window(app)?;
    for (label, win) in app.windows() {
        if !is_main_workspace_window_label(&label) || !win.is_focused().unwrap_or(false) {
            continue;
        }
        if is_primary_main_workspace_window_label(&label) {
            #[cfg(target_os = "macos")]
            {
                app.hide().map_err(|e| e.to_string())?;
            }
            #[cfg(not(target_os = "macos"))]
            {
                win.close().map_err(|e| e.to_string())?;
            }
        } else {
            win.close().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    Err("未找到可关闭的主工作区窗口".to_string())
}

#[tauri::command]
pub fn wise_open_main_window(
    app: AppHandle,
    repository_id: Option<i64>,
) -> Result<String, String> {
    open_main_workspace_window(&app, repository_id)
}

#[tauri::command]
pub fn wise_close_main_workspace_window(app: AppHandle) -> Result<(), String> {
    close_focused_main_workspace_window(&app)
}

/// macOS：全屏过渡（尤其退出）后 WKWebView 会丢失 first responder，窗口虽 key
/// 但键盘事件不再到达网页，⌘Enter 等快捷键随之失效（点击窗口才恢复）。
/// 这里在过渡动画期间分几次把 WKWebView 重新设为 first responder；
/// 仅在窗口仍是 key 且焦点确实不在 webview 内时动作，避免抢占其他 App 焦点。
#[cfg(target_os = "macos")]
unsafe fn find_wkwebview_subview(
    view: *const objc2::runtime::AnyObject,
) -> *const objc2::runtime::AnyObject {
    use objc2::runtime::AnyObject;
    if view.is_null() {
        return std::ptr::null();
    }
    let hidden: bool = objc2::msg_send![view, isHidden];
    if hidden {
        return std::ptr::null();
    }
    // wry 把 webview 注册为 WKWebView 的子类 WryWebView，类名不含 "WKWebView"，
    // 必须用 isKindOfClass 沿继承链匹配，不能比类名字符串。
    extern "C" {
        fn NSClassFromString(name: *const objc2_foundation::NSString)
            -> *const objc2::runtime::AnyClass;
    }
    let class_name = objc2_foundation::NSString::from_str("WKWebView");
    let wk_class = NSClassFromString(&*class_name);
    if !wk_class.is_null() {
        let is_webview: bool = objc2::msg_send![view, isKindOfClass: wk_class];
        if is_webview {
            return view;
        }
    }
    let subviews: *const AnyObject = objc2::msg_send![view, subviews];
    if subviews.is_null() {
        return std::ptr::null();
    }
    let count: usize = objc2::msg_send![subviews, count];
    for index in 0..count {
        let sub: *const AnyObject = objc2::msg_send![subviews, objectAtIndex: index];
        let found = find_wkwebview_subview(sub);
        if !found.is_null() {
            return found;
        }
    }
    std::ptr::null()
}

// NSWindow.firstResponder is an NSResponder, not necessarily an NSView.
// Closing a child webview can leave the window itself as first responder.
// Only reclaim an empty responder slot or the window/content root. A field
// editor, another webview or a controller may have acquired focus meanwhile.
#[cfg(any(target_os = "macos", test))]
fn web_focus_is_vacant<T>(current: *const T, window: *const T, content: *const T) -> bool {
    current.is_null() || current == window || current == content
}

#[cfg(target_os = "macos")]
fn restore_webview_first_responder(win: &tauri::Window) {
    use objc2::runtime::AnyObject;
    let win = win.clone();
    let _ = win.clone().run_on_main_thread(move || {
        let Ok(ptr) = win.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        unsafe {
            let ns_window = ptr as *const AnyObject;
            let is_key: bool = objc2::msg_send![ns_window, isKeyWindow];
            if !is_key {
                fs_debug_log("restore: skip, window not key");
                return;
            }
            let content: *const AnyObject = objc2::msg_send![ns_window, contentView];
            let current: *const AnyObject = objc2::msg_send![ns_window, firstResponder];
            if !web_focus_is_vacant(current, ns_window, content) {
                return;
            }
            let webview = find_wkwebview_subview(content);
            if webview.is_null() || current == webview {
                return;
            }
            let _: bool = objc2::msg_send![ns_window, makeFirstResponder: webview];
        }
    });
}

#[cfg(target_os = "macos")]
fn schedule_webview_first_responder_restore(win: &tauri::Window) {
    let win = win.clone();
    std::thread::spawn(move || {
        // 全屏过渡动画约 1s；累计到 ~3s 覆盖慢机器，每次restore自带焦点守卫。
        for delay_ms in [120u64, 450, 900, 1500] {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            restore_webview_first_responder(&win);
        }
    });
}

/// ⌘Enter / Ctrl+Enter 全屏往返切换（前端调用）。
#[tauri::command]
pub fn wise_toggle_window_fullscreen(window: tauri::Window) -> Result<(), String> {
    let fullscreen = window.is_fullscreen().map_err(|e| e.to_string())?;
    fs_debug_log(&format!(
        "toggle: label={} before={} -> set({})",
        window.label(),
        fullscreen,
        !fullscreen
    ));
    let result = window.set_fullscreen(!fullscreen);
    fs_debug_log(&format!("toggle: set_fullscreen result={:?}", result));
    result.map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    schedule_webview_first_responder_restore(&window);
    Ok(())
}

/// 保留命令签名兼容；临时全屏磁盘诊断日志已停用，避免主线程同步写盘与日志文件持续增长。
pub fn fs_debug_log(_msg: &str) {}

#[tauri::command]
pub fn wise_fs_debug_log(_msg: String) {}

#[cfg(target_os = "macos")]
fn fullscreen_by_label() -> &'static std::sync::Mutex<std::collections::HashMap<String, bool>> {
    static FULLSCREEN_BY_LABEL: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, bool>>,
    > = std::sync::OnceLock::new();
    FULLSCREEN_BY_LABEL.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 窗口销毁时清理全屏状态缓存，避免多开/关闭辅助窗口长期累积。
pub fn forget_window_fullscreen_state(window_label: &str) {
    #[cfg(target_os = "macos")]
    {
        let mut guard = fullscreen_by_label()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.remove(window_label);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window_label;
}

/// 系统绿点 / ⌃⌘F 触发的全屏不经过上面的命令：借 Resized 事件对比全屏状态翻转，
/// 同样补一次 first responder 恢复。普通拖拽缩放状态不变，直接跳过。
pub fn sync_fullscreen_focus_on_resized(window: &tauri::Window) {
    #[cfg(target_os = "macos")]
    {
        let Ok(fullscreen) = window.is_fullscreen() else {
            return;
        };
        let mut guard = fullscreen_by_label()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let previous = guard.insert(window.label().to_string(), fullscreen);
        drop(guard);
        if previous == Some(fullscreen) {
            return;
        }
        schedule_webview_first_responder_restore(window);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_focus_restore_accepts_window_without_messaging_non_view_responders() {
        let window = 1u8;
        let content = 2u8;
        let editor = 3u8;
        let child_webview = 4u8;
        assert!(web_focus_is_vacant(std::ptr::null(), &window, &content));
        assert!(web_focus_is_vacant(&window, &window, &content));
        assert!(web_focus_is_vacant(&content, &window, &content));
        assert!(!web_focus_is_vacant(&editor, &window, &content));
        assert!(!web_focus_is_vacant(&child_webview, &window, &content));
    }

    #[test]
    fn recognizes_main_workspace_labels() {
        assert!(is_main_workspace_window_label("main"));
        assert!(is_main_workspace_window_label("main-dock-123"));
        assert!(!is_main_workspace_window_label("mascot"));
        assert!(!is_main_workspace_window_label("hud"));
    }

    #[test]
    fn primary_label_is_exclusive() {
        assert!(is_primary_main_workspace_window_label("main"));
        assert!(!is_primary_main_workspace_window_label("main-dock-1"));
    }

    #[test]
    fn workspace_selection_key_matches_frontend() {
        assert_eq!(
            workspace_window_selection_storage_key("main-dock-123"),
            "wise.workspace.windowSelection.v1:main-dock-123"
        );
    }

    #[test]
    fn workspace_multi_pane_key_matches_frontend() {
        assert_eq!(
            workspace_window_multi_pane_storage_key("main-dock-123"),
            "wise.mainLayout.multiPaneState.v1:main-dock-123"
        );
    }

    #[test]
    fn accepts_in_window_points_and_rejects_far_drift() {
        assert!(is_point_within_window_bounds(120.0, 20.0, 1200.0, 800.0));
        assert!(is_point_within_window_bounds(-8.0, 804.0, 1200.0, 800.0));
        assert!(!is_point_within_window_bounds(-50.0, 20.0, 1200.0, 800.0));
        assert!(!is_point_within_window_bounds(1300.0, 20.0, 1200.0, 800.0));
    }

    #[test]
    fn computes_manual_drag_origin_from_screen_delta() {
        assert_eq!(
            compute_manual_drag_origin((100.0, 200.0), (500.0, 600.0), (545.0, 580.0)),
            (145.0, 180.0)
        );
    }
}
