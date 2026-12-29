//! High-Speed, High-Reliability Cua-Driver Execution Layer:
//! - Persistent named daemon session (`wise-cu`) so `element_token`, `capture_id`, and `since:"latest"` diffs stay live across calls
//! - Automatic background daemon self-healing (`open -n -g -a CuaDriver --args serve`) without stealing focus
//! - Native `cua-driver run_steps` compiler: collapses multi-step sequences + `wait_for`/`expect` checks + incremental diff observation into 1 daemon IPC call
//! - Full semantic verb support (`set_value`, `invoke_menu`, `hotkey`, `double_click`, `right_click`, `drag`, `role`+`name` zero-snapshot targeting)
//! - Model-neutral Apple Vision fallback (`parse_visual_regions`) when AX tree is empty/degraded (zero local LLM required)

use crate::computer_use::grounding::locate_element_visual;
use crate::computer_use::mcp_client::{call_cua_mcp_persistent, replay_safe, McpFailure};
use crate::computer_use::safety::{guard_batch_safety, guard_protected_app, guard_resolved_process};
use crate::computer_use::store::{insert_trajectory, record_skill_outcome_conn};
use crate::computer_use::vision_ocr::{
    locate_text_frame, recognize_frame, warm_local_vision, FrameBuffer,
};
use crate::computer_use::{ComputerUseConfig, GroundingProvider, DEFAULT_CUA_SESSION_NAME};
use crate::cua_driver::{ensure_cua_daemon_running, resolve_cua_driver_executable_cached};
use crate::wise_db::{unix_now_ms, WiseDb};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const CUA_CALL_TIMEOUT_SECS: u64 = 20;
const CUA_BATCH_TIMEOUT_SECS: u64 = 65;
const CUA_SCRIPT_TIMEOUT_SECS: u64 = 50;
const MAX_BATCH_STEPS: usize = 64;
const MAX_SEGMENT_HEALS: usize = 3;
const MAX_ELEMENT_ANCHORS_PER_WINDOW: usize = 512;
const MAX_RESOLVED_WINDOWS: usize = 128;
const MAX_TRACKED_WINDOWS: usize = 64;
const WINDOW_CACHE_TTL: Duration = Duration::from_secs(15);
const CAPABILITY_CACHE_TTL: Duration = Duration::from_secs(15);
const VISUAL_CHANGE_HAMMING_THRESHOLD: u32 = 4;

/// Medium-TTL cache for `(session, app_lower, title_lower) -> (pid, window_id)` so consecutive
/// LLM turns (`desktop_inspect` -> `desktop_act_batch` -> `desktop_verify`) skip redundant
/// `list_windows` IPC calls; auto-invalidated on `launch_app`, `set_window_frame`, or stale window errors.
static RESOLVED_WINDOW_CACHE: OnceLock<
    Mutex<HashMap<(String, String, String), (i64, i64, Instant)>>,
> = OnceLock::new();

pub fn looks_like_window_not_found(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("window_id_not_found")
        || lower.contains("window_not_found")
        || lower.contains("stale_window")
        || lower.contains("invalid_window")
        || (lower.contains("window") && lower.contains("not_found"))
        || (lower.contains("window") && lower.contains("no longer exists"))
}

pub fn remember_resolved_window(
    session: Option<&str>,
    app: Option<&str>,
    window_title: Option<&str>,
    pid: i64,
    window_id: i64,
) {
    let app_key = app.unwrap_or("").trim().to_ascii_lowercase();
    let title_key = window_title.unwrap_or("").trim().to_ascii_lowercase();
    if app_key.is_empty() && title_key.is_empty() {
        return;
    }
    let map = RESOLVED_WINDOW_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    let key = (effective_session(session), app_key, title_key);
    guard.retain(|_, (_, _, at)| at.elapsed() <= WINDOW_CACHE_TTL);
    if guard.len() >= MAX_RESOLVED_WINDOWS && !guard.contains_key(&key) {
        if let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, (_, _, at))| *at)
            .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest);
        }
    }
    guard.insert(key, (pid, window_id, Instant::now()));
}

pub fn cached_resolved_window(
    session: Option<&str>,
    app: Option<&str>,
    window_title: Option<&str>,
) -> Option<(i64, i64)> {
    let app_key = app.unwrap_or("").trim().to_ascii_lowercase();
    let title_key = window_title.unwrap_or("").trim().to_ascii_lowercase();
    if app_key.is_empty() && title_key.is_empty() {
        return None;
    }
    let map = RESOLVED_WINDOW_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    let key = (effective_session(session), app_key, title_key);
    if let Some(&(pid, wid, ts)) = guard.get(&key) {
        if ts.elapsed() <= WINDOW_CACHE_TTL {
            return Some((pid, wid));
        }
        guard.remove(&key);
    }
    None
}

pub fn invalidate_window_cache_for_session(session: Option<&str>) {
    let sess = effective_session(session);
    if let Some(map) = RESOLVED_WINDOW_CACHE.get() {
        let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
        guard.retain(|(s, _, _), _| s != &sess);
    }
    window_cache().entries.retain(|(s, _, _), _| s != &sess);
}

/// Cached once `parse_visual_regions` reports `not_installed` (optional frozen extension)
/// so empty AX trees never waste extra screenshot + IPC round-trips.
static PARSE_VISUAL_REGIONS_UNAVAILABLE: AtomicBool = AtomicBool::new(false);

// A window may disappear without a close notification. Evict all associated
// data together so stale anchors and capture IDs cannot accumulate independently.
#[derive(Default)]
struct WindowState {
    last_fingerprint: String,
    unchanged_streak: u8,
    capture_id: Option<String>,
    retired_capture: Option<String>,
    geometry_invalid: bool,
    capture_size: Option<CaptureSize>,
    zoom: Option<ZoomProjection>,
    anchors: HashMap<String, ElementAnchor>,
    native_ax_unsupported_until: Option<Instant>,
    empty_ax_observed_at: Option<Instant>,
    last_visual_dhash: Option<u64>,
    visual_changed_since_batch: bool,
}

impl WindowState {
    fn invalidate_pixels(&mut self) {
        if let Some(old) = self.capture_id.take() {
            self.retired_capture = Some(old);
        }
        self.capture_size = None;
        self.zoom = None;
    }
}

fn window_skips_native_ax(session: Option<&str>, pid: i64, window_id: i64) -> bool {
    let mut cache = window_cache();
    let Some(state) = cache.get(&(effective_session(session), pid, window_id)) else {
        return false;
    };
    if let Some(until) = state.native_ax_unsupported_until {
        if Instant::now() < until {
            return true;
        }
        state.native_ax_unsupported_until = None;
    }
    false
}

fn mark_window_native_ax_unsupported(session: Option<&str>, pid: i64, window_id: i64) {
    let mut cache = window_cache();
    let state = cache.get_or_insert((effective_session(session), pid, window_id));
    state.native_ax_unsupported_until = Some(Instant::now() + CAPABILITY_CACHE_TTL);
}

fn window_known_empty_ax(session: Option<&str>, pid: i64, window_id: i64) -> bool {
    let mut cache = window_cache();
    let Some(state) = cache.get(&(effective_session(session), pid, window_id)) else {
        return false;
    };
    if let Some(at) = state.empty_ax_observed_at {
        if at.elapsed() <= CAPABILITY_CACHE_TTL {
            return true;
        }
        state.empty_ax_observed_at = None;
    }
    false
}

fn mark_window_empty_ax(session: Option<&str>, pid: i64, window_id: i64, is_empty: bool) {
    let mut cache = window_cache();
    let state = cache.get_or_insert((effective_session(session), pid, window_id));
    state.empty_ax_observed_at = is_empty.then(Instant::now);
}

fn update_window_visual_dhash(
    session: Option<&str>,
    pid: i64,
    window_id: i64,
    dhash: u64,
) -> Option<u32> {
    let mut cache = window_cache();
    let state = cache.get_or_insert((effective_session(session), pid, window_id));
    let dist = state
        .last_visual_dhash
        .map(|prev| super::vision_ocr::dhash_hamming(prev, dhash));
    state.last_visual_dhash = Some(dhash);
    if dist.is_some_and(|d| d >= VISUAL_CHANGE_HAMMING_THRESHOLD) {
        state.visual_changed_since_batch = true;
    }
    dist
}

fn take_window_visual_changed(session: Option<&str>, pid: i64, window_id: i64) -> bool {
    let mut cache = window_cache();
    let Some(state) = cache.get(&(effective_session(session), pid, window_id)) else {
        return false;
    };
    std::mem::replace(&mut state.visual_changed_since_batch, false)
}

type WindowKey = (String, i64, i64);
#[derive(Default)]
struct WindowCache {
    entries: HashMap<WindowKey, (Instant, WindowState)>,
}

impl WindowCache {
    fn get(&mut self, key: &WindowKey) -> Option<&mut WindowState> {
        let (at, state) = self.entries.get_mut(key)?;
        *at = Instant::now();
        Some(state)
    }

    fn get_or_insert(&mut self, key: WindowKey) -> &mut WindowState {
        if self.entries.len() >= MAX_TRACKED_WINDOWS && !self.entries.contains_key(&key) {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        let now = Instant::now();
        let (at, state) = self
            .entries
            .entry(key)
            .or_insert_with(|| (now, WindowState::default()));
        *at = now;
        state
    }
}

fn window_cache() -> std::sync::MutexGuard<'static, WindowCache> {
    static CACHE: OnceLock<Mutex<WindowCache>> = OnceLock::new();
    CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
}

pub fn remember_window_capture_id(session: Option<&str>, pid: i64, window_id: i64, capture_id: &str) {
    let cid = capture_id.trim();
    if cid.is_empty() {
        return;
    }
    let mut cache = window_cache();
    let state = cache.get_or_insert((effective_session(session), pid, window_id));
    if state.geometry_invalid {
        // An ID-only acknowledgment has no pixels to establish a new frame.
        return;
    }
    if state.capture_id.as_deref() != Some(cid) {
        state.zoom = None;
        state.capture_size = None;
        state.capture_id = Some(cid.to_owned());
    }
}

pub fn cached_window_capture_id(session: Option<&str>, pid: i64, window_id: i64) -> Option<String> {
    window_cache()
        .get(&(effective_session(session), pid, window_id))?
        .capture_id
        .clone()
}

// Direct AX actions change the actual window outside the driver's knowledge.
// No session may reuse its last frame until it has a new observation.
#[cfg(any(target_os = "macos", test))]
fn retire_window_pixels(pid: i64, wid: i64) {
    for ((_, p, w), (_, state)) in &mut window_cache().entries {
        if *p == pid && *w == wid {
            state.invalidate_pixels();
        }
    }
}

// Activation can change the key window, transient panels and screen-space
// layout. Retire the entire target app's frames, including other sessions.
// Keep semantic anchors available for safety checks on existing tokens.
#[cfg(target_os = "macos")]
pub(super) fn invalidate_activated_app(pid: i64) {
    for ((_, owner, _), (_, state)) in &mut window_cache().entries {
        if *owner == pid {
            state.invalidate_pixels();
            state.geometry_invalid = true;
            state.last_visual_dhash = None;
            state.visual_changed_since_batch = false;
            state.native_ax_unsupported_until = None;
        }
    }
}

fn check_frame(session: Option<&str>, window: (i64, i64), explicit: Option<&str>) -> Result<(), String> {
    let mut cache = window_cache();
    let Some(state) = cache.get(&(effective_session(session), window.0, window.1)) else {
        return Ok(());
    };
    if state.geometry_invalid {
        return Err(FRAME_DRIFT.into());
    }
    let requested = explicit.map(str::trim).filter(|s| !s.is_empty());
    if state.retired_capture.is_some() && (state.capture_id.is_none()
        || requested == state.retired_capture.as_deref()
        || state.capture_id == state.retired_capture)
    {
        return Err("[STALE_CAPTURE] 原生操作已改变窗口，请重新截图后再使用坐标。".into());
    }
    if state.capture_id.is_some() {
        validate_current_capture(requested, state.capture_id.as_deref())?;
    }
    Ok(())
}

// No coordinate in a submitted batch could have been chosen from the
// window after a subsequent native scroll or toggle. Reject that suffix
// before the first write, even if it uses an implicit capture or a zoom.
fn validate_pixel_order(steps: &[BatchStep]) -> Result<(), String> {
    let mut native_change = false;
    for step in steps {
        if native_change && pixel_source(step).is_some() {
            return Err("[STALE_CAPTURE] 精确滚动或切换复选框后，请重新截图，再提交坐标操作。".into());
        }
        native_change |= matches!(step, BatchStep::ScrollTo(_) | BatchStep::SetChecked(_));
    }
    Ok(())
}

// Some(None) means the step implicitly uses the most recent frame.
fn pixel_source(step: &BatchStep) -> Option<Option<&str>> {
    match step {
        BatchStep::Click { x:Some(_), capture_id, .. }
        | BatchStep::DoubleClick { x:Some(_), capture_id, .. }
        | BatchStep::RightClick { x:Some(_), capture_id, .. }
        | BatchStep::TripleClick { x:Some(_), capture_id, .. }
        | BatchStep::Type { x:Some(_), capture_id, .. }
        | BatchStep::Paste { x:Some(_), capture_id, .. }
        | BatchStep::Drag { capture_id, .. } => Some(capture_id.as_deref()),
        BatchStep::Press { x:Some(_), .. }
        | BatchStep::Hotkey { x:Some(_), .. }
        | BatchStep::Scroll { x:Some(_), .. } => Some(None),
        _ => None,
    }
}

/// Semantic + geometric anchor cached per `element_token` from `desktop_inspect` and `run_steps` `observe`
/// snapshots so token-only steps (`{ action: "click", elementToken: "s0000003c:14" }`) can auto-heal
/// on `StaleToken` / `EscalatePixel` / `EscalateVisualOcr` without an extra LLM round-trip.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ElementAnchor {
    pub role: Option<String>,
    pub name: Option<String>,
    pub x: Option<i64>,
    pub y: Option<i64>,
}

fn parse_markdown_anchor_line(line: &str, snapshot_id: Option<&str>) -> Option<(String, ElementAnchor)> {
    let trimmed = line.trim();
    let lb = trimmed.find('[')?;
    let rb = trimmed[lb + 1..].find(']')? + lb + 1;
    let raw_tok = trimmed[lb + 1..rb].trim();
    if raw_tok.is_empty() {
        return None;
    }
    let token = if raw_tok.contains(':') {
        raw_tok.to_string()
    } else if raw_tok.chars().all(|c| c.is_ascii_digit()) {
        let sid = snapshot_id?.trim();
        if sid.is_empty() {
            return None;
        }
        format!("{sid}:{raw_tok}")
    } else {
        return None;
    };

    let rest = trimmed[rb + 1..].trim();
    if rest.is_empty() {
        return None;
    }
    let mut parts = rest.split_whitespace();
    let role_raw = parts.next()?.trim_matches(|c: char| c == ':' || c == ',' || c == ';');
    let role = if !role_raw.is_empty()
        && role_raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        Some(role_raw.to_string())
    } else {
        None
    };

    // AXTextField = "current value" (accessible label) [id=...]
    let name = if rest
        .strip_prefix(role_raw)
        .is_some_and(|r| r.trim_start().starts_with('='))
    {
        rest.rsplit_once('"')
            .and_then(|(_, suffix)| suffix.trim_start().strip_prefix('('))
            .and_then(|label| label.split_once(')'))
            .map(|(name, _)| name.trim().to_owned())
            .filter(|name| !name.is_empty())
    } else if let Some(q1) = rest.find('"') {
        let after_q1 = &rest[q1 + 1..];
        after_q1
            .find('"')
            .map(|q2| after_q1[..q2].trim().to_string())
            .filter(|s| !s.is_empty())
    } else {
        None
    };

    if role.is_none() && name.is_none() {
        return None;
    }
    Some((
        token,
        ElementAnchor {
            role,
            name,
            x: None,
            y: None,
        },
    ))
}

/// Extracts and caches `element_token -> ElementAnchor` mappings from a `get_window_state`
/// or `run_steps.observe` payload (supporting both `elements` arrays and `tree_markdown`).
pub fn remember_snapshot_element_anchors(
    session: Option<&str>,
    pid: i64,
    window_id: i64,
    snap: &Value,
) -> usize {
    let root = snap.get("structuredContent").unwrap_or(snap);
    let snapshot_id = root
        .get("snapshot_id")
        .or_else(|| snap.get("snapshot_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut extracted: Vec<(String, ElementAnchor)> = Vec::new();

    if let Some(elements) = root.get("elements").and_then(Value::as_array) {
        for el in elements {
            if extracted.len() >= MAX_ELEMENT_ANCHORS_PER_WINDOW {
                break;
            }
            let tok = el
                .get("element_token")
                .or_else(|| el.get("elementToken"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let Some(token) = tok else {
                continue;
            };
            let role = el
                .get("role")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let name = el
                .get("name")
                .or_else(|| el.get("title"))
                .or_else(|| el.get("label"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            // The AX frame is in absolute screen points, never screenshot pixels.
            // Without capture geometry we can still re-resolve by role and label.
            let center = if el.get("frame").is_some() {
                None
            } else {
                extract_region_center(el)
            };
            if role.is_some() || name.is_some() || center.is_some() {
                extracted.push((
                    token,
                    ElementAnchor {
                        role,
                        name,
                        x: center.map(|c| c.0),
                        y: center.map(|c| c.1),
                    },
                ));
            }
        }
    }

    if let Some(md) = root.get("tree_markdown").and_then(Value::as_str) {
        for line in md.lines() {
            if extracted.len() >= MAX_ELEMENT_ANCHORS_PER_WINDOW {
                break;
            }
            if let Some((tok, anchor)) = parse_markdown_anchor_line(line, snapshot_id) {
                extracted.push((tok, anchor));
            }
        }
    }

    if extracted.is_empty() {
        return 0;
    }

    let count = extracted.len();
    let mut cache = window_cache();
    let entry = &mut cache
        .get_or_insert((effective_session(session), pid, window_id))
        .anchors;
    if entry.len() + count > MAX_ELEMENT_ANCHORS_PER_WINDOW {
        entry.clear();
    }
    for (tok, anchor) in extracted {
        entry
            .entry(tok)
            .and_modify(|existing| {
                if existing.role.is_none() {
                    existing.role = anchor.role.clone();
                }
                if existing.name.is_none() {
                    existing.name = anchor.name.clone();
                }
                if existing.x.is_none() {
                    existing.x = anchor.x;
                }
                if existing.y.is_none() {
                    existing.y = anchor.y;
                }
            })
            .or_insert(anchor);
    }
    count
}

#[derive(Debug, Clone, Default)]
pub(super) struct ProjectedStepVisual {
    pub screen_pt: Option<(f64, f64)>,
    pub screen_from: Option<(f64, f64)>,
    pub resolved_label: Option<String>,
}

/// Projects screenshot-pixel / zoom-crop / `ElementAnchor` coordinates into exact macOS logical
/// screen coordinates so the Skydive overlay pointer & ripples land pixel-exact on Retina displays.
pub(super) fn project_step_visual_target(
    session: Option<&str>,
    pid: i64,
    window_id: i64,
    step: &BatchStep,
    window_bounds: Option<(f64, f64, f64, f64)>,
) -> ProjectedStepVisual {
    let (capture_size, zoom, anchor) = {
        let mut cache = window_cache();
        let state = cache.get(&(effective_session(session), pid, window_id));
        let cs = state.as_ref().and_then(|s| s.capture_size);
        let zm = state.as_ref().and_then(|s| s.zoom);
        let anc = extract_step_element_token(step)
            .and_then(|tok| state.as_ref().and_then(|s| s.anchors.get(tok).cloned()));
        (cs, zm, anc)
    };

    let to_screen = |px: f64, py: f64, from_zoom: bool| -> (f64, f64) {
        let (img_x, img_y) = if from_zoom {
            if let Some(z) = zoom {
                if let Ok((zx, zy)) = z.project(px.round() as i64, py.round() as i64) {
                    (zx as f64, zy as f64)
                } else {
                    (px, py)
                }
            } else {
                (px, py)
            }
        } else {
            (px, py)
        };
        let (lx, ly) = if let Some(cs) = capture_size {
            if cs.image[0] > 0 && cs.image[1] > 0 {
                (
                    img_x * cs.logical[0] / f64::from(cs.image[0]),
                    img_y * cs.logical[1] / f64::from(cs.image[1]),
                )
            } else {
                (img_x, img_y)
            }
        } else {
            (img_x, img_y)
        };
        match window_bounds {
            Some((wx, wy, _, _)) => (wx + lx, wy + ly),
            None => (lx, ly),
        }
    };

    let (raw_pt, raw_from, from_zoom) = match step {
        BatchStep::Click { x, y, from_zoom, .. }
        | BatchStep::DoubleClick { x, y, from_zoom, .. }
        | BatchStep::TripleClick { x, y, from_zoom, .. }
        | BatchStep::RightClick { x, y, from_zoom, .. }
        | BatchStep::Type { x, y, from_zoom, .. }
        | BatchStep::Paste { x, y, from_zoom, .. } => {
            (x.zip(*y).map(|(a, b)| (a as f64, b as f64)), None, *from_zoom)
        }
        BatchStep::Press { x, y, .. }
        | BatchStep::Hotkey { x, y, .. }
        | BatchStep::Scroll { x, y, .. } => {
            (x.zip(*y).map(|(a, b)| (a as f64, b as f64)), None, false)
        }
        BatchStep::Drag {
            from_x,
            from_y,
            to_x,
            to_y,
            from_zoom,
            ..
        } => (Some((*to_x, *to_y)), Some((*from_x, *from_y)), *from_zoom),
        _ => (None, None, false),
    };

    let screen_pt = raw_pt
        .map(|(px, py)| to_screen(px, py, from_zoom))
        .or_else(|| {
            anchor.as_ref().and_then(|a| {
                a.x.zip(a.y).map(|(ax, ay)| {
                    // ElementAnchor coordinates from AX tree are already window-local logical points.
                    match window_bounds {
                        Some((wx, wy, _, _)) => (wx + ax as f64, wy + ay as f64),
                        None => (ax as f64, ay as f64),
                    }
                })
            })
        });
    let screen_from = raw_from.map(|(fx, fy)| to_screen(fx, fy, from_zoom));

    let resolved_label = anchor.and_then(|a| a.name).and_then(|name| {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return None;
        }
        let verb = match step {
            BatchStep::Click { .. } => "点击",
            BatchStep::DoubleClick { .. } => "双击",
            BatchStep::TripleClick { .. } => "三击",
            BatchStep::RightClick { .. } => "右键",
            BatchStep::Type { .. } => "输入到",
            BatchStep::Paste { .. } => "粘贴到",
            BatchStep::SetValue { .. } => "设置",
            _ => return None,
        };
        Some(format!("{verb}「{trimmed}」"))
    });

    ProjectedStepVisual {
        screen_pt,
        screen_from,
        resolved_label,
    }
}

pub fn lookup_element_anchor(
    session: Option<&str>,
    pid: i64,
    window_id: i64,
    element_token: &str,
) -> Option<ElementAnchor> {
    let tok = element_token.trim();
    if tok.is_empty() {
        return None;
    }
    window_cache()
        .get(&(effective_session(session), pid, window_id))?
        .anchors
        .get(tok)
        .cloned()
}

pub fn looks_like_perception_not_installed(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("not_installed")
        || lower.contains("cua-perception")
        || lower.contains("unknown tool")
        || lower.contains("method not found")
}

/// Tracks consecutive unchanged window state fingerprints per `(session, pid, window_id)`
/// so looping/stuck agents receive an immediate `stuckDetected: true` strategy-switch signal.
pub fn update_stuck_guard(
    session: &str,
    pid: i64,
    window_id: i64,
    state_val: &Value,
    verified_progress: bool,
) -> (bool, u8) {
    let fp = fingerprint_state(state_val);
    let mut cache = window_cache();
    let entry = cache.get_or_insert((session.to_string(), pid, window_id));
    if verified_progress {
        entry.last_fingerprint = fp;
        entry.unchanged_streak = 0;
        return (false, 0);
    }
    if !entry.last_fingerprint.is_empty() && entry.last_fingerprint == fp {
        entry.unchanged_streak = entry.unchanged_streak.saturating_add(1);
    } else {
        entry.last_fingerprint = fp;
        entry.unchanged_streak = 0;
    }
    (entry.unchanged_streak >= 2, entry.unchanged_streak)
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsRequest {
    /// `"list_windows"` (default) | `"list_apps"` | `"launch_app"` | `"set_window_frame"` | `"invoke_menu"`
    #[serde(default)]
    pub action: Option<String>,
    /// App display name substring or bundle identifier (e.g. `"com.apple.finder"` or `"Safari"`).
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default, alias = "bundle_id")]
    pub bundle_id: Option<String>,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<i64>,
    #[serde(default, alias = "on_screen_only")]
    pub on_screen_only: Option<bool>,
    #[serde(default)]
    pub urls: Option<Vec<String>>,
    #[serde(default, alias = "creates_new_application_instance")]
    pub creates_new_instance: Option<bool>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(default, alias = "path", alias = "menu_path")]
    pub menu_path: Option<Vec<String>>,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectRequest {
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<i64>,
    /// Optional app name or bundle ID to auto-resolve `(pid, window_id)` in one call.
    #[serde(default)]
    pub app: Option<String>,
    /// Optional window title substring filter when auto-resolving `(pid, window_id)`.
    #[serde(default, alias = "window", alias = "window_title")]
    pub window_title: Option<String>,
    /// Launch the app silently in background (`launch_app`) if no running window matches `app`.
    #[serde(default, alias = "launch_if_needed")]
    pub launch_if_needed: bool,
    #[serde(default)]
    pub query: Option<String>,
    /// `"latest"` or a previous `snapshot_id` for compact `+` / `~` / `-` diff reads.
    #[serde(default)]
    pub since: Option<String>,
    #[serde(default, alias = "max_elements")]
    pub max_elements: Option<u32>,
    #[serde(default, alias = "max_depth")]
    pub max_depth: Option<u32>,
    /// `"markdown"` (default, compact `[N]` rows) | `"elements"` | `"both"`
    #[serde(default, alias = "tree_format")]
    pub tree_format: Option<String>,
    /// Default false: returns lightweight AX tree first to avoid multi-MB screenshot token bloat.
    #[serde(default, alias = "include_screenshot")]
    pub include_screenshot: bool,
    /// Optional: pass `false` alongside `includeScreenshot: true` to inspect pixels without invalidating current `elementToken`s.
    #[serde(default, alias = "include_accessibility_tree")]
    pub include_accessibility_tree: Option<bool>,
    /// Optional long-edge pixel cap (defaults to 1280 when `include_screenshot` is true).
    #[serde(default, alias = "max_dimension")]
    pub max_dimension: Option<u32>,
    /// Run built-in system Vision OCR/icon detection (`parse_visual_regions`) without any local LLM.
    #[serde(default, alias = "parse_visual_regions")]
    pub parse_visual_regions: bool,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyRequest {
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<i64>,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default, alias = "window", alias = "window_title")]
    pub window_title: Option<String>,
    pub expect: Vec<Value>,
    #[serde(default, alias = "stable_samples")]
    pub stable_samples: Option<u8>,
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
    #[serde(default, alias = "include_screenshot")]
    pub include_screenshot: bool,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoomRequest {
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<i64>,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default, alias = "window", alias = "window_title")]
    pub window_title: Option<String>,
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBatchStep {
    /// `"navigate"` | `"click"` | `"type"` | `"select"` | `"dialog"` | `"wait_ms"`
    pub action: String,
    #[serde(default, alias = "ref")]
    pub element_ref: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub replace: Option<bool>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default, alias = "input_route")]
    pub input_route: Option<String>,
    #[serde(default, alias = "dialog_id")]
    pub dialog_id: Option<String>,
    #[serde(default, alias = "dialog_action")]
    pub dialog_action: Option<String>,
    #[serde(default, alias = "prompt_text")]
    pub prompt_text: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub index: Option<i64>,
    #[serde(default)]
    pub ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRequest {
    /// `"state"` (default) | `"prepare"` | `"navigate"` | `"click"` | `"type"` | `"select"` | `"dialog"` | `"batch"`
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<i64>,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default, alias = "target_id")]
    pub target_id: Option<String>,
    #[serde(default, alias = "tab_id")]
    pub tab_id: Option<String>,
    #[serde(default, alias = "ref")]
    pub element_ref: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default, alias = "scope_ref")]
    pub scope_ref: Option<String>,
    #[serde(default)]
    pub continuation: Option<String>,
    #[serde(default)]
    pub replace: Option<bool>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default, alias = "input_route")]
    pub input_route: Option<String>,
    #[serde(default, alias = "include_screenshot")]
    pub include_screenshot: bool,
    #[serde(default, alias = "dialog_id")]
    pub dialog_id: Option<String>,
    #[serde(default, alias = "dialog_action")]
    pub dialog_action: Option<String>,
    #[serde(default, alias = "prompt_text")]
    pub prompt_text: Option<String>,
    #[serde(default, alias = "profile_name")]
    pub profile_name: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub index: Option<i64>,
    /// Ordered step list for `action: "batch"` (collapses multi-step browser flows into 1 LLM turn).
    #[serde(default)]
    pub steps: Option<Vec<BrowserBatchStep>>,
    /// Whether `action: "batch"` returns a final `semantic_v2` state snapshot (default `true`).
    #[serde(default, alias = "observe_after")]
    pub observe_after: Option<bool>,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunScriptRequest {
    pub script: String,
    #[serde(default, alias = "app_bundle_id")]
    pub app_bundle_id: String,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default, alias = "window", alias = "window_title")]
    pub window_title: Option<String>,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<i64>,
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchActionRequest {
    #[serde(default, alias = "app_bundle_id")]
    pub app_bundle_id: String,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default, alias = "window_title")]
    pub window: Option<String>,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<i64>,
    /// Optional S4 skill slug for success/failure telemetry & circuit breaking.
    #[serde(default, alias = "skill_name")]
    pub skill_name: Option<String>,
    /// Override foreground fallback for this batch; defaults to `config.allow_foreground_fallback`.
    #[serde(default, alias = "foreground_fallback")]
    pub foreground_fallback: Option<bool>,
    /// Explicit confirmation flag required when a step hits the code-level high-risk safety guard.
    #[serde(default, alias = "confirm_high_risk")]
    pub confirm_high_risk: bool,
    /// Optional: skip the trailing diff `observe` / `desktop_inspect` when chaining intermediate batches.
    #[serde(default, alias = "skip_observe")]
    pub skip_observe: bool,
    #[serde(default, alias = "delay_ms")]
    pub delay_ms: Option<u64>,
    #[serde(default)]
    pub session: Option<String>,
    pub steps: Vec<BatchStep>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CheckTarget {
    pub name: String,
    pub checked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[derive(Debug, Default, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollAxis {
    #[default]
    Vertical,
    Horizontal,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScrollTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub percent: f64,
    #[serde(default)]
    pub axis: ScrollAxis,
    #[serde(default, alias = "duration_ms")]
    pub duration_ms: u32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BatchStep {
    SetChecked(CheckTarget),
    ScrollTo(ScrollTarget),
    Click {
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        nth: Option<u32>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "fromZoom")]
        from_zoom: bool,
        #[serde(default, alias = "captureId")]
        capture_id: Option<String>,
        #[serde(default)]
        button: Option<String>,
        #[serde(default, alias = "count")]
        clicks: Option<u8>,
        #[serde(default, alias = "axAction")]
        ax_action: Option<String>,
        #[serde(default, alias = "modifier")]
        modifiers: Vec<String>,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
        #[serde(default, alias = "fallbackVisualTarget")]
        fallback_visual_target: Option<String>,
        #[serde(default, alias = "timeoutMs")]
        timeout_ms: Option<u64>,
        #[serde(default, alias = "expectChange")]
        expect_change: bool,
    },
    DoubleClick {
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        nth: Option<u32>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "fromZoom")]
        from_zoom: bool,
        #[serde(default, alias = "captureId")]
        capture_id: Option<String>,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    TripleClick {
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        nth: Option<u32>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "fromZoom")]
        from_zoom: bool,
        #[serde(default, alias = "captureId")]
        capture_id: Option<String>,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    RightClick {
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        nth: Option<u32>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "fromZoom")]
        from_zoom: bool,
        #[serde(default, alias = "captureId")]
        capture_id: Option<String>,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    SetValue {
        value: String,
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        nth: Option<u32>,
    },
    VisualClick {
        target: String,
        #[serde(default)]
        nth: Option<u32>,
        #[serde(default)]
        button: Option<String>,
        #[serde(default, alias = "count")]
        clicks: Option<u8>,
    },
    Type {
        text: String,
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        nth: Option<u32>,
        /// Window-local screenshot coordinates: focuses renderer & types in 1 call (vital for Electron/Catalyst).
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "fromZoom")]
        from_zoom: bool,
        #[serde(default, alias = "captureId")]
        capture_id: Option<String>,
        #[serde(default)]
        submit: bool,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    /// Atomic verified clipboard paste: writes text, verifies clipboard read-back, optionally replaces selection,
    /// pastes via `Cmd+V`, and restores user's prior plain-text clipboard. Ideal for CJK, code, and rich editors.
    Paste {
        text: String,
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        nth: Option<u32>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "fromZoom")]
        from_zoom: bool,
        #[serde(default, alias = "captureId")]
        capture_id: Option<String>,
        #[serde(default)]
        replace: bool,
        #[serde(default)]
        submit: bool,
        #[serde(default = "default_restore_clipboard", alias = "restoreClipboard")]
        restore_clipboard: bool,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    Press {
        key: String,
        #[serde(default)]
        modifiers: Vec<String>,
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    Hotkey {
        keys: Vec<String>,
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    Scroll {
        #[serde(default)]
        direction: Option<String>,
        #[serde(default)]
        amount: Option<i64>,
        #[serde(default)]
        by: Option<String>,
        /// Legacy pixel/delta compatibility fields automatically converted to `(direction, amount)`.
        #[serde(default)]
        dx: Option<i64>,
        #[serde(default)]
        dy: Option<i64>,
        #[serde(default, alias = "elementToken", alias = "element_id", alias = "elementId")]
        element_token: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        nth: Option<u32>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    Drag {
        #[serde(alias = "fromX")]
        from_x: f64,
        #[serde(alias = "fromY")]
        from_y: f64,
        #[serde(alias = "toX")]
        to_x: f64,
        #[serde(alias = "toY")]
        to_y: f64,
        #[serde(default, alias = "fromZoom")]
        from_zoom: bool,
        #[serde(default, alias = "durationMs")]
        duration_ms: Option<u64>,
        #[serde(default, alias = "captureId")]
        capture_id: Option<String>,
        #[serde(default, alias = "deliveryMode")]
        delivery_mode: Option<String>,
    },
    InvokeMenu {
        path: Vec<String>,
    },
    Sleep {
        ms: u64,
    },
    WaitFor {
        #[serde(default, alias = "text", alias = "textContains")]
        text_contains: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        gone: bool,
        #[serde(default = "default_wait_timeout_ms", alias = "timeoutMs")]
        timeout_ms: u64,
    },
    AssertState {
        #[serde(default, alias = "text", alias = "textContains")]
        text_contains: Option<String>,
        #[serde(default, alias = "textNotContains")]
        text_not_contains: Option<String>,
        #[serde(default)]
        role: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default, alias = "valueContains")]
        value_contains: Option<String>,
        #[serde(default, alias = "timeoutMs")]
        timeout_ms: Option<u64>,
    },
}

