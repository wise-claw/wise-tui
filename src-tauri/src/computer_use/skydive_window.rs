//! Floating Skydive Companion Pill window manager:
//! - Lazy-created, transparent, always-on-top, bottom-anchored resize
//! - Persists bottom-edge anchor so expanding/collapsing the drawer never drifts saved position
//! - Clamps restored bounds to connected displays (survives external monitor disconnect)
//! - On macOS: sets `NSWindowSharingNone` (invisible to ScreenCaptureKit / `cua-driver` / OCR),
//!   full-screen auxiliary space behavior, and non-activating `orderFrontRegardless` on auto-show.

use crate::computer_use::gateway::ComputerUseGatewayState;
use crate::computer_use::store::load_config;
use crate::wise_db::WiseDb;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

pub const SKYDIVE_WINDOW_LABEL: &str = "skydive";
const SKYDIVE_BOUNDS_SETTING_KEY: &str = "wise.skydive.window.v2";

const COMPACT_WIDTH: f64 = 480.0;
const COMPACT_HEIGHT: f64 = 64.0;
const EXPANDED_MAX_HEIGHT: f64 = 480.0;
const BOTTOM_MARGIN_PX: i32 = 28;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct SkydiveBottomAnchor {
    x: i32,
    bottom_y: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RectI32 {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

/// Clamps a top-left `(x, y)` of size `(win_w, win_h)` to stay completely inside the best matching
/// monitor work area (preferring the monitor containing the center point, else the first monitor).
fn clamp_position_to_monitors(
    x: i32,
    y: i32,
    win_w: i32,
    win_h: i32,
    monitors: &[RectI32],
) -> Option<(i32, i32)> {
    if monitors.is_empty() {
        return None;
    }
    let cx = x.saturating_add(win_w / 2);
    let cy = y.saturating_add(win_h / 2);
    let target = monitors
        .iter()
        .copied()
        .find(|m| cx >= m.x && cx <= m.x.saturating_add(m.w) && cy >= m.y && cy <= m.y.saturating_add(m.h))
        .unwrap_or(monitors[0]);
    let max_x = target.x.saturating_add((target.w - win_w).max(0));
    let max_y = target.y.saturating_add((target.h - win_h).max(0));
    Some((x.clamp(target.x, max_x), y.clamp(target.y, max_y)))
}

/// Computes the clamped Cocoa `NSRect` when changing window height while preserving bottom edge,
/// shifting down smoothly if expanding near the top edge of the visible screen frame.
fn cocoa_clamped_resized_rect(
    origin_x: f64,
    origin_y: f64,
    width: f64,
    desired_height: f64,
    vis_x: f64,
    vis_y: f64,
    vis_w: f64,
    vis_h: f64,
) -> (f64, f64, f64, f64) {
    let clamped_h = desired_height.clamp(COMPACT_HEIGHT, vis_h.max(COMPACT_HEIGHT));
    let vis_top = vis_y + vis_h;
    let mut new_y = origin_y;
    if new_y + clamped_h > vis_top {
        new_y = (vis_top - clamped_h).max(vis_y);
    }
    if new_y < vis_y {
        new_y = vis_y;
    }
    let max_x = vis_x + (vis_w - width).max(0.0);
    let new_x = origin_x.clamp(vis_x, max_x);
    (new_x, new_y, width, clamped_h)
}

#[cfg(target_os = "macos")]
fn configure_macos_companion_window(win: &WebviewWindow) {
    let win_clone = win.clone();
    let _ = win.run_on_main_thread(move || {
        use objc2::runtime::AnyObject;
        let Ok(ptr) = win_clone.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        unsafe {
            let obj = ptr as *const AnyObject;
            // NSWindowSharingNone (0): invisible to ScreenCaptureKit / cua-driver / Vision OCR
            let sharing_none: usize = 0;
            let _: () = objc2::msg_send![obj, setSharingType: sharing_none];
            // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | IgnoresCycle (1<<6) | FullScreenAuxiliary (1<<8)
            let behavior: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);
            let _: () = objc2::msg_send![obj, setCollectionBehavior: behavior];
            let _: () = objc2::msg_send![obj, setHidesOnDeactivate: false];
        }
    });
}

#[cfg(target_os = "macos")]
fn show_non_activating_macos(win: &WebviewWindow) -> Result<(), String> {
    let win_clone = win.clone();
    win.run_on_main_thread(move || {
        use objc2::runtime::AnyObject;
        let Ok(ptr) = win_clone.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        unsafe {
            let obj = ptr as *const AnyObject;
            let _: () = objc2::msg_send![obj, orderFrontRegardless];
        }
    })
    .map_err(|e| e.to_string())
}

fn collect_monitor_rects(win: &WebviewWindow) -> Vec<RectI32> {
    let mut out = Vec::new();
    if let Ok(Some(primary)) = win.primary_monitor() {
        let wa = primary.work_area();
        out.push(RectI32 {
            x: wa.position.x,
            y: wa.position.y,
            w: wa.size.width as i32,
            h: wa.size.height as i32,
        });
    }
    if let Ok(list) = win.available_monitors() {
        for m in list {
            let wa = m.work_area();
            let rect = RectI32 {
                x: wa.position.x,
                y: wa.position.y,
                w: wa.size.width as i32,
                h: wa.size.height as i32,
            };
            if !out.contains(&rect) {
                out.push(rect);
            }
        }
    }
    out
}

fn place_default_bottom_center(win: &WebviewWindow) {
    if let Ok(Some(monitor)) = win.primary_monitor() {
        let area = monitor.work_area();
        let scale = monitor.scale_factor();
        let size = win.outer_size().ok();
        let w = size
            .map(|s| s.width as i32)
            .unwrap_or_else(|| (COMPACT_WIDTH * scale).round() as i32);
        let h = size
            .map(|s| s.height as i32)
            .unwrap_or_else(|| (COMPACT_HEIGHT * scale).round() as i32);
        let x = area.position.x + ((area.size.width as i32 - w) / 2).max(0);
        let y = area.position.y + area.size.height as i32 - h - (BOTTOM_MARGIN_PX as f64 * scale).round() as i32;
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
}

fn ensure_skydive_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) {
        return Ok(existing);
    }
    let win = WebviewWindowBuilder::new(
        app,
        SKYDIVE_WINDOW_LABEL,
        WebviewUrl::App("skydive.html".into()),
    )
    .title("Wise Skydive")
    .inner_size(COMPACT_WIDTH, COMPACT_HEIGHT)
    .min_inner_size(380.0, COMPACT_HEIGHT)
    .max_inner_size(560.0, EXPANDED_MAX_HEIGHT)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .visible(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .focused(false)
    .maximizable(false)
    .build()
    .map_err(|e| format!("创建 Skydive 陪伴浮窗失败: {e}"))?;

    #[cfg(target_os = "macos")]
    configure_macos_companion_window(&win);

    // Restore persisted bottom-edge anchor, clamped into connected monitors.
    let saved = app
        .try_state::<WiseDb>()
        .and_then(|db| db.get_setting(SKYDIVE_BOUNDS_SETTING_KEY).ok().flatten())
        .and_then(|raw| serde_json::from_str::<SkydiveBottomAnchor>(&raw).ok());

    if let Some(anchor) = saved {
        let scale = win.scale_factor().unwrap_or(1.0);
        let size = win.outer_size().ok();
        let w = size
            .map(|s| s.width as i32)
            .unwrap_or_else(|| (COMPACT_WIDTH * scale).round() as i32);
        let h = size
            .map(|s| s.height as i32)
            .unwrap_or_else(|| (COMPACT_HEIGHT * scale).round() as i32);
        let top_y = anchor.bottom_y.saturating_sub(h);
        let monitors = collect_monitor_rects(&win);
        if let Some((cx, cy)) = clamp_position_to_monitors(anchor.x, top_y, w, h, &monitors) {
            let _ = win.set_position(PhysicalPosition::new(cx, cy));
        } else {
            place_default_bottom_center(&win);
        }
    } else {
        place_default_bottom_center(&win);
    }

    Ok(win)
}

pub fn ensure_and_show_companion(app: &AppHandle, focus: bool) -> Result<(), String> {
    let win = ensure_skydive_window(app)?;
    let _ = win.set_always_on_top(true);
    let _ = win.set_visible_on_all_workspaces(true);
    if !win.is_visible().unwrap_or(false) {
        #[cfg(target_os = "macos")]
        {
            if focus {
                win.show().map_err(|e| e.to_string())?;
            } else {
                show_non_activating_macos(&win)?;
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            win.show().map_err(|e| e.to_string())?;
        }
    }
    if focus {
        let _ = win.set_focus();
    }
    if let (Some(gw), Some(db)) = (
        app.try_state::<ComputerUseGatewayState>(),
        app.try_state::<WiseDb>(),
    ) {
        gw.ensure_global_guards_installed(app);
        gw.skydive.set_companion_visible(true);
        let cfg = load_config(&db).unwrap_or_default();
        gw.skydive.emit_state(app, &cfg, gw.is_paused());
    }
    Ok(())
}

pub fn hide_companion(app: &AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) {
        win.hide().map_err(|e| e.to_string())?;
    }
    if let (Some(gw), Some(db)) = (
        app.try_state::<ComputerUseGatewayState>(),
        app.try_state::<WiseDb>(),
    ) {
        gw.skydive.set_companion_visible(false);
        let cfg = load_config(&db).unwrap_or_default();
        gw.skydive.emit_state(app, &cfg, gw.is_paused());
    }
    Ok(())
}

/// Saves the companion pill's bottom-edge anchor `(x, top_y + height)` so expanding/collapsing
/// upward never drifts the persisted position.
pub fn save_companion_position(
    app: &AppHandle,
    db: &WiseDb,
    x: i32,
    y: i32,
) -> Result<(), String> {
    let height = app
        .get_webview_window(SKYDIVE_WINDOW_LABEL)
        .and_then(|win| win.outer_size().ok())
        .map(|s| s.height as i32)
        .unwrap_or(COMPACT_HEIGHT as i32);
    let anchor = SkydiveBottomAnchor {
        x,
        bottom_y: y.saturating_add(height),
    };
    let raw = serde_json::to_string(&anchor).map_err(|e| e.to_string())?;
    db.set_setting(SKYDIVE_BOUNDS_SETTING_KEY, &raw)
}

/// Re-centers the Skydive Companion Pill at the bottom-center of the primary screen and clears saved bounds.
pub fn reset_companion_position(app: &AppHandle, db: &WiseDb) -> Result<(), String> {
    let _ = db.set_setting(SKYDIVE_BOUNDS_SETTING_KEY, "");
    if let Some(win) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) {
        place_default_bottom_center(&win);
    }
    Ok(())
}

