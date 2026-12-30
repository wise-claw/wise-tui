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
#[derive(Clone, Copy, PartialEq, Eq)]
enum OverlayDragPhase {
    /// 已向 WindowServer 提交 `performWindowDragWithEvent:`，等待确认是否已由系统接管。
    /// 在此阶段绝不调用 `setFrameOrigin:`，避免与 WindowServer 竞态抢位置导致抖动。
    AwaitingNativeTakeover {
        started_at: std::time::Instant,
        drag_events_seen: u8,
    },
    /// 已确认 WindowServer 正在拖动窗口，本轮按下不再介入。
    NativeActive,
    /// 已确认 WindowServer 未接管，由主线程平滑接管 `setFrameOrigin:` 并消费拖动事件。
    ManualActive,
}

#[cfg(target_os = "macos")]
struct OverlayDragSession {
    win: tauri::Window,
    window_number: isize,
    event_number: Option<isize>,
    phase: OverlayDragPhase,
    /// 调用 `performWindowDragWithEvent:` 之后的窗口原点，用于探测 WindowServer 是否已开始移动窗口。
    initial_window_origin: (f64, f64),
    /// 调用 `performWindowDragWithEvent:` 之后的鼠标屏幕坐标，用于判断用户是否持续拖动但窗口未动。
    post_call_mouse_screen: (f64, f64),
    /// 手动兜底拖动时使用的锚点（优先与 LeftMouseDown 抓取点对齐，避免偏离光标）。
    anchor_window_origin: (f64, f64),
    anchor_mouse_screen: (f64, f64),
    last_requested_origin: Option<(f64, f64)>,
    last_observed_origin: (f64, f64),
}

#[cfg(target_os = "macos")]
static OVERLAY_DRAG_CURSOR_MODE: std::sync::atomic::AtomicU8 =
    std::sync::atomic::AtomicU8::new(0);

#[cfg(target_os = "macos")]
static OVERLAY_CURSOR_OVER_TRAFFIC_LIGHTS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "macos")]
thread_local! {
    static LAST_LEFT_MOUSE_DOWN: std::cell::RefCell<
        Option<objc2::rc::Retained<objc2_app_kit::NSEvent>>,
    > = const { std::cell::RefCell::new(None) };
    static OVERLAY_DRAG_SESSION: std::cell::RefCell<Option<OverlayDragSession>> =
        const { std::cell::RefCell::new(None) };
    static APPLYING_MANUAL_OVERLAY_MOVE: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
}

#[cfg(any(target_os = "macos", test))]
fn compute_manual_drag_origin(
    start_origin: (f64, f64),
    start_mouse: (f64, f64),
    current_mouse: (f64, f64),
) -> (f64, f64) {
    (
        (start_origin.0 + (current_mouse.0 - start_mouse.0)).round(),
        (start_origin.1 + (current_mouse.1 - start_mouse.1)).round(),
    )
}

#[cfg(any(target_os = "macos", test))]
fn has_origin_moved(a: (f64, f64), b: (f64, f64), threshold: f64) -> bool {
    (a.0 - b.0).abs() >= threshold || (a.1 - b.1).abs() >= threshold
}

#[cfg(any(target_os = "macos", test))]
fn should_promote_to_manual_drag(
    elapsed_ms: u64,
    drag_events_seen: u8,
    cursor_travel_pt: f64,
) -> bool {
    cursor_travel_pt >= 3.0 && (elapsed_ms >= 45 || drag_events_seen >= 4)
}

#[cfg(any(target_os = "macos", test))]
fn resolve_manual_drag_anchor(
    pre_frame_origin: (f64, f64),
    post_frame_origin: (f64, f64),
    post_mouse_screen: (f64, f64),
    left_down_screen: Option<(f64, f64)>,
) -> ((f64, f64), (f64, f64)) {
    const MAX_GRAB_DRIFT_PT: f64 = 120.0;
    if let Some(down_screen) = left_down_screen {
        let drift = (post_mouse_screen.0 - down_screen.0)
            .hypot(post_mouse_screen.1 - down_screen.1);
        if drift <= MAX_GRAB_DRIFT_PT {
            return (pre_frame_origin, down_screen);
        }
    }
    (post_frame_origin, post_mouse_screen)
}

#[cfg(any(target_os = "macos", test))]
fn is_same_drag_session(
    active: Option<(isize, Option<isize>)>,
    window_number: isize,
    event_number: Option<isize>,
) -> bool {
    let Some((active_win, active_event)) = active else {
        return false;
    };
    if active_win != window_number {
        return false;
    }
    match (active_event, event_number) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    }
}

