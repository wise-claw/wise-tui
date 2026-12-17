//! Safe Rust bridge to the native macOS Skydive visual overlay and global emergency-stop guard.
//!
//! All overlay animations run on macOS CoreAnimation inside a click-through `NSWindowSharingNone`
//! panel so they never interfere with mouse input or pollute ScreenCaptureKit / `cua-driver` screenshots.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
use std::ffi::CString;

/// Visual accent style codes matching `computer_use_overlay.m`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum SkydiveVisualStyle {
    Background = 0,
    Drive = 1,
    DryRun = 2,
    Observing = 3,
    Confirm = 4,
    Danger = 5,
    Success = 6,
}

/// Action animation kinds matching `computer_use_overlay.m`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum SkydiveActionKind {
    Click = 0,
    DoubleClick = 1,
    RightClick = 2,
    Type = 3,
    Scroll = 4,
    Drag = 5,
    Hotkey = 6,
    Inspect = 7,
}

/// On-screen annotation shapes matching `computer_use_overlay.m`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum SkydiveAnnotationShape {
    Circle = 0,
    Rect = 1,
    Arrow = 2,
    Callout = 3,
}

/// Pure-Rust double-Esc detector (two Escape presses within `window` triggers emergency stop).
#[derive(Debug)]
pub struct DoubleEscDetector {
    window: Duration,
    last_press: Option<Instant>,
}

impl DoubleEscDetector {
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            last_press: None,
        }
    }

    pub fn record_press(&mut self, now: Instant) -> bool {
        if let Some(prev) = self.last_press {
            if now.saturating_duration_since(prev) <= self.window {
                self.last_press = None;
                return true;
            }
        }
        self.last_press = Some(now);
        false
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    fn wise_capture_bounds(pid: i32, wid: u32, out: *mut f64) -> bool;

    fn wise_skydive_overlay_highlight_window(
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        style: i32,
        badge_utf8: *const std::os::raw::c_char,
        duration_ms: i32,
    );

    fn wise_skydive_overlay_show_action(
        x: f64,
        y: f64,
        from_x: f64,
        from_y: f64,
        box_x: f64,
        box_y: f64,
        box_w: f64,
        box_h: f64,
        kind: i32,
        style: i32,
        label_utf8: *const std::os::raw::c_char,
        duration_ms: i32,
    );

    fn wise_skydive_overlay_annotate(
        id_utf8: *const std::os::raw::c_char,
        shape: i32,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        to_x: f64,
        to_y: f64,
        style: i32,
        title_utf8: *const std::os::raw::c_char,
        body_utf8: *const std::os::raw::c_char,
        ttl_ms: i32,
        spotlight: bool,
    );

    fn wise_skydive_overlay_keycap(
        keys_utf8: *const std::os::raw::c_char,
        x: f64,
        y: f64,
        style: i32,
        duration_ms: i32,
    );

    fn wise_skydive_overlay_clear_annotations();

    fn wise_skydive_overlay_banner(
        title_utf8: *const std::os::raw::c_char,
        subtitle_utf8: *const std::os::raw::c_char,
        style: i32,
        duration_ms: i32,
    );

    fn wise_skydive_overlay_hide();

    fn wise_skydive_guard_start(
        on_esc: extern "C" fn(),
        on_user_input: extern "C" fn(),
    );

    fn wise_skydive_guard_set_user_override_armed(armed: bool);

    fn wise_skydive_guard_stop();
}

#[cfg(target_os = "macos")]
fn to_c_string(s: &str) -> CString {
    let cleaned: String = s.chars().filter(|&c| c != '\0').collect();
    CString::new(cleaned).unwrap_or_else(|_| CString::new("").unwrap())
}

/// Queries the exact CoreGraphics screen bounds `(x, y, w, h)` of `(pid, window_id)`.
pub fn query_window_screen_bounds(pid: i64, window_id: i64) -> Option<(f64, f64, f64, f64)> {
    #[cfg(target_os = "macos")]
    {
        let pid_i32 = i32::try_from(pid).ok().filter(|p| *p > 0)?;
        let wid_u32 = u32::try_from(window_id).ok().filter(|w| *w > 0)?;
        let mut rect = [0.0f64; 4];
        let ok = unsafe { wise_capture_bounds(pid_i32, wid_u32, rect.as_mut_ptr()) };
        if ok && rect[2] > 1.0 && rect[3] > 1.0 {
            return Some((rect[0], rect[1], rect[2], rect[3]));
        }
        None
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (pid, window_id);
        None
    }
}