fn default_wait_timeout_ms() -> u64 {
    3_000
}

fn default_restore_clipboard() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchStepOutcome {
    pub index: usize,
    pub action: String,
    pub ok: bool,
    pub duration_ms: u64,
    pub route_tier: String,
    pub state_changed: Option<bool>,
    pub retried_with_visual: bool,
    pub auto_healed: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchActionReport {
    pub ok: bool,
    pub completed_steps: usize,
    pub total_steps: usize,
    pub total_duration_ms: u64,
    pub route_tier: String,
    pub trajectory_id: Option<String>,
    pub resolved_pid: Option<i64>,
    pub resolved_window_id: Option<i64>,
    pub stuck_detected: bool,
    pub unchanged_streak: u8,
    pub warnings: Vec<String>,
    pub steps: Vec<BatchStepOutcome>,
    pub final_state_summary: Option<Value>,
    pub error: Option<String>,
}

fn effective_session(custom: Option<&str>) -> String {
    custom
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "default")
        .unwrap_or(DEFAULT_CUA_SESSION_NAME)
        .to_string()
}

fn with_session(args: &Value, session: Option<&str>) -> Value {
    let mut cloned = args.clone();
    if let Some(obj) = cloned.as_object_mut() {
        if !obj.contains_key("session") {
            obj.insert("session".to_string(), json!(effective_session(session)));
        }
    }
    cloned
}

async fn run_cua_cli_once(
    bin: &Path,
    tool_name: &str,
    payload: &str,
    timeout_secs: u64,
) -> Result<std::process::Output, String> {
    tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        tokio::process::Command::new(bin)
            .kill_on_drop(true)
            .arg("call")
            .arg(tool_name)
            .arg(payload)
            .output(),
    )
    .await
    .map_err(|_| format!("cua-driver `{tool_name}` 调用超时（>{timeout_secs}s）"))?
    .map_err(|e| format!("执行 cua-driver `{tool_name}` 失败：{e}"))
}

fn looks_like_daemon_down(stderr: &str, stdout: &str) -> bool {
    let combined = format!("{stderr}\n{stdout}").to_ascii_lowercase();
    combined.contains("daemon is not running")
        || combined.contains("cua-driver.sock")
        || combined.contains("connection refused")
        || combined.contains("no such file or directory")
}

// capture_id is single-use. Retire it on send (including cancellation and
// lost replies), never on compilation. Do not clear a newer concurrent capture.
fn retire_click_capture(tool: &str, args: &Value, session: Option<&str>) {
    let (address, steps) = match tool {
        "run_steps" => (args, args.get("steps").and_then(Value::as_array)),
        "click" => (args.get("target").unwrap_or(args), None),
        _ => return,
    };
    let (Some(pid), Some(wid)) = (address["pid"].as_i64(), address["window_id"].as_i64()) else {
        return;
    };
    let mut cache = window_cache();
    let Some(state) = cache.get(&(effective_session(session), pid, wid)) else {
        return;
    };
    let Some(cid) = state.capture_id.as_deref() else {
        return;
    };
    if args["capture_id"].as_str() == Some(cid)
        || steps.is_some_and(|items| {
            items.iter().any(|step| {
                step["tool"] == "click" && step["args"]["capture_id"].as_str() == Some(cid)
            })
        })
    {
        state.capture_id = None;
        state.capture_size = None;
        state.zoom = None;
    }
}

/// Invokes a `cua-driver` tool over the persistent warm MCP stdio pipe (~1-2ms IPC),
/// falling back cleanly to `cua-driver call <tool>` + daemon auto-healing if stdio initialization fails.
pub async fn call_cua_tool_with_session(
    tool_name: &str,
    args: &Value,
    session: Option<&str>,
    timeout_secs: u64,
) -> Result<Value, String> {
    super::control::check()?;
    retire_click_capture(tool_name, args, session);
    let enriched = with_session(args, session);

    match call_cua_mcp_persistent(tool_name, &enriched, Duration::from_secs(timeout_secs)).await {
        Ok(val) => return Ok(val),
        Err(McpFailure::Failed(error)) => return Err(error),
        Err(McpFailure::Unavailable) => {}
    }

    let bin = resolve_cua_driver_executable_cached()
        .await
        .ok_or_else(|| "未检测到 cua-driver，请先在桌面控制设置中完成安装。".to_string())?;

    let payload =
        serde_json::to_string(&enriched).map_err(|e| format!("序列化 cua-driver 参数失败：{e}"))?;

    super::control::check()?;
    let mut out = run_cua_cli_once(&bin, tool_name, &payload, timeout_secs).await?;
    if !out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        if replay_safe(tool_name) && looks_like_daemon_down(&stderr, &stdout) {
            ensure_cua_daemon_running(&bin).await?;
            out = run_cua_cli_once(&bin, tool_name, &payload, timeout_secs).await?;
        }
    }

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr)
        .lines()
        .filter(|line| !line.contains("content-free product telemetry"))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string();

    if !out.status.success() {
        return Err(format!(
            "cua-driver `{tool_name}` 退出码 {:?}：{}",
            out.status.code(),
            if stderr.is_empty() {
                stdout.chars().take(700).collect::<String>()
            } else {
                stderr.chars().take(700).collect::<String>()
            }
        ));
    }
    if stdout.is_empty() {
        return Ok(json!({ "ok": true }));
    }
    serde_json::from_str::<Value>(&stdout).or_else(|_| Ok(json!({ "text": stdout })))
}

#[allow(dead_code)]
pub async fn call_cua_tool(tool_name: &str, args: &Value) -> Result<Value, String> {
    call_cua_tool_with_session(tool_name, args, None, CUA_CALL_TIMEOUT_SECS).await
}

/// Identifies transient login/home/floating auxiliary windows (e.g., WPS "账号登录" / "首页" popups)
/// so multi-window same-PID selection prefers the main document window unless explicitly filtered.
fn is_auxiliary_or_auth_window(w: &Value) -> bool {
    let subrole = w
        .get("subrole")
        .and_then(Value::as_str)
        .unwrap_or("");
    if matches!(
        subrole,
        "AXDialog" | "AXSystemDialog" | "AXFloatingWindow" | "AXSheet" | "AXPopover" | "AXUnknown"
    ) {
        return true;
    }
    let title = w
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let lower = title.to_ascii_lowercase();
    title.contains("账号登录")
        || title.contains("扫码登录")
        || title == "登录"
        || title == "首页"
        || title == "WPS 首页"
        || lower == "sign in"
        || lower == "log in"
        || lower == "login"
}

/// Deterministically selects the best top-level window from `list_windows` results:
/// prefers windows on the current Space, visible on screen, primary non-auxiliary document windows
/// (when no explicit `title_filter` is given), meaningful bounds, and highest integer `z_index`.
pub fn select_best_window_candidate(
    windows: &[Value],
    title_filter: Option<&str>,
) -> Option<(i64, i64)> {
    let needle = title_filter
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);

    let mut best = None;
    for w in windows {
        let Some(pid) = w.get("pid").and_then(Value::as_i64) else {
            continue;
        };
        let Some(wid) = w.get("window_id").and_then(Value::as_i64) else {
            continue;
        };
        let width = w
            .pointer("/bounds/width")
            .and_then(Value::as_f64)
            .unwrap_or(100.0);
        let height = w
            .pointer("/bounds/height")
            .and_then(Value::as_f64)
            .unwrap_or(100.0);
        if width <= 1.0 || height <= 1.0 {
            continue;
        }
        let exact = if let Some(want) = &needle {
            let title = w
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if !title.contains(want) {
                continue;
            }
            title == *want
        } else {
            false
        };
        let on_space = w
            .get("on_current_space")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let on_screen = w
            .get("is_on_screen")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let is_primary = if needle.is_some() {
            true
        } else {
            !is_auxiliary_or_auth_window(w)
        };
        let has_work_area = if needle.is_some() {
            true
        } else {
            width >= 300.0 && height >= 200.0
        };
        let z = w.get("z_index").and_then(Value::as_i64).unwrap_or(i64::MIN);
        let score = (exact, on_space, on_screen, is_primary, has_work_area, z);
        if best.is_none_or(|(old, _)| score > old) {
            best = Some((score, (pid, wid)));
        }
    }
    best.map(|(_, pair)| pair)
}

fn select_requested_window(
    windows: &[Value],
    window_id: Option<i64>,
    title: Option<&str>,
) -> Option<(i64, i64)> {
    match window_id {
        Some(id) => windows.iter().find_map(|w| {
            if w.get("window_id")?.as_i64()? != id {
                return None;
            }
            select_best_window_candidate(std::slice::from_ref(w), title)
        }),
        None => select_best_window_candidate(windows, title),
    }
}

pub(super) fn extract_windows_array(val: &Value) -> &[Value] {
    val.as_array()
        .or_else(|| val.get("windows").and_then(Value::as_array))
        .or_else(|| {
            val.pointer("/structuredContent/windows")
                .and_then(Value::as_array)
        })
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn looks_like_bundle_id(s: &str) -> bool {
    let trimmed = s.trim();
    !trimmed.contains(' ') && trimmed.split('.').count() >= 3
}

/// Resolves `(pid, window_id)` automatically when either is omitted, optionally launching the target app
/// in the background via `cua-driver launch_app` (zero focus steal).
pub async fn resolve_target_window(
    pid: Option<i64>,
    window_id: Option<i64>,
    app: Option<&str>,
    window_title: Option<&str>,
    launch_if_needed: bool,
    session: Option<&str>,
) -> Result<(i64, i64), String> {
    if let (Some(p), Some(w)) = (pid, window_id) {
        return Ok((p, w));
    }

    if pid.is_none() && window_id.is_none() {
        if let Some(cached) = cached_resolved_window(session, app, window_title) {
            return Ok(cached);
        }
    }

    let mut list_args = Map::new();
    if let Some(p) = pid {
        list_args.insert("pid".to_string(), json!(p));
    } else if let Some(a) = app.map(str::trim).filter(|s| !s.is_empty()) {
        list_args.insert("app".to_string(), json!(a));
    } else if window_id.is_none() {
        list_args.insert("on_screen_only".to_string(), json!(true));
    }

    let listed = call_cua_tool_with_session(
        "list_windows",
        &Value::Object(list_args),
        session,
        CUA_CALL_TIMEOUT_SECS,
    )
    .await?;
    let windows = extract_windows_array(&listed);
    if let Some(pair) = select_requested_window(windows, window_id, window_title) {
        if window_id.is_none() && pid.is_none() {
            remember_resolved_window(session, app, window_title, pair.0, pair.1);
        }
        return Ok(pair);
    }

    if launch_if_needed && window_id.is_none() && pid.is_none() {
        if let Some(app_spec) = app.map(str::trim).filter(|s| !s.is_empty()) {
            let mut launch_args = Map::new();
            if looks_like_bundle_id(app_spec) {
                launch_args.insert("bundle_id".to_string(), json!(app_spec));
            } else {
                launch_args.insert("name".to_string(), json!(app_spec));
            }
            let launched = call_cua_tool_with_session(
                "launch_app",
                &Value::Object(launch_args),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await?;
            let launched_windows = extract_windows_array(&launched);
            if let Some(pair) = select_best_window_candidate(launched_windows, window_title) {
                remember_resolved_window(session, app, window_title, pair.0, pair.1);
                return Ok(pair);
            }
            if let Some(launched_pid) = launched.get("pid").and_then(Value::as_i64) {
                let deadline = Instant::now() + Duration::from_millis(2_500);
                let mut delay = Duration::from_millis(24);
                while Instant::now() < deadline {
                    super::control::sleep(delay).await?;
                    delay = (delay * 2).min(Duration::from_millis(200));
                    let retry = call_cua_tool_with_session(
                        "list_windows",
                        &json!({ "pid": launched_pid }),
                        session,
                        CUA_CALL_TIMEOUT_SECS,
                    )
                    .await?;
                    if let Some(pair) =
                        select_best_window_candidate(extract_windows_array(&retry), window_title)
                    {
                        remember_resolved_window(session, app, window_title, pair.0, pair.1);
                        return Ok(pair);
                    }
                }
            }
        }
    }

    Err(format!(
        "未找到匹配的目标窗口（pid={:?}, windowId={window_id:?}, app={:?}, title={:?}）。请先通过 desktop_windows 查询或传入 launchIfNeeded=true 后台启动应用。",
        pid, app, window_title
    ))
}

pub async fn desktop_windows(req: &WindowsRequest) -> Result<Value, String> {
    let action = req
        .action
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("list_windows");
    let session = req.session.as_deref();

    match action {
        "list_apps" => {
            call_cua_tool_with_session("list_apps", &json!({}), session, CUA_CALL_TIMEOUT_SECS)
                .await
        }
        "list_windows" => {
            let mut args = Map::new();
            if let Some(app) = req
                .app
                .as_deref()
                .or(req.bundle_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                args.insert("app".to_string(), json!(app));
            }
            if let Some(pid) = req.pid {
                args.insert("pid".to_string(), json!(pid));
            }
            if let Some(on_screen) = req.on_screen_only {
                args.insert("on_screen_only".to_string(), json!(on_screen));
            }
            call_cua_tool_with_session(
                "list_windows",
                &Value::Object(args),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await
        }
        "launch_app" => {
            let mut args = Map::new();
            if let Some(bid) = req
                .bundle_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                args.insert("bundle_id".to_string(), json!(bid));
            } else if let Some(app) = req.app.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if looks_like_bundle_id(app) {
                    args.insert("bundle_id".to_string(), json!(app));
                } else {
                    args.insert("name".to_string(), json!(app));
                }
            } else {
                return Err("launch_app 需要提供 bundleId 或 app 名称".to_string());
            }
            if let Some(ref urls) = req.urls {
                if !urls.is_empty() {
                    args.insert("urls".to_string(), json!(urls));
                }
            }
            if let Some(new_inst) = req.creates_new_instance {
                args.insert(
                    "creates_new_application_instance".to_string(),
                    json!(new_inst),
                );
            }
            invalidate_window_cache_for_session(session);
            call_cua_tool_with_session(
                "launch_app",
                &Value::Object(args),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await
        }
        "set_window_frame" => {
            invalidate_window_cache_for_session(session);
            let (pid, wid) = resolve_target_window(
                req.pid,
                req.window_id,
                req.app.as_deref().or(req.bundle_id.as_deref()),
                None,
                false,
                session,
            )
            .await?;
            let (Some(x), Some(y), Some(w), Some(h)) = (req.x, req.y, req.width, req.height) else {
                return Err("set_window_frame 需要同时提供 x, y, width, height".to_string());
            };
            call_cua_tool_with_session(
                "set_window_frame",
                &json!({
                    "pid": pid,
                    "window_id": wid,
                    "x": x,
                    "y": y,
                    "width": w,
                    "height": h,
                }),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await
        }
        "invoke_menu" => {
            let path = req
                .menu_path
                .as_ref()
                .filter(|p| !p.is_empty())
                .ok_or_else(|| "invoke_menu 需要提供非空 menuPath 数组，例如 [\"File\", \"Save As...\"]".to_string())?;
            let (pid, wid) = resolve_target_window(
                req.pid,
                req.window_id,
                req.app.as_deref().or(req.bundle_id.as_deref()),
                None,
                false,
                session,
            )
            .await?;
            call_cua_tool_with_session(
                "invoke_menu",
                &json!({
                    "pid": pid,
                    "window_id": wid,
                    "path": path,
                }),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await
        }
        other => Err(format!(
            "不支持的 desktop_windows action：`{other}`（支持 list_windows / list_apps / launch_app / set_window_frame / invoke_menu）"
        )),
    }
}

fn snapshot_tree_looks_empty_or_degraded(snap: &Value) -> bool {
    let root = snap.get("structuredContent").unwrap_or(snap);
    if root.get("degraded").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if let Some(elements) = root.get("elements").and_then(Value::as_array) {
        return elements.is_empty();
    }
    if let Some(md) = root.get("tree_markdown").and_then(Value::as_str) {
        let meaningful = md
            .lines()
            .filter(|l| l.contains('[') && l.contains(']'))
            .count();
        return meaningful == 0;
    }
    false
}

const FRAME_DRIFT: &str =
    "[STALE_CAPTURE] 截图与窗口位置不一致，请等待窗口稳定后重新截图。";

fn frame_drifted(snapshot: &Value) -> bool {
    snapshot["screenshot_frame_valid"] == false
        || snapshot.pointer("/structuredContent/screenshot_frame_valid") == Some(&Value::Bool(false))
}

// An unstable capture cannot authorize an explicit or implicit coordinate,
// even if this session has no previously cached ID. Other windows are unrelated.
fn reject_frame(session: Option<&str>, pid: i64, wid: i64) {
    let mut cache = window_cache();
    cache.get_or_insert((effective_session(session), pid, wid));
    for ((_, p, w), (_, state)) in &mut cache.entries {
        if (*p, *w) == (pid, wid) {
            state.invalidate_pixels();
            state.geometry_invalid = true;
        }
    }
}

// Retry only the read. Discard the complete observation, including AX anchors,
// and never combine a fresh image with the first response's capture ID.
async fn recover_frame(
    session: Option<&str>,
    pid: i64,
    wid: i64,
    recapture: impl std::future::Future<Output = Result<Value, String>>,
) -> Result<Value, String> {
    reject_frame(session, pid, wid);
    super::control::check()?;
    let fresh = recapture.await?;
    super::control::check()?;
    for root in [Some(&fresh), fresh.get("structuredContent")].into_iter().flatten() {
        if root.get("pid").is_some_and(|p| p.as_i64() != Some(pid))
            || root.get("window_id").is_some_and(|w| w.as_i64() != Some(wid))
        {
            return Err(FRAME_DRIFT.into());
        }
    }
    if extract_screenshot_and_size(&fresh).is_none() || extract_capture_id(&fresh).is_none() {
        return Err(FRAME_DRIFT.into());
    }
    Ok(fresh)
}

fn remember_observation(session: Option<&str>, pid: i64, wid: i64, snapshot: &Value) {
    if frame_drifted(snapshot) {
        reject_frame(session, pid, wid);
    } else if let Some(cid) = extract_capture_id(snapshot) {
        remember_window_capture_id(session, pid, wid, &cid);
    }
}

fn extract_capture_id(snap: &Value) -> Option<String> {
    if frame_drifted(snap) {
        return None;
    }
    snap.get("capture_id")
        .or_else(|| snap.pointer("/structuredContent/capture_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

#[cfg(any(target_os = "macos", test))]
fn capture_moved(before: Option<[f64; 4]>, after: Option<[f64; 4]>) -> bool {
    match (before, after) {
        // Use the same one-point rounding tolerance as AX window matching.
        (Some(a), Some(b)) => a.iter().zip(b).any(|(x, y)| (x - y).abs() > 1.0),
        (None, None) => false, // Only driver metadata is available.
        _ => true,
    }
}

async fn window_state_once(args: &Value, session: Option<&str>) -> Result<Value, String> {
    let read = call_cua_tool_with_session("get_window_state", args, session, CUA_CALL_TIMEOUT_SECS);
    #[cfg(target_os = "macos")]
    if args["include_screenshot"] == true {
        if let (Some(pid), Some(wid)) = (args["pid"].as_i64(), args["window_id"].as_i64()) {
            let before = super::native_ax::capture_bounds(pid, wid).await;
            let mut snapshot = read.await?;
            let after = super::native_ax::capture_bounds(pid, wid).await;
            if capture_moved(before, after) {
                // A capture ID is not proof that the compositor and the
                // accessibility layout describe the same instant.
                if let Some(root) = snapshot.as_object_mut() {
                    root.insert("screenshot_frame_valid".into(), json!(false));
                } else {
                    reject_frame(session, pid, wid);
                    return Err(FRAME_DRIFT.into());
                }
                #[cfg(test)]
                if std::env::var_os("WISE_CU_PROFILE").is_some() {
                    println!("discarded moving frame {before:?} -> {after:?}");
                }
            }
            return Ok(snapshot);
        }
    }
    read.await
}

// Only a proven drift pays for a settling check. Require two consecutive
// stable refresh intervals before using the single permitted retry.
#[cfg(target_os = "macos")]
async fn wait_for_capture_bounds(pid: i64, wid: i64) -> Result<(), String> {
    let mut last = super::native_ax::capture_bounds(pid, wid).await;
    if last.is_none() {
        return Ok(());
    }
    let mut stable = 0;
    let start = Instant::now();
    while start.elapsed() < Duration::from_millis(240) {
        super::control::sleep(Duration::from_millis(16)).await?;
        let current = super::native_ax::capture_bounds(pid, wid).await;
        if current.is_some() && !capture_moved(last, current) {
            stable += 1;
            if stable == 2 {
                return Ok(());
            }
        } else {
            last = current;
            stable = 0;
        }
    }
    Err(FRAME_DRIFT.into())
}

pub async fn desktop_inspect(
    config: &ComputerUseConfig,
    req: &InspectRequest,
) -> Result<Value, String> {
    guard_protected_app(config, req.app.as_deref(), None)?;
    let session = req.session.as_deref();
    let (mut pid, mut window_id) = resolve_target_window(
        req.pid,
        req.window_id,
        req.app.as_deref(),
        req.window_title.as_deref(),
        req.launch_if_needed,
        session,
    )
    .await?;

    guard_resolved_process(config, pid)?;
    if config.auto_visual_regions_on_empty_ax
        && !req.parse_visual_regions
        && req.include_accessibility_tree != Some(false)
    {
        warm_local_vision();
    }
    let proactive_screenshot = config.auto_visual_regions_on_empty_ax
        && !req.parse_visual_regions
        && req.include_accessibility_tree != Some(false)
        && req.query.as_deref().is_none_or(|q| q.trim().is_empty())
        && req.since.as_deref().is_none_or(|q| q.trim().is_empty())
        && window_known_empty_ax(session, pid, window_id);
    let need_capture_for_regions = req.parse_visual_regions || proactive_screenshot;
    let mut args = Map::new();
    args.insert("pid".to_string(), json!(pid));
    args.insert("window_id".to_string(), json!(window_id));
    if let Some(q) = req.query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        args.insert("query".to_string(), json!(q));
    }
    if let Some(since) = req.since.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        args.insert("since".to_string(), json!(since));
    }
    if let Some(max_el) = req.max_elements {
        args.insert("max_elements".to_string(), json!(max_el.max(1)));
    }
    if let Some(max_d) = req.max_depth {
        args.insert("max_depth".to_string(), json!(max_d.max(1)));
    }
    if let Some(fmt) = req
        .tree_format
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.insert("tree_format".to_string(), json!(fmt));
    }
    if let Some(dim) = req.max_dimension {
        args.insert("max_dimension".to_string(), json!(dim.max(200)));
    } else if req.include_screenshot {
        args.insert("max_dimension".to_string(), json!(1280));
    }
    if let Some(include_ax) = req.include_accessibility_tree {
        args.insert("include_accessibility_tree".to_string(), json!(include_ax));
    }
    args.insert("include_screenshot".into(), json!(req.include_screenshot || need_capture_for_regions));

    #[cfg(target_os = "macos")]
    if config.native_ax_actions && (req.include_screenshot || need_capture_for_regions)
        && req.include_accessibility_tree != Some(false)
    {
        let first = window_cache().get(&(effective_session(session), pid, window_id))
            .is_none_or(|state| state.capture_id.is_none() && state.retired_capture.is_none());
        if first {
            super::native_ax::prepare_capture(pid, window_id).await;
            super::control::check()?;
        }
    }

    let mut raw = match Box::pin(window_state_once(&Value::Object(args.clone()), session)).await {
        Ok(val) => val,
        Err(err)
            if looks_like_window_not_found(&err)
                && (req.pid.is_none() || req.window_id.is_none()) =>
        {
            invalidate_window_cache_for_session(session);
            let (fresh_pid, fresh_wid) = resolve_target_window(
                req.pid,
                req.window_id,
                req.app.as_deref(),
                req.window_title.as_deref(),
                req.launch_if_needed,
                session,
            )
            .await?;
            guard_resolved_process(config, fresh_pid)?;
            pid = fresh_pid;
            window_id = fresh_wid;
            args.insert("pid".to_string(), json!(pid));
            args.insert("window_id".to_string(), json!(window_id));
            Box::pin(window_state_once(&Value::Object(args.clone()), session)).await?
        }
        Err(err) => return Err(err),
    };

    if (req.include_screenshot || need_capture_for_regions) && frame_drifted(&raw) {
        let next = Value::Object(args.clone());
        raw = Box::pin(recover_frame(session, pid, window_id, async {
            #[cfg(target_os = "macos")]
            wait_for_capture_bounds(pid, window_id).await?;
            guard_resolved_process(config, pid)?;
            window_state_once(&next, session).await
        })).await?;
    }

    // A filtered miss or an empty diff says nothing about the full AX tree.
    let is_full_ax_inspect = req.include_accessibility_tree != Some(false)
        && req.query.as_deref().is_none_or(|q| q.trim().is_empty())
        && req.since.as_deref().is_none_or(|q| q.trim().is_empty());
    let ax_looks_empty = is_full_ax_inspect && snapshot_tree_looks_empty_or_degraded(&raw);
    if is_full_ax_inspect {
        mark_window_empty_ax(session, pid, window_id, ax_looks_empty);
    }
    let wants_auto_regions = config.auto_visual_regions_on_empty_ax && ax_looks_empty;
    let should_parse_regions = req.parse_visual_regions || wants_auto_regions;

    if should_parse_regions {
        // A fallback capture must replace the whole observation. Mixing new
        // pixels with the previous capture ID or AX bounds can misdirect clicks.
        if extract_screenshot_and_size(&raw).is_none() {
            args.insert("include_screenshot".into(), json!(true));
            if let Ok(fresh) = Box::pin(window_state_once(&Value::Object(args), session)).await {
                if frame_drifted(&fresh) {
                    reject_frame(session, pid, window_id);
                    return Err(FRAME_DRIFT.into());
                }
                replace_with_valid_capture(&mut raw, fresh);
            }
        }
        let img_info = extract_screenshot_and_size(&raw);
        let cap_id = extract_capture_id(&raw);
        let mut populated_by_native = false;
        if let Some((img_b64, width, height)) = img_info {
            if let Ok(frame) = FrameBuffer::from_base64(img_b64, width, height) {
                #[cfg(target_os = "macos")]
                if let Some(dhash) = frame.dhash64_cached() {
                    update_window_visual_dhash(session, pid, window_id, dhash);
                }
                if let Ok(regions) = recognize_frame(frame, 80, 0.35).await {
                    if let Some(obj) = raw.as_object_mut() {
                        obj.insert("visualRegions".to_string(), regions);
                        if let Some(ref cid) = cap_id {
                            obj.insert("capture_id".to_string(), json!(cid));
                        }
                    }
                    populated_by_native = true;
                }
            }
        }

        if !populated_by_native && !PARSE_VISUAL_REGIONS_UNAVAILABLE.load(Ordering::Relaxed) {
            if let Some(cid) = cap_id {
                match call_cua_tool_with_session(
                    "parse_visual_regions",
                    &json!({
                        "capture_id": cid,
                        "options": {
                            "max_regions": 80,
                            "min_confidence": 0.35
                        }
                    }),
                    session,
                    CUA_CALL_TIMEOUT_SECS,
                )
                .await
                {
                    Ok(regions) => {
                        if let Some(obj) = raw.as_object_mut() {
                            obj.insert("visualRegions".to_string(), regions);
                        }
                    }
                    Err(err) => {
                        if looks_like_perception_not_installed(&err) {
                            PARSE_VISUAL_REGIONS_UNAVAILABLE.store(true, Ordering::Relaxed);
                            if let Some(obj) = raw.as_object_mut() {
                                obj.insert(
                                    "visualRegionsSkipped".to_string(),
                                    json!("perception_not_installed"),
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    remember_capture(session, pid, window_id, &raw);
    remember_snapshot_element_anchors(session, pid, window_id, &raw);

    if let Some(obj) = raw.as_object_mut() {
        obj.entry("resolvedPid".to_string()).or_insert_with(|| json!(pid));
        obj.entry("resolvedWindowId".to_string())
            .or_insert_with(|| json!(window_id));
    }

    Ok(if req.include_screenshot {
        raw
    } else {
        strip_screenshot_payload(raw)
    })
}

pub async fn desktop_verify(req: &VerifyRequest) -> Result<Value, String> {
    if !(1..=8).contains(&req.expect.len()) {
        return Err("desktop_verify 需要 1 到 8 条 expect 断言条件".to_string());
    }
    let session = req.session.as_deref();
    let (pid, window_id) = resolve_target_window(
        req.pid,
        req.window_id,
        req.app.as_deref(),
        req.window_title.as_deref(),
        false,
        session,
    )
    .await?;

    call_cua_tool_with_session(
        "verify_state",
        &json!({
            "pid": pid,
            "window_id": window_id,
            "expect": req.expect,
            "stable_samples": req.stable_samples.unwrap_or(2).clamp(1, 5),
            "timeout_ms": req.timeout_ms.unwrap_or(5000).min(10000),
            "include_screenshot": req.include_screenshot,
        }),
        session,
        CUA_CALL_TIMEOUT_SECS,
    )
    .await
}

// A downsampled screenshot still reports the native display scale. Store
// both sizes, never the pixels, with the exact capture that provided them.
#[derive(Clone, Copy, Debug)]
struct CaptureSize {
    image: [u32; 2],
    logical: [f64; 2],
    native: [f64; 2],
}

impl CaptureSize {
    fn from_snapshot(snapshot: &Value) -> Option<Self> {
        let (_, width, height) = extract_screenshot_and_size(snapshot)?;
        let root = snapshot.get("structuredContent").unwrap_or(snapshot);
        let scale = root["screenshot_scale"].as_f64()?;
        let bounds = &root["window_bounds"];
        let logical = [bounds["width"].as_f64()?, bounds["height"].as_f64()?];
        if scale <= 0.0 || logical.iter().any(|&n| n <= 0.0) {
            return None;
        }
        let native = logical.map(|points| (points * scale).round());
        if !native.iter().all(|&n| (1.0..=f64::from(u32::MAX)).contains(&n)) {
            return None;
        }
        Some(Self { image: [width, height], logical, native })
    }
}

fn remember_capture(session: Option<&str>, pid: i64, wid: i64, snapshot: &Value) -> Option<String> {
    if frame_drifted(snapshot) {
        reject_frame(session, pid, wid);
        return None;
    }
    let cid = extract_capture_id(snapshot)?;
    let size = CaptureSize::from_snapshot(snapshot);
    let mut cache = window_cache();
    let state = cache.get_or_insert((effective_session(session), pid, wid));
    if state.geometry_invalid {
        extract_screenshot_and_size(snapshot)?;
        state.geometry_invalid = false;
    }
    state.capture_id = Some(cid.clone());
    state.capture_size = size;
    state.zoom = None;
    Some(cid)
}

// Zooming pads each side by 20%, clips to the native window and caps the
// output width at 500 px. Verify both returned dimensions before projecting.
// If the driver uses another convention, let it do its own projection.
#[derive(Clone, Copy, Debug)]
struct ZoomProjection {
    origin: [f64; 2],
    extent: [f64; 2],
    output: [i64; 2],
}

impl ZoomProjection {
    fn from_crop(req: &ZoomRequest, response: &Value, size: CaptureSize) -> Option<Self> {
        let output = [response["width"].as_i64()?, response["height"].as_i64()?];
        let mut origin = [0.0; 2];
        let mut extent = [0.0; 2];
        let mut pixels = [0.0; 2];
        for (i, (start, end)) in [(req.x1, req.x2), (req.y1, req.y2)].into_iter().enumerate() {
            let limit = f64::from(size.image[i]);
            if !(0.0 <= start && start < end && end <= limit) || output[i] <= 0 {
                return None;
            }
            let pad = (end - start) / 5.0;
            let scale = size.native[i] / limit;
            let a = ((start - pad).max(0.0) * scale).floor();
            let b = ((end + pad).min(limit) * scale).floor();
            pixels[i] = b - a;
            if pixels[i] < 1.0 {
                return None;
            }
            origin[i] = a / scale;
            extent[i] = pixels[i] / scale;
        }
        let shrink = (500.0 / pixels[0]).min(1.0);
        if output[0] != (pixels[0] * shrink).round() as i64
            || (output[1] as f64 - pixels[1] * shrink).abs() > 1.0
        {
            return None;
        }
        Some(Self { origin, extent, output })
    }

    fn project(self, x: i64, y: i64) -> Result<(i64, i64), String> {
        let mut source = [0; 2];
        for (i, p) in [x, y].into_iter().enumerate() {
            if !(0..self.output[i]).contains(&p) {
                return Err("输入坐标超出当前放大区域。".into());
            }
            // Map pixel centres, including the very last pixel at a clipped edge.
            source[i] = (self.origin[i] + (p as f64 + 0.5) * self.extent[i] / self.output[i] as f64).floor() as i64;
        }
        Ok((source[0], source[1]))
    }
}

/// Captures a high-detail <=500px cropped region of a target window (`zoom`) on the persistent MCP connection
/// so follow-up `click`/`type` steps with `fromZoom: true` auto-project coordinates with sub-pixel precision.
pub async fn desktop_zoom(req: &ZoomRequest) -> Result<Value, String> {
    let session = req.session.as_deref();
    let (pid, window_id) = resolve_target_window(
        req.pid,
        req.window_id,
        req.app.as_deref(),
        req.window_title.as_deref(),
        false,
        session,
    )
    .await?;

    check_frame(session, (pid, window_id), None)?;
    let key = (effective_session(session), pid, window_id);
    let mut source = {
        let mut cache = window_cache();
        // The driver scopes its last zoom by process within a session.
        for ((s, p, _), (_, state)) in &mut cache.entries {
            if s == &key.0 && *p == pid {
                state.zoom = None;
            }
        }
        cache.get(&key).and_then(|w| w.capture_id.clone())
    };
    // Ensure the session holds a registered window capture before zooming if none exists yet.
    let mut res = call_cua_tool_with_session(
        "zoom",
        &json!({
            "pid": pid,
            "window_id": window_id,
            "x1": req.x1,
            "y1": req.y1,
            "x2": req.x2,
            "y2": req.y2,
        }),
        session,
        CUA_CALL_TIMEOUT_SECS,
    )
    .await;

    if let Err(ref err) = res {
        if err.contains("screenshot_context_missing") || err.contains("zoom_context_missing") {
            let fresh = Box::pin(window_state_once(
                &json!({
                    "pid": pid,
                    "window_id": window_id,
                    "include_screenshot": true,
                    "include_accessibility_tree": false,
                }),
                session,
            )).await?;
            source = remember_capture(session, pid, window_id, &fresh);
            check_frame(session, (pid, window_id), None)?;
            res = call_cua_tool_with_session(
                "zoom",
                &json!({
                    "pid": pid,
                    "window_id": window_id,
                    "x1": req.x1,
                    "y1": req.y1,
                    "x2": req.x2,
                    "y2": req.y2,
                }),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await;
        }
    }
    if let Ok(ref z) = res {
        remember_observation(session, pid, window_id, z);
        if frame_drifted(z) {
            return Err(FRAME_DRIFT.into());
        }
        if let Some(state) = window_cache().get(&key) {
            if source.is_some() && state.capture_id == source {
                state.zoom = state.capture_size.and_then(|size| ZoomProjection::from_crop(req, z, size));
            }
        }
    }
    res
}

/// Builds `(cua_tool_name, tool_args)` for typed Chromium/Electron browser operations (`desktop_browser`).
pub fn build_browser_tool_call(
    req: &BrowserRequest,
    resolved_window: Option<(i64, i64)>,
) -> Result<(&'static str, Value), String> {
    let action = req
        .action
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("state");

    match action {
        "state" => {
            let mut args = Map::new();
            if let (Some(tid), Some(tab)) = (
                req.target_id.as_deref().filter(|s| !s.trim().is_empty()),
                req.tab_id.as_deref().filter(|s| !s.trim().is_empty()),
            ) {
                args.insert("target_id".to_string(), json!(tid));
                args.insert("tab_id".to_string(), json!(tab));
                args.insert("snapshot_format".to_string(), json!("semantic_v2"));
                if let Some(q) = req.query.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("query".to_string(), json!(q));
                }
                if let Some(sr) = req.scope_ref.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("scope_ref".to_string(), json!(sr));
                }
                if let Some(cont) = req.continuation.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("continuation".to_string(), json!(cont));
                }
                if req.include_screenshot {
                    args.insert("include_screenshot".to_string(), json!(true));
                }
            } else if let Some((pid, wid)) = resolved_window {
                args.insert("pid".to_string(), json!(pid));
                args.insert("window_id".to_string(), json!(wid));
            } else {
                return Err("desktop_browser(state) 需要提供 (targetId + tabId) 或 (pid + windowId / app)".to_string());
            }
            Ok(("get_browser_state", Value::Object(args)))
        }
        "prepare" => {
            let profile = match req.profile_name.as_deref().map(str::trim).filter(|s| !s.is_empty())
            {
                Some(name) => json!({ "mode": "isolated_named", "name": name }),
                None => json!({ "mode": "isolated_new" }),
            };
            let mut args = Map::new();
            args.insert("allow_launch".to_string(), json!(true));
            args.insert("profile".to_string(), profile);
            if let Some(pid) = req.pid {
                args.insert("pid".to_string(), json!(pid));
            }
            Ok(("browser_prepare", Value::Object(args)))
        }
        "navigate" => {
            let tid = req
                .target_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "navigate 需要提供 targetId".to_string())?;
            let tab = req
                .tab_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "navigate 需要提供 tabId".to_string())?;
            let url = req
                .url
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "navigate 需要提供 url".to_string())?;
            Ok((
                "browser_navigate",
                json!({ "target_id": tid, "tab_id": tab, "url": url }),
            ))
        }
        "click" => {
            let tid = req
                .target_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "click 需要提供 targetId".to_string())?;
            let tab = req
                .tab_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "click 需要提供 tabId".to_string())?;
            let r = req
                .element_ref
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "click 需要提供 ref".to_string())?;
            // On macOS standalone Chromium, `trusted` click refuses to preserve background posture (`browser_input_trust_unavailable`);
            // default to background-safe `dom_event` when `inputRoute` is omitted.
            let route = req
                .input_route
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("dom_event");
            Ok((
                "browser_click",
                json!({ "target_id": tid, "tab_id": tab, "ref": r, "input_route": route }),
            ))
        }
        "type" => {
            let tid = req
                .target_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "type 需要提供 targetId".to_string())?;
            let tab = req
                .tab_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "type 需要提供 tabId".to_string())?;
            let r = req
                .element_ref
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "type 需要提供 ref".to_string())?;
            let text = req.text.clone().unwrap_or_default();
            let mut args = json!({
                "target_id": tid,
                "tab_id": tab,
                "ref": r,
                "text": text,
                "mode": req.mode.as_deref().unwrap_or("insert_text"),
            });
            if let Some(rep) = req.replace {
                args["replace"] = json!(rep);
            }
            Ok(("browser_type", args))
        }
        "select" => {
            let tid = req
                .target_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "select 需要提供 targetId".to_string())?;
            let tab = req
                .tab_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "select 需要提供 tabId".to_string())?;
            let r = req
                .element_ref
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "select 需要提供 ref".to_string())?;
            let mut args = Map::new();
            args.insert("target_id".to_string(), json!(tid));
            args.insert("tab_id".to_string(), json!(tab));
            args.insert("ref".to_string(), json!(r));
            if let Some(v) = req.value.as_deref().filter(|s| !s.is_empty()) {
                args.insert("value".to_string(), json!(v));
            }
            if let Some(l) = req.label.as_deref().filter(|s| !s.is_empty()) {
                args.insert("label".to_string(), json!(l));
            }
            if let Some(idx) = req.index {
                args.insert("index".to_string(), json!(idx));
            }
            if !args.contains_key("value")
                && !args.contains_key("label")
                && !args.contains_key("index")
            {
                return Err("select 需要提供 value、label 或 index 之一".to_string());
            }
            Ok(("browser_select", Value::Object(args)))
        }
        "dialog" => {
            let tid = req
                .target_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "dialog 需要提供 targetId".to_string())?;
            let tab = req
                .tab_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "dialog 需要提供 tabId".to_string())?;
            let did = req
                .dialog_id
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "dialog 需要提供 dialogId".to_string())?;
            let dact = req.dialog_action.as_deref().unwrap_or("accept");
            let mut args = json!({
                "target_id": tid,
                "tab_id": tab,
                "dialog_id": did,
                "action": dact,
            });
            if let Some(pt) = req.prompt_text.as_deref() {
                args["prompt_text"] = json!(pt);
            }
            Ok(("browser_dialog", args))
        }
        other => Err(format!(
            "不支持的 desktop_browser action：`{other}`（支持 state / prepare / navigate / click / type / select / dialog）"
        )),
    }
}