/// Resizes the Skydive Companion Pill height while anchoring its bottom edge and clamping to visible screen bounds.
pub fn set_companion_height(app: &AppHandle, logical_height: f64) -> Result<(), String> {
    let Some(win) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) else {
        return Ok(());
    };
    let clamped = logical_height.clamp(COMPACT_HEIGHT, EXPANDED_MAX_HEIGHT);

    #[cfg(target_os = "macos")]
    {
        return set_companion_height_macos(&win, clamped);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let scale = win.scale_factor().map_err(|e| e.to_string())?;
        let pos = win.outer_position().map_err(|e| e.to_string())?;
        let size = win.outer_size().map_err(|e| e.to_string())?;
        let new_h = (clamped * scale).round().max(1.0) as u32;
        let new_y = pos.y + size.height as i32 - new_h as i32;
        let monitors = collect_monitor_rects(&win);
        let (fx, fy) = clamp_position_to_monitors(pos.x, new_y, size.width as i32, new_h as i32, &monitors)
            .unwrap_or((pos.x, new_y));
        win.set_size(PhysicalSize::new(size.width, new_h))
            .map_err(|e| e.to_string())?;
        win.set_position(PhysicalPosition::new(fx, fy))
            .map_err(|e| e.to_string())?;
        let _ = LogicalSize::new(COMPACT_WIDTH, clamped);
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn set_companion_height_macos(win: &WebviewWindow, logical_height: f64) -> Result<(), String> {
    let _ = (LogicalSize::new(COMPACT_WIDTH, logical_height), PhysicalSize::new(1u32, 1u32));
    let win_clone = win.clone();
    win.run_on_main_thread(move || {
        use objc2::runtime::AnyObject;
        use objc2_foundation::{NSPoint, NSRect, NSSize};
        let Ok(ptr) = win_clone.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        unsafe {
            let obj = ptr as *const AnyObject;
            let frame: NSRect = objc2::msg_send![obj, frame];
            let screen: *const AnyObject = objc2::msg_send![obj, screen];
            let (nx, ny, nw, nh) = if !screen.is_null() {
                let vis: NSRect = objc2::msg_send![screen, visibleFrame];
                cocoa_clamped_resized_rect(
                    frame.origin.x,
                    frame.origin.y,
                    frame.size.width,
                    logical_height,
                    vis.origin.x,
                    vis.origin.y,
                    vis.size.width,
                    vis.size.height,
                )
            } else {
                (frame.origin.x, frame.origin.y, frame.size.width, logical_height)
            };
            if (frame.size.height - nh).abs() < 0.5
                && (frame.origin.y - ny).abs() < 0.5
                && (frame.origin.x - nx).abs() < 0.5
            {
                return;
            }
            let new_frame = NSRect {
                origin: NSPoint { x: nx, y: ny },
                size: NSSize { width: nw, height: nh },
            };
            let _: () = objc2::msg_send![obj, setFrame: new_frame, display: true, animate: false];
        }
    })
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_offscreen_saved_position_back_into_primary_monitor() {
        let primary = RectI32 { x: 0, y: 25, w: 1440, h: 875 };
        // Saved on a disconnected right-side external monitor (x=2200)
        let clamped = clamp_position_to_monitors(2200, 600, 480, 64, &[primary]).unwrap();
        assert_eq!(clamped, (960, 600));

        // Saved above top bar
        let clamped_top = clamp_position_to_monitors(100, -50, 480, 64, &[primary]).unwrap();
        assert_eq!(clamped_top, (100, 25));
    }

    #[test]
    fn cocoa_resize_shifts_down_when_expanding_near_top_edge() {
        // Screen visible frame: y=0..875, pill placed near top at y=780 (compact h=64 -> top=844)
        // Expanding to 380 would exceed 875, so origin.y shifts down to 875-380 = 495.
        let (nx, ny, nw, nh) =
            cocoa_clamped_resized_rect(400.0, 780.0, 480.0, 380.0, 0.0, 0.0, 1440.0, 875.0);
        assert_eq!((nx, ny, nw, nh), (400.0, 495.0, 480.0, 380.0));
    }
}