#[cfg(target_os = "macos")]
fn lock_overlay_window_movable_macos(win: &tauri::Window) {
    if let Ok(ptr) = win.ns_window() {
        if !ptr.is_null() {
            unsafe {
                let obj = ptr as *const objc2::runtime::AnyObject;
                let _: () = objc2::msg_send![obj, setMovable: false];
                let _: () = objc2::msg_send![obj, setMovableByWindowBackground: false];
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn clear_overlay_drag_session_macos(lock_window: bool) {
    let prev = OVERLAY_DRAG_SESSION.with(|slot| slot.borrow_mut().take());
    if lock_window {
        if let Some(state) = prev {
            lock_overlay_window_movable_macos(&state.win);
        }
    }
}

#[cfg(target_os = "macos")]
fn is_native_overlay_drag_active_macos() -> bool {
    OVERLAY_DRAG_SESSION.with(|slot| {
        slot.try_borrow()
            .ok()
            .and_then(|guard| guard.as_ref().map(|s| s.phase == OverlayDragPhase::NativeActive))
            .unwrap_or(false)
    })
}

/// 当窗口收到系统 `WindowEvent::Moved`（且并非我们手动 `setFrameOrigin:` 触发）时，
/// 说明 macOS WindowServer 正在原生拖动窗口，立即将本轮拖动标记为 `NativeActive`，
/// 彻底杜绝手动兜底与 WindowServer 竞态抢位置导致的抖动。
#[cfg(target_os = "macos")]
pub fn notify_overlay_window_moved(win: &tauri::Window) {
    let mark_native = |window_number: isize| {
        if APPLYING_MANUAL_OVERLAY_MOVE.with(|flag| flag.get()) {
            return;
        }
        OVERLAY_DRAG_SESSION.with(|slot| {
            if let Ok(mut guard) = slot.try_borrow_mut() {
                if let Some(state) = guard.as_mut() {
                    if state.window_number == window_number {
                        state.phase = OverlayDragPhase::NativeActive;
                    }
                }
            }
        });
    };

    if objc2::MainThreadMarker::new().is_some() {
        if let Ok(ptr) = win.ns_window() {
            if !ptr.is_null() {
                let window_number: isize = unsafe {
                    let obj = ptr as *const objc2::runtime::AnyObject;
                    objc2::msg_send![obj, windowNumber]
                };
                mark_native(window_number);
            }
        }
    } else {
        let win = win.clone();
        let _ = win.clone().run_on_main_thread(move || {
            notify_overlay_window_moved(&win);
        });
    }
}

/// 在主线程捕获真实的 `LeftMouseDown` / `LeftMouseDragged` / `LeftMouseUp` 事件：
/// 1) 保留原始 `LeftMouseDown` 供 `performWindowDragWithEvent:` 优先走系统 WindowServer 原生拖动；
/// 2) 仅在确认 WindowServer 未接管（经过短宽限窗口且窗口原点纹丝不动）时，才平滑切换到手动 `setFrameOrigin:`
///    并消费 `LeftMouseDragged` 事件，既保证不失灵又彻底避免与 WindowServer / WebView 竞态抖动。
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
                clear_overlay_drag_session_macos(false);
            }
            NSEventType::LeftMouseDragged => {
                if NSEvent::pressedMouseButtons() & 1 == 0 {
                    clear_overlay_drag_session_macos(true);
                    return event.as_ptr();
                }

                // 在持有 RefCell 借用期间只做状态决策，不调用 setFrameOrigin:，
                // 避免触发 windowDidMove: 回调重入导致借用冲突。
                enum DragAction {
                    PassThrough,
                    ConsumeNoMove,
                    ApplyManualMove {
                        ns_window: *const objc2::runtime::AnyObject,
                        next_origin: (f64, f64),
                    },
                    ClearAndPassThrough,
                }

                let action = OVERLAY_DRAG_SESSION.with(|slot| {
                    let mut guard = slot.borrow_mut();
                    let Some(state) = guard.as_mut() else {
                        return DragAction::PassThrough;
                    };
                    if state.phase == OverlayDragPhase::NativeActive {
                        return DragAction::PassThrough;
                    }
                    let Ok(ptr) = state.win.ns_window() else {
                        return DragAction::ClearAndPassThrough;
                    };
                    if ptr.is_null() {
                        return DragAction::ClearAndPassThrough;
                    }
                    let ns_window = ptr as *const objc2::runtime::AnyObject;
                    let frame: NSRect = unsafe { objc2::msg_send![ns_window, frame] };
                    let current_origin = (frame.origin.x, frame.origin.y);
                    let screen = NSEvent::mouseLocation();
                    let current_mouse = (screen.x, screen.y);

                    match state.phase {
                        OverlayDragPhase::NativeActive => DragAction::PassThrough,
                        OverlayDragPhase::AwaitingNativeTakeover {
                            started_at,
                            ref mut drag_events_seen,
                        } => {
                            // 若 WindowServer 已移动窗口，立即转入 NativeActive，绝不介入。
                            if has_origin_moved(current_origin, state.initial_window_origin, 0.5) {
                                state.phase = OverlayDragPhase::NativeActive;
                                return DragAction::PassThrough;
                            }
                            *drag_events_seen = drag_events_seen.saturating_add(1);
                            let elapsed_ms = started_at.elapsed().as_millis() as u64;
                            let travel = (current_mouse.0 - state.post_call_mouse_screen.0)
                                .hypot(current_mouse.1 - state.post_call_mouse_screen.1);
                            if !should_promote_to_manual_drag(
                                elapsed_ms,
                                *drag_events_seen,
                                travel,
                            ) {
                                return DragAction::PassThrough;
                            }
                            state.phase = OverlayDragPhase::ManualActive;
                            state.last_observed_origin = current_origin;
                            let next_origin = compute_manual_drag_origin(
                                state.anchor_window_origin,
                                state.anchor_mouse_screen,
                                current_mouse,
                            );
                            if state.last_requested_origin == Some(next_origin) {
                                return DragAction::ConsumeNoMove;
                            }
                            state.last_requested_origin = Some(next_origin);
                            DragAction::ApplyManualMove {
                                ns_window,
                                next_origin,
                            }
                        }
                        OverlayDragPhase::ManualActive => {
                            // 若外部（WindowServer）意外接管并移动了窗口，立即让权。
                            if has_origin_moved(current_origin, state.last_observed_origin, 2.0) {
                                state.phase = OverlayDragPhase::NativeActive;
                                return DragAction::PassThrough;
                            }
                            let next_origin = compute_manual_drag_origin(
                                state.anchor_window_origin,
                                state.anchor_mouse_screen,
                                current_mouse,
                            );
                            if state.last_requested_origin == Some(next_origin) {
                                return DragAction::ConsumeNoMove;
                            }
                            state.last_requested_origin = Some(next_origin);
                            DragAction::ApplyManualMove {
                                ns_window,
                                next_origin,
                            }
                        }
                    }
                });

                match action {
                    DragAction::PassThrough => {}
                    DragAction::ClearAndPassThrough => {
                        clear_overlay_drag_session_macos(false);
                    }
                    DragAction::ConsumeNoMove => {
                        return std::ptr::null_mut();
                    }
                    DragAction::ApplyManualMove {
                        ns_window,
                        next_origin,
                    } => {
                        APPLYING_MANUAL_OVERLAY_MOVE.with(|flag| flag.set(true));
                        let actual_origin = unsafe {
                            let origin = NSPoint {
                                x: next_origin.0,
                                y: next_origin.1,
                            };
                            let _: () = objc2::msg_send![ns_window, setFrameOrigin: origin];
                            let after: NSRect = objc2::msg_send![ns_window, frame];
                            (after.origin.x, after.origin.y)
                        };
                        APPLYING_MANUAL_OVERLAY_MOVE.with(|flag| flag.set(false));
                        OVERLAY_DRAG_SESSION.with(|slot| {
                            if let Ok(mut guard) = slot.try_borrow_mut() {
                                if let Some(state) = guard.as_mut() {
                                    state.last_observed_origin = actual_origin;
                                }
                            }
                        });
                        // 手动拖动期间消费 LeftMouseDragged，避免 WebView 收到错位坐标并反复触发 mousemove/IPC。
                        return std::ptr::null_mut();
                    }
                }
            }
            NSEventType::LeftMouseUp => {
                LAST_LEFT_MOUSE_DOWN.with(|slot| {
                    *slot.borrow_mut() = None;
                });
                clear_overlay_drag_session_macos(true);
                if OVERLAY_DRAG_CURSOR_MODE.load(Ordering::Relaxed) == 2 {
                    OVERLAY_DRAG_CURSOR_MODE.store(0, Ordering::Relaxed);
                }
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
        ensure_overlay_drag_cursor_monitor_macos();
        // 左键按下拖动中不要重新锁死 movable，避免点击未聚焦窗口顶栏时 Focused 竞态打断拖动。
        if NSEvent::pressedMouseButtons() & 1 != 0 {
            return;
        }
        lock_overlay_window_movable_macos(&win);
    });
}

/// Overlay 顶栏在 `LeftMouseDown` 后调用 `performWindowDragWithEvent:`。
/// macOS 26/27 AppKit 要求 `isMovable == true` 且传入真实的 `LeftMouseDown` 事件；
/// 先去重同一轮按下的重复 IPC，优先复用真实 `LeftMouseDown` 交给 WindowServer 原生拖动，
/// 仅在宽限窗口后确认 WindowServer 未接管时才由主线程兜底，杜绝双路径同时拖动导致的抖动。
#[cfg(target_os = "macos")]
fn perform_overlay_chrome_drag(
    win: &tauri::Window,
    ns_window: *const objc2::runtime::AnyObject,
    event: Option<&objc2_app_kit::NSEvent>,
    cached_left_down: Option<&objc2_app_kit::NSEvent>,
) {
    use objc2_app_kit::{NSEvent, NSEventType};
    use objc2_foundation::NSRect;

    unsafe {
        let target_window_number: isize = objc2::msg_send![ns_window, windowNumber];
        let pre_frame: NSRect = objc2::msg_send![ns_window, frame];
        let pre_origin = (pre_frame.origin.x, pre_frame.origin.y);

        let is_valid_left_down = |candidate: &NSEvent| -> bool {
            if candidate.r#type() != NSEventType::LeftMouseDown {
                return false;
            }
            if candidate.windowNumber() != target_window_number {
                return false;
            }
            let loc = candidate.locationInWindow();
            is_point_within_window_bounds(loc.x, loc.y, pre_frame.size.width, pre_frame.size.height)
        };

        let direct_left_down = event
            .filter(|current| is_valid_left_down(current))
            .or_else(|| cached_left_down.filter(|cached| is_valid_left_down(cached)));

        let event_number = direct_left_down
            .map(|ev| ev.eventNumber())
            .or_else(|| {
                event
                    .filter(|current| {
                        current.windowNumber() == target_window_number
                            && matches!(
                                current.r#type(),
                                NSEventType::LeftMouseDown | NSEventType::LeftMouseDragged
                            )
                    })
                    .map(|current| current.eventNumber())
            });

        // 同一轮鼠标按下的重复 IPC 直接忽略，避免拖动中途二次触发 performWindowDragWithEvent: 或重置锚点导致跳动。
        let already_active = OVERLAY_DRAG_SESSION.with(|slot| {
            let guard = slot.borrow();
            let active = guard.as_ref().map(|s| (s.window_number, s.event_number));
            is_same_drag_session(active, target_window_number, event_number)
        });
        if already_active {
            return;
        }

        clear_overlay_drag_session_macos(false);
        // 必须在 performWindowDragWithEvent: 前恢复 movable=true，否则 macOS AppKit 会拒绝拖动窗口。
        let _: () = objc2::msg_send![ns_window, setMovable: true];

        let left_down_screen = direct_left_down.map(|down| {
            let loc = down.locationInWindow();
            (pre_origin.0 + loc.x, pre_origin.1 + loc.y)
        });

        let invoked_native = if let Some(current) = direct_left_down {
            let _: () = objc2::msg_send![ns_window, performWindowDragWithEvent: current];
            true
        } else {
            false
        };

        // 若 performWindowDragWithEvent: 为同步模态循环且返回时鼠标已松开，立刻恢复锁定。
        if NSEvent::pressedMouseButtons() & 1 == 0 {
            let _: () = objc2::msg_send![ns_window, setMovable: false];
            let _: () = objc2::msg_send![ns_window, setMovableByWindowBackground: false];
            return;
        }

        let post_frame: NSRect = objc2::msg_send![ns_window, frame];
        let post_origin = (post_frame.origin.x, post_frame.origin.y);
        let post_mouse_pt = NSEvent::mouseLocation();
        let post_mouse = (post_mouse_pt.x, post_mouse_pt.y);

        let phase = if !invoked_native {
            OverlayDragPhase::ManualActive
        } else if has_origin_moved(post_origin, pre_origin, 0.5) {
            OverlayDragPhase::NativeActive
        } else {
            OverlayDragPhase::AwaitingNativeTakeover {
                started_at: std::time::Instant::now(),
                drag_events_seen: 0,
            }
        };

        let (anchor_window_origin, anchor_mouse_screen) =
            resolve_manual_drag_anchor(pre_origin, post_origin, post_mouse, left_down_screen);

        OVERLAY_DRAG_SESSION.with(|slot| {
            *slot.borrow_mut() = Some(OverlayDragSession {
                win: win.clone(),
                window_number: target_window_number,
                event_number,
                phase,
                initial_window_origin: post_origin,
                post_call_mouse_screen: post_mouse,
                anchor_window_origin,
                anchor_mouse_screen,
                last_requested_origin: None,
                last_observed_origin: post_origin,
            });
        });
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

#[cfg(any(target_os = "macos", test))]
fn is_point_in_union_rects(x: f64, y: f64, rects: &[(f64, f64, f64, f64)]) -> bool {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut any = false;
    for &(ox, oy, w, h) in rects {
        if w <= 0.0 || h <= 0.0 {
            continue;
        }
        any = true;
        if ox < min_x {
            min_x = ox;
        }
        if oy < min_y {
            min_y = oy;
        }
        if ox + w > max_x {
            max_x = ox + w;
        }
        if oy + h > max_y {
            max_y = oy + h;
        }
    }
    any && x >= min_x && x <= max_x && y >= min_y && y <= max_y
}

#[cfg(target_os = "macos")]
fn apply_overlay_cursor_macos(mode: u8) {
    use objc2::runtime::AnyObject;
    unsafe {
        let class = objc2::class!(NSCursor);
        let cursor: *const AnyObject = match mode {
            3 => objc2::msg_send![class, pointingHandCursor],
            2 => objc2::msg_send![class, closedHandCursor],
            0 => objc2::msg_send![class, arrowCursor],
            _ => objc2::msg_send![class, openHandCursor],
        };
        if !cursor.is_null() {
            let _: () = objc2::msg_send![cursor, set];
        }
    }
}

#[cfg(target_os = "macos")]
unsafe fn is_point_over_standard_window_buttons_macos(
    ns_window: *const objc2::runtime::AnyObject,
    loc_in_window: objc2_foundation::NSPoint,
) -> bool {
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSRect;

    if ns_window.is_null() {
        return false;
    }
    let mut rects = [(0.0f64, 0.0f64, 0.0f64, 0.0f64); 3];
    let mut count = 0usize;
    // 0 = NSWindowCloseButton, 1 = NSWindowMiniaturizeButton, 2 = NSWindowZoomButton
    for button_kind in 0usize..=2usize {
        let btn: *const AnyObject = objc2::msg_send![ns_window, standardWindowButton: button_kind];
        if btn.is_null() {
            continue;
        }
        let hidden: bool = objc2::msg_send![btn, isHidden];
        if hidden {
            continue;
        }
        let bounds: NSRect = objc2::msg_send![btn, bounds];
        let rect_in_window: NSRect = objc2::msg_send![
            btn,
            convertRect: bounds,
            toView: std::ptr::null::<AnyObject>()
        ];
        rects[count] = (
            rect_in_window.origin.x,
            rect_in_window.origin.y,
            rect_in_window.size.width,
            rect_in_window.size.height,
        );
        count += 1;
    }
    is_point_in_union_rects(loc_in_window.x, loc_in_window.y, &rects[..count])
}

#[cfg(target_os = "macos")]
fn is_cursor_over_standard_window_buttons_macos(win: &tauri::Window) -> bool {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::NSEvent;
    use objc2_foundation::NSPoint;

    let Ok(ptr) = win.ns_window() else {
        return false;
    };
    if ptr.is_null() {
        return false;
    }
    unsafe {
        let ns_window = ptr as *const AnyObject;
        let screen_pt = NSEvent::mouseLocation();
        let loc_in_window: NSPoint = objc2::msg_send![ns_window, convertPointFromScreen: screen_pt];
        is_point_over_standard_window_buttons_macos(ns_window, loc_in_window)
    }
}

#[cfg(target_os = "macos")]
fn ensure_overlay_drag_cursor_monitor_macos() {
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, Ordering};
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType};

    static MONITOR_INSTALLED: AtomicBool = AtomicBool::new(false);
    if MONITOR_INSTALLED.swap(true, Ordering::Relaxed) {
        return;
    }

    let block = RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
        let ev = unsafe { event.as_ref() };
        if ev.r#type() == NSEventType::LeftMouseDragged {
            if is_native_overlay_drag_active_macos() {
                return event.as_ptr();
            }
            let current = OVERLAY_DRAG_CURSOR_MODE.load(Ordering::Relaxed);
            if current != 0 {
                apply_overlay_cursor_macos(current);
            }
            return event.as_ptr();
        }

        // MouseMoved：悬停在系统红绿灯按钮区域（关闭 / 最小化 / 全屏）时切为点击手型，
        // 避免底层顶栏拖区的 openHandCursor 覆盖系统按钮光标。
        let ev_obj = event.as_ptr() as *const AnyObject;
        let ns_window: *const AnyObject = unsafe { objc2::msg_send![ev_obj, window] };
        let over_traffic_lights = if !ns_window.is_null() {
            unsafe { is_point_over_standard_window_buttons_macos(ns_window, ev.locationInWindow()) }
        } else {
            false
        };
        let current = OVERLAY_DRAG_CURSOR_MODE.load(Ordering::Relaxed);
        if over_traffic_lights && current != 2 {
            OVERLAY_CURSOR_OVER_TRAFFIC_LIGHTS.store(true, Ordering::Relaxed);
            apply_overlay_cursor_macos(3);
            return event.as_ptr();
        }
        let was_over = OVERLAY_CURSOR_OVER_TRAFFIC_LIGHTS.swap(false, Ordering::Relaxed);
        if current != 0 {
            apply_overlay_cursor_macos(current);
        } else if was_over {
            apply_overlay_cursor_macos(0);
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

#[cfg(target_os = "macos")]
fn set_overlay_drag_cursor_macos(win: &tauri::Window, kind: &str) {
    use std::sync::atomic::Ordering;

    let mode: u8 = match kind {
        "grabbing" => 2,
        "reset" => 0,
        _ => 1,
    };
    OVERLAY_DRAG_CURSOR_MODE.store(mode, Ordering::Relaxed);
    ensure_overlay_drag_cursor_monitor_macos();

    if mode != 2 && is_cursor_over_standard_window_buttons_macos(win) {
        OVERLAY_CURSOR_OVER_TRAFFIC_LIGHTS.store(true, Ordering::Relaxed);
        apply_overlay_cursor_macos(3);
        return;
    }
    OVERLAY_CURSOR_OVER_TRAFFIC_LIGHTS.store(false, Ordering::Relaxed);
    apply_overlay_cursor_macos(mode);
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
                clear_overlay_drag_session_macos(false);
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
                set_overlay_drag_cursor_macos(&window, &kind);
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

pub fn workspace_window_repo_main_bindings_storage_key(window_label: &str) -> String {
    format!(
        "wise.repositoryMainSessionBindings.v1:{}",
        sanitize_window_label_for_filename(window_label)
    )
}

/// 辅助窗销毁后清理按窗隔离的 tabs、侧栏选中、多屏布局与仓库主会话绑定快照。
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
        let bindings_key = workspace_window_repo_main_bindings_storage_key(window_label);
        let _ = db.delete_setting(&bindings_key);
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
///
/// 优先级：已聚焦主工作区窗 → 可见的 `main` → 可见的辅助主窗 → 隐藏的 `main` → 其它辅助主窗。
/// 这样在 macOS 上隐藏 `main` 而仅留辅助窗可见时，快捷键和前台操作不会误把隐藏的 `main` 拉出来。
pub fn resolve_main_workspace_window_for_focus(app: &AppHandle) -> Option<tauri::Window> {
    let mut focused: Option<tauri::Window> = None;
    let mut visible_primary: Option<tauri::Window> = None;
    let mut visible_aux: Option<tauri::Window> = None;
    let mut hidden_primary: Option<tauri::Window> = None;
    let mut any_aux: Option<tauri::Window> = None;

    for (label, window) in app.windows() {
        if !is_main_workspace_window_label(&label) {
            continue;
        }
        if window.is_focused().unwrap_or(false) {
            focused = Some(window);
            break;
        }
        let visible = window.is_visible().unwrap_or(true);
        if label == PRIMARY_MAIN_WINDOW_LABEL {
            if visible {
                visible_primary = Some(window);
            } else {
                hidden_primary = Some(window);
            }
        } else if visible && visible_aux.is_none() {
            visible_aux = Some(window);
        } else if any_aux.is_none() {
            any_aux = Some(window);
        }
    }

    focused
        .or(visible_primary)
        .or(visible_aux)
        .or(hidden_primary)
        .or(any_aux)
}

/// 检查是否存在除 `exclude_label` 之外仍可见的主工作区窗口。
pub fn has_other_visible_main_workspace_windows(app: &AppHandle, exclude_label: &str) -> bool {
    app.windows().into_iter().any(|(label, win)| {
        is_main_workspace_window_label(&label)
            && label != exclude_label
            && win.is_visible().unwrap_or(false)
    })
}

/// 聚焦最近使用的主工作区窗口；优先已聚焦窗口，其次可见窗口，再隐藏的 `main`。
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

/// 优先定向派发到指定归属窗口；若归属窗口已关闭或未记录，则回退到全部主工作区窗口。
pub fn emit_to_window_or_main_workspaces<S: serde::Serialize + Clone>(
    app: &AppHandle,
    target_window: Option<&str>,
    event: &str,
    payload: S,
) {
    if let Some(label) = target_window.map(str::trim).filter(|s| !s.is_empty()) {
        if app.get_window(label).is_some() {
            let _ = app.emit_to(label, event, payload);
            return;
        }
    }
    emit_to_main_workspace_windows(app, event, payload);
}

static AUX_MAIN_WINDOW_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_aux_main_window_label(now_millis: u128) -> String {
    let seq = AUX_MAIN_WINDOW_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{AUX_MAIN_WINDOW_LABEL_PREFIX}-{now_millis}-{seq}")
}

pub const SMALL_SCREEN_WIDTH_THRESHOLD_PX: f64 = 900.0;
const NEW_WINDOW_MIN_LOGICAL_WIDTH: f64 = 420.0;
const NEW_WINDOW_MIN_LOGICAL_HEIGHT: f64 = 420.0;

fn clamp_inherited_window_size(width: f64, height: f64) -> (f64, f64) {
    (
        width.clamp(NEW_WINDOW_MIN_LOGICAL_WIDTH, 2400.0),
        height.clamp(NEW_WINDOW_MIN_LOGICAL_HEIGHT, 1600.0),
    )
}

fn build_aux_main_window_route(repository_id: Option<i64>, small_screen: bool) -> String {
    let mut query_parts = Vec::new();
    if let Some(repo_id) = repository_id {
        query_parts.push(format!("dockRepoId={repo_id}"));
    }
    if small_screen {
        query_parts.push(String::from("smallScreen=1"));
    }
    if query_parts.is_empty() {
        String::from("index.html")
    } else {
        format!("index.html?{}", query_parts.join("&"))
    }
}

/// 新开主工作区窗口默认继承参考窗口的逻辑尺寸与轻微错位（+28, +28），
/// 避免新窗口叠在原窗口正上方不易察觉或尺寸骤缩。
fn resolve_new_window_geometry(app: &AppHandle) -> ((f64, f64), Option<(f64, f64)>) {
    const DEFAULT_W: f64 = 1200.0;
    const DEFAULT_H: f64 = 800.0;
    const CASCADE_OFFSET: f64 = 28.0;

    let Some(anchor) = resolve_main_workspace_window_for_focus(app) else {
        return ((DEFAULT_W, DEFAULT_H), None);
    };
    let scale = anchor.scale_factor().unwrap_or(1.0).max(0.5);
    let size = anchor
        .inner_size()
        .ok()
        .map(|s| clamp_inherited_window_size(s.width as f64 / scale, s.height as f64 / scale))
        .unwrap_or((DEFAULT_W, DEFAULT_H));

    let position = anchor.outer_position().ok().map(|pos| {
        let mut x = pos.x as f64 / scale + CASCADE_OFFSET;
        let mut y = pos.y as f64 / scale + CASCADE_OFFSET;
        if let Ok(Some(monitor)) = anchor.current_monitor() {
            let m_scale = monitor.scale_factor().max(0.5);
            let work = monitor.work_area();
            let min_x = work.position.x as f64 / m_scale;
            let min_y = work.position.y as f64 / m_scale;
            let max_x = min_x + (work.size.width as f64 / m_scale - size.0).max(0.0);
            let max_y = min_y + (work.size.height as f64 / m_scale - size.1).max(0.0);
            if x > max_x {
                x = min_x + CASCADE_OFFSET;
            }
            if y > max_y {
                y = min_y + CASCADE_OFFSET;
            }
            x = x.clamp(min_x, max_x.max(min_x));
            y = y.clamp(min_y, max_y.max(min_y));
        }
        (x, y)
    });

    (size, position)
}

pub fn open_main_workspace_window(
    app: &AppHandle,
    repository_id: Option<i64>,
) -> Result<String, String> {
    let now_millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    let label = next_aux_main_window_label(now_millis);
    let title = initial_window_title(app, repository_id);
    let ((width, height), cascade_pos) = resolve_new_window_geometry(app);
    let small_screen = width <= SMALL_SCREEN_WIDTH_THRESHOLD_PX;
    let route = build_aux_main_window_route(repository_id, small_screen);
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(route.into()))
        .title(title)
        .inner_size(width, height)
        .min_inner_size(NEW_WINDOW_MIN_LOGICAL_WIDTH, NEW_WINDOW_MIN_LOGICAL_HEIGHT)
        // 与主窗口 tauri.conf.json 的 `dragDropEnabled:false` 对齐：禁用 Tauri 原生拖拽拦截，
        // 否则辅助窗口内 webview 的 HTML5 dragover/drop 事件会被抑制，文件树/系统文件拖到会话输入框均无法放入。
        .disable_drag_drop_handler();

    if let Some((x, y)) = cascade_pos {
        builder = builder.position(x, y);
    }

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

/// macOS 主窗红点关闭 / 菜单关闭：若有其他可见主工作区窗口，仅隐藏当前主窗，
/// 避免 `app.hide()` 连带把其他独立窗口全部藏掉；仅当主窗是最后一个可见工作区窗口时才隐藏应用。
#[cfg(target_os = "macos")]
pub fn hide_or_close_primary_main_window_macos(
    app: &AppHandle,
    win: &tauri::Window,
) -> Result<(), String> {
    if has_other_visible_main_workspace_windows(app, win.label()) {
        win.hide().map_err(|e| e.to_string())?;
        // 把焦点平滑交回任一剩余可见的主工作区窗口。
        if let Some(next_win) = app.windows().into_iter().find_map(|(lbl, candidate)| {
            if is_main_workspace_window_label(&lbl)
                && lbl != win.label()
                && candidate.is_visible().unwrap_or(false)
            {
                Some(candidate)
            } else {
                None
            }
        }) {
            let _ = focus_window(&next_win);
        }
        return Ok(());
    }
    app.hide().map_err(|e| e.to_string())
}

/// 关闭当前聚焦的主工作区窗口；主窗在 macOS 上按是否仍有其他可见窗口决定仅隐藏主窗或隐藏应用。
pub fn close_focused_main_workspace_window(app: &AppHandle) -> Result<(), String> {
    for (label, win) in app.windows() {
        if !is_main_workspace_window_label(&label) || !win.is_focused().unwrap_or(false) {
            continue;
        }
        if is_primary_main_workspace_window_label(&label) {
            #[cfg(target_os = "macos")]
            {
                hide_or_close_primary_main_window_macos(app, &win)?;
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
                hide_or_close_primary_main_window_macos(app, &win)?;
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

const SMALL_SCREEN_TILE_MAX_LOGICAL_WIDTH: f64 = 880.0;
const SMALL_SCREEN_SINGLE_TARGET_LOGICAL_WIDTH: f64 = 660.0;
const SMALL_SCREEN_TILE_MARGIN_LOGICAL: f64 = 6.0;
const SMALL_SCREEN_TILE_GAP_LOGICAL: f64 = 6.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SmallScreenTileRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

fn choose_small_screen_tile_grid(
    count: usize,
    avail_logical_w: f64,
    avail_logical_h: f64,
) -> (usize, usize) {
    match count {
        0 => (0, 0),
        1 => (1, 1),
        2 => (2, 1),
        3 => {
            let min_three_col_w =
                3.0 * NEW_WINDOW_MIN_LOGICAL_WIDTH + 2.0 * SMALL_SCREEN_TILE_GAP_LOGICAL;
            if avail_logical_w >= min_three_col_w {
                (3, 1)
            } else {
                (2, 2)
            }
        }
        4 => {
            let min_two_row_h =
                2.0 * NEW_WINDOW_MIN_LOGICAL_HEIGHT + SMALL_SCREEN_TILE_GAP_LOGICAL;
            let min_four_col_w =
                4.0 * NEW_WINDOW_MIN_LOGICAL_WIDTH + 3.0 * SMALL_SCREEN_TILE_GAP_LOGICAL;
            if avail_logical_h < min_two_row_h && avail_logical_w >= min_four_col_w {
                (4, 1)
            } else {
                (2, 2)
            }
        }
        5 | 6 => (3, 2),
        7 | 8 => {
            let min_four_col_w =
                4.0 * NEW_WINDOW_MIN_LOGICAL_WIDTH + 3.0 * SMALL_SCREEN_TILE_GAP_LOGICAL;
            if avail_logical_w >= min_four_col_w {
                (4, 2)
            } else {
                (3, 3)
            }
        }
        _ => {
            let cols = (count as f64).sqrt().ceil().max(1.0) as usize;
            let rows = count.div_ceil(cols);
            (cols, rows)
        }
    }
}

/// 计算多个小屏窗口在给定屏幕工作区（物理像素）内的无遮挡平铺布局。
/// 保证：
/// 1) 任意两个窗口外框严格不重叠，且保留清晰间距；
/// 2) 全部窗口落在工作区内（避开菜单栏与 Dock）；
/// 3) 单窗宽度上限 <= 880pt（小于 900pt 小屏阈值），在宽屏显示器上也维持小屏模式。
pub fn compute_small_screen_tile_rects(
    count: usize,
    work_x: i32,
    work_y: i32,
    work_width: u32,
    work_height: u32,
    scale: f64,
) -> Vec<SmallScreenTileRect> {
    if count == 0 || work_width == 0 || work_height == 0 {
        return Vec::new();
    }
    let scale = if scale.is_finite() && scale > 0.0 {
        scale.max(0.5)
    } else {
        1.0
    };
    let margin = (SMALL_SCREEN_TILE_MARGIN_LOGICAL * scale).round() as i32;
    let gap = (SMALL_SCREEN_TILE_GAP_LOGICAL * scale).round() as i32;
    let avail_w = (work_width as i32 - margin * 2).max(1);
    let avail_h = (work_height as i32 - margin * 2).max(1);

    if count == 1 {
        let target_w = ((SMALL_SCREEN_SINGLE_TARGET_LOGICAL_WIDTH * scale).round() as i32)
            .min(avail_w)
            .max(1);
        let x = work_x + work_width as i32 - margin - target_w;
        let y = work_y + margin;
        return vec![SmallScreenTileRect {
            x,
            y,
            width: target_w as u32,
            height: avail_h as u32,
        }];
    }

    let avail_logical_w = avail_w as f64 / scale;
    let avail_logical_h = avail_h as f64 / scale;
    let (cols, rows) = choose_small_screen_tile_grid(count, avail_logical_w, avail_logical_h);
    if cols == 0 || rows == 0 {
        return Vec::new();
    }

    let total_gap_h = gap * (rows as i32 - 1);
    let usable_h = (avail_h - total_gap_h).max(rows as i32);
    let base_h = usable_h / rows as i32;
    let rem_h = usable_h % rows as i32;
    let max_tile_w = (SMALL_SCREEN_TILE_MAX_LOGICAL_WIDTH * scale).round() as i32;

    let mut rects = Vec::with_capacity(count);
    let mut cur_y = work_y + margin;
    let mut placed = 0usize;

    for r in 0..rows {
        let remaining = count.saturating_sub(placed);
        if remaining == 0 {
            break;
        }
        let items_in_row = remaining.min(cols);
        let row_h = base_h + if (r as i32) < rem_h { 1 } else { 0 };

        let total_gap_w = gap * (items_in_row as i32 - 1);
        let raw_usable_w = (avail_w - total_gap_w).max(items_in_row as i32);
        let max_row_content_w = max_tile_w.saturating_mul(items_in_row as i32);
        let row_content_w = raw_usable_w.min(max_row_content_w).max(items_in_row as i32);
        let row_total_w = row_content_w + total_gap_w;
        let mut cur_x = work_x + margin + ((avail_w - row_total_w) / 2).max(0);

        let base_w = row_content_w / items_in_row as i32;
        let rem_w = row_content_w % items_in_row as i32;

        for c in 0..items_in_row {
            let col_w = base_w + if (c as i32) < rem_w { 1 } else { 0 };
            rects.push(SmallScreenTileRect {
                x: cur_x,
                y: cur_y,
                width: col_w.max(1) as u32,
                height: row_h.max(1) as u32,
            });
            cur_x += col_w + gap;
            placed += 1;
        }

        cur_y += row_h + gap;
    }

    rects
}

fn monitors_match(a: &tauri::Monitor, b: &tauri::Monitor) -> bool {
    let pa = a.position();
    let pb = b.position();
    let sa = a.size();
    let sb = b.size();
    pa.x == pb.x && pa.y == pb.y && sa.width == sb.width && sa.height == sb.height
}

/// 快速平铺排列当前屏幕上的全部可见主工作区窗口（支持 1/2/3/4 及更多小屏），各窗口互不遮挡。
pub fn arrange_small_screen_windows(app: &AppHandle) -> Result<usize, String> {
    let anchor = resolve_main_workspace_window_for_focus(app)
        .ok_or_else(|| "未找到 Wise 主窗口".to_string())?;
    let target_monitor = anchor
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| anchor.primary_monitor().ok().flatten())
        .ok_or_else(|| "未获取到当前屏幕信息".to_string())?;

    let scale = target_monitor.scale_factor().max(0.5);
    let work = target_monitor.work_area();

    let mut focused_label: Option<String> = None;
    let mut candidates: Vec<(i32, i32, u8, String, tauri::Window)> = Vec::new();

    for (label, win) in app.windows() {
        if !is_main_workspace_window_label(&label) {
            continue;
        }
        if !win.is_visible().unwrap_or(false) {
            continue;
        }
        if win.is_minimized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
            continue;
        }
        if let Ok(Some(win_monitor)) = win.current_monitor() {
            if !monitors_match(&win_monitor, &target_monitor) {
                continue;
            }
        }
        if win.is_focused().unwrap_or(false) {
            focused_label = Some(label.clone());
        }
        let (outer_x, outer_y) = win
            .outer_position()
            .map(|p| (p.x, p.y))
            .unwrap_or((work.position.x, work.position.y));
        let y_band = (outer_y as f64 / (80.0 * scale)).round() as i32;
        let primary_rank = if is_primary_main_workspace_window_label(&label) { 0 } else { 1 };
        candidates.push((y_band, outer_x, primary_rank, label, win));
    }

    if candidates.is_empty() {
        return Ok(0);
    }

    candidates.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
    });

    let rects = compute_small_screen_tile_rects(
        candidates.len(),
        work.position.x,
        work.position.y,
        work.size.width,
        work.size.height,
        scale,
    );
    let arranged_count = rects.len();

    let mut focus_target: Option<tauri::Window> = None;
    for ((_, _, _, label, win), rect) in candidates.into_iter().zip(rects.into_iter()) {
        if win.is_maximized().unwrap_or(false) {
            let _ = win.unmaximize();
        }
        let (frame_w, frame_h) = match (win.outer_size(), win.inner_size()) {
            (Ok(outer), Ok(inner)) => (
                outer.width.saturating_sub(inner.width),
                outer.height.saturating_sub(inner.height),
            ),
            _ => (0, 0),
        };
        let target_inner_w = rect.width.saturating_sub(frame_w).max(200);
        let target_inner_h = rect.height.saturating_sub(frame_h).max(200);
        let target_logical_w = target_inner_w as f64 / scale;
        let target_logical_h = target_inner_h as f64 / scale;

        if target_logical_w < NEW_WINDOW_MIN_LOGICAL_WIDTH
            || target_logical_h < NEW_WINDOW_MIN_LOGICAL_HEIGHT
        {
            let _ = win.set_min_size(Some(tauri::Size::Logical(tauri::LogicalSize::new(
                target_logical_w.min(NEW_WINDOW_MIN_LOGICAL_WIDTH).max(200.0),
                target_logical_h.min(NEW_WINDOW_MIN_LOGICAL_HEIGHT).max(200.0),
            ))));
        }

        let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            target_inner_w,
            target_inner_h,
        )));
        let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
            rect.x,
            rect.y,
        )));
        let _ = win.show();

        if focused_label.as_deref() == Some(label.as_str()) {
            focus_target = Some(win);
        } else if focus_target.is_none() {
            focus_target = Some(win);
        }
    }

    if let Some(win) = focus_target {
        let _ = win.set_focus();
        focus_main_workspace_primary_webview(app, &win);
    }

    Ok(arranged_count)
}