fn extract_browser_prepare_next_call(val: &Value) -> Option<Value> {
    let root = val.get("structuredContent").unwrap_or(val);
    let next_call = root
        .pointer("/detail/next_call")
        .or_else(|| root.get("next_call"))?;
    let tool = next_call
        .get("tool")
        .or_else(|| next_call.get("name"))
        .and_then(Value::as_str)?;
    if tool == "browser_prepare" {
        Some(
            next_call
                .get("args")
                .or_else(|| next_call.get("arguments"))
                .cloned()
                .unwrap_or_else(|| json!({ "allow_launch": true })),
        )
    } else {
        None
    }
}

/// Compiles a single `BrowserBatchStep` into `(cua_tool_name, args)`, or `Ok(None)` for `wait_ms`.
pub fn compile_browser_batch_step(
    target_id: &str,
    tab_id: &str,
    step: &BrowserBatchStep,
) -> Result<Option<(&'static str, Value)>, String> {
    let action = step.action.trim();
    if action.eq_ignore_ascii_case("wait_ms") || action.eq_ignore_ascii_case("sleep") {
        return Ok(None);
    }
    let sub_req = BrowserRequest {
        action: Some(action.to_string()),
        target_id: Some(target_id.to_string()),
        tab_id: Some(tab_id.to_string()),
        element_ref: step.element_ref.clone(),
        url: step.url.clone(),
        text: step.text.clone(),
        replace: step.replace,
        mode: step.mode.clone(),
        input_route: step.input_route.clone(),
        dialog_id: step.dialog_id.clone(),
        dialog_action: step.dialog_action.clone(),
        prompt_text: step.prompt_text.clone(),
        value: step.value.clone(),
        label: step.label.clone(),
        index: step.index,
        ..BrowserRequest::default()
    };
    build_browser_tool_call(&sub_req, None).map(Some)
}

pub async fn desktop_browser(req: &BrowserRequest) -> Result<Value, String> {
    let session = req.session.as_deref();
    let action_str = req
        .action
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("state");

    if action_str.eq_ignore_ascii_case("batch") {
        let tid = req
            .target_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "desktop_browser(batch) 需要提供 targetId".to_string())?;
        let tab = req
            .tab_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "desktop_browser(batch) 需要提供 tabId".to_string())?;
        let steps = req
            .steps
            .as_ref()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "desktop_browser(batch) 需要提供非空 steps 数组".to_string())?;
        if steps.len() > MAX_BATCH_STEPS {
            return Err(format!("desktop_browser(batch) 最多支持 {MAX_BATCH_STEPS} 步"));
        }
        let started = Instant::now();
        let mut step_outcomes: Vec<Value> = Vec::with_capacity(steps.len());
        let mut last_err: Option<String> = None;

        for (idx, step) in steps.iter().enumerate() {
            if let Err(err) = super::control::check() {
                last_err = Some(err);
                break;
            }
            let step_started = Instant::now();
            match compile_browser_batch_step(tid, tab, step) {
                Ok(None) => {
                    let ms = step.ms.unwrap_or(200).min(5_000);
                    if let Err(err) = super::control::sleep(Duration::from_millis(ms)).await {
                        last_err = Some(err);
                        break;
                    }
                    step_outcomes.push(json!({
                        "index": idx,
                        "action": "wait_ms",
                        "ok": true,
                        "durationMs": step_started.elapsed().as_millis() as u64,
                    }));
                }
                Ok(Some((tool_name, tool_args))) => {
                    match call_cua_tool_with_session(
                        tool_name,
                        &tool_args,
                        session,
                        CUA_CALL_TIMEOUT_SECS,
                    )
                    .await
                    {
                        Ok(_) => {
                            step_outcomes.push(json!({
                                "index": idx,
                                "action": step.action,
                                "ok": true,
                                "durationMs": step_started.elapsed().as_millis() as u64,
                            }));
                        }
                        Err(err) => {
                            step_outcomes.push(json!({
                                "index": idx,
                                "action": step.action,
                                "ok": false,
                                "durationMs": step_started.elapsed().as_millis() as u64,
                                "error": err,
                            }));
                            last_err = Some(err);
                            break;
                        }
                    }
                }
                Err(err) => {
                    step_outcomes.push(json!({
                        "index": idx,
                        "action": step.action,
                        "ok": false,
                        "durationMs": 0,
                        "error": err,
                    }));
                    last_err = Some(err);
                    break;
                }
            }
        }

        let observe_after = req.observe_after.unwrap_or(true);
        let final_state = if last_err.is_none() && observe_after {
            let mut state_args = Map::new();
            state_args.insert("target_id".to_string(), json!(tid));
            state_args.insert("tab_id".to_string(), json!(tab));
            state_args.insert("snapshot_format".to_string(), json!("semantic_v2"));
            if let Some(q) = req.query.as_deref().filter(|s| !s.trim().is_empty()) {
                state_args.insert("query".to_string(), json!(q));
            }
            if let Some(sr) = req.scope_ref.as_deref().filter(|s| !s.trim().is_empty()) {
                state_args.insert("scope_ref".to_string(), json!(sr));
            }
            if req.include_screenshot {
                state_args.insert("include_screenshot".to_string(), json!(true));
            }
            call_cua_tool_with_session(
                "get_browser_state",
                &Value::Object(state_args),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await
            .ok()
            .map(|s| if req.include_screenshot { s } else { strip_screenshot_payload(s) })
        } else {
            None
        };

        let completed = step_outcomes
            .iter()
            .filter(|s| s.get("ok").and_then(Value::as_bool) == Some(true))
            .count();
        return Ok(json!({
            "ok": last_err.is_none(),
            "completedSteps": completed,
            "totalSteps": steps.len(),
            "durationMs": started.elapsed().as_millis() as u64,
            "steps": step_outcomes,
            "finalState": final_state,
            "error": last_err,
        }));
    }

    let is_state_action = action_str == "state";
    let needs_window = is_state_action && (req.target_id.is_none() || req.tab_id.is_none());
    let resolved_window = if needs_window {
        Some(
            resolve_target_window(req.pid, req.window_id, req.app.as_deref(), None, false, session)
                .await?,
        )
    } else {
        None
    };

    let (tool_name, args) = build_browser_tool_call(req, resolved_window)?;
    let mut raw =
        call_cua_tool_with_session(tool_name, &args, session, CUA_CALL_TIMEOUT_SECS).await?;

    // Auto-follow `detail.next_call -> browser_prepare` once so Chromium/Electron attaches in 1 LLM turn.
    if is_state_action {
        if let Some(prep_args) = extract_browser_prepare_next_call(&raw) {
            if let Ok(prep_res) = call_cua_tool_with_session(
                "browser_prepare",
                &prep_args,
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await
            {
                let root = prep_res.get("structuredContent").unwrap_or(&prep_res);
                let tid = root.get("target_id").and_then(Value::as_str);
                let tab = root.get("tab_id").and_then(Value::as_str);
                let retry_args = if let (Some(t), Some(tb)) = (tid, tab) {
                    let mut m = Map::new();
                    m.insert("target_id".to_string(), json!(t));
                    m.insert("tab_id".to_string(), json!(tb));
                    m.insert("snapshot_format".to_string(), json!("semantic_v2"));
                    if let Some(q) = req.query.as_deref().filter(|s| !s.trim().is_empty()) {
                        m.insert("query".to_string(), json!(q));
                    }
                    if let Some(sr) = req.scope_ref.as_deref().filter(|s| !s.trim().is_empty()) {
                        m.insert("scope_ref".to_string(), json!(sr));
                    }
                    if let Some(cont) = req.continuation.as_deref().filter(|s| !s.trim().is_empty()) {
                        m.insert("continuation".to_string(), json!(cont));
                    }
                    if req.include_screenshot {
                        m.insert("include_screenshot".to_string(), json!(true));
                    }
                    Value::Object(m)
                } else {
                    args.clone()
                };
                if let Ok(retried) = call_cua_tool_with_session(
                    "get_browser_state",
                    &retry_args,
                    session,
                    CUA_CALL_TIMEOUT_SECS,
                )
                .await
                {
                    raw = retried;
                    if let Some(obj) = raw.as_object_mut() {
                        obj.insert("autoPrepared".to_string(), json!(true));
                    }
                }
            }
        }
    }

    Ok(if req.include_screenshot {
        raw
    } else {
        strip_screenshot_payload(raw)
    })
}

/// Executes a sandboxed JavaScript routine directly inside `cua-driver` (`run_script`),
/// collapsing loops, conditional dialog dismissals, and multi-row form fills into 1 MCP round-trip.
pub async fn desktop_run_script(
    db: &WiseDb,
    config: &ComputerUseConfig,
    req: &RunScriptRequest,
) -> Result<Value, String> {
    let script = req.script.trim();
    if script.is_empty() {
        return Err("desktop_run_script 缺少非空 script 代码".to_string());
    }
    let started = Instant::now();
    let session = req.session.as_deref();
    let app_hint = req
        .app
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let b = req.app_bundle_id.trim();
            if b.is_empty() {
                None
            } else {
                Some(b)
            }
        });
    guard_protected_app(config, req.app.as_deref(), Some(&req.app_bundle_id))?;
    let resolved_window = if req.pid.is_some()
        || req.window_id.is_some()
        || app_hint.is_some()
        || req
            .window_title
            .as_deref()
            .is_some_and(|t| !t.trim().is_empty())
    {
        Some(
            resolve_target_window(
                req.pid,
                req.window_id,
                app_hint,
                req.window_title.as_deref(),
                false,
                session,
            )
            .await?,
        )
    } else {
        None
    };

    if let Some((pid, _)) = resolved_window {
        guard_resolved_process(config, pid)?;
    }

    // The driver's run_script schema accepts no top-level pid/window_id.
    // Bind only validated numeric IDs, never interpolated UI text or app names.
    let program = match resolved_window {
        Some((pid, wid)) => format!(
            "const wiseTarget = Object.freeze({{pid:{pid},windowId:{wid}}});\nreturn await (async () => {{\n{script}\n}})();"
        ),
        None => script.to_owned(),
    };
    let timeout_ms = req.timeout_ms.unwrap_or(20_000).clamp(1_000, 45_000);
    let mut args = Map::new();
    args.insert("script".to_string(), Value::String(program));
    args.insert("timeout_ms".to_string(), json!(timeout_ms));

    let res = call_cua_tool_with_session(
        "run_script",
        &Value::Object(args),
        session,
        CUA_SCRIPT_TIMEOUT_SECS,
    )
    .await;

    let elapsed_ms = started.elapsed().as_millis() as i64;
    if config.record_trajectories {
        let bundle = if !req.app_bundle_id.trim().is_empty() {
            req.app_bundle_id.trim().to_string()
        } else {
            req.app.clone().unwrap_or_default()
        };
        let goal = if req.goal.trim().is_empty() {
            "run_script".to_string()
        } else {
            req.goal.trim().to_string()
        };
        let _ = insert_trajectory(
            db,
            &bundle,
            "R3-SCRIPT",
            &goal,
            1,
            res.is_ok(),
            elapsed_ms,
            &json!([{ "action": "run_script", "script": script }]).to_string(),
            res.as_ref().err().map(String::as_str),
        );
    }

    let mut out = res?;
    if let Some(obj) = out.as_object_mut() {
        obj.entry("durationMs".to_string())
            .or_insert_with(|| json!(elapsed_ms));
        if let Some((pid, wid)) = resolved_window {
            obj.entry("resolvedPid".to_string()).or_insert_with(|| json!(pid));
            obj.entry("resolvedWindowId".to_string())
                .or_insert_with(|| json!(wid));
        }
    }
    Ok(out)
}

/// Removes bulky base64 screenshot fields when the caller only needs the lightweight AX tree / visual regions.
pub fn strip_screenshot_payload(mut value: Value) -> Value {
    if let Some(obj) = value.as_object_mut() {
        obj.remove("screenshot");
        obj.remove("image");
        obj.remove("image_base64");
        obj.remove("screenshot_base64");
        if let Some(sc) = obj.get_mut("structuredContent").and_then(Value::as_object_mut) {
            sc.remove("screenshot");
            sc.remove("image");
            sc.remove("image_base64");
            sc.remove("screenshot_base64");
        }
    }
    value
}

fn normalize_volatile_token_prefix(s: &str) -> String {
    // Replace ephemeral snapshot prefixes like `s0000003c:14` -> `snap:14` so unchanged UI hashes identically.
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b's' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_hexdigit() {
                j += 1;
            }
            if j - (i + 1) >= 4 && j < bytes.len() && bytes[j] == b':' {
                out.push_str("snap:");
                i = j + 1;
                continue;
            }
        }
        if let Some(ch) = s[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn strip_volatile_state_fields(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for key in [
                "screenshot",
                "image",
                "image_base64",
                "screenshot_base64",
                "snapshot_id",
                "since",
                "invalidated_snapshot_ids",
                "capture_id",
                "timestamp",
                "captured_at",
                "duration_ms",
                "elapsed_ms",
                "revision",
                "sequence",
            ] {
                map.remove(key);
            }
            if map.get("since_status").and_then(Value::as_str) == Some("no_change") {
                // Human-readable diff embeds changing snapshot IDs twice.
                map.remove("tree_diff");
            }
            for v in map.values_mut() {
                strip_volatile_state_fields(v);
            }
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                strip_volatile_state_fields(item);
            }
        }
        Value::String(s) => {
            if s.contains(':') && s.contains('s') {
                *s = normalize_volatile_token_prefix(s);
            }
        }
        _ => {}
    }
}