pub fn highlight_window_rect(
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    style: SkydiveVisualStyle,
    badge: &str,
    duration_ms: i32,
) {
    #[cfg(target_os = "macos")]
    {
        let c_badge = to_c_string(badge);
        unsafe {
            wise_skydive_overlay_highlight_window(x, y, w, h, style as i32, c_badge.as_ptr(), duration_ms);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (x, y, w, h, style, badge, duration_ms);
    }
}

pub fn show_action_indicator(
    x: f64,
    y: f64,
    from: Option<(f64, f64)>,
    target_box: Option<(f64, f64, f64, f64)>,
    kind: SkydiveActionKind,
    style: SkydiveVisualStyle,
    label: &str,
    duration_ms: i32,
) {
    #[cfg(target_os = "macos")]
    {
        let (fx, fy) = from.unwrap_or((0.0, 0.0));
        let (bx, by, bw, bh) = target_box.unwrap_or((0.0, 0.0, 0.0, 0.0));
        let c_label = to_c_string(label);
        unsafe {
            wise_skydive_overlay_show_action(
                x,
                y,
                fx,
                fy,
                bx,
                by,
                bw,
                bh,
                kind as i32,
                style as i32,
                c_label.as_ptr(),
                duration_ms,
            );
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (x, y, from, target_box, kind, style, label, duration_ms);
    }
}

pub fn show_annotation(
    id: &str,
    shape: SkydiveAnnotationShape,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    to: Option<(f64, f64)>,
    style: SkydiveVisualStyle,
    title: &str,
    body: &str,
    ttl_ms: i32,
    spotlight: bool,
) {
    #[cfg(target_os = "macos")]
    {
        let (tx, ty) = to.unwrap_or((x + w, y + h));
        let c_id = to_c_string(id);
        let c_title = to_c_string(title);
        let c_body = to_c_string(body);
        unsafe {
            wise_skydive_overlay_annotate(
                c_id.as_ptr(),
                shape as i32,
                x,
                y,
                w,
                h,
                tx,
                ty,
                style as i32,
                c_title.as_ptr(),
                c_body.as_ptr(),
                ttl_ms,
                spotlight,
            );
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (id, shape, x, y, w, h, to, style, title, body, ttl_ms, spotlight);
    }
}

/// Formats key names into crisp macOS keycap glyphs (`cmd` -> `⌘`, `shift` -> `⇧`, etc.).
pub fn format_macos_keycap(keys: &[String]) -> String {
    keys.iter()
        .map(|raw| match raw.trim().to_ascii_lowercase().as_str() {
            "cmd" | "command" | "meta" | "super" => "⌘".to_string(),
            "shift" => "⇧".to_string(),
            "alt" | "option" | "opt" => "⌥".to_string(),
            "ctrl" | "control" => "⌃".to_string(),
            "enter" | "return" => "↵".to_string(),
            "escape" | "esc" => "⎋".to_string(),
            "backspace" | "delete" => "⌫".to_string(),
            "tab" => "⇥".to_string(),
            "space" => "␣".to_string(),
            "up" | "arrowup" => "↑".to_string(),
            "down" | "arrowdown" => "↓".to_string(),
            "left" | "arrowleft" => "←".to_string(),
            "right" | "arrowright" => "→".to_string(),
            other => other.to_uppercase(),
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn show_keycap_hud(
    keys_text: &str,
    anchor: Option<(f64, f64)>,
    style: SkydiveVisualStyle,
    duration_ms: i32,
) {
    #[cfg(target_os = "macos")]
    {
        let (x, y) = anchor.unwrap_or((0.0, 0.0));
        let c_keys = to_c_string(keys_text);
        unsafe {
            wise_skydive_overlay_keycap(c_keys.as_ptr(), x, y, style as i32, duration_ms);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (keys_text, anchor, style, duration_ms);
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningDesktopApp {
    pub name: String,
    pub bundle_id: String,
    pub pid: i32,
}

/// Lists regular foreground-capable running macOS apps in <1ms via `NSWorkspace`.
pub fn list_running_desktop_apps() -> Vec<RunningDesktopApp> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSApplicationActivationPolicy, NSWorkspace};
        let ws = NSWorkspace::sharedWorkspace();
        let apps = ws.runningApplications();
        let mut out = Vec::new();
        for app in apps.iter() {
            if app.activationPolicy() != NSApplicationActivationPolicy::Regular {
                continue;
            }
            let Some(name) = app.localizedName().map(|s| s.to_string()) else {
                continue;
            };
            if name.trim().is_empty() {
                continue;
            }
            let bundle_id = app
                .bundleIdentifier()
                .map(|s| s.to_string())
                .unwrap_or_default();
            out.push(RunningDesktopApp {
                name,
                bundle_id,
                pid: app.processIdentifier(),
            });
        }
        out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        out.dedup_by(|a, b| a.bundle_id == b.bundle_id && a.name == b.name);
        out
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

pub fn clear_annotations() {
    #[cfg(target_os = "macos")]
    unsafe {
        wise_skydive_overlay_clear_annotations();
    }
}

pub fn show_banner(title: &str, subtitle: &str, style: SkydiveVisualStyle, duration_ms: i32) {
    #[cfg(target_os = "macos")]
    {
        let c_title = to_c_string(title);
        let c_sub = to_c_string(subtitle);
        unsafe {
            wise_skydive_overlay_banner(c_title.as_ptr(), c_sub.as_ptr(), style as i32, duration_ms);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, subtitle, style, duration_ms);
    }
}

pub fn hide_overlay() {
    #[cfg(target_os = "macos")]
    unsafe {
        wise_skydive_overlay_hide();
    }
}

struct GuardHooks {
    detector: DoubleEscDetector,
    on_double_esc: Option<Box<dyn Fn() + Send + Sync + 'static>>,
    on_user_input: Option<Box<dyn Fn() + Send + Sync + 'static>>,
}

static GUARD_HOOKS: OnceLock<Mutex<GuardHooks>> = OnceLock::new();

fn guard_hooks() -> &'static Mutex<GuardHooks> {
    GUARD_HOOKS.get_or_init(|| {
        Mutex::new(GuardHooks {
            detector: DoubleEscDetector::new(Duration::from_millis(800)),
            on_double_esc: None,
            on_user_input: None,
        })
    })
}

#[cfg(target_os = "macos")]
extern "C" fn handle_native_esc() {
    let should_fire = {
        let mut guard = guard_hooks().lock().unwrap_or_else(|p| p.into_inner());
        guard.detector.record_press(Instant::now())
    };
    if should_fire {
        let guard = guard_hooks().lock().unwrap_or_else(|p| p.into_inner());
        if let Some(cb) = guard.on_double_esc.as_ref() {
            cb();
        }
    }
}

#[cfg(target_os = "macos")]
extern "C" fn handle_native_user_input() {
    let guard = guard_hooks().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(cb) = guard.on_user_input.as_ref() {
        cb();
    }
}

pub fn install_global_guards(
    on_double_esc: impl Fn() + Send + Sync + 'static,
    on_user_input: impl Fn() + Send + Sync + 'static,
) {
    {
        let mut guard = guard_hooks().lock().unwrap_or_else(|p| p.into_inner());
        guard.on_double_esc = Some(Box::new(on_double_esc));
        guard.on_user_input = Some(Box::new(on_user_input));
    }
    #[cfg(target_os = "macos")]
    unsafe {
        wise_skydive_guard_start(handle_native_esc, handle_native_user_input);
    }
}

pub fn set_user_override_armed(armed: bool) {
    #[cfg(target_os = "macos")]
    unsafe {
        wise_skydive_guard_set_user_override_armed(armed);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = armed;
    }
}

#[allow(dead_code)]
pub fn stop_global_guards() {
    #[cfg(target_os = "macos")]
    unsafe {
        wise_skydive_guard_stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn double_esc_triggers_only_within_window_and_resets() {
        let mut detector = DoubleEscDetector::new(Duration::from_millis(800));
        let t0 = Instant::now();
        assert!(!detector.record_press(t0));
        assert!(detector.record_press(t0 + Duration::from_millis(450)));
        // Third press immediately after a triggered pair starts a fresh pair.
        assert!(!detector.record_press(t0 + Duration::from_millis(600)));
        // Too slow (> 800ms) does not trigger.
        assert!(!detector.record_press(t0 + Duration::from_millis(1600)));
        // Next press within 800ms triggers again.
        assert!(detector.record_press(t0 + Duration::from_millis(2100)));
    }

    #[test]
    fn formats_macos_keycap_glyphs_cleanly() {
        let chord = vec!["cmd".into(), "shift".into(), "p".into()];
        assert_eq!(format_macos_keycap(&chord), "⌘ ⇧ P");
        let nav = vec!["option".into(), "enter".into(), "escape".into()];
        assert_eq!(format_macos_keycap(&nav), "⌥ ↵ ⎋");
    }
}