#[tauri::command]
pub fn wise_arrange_small_screen_windows(app: AppHandle) -> Result<usize, String> {
    arrange_small_screen_windows(&app)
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
    fn workspace_repo_main_bindings_key_matches_frontend() {
        assert_eq!(
            workspace_window_repo_main_bindings_storage_key("main-dock-123"),
            "wise.repositoryMainSessionBindings.v1:main-dock-123"
        );
    }

    #[test]
    fn aux_main_window_labels_are_unique_within_same_millisecond() {
        let a = next_aux_main_window_label(1_700_000_000_000);
        let b = next_aux_main_window_label(1_700_000_000_000);
        assert_ne!(a, b);
        assert!(is_main_workspace_window_label(&a));
        assert!(is_main_workspace_window_label(&b));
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
        // 子像素屏幕坐标对齐到整点，避免 setFrameOrigin: 产生 1pt 抖动。
        assert_eq!(
            compute_manual_drag_origin((100.0, 200.0), (500.2, 600.8), (545.6, 580.1)),
            (145.0, 179.0)
        );
    }

    #[test]
    fn manual_fallback_waits_for_native_takeover_grace_window() {
        assert!(!should_promote_to_manual_drag(10, 1, 8.0));
        assert!(!should_promote_to_manual_drag(30, 3, 12.0));
        assert!(!should_promote_to_manual_drag(60, 5, 1.5));
        assert!(should_promote_to_manual_drag(45, 1, 3.0));
        assert!(should_promote_to_manual_drag(16, 4, 4.0));
    }

    #[test]
    fn manual_drag_anchor_prefers_valid_left_down_and_guards_large_drift() {
        assert_eq!(
            resolve_manual_drag_anchor(
                (100.0, 200.0),
                (100.0, 200.0),
                (512.0, 604.0),
                Some((500.0, 600.0)),
            ),
            ((100.0, 200.0), (500.0, 600.0))
        );
        assert_eq!(
            resolve_manual_drag_anchor(
                (100.0, 200.0),
                (100.0, 200.0),
                (900.0, 600.0),
                Some((500.0, 600.0)),
            ),
            ((100.0, 200.0), (900.0, 600.0))
        );
    }

    #[test]
    fn deduplicates_same_drag_session_by_window_and_event_number() {
        assert!(is_same_drag_session(Some((42, Some(7))), 42, Some(7)));
        assert!(!is_same_drag_session(Some((42, Some(7))), 42, Some(8)));
        assert!(!is_same_drag_session(Some((42, Some(7))), 99, Some(7)));
        assert!(!is_same_drag_session(None, 42, Some(7)));
        assert!(has_origin_moved((100.0, 200.0), (100.6, 200.0), 0.5));
        assert!(!has_origin_moved((100.0, 200.0), (100.2, 200.1), 0.5));
    }

    #[test]
    fn clamp_inherited_window_size_preserves_small_screen_dimensions() {
        assert_eq!(clamp_inherited_window_size(600.0, 520.0), (600.0, 520.0));
        assert_eq!(clamp_inherited_window_size(320.0, 300.0), (420.0, 420.0));
        assert_eq!(clamp_inherited_window_size(3000.0, 2000.0), (2400.0, 1600.0));
    }

    #[test]
    fn build_aux_main_window_route_formats_all_combinations() {
        assert_eq!(build_aux_main_window_route(None, false), "index.html");
        assert_eq!(
            build_aux_main_window_route(Some(42), false),
            "index.html?dockRepoId=42"
        );
        assert_eq!(
            build_aux_main_window_route(None, true),
            "index.html?smallScreen=1"
        );
        assert_eq!(
            build_aux_main_window_route(Some(42), true),
            "index.html?dockRepoId=42&smallScreen=1"
        );
    }

    fn assert_disjoint_and_within_work_area(
        rects: &[SmallScreenTileRect],
        work_x: i32,
        work_y: i32,
        work_w: u32,
        work_h: u32,
        scale: f64,
    ) {
        for r in rects {
            assert!(r.width > 0 && r.height > 0);
            assert!(r.x >= work_x, "rect left {} < work_x {}", r.x, work_x);
            assert!(r.y >= work_y, "rect top {} < work_y {}", r.y, work_y);
            assert!(
                r.x + r.width as i32 <= work_x + work_w as i32,
                "rect right {} > work right {}",
                r.x + r.width as i32,
                work_x + work_w as i32
            );
            assert!(
                r.y + r.height as i32 <= work_y + work_h as i32,
                "rect bottom {} > work bottom {}",
                r.y + r.height as i32,
                work_y + work_h as i32
            );
            let logical_w = r.width as f64 / scale;
            assert!(
                logical_w <= SMALL_SCREEN_WIDTH_THRESHOLD_PX,
                "tile logical width {} exceeds small-screen threshold {}",
                logical_w,
                SMALL_SCREEN_WIDTH_THRESHOLD_PX
            );
        }
        for i in 0..rects.len() {
            for j in (i + 1)..rects.len() {
                let a = rects[i];
                let b = rects[j];
                let overlap_x = a.x < b.x + b.width as i32 && b.x < a.x + a.width as i32;
                let overlap_y = a.y < b.y + b.height as i32 && b.y < a.y + a.height as i32;
                assert!(
                    !(overlap_x && overlap_y),
                    "rects[{i}]={a:?} and rects[{j}]={b:?} overlap"
                );
            }
        }
    }

    #[test]
    fn tiles_two_three_and_four_windows_without_overlap_on_laptop_screen() {
        // 14" MacBook Pro Retina (1512x900 logical work area @ 2x)
        let (wx, wy, ww, wh, scale) = (0, 74, 3024, 1800, 2.0);
        for count in [1usize, 2, 3, 4, 5, 6] {
            let rects = compute_small_screen_tile_rects(count, wx, wy, ww, wh, scale);
            assert_eq!(rects.len(), count);
            assert_disjoint_and_within_work_area(&rects, wx, wy, ww, wh, scale);
        }

        // 三屏在 1512px 宽屏上应为 1x3 并排三列
        let three = compute_small_screen_tile_rects(3, wx, wy, ww, wh, scale);
        assert_eq!(three[0].y, three[1].y);
        assert_eq!(three[1].y, three[2].y);
        assert!(three[0].x < three[1].x && three[1].x < three[2].x);

        // 四屏应为 2x2 四宫格
        let four = compute_small_screen_tile_rects(4, wx, wy, ww, wh, scale);
        assert_eq!(four[0].y, four[1].y);
        assert_eq!(four[2].y, four[3].y);
        assert!(four[0].y < four[2].y);
        assert_eq!(four[0].x, four[2].x);
        assert_eq!(four[1].x, four[3].x);
    }

    #[test]
    fn tiles_three_windows_into_two_by_two_on_narrow_screen() {
        // 1200x900 窄屏放不下 3*420，自动退化为 2+1 两行，依旧互不遮挡
        let (wx, wy, ww, wh, scale) = (0, 0, 1200, 900, 1.0);
        let three = compute_small_screen_tile_rects(3, wx, wy, ww, wh, scale);
        assert_eq!(three.len(), 3);
        assert_disjoint_and_within_work_area(&three, wx, wy, ww, wh, scale);
        assert_eq!(three[0].y, three[1].y);
        assert!(three[2].y > three[0].y);
    }

    #[test]
    fn caps_tile_width_to_small_screen_on_ultrawide_monitor() {
        // 2560x1400 宽屏下 2/3/4 屏仍保持小屏宽度 <= 900pt 且互不遮挡
        let (wx, wy, ww, wh, scale) = (0, 0, 2560, 1400, 1.0);
        for count in [1usize, 2, 3, 4] {
            let rects = compute_small_screen_tile_rects(count, wx, wy, ww, wh, scale);
            assert_eq!(rects.len(), count);
            assert_disjoint_and_within_work_area(&rects, wx, wy, ww, wh, scale);
        }
    }

    #[test]
    fn detects_point_in_standard_window_button_cluster() {
        let buttons = [
            (14.0, 480.0, 12.0, 12.0),
            (34.0, 480.0, 12.0, 12.0),
            (54.0, 480.0, 12.0, 12.0),
        ];
        // 红/黄/绿按钮本体及三按钮之间的连贯区域均命中
        assert!(is_point_in_union_rects(20.0, 486.0, &buttons));
        assert!(is_point_in_union_rects(40.0, 486.0, &buttons));
        assert!(is_point_in_union_rects(60.0, 486.0, &buttons));
        assert!(is_point_in_union_rects(30.0, 486.0, &buttons));
        // 按钮右侧顶栏拖区与按钮下方不命中
        assert!(!is_point_in_union_rects(80.0, 486.0, &buttons));
        assert!(!is_point_in_union_rects(20.0, 460.0, &buttons));
        assert!(!is_point_in_union_rects(20.0, 486.0, &[]));
    }
}