pub fn fingerprint_state(value: &Value) -> String {
    let mut stripped = strip_screenshot_payload(value.clone());
    strip_volatile_state_fields(&mut stripped);
    let serialized = serde_json::to_string(&stripped).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(serialized.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// Decodes exact pixel `(width, height)` directly from PNG IHDR or JPEG SOF markers so OCR / VLM
/// normalized bboxes always project into the exact screenshot pixel coordinate space of `capture_id`.
pub fn decode_image_dimensions_from_base64(raw_b64: &str) -> Option<(u32, u32)> {
    let trimmed = raw_b64.trim();
    let cleaned = match trimmed.find("base64,") {
        Some(idx) => trimmed[idx + "base64,".len()..].trim(),
        None => trimmed,
    };
    if cleaned.is_empty() {
        return None;
    }
    // IHDR fits in the first 32 base64 characters even for multi-MB Retina captures.
    if let Some(header) = cleaned.get(..32).filter(|v| v.starts_with("iVBORw0K")) {
        let mut bytes = [0u8; 24];
        base64::engine::general_purpose::STANDARD
            .decode_slice(header, &mut bytes)
            .ok()?;
        return decode_image_dimensions_from_bytes(&bytes);
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(cleaned).ok()?;
    decode_image_dimensions_from_bytes(&bytes)
}

pub fn decode_image_dimensions_from_bytes(bytes: &[u8]) -> Option<(u32, u32)> {
    // PNG: 8-byte signature + 4-byte length + "IHDR" + 4-byte width + 4-byte height
    if bytes.len() >= 24
        && bytes[0..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]
        && &bytes[12..16] == b"IHDR"
    {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // JPEG: SOI (0xFF 0xD8), then scan segments until SOF0/SOF1/SOF2/SOF3 (0xC0..=0xC3)
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut i = 2usize;
        while i + 1 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xFF {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            // Standalone markers without length
            if marker == 0xD8 || marker == 0xD9 || (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
                continue;
            }
            if i + 2 > bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > bytes.len() {
                break;
            }
            if matches!(marker, 0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF) && seg_len >= 7 {
                let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            i += seg_len;
        }
    }
    None
}

fn replace_with_valid_capture(snapshot: &mut Value, fresh: Value) {
    if extract_screenshot_and_size(&fresh).is_some() {
        *snapshot = fresh;
    }
}

fn extract_screenshot_and_size(value: &Value) -> Option<(&str, u32, u32)> {
    let root = value.get("structuredContent").unwrap_or(value);
    let b64 = root
        .get("screenshot")
        .or_else(|| root.get("screenshot_base64"))
        .or_else(|| root.get("image_base64"))
        .or_else(|| root.get("image"))
        .or_else(|| value.get("screenshot"))
        .and_then(Value::as_str)?
        .trim();
    if b64.is_empty() || frame_drifted(value) {
        return None;
    }
    if let Some((w, h)) = decode_image_dimensions_from_base64(b64) {
        return Some((b64, w, h));
    }
    // Never project through a guessed display size or logical macOS window bounds.
    let dimension = |key: &str, alias: &str| {
        root.get(key)
            .or_else(|| root.get(alias))?
            .as_u64()?
            .try_into()
            .ok()
            .filter(|v: &u32| *v > 0)
    };
    Some((
        b64,
        dimension("screenshot_width", "image_width")?,
        dimension("screenshot_height", "image_height")?,
    ))
}

pub(super) fn normalize_ocr_label(raw: &str) -> String {
    let label = raw.trim().trim_end_matches(['.', '…', ':', '：', ' ', '\t']);
    let mut normalized = String::with_capacity(label.len());
    for c in label.chars() {
        if c.is_ascii() {
            // char::is_whitespace also includes ASCII vertical tab.
            if !c.is_ascii_whitespace() && c != '\x0b' {
                normalized.push(c.to_ascii_lowercase());
            }
        } else if !c.is_whitespace() {
            normalized.extend(c.to_lowercase());
        }
    }
    normalized
}

/// Candidate retrieval only. Automatic clicks use visual_click_point.
pub fn match_visual_region_center_nth(
    regions_payload: &Value,
    target: &str,
    nth: usize,
) -> Option<(i64, i64, String)> {
    super::visual_match::Index::new(regions_payload).find(target, nth)
}

/// Matches a target label against `parse_visual_regions` output (Apple Vision system OCR / icon regions)
/// and returns `(center_x, center_y, matched_label)` without requiring any local VLM.
#[allow(dead_code)]
pub fn match_visual_region_center(regions_payload: &Value, target: &str) -> Option<(i64, i64, String)> {
    match_visual_region_center_nth(regions_payload, target, 0)
}

pub(super) fn extract_region_center(region: &Value) -> Option<(i64, i64)> {
    let center = &region["center"];
    if let (Some(x), Some(y)) = (
        center["x"].as_f64(),
        center["y"].as_f64(),
    ) {
        return Some((x.round() as i64, y.round() as i64));
    }
    let bounds = region.get("bounds").or_else(|| region.get("frame")).unwrap_or(region);
    let x = bounds.get("x").and_then(Value::as_f64)?;
    let y = bounds.get("y").and_then(Value::as_f64)?;
    let w = bounds.get("width").and_then(Value::as_f64).unwrap_or(0.0);
    let h = bounds.get("height").and_then(Value::as_f64).unwrap_or(0.0);
    Some(((x + w * 0.5).round() as i64, (y + h * 0.5).round() as i64))
}

// Fuzzy matching is useful for suggesting candidates, but an automatic click
// needs a complete label. In particular 保存 must not match 不保存.
fn visual_click_point(
    regions: &Value,
    target: &str,
    nth: Option<usize>,
    width: u32,
    height: u32,
) -> Result<Option<(i64, i64, String)>, String> {
    if regions["truncated"] == true {
        return Err("识别结果不完整，无法确认同名目标，请先缩小定位范围。".into());
    }
    let needle = normalize_ocr_label(target);
    if needle.is_empty() {
        return Err("视觉点击目标不能为空".to_owned());
    }
    let Some(rows) = regions
        .get("regions")
        .or_else(|| regions.pointer("/structuredContent/regions"))
        .unwrap_or(regions)
        .as_array()
    else {
        return Ok(None);
    };
    let mut hits = Vec::new();
    for row in rows {
        let Some(label) = row
            .get("text")
            .or_else(|| row.get("label"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        if normalize_ocr_label(label) != needle {
            continue;
        }
        let Some((x, y)) = extract_region_center(row) else {
            continue;
        };
        if !(0..i64::from(width)).contains(&x) || !(0..i64::from(height)).contains(&y) {
            return Err("视觉定位超出截图边界，请重新检查窗口".to_owned());
        }
        hits.push((x, y, label, row.get("confidence").and_then(Value::as_f64)));
    }
    if hits.len() > 1 && nth.is_none() {
        return Err(format!(
            "发现 {} 个同名目标「{target}」，请检查画面并指定 nth（从 0 开始）",
            hits.len()
        ));
    }
    hits.sort_by_key(|(x, y, _, _)| (*y / 12, *x));
    let Some(&(x, y, label, confidence)) = hits.get(nth.unwrap_or(0)) else {
        return Ok(None);
    };
    if confidence.is_some_and(|c| c < 0.5) {
        return Err("视觉目标置信度不足，请放大核对后再操作".to_owned());
    }
    Ok(Some((x, y, label.to_owned())))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocateManyRequest {
    pub targets: Vec<String>,
    pub pid: Option<i64>,
    #[serde(alias = "window_id")]
    pub window_id: Option<i64>,
    pub app: Option<String>,
    #[serde(alias = "window_title")]
    pub window_title: Option<String>,
    #[serde(default, alias = "use_local_model")]
    pub use_local_model: bool,
    #[serde(default, alias = "include_screenshot")]
    pub include_screenshot: bool,
}

/// One immutable observation per call. Never feed its candidates to an
/// automatic click or mix coordinates from separately captured windows.
pub async fn desktop_locate_many(
    config: &ComputerUseConfig,
    req: &LocateManyRequest,
    session: Option<&str>,
) -> Result<Value, String> {
    if !(1..=32).contains(&req.targets.len())
        || req
            .targets
            .iter()
            .any(|s| s.trim().is_empty() || s.chars().count() > 512 || s.contains('\0'))
    {
        return Err("请提供 1 到 32 个非空定位目标，每项最多 512 个字符。".into());
    }
    if req.use_local_model {
        if req.targets.len() > 6 {
            return Err("本机模型每次最多定位 6 个目标。".into());
        }
        super::grounding::local_batch_endpoint(&config.grounding)?;
    }
    #[cfg(test)]
    let timing = Instant::now();
    #[cfg(target_os = "macos")]
    if let Some(name) = req.targets.iter().find_map(|q| super::symbols::symbol_name(q)) {
        super::symbols::prime(name);
    }
    let mut local = config.clone();
    local.auto_visual_regions_on_empty_ax = false;
    let snap = desktop_inspect(
        &local,
        &InspectRequest {
            pid: req.pid,
            window_id: req.window_id,
            app: req.app.clone(),
            window_title: req.window_title.clone(),
            include_screenshot: true,
            include_accessibility_tree: Some(true),
            tree_format: Some("elements".into()),
            max_elements: Some(super::semantic_point::LIMIT as u32),
            session: session.map(str::to_owned),
            ..Default::default()
        },
    )
    .await?;
    let cid = extract_capture_id(&snap).ok_or("当前窗口缺少截图标识，请重新检查窗口。")?;
    let (pixels, width, height) =
        extract_screenshot_and_size(&snap).ok_or("未取得有效截图及像素尺寸，请重新检查窗口。")?;
    let frame = FrameBuffer::from_base64(pixels, width, height)?;
    #[cfg(target_os = "macos")]
    if let (Some(pid), Some(wid)) = (
        snap["resolvedPid"].as_i64(),
        snap["resolvedWindowId"].as_i64(),
    ) {
        if let Some(dhash) = frame.dhash64_cached() {
            update_window_visual_dhash(session, pid, wid, dhash);
        }
    }
    let controls = super::semantic_point::Controls::new(&snap, width, height);
    let mut results: Vec<_> = req.targets.iter().map(|s| controls.resolve(s)).collect();
    #[cfg(test)]
    let screenshot_time = timing.elapsed();
    let pending: Vec<_> = results
        .iter()
        .enumerate()
        .filter_map(|(i, slot)| matches!(slot, Ok(None)).then_some(i))
        .collect();
    let unresolved: Vec<_> = pending.iter().map(|&i| req.targets[i].as_str()).collect();
    // Start OCR immediately only if at least one target cannot be a glyph.
    // Icon-only batches can still finish without ever initializing Vision.
    let text_targets: Vec<_> = unresolved.iter().copied()
        .filter(|q| !q.trim().starts_with("symbol:")).collect();
    let recognize = || locate_text_frame(std::sync::Arc::clone(&frame), &text_targets);
    // The live AX read and shape search share no data. Keep their indices
    // in the same compact order and let exclusion win over a shape hit.
    let check_disabled = async {
        #[cfg(target_os = "macos")]
        if config.native_ax_actions {
            if let (Some(pid), Some(wid)) = (snap["resolvedPid"].as_i64(), snap["resolvedWindowId"].as_i64()) {
                return super::native_ax::excluded((pid, wid), &unresolved).await;
            }
        }
        0u32
    };
    let filtered_ocr = async {
        let blocked = check_disabled.await;
        let has_text = !req.use_local_model && unresolved.iter().enumerate().any(|(slot, text)| {
            blocked & (1u32 << slot) == 0 && !text.trim().starts_with("symbol:")
                && super::symbols::symbol_name(text).is_none()
        });
        let regions = if has_text { Some(recognize().await) } else { None };
        (blocked, regions)
    };
    let ((blocked, early_ocr), shapes) = tokio::join!(
        filtered_ocr,
        super::symbols::locate_frame(std::sync::Arc::clone(&frame), &unresolved),
    );
    #[cfg(test)]
    if std::env::var_os("WISE_CU_PROFILE").is_some() {
        println!("locate_many snapshot={screenshot_time:?}, matching={:?}", timing.elapsed()-screenshot_time);
    }
    for (slot, (i, icon)) in pending.into_iter().zip(shapes).enumerate() {
        results[i] = if blocked & (1u32 << slot) != 0 {
            Err("原生控件已禁用、受保护或被对话框遮挡。")
        } else {
            Ok(icon)
        };
    }
    let mut ocr_failed = false;
    let remaining: Vec<_> = results
        .iter()
        .zip(&req.targets)
        .enumerate()
        .filter_map(|(i, (point, text))| {
            (matches!(point, Ok(None)) && !text.trim().starts_with("symbol:")).then_some(i)
        })
        .collect();
    let needs_ocr = !req.use_local_model && !remaining.is_empty();
    let model_requested = req.use_local_model && !remaining.is_empty();
    if model_requested {
        let queries: Vec<_> = remaining.iter().map(|&i| req.targets[i].as_str()).collect();
        let points = super::grounding::locate_local_batch(
            &config.grounding,
            pixels,
            &queries,
            width,
            height,
        )
        .await?;
        for (index, point) in remaining.iter().zip(points) {
            results[*index] = Ok(point);
        }
    }
    if needs_ocr {
        let regions = match early_ocr {
            Some(regions) => regions,
            None => recognize().await,
        };
        if let Ok(regions) = regions {
            let index = super::visual_match::Proposals::new(&regions);
            let queries: Vec<_> = remaining.iter().map(|&i| req.targets[i].as_str()).collect();
            let points = index
                .locate_frame(std::sync::Arc::clone(&frame), &queries)
                .await;
            for (i, point) in remaining.into_iter().zip(points) {
                if let Some((x, y, text, engine)) = point {
                    if (0..i64::from(width)).contains(&x) && (0..i64::from(height)).contains(&y) {
                        results[i] = Ok(Some(json!({"x":x, "y":y, "matchedText":text,
                            "engine":engine, "requiresVerification":true})));
                    }
                }
            }
        } else {
            ocr_failed = true;
        }
    }
    let count = results.iter().filter(|p| matches!(p, Ok(Some(_)))).count();
    let entries: Vec<_> = req
        .targets
        .iter()
        .zip(results)
        .map(|(target, result)| match result {
            Ok(point) => json!({"target":target,"candidate":point}),
            Err(reason) => json!({"target":target,"candidate":null,"reason":reason}),
        })
        .collect();
    let mut out = json!({
        "captureId":cid, "imageWidth":width, "imageHeight":height,
        "resolvedPid":snap["resolvedPid"], "resolvedWindowId":snap["resolvedWindowId"],
        "ocrRequested":needs_ocr, "ocrFailed":ocr_failed, "modelRequested":model_requested, "matchedCount":count, "results":entries,
        "requiresVerification":true
    });
    if req.include_screenshot {
        out["screenshot"] = Value::String(pixels.to_owned());
    }
    Ok(out)
}

pub async fn locate_visual_in_window(
    config: &ComputerUseConfig,
    pid: Option<i64>,
    window_id: Option<i64>,
    app: Option<&str>,
    window_title: Option<&str>,
    target: &str,
    nth: Option<usize>,
    session: Option<&str>,
    include_screenshot: bool,
) -> Result<Value, String> {
    locate_visual_target(
        config,
        pid,
        window_id,
        app,
        window_title,
        target,
        nth,
        session,
        VisualPurpose::Locate { include_screenshot },
    )
    .await
}

#[derive(Clone, Copy)]
enum VisualPurpose {
    Locate { include_screenshot: bool },
    Click,
}

async fn locate_visual_target(
    config: &ComputerUseConfig,
    pid: Option<i64>,
    window_id: Option<i64>,
    app: Option<&str>,
    window_title: Option<&str>,
    target: &str,
    nth: Option<usize>,
    session: Option<&str>,
    purpose: VisualPurpose,
) -> Result<Value, String> {
    let for_click = matches!(purpose, VisualPurpose::Click);
    guard_protected_app(config, app, None)?;
    let (resolved_pid, resolved_wid) =
        resolve_target_window(pid, window_id, app, window_title, false, session).await?;
    let match_index = nth.unwrap_or(0);

    let simple_label = target.split_whitespace().count() <= 3 && target.chars().count() <= 24;
    // In a locate request use AX and pixels from one capture. Explicit
    // visual_click still requires the existing visual match and safety checks.
    let hint = super::visual_match::label_hint(target);
    let use_ax = nth.is_none() && (simple_label ||
        (hint != target && hint.split_whitespace().count() <= 5 && hint.chars().count() <= 64));
    #[cfg(target_os = "macos")]
    if !for_click && nth.is_none() {
        if let Some(name) = super::symbols::symbol_name(target) {
            super::symbols::prime(name);
        }
    }
    let mut capture_config = config.clone();
    capture_config.auto_visual_regions_on_empty_ax = false;
    // Always bind the result to a fresh frame, even on a recognition cache
    // hit. If a label is explicit, try local recognition before a model round trip.
    let snap = desktop_inspect(
        &capture_config,
        &InspectRequest {
            pid: Some(resolved_pid),
            window_id: Some(resolved_wid),
            include_screenshot: true,
            include_accessibility_tree: Some(use_ax),
            tree_format: use_ax.then(|| "elements".into()),
            max_elements: use_ax.then_some(super::semantic_point::LIMIT as u32),
            session: session.map(str::to_owned),
            ..Default::default()
        },
    ).await?;
    let cid = extract_capture_id(&snap);
    let (img_b64, width, height) = extract_screenshot_and_size(&snap)
        .ok_or_else(|| "未取得有效截图及像素尺寸，请重新检查窗口。".to_owned())?;
    if for_click && cid.is_none() {
        return Err("视觉点击缺少 capture_id，请重新截图。".to_owned());
    }
    // The caller can verify the exact frame used by either locator without
    // recapturing a window that may have moved. No pixels by default.
    let reply = |mut value: Value| {
        if matches!(purpose, VisualPurpose::Locate { include_screenshot: true }) {
            value["screenshot"] = Value::String(img_b64.to_owned());
        }
        Ok(value)
    };
    let local_only = config.grounding.provider == GroundingProvider::Disabled;
    let check_excluded = use_ax && cid.is_some();
    let mut needs_excluded_check = false;
    if check_excluded {
        let controls = super::semantic_point::Controls::new(&snap, width, height);
        let point = if for_click { controls.literal(target) } else { controls.resolve(target) }?;
        if let Some(mut point) = point {
            if !for_click {
                point["captureId"] = json!(cid);
                point["resolvedPid"] = json!(resolved_pid);
                point["resolvedWindowId"] = json!(resolved_wid);
                return reply(point);
            }
        } else {
            needs_excluded_check = true;
        }
    }
    let try_symbol = !for_click && nth.is_none() && cid.is_some();
    let has_symbol_alias = try_symbol && super::symbols::symbol_name(target).is_some();
    let proposals = !for_click && local_only && nth.is_none();
    let will_run_local_ocr =
        (local_only || (config.auto_visual_regions_on_empty_ax && simple_label))
            && !target.trim().starts_with("symbol:");
    let shared_frame = if has_symbol_alias || will_run_local_ocr {
        Some(FrameBuffer::from_base64(img_b64, width, height)?)
    } else {
        None
    };
    #[cfg(target_os = "macos")]
    if let Some(ref frame) = shared_frame {
        if let Some(dhash) = frame.dhash64_cached() {
            update_window_visual_dhash(session, resolved_pid, resolved_wid, dhash);
        }
    }
    let run_excluded = async {
        #[cfg(target_os = "macos")]
        if needs_excluded_check && config.native_ax_actions {
            return super::native_ax::excluded((resolved_pid, resolved_wid), &[target]).await != 0;
        }
        false
    };

    // Overlap the bounded live AX exclusion check with local symbol matching or OCR
    // (mirroring desktop_locate_many), while still rejecting excluded controls first.
    let mut precomputed_ocr: Option<Result<Value, String>> = None;
    let mut symbol_hit: Option<Value> = None;
    let target_slice = [target];
    if has_symbol_alias {
        let frame = std::sync::Arc::clone(shared_frame.as_ref().unwrap());
        let (excluded, mut points) = tokio::join!(
            run_excluded,
            super::symbols::locate_frame(frame, &target_slice),
        );
        if excluded {
            return Err("原生控件已禁用、受保护或被对话框遮挡。".into());
        }
        symbol_hit = points.pop().flatten();
    } else if will_run_local_ocr {
        let frame = std::sync::Arc::clone(shared_frame.as_ref().unwrap());
        let ocr_fut = async {
            if proposals {
                locate_text_frame(frame, &target_slice).await
            } else {
                recognize_frame(frame, 1024, if for_click { 0.0 } else { 0.25 }).await
            }
        };
        let (excluded, ocr_res) = tokio::join!(run_excluded, ocr_fut);
        if excluded {
            return Err("原生控件已禁用、受保护或被对话框遮挡。".into());
        }
        precomputed_ocr = Some(ocr_res);
    } else if run_excluded.await {
        return Err("原生控件已禁用、受保护或被对话框遮挡。".into());
    }

    // Never send a shape prediction through visual_click. If multiple
    // symbols fit, return no match and let the caller inspect the frame.
    if try_symbol {
        if let Some(mut point) = symbol_hit {
            point["captureId"] = json!(cid);
            point["resolvedPid"] = json!(resolved_pid);
            point["resolvedWindowId"] = json!(resolved_wid);
            return reply(point);
        }
        if target.trim().starts_with("symbol:") {
            return Err("未定位到唯一可信的系统图标，请检查截图或缩小范围。".into());
        }
    }
    let choose = |regions: &Value| {
        if for_click || !local_only {
            visual_click_point(regions, target, nth, width, height)
        } else {
            Ok(match_visual_region_center_nth(regions, target, match_index))
        }
    };
    if will_run_local_ocr {
        let frame = shared_frame.as_ref().unwrap();
        let regions = match precomputed_ocr {
            Some(res) => res,
            None if proposals => {
                locate_text_frame(std::sync::Arc::clone(frame), &[target]).await
            }
            None => {
                recognize_frame(
                    std::sync::Arc::clone(frame),
                    1024,
                    if for_click { 0.0 } else { 0.25 },
                )
                .await
            }
        };
        if let Ok(regions) = regions {
            let found = if proposals {
                super::visual_match::Proposals::new(&regions)
                    .locate_frame(std::sync::Arc::clone(frame), &[target])
                    .await
                    .pop()
                    .flatten()
            } else {
                choose(&regions)?.map(|(x, y, text)| (x, y, text, &regions["engine"]))
            };
            if let Some((x, y, matched, engine)) = found {
                return reply(json!({
                    "x": x,
                    "y": y,
                    "imageWidth": width,
                    "imageHeight": height,
                    "matchedText": matched,
                    "captureId": cid,
                    "resolvedPid": resolved_pid,
                    "resolvedWindowId": resolved_wid,
                    "engine": engine,
                    "requiresVerification": !for_click && (engine == "apple_vision_preview" || engine == "apple_vision_latin"
                        || engine == "control_geometry"
                        || (proposals && (engine == "tesseract_local" || engine == "tesseract_han"))
                        || !matches!(
                            visual_click_point(&regions, target, nth, width, height),
                            Ok(Some((px, py, _))) if (px, py) == (x, y)
                        )),
                }));
            }
        }
    }
    if local_only {
        if !PARSE_VISUAL_REGIONS_UNAVAILABLE.load(Ordering::Relaxed) {
            if let Some(capture_id) = cid {
                match call_cua_tool_with_session(
                    "parse_visual_regions",
                    &json!({
                        "capture_id": capture_id,
                        "options": { "max_regions": 120, "min_confidence": 0.25 }
                    }),
                    session,
                    CUA_CALL_TIMEOUT_SECS,
                )
                .await
                {
                    Ok(regions) => {
                        if let Some((x, y, matched)) = choose(&regions)? {
                            return reply(json!({
                                "x": x,
                                "y": y,
                                "matchedText": matched,
                                "captureId": capture_id,
                                "resolvedPid": resolved_pid,
                                "resolvedWindowId": resolved_wid,
                                "engine": "cua_parse_visual_regions",
                                "requiresVerification": !for_click,
                            }));
                        }
                    }
                    Err(err) if looks_like_perception_not_installed(&err) => {
                        PARSE_VISUAL_REGIONS_UNAVAILABLE.store(true, Ordering::Relaxed);
                    }
                    Err(_) => {}
                }
            }
        }
        return Err(format!(
            "原生 Apple Vision OCR 未匹配到 `{target}`，请使用 desktop_inspect(includeScreenshot=true) 或 desktop_zoom 由当前主模型直接读取窗口画面定位。"
        ));
    }

    let indexed_target = nth.map(|n| {
        format!(
            "{target} (match number {} in reading order)",
            n.saturating_add(1)
        )
    });
    let query = indexed_target.as_deref().unwrap_or(target);
    let point = if for_click {
        super::grounding::locate_for_click(&config.grounding, img_b64, query, width, height).await?
    } else {
        locate_element_visual(&config.grounding, img_b64, query, width, height).await?
    };
    reply(json!({
        "requiresVerification": point.requires_verification,
        "x": point.x,
        "y": point.y,
        "width": width,
        "height": height,
        "captureId": cid,
        "resolvedPid": resolved_pid,
        "resolvedWindowId": resolved_wid,
        "model": point.model,
        "rawResponse": point.raw_response,
    }))
}

/// Converts either explicit `(direction, amount)` or legacy `(dx, dy)` into `cua-driver scroll`'s strict schema.
pub fn normalize_scroll_params(
    direction: Option<&str>,
    amount: Option<i64>,
    dx: Option<i64>,
    dy: Option<i64>,
) -> (String, i64) {
    if let Some(dir) = direction
        .map(str::trim)
        .filter(|s| matches!(*s, "up" | "down" | "left" | "right"))
    {
        let notches = amount.unwrap_or(3).clamp(1, 50);
        return (dir.to_string(), notches);
    }
    let rx = dx.unwrap_or(0);
    let ry = dy.unwrap_or(0);
    if ry.saturating_abs() >= rx.saturating_abs() {
        let dir = if ry < 0 { "up" } else { "down" };
        let notches = if ry == 0 {
            amount.unwrap_or(3)
        } else if ry.saturating_abs() > 50 {
            (ry.saturating_abs() / 80).max(1)
        } else {
            ry.saturating_abs()
        };
        (dir.to_string(), notches.clamp(1, 50))
    } else {
        let dir = if rx < 0 { "left" } else { "right" };
        let notches = if rx.saturating_abs() > 50 {
            (rx.saturating_abs() / 80).max(1)
        } else {
            rx.saturating_abs()
        };
        (dir.to_string(), notches.clamp(1, 50))
    }
}

fn can_compile_into_run_steps(step: &BatchStep) -> bool {
    !matches!(
        step,
        BatchStep::SetChecked(_)
            | BatchStep::ScrollTo(_)
            | BatchStep::InvokeMenu { .. }
            | BatchStep::Sleep { .. }
            | BatchStep::VisualClick { .. }
            | BatchStep::Paste { .. }
    )
}

fn apply_semantic_or_token_target(
    args: &mut Map<String, Value>,
    element_token: &Option<String>,
    role: &Option<String>,
    name: &Option<String>,
    nth: &Option<u32>,
    x: Option<i64>,
    y: Option<i64>,
) -> Result<(), String> {
    if let Some(tok) = element_token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        args.insert("element_token".to_string(), json!(tok));
        return Ok(());
    }
    if role.as_deref().is_some_and(|s| !s.trim().is_empty())
        || name.as_deref().is_some_and(|s| !s.trim().is_empty())
    {
        if let Some(r) = role.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            args.insert("role".to_string(), json!(r));
        }
        if let Some(n) = name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            args.insert("name".to_string(), json!(n));
        }
        if let Some(idx) = nth {
            args.insert("nth".to_string(), json!(idx));
        }
        return Ok(());
    }
    if let (Some(px), Some(py)) = (x, y) {
        args.insert("x".to_string(), json!(px));
        args.insert("y".to_string(), json!(py));
        return Ok(());
    }
    Err("步骤缺少定位目标：请提供 elementToken、(role + name) 或 (x, y)".to_string())
}

// Tools without a native capture_id parameter still have to use the
// caller's current window and session, never silently substitute another frame.
fn validate_current_capture(explicit: Option<&str>, cached: Option<&str>) -> Result<(), String> {
    if let Some(id) = explicit.map(str::trim).filter(|id| !id.is_empty()) {
        if Some(id) != cached {
            return Err("来源截图不是该窗口当前截图，请重新截图定位。".to_owned());
        }
    }
    Ok(())
}

fn attach_pixel_coord_context(
    args: &mut Map<String, Value>,
    from_zoom: bool,
    explicit_capture_id: Option<&str>,
    cached_capture_id: Option<&str>,
) {
    let uses_raw_xy = (args.contains_key("x") && args.contains_key("y"))
        || (args.contains_key("from_x") && args.contains_key("from_y"));
    if !uses_raw_xy {
        return;
    }
    if from_zoom {
        args.insert("from_zoom".to_string(), json!(true));
        return;
    }
    if let Some(cid) = explicit_capture_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(cached_capture_id)
    {
        args.insert("capture_id".to_string(), json!(cid));
    }
}

// Use the same frame for coordinate validation and motion timing. A Retina
// screenshot, a downsampled screenshot and a zoom can represent the same
// physical gesture using very different numbers of pixels.
fn drag_distance(
    from: [f64; 2],
    to: [f64; 2],
    size: Option<CaptureSize>,
    zoom: Option<ZoomProjection>,
    from_zoom: bool,
) -> Result<f64, String> {
    let mut delta = [0.0; 2];
    for axis in 0..2 {
        let span = match (from_zoom, zoom, size) {
            (true, Some(crop), _) => Some(crop.output[axis] as f64),
            (false, _, Some(frame)) => Some(f64::from(frame.image[axis])),
            _ => None,
        };
        for point in [from[axis], to[axis]] {
            if !point.is_finite() || point < 0.0 || span.is_some_and(|limit| point >= limit) {
                return Err("拖拽起点或终点超出当前截图范围，请重新定位。".into());
            }
        }
        let mut distance = to[axis] - from[axis];
        if let (Some(frame), Some(span)) = (size, span) {
            let image = f64::from(frame.image[axis]);
            let extent = zoom.filter(|_| from_zoom).map_or(image, |crop| crop.extent[axis]);
            distance *= extent / span * (frame.logical[axis] / image);
        }
        delta[axis] = distance;
    }
    Ok(delta[0].hypot(delta[1]))
}

/// Compiles a slice of `BatchStep`s into a single native `cua-driver run_steps` JSON payload.
/// Returns `(payload_value, source_step_indices_for_each_emitted_run_step)`.
pub fn compile_run_steps_segment(
    req: &BatchActionRequest,
    resolved_window: Option<(i64, i64)>,
    segment: &[(usize, &BatchStep)],
    config: &ComputerUseConfig,
    include_observe: bool,
) -> Result<(Value, Vec<(usize, String)>), String> {
    let mut out_steps: Vec<Value> = Vec::with_capacity(segment.len() + 2);
    let mut mapping: Vec<(usize, String)> = Vec::with_capacity(segment.len() + 2);
    let (cached_cid, frame_size, cached_zoom, invalid_frame) = resolved_window
        .and_then(|(pid, wid)| {
            let mut cache = window_cache();
            let state = cache.get(&(effective_session(req.session.as_deref()), pid, wid))?;
            Some((state.capture_id.clone(), state.capture_size, state.zoom, state.geometry_invalid))
        })
        .unwrap_or_default();

    for &(orig_idx, step) in segment {
        if invalid_frame && pixel_source(step).is_some() {
            return Err(FRAME_DRIFT.into());
        }
        let label = step_action_label(step).to_string();
        match step {
            BatchStep::Click {
                element_token,
                role,
                name,
                nth,
                x,
                y,
                from_zoom,
                capture_id,
                button,
                clicks,
                ax_action,
                timeout_ms,
                fallback_visual_target,
                modifiers,
                delivery_mode,
                ..
            } => {
                let is_right = button
                    .as_deref()
                    .is_some_and(|b| b.eq_ignore_ascii_case("right"));
                let is_double = clicks.unwrap_or(1) == 2 && !is_right;

                let mut args = Map::new();
                apply_semantic_or_token_target(&mut args, element_token, role, name, nth, *x, *y)?;
                attach_pixel_coord_context(
                    &mut args,
                    *from_zoom,
                    capture_id.as_deref(),
                    cached_cid.as_deref(),
                );
                if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("delivery_mode".to_string(), json!(dm));
                }

                let pixel_context =
                    args.contains_key("capture_id") || args.contains_key("from_zoom");
                let tool_name = if is_right && !pixel_context {
                    if !modifiers.is_empty() && x.is_some() && y.is_some() {
                        args.insert("modifier".to_string(), json!(modifiers));
                    }
                    "right_click"
                } else if is_double && !pixel_context {
                    "double_click"
                } else {
                    if let Some(btn) = button.as_deref().filter(|s| !s.trim().is_empty()) {
                        args.insert("button".to_string(), json!(btn));
                    }
                    if let Some(cnt) = clicks.filter(|c| *c > 1) {
                        args.insert("count".to_string(), json!(cnt));
                    }
                    if let Some(act) = ax_action.as_deref().filter(|s| !s.trim().is_empty()) {
                        args.insert("action".to_string(), json!(act));
                    }
                    if !modifiers.is_empty() {
                        args.insert("modifier".to_string(), json!(modifiers));
                    }
                    "click"
                };

                let semantic = args.contains_key("name") || args.contains_key("role");
                let mut emitted = json!({ "tool": tool_name, "args": Value::Object(args) });
                if semantic {
                    let fast_fallback = config.micro_reflection
                        && config.auto_visual_regions_on_empty_ax
                        && fallback_visual_target
                            .as_deref()
                            .is_some_and(|t| !t.trim().is_empty());
                    if let Some(ms) = timeout_ms.or(fast_fallback.then_some(450)) {
                        emitted["timeout_ms"] = json!(ms.min(10_000));
                    }
                }
                out_steps.push(emitted);
                mapping.push((orig_idx, label));
            }
            BatchStep::DoubleClick {
                element_token,
                role,
                name,
                nth,
                x,
                y,
                from_zoom,
                capture_id,
                delivery_mode,
            } => {
                let mut args = Map::new();
                apply_semantic_or_token_target(&mut args, element_token, role, name, nth, *x, *y)?;
                attach_pixel_coord_context(
                    &mut args,
                    *from_zoom,
                    capture_id.as_deref(),
                    cached_cid.as_deref(),
                );
                if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("delivery_mode".to_string(), json!(dm));
                }
                let tool = if args.contains_key("capture_id") || args.contains_key("from_zoom") {
                    args.insert("count".into(), json!(2));
                    "click"
                } else {
                    "double_click"
                };
                out_steps.push(json!({ "tool": tool, "args": Value::Object(args) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::TripleClick {
                element_token,
                role,
                name,
                nth,
                x,
                y,
                from_zoom,
                capture_id,
                delivery_mode,
            } => {
                let mut args = Map::new();
                apply_semantic_or_token_target(&mut args, element_token, role, name, nth, *x, *y)?;
                attach_pixel_coord_context(
                    &mut args,
                    *from_zoom,
                    capture_id.as_deref(),
                    cached_cid.as_deref(),
                );
                args.insert("count".to_string(), json!(3));
                if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("delivery_mode".to_string(), json!(dm));
                }
                out_steps.push(json!({ "tool": "click", "args": Value::Object(args) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::RightClick {
                element_token,
                role,
                name,
                nth,
                x,
                y,
                from_zoom,
                capture_id,
                delivery_mode,
            } => {
                let mut args = Map::new();
                apply_semantic_or_token_target(&mut args, element_token, role, name, nth, *x, *y)?;
                attach_pixel_coord_context(
                    &mut args,
                    *from_zoom,
                    capture_id.as_deref(),
                    cached_cid.as_deref(),
                );
                if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("delivery_mode".to_string(), json!(dm));
                }
                let tool = if args.contains_key("capture_id") || args.contains_key("from_zoom") {
                    args.insert("button".into(), json!("right"));
                    "click"
                } else {
                    "right_click"
                };
                out_steps.push(json!({ "tool": tool, "args": Value::Object(args) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::SetValue {
                value,
                element_token,
                role,
                name,
                nth,
            } => {
                let mut args = Map::new();
                apply_semantic_or_token_target(&mut args, element_token, role, name, nth, None, None)?;
                args.insert("value".to_string(), json!(value));
                out_steps.push(json!({ "tool": "set_value", "args": Value::Object(args) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::Type {
                text,
                element_token,
                role,
                name,
                nth,
                x,
                y,
                from_zoom,
                capture_id,
                submit,
                delivery_mode,
            } => {
                let mut args = Map::new();
                if element_token.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || role.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || name.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || (x.is_some() && y.is_some())
                {
                    apply_semantic_or_token_target(
                        &mut args,
                        element_token,
                        role,
                        name,
                        nth,
                        *x,
                        *y,
                    )?;
                }
                // Native type_text(x, y) focuses and inserts in one background action.
                // A separate pixel click can activate AppKit fields even in background
                // mode. Project exact crops locally and let the driver handle others.
                let coords = args
                    .get("x")
                    .and_then(Value::as_i64)
                    .zip(args.get("y").and_then(Value::as_i64));
                if coords.is_some() {
                    validate_current_capture(capture_id.as_deref(), cached_cid.as_deref())?;
                }
                if let (true, Some((x, y))) = (*from_zoom, coords) {
                    let zoom = resolved_window.and_then(|(p, w)| {
                        let mut cache = window_cache();
                        let state =
                            cache.get(&(effective_session(req.session.as_deref()), p, w))?;
                        (state.capture_id == cached_cid)
                            .then_some(state.zoom)
                            .flatten()
                    });
                    if let Some(projection) = zoom {
                        let (px, py) = projection.project(x, y)?;
                        args.insert("x".into(), json!(px));
                        args.insert("y".into(), json!(py));
                    } else {
                        args.insert("from_zoom".into(), json!(true));
                        if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty())
                        {
                            args.insert("delivery_mode".into(), json!(dm));
                        }
                        out_steps.push(json!({"tool":"click","args":Value::Object(args)}));
                        mapping.push((orig_idx, "type_focus".into()));
                        args = Map::new();
                    }
                }
                args.insert("text".to_string(), json!(text));
                if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("delivery_mode".to_string(), json!(dm));
                }
                out_steps.push(json!({ "tool": "type_text", "args": Value::Object(args) }));
                mapping.push((orig_idx, label.clone()));

                if *submit {
                    let mut press_args = Map::new();
                    press_args.insert("key".to_string(), json!("return"));
                    if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                        press_args.insert("delivery_mode".to_string(), json!(dm));
                    }
                    out_steps.push(json!({ "tool": "press_key", "args": Value::Object(press_args) }));
                    mapping.push((orig_idx, "type_submit".to_string()));
                }
            }
            BatchStep::Press {
                key,
                modifiers,
                element_token,
                x,
                y,
                delivery_mode,
            } => {
                let mut args = Map::new();
                args.insert("key".to_string(), json!(key.to_ascii_lowercase()));
                if !modifiers.is_empty() {
                    args.insert("modifiers".to_string(), json!(modifiers));
                }
                if let Some(tok) = element_token.as_deref().map(str::trim).filter(|s| !s.is_empty())
                {
                    args.insert("element_token".to_string(), json!(tok));
                } else if let (Some(px), Some(py)) = (x, y) {
                    args.insert("x".to_string(), json!(px));
                    args.insert("y".to_string(), json!(py));
                }
                if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("delivery_mode".to_string(), json!(dm));
                }
                out_steps.push(json!({ "tool": "press_key", "args": Value::Object(args) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::Hotkey {
                keys,
                element_token,
                x,
                y,
                delivery_mode,
            } => {
                if keys.len() < 2 {
                    return Err("hotkey 步骤至少需要 2 个按键（例如 [\"cmd\", \"s\"]）".to_string());
                }
                let mut args = Map::new();
                args.insert("keys".to_string(), json!(keys));
                if let Some(tok) = element_token.as_deref().map(str::trim).filter(|s| !s.is_empty())
                {
                    args.insert("element_token".to_string(), json!(tok));
                } else if let (Some(px), Some(py)) = (x, y) {
                    args.insert("x".to_string(), json!(px));
                    args.insert("y".to_string(), json!(py));
                }
                if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("delivery_mode".to_string(), json!(dm));
                }
                out_steps.push(json!({ "tool": "hotkey", "args": Value::Object(args) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::Scroll {
                direction,
                amount,
                by,
                dx,
                dy,
                element_token,
                role,
                name,
                nth,
                x,
                y,
                delivery_mode,
            } => {
                let (dir, notches) =
                    normalize_scroll_params(direction.as_deref(), *amount, *dx, *dy);
                let mut args = Map::new();
                args.insert("direction".to_string(), json!(dir));
                args.insert("amount".to_string(), json!(notches));
                if let Some(gran) = by.as_deref().filter(|s| matches!(*s, "line" | "page")) {
                    args.insert("by".to_string(), json!(gran));
                }
                if element_token.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || role.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || name.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || (x.is_some() && y.is_some())
                {
                    apply_semantic_or_token_target(
                        &mut args,
                        element_token,
                        role,
                        name,
                        nth,
                        *x,
                        *y,
                    )?;
                }
                if let Some(dm) = delivery_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                    args.insert("delivery_mode".to_string(), json!(dm));
                }
                out_steps.push(json!({ "tool": "scroll", "args": Value::Object(args) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
                from_zoom,
                duration_ms,
                capture_id,
                delivery_mode,
            } => {
                let mut args = Map::new();
                args.insert("from_x".to_string(), json!(from_x));
                args.insert("from_y".to_string(), json!(from_y));
                args.insert("to_x".to_string(), json!(to_x));
                args.insert("to_y".to_string(), json!(to_y));
                validate_current_capture(capture_id.as_deref(), cached_cid.as_deref())?;
                let distance = drag_distance(
                    [*from_x, *from_y], [*to_x, *to_y], frame_size, cached_zoom, *from_zoom,
                )?;
                // Keep enough time for the target app to recognize a drag, then
                // sample at roughly 90 Hz. Explicit long-press durations win.
                let duration = duration_ms
                    .unwrap_or_else(|| (145.0 + 0.22 * distance).round().clamp(160.0, 460.0) as u64)
                    .min(10_000);
                let samples = (duration * 90).div_ceil(1000).clamp(1, 200);
                args.insert("duration_ms".to_string(), json!(duration));
                args.insert("steps".to_string(), json!(samples));
                // drag uses the latest window screenshot (or zoom) and rejects
                // capture_id on 0.35. The caller's frame was checked locally.
                if *from_zoom {
                    args.insert("from_zoom".into(), json!(true));
                }
                let dm = delivery_mode
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("background");
                args.insert("delivery_mode".to_string(), json!(dm));
                out_steps.push(json!({ "tool": "drag", "args": Value::Object(args) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::WaitFor {
                text_contains,
                role,
                name,
                gone,
                timeout_ms,
            } => {
                let mut check = Map::new();
                if let Some(t) = text_contains.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    check.insert("text".to_string(), json!(t));
                }
                if let Some(r) = role.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    check.insert("role".to_string(), json!(r));
                }
                if let Some(n) = name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    check.insert("name".to_string(), json!(n));
                }
                if *gone {
                    check.insert("gone".to_string(), json!(true));
                }
                check.insert(
                    "timeout_ms".to_string(),
                    json!((*timeout_ms).clamp(100, 10_000)),
                );
                out_steps.push(json!({ "wait_for": Value::Object(check) }));
                mapping.push((orig_idx, label));
            }
            BatchStep::AssertState {
                text_contains,
                text_not_contains,
                role,
                name,
                value_contains,
                timeout_ms,
            } => {
                let mut checks: Vec<Value> = Vec::new();
                let t_ms = timeout_ms.unwrap_or(2_000).clamp(100, 10_000);
                if text_contains.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || role.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || name.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || value_contains.as_deref().is_some_and(|s| !s.trim().is_empty())
                {
                    let mut c = Map::new();
                    if let Some(t) = text_contains.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        c.insert("text".to_string(), json!(t));
                    }
                    if let Some(r) = role.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        c.insert("role".to_string(), json!(r));
                    }
                    if let Some(n) = name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        c.insert("name".to_string(), json!(n));
                    }
                    if let Some(vc) = value_contains
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        c.insert("value_contains".to_string(), json!(vc));
                    }
                    c.insert("timeout_ms".to_string(), json!(t_ms));
                    checks.push(Value::Object(c));
                }
                if let Some(gone_txt) = text_not_contains
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    checks.push(json!({
                        "text": gone_txt,
                        "gone": true,
                        "timeout_ms": t_ms,
                    }));
                }
                if checks.is_empty() {
                    return Err("assert_state 至少需要提供 textContains / textNotContains / role / name 之一".to_string());
                }
                out_steps.push(json!({ "expect": checks }));
                mapping.push((orig_idx, label));
            }
            BatchStep::SetChecked(_)
            | BatchStep::ScrollTo(_)
            | BatchStep::InvokeMenu { .. }
            | BatchStep::Sleep { .. }
            | BatchStep::VisualClick { .. }
            | BatchStep::Paste { .. } => {
                return Err("内部错误：非 run_steps 步骤不应进入段编译器".to_string());
            }
        }
    }

    // The driver consumes a bound capture atomically. Catch reuse before
    // committing a prefix that is guaranteed to leave the batch half done.
    let mut used = std::collections::HashSet::new();
    for step in &out_steps {
        if let Some(cid) = step.pointer("/args/capture_id").and_then(Value::as_str) {
            if !used.insert(cid) {
                return Err("同一截图只能用于一次绑定点击。请合并为多击，或在下一次点击前重新截图。".into());
            }
        }
    }

    let mut payload = Map::new();
    if let Some((pid, wid)) = resolved_window {
        payload.insert("pid".to_string(), json!(pid));
        payload.insert("window_id".to_string(), json!(wid));
    } else {
        if let Some(pid) = req.pid {
            payload.insert("pid".to_string(), json!(pid));
        }
        if let Some(wid) = req.window_id {
            payload.insert("window_id".to_string(), json!(wid));
        }
        let app_hint = req
            .app
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                let b = req.app_bundle_id.trim();
                if b.is_empty() {
                    None
                } else {
                    Some(b)
                }
            });
        if let Some(app_val) = app_hint {
            payload.insert("app".to_string(), json!(app_val));
        }
        if let Some(win_val) = req.window.as_deref().filter(|s| !s.trim().is_empty()) {
            payload.insert("window".to_string(), json!(win_val));
        }
    }

    let fg_fallback = req
        .foreground_fallback
        .unwrap_or(config.allow_foreground_fallback);
    if fg_fallback {
        payload.insert("foreground_fallback".to_string(), json!(true));
    }
    if let Some(delay) = req.delay_ms {
        payload.insert("delay_ms".to_string(), json!(delay.min(2_000)));
    }
    if include_observe {
        let mut obs = Map::new();
        obs.insert("include_screenshot".to_string(), json!(false));
        if config.incremental_diff_reads {
            obs.insert("since".to_string(), json!("latest"));
        }
        payload.insert("observe".to_string(), Value::Object(obs));
    }
    payload.insert("steps".to_string(), Value::Array(out_steps));

    Ok((Value::Object(payload), mapping))
}

/// Extracts non-fatal delivery quality diagnostics (`unverifiable`, `suspected_noop`, `escalation`, `degraded`)
/// so the Agent immediately knows when Electron/Catalyst/Canvas surfaces need pixel or foreground follow-up.
fn looks_like_foreground_escalation_reason(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    lower.contains("background_unavailable")
        || lower.contains("off_space_or_ax_unresolved")
        || lower.contains("ax_unresolved")
        || lower.contains("off_space")
        || lower.contains("foreground_required")
}

pub fn extract_action_quality_warnings(val: &Value) -> Vec<String> {
    let mut warnings = Vec::new();
    collect_warnings_recursive(val, &mut warnings);
    warnings.dedup();
    warnings
}

fn collect_warnings_recursive(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::Object(map) => {
            if let Some(effect) = map.get("effect").and_then(Value::as_str) {
                if effect == "suspected_noop" {
                    out.push("检测到动作可能未生效（effect=suspected_noop），请核对窗口快照或切换 desktop_zoom + fromZoom:true 像素坐标重试。".to_string());
                } else if effect == "unverifiable" {
                    if let Some(esc) = map.get("escalation") {
                        out.push(format!(
                            "当前表面无法仅凭 AX 回读确认输入（effect=unverifiable），建议升级路径：{esc}"
                        ));
                    }
                }
            }
            for key in ["code", "reason", "error", "message"] {
                if let Some(text) = map.get(key).and_then(Value::as_str) {
                    if looks_like_foreground_escalation_reason(text) {
                        out.push(
                            "后台输入被目标窗口拒绝（off_space_or_ax_unresolved / background_unavailable）：多窗口应用请显式传入 windowId 或 window 标题，并可对该批次传入 foregroundFallback: true（或单步 deliveryMode: \"foreground\"）降级投递。"
                                .to_string(),
                        );
                        break;
                    }
                }
            }
            if map.get("degraded").and_then(Value::as_bool) == Some(true) {
                let reason = map
                    .get("degraded_reason")
                    .and_then(Value::as_str)
                    .unwrap_or("non_ax_surface");
                out.push(format!(
                    "目标窗口 AX 树处于降级状态（{reason}），建议使用 parseVisualRegions 或 desktop_zoom + fromZoom:true 坐标操作。"
                ));
            }
            for v in map.values() {
                collect_warnings_recursive(v, out);
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_warnings_recursive(item, out);
            }
        }
        _ => {}
    }
}

fn parse_run_steps_response(
    raw: &Value,
    mapping: &[(usize, String)],
    elapsed_ms: u64,
) -> (Vec<BatchStepOutcome>, Option<Value>, Option<String>) {
    let root = raw.get("structuredContent").unwrap_or(raw);
    let step_results = root
        .get("steps")
        .or_else(|| root.get("results"))
        .and_then(Value::as_array);

    let observe = root
        .get("observe")
        .or_else(|| root.get("observation"))
        .filter(|v| v.is_object() && v.get("ok") != Some(&Value::Bool(false)))
        .map(|v| v.get("state").unwrap_or(v))
        .filter(|v| v.is_object())
        .cloned()
        .map(strip_screenshot_payload);
    let top_error = root.get("error").filter(|v| !v.is_null()).map(|v| {
        v.as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string())
    });
    let failed = root.get("failed_step").and_then(Value::as_u64);
    let mut outcomes: Vec<BatchStepOutcome> = Vec::with_capacity(mapping.len());
    let mut failure_msg = None;
    let per_step_ms = elapsed_ms / step_results.map_or(mapping.len(), Vec::len).max(1) as u64;
    for (pos, (index, action)) in mapping.iter().enumerate() {
        let item = step_results.and_then(|arr| arr.get(pos));
        let valid = item.is_some_and(|v| {
            v.is_object()
                && v.get("index")
                    .is_none_or(|i| i.as_u64() == Some(pos as u64))
        });
        let ok = valid
            && item.is_some_and(|v| v.get("error").is_none_or(Value::is_null))
            && item.and_then(|v| v.get("ok")).and_then(Value::as_bool) == Some(true)
            && failed != Some(pos as u64);
        let mut detail = item
            .and_then(|v| {
                v.get("error")
                    .filter(|e| !e.is_null())
                    .or_else(|| v.get("message"))
            })
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string())
            });
        if !ok {
            let error = if !valid {
                top_error.clone().unwrap_or_else(|| {
                    format!("第 {} 步缺少有效执行回执，请核对窗口状态", index + 1)
                })
            } else {
                detail
                    .clone()
                    .or_else(|| top_error.clone())
                    .unwrap_or_else(|| format!("第 {} 步执行失败", index + 1))
            };
            detail = Some(error.clone());
            failure_msg = Some(error);
        }
        let duration_ms = item
            .and_then(|v| v.get("duration_ms"))
            .and_then(Value::as_u64)
            .unwrap_or(per_step_ms);
        if action == "type_focus" && ok {
            continue;
        }
        if action == "type_submit" {
            // A failed Return must not count the preceding insertion as a completed
            // source step, nor trigger a second insertion.
            if let Some(prev) = outcomes.last_mut() {
                prev.duration_ms += duration_ms;
                prev.ok = ok;
                if !ok {
                    prev.detail = detail;
                }
            }
        } else {
            outcomes.push(BatchStepOutcome {
                index: *index,
                action: if action == "type_focus" {
                    "type".into()
                } else {
                    action.clone()
                },
                ok,
                duration_ms,
                route_tier: "R3".to_owned(),
                state_changed: None,
                retried_with_visual: false,
                auto_healed: false,
                detail,
            });
        }
        if !ok {
            break;
        }
    }
    if failure_msg.is_none()
        && (root.get("ok") == Some(&Value::Bool(false))
            || failed.is_some()
            || root
                .get("executed")
                .and_then(Value::as_u64)
                .is_some_and(|n| n != mapping.len() as u64)
            || root
                .get("total")
                .and_then(Value::as_u64)
                .is_some_and(|n| n != mapping.len() as u64)
            || top_error.is_some()
            || step_results.is_some_and(|arr| arr.len() != mapping.len()))
    {
        failure_msg = Some(
            top_error.unwrap_or_else(|| "run_steps 批量执行回执不一致，请核对窗口状态".to_owned()),
        );
    }
    (outcomes, observe, failure_msg)
}

/// Only a confirmed failed action can be retried. Diagnostics on successful
/// actions, observed document text, and failures in later checks are not commands.
fn failed_action_hint(
    raw: &Value,
    mapping: &[(usize, String)],
    allow_fg: bool,
) -> Option<HealingHint> {
    let root = raw.get("structuredContent").unwrap_or(raw);
    let steps = root
        .get("steps")
        .or_else(|| root.get("results"))?
        .as_array()?;
    let (pos, step) = steps.iter().enumerate().find(|(_, s)| s["ok"] == false)?;
    if step
        .get("index")
        .is_some_and(|v| v.as_u64() != Some(pos as u64))
        || root
            .get("failed_step")
            .is_some_and(|v| v.as_u64() != Some(pos as u64))
        || steps.len() != pos + 1
        || steps[..pos].iter().enumerate().any(|(i, s)| {
            s["ok"] != true
                || s.get("index").is_some_and(|n| n.as_u64() != Some(i as u64))
                || s.get("error").is_some_and(|e| !e.is_null())
        })
        || matches!(step["phase"].as_str(), Some("wait_for" | "expect"))
        || matches!(
            mapping.get(pos)?.1.as_str(),
            "type_submit" | "wait_for" | "assert_state" | "paste_submit"
        )
    {
        return None;
    }
    detect_healing_hint(Some(step), None, allow_fg)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HealingHint {
    StaleToken,
    EscalatePixel,
    EscalateForeground,
    EscalateVisualOcr,
    EscalatePaste,
}

fn looks_like_ax_target_miss(lower: &str) -> bool {
    lower.contains("not_found")
        || lower.contains("no_match")
        || lower.contains("element_not_found")
        || lower.contains("ax_not_found")
        || lower.contains("no element matching")
        || lower.contains("cannot find element")
}

fn looks_like_ax_value_unsupported(lower: &str) -> bool {
    lower.contains("attribute_not_settable")
        || lower.contains("not_settable")
        || lower.contains("cannot_set_value")
        || lower.contains("axvalue_unsupported")
        || lower.contains("unsupported_action")
}

fn scan_healing_hint_in_value(val: &Value, allow_foreground: bool) -> Option<HealingHint> {
    match val {
        Value::Object(map) => {
            for key in ["code", "reason", "error", "message"] {
                if let Some(text) = map.get(key).and_then(Value::as_str) {
                    let lower = text.to_ascii_lowercase();
                    if lower.contains("stale") || lower.contains("expired_token") {
                        return Some(HealingHint::StaleToken);
                    }
                    if allow_foreground && looks_like_foreground_escalation_reason(&lower) {
                        return Some(HealingHint::EscalateForeground);
                    }
                    if looks_like_ax_value_unsupported(&lower) {
                        return Some(HealingHint::EscalatePaste);
                    }
                    if looks_like_ax_target_miss(&lower) {
                        return Some(HealingHint::EscalateVisualOcr);
                    }
                }
            }
            if let Some(rec) = map
                .get("escalation")
                .and_then(|e| e.get("recommended"))
                .and_then(Value::as_str)
            {
                if rec.eq_ignore_ascii_case("px") {
                    return Some(HealingHint::EscalatePixel);
                }
                if allow_foreground && rec.eq_ignore_ascii_case("foreground") {
                    return Some(HealingHint::EscalateForeground);
                }
            }
            if map.get("effect").and_then(Value::as_str) == Some("suspected_noop") {
                return Some(HealingHint::EscalatePixel);
            }
            for v in map.values() {
                if let Some(found) = scan_healing_hint_in_value(v, allow_foreground) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(arr) => {
            for item in arr {
                if let Some(found) = scan_healing_hint_in_value(item, allow_foreground) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

/// Detects actionable driver-reported recovery signals (`stale` token, `suspected_noop`/pixel escalation,
/// `not_found` -> Apple Vision OCR self-healing, or `foreground` escalation when allowed)
/// for zero-LLM-roundtrip self-healing.
pub fn detect_healing_hint(
    raw: Option<&Value>,
    err: Option<&str>,
    allow_foreground: bool,
) -> Option<HealingHint> {
    if let Some(v) = raw {
        if let Some(hint) = scan_healing_hint_in_value(v, allow_foreground) {
            return Some(hint);
        }
    }
    if let Some(e) = err {
        let lower = e.to_ascii_lowercase();
        if lower.contains("stale") || lower.contains("expired_token") || lower.contains("token_not_found") {
            return Some(HealingHint::StaleToken);
        }
        if allow_foreground && looks_like_foreground_escalation_reason(&lower) {
            return Some(HealingHint::EscalateForeground);
        }
        if looks_like_ax_value_unsupported(&lower) {
            return Some(HealingHint::EscalatePaste);
        }
        if looks_like_ax_target_miss(&lower) {
            return Some(HealingHint::EscalateVisualOcr);
        }
    }
    None
}

/// Returns the `element_token` carried by a `BatchStep`, if any.
pub fn extract_step_element_token(step: &BatchStep) -> Option<&str> {
    let tok = match step {
        BatchStep::Click { element_token, .. }
        | BatchStep::DoubleClick { element_token, .. }
        | BatchStep::TripleClick { element_token, .. }
        | BatchStep::RightClick { element_token, .. }
        | BatchStep::SetValue { element_token, .. }
        | BatchStep::Type { element_token, .. }
        | BatchStep::Paste { element_token, .. }
        | BatchStep::Press { element_token, .. }
        | BatchStep::Hotkey { element_token, .. }
        | BatchStep::Scroll { element_token, .. } => element_token.as_deref(),
        _ => None,
    };
    tok.map(str::trim).filter(|s| !s.is_empty())
}

/// Returns `true` if any step in the batch is a `Paste` that requests clipboard restoration.
pub fn batch_needs_clipboard_backup(steps: &[BatchStep]) -> bool {
    steps.iter().any(|s| {
        matches!(
            s,
            BatchStep::Paste {
                restore_clipboard: true,
                ..
            }
        )
    })
}

/// Extracts an OCR/visual label candidate from a failed AX click step (`fallback_visual_target` first,
/// otherwise the semantic `name` label, or the cached `ElementAnchor::name` for token-only steps)
/// so L3 can self-heal via Apple Vision OCR without an LLM turn.
pub fn extract_visual_fallback_target_with_anchor(
    step: &BatchStep,
    anchor: Option<&ElementAnchor>,
) -> Option<(String, Option<usize>)> {
    match step {
        BatchStep::Click {
            fallback_visual_target,
            name,
            nth,
            ..
        } => {
            let label = fallback_visual_target
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| name.as_deref().map(str::trim).filter(|s| !s.is_empty()))
                .or_else(|| {
                    anchor
                        .and_then(|a| a.name.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })?;
            Some((label.to_string(), nth.map(|n| n as usize)))
        }
        BatchStep::DoubleClick { name, nth, .. }
        | BatchStep::RightClick { name, nth, .. }
        | BatchStep::TripleClick { name, nth, .. }
        | BatchStep::Type { name, nth, .. } => {
            let label = name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    anchor
                        .and_then(|a| a.name.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })?;
            Some((label.to_string(), nth.map(|n| n as usize)))
        }
        _ => None,
    }
}

/// Extracts an OCR/visual label candidate from a failed AX click step (`fallback_visual_target` first,
/// otherwise the semantic `name` label) so L3 can self-heal via Apple Vision OCR without an LLM turn.
#[allow(dead_code)]
pub fn extract_visual_fallback_target(step: &BatchStep) -> Option<(String, Option<usize>)> {
    extract_visual_fallback_target_with_anchor(step, None)
}

/// Rewrites a failed click step to a DPI-safe pixel click using coordinates resolved by Apple Vision OCR.
pub fn build_visual_healed_step(
    step: &BatchStep,
    px: i64,
    py: i64,
    cid: Option<String>,
) -> Option<BatchStep> {
    let mut cloned = step.clone();
    match &mut cloned {
        BatchStep::Click {
            element_token,
            role,
            name,
            x,
            y,
            from_zoom,
            capture_id,
            ..
        }
        | BatchStep::DoubleClick {
            element_token,
            role,
            name,
            x,
            y,
            from_zoom,
            capture_id,
            ..
        }
        | BatchStep::TripleClick {
            element_token,
            role,
            name,
            x,
            y,
            from_zoom,
            capture_id,
            ..
        }
        | BatchStep::RightClick {
            element_token,
            role,
            name,
            x,
            y,
            from_zoom,
            capture_id,
            ..
        }
        | BatchStep::Type {
            element_token,
            role,
            name,
            x,
            y,
            from_zoom,
            capture_id,
            ..
        } => {
            *element_token = None;
            *role = None;
            *name = None;
            *x = Some(px);
            *y = Some(py);
            *from_zoom = false;
            if cid.is_some() {
                *capture_id = cid;
            }
            Some(cloned)
        }
        _ => None,
    }
}

/// Produces a single self-healed variant of a failed step, optionally backfilling semantic
/// `(role, name)` or pixel `(x, y)` coordinates from a cached `ElementAnchor` when the caller
/// originally passed only an ephemeral `elementToken`.
pub fn build_healed_step_with_anchor(
    step: &BatchStep,
    hint: &HealingHint,
    anchor: Option<&ElementAnchor>,
) -> Option<BatchStep> {
    let mut cloned = step.clone();
    match hint {
        HealingHint::StaleToken => match &mut cloned {
            BatchStep::Click { element_token, role, name, x, y, .. }
            | BatchStep::DoubleClick { element_token, role, name, x, y, .. }
            | BatchStep::TripleClick { element_token, role, name, x, y, .. }
            | BatchStep::RightClick { element_token, role, name, x, y, .. }
            | BatchStep::Type { element_token, role, name, x, y, .. }
            | BatchStep::Paste { element_token, role, name, x, y, .. } => {
                if element_token.is_none() {
                    return None;
                }
                let has_semantic = role.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || name.as_deref().is_some_and(|s| !s.trim().is_empty());
                if has_semantic {
                    *element_token = None;
                    return Some(cloned);
                }
                if let Some(a) = anchor {
                    let anchor_has_semantic = a.role.as_deref().is_some_and(|s| !s.trim().is_empty())
                        || a.name.as_deref().is_some_and(|s| !s.trim().is_empty());
                    if anchor_has_semantic {
                        if role.is_none() {
                            *role = a.role.clone();
                        }
                        if name.is_none() {
                            *name = a.name.clone();
                        }
                        *element_token = None;
                        return Some(cloned);
                    }
                    if a.x.is_some() && a.y.is_some() {
                        *x = a.x;
                        *y = a.y;
                        *element_token = None;
                        return Some(cloned);
                    }
                }
                None
            }
            BatchStep::SetValue { element_token, role, name, .. } => {
                if element_token.is_none() {
                    return None;
                }
                let has_semantic = role.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || name.as_deref().is_some_and(|s| !s.trim().is_empty());
                if has_semantic {
                    *element_token = None;
                    return Some(cloned);
                }
                if let Some(a) = anchor {
                    if a.role.as_deref().is_some_and(|s| !s.trim().is_empty())
                        || a.name.as_deref().is_some_and(|s| !s.trim().is_empty())
                    {
                        if role.is_none() {
                            *role = a.role.clone();
                        }
                        if name.is_none() {
                            *name = a.name.clone();
                        }
                        *element_token = None;
                        return Some(cloned);
                    }
                }
                None
            }
            _ => None,
        },
        HealingHint::EscalatePixel => match &mut cloned {
            BatchStep::Click { element_token, role, name, x, y, .. }
            | BatchStep::DoubleClick { element_token, role, name, x, y, .. }
            | BatchStep::TripleClick { element_token, role, name, x, y, .. }
            | BatchStep::RightClick { element_token, role, name, x, y, .. }
            | BatchStep::Type { element_token, role, name, x, y, .. }
            | BatchStep::Paste { element_token, role, name, x, y, .. } => {
                if x.is_some() && y.is_some() && (element_token.is_some() || role.is_some() || name.is_some()) {
                    *element_token = None;
                    *role = None;
                    *name = None;
                    return Some(cloned);
                }
                if let Some(a) = anchor {
                    if a.x.is_some() && a.y.is_some() {
                        *element_token = None;
                        *role = None;
                        *name = None;
                        *x = a.x;
                        *y = a.y;
                        return Some(cloned);
                    }
                }
                None
            }
            _ => None,
        },
        HealingHint::EscalateForeground => match &mut cloned {
            BatchStep::Click { delivery_mode, .. }
            | BatchStep::DoubleClick { delivery_mode, .. }
            | BatchStep::TripleClick { delivery_mode, .. }
            | BatchStep::RightClick { delivery_mode, .. }
            | BatchStep::Type { delivery_mode, .. }
            | BatchStep::Paste { delivery_mode, .. }
            | BatchStep::Press { delivery_mode, .. }
            | BatchStep::Hotkey { delivery_mode, .. }
            | BatchStep::Scroll { delivery_mode, .. }
            | BatchStep::Drag { delivery_mode, .. } => {
                if delivery_mode.as_deref() != Some("foreground") {
                    *delivery_mode = Some("foreground".to_string());
                    Some(cloned)
                } else {
                    None
                }
            }
            _ => None,
        },
        HealingHint::EscalatePaste => match &cloned {
            BatchStep::SetValue {
                element_token,
                role,
                name,
                nth,
                value,
            } if value.is_ascii()
                && value.len() <= 128
                && value.bytes().all(|b| (0x20..=0x7e).contains(&b)) =>
            {
                let (ax_x, ax_y) = anchor.map_or((None, None), |a| (a.x, a.y));
                let has_target = element_token.is_some()
                    || role.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || name.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || (ax_x.is_some() && ax_y.is_some());
                if !has_target {
                    return None;
                }
                Some(BatchStep::Type {
                    text: value.clone(),
                    element_token: element_token.clone(),
                    role: role.clone(),
                    name: name.clone(),
                    nth: *nth,
                    x: ax_x,
                    y: ax_y,
                    from_zoom: false,
                    capture_id: None,
                    submit: false,
                    delivery_mode: None,
                })
            }
            _ => None,
        },
        HealingHint::EscalateVisualOcr => None,
    }
}

/// Produces a single self-healed variant of a failed step (e.g., stripping a stale `elementToken`
/// so `cua-driver` re-resolves via semantic `(role, name)`, dropping down to pixel coordinates,
/// or escalating `delivery_mode` to `foreground` when permitted).
#[allow(dead_code)]
pub fn build_healed_step(step: &BatchStep, hint: &HealingHint) -> Option<BatchStep> {
    build_healed_step_with_anchor(step, hint, None)
}

fn requires_change(step: &BatchStep) -> bool {
    matches!(
        step,
        BatchStep::Click {
            expect_change: true,
            ..
        }
    )
}

// A named lookup can itself create snapshots. Pin the baseline before dispatch
// instead of comparing against "latest", which can refer to the new state.
async fn change_baseline(payload: &Value, session: Option<&str>) -> Result<String, String> {
    if let Some(token) = payload
        .pointer("/steps/0/args/element_token")
        .and_then(Value::as_str)
    {
        // Taking another AX snapshot here would invalidate the token.
        return token
            .split_once(':')
            .filter(|(id, _)| !id.is_empty())
            .map(|(id, _)| id.to_owned())
            .ok_or_else(|| "无法从元素标识获取变化检查的基准快照。".into());
    }
    let snapshot = call_cua_tool_with_session(
        "get_window_state",
        &json!({"pid":payload["pid"],"window_id":payload["window_id"],"include_screenshot":false}),
        session,
        CUA_CALL_TIMEOUT_SECS,
    )
    .await?;
    snapshot["snapshot_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "无法取得变化检查的基准快照，未点击。".into())
}

fn observed_change(state: &Value, baseline: &str) -> Option<bool> {
    if state["since"].as_str() != Some(baseline) {
        return None;
    }
    match state["since_status"].as_str() {
        Some("no_change") => Some(false),
        Some("too_much_changed") => Some(true),
        _ => {
            let counts = &state["diff_counts"];
            Some(
                counts["added"].as_u64()? > 0
                    || counts["changed"].as_u64()? > 0
                    || counts["removed"].as_u64()? > 0,
            )
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn background_request(req: &BatchActionRequest, config: &ComputerUseConfig) -> bool {
    if !config.native_ax_actions
        || req
            .foreground_fallback
            .unwrap_or(config.allow_foreground_fallback)
    {
        return false;
    }
    req.steps.iter().all(|step| match step {
        BatchStep::Click { delivery_mode, .. }
        | BatchStep::DoubleClick { delivery_mode, .. }
        | BatchStep::TripleClick { delivery_mode, .. }
        | BatchStep::RightClick { delivery_mode, .. }
        | BatchStep::Type { delivery_mode, .. }
        | BatchStep::Paste { delivery_mode, .. }
        | BatchStep::Press { delivery_mode, .. }
        | BatchStep::Hotkey { delivery_mode, .. }
        | BatchStep::Scroll { delivery_mode, .. }
        | BatchStep::Drag { delivery_mode, .. } => !delivery_mode
            .as_deref()
            .is_some_and(|m| m.trim().eq_ignore_ascii_case("foreground")),
        _ => true,
    })
}

/// Executes a Code-as-Action batch sequence with native `cua-driver run_steps` compilation,
/// automatic window resolution, Rust-side L3 multi-step self-healing (with snapshot element anchor
/// cache + driver-side target waits + Apple Vision OCR fallback), hoisted clipboard transactions,
/// stuck detection, and S4 telemetry.
pub async fn execute_act_batch(
    db: &WiseDb,
    config: &ComputerUseConfig,
    req: BatchActionRequest,
) -> Result<BatchActionReport, String> {
    if req.steps.is_empty() {
        return Err("steps 不能为空。".to_string());
    }
    if req.steps.len() > MAX_BATCH_STEPS {
        return Err(format!("单次批量动作最多支持 {MAX_BATCH_STEPS} 步。"));
    }
    super::control::check()?;
    guard_batch_safety(config, &req)?;
    validate_pixel_order(&req.steps)?;
    if config.auto_visual_regions_on_empty_ax
        && config.grounding.provider == GroundingProvider::Disabled
        && !matches!(req.steps.first(), Some(BatchStep::VisualClick { .. }))
    {
        warm_local_vision();
    }

    let started = Instant::now();
    let session = req.session.as_deref();
    let app_hint = req
        .app
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let b = req.app_bundle_id.trim();
            if b.is_empty() {
                None
            } else {
                Some(b)
            }
        });

    // Retain driver ownership of mixed coordinate/semantic sequences.
    #[cfg(target_os = "macos")]
    let allow_native = config.native_ax_actions
        && req.delay_ms.unwrap_or(0) == 0
        && !req.steps.iter().any(|step| pixel_source(step).is_some());
    // Overlap read-only system initialization with target resolution.
    #[cfg(target_os = "macos")]
    if allow_native {
        super::native_ax::warm();
    }
    let initial_window = resolve_target_window(
        req.pid,
        req.window_id,
        app_hint,
        req.window.as_deref(),
        false,
        session,
    )
    .await?;
    guard_resolved_process(config, initial_window.0)?;
    for source in req.steps.iter().filter_map(pixel_source) {
        check_frame(session, initial_window, source)?;
    }
    let mut resolved_window = Some(initial_window);
    if config.safety_guard_enabled && !req.confirm_high_risk {
        for (idx, step) in req.steps.iter().enumerate() {
            if let Some(anchor) = extract_step_element_token(step).and_then(|token| {
                lookup_element_anchor(session, initial_window.0, initial_window.1, token)
            }) {
                if let Some(label) = anchor.name {
                    crate::computer_use::safety::guard_click_label(step, &label, idx)?;
                }
            }
        }
    }

    let interruptible = super::control::current().is_some();
    #[cfg(target_os = "macos")]
    let preflight_all = interruptible || allow_native;
    #[cfg(not(target_os = "macos"))]
    let preflight_all = interruptible;
    if preflight_all && req.steps.len() > 1 {
        // Preflight across dispatch boundaries so invalid suffixes and
        // repeated single-use captures cannot commit a partial prefix.
        let refs: Vec<_> = req.steps.iter().enumerate()
            .filter(|(_, step)| can_compile_into_run_steps(step)).collect();
        compile_run_steps_segment(&req, resolved_window, &refs, config, false)?;
    }

    #[cfg(target_os = "macos")]
    if interruptible && background_request(&req, config)
        && req.steps.iter().any(|s| !matches!(s, BatchStep::WaitFor { .. } | BatchStep::AssertState { .. } | BatchStep::Sleep { .. }))
    {
        if let Ok(pid) = i32::try_from(initial_window.0) {
            super::control::watch_background(vec![pid]).await?;
        }
    }

    // Hoist clipboard backup once across the entire batch when any `Paste` requests restoration,
    // avoiding N redundant backup/sleep/restore cycles in multi-field Chinese/code form fills.
    let hoisted_clipboard_backup: Option<String> = if batch_needs_clipboard_backup(&req.steps) {
        call_cua_tool_with_session(
            "clipboard_read",
            &json!({ "include_text": true }),
            session,
            CUA_CALL_TIMEOUT_SECS,
        )
        .await
        .ok()
        .and_then(|v| {
            v.get("text")
                .or_else(|| v.pointer("/structuredContent/text"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
    } else {
        None
    };
    let mut clipboard_dirty = false;
    let mut last_pasted_text: Option<String> = None;

    let total_steps = req.steps.len();
    let mut outcomes: Vec<BatchStepOutcome> = Vec::with_capacity(total_steps);
    let mut warnings: Vec<String> = Vec::new();
    let mut final_state: Option<Value> = None;
    let mut last_error: Option<String> = None;
    let mut used_visual = false;
    let allow_fg = req
        .foreground_fallback
        .unwrap_or(config.allow_foreground_fallback);

    let mut cursor = 0usize;
    let mut emitted_outcome_count = 0usize;
    let flush_live_outcomes = |emitted: &mut usize, outcomes: &[BatchStepOutcome], window: Option<(i64, i64)>| {
        for outcome in &outcomes[*emitted..] {
            if let Some(step) = req.steps.get(outcome.index) {
                super::skydive::notify_live_step_outcome(step, outcome, window);
            }
        }
        *emitted = outcomes.len();
    };
    while cursor < total_steps {
        flush_live_outcomes(&mut emitted_outcome_count, &outcomes, resolved_window);
        if let Err(err) = super::control::check() {
            last_error = Some(err);
            break;
        }
        #[cfg(target_os = "macos")]
        if allow_native
            && resolved_window.is_some_and(|(p, w)| !window_skips_native_ax(session, p, w))
            && matches!(
                req.steps[cursor],
                BatchStep::SetValue { .. } | BatchStep::SetChecked(_) | BatchStep::Click { .. }
            )
            && super::native_ax::plan_step(&req.steps[cursor]).is_some()
        {
            if let Some(window) = resolved_window {
                // Only route single Click through `perform_plan` when it is NOT immediately
                // followed by a wait/assert that can share a driver observation.
                let is_single_eligible = matches!(
                    req.steps[cursor],
                    BatchStep::SetValue { .. } | BatchStep::SetChecked(_)
                ) || req
                    .steps
                    .get(cursor + 1)
                    .is_some_and(|next| super::native_ax::plan_step(next).is_none());
                // Prefer `perform_plan` for heterogeneous runs (2+ steps) or any SetValue head.
                // Standalone SetChecked goes straight to `native_ax::set_checked` to avoid extra scan on miss.
                let plan_len = req.steps[cursor..]
                    .iter()
                    .take(32)
                    .take_while(|s| super::native_ax::plan_step(s).is_some())
                    .count();
                if is_single_eligible
                    && (plan_len >= 2 || matches!(req.steps[cursor], BatchStep::SetValue { .. }))
                {
                    super::skydive::notify_live_step_start(
                        cursor,
                        &req.steps[cursor],
                        resolved_window,
                    );
                    let batch_started = Instant::now();
                    match super::native_ax::perform_plan(window, &req.steps[cursor..]).await {
                        super::native_ax::NativePlanOutcome::UnsupportedTree => {
                            mark_window_native_ax_unsupported(session, window.0, window.1);
                            super::metrics()
                                .ax_unsupported_skips
                                .fetch_add(1, Ordering::Relaxed);
                        }
                        super::native_ax::NativePlanOutcome::Miss => {}
                        super::native_ax::NativePlanOutcome::Executed {
                            completed,
                            changed_mask,
                            error,
                        } => {
                            if changed_mask != 0 {
                                retire_window_pixels(window.0, window.1);
                                final_state = None;
                            }
                            if completed > 0 {
                                super::metrics()
                                    .ax_plan_hits
                                    .fetch_add(1, Ordering::Relaxed);
                                super::metrics()
                                    .ax_plan_steps
                                    .fetch_add(completed as u64, Ordering::Relaxed);
                            }
                            let elapsed = batch_started.elapsed().as_millis() as u64;
                            let consumed = completed + usize::from(error.is_some());
                            for offset in 0..consumed {
                                let idx = cursor + offset;
                                let step = &req.steps[idx];
                                let ok = offset < completed;
                                let changed = if ok {
                                    Some((changed_mask & (1u64 << offset)) != 0)
                                } else {
                                    None
                                };
                                outcomes.push(BatchStepOutcome {
                                    index: idx,
                                    action: step_action_label(step).to_string(),
                                    ok,
                                    duration_ms: if offset == 0 { elapsed } else { 0 },
                                    route_tier: "R3-AX".into(),
                                    state_changed: changed,
                                    retried_with_visual: false,
                                    auto_healed: false,
                                    detail: if ok { None } else { error.clone() },
                                });
                            }
                            cursor += completed;
                            if let Some(reason) = error {
                                last_error = Some(reason);
                                break;
                            }
                            continue;
                        }
                    }
                }
            }
        }
        if can_compile_into_run_steps(&req.steps[cursor]) {
            let seg_start = cursor;
            super::skydive::notify_live_step_start(seg_start, &req.steps[seg_start], resolved_window);
            let expect_change = requires_change(&req.steps[cursor]);
            // type + Return emits two driver steps. Never split that source action.
            let mut emitted = 0;
            while cursor < total_steps && can_compile_into_run_steps(&req.steps[cursor]) {
                // The driver cannot retract an RPC. Bundle read-only checks
                // with a write, but never queue another write behind it or
                // behind a potentially long wait inside the same RPC.
                if interruptible && cursor > seg_start
                    && !matches!(req.steps[cursor], BatchStep::WaitFor { .. } | BatchStep::AssertState { .. })
                {
                    break;
                }
                // Only opt-in change checks need an isolated before/after pair.
                if cursor > seg_start && (expect_change || requires_change(&req.steps[cursor])) {
                    break;
                }
                emitted += match &req.steps[cursor] {
                    BatchStep::Type { submit, from_zoom, .. } => {
                        1 + usize::from(*submit) + usize::from(*from_zoom)
                    }
                    _ => 1,
                };
                if emitted > MAX_BATCH_STEPS {
                    break;
                }
                cursor += 1;
            }
            let is_last_segment = cursor == total_steps;
            let include_observe = is_last_segment && !req.skip_observe;

            let mut seg_queue: Vec<(usize, BatchStep)> = req.steps[seg_start..cursor]
                .iter()
                .enumerate()
                .map(|(offset, st)| (seg_start + offset, st.clone()))
                .collect();
            let mut heals_used = 0usize;
            let mut window_reresolved = false;
            let mut healed_pairs: Vec<(usize, HealingHint)> = Vec::new();
            let mut pending_heal_mark: Option<(usize, String, bool)> = None;

            loop {
                if let Err(err) = super::control::check() {
                    last_error = Some(err);
                    break;
                }
                let seg_refs: Vec<(usize, &BatchStep)> =
                    seg_queue.iter().map(|(i, s)| (*i, s)).collect();
                let seg_started = Instant::now();
                let compiled = compile_run_steps_segment(
                    &req,
                    resolved_window,
                    &seg_refs,
                    config,
                    include_observe,
                );
                let (mut payload, mapping) = match compiled {
                    Ok(value) => value,
                    Err(error) => {
                        last_error = Some(error);
                        break;
                    }
                };

                // Compile the full segment first. A malformed suffix must not
                // commit an otherwise valid prefix. Only an untouched miss can
                // fall through to the original driver with the same step.
                #[cfg(target_os = "macos")]
                if allow_native
                    && pending_heal_mark.is_none()
                    && !expect_change
                    && resolved_window.is_some_and(|(p, w)| !window_skips_native_ax(session, p, w))
                {
                    if let (Some(window), Some((index, step))) = (resolved_window, seg_queue.first()) {
                        let is_check = matches!(step, BatchStep::WaitFor { .. } | BatchStep::AssertState { .. });
                        if matches!(step, BatchStep::AssertState { .. }) {
                            if let Some((passed, error)) = Box::pin(super::native_ax::confirm_fields(
                                window, &seg_queue, &mut payload,
                            )).await {
                                final_state = None;
                                // Charge shared lookup time once, preserving a separate
                                // receipt for every verified step and the first failure.
                                let elapsed = seg_started.elapsed().as_millis() as u64;
                                let consumed = passed + usize::from(error.is_some());
                                for (offset, (idx, check)) in seg_queue.drain(..consumed).enumerate() {
                                    outcomes.push(BatchStepOutcome {
                                        index: idx,
                                        action: step_action_label(&check).to_string(),
                                        ok: offset < passed,
                                        duration_ms: if offset == 0 { elapsed } else { 0 },
                                        route_tier: "R3-AX-check".into(),
                                        state_changed: None,
                                        retried_with_visual: false,
                                        auto_healed: false,
                                        detail: if offset == passed { error.clone() } else { None },
                                    });
                                }
                                if error.is_some() || seg_queue.is_empty() {
                                    last_error = error;
                                    break;
                                }
                                continue;
                            }
                        }
                        let direct = if is_check {
                            // Named checks need the same readiness and ambiguity
                            // checks even when a final driver snapshot is requested.
                            // Standalone text checks can share the final observation.
                            let named = matches!(step, BatchStep::WaitFor { name: Some(_), .. }
                                | BatchStep::AssertState { name: Some(_), .. });
                            let final_check = include_observe && seg_queue.len() == 1;
                            if final_check && !named && !outcomes.last().is_some_and(|s| s.ok && s.route_tier == "R3-AX") {
                                None
                            } else {
                                super::native_ax::confirm(window, step, &mut payload).await
                            }
                        } else {
                            super::native_ax::perform(window, step).await
                        };
                        if let Some(result) = direct {
                            if !is_check {
                                retire_window_pixels(window.0, window.1);
                            }
                            final_state = None;
                            let error = result.err();
                            outcomes.push(BatchStepOutcome {
                                index: *index,
                                action: step_action_label(step).to_string(),
                                ok: error.is_none(),
                                duration_ms: seg_started.elapsed().as_millis() as u64,
                                route_tier: if is_check { "R3-AX-check" } else { "R3-AX" }.into(),
                                state_changed: None,
                                retried_with_visual: false,
                                auto_healed: false,
                                detail: error.clone(),
                            });
                            if error.is_some() {
                                last_error = error;
                                break;
                            }
                            seg_queue.remove(0);
                            if seg_queue.is_empty() {
                                break;
                            }
                            continue;
                        }
                    }
                }

                let baseline = if expect_change {
                    match change_baseline(&payload, session).await {
                        Ok(id) => {
                            payload["observe"] = json!({"include_screenshot":false,"since":id});
                            Some(id)
                        }
                        Err(error) => {
                            last_error = Some(error);
                            break;
                        }
                    }
                } else {
                    None
                };

                let call_res = call_cua_tool_with_session(
                    "run_steps",
                    &payload,
                    session,
                    CUA_BATCH_TIMEOUT_SECS,
                )
                .await;

                let (raw_opt, mut seg_outcomes, obs, err) = match call_res {
                    Ok(raw) => {
                        warnings.extend(extract_action_quality_warnings(&raw));
                        let elapsed = seg_started.elapsed().as_millis() as u64;
                        let (so, ob, er) = parse_run_steps_response(&raw, &mapping, elapsed);
                        if let (Some((pid, wid)), Some(ref ob_val)) = (resolved_window, &ob) {
                            remember_observation(session, pid, wid, ob_val);
                            remember_snapshot_element_anchors(session, pid, wid, ob_val);
                        }
                        (Some(raw), so, ob, er)
                    }
                    Err(err_msg) => {
                        if mapping.len() == 1
                            && !err_msg.starts_with("[ACTION_OUTCOME_UNKNOWN]")
                            && looks_like_window_not_found(&err_msg)
                        {
                            invalidate_window_cache_for_session(session);
                            if !window_reresolved
                                && (req.pid.is_none() || req.window_id.is_none())
                            {
                                window_reresolved = true;
                                if let Ok(fresh_win) = resolve_target_window(
                                    req.pid,
                                    req.window_id,
                                    app_hint,
                                    req.window.as_deref(),
                                    false,
                                    session,
                                )
                                .await
                                {
                                    if let Err(error) = guard_resolved_process(config, fresh_win.0) {
                                        last_error = Some(error);
                                        break;
                                    }
                                    resolved_window = Some(fresh_win);
                                    warnings.push(
                                        "目标窗口句柄已更新，已自动重新解析窗口并继续执行。"
                                            .to_string(),
                                    );
                                    continue;
                                }
                            }
                        }
                        let fail_idx = seg_queue.first().map(|(i, _)| *i).unwrap_or(seg_start);
                        let fail_outcome = BatchStepOutcome {
                            index: fail_idx,
                            action: step_action_label(&seg_queue[0].1).to_string(),
                            ok: false,
                            duration_ms: seg_started.elapsed().as_millis() as u64,
                            route_tier: "R3".to_string(),
                            state_changed: None,
                            retried_with_visual: false,
                            auto_healed: false,
                            detail: Some(err_msg.clone()),
                        };
                        (None, vec![fail_outcome], None, Some(err_msg))
                    }
                };

                if let Some((mark_idx, mark_detail, via_ocr)) = pending_heal_mark.take() {
                    if let Some(o) = seg_outcomes.iter_mut().find(|o| o.index == mark_idx) {
                        o.auto_healed = o.ok;
                        o.retried_with_visual = via_ocr;
                        if via_ocr {
                            o.route_tier = "R3-OCR".to_string();
                        }
                        if o.ok {
                            o.detail = Some(mark_detail);
                        }
                    }
                }

                // Discard a failed attempt's observation before trying the remaining suffix.
                final_state = obs;
                let hint = if config.micro_reflection && err.is_some() {
                    raw_opt
                        .as_ref()
                        .and_then(|raw| failed_action_hint(raw, &mapping, allow_fg))
                } else {
                    None
                };
                let failed_orig_idx = seg_outcomes.iter().find(|o| !o.ok).map(|o| o.index);

                if let (Some(h), Some(fail_idx)) = (hint, failed_orig_idx) {
                    if heals_used < MAX_SEGMENT_HEALS {
                        let fail_step = seg_queue
                            .iter()
                            .find(|(i, _)| *i == fail_idx)
                            .map(|(_, s)| s.clone())
                            .unwrap_or_else(|| req.steps[fail_idx].clone());

                        // run_steps already polls named targets until timeout_ms.
                        if !healed_pairs
                            .iter()
                            .any(|(i, prev_h)| *i == fail_idx && prev_h == &h)
                        {
                            let cached_anchor = resolved_window.and_then(|(pid, wid)| {
                                extract_step_element_token(&fail_step)
                                    .and_then(|tok| lookup_element_anchor(session, pid, wid, tok))
                            });
                            let mut healed_step_opt =
                                build_healed_step_with_anchor(&fail_step, &h, cached_anchor.as_ref());
                            let mut healed_via_ocr = false;

                            if healed_step_opt.is_none()
                                && config.auto_visual_regions_on_empty_ax
                                && matches!(
                                    h,
                                    HealingHint::EscalateVisualOcr
                                        | HealingHint::EscalatePixel
                                        | HealingHint::StaleToken
                                )
                            {
                                if let Some((target_label, nth_opt)) =
                                    extract_visual_fallback_target_with_anchor(
                                        &fail_step,
                                        cached_anchor.as_ref(),
                                    )
                                {
                                    let (pid_opt, wid_opt) = resolved_window
                                        .map(|(p, w)| (Some(p), Some(w)))
                                        .unwrap_or((req.pid, req.window_id));
                                    if let Ok(located) = locate_visual_target(
                                        config,
                                        pid_opt,
                                        wid_opt,
                                        app_hint,
                                        req.window.as_deref(),
                                        &target_label,
                                        nth_opt,
                                        session,
                                        VisualPurpose::Click,
                                    )
                                    .await
                                    {
                                        if let (Some(px), Some(py)) = (
                                            located.get("x").and_then(Value::as_i64),
                                            located.get("y").and_then(Value::as_i64),
                                        ) {
                                            let cid = located
                                                .get("captureId")
                                                .and_then(Value::as_str)
                                                .map(str::to_string);
                                            if let Some(vis_step) =
                                                build_visual_healed_step(&fail_step, px, py, cid)
                                            {
                                                healed_step_opt = Some(vis_step);
                                                healed_via_ocr = true;
                                            }
                                        }
                                    }
                                }
                            }

                            if let Some(healed_step) = healed_step_opt {
                                healed_pairs.push((fail_idx, h.clone()));
                                heals_used += 1;
                                outcomes.extend(
                                    seg_outcomes.into_iter().filter(|o| o.index < fail_idx),
                                );
                                let mut next_queue: Vec<(usize, BatchStep)> =
                                    vec![(fail_idx, healed_step)];
                                for (idx, st) in seg_queue {
                                    if idx > fail_idx {
                                        next_queue.push((idx, st));
                                    }
                                }
                                seg_queue = next_queue;
                                    if healed_via_ocr {
                                        used_visual = true;
                                        pending_heal_mark = Some((
                                            fail_idx,
                                            "auto-healed via Apple Vision OCR".to_string(),
                                            true,
                                        ));
                                        warnings.push(format!(
                                            "第 {} 步 AX 未命中，已改用视觉定位重试。",
                                            fail_idx + 1
                                        ));
                                    } else {
                                        pending_heal_mark = Some((
                                            fail_idx,
                                            format!("auto-healed via {h:?}"),
                                            false,
                                        ));
                                        warnings.push(format!(
                                            "第 {} 步正在按驱动提示重试（{h:?}）。",
                                            fail_idx + 1
                                        ));
                                    }
                                    super::metrics()
                                        .auto_heals_succeeded
                                        .fetch_add(1, Ordering::Relaxed);
                                    continue;
                            }
                        }
                    }
                }

                if let (Some(id), None, Some(outcome)) =
                    (baseline.as_deref(), &err, seg_outcomes.first_mut())
                {
                    // A failed postcondition is never grounds to click twice.
                    outcome.state_changed =
                        final_state.as_ref().and_then(|s| observed_change(s, id));
                    if outcome.state_changed != Some(true) {
                        let reason = if outcome.state_changed == Some(false) {
                            "可访问性树未变化"
                        } else {
                            "无法核实界面变化"
                        };
                        let message = format!(
                            "已投递点击，{reason}。已停止后续步骤，请核对窗口，勿直接重试。"
                        );
                        outcome.ok = false;
                        outcome.detail = Some(message.clone());
                        last_error = Some(message);
                    }
                    if !include_observe {
                        final_state = None;
                    }
                }

                outcomes.extend(seg_outcomes);
                if let Some(err_msg) = err {
                    last_error = Some(err_msg);
                }
                break;
            }

            if last_error.is_some() {
                break;
            }
            if interruptible && cursor < total_steps && can_compile_into_run_steps(&req.steps[cursor]) {
                if let Some(ms) = req.delay_ms.filter(|ms| *ms > 0) {
                    if let Err(err) = super::control::sleep(Duration::from_millis(ms.min(2_000))).await {
                        last_error = Some(err);
                        break;
                    }
                }
            }
        } else {
            let step = &req.steps[cursor];
            super::skydive::notify_live_step_start(cursor, step, resolved_window);
            let step_started = Instant::now();
            match step {
                BatchStep::SetChecked(_) | BatchStep::ScrollTo(_) => {
                    // Preserve prior receipts and clipboard cleanup on any
                    // failure, including a late change in window ownership.
                    let result: Result<bool, String> = async {
                        let window = resolved_window.ok_or("原生控件目标窗口不可用")?;
                        guard_resolved_process(config, window.0)?;
                        #[cfg(target_os = "macos")]
                        let status = match step {
                            BatchStep::SetChecked(target) => {
                                super::native_ax::set_checked(window, &target.name, target.checked).await
                            }
                            BatchStep::ScrollTo(target) => super::native_ax::scroll_to(window, target).await,
                            _ => unreachable!(),
                        };
                        #[cfg(not(target_os = "macos"))]
                        let status: Result<bool, String> = Err("当前平台不支持此原生控件操作。".into());
                        if !matches!(status, Ok(false)) {
                            retire_window_pixels(window.0, window.1);
                            final_state = None;
                        }
                        status
                    }.await;
                    let changed = result.as_ref().ok().copied();
                    let error = result.err();
                    outcomes.push(BatchStepOutcome {
                        index: cursor,
                        action: step_action_label(step).into(),
                        ok: error.is_none(),
                        duration_ms: step_started.elapsed().as_millis() as u64,
                        route_tier: "R3-AX".into(),
                        state_changed: changed,
                        retried_with_visual: false,
                        auto_healed: false,
                        detail: error.clone(),
                    });
                    if let Some(reason) = error {
                        last_error = Some(reason);
                        break;
                    }
                }
                BatchStep::Sleep { ms } => {
                    if let Err(err) = super::control::sleep(Duration::from_millis((*ms).min(5_000))).await {
                        last_error = Some(err);
                        break;
                    }
                    outcomes.push(BatchStepOutcome {
                        index: cursor,
                        action: "sleep".to_string(),
                        ok: true,
                        duration_ms: step_started.elapsed().as_millis() as u64,
                        route_tier: "R3".to_string(),
                        state_changed: None,
                        retried_with_visual: false,
                        auto_healed: false,
                        detail: None,
                    });
                }
                BatchStep::InvokeMenu { path } => {
                    let target_res = match resolved_window {
                        Some(pair) => Ok(pair),
                        None => {
                            resolve_target_window(
                                req.pid,
                                req.window_id,
                                app_hint,
                                req.window.as_deref(),
                                false,
                                session,
                            )
                            .await
                        }
                    };
                    match target_res {
                        Ok((pid, wid)) => {
                            #[cfg(target_os = "macos")]
                            if allow_native {
                                if let Some(native_res) =
                                    super::native_ax::invoke_menu(pid, path).await
                                {
                                    match native_res {
                                        Ok(()) => {
                                            retire_window_pixels(pid, wid);
                                            final_state = None;
                                            super::metrics()
                                                .ax_menu_hits
                                                .fetch_add(1, Ordering::Relaxed);
                                            outcomes.push(BatchStepOutcome {
                                                index: cursor,
                                                action: "invoke_menu".to_string(),
                                                ok: true,
                                                duration_ms: step_started.elapsed().as_millis()
                                                    as u64,
                                                route_tier: "R3-AX-menu".to_string(),
                                                state_changed: Some(true),
                                                retried_with_visual: false,
                                                auto_healed: false,
                                                detail: Some(path.join(" > ")),
                                            });
                                            flush_live_outcomes(
                                                &mut emitted_outcome_count,
                                                &outcomes,
                                                resolved_window,
                                            );
                                            cursor += 1;
                                            continue;
                                        }
                                        Err(err) => {
                                            outcomes.push(BatchStepOutcome {
                                                index: cursor,
                                                action: "invoke_menu".to_string(),
                                                ok: false,
                                                duration_ms: step_started.elapsed().as_millis()
                                                    as u64,
                                                route_tier: "R3-AX-menu".to_string(),
                                                state_changed: None,
                                                retried_with_visual: false,
                                                auto_healed: false,
                                                detail: Some(err.clone()),
                                            });
                                            last_error = Some(err);
                                            break;
                                        }
                                    }
                                }
                            }
                            match call_cua_tool_with_session(
                                "invoke_menu",
                                &json!({ "pid": pid, "window_id": wid, "path": path }),
                                session,
                                CUA_CALL_TIMEOUT_SECS,
                            )
                            .await
                            {
                                Ok(res) => {
                                    warnings.extend(extract_action_quality_warnings(&res));
                                    outcomes.push(BatchStepOutcome {
                                        index: cursor,
                                        action: "invoke_menu".to_string(),
                                        ok: true,
                                        duration_ms: step_started.elapsed().as_millis() as u64,
                                        route_tier: "R3".to_string(),
                                        state_changed: Some(true),
                                        retried_with_visual: false,
                                        auto_healed: false,
                                        detail: Some(path.join(" > ")),
                                    });
                                }
                                Err(err) => {
                                    outcomes.push(BatchStepOutcome {
                                        index: cursor,
                                        action: "invoke_menu".to_string(),
                                        ok: false,
                                        duration_ms: step_started.elapsed().as_millis() as u64,
                                        route_tier: "R3".to_string(),
                                        state_changed: None,
                                        retried_with_visual: false,
                                        auto_healed: false,
                                        detail: Some(err.clone()),
                                    });
                                    last_error = Some(err);
                                    break;
                                }
                            }
                        }
                        Err(err) => {
                            outcomes.push(BatchStepOutcome {
                                index: cursor,
                                action: "invoke_menu".to_string(),
                                ok: false,
                                duration_ms: 0,
                                route_tier: "R3".to_string(),
                                state_changed: None,
                                retried_with_visual: false,
                                auto_healed: false,
                                detail: Some(err.clone()),
                            });
                            last_error = Some(err);
                            break;
                        }
                    }
                }
                BatchStep::VisualClick {
                    target,
                    nth,
                    button,
                    clicks,
                } => {
                    let (pid_opt, wid_opt) = resolved_window
                        .map(|(p, w)| (Some(p), Some(w)))
                        .unwrap_or((req.pid, req.window_id));
                    match locate_visual_target(
                        config,
                        pid_opt,
                        wid_opt,
                        app_hint,
                        req.window.as_deref(),
                        target,
                        nth.map(|n| n as usize),
                        session,
                        VisualPurpose::Click,
                    )
                    .await
                    {
                        Ok(located) => {
                            let target_pair = resolved_window.or_else(|| {
                                let p = located.get("resolvedPid").and_then(Value::as_i64)?;
                                let w = located.get("resolvedWindowId").and_then(Value::as_i64)?;
                                Some((p, w))
                            });
                            let Some((pid, wid)) = target_pair else {
                                last_error = Some("visual_click 缺少有效目标窗口".to_string());
                                break;
                            };
                            let mut click_args = Map::new();
                            click_args.insert(
                                "target".to_string(),
                                json!({ "kind": "window", "pid": pid, "window_id": wid }),
                            );
                            click_args.insert("x".to_string(), located["x"].clone());
                            click_args.insert("y".to_string(), located["y"].clone());
                            if let Some(cid) = located
                                .get("captureId")
                                .and_then(Value::as_str)
                                .filter(|s| !s.trim().is_empty())
                            {
                                click_args.insert("capture_id".to_string(), json!(cid));
                            }
                            if let Some(btn) = button {
                                click_args.insert("button".to_string(), json!(btn));
                            }
                            if let Some(cnt) = clicks.filter(|c| *c > 1) {
                                click_args.insert("count".to_string(), json!(cnt));
                            }
                            match call_cua_tool_with_session(
                                "click",
                                &Value::Object(click_args),
                                session,
                                CUA_CALL_TIMEOUT_SECS,
                            )
                            .await
                            {
                                Ok(res) => {
                                    warnings.extend(extract_action_quality_warnings(&res));
                                    used_visual = true;
                                    outcomes.push(BatchStepOutcome {
                                        index: cursor,
                                        action: "visual_click".to_string(),
                                        ok: true,
                                        duration_ms: step_started.elapsed().as_millis() as u64,
                                        route_tier: "R3-OCR".to_string(),
                                        state_changed: None,
                                        retried_with_visual: true,
                                        auto_healed: false,
                                        detail: Some(format!(
                                            "visual({}, {})",
                                            located["x"], located["y"]
                                        )),
                                    });
                                }
                                Err(err) => {
                                    last_error = Some(err);
                                    break;
                                }
                            }
                        }
                        Err(err) => {
                            outcomes.push(BatchStepOutcome {
                                index: cursor,
                                action: "visual_click".to_string(),
                                ok: false,
                                duration_ms: step_started.elapsed().as_millis() as u64,
                                route_tier: "R3-OCR".to_string(),
                                state_changed: None,
                                retried_with_visual: false,
                                auto_healed: false,
                                detail: Some(err.clone()),
                            });
                            last_error = Some(err);
                            break;
                        }
                    }
                }
                BatchStep::Paste {
                    text,
                    element_token,
                    role,
                    name,
                    nth,
                    x,
                    y,
                    from_zoom,
                    capture_id,
                    replace,
                    submit,
                    restore_clipboard,
                    delivery_mode,
                } => {
                    let cached_cid = resolved_window
                        .and_then(|(pid, wid)| cached_window_capture_id(session, pid, wid));
                    let cached_anchor = resolved_window.and_then(|(pid, wid)| {
                        element_token
                            .as_deref()
                            .and_then(|tok| lookup_element_anchor(session, pid, wid, tok))
                    });

                    let is_last_step = cursor + 1 == total_steps;
                    let include_observe = is_last_step && !req.skip_observe;
                    let paste_res: Result<(Option<Value>, bool), String> = async {
                        call_cua_tool_with_session(
                            "clipboard_write",
                            &json!({ "text": text }),
                            session,
                            CUA_CALL_TIMEOUT_SECS,
                        )
                        .await?;
                        clipboard_dirty = *restore_clipboard;
                        last_pasted_text = Some(text.clone());

                        // Verify clipboard read-back before replacing or pasting into editor (`WORKFLOW.md` invariant).
                        let readback = call_cua_tool_with_session(
                            "clipboard_read",
                            &json!({ "include_text": true }),
                            session,
                            CUA_CALL_TIMEOUT_SECS,
                        )
                        .await?;
                        let actual = readback
                            .get("text")
                            .or_else(|| readback.pointer("/structuredContent/text"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if actual != text {
                            return Err("剪贴板写入后回读内容不一致，已中止粘贴以保护当前编辑器内容。".to_string());
                        }

                        let build_paste_payload = |dm_override: Option<&str>,
                                                   strip_token: bool,
                                                   anchor_override: Option<&ElementAnchor>|
                         -> Result<(Value, Vec<(usize, String)>), String> {
                            let effective_dm = dm_override
                                .or_else(|| delivery_mode.as_deref().filter(|s| !s.trim().is_empty()));
                            let mut paste_steps: Vec<Value> = Vec::new();
                            let mut paste_mapping: Vec<(usize, String)> = Vec::new();
                            let effective_token = if strip_token { &None } else { element_token };
                            let eff_role = if role.is_some() {
                                role.clone()
                            } else {
                                anchor_override.and_then(|a| a.role.clone())
                            };
                            let eff_name = if name.is_some() {
                                name.clone()
                            } else {
                                anchor_override.and_then(|a| a.name.clone())
                            };
                            let eff_x = x.or_else(|| anchor_override.and_then(|a| a.x));
                            let eff_y = y.or_else(|| anchor_override.and_then(|a| a.y));
                            let has_target = effective_token
                                .as_deref()
                                .is_some_and(|s| !s.trim().is_empty())
                                || eff_role.as_deref().is_some_and(|s| !s.trim().is_empty())
                                || eff_name.as_deref().is_some_and(|s| !s.trim().is_empty())
                                || (eff_x.is_some() && eff_y.is_some());
                            if has_target {
                                let mut focus_args = Map::new();
                                apply_semantic_or_token_target(
                                    &mut focus_args,
                                    effective_token,
                                    &eff_role,
                                    &eff_name,
                                    nth,
                                    eff_x,
                                    eff_y,
                                )?;
                                attach_pixel_coord_context(
                                    &mut focus_args,
                                    *from_zoom,
                                    capture_id.as_deref(),
                                    cached_cid.as_deref(),
                                );
                                if let Some(dm) = effective_dm {
                                    focus_args.insert("delivery_mode".to_string(), json!(dm));
                                }
                                paste_steps
                                    .push(json!({ "tool": "click", "args": Value::Object(focus_args) }));
                                paste_mapping.push((cursor, "paste_focus".to_string()));
                            }
                            if *replace {
                                let mut sel_args = Map::new();
                                sel_args.insert("keys".to_string(), json!(["cmd", "a"]));
                                if let Some(dm) = effective_dm {
                                    sel_args.insert("delivery_mode".to_string(), json!(dm));
                                }
                                paste_steps
                                    .push(json!({ "tool": "hotkey", "args": Value::Object(sel_args) }));
                                paste_mapping.push((cursor, "paste_select_all".to_string()));
                            }
                            let mut v_args = Map::new();
                            v_args.insert("keys".to_string(), json!(["cmd", "v"]));
                            if let Some(dm) = effective_dm {
                                v_args.insert("delivery_mode".to_string(), json!(dm));
                            }
                            paste_steps
                                .push(json!({ "tool": "hotkey", "args": Value::Object(v_args) }));
                            paste_mapping.push((cursor, "paste".to_string()));
                            if *submit {
                                let mut ret_args = Map::new();
                                ret_args.insert("key".to_string(), json!("return"));
                                if let Some(dm) = effective_dm {
                                    ret_args.insert("delivery_mode".to_string(), json!(dm));
                                }
                                paste_steps.push(
                                    json!({ "tool": "press_key", "args": Value::Object(ret_args) }),
                                );
                                paste_mapping.push((cursor, "paste_submit".to_string()));
                            }

                            let mut run_args = Map::new();
                            if let Some((pid, wid)) = resolved_window {
                                run_args.insert("pid".to_string(), json!(pid));
                                run_args.insert("window_id".to_string(), json!(wid));
                            } else if let Some(app_val) = app_hint {
                                run_args.insert("app".to_string(), json!(app_val));
                            }
                            if allow_fg {
                                run_args.insert("foreground_fallback".to_string(), json!(true));
                            }
                            run_args.insert("delay_ms".to_string(), json!(35));
                            if include_observe {
                                let mut obs = Map::new();
                                obs.insert("include_screenshot".to_string(), json!(false));
                                if config.incremental_diff_reads {
                                    obs.insert("since".to_string(), json!("latest"));
                                }
                                run_args.insert("observe".to_string(), Value::Object(obs));
                            }
                            run_args.insert("steps".to_string(), Value::Array(paste_steps));
                            Ok((Value::Object(run_args), paste_mapping))
                        };

                        let (run_payload, paste_mapping) = build_paste_payload(None, false, None)?;
                        let raw = call_cua_tool_with_session(
                            "run_steps",
                            &run_payload,
                            session,
                            CUA_BATCH_TIMEOUT_SECS,
                        )
                        .await?;
                        warnings.extend(extract_action_quality_warnings(&raw));
                        let (_, paste_obs, paste_err) = parse_run_steps_response(&raw, &paste_mapping, 1);
                        if let Some(err_msg) = paste_err {
                            // A prefix may already include Cmd+V. Only retry the initial focus.
                            let heal_hint = if config.micro_reflection
                                && paste_mapping
                                    .first()
                                    .is_some_and(|(_, a)| a == "paste_focus")
                                && raw.pointer("/steps/0/ok").and_then(Value::as_bool)
                                    == Some(false)
                            {
                                failed_action_hint(&raw, &paste_mapping, allow_fg)
                            } else {
                                None
                            };
                            let has_semantic_or_anchor = role.as_deref().is_some_and(|s| !s.trim().is_empty())
                                || name.as_deref().is_some_and(|s| !s.trim().is_empty())
                                || cached_anchor.as_ref().is_some_and(|a| {
                                    a.role.is_some() || a.name.is_some() || (a.x.is_some() && a.y.is_some())
                                });
                            let retry_plan = match heal_hint {
                                Some(HealingHint::StaleToken) if element_token.is_some() && has_semantic_or_anchor => {
                                    Some((None, true, cached_anchor.as_ref(), "StaleToken"))
                                }
                                Some(HealingHint::EscalateForeground)
                                    if allow_fg && delivery_mode.as_deref() != Some("foreground") =>
                                {
                                    Some((Some("foreground"), false, None, "EscalateForeground"))
                                }
                                _ => None,
                            };
                            if let Some((dm_ov, strip_tok, anc_ov, label)) = retry_plan {
                                let (retry_payload, retry_mapping) =
                                    build_paste_payload(dm_ov, strip_tok, anc_ov)?;
                                let retry_raw = call_cua_tool_with_session(
                                    "run_steps",
                                    &retry_payload,
                                    session,
                                    CUA_BATCH_TIMEOUT_SECS,
                                )
                                .await?;
                                warnings.extend(extract_action_quality_warnings(&retry_raw));
                                let (_, retry_obs, retry_err) =
                                    parse_run_steps_response(&retry_raw, &retry_mapping, 1);
                                if let Some(e) = retry_err {
                                    return Err(e);
                                }
                                warnings.push(format!(
                                    "第 {} 步 paste 触发自动自愈（{label}）并已恢复执行。",
                                    cursor + 1
                                ));
                                return Ok((retry_obs, true));
                            }
                            return Err(err_msg);
                        }
                        Ok((paste_obs, false))
                    }
                    .await;

                    match paste_res {
                        Ok((paste_obs, healed)) => {
                            if let (Some((pid, wid)), Some(ref ob_val)) = (resolved_window, &paste_obs) {
                                remember_observation(session, pid, wid, ob_val);
                                remember_snapshot_element_anchors(session, pid, wid, ob_val);
                            }
                            if paste_obs.is_some() {
                                final_state = paste_obs;
                            }
                            outcomes.push(BatchStepOutcome {
                                index: cursor,
                                action: "paste".to_string(),
                                ok: true,
                                duration_ms: step_started.elapsed().as_millis() as u64,
                                route_tier: "R3".to_string(),
                                state_changed: None,
                                retried_with_visual: false,
                                auto_healed: healed,
                                detail: Some(format!("pasted {} chars", text.chars().count())),
                            });
                        }
                        Err(err) => {
                            outcomes.push(BatchStepOutcome {
                                index: cursor,
                                action: "paste".to_string(),
                                ok: false,
                                duration_ms: step_started.elapsed().as_millis() as u64,
                                route_tier: "R3".to_string(),
                                state_changed: None,
                                retried_with_visual: false,
                                auto_healed: false,
                                detail: Some(err.clone()),
                            });
                            last_error = Some(err);
                            break;
                        }
                    }
                }
                _ => unreachable!(),
            }
            flush_live_outcomes(&mut emitted_outcome_count, &outcomes, resolved_window);
            cursor += 1;
        }
    }
    flush_live_outcomes(&mut emitted_outcome_count, &outcomes, resolved_window);

    // Restore only if the clipboard still contains our last write.
    super::control::clipboard_cleanup(async {
        if clipboard_dirty {
            if let Some(prev) = hoisted_clipboard_backup {
                if last_pasted_text.as_deref() != Some(prev.as_str()) {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let current = call_cua_tool_with_session(
                        "clipboard_read",
                        &json!({"include_text":true}),
                        session,
                        CUA_CALL_TIMEOUT_SECS,
                    )
                    .await;
                    if current
                        .as_ref()
                        .ok()
                        .and_then(|v| {
                            v.get("text")
                                .or_else(|| v.pointer("/structuredContent/text"))
                        })
                        .and_then(Value::as_str)
                        == last_pasted_text.as_deref()
                    {
                        if let Err(err) = call_cua_tool_with_session(
                            "clipboard_write",
                            &json!({ "text": prev }),
                            session,
                            CUA_CALL_TIMEOUT_SECS,
                        )
                        .await
                        {
                            warnings.push(format!("无法恢复剪贴板：{err}"));
                        }
                    } else {
                        warnings.push("剪贴板已变化或无法核对，已保留当前内容。".to_owned());
                    }
                }
            }
        }
    }).await;

    if super::control::check().is_ok() && final_state.is_none() && !req.skip_observe {
        if let Some((pid, wid)) = resolved_window {
            final_state = desktop_inspect(
                config,
                &InspectRequest {
                    pid: Some(pid),
                    window_id: Some(wid),
                    since: if config.incremental_diff_reads {
                        Some("latest".to_string())
                    } else {
                        None
                    },
                    include_screenshot: false,
                    session: req.session.clone(),
                    ..InspectRequest::default()
                },
            )
            .await
            .ok();
        }
    }

    let interruption = super::control::check().err();
    let interrupted = interruption.is_some();
    #[cfg(target_os = "macos")]
    if interruption.as_deref() == Some(super::focus::INTERRUPTED) {
        // Keep every confirmed write in the prefix, including an in-flight
        // write which completed during activation. Never replay it.
        final_state = None;
        last_error.get_or_insert_with(|| super::focus::INTERRUPTED.to_owned());
        if let Some((pid, wid)) = resolved_window {
            retire_window_pixels(pid, wid);
        }
    }

    warnings.dedup();
    let ok = last_error.is_none() && outcomes.len() == total_steps && outcomes.iter().all(|s| s.ok);
    let total_duration_ms = started.elapsed().as_millis() as u64;
    let route_tier = if req.skill_name.is_some() {
        "R2"
    } else if used_visual {
        "R3-OCR"
    } else {
        "R3"
    };

    let effective_bundle = if !req.app_bundle_id.trim().is_empty() {
        req.app_bundle_id.trim().to_string()
    } else {
        req.app.clone().unwrap_or_default()
    };

    let trajectory_id = if config.record_trajectories {
        let steps_json = serde_json::to_string(&req.steps).unwrap_or_else(|_| "[]".to_string());
        insert_trajectory(
            db,
            &effective_bundle,
            route_tier,
            &req.goal,
            outcomes.len() as i64,
            ok,
            total_duration_ms as i64,
            &steps_json,
            last_error.as_deref(),
        )
        .ok()
    } else {
        None
    };

    if let Some(skill_name) = req.skill_name.as_deref().map(str::trim).filter(|s| !s.is_empty() && !interrupted) {
        let conn = db.conn();
        let _ = record_skill_outcome_conn(
            &conn,
            skill_name,
            ok,
            total_duration_ms as i64,
            config.circuit_breaker_threshold,
            unix_now_ms(),
        );
    }

    let (stuck_detected, unchanged_streak) = match (resolved_window, final_state.as_ref()) {
        (Some((pid, wid)), Some(fs)) => {
            let visual_changed = take_window_visual_changed(session, pid, wid);
            let has_verified = visual_changed
                || outcomes.iter().any(|o| {
                    o.ok && (matches!(
                        o.action.as_str(),
                        "assert_state" | "invoke_menu" | "set_checked" | "scroll_to"
                    ) || o.state_changed == Some(true))
                });
            update_stuck_guard(&effective_session(session), pid, wid, fs, has_verified)
        }
        _ => (false, 0),
    };
    if stuck_detected {
        warnings.push(format!(
            "检测到窗口状态已连续 {unchanged_streak} 次批处理未发生变化（stuckDetected=true），请勿重复相同点击，建议切换 invoke_menu / desktop_browser / desktop_zoom / desktop_run_script。"
        ));
    }
    warnings.dedup();

    Ok(BatchActionReport {
        ok,
        completed_steps: outcomes.iter().filter(|s| s.ok).count(),
        total_steps,
        total_duration_ms,
        route_tier: route_tier.to_string(),
        trajectory_id,
        resolved_pid: resolved_window.map(|(p, _)| p),
        resolved_window_id: resolved_window.map(|(_, w)| w),
        stuck_detected,
        unchanged_streak,
        warnings,
        steps: outcomes,
        final_state_summary: final_state,
        error: last_error,
    })
}

fn step_action_label(step: &BatchStep) -> &'static str {
    match step {
        BatchStep::Click { .. } => "click",
        BatchStep::DoubleClick { .. } => "double_click",
        BatchStep::TripleClick { .. } => "triple_click",
        BatchStep::RightClick { .. } => "right_click",
        BatchStep::SetValue { .. } => "set_value",
        BatchStep::SetChecked(_) => "set_checked",
        BatchStep::ScrollTo(_) => "scroll_to",
        BatchStep::VisualClick { .. } => "visual_click",
        BatchStep::Type { .. } => "type",
        BatchStep::Paste { .. } => "paste",
        BatchStep::Press { .. } => "press",
        BatchStep::Hotkey { .. } => "hotkey",
        BatchStep::Scroll { .. } => "scroll",
        BatchStep::Drag { .. } => "drag",
        BatchStep::InvokeMenu { .. } => "invoke_menu",
        BatchStep::Sleep { .. } => "sleep",
        BatchStep::WaitFor { .. } => "wait_for",
        BatchStep::AssertState { .. } => "assert_state",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prevents_old_pixels_after_native_scroll_or_toggle_before_a_batch_commits() {
        let valid = |steps: Value| {
            let req: BatchActionRequest = serde_json::from_value(json!({"steps":steps})).unwrap();
            validate_pixel_order(&req.steps).is_ok()
        };
        let click = json!({"action":"click","x":5,"y":5,"captureId":"old"});
        let semantic = json!({"action":"click","name":"继续","role":"button"});
        for write in [
            json!({"action":"scroll_to","percent":75}),
            json!({"action":"set_checked","name":"已读","checked":true}),
        ] {
            assert!(valid(json!([click, write, semantic])));
            assert!(!valid(json!([write, semantic, click])));
            assert!(!valid(json!([write, {"action":"scroll","x":2,"y":3,"direction":"up"}])));
            assert!(!valid(json!([write, {"action":"type","x":5,"y":1,"fromZoom":true,"text":"a"}])));
            assert!(!valid(json!([write, {"action":"drag","fromX":1,"fromY":2,"toX":3,"toY":4}])));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn explicit_foreground_delivery_keeps_its_original_focus_policy() {
        let mut config = ComputerUseConfig::default();
        let request = |step: Value| -> BatchActionRequest {
            serde_json::from_value(json!({"steps":[step]})).unwrap()
        };
        let click = json!({"action":"click","role":"button","name":"继续"});
        let mut req = request(click.clone());
        assert!(background_request(&req, &config));
        config.allow_foreground_fallback = true;
        assert!(!background_request(&req, &config));
        req.foreground_fallback = Some(false);
        assert!(background_request(&req, &config));
        config.allow_foreground_fallback = false;
        for action in [
            json!({"action":"click","role":"button","name":"继续","deliveryMode":"foreground"}),
            json!({"action":"type","text":"测试","delivery_mode":"foreground"}),
            json!({"action":"drag","fromX":1,"fromY":2,"toX":3,"toY":4,"deliveryMode":"foreground"}),
        ] {
            assert!(!background_request(&request(action), &config));
        }
        config.native_ax_actions = false;
        assert!(!background_request(&request(click), &config));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn activation_retires_all_target_frames_until_new_pixels_are_supplied() {
        let pid = 41687;
        for (session, wid) in [("sender", 31), ("sender", 32), ("peer", 31)] {
            remember_window_capture_id(Some(session), pid, wid, "stale");
        }
        remember_window_capture_id(Some("peer"), pid + 1, 31, "independent");
        invalidate_activated_app(pid);
        for (session, wid) in [("sender", 31), ("sender", 32), ("peer", 31)] {
            let key = Some(session);
            assert!(cached_window_capture_id(key, pid, wid).is_none());
            remember_window_capture_id(key, pid, wid, "id-only");
            assert!(check_frame(key, (pid, wid), None).is_err());
            assert!(check_frame(key, (pid, wid), Some("stale")).is_err());
        }
        assert!(check_frame(Some("peer"), (pid + 1, 31), Some("independent")).is_ok());
        let fresh = json!({"capture_id":"fresh","screenshot":"AQID","screenshot_width":400,"screenshot_height":200});
        assert!(remember_capture(Some("sender"), pid, 31, &fresh).is_some());
        assert!(check_frame(Some("sender"), (pid, 31), Some("fresh")).is_ok());
        assert!(check_frame(Some("peer"), (pid, 31), Some("stale")).is_err());
    }

    #[test]
    fn native_mutations_retire_only_matching_window_across_sessions() {
        for session in ["native-one", "native-two"] {
            remember_window_capture_id(Some(session), 41551, 992, "old");
        }
        remember_window_capture_id(Some("other"), 41551, 993, "untouched");
        retire_window_pixels(41551, 992);
        for session in ["native-one", "native-two"] {
            assert!(check_frame(Some(session), (41551, 992), None).is_err());
            assert!(check_frame(Some(session), (41551, 992), Some("old")).is_err());
        }
        assert!(check_frame(Some("other"), (41551, 993), None).is_ok());
        remember_window_capture_id(Some("native-one"), 41551, 992, "new");
        assert!(check_frame(Some("native-one"), (41551, 992), Some("new")).is_ok());
        assert!(check_frame(Some("native-one"), (41551, 992), Some("old")).is_err());
        assert!(check_frame(Some("native-two"), (41551, 992), None).is_err());
    }

    #[test]
    fn capture_bounds_reject_scaling_translation_and_lost_windows() {
        let stable = Some([-520.0, 987.0, 420.0, 262.0]);
        assert!(!capture_moved(stable, stable));
        assert!(!capture_moved(stable, Some([-519.5, 987.0, 420.0, 262.0])));
        assert!(!capture_moved(None, None));
        for moved in [None, Some([-520.0, 987.0, 380.0, 237.0]),
            Some([-510.0, 987.0, 420.0, 262.0]), Some([-520.0, 1000.0, 420.0, 262.0])] {
            assert!(capture_moved(stable, moved));
            assert!(capture_moved(moved, stable));
        }
    }

    #[tokio::test]
    async fn unstable_capture_requires_a_fresh_pinned_frame_in_each_session() {
        let (pid, wid) = (42311, 781);
        let session = Some("moving-first");
        let other = Some("moving-other");
        remember_window_capture_id(session, pid, wid, "before");
        remember_window_capture_id(other, pid, wid, "other-window-view");
        remember_window_capture_id(other, pid, wid + 1, "unrelated");
        let bad = json!({"capture_id":"drifted","screenshot_frame_valid":false,
            "structuredContent":{"screenshot":"AQID","screenshot_width":300,
            "screenshot_height":200,"capture_id":"nested","screenshot_frame_valid":true}});
        assert!(extract_capture_id(&bad).is_none());
        assert!(extract_screenshot_and_size(&bad).is_none());
        assert!(remember_capture(session, pid, wid, &bad).is_none());
        assert_eq!(cached_window_capture_id(session, pid, wid), None);
        assert_eq!(cached_window_capture_id(other, pid, wid), None);
        assert!(check_frame(other, (pid, wid + 1), Some("unrelated")).is_ok());
        remember_observation(session, pid, wid, &json!({"capture_id":"id-only"}));
        for source in [None, Some("before"), Some("id-only"), Some("drifted")] {
            assert_eq!(check_frame(session, (pid, wid), source).unwrap_err(), FRAME_DRIFT);
        }
        let req: BatchActionRequest = serde_json::from_value(json!({
            "session":"moving-first","pid":pid,"windowId":wid,
            "steps":[{"action":"click","x":30,"y":20},{"action":"click","role":"button","name":"OK"}]
        })).unwrap();
        let compile = |idx| compile_run_steps_segment(
            &req, Some((pid, wid)), &[(idx, &req.steps[idx])],
            &ComputerUseConfig::default(), false,
        );
        assert_eq!(compile(0).unwrap_err(), FRAME_DRIFT);
        assert!(compile(1).is_ok());
        let fresh = json!({"structuredContent":{"pid":pid,"window_id":wid,"capture_id":"fresh",
            "screenshot":"AQID","screenshot_width":300,"screenshot_height":200,
            "screenshot_frame_valid":true,"elements":[{"label":"OK"}]}});
        let second = recover_frame(session, pid, wid, async { Ok(fresh.clone()) }).await.unwrap();
        assert_eq!(second, fresh);
        assert_eq!(remember_capture(session, pid, wid, &second).as_deref(), Some("fresh"));
        assert!(check_frame(session, (pid, wid), Some("fresh")).is_ok());
        assert!(check_frame(session, (pid, wid), Some("before")).is_err());
        assert!(check_frame(other, (pid, wid), None).is_err());
        assert_eq!(compile(0).unwrap().0["steps"][0]["args"]["capture_id"], "fresh");
    }

    #[tokio::test]
    async fn a_second_bad_capture_cannot_provide_coordinates_or_change_windows() {
        let session = Some("unstable-first-ever");
        let (pid, wid) = (42312, 782);
        for field in ["pid", "window_id", "screenshot_frame_valid", "capture_id", "screenshot"] {
            let mut fresh = json!({"pid":pid,"window_id":wid,"capture_id":"new","screenshot":"AQID",
                "screenshot_width":300,"screenshot_height":200,"screenshot_frame_valid":true});
            fresh[field] = match field {
                "pid" | "window_id" => json!(13),
                "screenshot_frame_valid" => json!(false),
                _ => Value::Null,
            };
            let result = recover_frame(session, pid, wid, async { Ok(fresh) }).await;
            assert_eq!(result.unwrap_err(), FRAME_DRIFT, "{field}");
            assert!(check_frame(session, (pid, wid), None).is_err());
        }
        remember_observation(session, pid, wid, &json!({"structuredContent":{
            "screenshot_frame_valid":false,"capture_id":"invalid"}}));
        assert!(cached_window_capture_id(session, pid, wid).is_none());
    }

    #[test]
    fn recapture_replaces_pixels_and_metadata_together() {
        let mut current = json!({"capture_id":"old", "snapshot_id":"before", "elements":[1]});
        let mut fresh = json!({"capture_id":"new", "snapshot_id":"after", "elements":[2],
            "screenshot_frame_valid":false,"screenshot":"AQID","screenshot_width":512,
            "screenshot_height":320, "screenshot_scale":2});
        replace_with_valid_capture(&mut current, fresh.clone());
        assert_eq!(current["capture_id"], "old");
        fresh["screenshot_frame_valid"] = json!(true);
        replace_with_valid_capture(&mut current, fresh.clone());
        assert_eq!(current, fresh);
    }

    #[test]
    fn strip_screenshot_payload_removes_large_image_fields_and_preserves_ax_tree() {
        let raw = json!({
            "title": "Settings",
            "screenshot": "base64_huge_blob",
            "structuredContent": {
                "snapshot_id": "s0000001a",
                "screenshot_base64": "nested_blob",
                "elements": [{ "element_token": "s0000001a:1", "label": "Save" }]
            }
        });
        let stripped = strip_screenshot_payload(raw);
        assert!(stripped.get("screenshot").is_none());
        assert!(stripped["structuredContent"]
            .get("screenshot_base64")
            .is_none());
        assert_eq!(
            stripped["structuredContent"]["elements"][0]["label"],
            "Save"
        );
    }

    #[test]
    fn fingerprint_ignores_screenshot_noise_and_detects_ax_change() {
        let a = json!({ "title": "Doc", "screenshot": "aaa", "elements": [{"id": "1"}] });
        let b = json!({ "title": "Doc", "screenshot": "bbb", "elements": [{"id": "1"}] });
        let c = json!({ "title": "Doc", "screenshot": "bbb", "elements": [{"id": "1"}, {"id": "2"}] });
        assert_eq!(fingerprint_state(&a), fingerprint_state(&b));
        assert_ne!(fingerprint_state(&a), fingerprint_state(&c));
    }

    #[test]
    fn window_selector_prefers_current_space_on_screen_and_highest_z_index() {
        let windows = vec![
            json!({ "pid": 100, "window_id": 1, "title": "Background", "on_current_space": true, "is_on_screen": true, "z_index": 2, "bounds": { "width": 800, "height": 600 } }),
            json!({ "pid": 100, "window_id": 2, "title": "Front Editor", "on_current_space": true, "is_on_screen": true, "z_index": 9, "bounds": { "width": 1200, "height": 800 } }),
            json!({ "pid": 100, "window_id": 3, "title": "Tiny Helper", "on_current_space": true, "is_on_screen": true, "z_index": 99, "bounds": { "width": 1, "height": 1 } }),
        ];
        assert_eq!(select_best_window_candidate(&windows, None), Some((100, 2)));
        assert_eq!(
            select_best_window_candidate(&windows, Some("background")),
            Some((100, 1))
        );
    }

    #[test]
    fn scroll_normalizer_translates_legacy_dx_dy_into_cua_direction_and_notches() {
        assert_eq!(normalize_scroll_params(None, None, Some(i64::MIN), None), ("left".into(), 50));
        assert_eq!(
            normalize_scroll_params(None, None, Some(0), Some(320)),
            ("down".to_string(), 4)
        );
        assert_eq!(
            normalize_scroll_params(None, None, Some(0), Some(-5)),
            ("up".to_string(), 5)
        );
        assert_eq!(
            normalize_scroll_params(Some("right"), Some(8), None, None),
            ("right".to_string(), 8)
        );
    }

    #[test]
    fn compiler_translates_legacy_element_id_and_semantic_steps_into_valid_run_steps_payload() {
        let json_req = json!({
            "appBundleId": "com.apple.Safari",
            "goal": "Fill email and submit",
            "steps": [
                { "action": "set_value", "role": "textfield", "name": "Email", "value": "ada@example.com" },
                { "action": "click", "element_id": "s0000002a:14", "clicks": 2 },
                { "action": "scroll", "dx": 0, "dy": 240 },
                { "action": "wait_for", "text_contains": "Saved", "timeout_ms": 2500 },
                { "action": "assert_state", "text_contains": "Saved", "text_not_contains": "Error" }
            ]
        });
        let req: BatchActionRequest = serde_json::from_value(json_req).unwrap();
        let seg: Vec<(usize, &BatchStep)> = req.steps.iter().enumerate().collect();
        let cfg = ComputerUseConfig::default();

        let (payload, mapping) =
            compile_run_steps_segment(&req, Some((844, 10725)), &seg, &cfg, true).unwrap();
        assert_eq!(payload["pid"], 844);
        assert_eq!(payload["window_id"], 10725);
        assert_eq!(payload["observe"]["since"], "latest");
        assert_eq!(payload["observe"]["include_screenshot"], false);
        assert_eq!(mapping.len(), 5);

        let steps = payload["steps"].as_array().unwrap();
        assert_eq!(steps[0]["tool"], "set_value");
        assert_eq!(steps[0]["args"]["role"], "textfield");
        assert_eq!(steps[0]["args"]["value"], "ada@example.com");

        assert_eq!(steps[1]["tool"], "double_click");
        assert_eq!(steps[1]["args"]["element_token"], "s0000002a:14");
        assert!(steps[1]["args"].get("element_id").is_none());

        assert_eq!(steps[2]["tool"], "scroll");
        assert_eq!(steps[2]["args"]["direction"], "down");
        assert_eq!(steps[2]["args"]["amount"], 3);
        assert!(steps[2]["args"].get("dx").is_none());

        assert_eq!(steps[3]["wait_for"]["text"], "Saved");
        assert_eq!(steps[4]["expect"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn matches_system_ocr_visual_region_center_without_local_vlm() {
        let mock_regions = json!({
            "regions": [
                { "kind": "text", "text": "Cancel", "bounds": { "x": 100, "y": 400, "width": 80, "height": 30 } },
                { "kind": "text", "text": "Export PNG", "bounds": { "x": 240, "y": 400, "width": 120, "height": 30 } }
            ]
        });
        let matched = match_visual_region_center(&mock_regions, "export").unwrap();
        assert_eq!(matched, (300, 415, "Export PNG".to_string()));
    }

    #[test]
    fn compiler_propagates_from_zoom_and_browser_bridge_defaults_to_background_safe_dom_event() {
        let json_req = json!({
            "app": "Figma",
            "steps": [
                { "action": "click", "x": 142, "y": 88, "fromZoom": true }
            ]
        });
        let req: BatchActionRequest = serde_json::from_value(json_req).unwrap();
        let seg: Vec<(usize, &BatchStep)> = req.steps.iter().enumerate().collect();
        let (payload, _) = compile_run_steps_segment(
            &req,
            Some((500, 900)),
            &seg,
            &ComputerUseConfig::default(),
            false,
        )
        .unwrap();
        assert_eq!(payload["steps"][0]["args"]["from_zoom"], true);

        let (tool, args) = build_browser_tool_call(
            &BrowserRequest {
                action: Some("click".to_string()),
                target_id: Some("bt_1".to_string()),
                tab_id: Some("tab_2".to_string()),
                element_ref: Some("p3:7".to_string()),
                ..BrowserRequest::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(tool, "browser_click");
        assert_eq!(args["input_route"], "dom_event");
        assert_eq!(args["ref"], "p3:7");
    }

    #[test]
    fn drag_timing_is_in_window_points_and_checks_both_endpoints() {
        let session = Some("motion-scale");
        let window = (51781, 61892);
        let args_for = |x: f64, end: f64, zoom: bool, duration: Option<u64>| {
            let req: BatchActionRequest = serde_json::from_value(json!({
                "session":session, "steps":[{"action":"drag","fromX":x,"fromY":8,
                "toX":end,"toY":8,"durationMs":duration,"fromZoom":zoom,"captureId":"motion"}]
            })).unwrap();
            compile_run_steps_segment(
                &req, Some(window), &[(0, &req.steps[0])], &ComputerUseConfig::default(), false
            ).map(|(p, _)| p["steps"][0]["args"].clone())
        };
        for width in [400, 800, 1600] {
            let scale = f64::from(width) / 800.0;
            let snap = json!({"structuredContent":{"capture_id":"motion","screenshot":"test",
                "screenshot_scale":2,"screenshot_width":width,"screenshot_height":width/2,
                "window_bounds":{"width":800,"height":400}}});
            remember_capture(session, window.0, window.1, &snap);
            let args = args_for(20.0*scale, 420.0*scale, false, None).unwrap();
            assert_eq!(args["duration_ms"], 233);
            assert_eq!(args["steps"], 21);
            assert_eq!(args["to_x"], 420.0*scale);
            assert!(args_for(0.0, width as f64, false, None).is_err());
            assert!(args_for(-0.1, 10.0, false, Some(300)).is_err());
        }
        window_cache().get(&(effective_session(session), window.0, window.1)).unwrap().zoom =
            Some(ZoomProjection {origin:[100.0, 40.0], extent:[1000.0, 200.0], output:[500, 100]});
        let zoomed = args_for(10.0, 410.0, true, None).unwrap();
        assert_eq!(zoomed["duration_ms"], 233);
        assert_eq!(zoomed["from_zoom"], true);
        assert_eq!(args_for(1.0, 10.0, true, Some(520)).unwrap()["duration_ms"], 520);
        assert!(args_for(500.0, 0.0, true, None).is_err());
        invalidate_window_cache_for_session(session);
    }

    #[test]
    fn drag_validates_capture_locally_and_defaults_to_background() {
        remember_window_capture_id(Some("drag-test"), 12, 34, "cap_42");
        let json_req = json!({
            "session":"drag-test",
            "app": "Figma",
            "steps": [
                { "action": "click", "x": 100, "y": 200, "captureId": "cap_42" },
                { "action": "drag", "fromX": 10.0, "fromY": 20.0, "toX": 110.0, "toY": 120.0, "captureId": "cap_42" }
            ]
        });
        let req: BatchActionRequest = serde_json::from_value(json_req).unwrap();
        let seg: Vec<(usize, &BatchStep)> = req.steps.iter().enumerate().collect();
        let (payload, _) = compile_run_steps_segment(
            &req,
            Some((12, 34)),
            &seg,
            &ComputerUseConfig::default(),
            false,
        )
        .unwrap();
        assert_eq!(payload["steps"][0]["args"]["capture_id"], "cap_42");
        assert_eq!(payload["steps"][1]["args"]["delivery_mode"], "background");
        assert!(payload["steps"][1]["args"].get("capture_id").is_none());
        remember_window_capture_id(Some("drag-test"), 12, 34, "newer");
        assert!(compile_run_steps_segment(
            &req,
            Some((12, 34)),
            &seg,
            &ComputerUseConfig::default(),
            false
        )
        .is_err());
        assert_eq!(payload["steps"][1]["args"]["duration_ms"], 176);
        assert_eq!(payload["steps"][1]["args"]["steps"], 16);
    }

    #[test]
    fn browser_select_compiles_with_value_or_label() {
        let (tool, args) = build_browser_tool_call(
            &BrowserRequest {
                action: Some("select".to_string()),
                target_id: Some("bt_1".to_string()),
                tab_id: Some("tab_2".to_string()),
                element_ref: Some("p3:9".to_string()),
                label: Some("Pro Plan".to_string()),
                ..BrowserRequest::default()
            },
            None,
        )
        .unwrap();
        assert_eq!(tool, "browser_select");
        assert_eq!(args["label"], "Pro Plan");
        assert_eq!(args["ref"], "p3:9");
    }

    #[test]
    fn healing_hint_and_step_builder_cover_stale_pixel_and_foreground() {
        let stale_val = json!({ "ok": false, "code": "stale" });
        assert_eq!(
            detect_healing_hint(Some(&stale_val), None, false),
            Some(HealingHint::StaleToken)
        );

        let click_step: BatchStep = serde_json::from_value(json!({
            "action": "click",
            "elementToken": "s0000001a:5",
            "role": "button",
            "name": "Save",
            "x": 120,
            "y": 40
        }))
        .unwrap();
        let healed_stale = build_healed_step(&click_step, &HealingHint::StaleToken).unwrap();
        let healed_json = serde_json::to_value(&healed_stale).unwrap();
        assert!(healed_json.get("element_token").is_none() || healed_json["element_token"].is_null());
        assert_eq!(healed_json["role"], "button");
        assert_eq!(healed_json["name"], "Save");

        let px_val = json!({ "effect": "suspected_noop", "escalation": { "recommended": "px" } });
        assert_eq!(
            detect_healing_hint(Some(&px_val), None, false),
            Some(HealingHint::EscalatePixel)
        );
        let healed_px = build_healed_step(&click_step, &HealingHint::EscalatePixel).unwrap();
        let px_json = serde_json::to_value(&healed_px).unwrap();
        assert_eq!(px_json["x"], 120);
        assert_eq!(px_json["y"], 40);
        assert!(px_json["role"].is_null());

        let fg_val = json!({ "escalation": { "recommended": "foreground" } });
        assert_eq!(detect_healing_hint(Some(&fg_val), None, false), None);
        assert_eq!(
            detect_healing_hint(Some(&fg_val), None, true),
            Some(HealingHint::EscalateForeground)
        );
    }

    #[test]
    fn stuck_guard_detects_repeated_unchanged_window_state_and_resets_on_change() {
        let s = "test-stuck-guard-session-unique";
        let state_a = json!({ "title": "Editor", "elements": [{ "id": "1" }] });
        let state_b = json!({ "title": "Editor", "elements": [{ "id": "1" }, { "id": "2" }] });

        assert_eq!(update_stuck_guard(s, 77, 88, &state_a, false), (false, 0));
        assert_eq!(update_stuck_guard(s, 77, 88, &state_a, false), (false, 1));
        assert_eq!(update_stuck_guard(s, 77, 88, &state_a, false), (true, 2));
        assert_eq!(update_stuck_guard(s, 77, 88, &state_b, false), (false, 0));
    }

    #[test]
    fn detects_uninstalled_perception_extension_errors() {
        assert!(looks_like_perception_not_installed("not_installed: cua-perception"));
        assert!(looks_like_perception_not_installed("Unknown tool: parse_visual_regions"));
        assert!(!looks_like_perception_not_installed("window_id_not_found"));
    }

    #[test]
    fn window_selector_skips_login_and_home_popups_in_same_pid_apps_unless_explicitly_filtered() {
        let windows = vec![
            json!({ "pid": 200, "window_id": 10, "title": "Q4报表.xlsx - WPS Office", "subrole": "AXStandardWindow", "on_current_space": true, "is_on_screen": true, "z_index": 3, "bounds": { "width": 1280, "height": 800 } }),
            json!({ "pid": 200, "window_id": 11, "title": "账号登录", "subrole": "AXDialog", "on_current_space": true, "is_on_screen": true, "z_index": 20, "bounds": { "width": 420, "height": 520 } }),
            json!({ "pid": 200, "window_id": 12, "title": "首页", "subrole": "AXStandardWindow", "on_current_space": true, "is_on_screen": true, "z_index": 15, "bounds": { "width": 1000, "height": 700 } }),
        ];
        assert_eq!(select_best_window_candidate(&windows, None), Some((200, 10)));
        assert_eq!(select_best_window_candidate(&windows, Some("账号登录")), Some((200, 11)));
    }

    #[test]
    fn click_retires_only_its_own_capture_binding() {
        let sess = Some("cid-lease");
        remember_window_capture_id(sess, 1, 2, "fresh");
        retire_click_capture(
            "click",
            &json!({"target":{"pid":1,"window_id":2},"capture_id":"old"}),
            sess,
        );
        assert_eq!(
            cached_window_capture_id(sess, 1, 2).as_deref(),
            Some("fresh")
        );
        retire_click_capture(
            "run_steps",
            &json!({"pid":1,"window_id":2,"steps":[{"tool":"click","args":{"capture_id":"fresh"}}]}),
            sess,
        );
        assert!(cached_window_capture_id(sess, 1, 2).is_none());
    }

    #[test]
    fn zoom_input_maps_unscaled_clipped_and_resampled_crops() {
        let original = CaptureSize {image:[840,524], logical:[420.0,262.0], native:[840.0,524.0]};
        let req = ZoomRequest {x1:100.0,y1:60.0,x2:200.0,y2:90.0,..Default::default()};
        let crop = ZoomProjection::from_crop(&req,&json!({"width":140,"height":42}),original).unwrap();
        assert_eq!(crop.project(70, 21).unwrap(), (150, 75));
        assert!(crop.project(140,21).is_err());
        assert!(ZoomProjection::from_crop(&req,&json!({"width":130,"height":42}),original).is_none());
        let clipped = ZoomRequest {x1:10.0,y1:10.0,x2:260.0,y2:180.0,..Default::default()};
        let crop = ZoomProjection::from_crop(&clipped,&json!({"width":310,"height":214}),original).unwrap();
        assert_eq!(crop.project(0,0).unwrap(),(0,0));
        let small = CaptureSize {image:[511,319],..original};
        let whole = ZoomRequest {x2:511.0,y2:319.0,..Default::default()};
        let crop = ZoomProjection::from_crop(&whole,&json!({"width":500,"height":312}),small).unwrap();
        assert_eq!(crop.project(499,311).unwrap(),(510,318));
        assert_eq!(crop.project(250,156).unwrap(),(256,160));
        assert!(crop.project(-1,0).is_err());
        let invalid = ZoomRequest {x2:512.0,..whole};
        assert!(ZoomProjection::from_crop(&invalid,&json!({"width":500,"height":312}),small).is_none());
    }

    #[test]
    fn reject_duplicate_capture_before_dispatch() {
        let req: BatchActionRequest = serde_json::from_value(json!({"steps":[
            {"action":"click","x":5,"y":6,"captureId":"shot"},
            {"action":"right_click","x":9,"y":20,"captureId":"shot"}
        ]}))
        .unwrap();
        let steps: Vec<_> = req.steps.iter().enumerate().collect();
        let result = compile_run_steps_segment(
            &req,
            Some((1, 2)),
            &steps,
            &ComputerUseConfig::default(),
            false,
        );
        assert!(result.unwrap_err().contains("同一截图"));
    }

    #[test]
    fn change_requires_evidence_from_the_requested_snapshot() {
        let state = json!({"since":"s1","since_status":"too_much_changed"});
        assert_eq!(observed_change(&state, "s1"), Some(true));
        assert_eq!(observed_change(&state, "s2"), None);
        assert_eq!(
            observed_change(&json!({"since":"s1","since_status":"no_change"}), "s1"),
            Some(false)
        );
        assert_eq!(
            observed_change(&json!({"since":"s1","since_status":"expired"}), "s1"),
            None
        );
        assert_eq!(
            observed_change(
                &json!({"since":"s1","diff_counts":{"added":0,"changed":1,"removed":0}}),
                "s1"
            ),
            Some(true)
        );
    }

    #[test]
    fn compiler_auto_attaches_cached_capture_id_for_raw_pixel_steps_but_not_from_zoom() {
        let sess = "test-capture-id-auto-attach";
        remember_window_capture_id(Some(sess), 321, 654, "cap_wps_99");

        let json_req = json!({
            "session": sess,
            "steps": [
                { "action": "click", "role":"button", "name":"OK" },
                { "action": "click", "x": 120, "y": 44, "fromZoom": true },
                { "action": "double_click", "x": 400, "y": 200 },
                { "action": "type", "x": 300, "y": 180, "text": "hello" }
            ]
        });
        let req: BatchActionRequest = serde_json::from_value(json_req).unwrap();
        let seg: Vec<(usize, &BatchStep)> = req.steps.iter().enumerate().collect();
        let (payload, _) = compile_run_steps_segment(
            &req,
            Some((321, 654)),
            &seg,
            &ComputerUseConfig::default(),
            false,
        )
        .unwrap();
        let steps = payload["steps"].as_array().unwrap();
        assert!(steps[0]["args"].get("capture_id").is_none());
        assert_eq!(steps[1]["args"]["from_zoom"], true);
        assert!(steps[1]["args"].get("capture_id").is_none());
        assert_eq!(steps[2]["args"]["capture_id"], "cap_wps_99");
        assert_eq!(steps[2]["tool"], "click");
        assert_eq!(steps[2]["args"]["count"], 2);
        assert_eq!(steps[3]["tool"], "type_text");
        assert_eq!(steps[3]["args"], json!({"text":"hello","x":300,"y":180}));
        assert_eq!(steps.len(), 4);
        assert!(validate_current_capture(Some("other"), Some("cap_wps_99")).is_err());
        assert!(validate_current_capture(Some("cap_wps_99"), None).is_err());
    }

    #[test]
    fn healing_hint_and_warnings_detect_off_space_or_ax_unresolved() {
        let err_val = json!({
            "ok": false,
            "steps": [{ "ok": false, "code": "off_space_or_ax_unresolved" }]
        });
        assert_eq!(detect_healing_hint(Some(&err_val), None, false), None);
        assert_eq!(
            detect_healing_hint(Some(&err_val), None, true),
            Some(HealingHint::EscalateForeground)
        );
        assert_eq!(
            detect_healing_hint(None, Some("failed: off_space_or_ax_unresolved"), true),
            Some(HealingHint::EscalateForeground)
        );
        let warnings = extract_action_quality_warnings(&err_val);
        assert!(warnings.iter().any(|w| w.contains("off_space_or_ax_unresolved")));
    }

    #[test]
    fn decode_image_dimensions_parses_png_and_jpeg_headers_accurately() {
        // Minimal valid PNG header (IHDR: 1280x720)
        let mut png = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, // signature
            0, 0, 0, 13, // IHDR length
            b'I', b'H', b'D', b'R',
        ];
        png.extend_from_slice(&1280u32.to_be_bytes());
        png.extend_from_slice(&720u32.to_be_bytes());
        let png_b64 = base64::engine::general_purpose::STANDARD.encode(&png);
        assert_eq!(decode_image_dimensions_from_base64(&png_b64), Some((1280, 720)));

        // Minimal JPEG SOI + APP0 + SOF0 (960x640)
        let jpeg = vec![
            0xFF, 0xD8, // SOI
            0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, // APP0 (len=4)
            0xFF, 0xC0, 0x00, 0x0B, 0x08, // SOF0 (len=11, precision=8)
            0x02, 0x80, // height = 640
            0x03, 0xC0, // width = 960
            0x03, 0x01, 0x11, 0x00,
        ];
        let jpeg_b64 = format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&jpeg)
        );
        assert_eq!(decode_image_dimensions_from_base64(&jpeg_b64), Some((960, 640)));

        // extract_screenshot_and_size prefers decoded image pixel size over stale/missing metadata
        let payload = json!({
            "screenshot": png_b64,
            "width": 2560,
            "height": 1440
        });
        let (_, w, h) = extract_screenshot_and_size(&payload).unwrap();
        assert_eq!((w, h), (1280, 720));
    }

    #[test]
    fn fingerprint_strips_volatile_snapshot_ids_and_token_prefixes_for_reliable_stuck_detection() {
        let snap1 = json!({
            "snapshot_id": "s0000003c",
            "capture_id": "cap_1",
            "duration_ms": 18,
            "elements": [{ "element_token": "s0000003c:14", "role": "button", "name": "Save" }]
        });
        let snap2 = json!({
            "snapshot_id": "s0000003d",
            "capture_id": "cap_2",
            "duration_ms": 42,
            "elements": [{ "element_token": "s0000003d:14", "role": "button", "name": "Save" }]
        });
        assert_eq!(fingerprint_state(&snap1), fingerprint_state(&snap2));
    }

    #[test]
    fn ocr_matching_prefers_tightest_normalized_match_supports_nth_and_fuzzy_tolerance() {
        let regions = json!({
            "regions": [
                { "text": "点击保存按钮以继续操作", "confidence": 0.99, "bounds": { "x": 10, "y": 10, "width": 200, "height": 20 } },
                { "text": "保 存...", "confidence": 0.92, "bounds": { "x": 300, "y": 400, "width": 60, "height": 28 } },
                { "text": "保存", "confidence": 0.98, "bounds": { "x": 500, "y": 400, "width": 60, "height": 28 } },
                { "text": "Settings", "confidence": 0.95, "bounds": { "x": 100, "y": 80, "width": 80, "height": 24 } }
            ]
        });
        // Exact normalized match with highest confidence wins over long sentence
        let first = match_visual_region_center_nth(&regions, "保存", 0).unwrap();
        assert_eq!(first, (530, 414, "保存".to_string()));
        // nth=1 selects the second normalized exact match ("保 存...")
        let second = match_visual_region_center_nth(&regions, "保存", 1).unwrap();
        assert_eq!(second, (330, 414, "保 存...".to_string()));
        // Fuzzy 1-char OCR noise tolerance ("Sett1ngs" matches "Settings")
        let fuzzy = match_visual_region_center_nth(&regions, "Sett1ngs", 0).unwrap();
        assert_eq!(fuzzy, (140, 92, "Settings".to_string()));
    }

    #[test]
    fn window_cache_bounds_churn_and_keeps_recent_windows() {
        let mut cache = WindowCache::default();
        let key = |id| ("cache-churn".to_string(), 123, id);
        for id in 0..MAX_TRACKED_WINDOWS as i64 {
            cache.get_or_insert(key(id)).capture_id = Some(id.to_string());
        }
        cache.entries.get_mut(&key(0)).unwrap().0 -= Duration::from_secs(2);
        cache.entries.get_mut(&key(1)).unwrap().0 -= Duration::from_secs(1);
        assert!(cache.get(&key(0)).is_some());
        cache.get_or_insert(key(999));
        assert!(cache.get(&key(1)).is_none());
        assert_eq!(cache.get(&key(0)).unwrap().capture_id.as_deref(), Some("0"));
        for id in 1000..5000 {
            cache.get_or_insert(key(id));
        }
        assert_eq!(cache.entries.len(), MAX_TRACKED_WINDOWS);
    }

    #[test]
    fn oversized_snapshot_respects_element_anchor_limit() {
        let md = (0..2048)
            .map(|i| format!("[s:{i}] button \"ok\"\n"))
            .collect::<String>();
        let count =
            remember_snapshot_element_anchors(Some("large"), 77, 7, &json!({"tree_markdown": md}));
        assert_eq!(count, MAX_ELEMENT_ANCHORS_PER_WINDOW);
        assert!(lookup_element_anchor(Some("large"), 77, 7, "s:0").is_some());
        assert!(lookup_element_anchor(Some("large"), 77, 7, "s:1024").is_none());
    }

    #[test]
    fn window_resolution_cache_remembers_and_invalidates_per_session() {
        let sess = Some("test-win-cache-sess");
        invalidate_window_cache_for_session(sess);
        assert_eq!(cached_resolved_window(sess, Some("WeChat"), None), None);
        remember_resolved_window(sess, Some("WeChat"), None, 4242, 999);
        assert_eq!(
            cached_resolved_window(sess, Some("wechat"), None),
            Some((4242, 999))
        );
        invalidate_window_cache_for_session(sess);
        assert_eq!(cached_resolved_window(sess, Some("WeChat"), None), None);
    }

    #[test]
    fn visual_ocr_healing_hint_and_step_builder_cover_ax_miss_and_fallback_target() {
        let err_val = json!({ "ok": false, "code": "element_not_found" });
        assert_eq!(
            detect_healing_hint(Some(&err_val), None, false),
            Some(HealingHint::EscalateVisualOcr)
        );
        let click_step = BatchStep::Click {
            element_token: Some("s0000001a:5".to_string()),
            role: Some("button".to_string()),
            name: Some("Send".to_string()),
            nth: Some(1),
            x: None,
            y: None,
            from_zoom: false,
            capture_id: None,
            button: None,
            clicks: None,
            ax_action: None,
            modifiers: vec![],
            delivery_mode: None,
            fallback_visual_target: Some("发送".to_string()),
            timeout_ms: None,
            expect_change: false,
        };
        assert_eq!(
            extract_visual_fallback_target(&click_step),
            Some(("发送".to_string(), Some(1)))
        );
        let healed =
            build_visual_healed_step(&click_step, 412, 298, Some("cap_ocr_1".to_string())).unwrap();
        match healed {
            BatchStep::Click {
                element_token,
                role,
                name,
                x,
                y,
                capture_id,
                ..
            } => {
                assert_eq!(element_token, None);
                assert_eq!(role, None);
                assert_eq!(name, None);
                assert_eq!((x, y), (Some(412), Some(298)));
                assert_eq!(capture_id.as_deref(), Some("cap_ocr_1"));
            }
            _ => panic!("expected Click"),
        }
    }

    #[test]
    fn element_anchor_cache_parses_elements_and_markdown_and_heals_token_only_steps() {
        let sess = Some("test-anchor-cache-sess");
        let snap = json!({
            "snapshot_id": "s0000009f",
            "elements": [
                {
                    "element_token": "s0000009f:12",
                    "role": "button",
                    "name": "提交订单",
                    "bounds": { "x": 200, "y": 300, "width": 100, "height": 40 }
                }
            ],
            "tree_markdown": "[18] textfield \"收件人\"\n[s0000009f:21] checkbox \"同意协议\""
        });
        let cached_count = remember_snapshot_element_anchors(sess, 901, 2002, &snap);
        assert_eq!(cached_count, 3);

        let a12 = lookup_element_anchor(sess, 901, 2002, "s0000009f:12").unwrap();
        assert_eq!(a12.role.as_deref(), Some("button"));
        assert_eq!(a12.name.as_deref(), Some("提交订单"));
        assert_eq!((a12.x, a12.y), (Some(250), Some(320)));

        let a18 = lookup_element_anchor(sess, 901, 2002, "s0000009f:18").unwrap();
        assert_eq!(a18.role.as_deref(), Some("textfield"));
        assert_eq!(a18.name.as_deref(), Some("收件人"));

        let token_only_click: BatchStep = serde_json::from_value(json!({
            "action": "click",
            "elementToken": "s0000009f:12"
        }))
        .unwrap();
        // Without anchor, stale healing cannot recover a token-only step
        assert!(build_healed_step(&token_only_click, &HealingHint::StaleToken).is_none());
        // With cached anchor, stale healing backfills (role, name) and strips stale token
        let healed_stale =
            build_healed_step_with_anchor(&token_only_click, &HealingHint::StaleToken, Some(&a12))
                .unwrap();
        let hs_json = serde_json::to_value(&healed_stale).unwrap();
        assert!(hs_json["element_token"].is_null());
        assert_eq!(hs_json["role"], "button");
        assert_eq!(hs_json["name"], "提交订单");

        // EscalatePixel backfills (x, y) from cached anchor
        let healed_px = build_healed_step_with_anchor(
            &token_only_click,
            &HealingHint::EscalatePixel,
            Some(&a12),
        )
        .unwrap();
        let px_json = serde_json::to_value(&healed_px).unwrap();
        assert_eq!(px_json["x"], 250);
        assert_eq!(px_json["y"], 320);

        // OCR fallback extracts label from cached anchor when step has no explicit name
        assert_eq!(
            extract_visual_fallback_target_with_anchor(&token_only_click, Some(&a12)),
            Some(("提交订单".to_string(), None))
        );
    }

    #[test]
    fn batch_clipboard_backup_and_stale_window_detection_work() {
        let steps_with_paste: Vec<BatchStep> = serde_json::from_value(json!([
            { "action": "click", "role": "textfield", "name": "Title" },
            { "action": "paste", "text": "第一段" },
            { "action": "paste", "text": "第二段", "restoreClipboard": true }
        ]))
        .unwrap();
        assert!(batch_needs_clipboard_backup(&steps_with_paste));

        let steps_no_restore: Vec<BatchStep> = serde_json::from_value(json!([
            { "action": "paste", "text": "覆盖剪贴板", "restoreClipboard": false }
        ]))
        .unwrap();
        assert!(!batch_needs_clipboard_backup(&steps_no_restore));

        assert!(looks_like_window_not_found("window_id_not_found: 9981"));
        assert!(looks_like_window_not_found("stale_window handle"));
        assert!(!looks_like_window_not_found("element_not_found"));
    }

    #[tokio::test]
    async fn browser_pause_returns_prefix_without_dispatching_the_suffix() {
        let gate = crate::computer_use::control::Control::default();
        let req = serde_json::from_value(json!({
            "action":"batch","targetId":"fixture","tabId":"dummy",
            "steps":[{"action":"wait_ms","ms":5000},{"action":"invalid"}]
        })).unwrap();
        let job = gate.run(desktop_browser(&req));
        tokio::pin!(job);
        tokio::select! {
            biased;
            _ = &mut job => panic!("wait should be pending"),
            _ = tokio::task::yield_now() => (),
        }
        gate.pause(true);
        gate.pause(false);
        let report = tokio::time::timeout(Duration::from_millis(500), job)
            .await.unwrap().unwrap().unwrap();
        assert_eq!(report["ok"], false);
        assert_eq!(report["completedSteps"], 0);
        assert_eq!(report["steps"], json!([]));
        assert!(report["error"].as_str().unwrap().contains("COMPUTER_USE_PAUSED"));
    }

    #[test]
    fn browser_batch_step_compiler_supports_chained_actions_and_wait_ms() {
        let wait_step: BrowserBatchStep = serde_json::from_value(json!({
            "action": "wait_ms",
            "ms": 250
        }))
        .unwrap();
        assert!(compile_browser_batch_step("bt_1", "tab_1", &wait_step)
            .unwrap()
            .is_none());

        let type_step: BrowserBatchStep = serde_json::from_value(json!({
            "action": "type",
            "ref": "p1:4",
            "text": "hello@wise.dev",
            "replace": true
        }))
        .unwrap();
        let (tool, args) = compile_browser_batch_step("bt_1", "tab_1", &type_step)
            .unwrap()
            .unwrap();
        assert_eq!(tool, "browser_type");
        assert_eq!(args["target_id"], "bt_1");
        assert_eq!(args["tab_id"], "tab_1");
        assert_eq!(args["ref"], "p1:4");
        assert_eq!(args["text"], "hello@wise.dev");
        assert_eq!(args["replace"], true);

        let click_step: BrowserBatchStep = serde_json::from_value(json!({
            "action": "click",
            "ref": "p1:8"
        }))
        .unwrap();
        let (click_tool, click_args) = compile_browser_batch_step("bt_1", "tab_1", &click_step)
            .unwrap()
            .unwrap();
        assert_eq!(click_tool, "browser_click");
        assert_eq!(click_args["input_route"], "dom_event");
    }

    #[test]
    fn exact_window_id_and_title_do_not_drift_to_the_frontmost_document() {
        let windows = vec![
            json!({"pid":1,"window_id":1,"app_name":"Editor","title":"Draft copy","z_index":9}),
            json!({"pid":1,"window_id":2,"app_name":"Editor","title":"Draft","z_index":1}),
        ];
        assert_eq!(
            select_requested_window(&windows, Some(2), None),
            Some((1, 2))
        );
        assert_eq!(
            select_requested_window(&windows, None, Some("Draft")),
            Some((1, 2))
        );
        assert_eq!(select_requested_window(&windows, Some(3), None), None);
        assert_eq!(
            select_requested_window(&windows, None, Some("Editor")),
            None
        );
    }

    #[test]
    fn recovery_is_scoped_to_the_failed_step_and_keeps_the_real_observation() {
        let raw = crate::computer_use::mcp_client::unpack_mcp_tool_call_result("run_steps", json!({
            "isError": true,
            "structuredContent": {
                "failed_step":1, "executed":2,
                "steps":[
                    {"index":0,"ok":true,"message":"Inserted stale text"},
                    {"index":1,"ok":false,"code":"not_found","phase":"find","message":"no button"}
                ],
                "observation":{"ok":true,"state":{"snapshot_id":"s0042","tree_markdown":"[3] AXButton \"保存\"","screenshot":"large"}}
            }
        })).unwrap();
        let map = vec![
            (3, "type".to_owned()),
            (4, "click".to_owned()),
            (5, "press".to_owned()),
        ];
        let (steps, state, err) = parse_run_steps_response(&raw, &map, 80);
        assert_eq!(
            steps.iter().map(|s| (s.index, s.ok)).collect::<Vec<_>>(),
            vec![(3, true), (4, false)]
        );
        assert_eq!(err.as_deref(), Some("no button"));
        let state = state.unwrap();
        assert!(state.get("screenshot").is_none());
        assert_eq!(state["snapshot_id"], "s0042");
        assert_eq!(
            failed_action_hint(&raw, &map, false),
            Some(HealingHint::EscalateVisualOcr)
        );
        let mut successful = raw;
        successful["steps"][1]["ok"] = json!(true);
        assert_eq!(failed_action_hint(&successful, &map, true), None);
    }

    #[test]
    fn missing_truncated_and_out_of_order_receipts_never_pass() {
        let map = vec![(0, "type".to_owned()), (1, "click".to_owned())];
        for raw in [
            json!({}),
            json!({"ok":true,"steps":[]}),
            json!({"ok":true,"steps":[{"ok":true}]}),
            json!({"ok":true,"steps":[{"ok":true,"index":1},{"ok":true,"index":0}]}),
            json!({"steps":[{"ok":true},{"message":"maybe"}]}),
        ] {
            let (steps, _, err) = parse_run_steps_response(&raw, &map, 10);
            assert!(err.is_some() && !steps.last().unwrap().ok, "{raw}");
        }
    }

    #[test]
    fn failed_submit_cannot_replay_a_successful_insertion() {
        let raw = json!({"ok":false,"failed_step":1,"steps":[{"ok":true},{"ok":false,"code":"stale_token"}]});
        let map = vec![(2, "type".into()), (2, "type_submit".into())];
        let (steps, _, err) = parse_run_steps_response(&raw, &map, 10);
        assert_eq!(steps.len(), 1);
        assert!(!steps[0].ok && err.is_some());
        assert_eq!(failed_action_hint(&raw, &map, true), None);
    }

    #[test]
    fn click_requires_exact_unambiguous_visible_text_and_valid_geometry() {
        let regions = json!({"regions":[
            {"text":"不保存","x":9,"y":12},
            {"text":"保存","x":300,"y":80,"confidence":0.99},
            {"text":"保 存…","x":100,"y":80,"confidence":0.86},
            {"text":"删除","x":10,"y":34,"confidence":0.3},
            {"text":"退出","x":500,"y":34}
        ]});
        let pick = |label, nth| visual_click_point(&regions, label, nth, 500, 200);
        assert!(pick("保存", None).is_err());
        assert_eq!(pick("保存", Some(0)).unwrap().unwrap().0, 100);
        assert_eq!(pick("保存", Some(1)).unwrap().unwrap().0, 300);
        assert!(pick("保存", Some(2)).unwrap().is_none());
        assert!(pick("保存文件", None).unwrap().is_none());
        assert!(pick("删除", None).is_err());
        assert!(pick("退出", None).is_err());
        assert!(visual_click_point(
            &json!([{"text":"不保存","x":10,"y":10}]),
            "保存",
            None,
            50,
            50
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn ax_field_values_and_screen_points_are_not_click_anchors() {
        let (_, a) = parse_markdown_anchor_line(
            r#"- [1] AXTextField = "Ada" (姓名) [id=name]"#,
            Some("s12"),
        )
        .unwrap();
        assert_eq!(a.name.as_deref(), Some("姓名"));
        let snap = json!({"elements":[{"role":"AXButton","label":"Save","element_token":"s12:2","frame":{"x":2000,"y":190,"w":120,"h":36}}]});
        remember_snapshot_element_anchors(Some("frame-test"), 81, 33, &snap);
        let a = lookup_element_anchor(Some("frame-test"), 81, 33, "s12:2").unwrap();
        assert_eq!((a.x, a.y), (None, None));
        assert_eq!(a.name.as_deref(), Some("Save"));
        invalidate_window_cache_for_session(Some("frame-test"));
        assert!(lookup_element_anchor(Some("frame-test"), 81, 33, "s12:2").is_none());
    }

    #[test]
    fn unchanged_driver_diff_is_stable_across_new_snapshot_ids() {
        let diff = |sid: &str| {
            json!({"since_status":"no_change","since":sid,"invalidated_snapshot_ids":[sid],
            "tree_diff":format!("no change since {sid}"),"window_title":"Document"})
        };
        assert_eq!(
            fingerprint_state(&diff("s0010")),
            fingerprint_state(&diff("s0011"))
        );
    }

    #[test]
    fn named_click_wait_is_bounded_and_fallback_label_is_guarded() {
        let req: BatchActionRequest = serde_json::from_value(json!({"steps":[
            {"action":"click","name":"A","fallbackVisualTarget":"A"},
            {"action":"click","name":"B","timeoutMs":0},
            {"action":"click","name":"C","timeoutMs":30000},
            {"action":"click","name":"D"},
            {"action":"click","name":"E","fallbackVisualTarget":"确认支付"}
        ]}))
        .unwrap();
        let cfg = ComputerUseConfig::default();
        assert!(guard_batch_safety(&cfg, &req).is_err());
        let seg = req.steps.iter().enumerate().collect::<Vec<_>>();
        let (payload, _) =
            compile_run_steps_segment(&req, Some((1, 2)), &seg, &cfg, false).unwrap();
        assert_eq!(payload["steps"][0]["timeout_ms"], 450);
        assert_eq!(payload["steps"][1]["timeout_ms"], 0);
        assert_eq!(payload["steps"][2]["timeout_ms"], 10000);
        assert!(payload["steps"][3].get("timeout_ms").is_none());
    }

    #[test]
    fn project_step_visual_target_scales_retina_pixels_and_resolves_element_anchors() {
        let sess = Some("proj-test-session");
        let (pid, wid) = (7711, 8822);
        {
            let mut cache = window_cache();
            let state = cache.get_or_insert((effective_session(sess), pid, wid));
            state.capture_size = Some(CaptureSize {
                image: [1280, 800],
                logical: [640.0, 400.0],
                native: [1280.0, 800.0],
            });
            state.anchors.insert(
                "s1:7".to_string(),
                ElementAnchor {
                    role: Some("button".to_string()),
                    name: Some("导出报告".to_string()),
                    x: Some(210),
                    y: Some(150),
                },
            );
        }
        let win_bounds = Some((100.0, 50.0, 640.0, 400.0));
        // 1. Screenshot pixel (640, 400) on 1280x800 image scales to logical (320, 200) -> screen (420, 250)
        let pixel_click: BatchStep = serde_json::from_value(json!({
            "action": "click",
            "x": 640,
            "y": 400
        }))
        .unwrap();
        let projected_px = project_step_visual_target(sess, pid, wid, &pixel_click, win_bounds);
        assert_eq!(projected_px.screen_pt, Some((420.0, 250.0)));

        // 2. Token-only click resolves both anchor screen coords (310, 200) and Chinese label.
        let tok_click: BatchStep = serde_json::from_value(json!({
            "action": "click",
            "elementToken": "s1:7"
        }))
        .unwrap();
        let projected_tok = project_step_visual_target(sess, pid, wid, &tok_click, win_bounds);
        assert_eq!(projected_tok.screen_pt, Some((310.0, 200.0)));
        assert_eq!(projected_tok.resolved_label.as_deref(), Some("点击「导出报告」"));
        invalidate_window_cache_for_session(sess);
    }

    #[test]
    fn capability_cache_tracks_unsupported_ax_empty_ax_and_visual_delta() {
        let sess = Some("cap-test-session");
        let (pid, wid) = (5511, 6622);
        assert!(!window_skips_native_ax(sess, pid, wid));
        assert!(!window_known_empty_ax(sess, pid, wid));

        mark_window_native_ax_unsupported(sess, pid, wid);
        assert!(window_skips_native_ax(sess, pid, wid));

        mark_window_empty_ax(sess, pid, wid, true);
        assert!(window_known_empty_ax(sess, pid, wid));
        mark_window_empty_ax(sess, pid, wid, false);
        assert!(!window_known_empty_ax(sess, pid, wid));

        assert_eq!(update_window_visual_dhash(sess, pid, wid, 0), None);
        assert_eq!(update_window_visual_dhash(sess, pid, wid, 0b11), Some(2));
        assert!(!take_window_visual_changed(sess, pid, wid));
        assert_eq!(update_window_visual_dhash(sess, pid, wid, 0b111111), Some(4));
        assert!(take_window_visual_changed(sess, pid, wid));
        assert!(!take_window_visual_changed(sess, pid, wid));

        invalidate_window_cache_for_session(sess);
        assert!(!window_skips_native_ax(sess, pid, wid));
    }

    #[test]
    fn healing_supports_set_value_paste_fallback_and_type_visual_ocr() {
        let raw = json!({ "error": "attribute_not_settable: AXValue" });
        assert_eq!(
            detect_healing_hint(Some(&raw), None, false),
            Some(HealingHint::EscalatePaste)
        );
        let sv: BatchStep = serde_json::from_value(json!({
            "action": "set_value",
            "role": "textfield",
            "name": "Email",
            "value": "hi@wise.dev"
        }))
        .unwrap();
        let healed =
            build_healed_step_with_anchor(&sv, &HealingHint::EscalatePaste, None).unwrap();
        assert!(matches!(healed, BatchStep::Type { text, .. } if text == "hi@wise.dev"));

        // Non-ASCII values must not silently degrade to ASCII typing.
        let cjk_sv: BatchStep = serde_json::from_value(json!({
            "action": "set_value",
            "role": "textfield",
            "name": "备注",
            "value": "中文内容"
        }))
        .unwrap();
        assert!(build_healed_step_with_anchor(&cjk_sv, &HealingHint::EscalatePaste, None).is_none());

        let ty: BatchStep = serde_json::from_value(json!({
            "action": "type",
            "role": "textfield",
            "name": "Search",
            "text": "wise"
        }))
        .unwrap();
        assert_eq!(
            extract_visual_fallback_target_with_anchor(&ty, None),
            Some(("Search".to_string(), None))
        );
        let vis_ty = build_visual_healed_step(&ty, 120, 80, Some("cap1".into())).unwrap();
        assert!(matches!(
            vis_ty,
            BatchStep::Type {
                x: Some(120),
                y: Some(80),
                capture_id: Some(ref c),
                element_token: None,
                role: None,
                name: None,
                ..
            } if c == "cap1"
        ));
    }
}
