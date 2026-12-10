//! High-Speed, High-Reliability Cua-Driver Execution Layer:
//! - Persistent named daemon session (`wise-cu`) so `element_token`, `capture_id`, and `since:"latest"` diffs stay live across calls
//! - Automatic background daemon self-healing (`open -n -g -a CuaDriver --args serve`) without stealing focus
//! - Native `cua-driver run_steps` compiler: collapses multi-step sequences + `wait_for`/`expect` checks + incremental diff observation into 1 daemon IPC call
//! - Full semantic verb support (`set_value`, `invoke_menu`, `hotkey`, `double_click`, `right_click`, `drag`, `role`+`name` zero-snapshot targeting)
//! - Model-neutral Apple Vision fallback (`parse_visual_regions`) when AX tree is empty/degraded (zero local LLM required)

use crate::computer_use::grounding::locate_element_visual;
use crate::computer_use::mcp_client::call_cua_mcp_persistent;
use crate::computer_use::safety::{guard_batch_safety, guard_protected_app};
use crate::computer_use::store::{insert_trajectory, record_skill_outcome_conn};
use crate::computer_use::vision_ocr::recognize_text_regions_from_base64;
use crate::computer_use::{ComputerUseConfig, GroundingProvider, DEFAULT_CUA_SESSION_NAME};
use crate::cua_driver::{ensure_cua_daemon_running, resolve_cua_driver_executable_cached};
use crate::wise_db::{unix_now_ms, WiseDb};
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

/// Cached once `parse_visual_regions` reports `not_installed` (optional frozen extension)
/// so empty AX trees never waste extra screenshot + IPC round-trips.
static PARSE_VISUAL_REGIONS_UNAVAILABLE: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone)]
struct WindowStuckState {
    last_fingerprint: String,
    unchanged_streak: u8,
}

static WINDOW_STUCK_GUARD: OnceLock<Mutex<HashMap<(String, i64, i64), WindowStuckState>>> =
    OnceLock::new();

/// Caches the most recent `capture_id` returned by `get_window_state` per `(session, pid, window_id)`
/// so subsequent screenshot-space `(x, y)` clicks/types/drags auto-attach `capture_id` for DPI-safe projection.
static LAST_WINDOW_CAPTURE_ID: OnceLock<Mutex<HashMap<(String, i64, i64), String>>> =
    OnceLock::new();

pub fn remember_window_capture_id(session: Option<&str>, pid: i64, window_id: i64, capture_id: &str) {
    let cid = capture_id.trim();
    if cid.is_empty() {
        return;
    }
    let map = LAST_WINDOW_CAPTURE_ID.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    guard.insert((effective_session(session), pid, window_id), cid.to_string());
}

pub fn cached_window_capture_id(session: Option<&str>, pid: i64, window_id: i64) -> Option<String> {
    let map = LAST_WINDOW_CAPTURE_ID.get_or_init(|| Mutex::new(HashMap::new()));
    let guard = map.lock().unwrap_or_else(|p| p.into_inner());
    guard.get(&(effective_session(session), pid, window_id)).cloned()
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
    let map = WINDOW_STUCK_GUARD.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    let key = (session.to_string(), pid, window_id);
    if verified_progress {
        guard.insert(
            key,
            WindowStuckState {
                last_fingerprint: fp,
                unchanged_streak: 0,
            },
        );
        return (false, 0);
    }
    let entry = guard.entry(key).or_insert_with(|| WindowStuckState {
        last_fingerprint: String::new(),
        unchanged_streak: 0,
    });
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
pub struct BrowserRequest {
    /// `"state"` (default) | `"prepare"` | `"navigate"` | `"click"` | `"type"` | `"dialog"`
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
    #[serde(default, alias = "delay_ms")]
    pub delay_ms: Option<u64>,
    #[serde(default)]
    pub session: Option<String>,
    pub steps: Vec<BatchStep>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BatchStep {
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

/// Invokes a `cua-driver` tool over the persistent warm MCP stdio pipe (~1-2ms IPC),
/// falling back cleanly to `cua-driver call <tool>` + daemon auto-healing if stdio initialization fails.
pub async fn call_cua_tool_with_session(
    tool_name: &str,
    args: &Value,
    session: Option<&str>,
    timeout_secs: u64,
) -> Result<Value, String> {
    let enriched = with_session(args, session);

    match call_cua_mcp_persistent(tool_name, &enriched, Duration::from_secs(timeout_secs)).await {
        Ok(val) => return Ok(val),
        Err(mcp_err) => {
            // If it's a domain/tool-level error from cua-driver itself (not a pipe/spawn failure), return directly without double-executing!
            let is_transport_failure = mcp_err.contains("无法启动持久")
                || mcp_err.contains("握手超时")
                || mcp_err.contains("管道")
                || mcp_err.contains("已关闭")
                || mcp_err.contains("已退出");
            if !is_transport_failure {
                return Err(mcp_err);
            }
        }
    }

    let bin = resolve_cua_driver_executable_cached()
        .await
        .ok_or_else(|| "未检测到 cua-driver，请先在桌面控制设置中完成安装。".to_string())?;

    let payload =
        serde_json::to_string(&enriched).map_err(|e| format!("序列化 cua-driver 参数失败：{e}"))?;

    let mut out = run_cua_cli_once(&bin, tool_name, &payload, timeout_secs).await?;
    if !out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        if looks_like_daemon_down(&stderr, &stdout) {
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

    let mut scored: Vec<((bool, bool, bool, bool, i64), i64, i64)> = Vec::new();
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
        if let Some(ref want) = needle {
            let title = w
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let app_name = w
                .get("app_name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            if !title.contains(want) && !app_name.contains(want) {
                continue;
            }
        }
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
        scored.push(((on_space, on_screen, is_primary, has_work_area, z), pid, wid));
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0));
    scored.first().map(|(_, pid, wid)| (*pid, *wid))
}

fn extract_windows_array(val: &Value) -> Vec<Value> {
    if let Some(arr) = val.as_array() {
        return arr.clone();
    }
    if let Some(arr) = val.get("windows").and_then(Value::as_array) {
        return arr.clone();
    }
    if let Some(arr) = val
        .pointer("/structuredContent/windows")
        .and_then(Value::as_array)
    {
        return arr.clone();
    }
    Vec::new()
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

    let mut list_args = Map::new();
    if let Some(p) = pid {
        list_args.insert("pid".to_string(), json!(p));
    } else if let Some(a) = app.map(str::trim).filter(|s| !s.is_empty()) {
        list_args.insert("app".to_string(), json!(a));
    } else {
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
    if let Some(pair) = select_best_window_candidate(&windows, window_title) {
        return Ok(pair);
    }

    if launch_if_needed {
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
            if let Some(pair) = select_best_window_candidate(&launched_windows, window_title) {
                return Ok(pair);
            }
            if let Some(launched_pid) = launched.get("pid").and_then(Value::as_i64) {
                let deadline = Instant::now() + Duration::from_millis(2_500);
                while Instant::now() < deadline {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    let retry = call_cua_tool_with_session(
                        "list_windows",
                        &json!({ "pid": launched_pid }),
                        session,
                        CUA_CALL_TIMEOUT_SECS,
                    )
                    .await?;
                    if let Some(pair) =
                        select_best_window_candidate(&extract_windows_array(&retry), window_title)
                    {
                        return Ok(pair);
                    }
                }
            }
        }
    }

    Err(format!(
        "未找到匹配的目标窗口（pid={:?}, app={:?}, title={:?}）。请先通过 desktop_windows 查询或传入 launchIfNeeded=true 后台启动应用。",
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
            call_cua_tool_with_session(
                "launch_app",
                &Value::Object(args),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await
        }
        "set_window_frame" => {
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

fn extract_capture_id(snap: &Value) -> Option<String> {
    snap.get("capture_id")
        .or_else(|| snap.pointer("/structuredContent/capture_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub async fn desktop_inspect(
    config: &ComputerUseConfig,
    req: &InspectRequest,
) -> Result<Value, String> {
    guard_protected_app(config, req.app.as_deref(), None)?;
    let session = req.session.as_deref();
    let (pid, window_id) = resolve_target_window(
        req.pid,
        req.window_id,
        req.app.as_deref(),
        req.window_title.as_deref(),
        req.launch_if_needed,
        session,
    )
    .await?;

    let need_capture_for_regions = req.parse_visual_regions;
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
    if !req.include_screenshot && !need_capture_for_regions {
        args.insert("include_screenshot".to_string(), json!(false));
    }

    let mut raw = call_cua_tool_with_session(
        "get_window_state",
        &Value::Object(args),
        session,
        CUA_CALL_TIMEOUT_SECS,
    )
    .await?;

    let wants_auto_regions =
        config.auto_visual_regions_on_empty_ax && snapshot_tree_looks_empty_or_degraded(&raw);
    let should_parse_regions = req.parse_visual_regions || wants_auto_regions;

    if should_parse_regions {
        let mut img_info = extract_screenshot_and_size(&raw);
        let mut cap_id = extract_capture_id(&raw);
        if img_info.is_none() {
            if let Ok(with_cap) = call_cua_tool_with_session(
                "get_window_state",
                &json!({
                    "pid": pid,
                    "window_id": window_id,
                    "include_screenshot": true,
                    "include_accessibility_tree": false,
                }),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await
            {
                if cap_id.is_none() {
                    cap_id = extract_capture_id(&with_cap);
                }
                img_info = extract_screenshot_and_size(&with_cap);
            }
        }

        let mut populated_by_native = false;
        if let Some((ref img_b64, width, height)) = img_info {
            if let Ok(regions) =
                recognize_text_regions_from_base64(img_b64, width, height, 80, 0.35).await
            {
                if let Some(obj) = raw.as_object_mut() {
                    obj.insert("visualRegions".to_string(), regions);
                    if let Some(ref cid) = cap_id {
                        obj.entry("capture_id".to_string()).or_insert_with(|| json!(cid));
                    }
                }
                populated_by_native = true;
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

    if let Some(cid) = extract_capture_id(&raw) {
        remember_window_capture_id(session, pid, window_id, &cid);
    }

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
    if req.expect.is_empty() {
        return Err("desktop_verify 需要至少 1 条 expect 断言条件".to_string());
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
            "include_screenshot": req.include_screenshot,
        }),
        session,
        CUA_CALL_TIMEOUT_SECS,
    )
    .await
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
            let _ = call_cua_tool_with_session(
                "get_window_state",
                &json!({
                    "pid": pid,
                    "window_id": window_id,
                    "include_screenshot": true,
                    "include_accessibility_tree": false,
                }),
                session,
                CUA_CALL_TIMEOUT_SECS,
            )
            .await;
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

pub async fn desktop_browser(req: &BrowserRequest) -> Result<Value, String> {
    let session = req.session.as_deref();
    let is_state_action = req.action.as_deref().unwrap_or("state") == "state";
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
    let resolved_window = resolve_target_window(
        req.pid,
        req.window_id,
        app_hint,
        req.window_title.as_deref(),
        false,
        session,
    )
    .await
    .ok();

    let timeout_ms = req.timeout_ms.unwrap_or(20_000).clamp(1_000, 45_000);
    let mut args = Map::new();
    args.insert("script".to_string(), json!(script));
    args.insert("timeout_ms".to_string(), json!(timeout_ms));
    if let Some((pid, wid)) = resolved_window {
        args.insert("pid".to_string(), json!(pid));
        args.insert("window_id".to_string(), json!(wid));
    }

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

pub fn fingerprint_state(value: &Value) -> String {
    let stripped = strip_screenshot_payload(value.clone());
    let serialized = serde_json::to_string(&stripped).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(serialized.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn extract_screenshot_and_size(value: &Value) -> Option<(String, u32, u32)> {
    let root = value.get("structuredContent").unwrap_or(value);
    let b64 = root
        .get("screenshot")
        .or_else(|| root.get("screenshot_base64"))
        .or_else(|| root.get("image_base64"))
        .or_else(|| root.get("image"))
        .or_else(|| value.get("screenshot"))
        .and_then(Value::as_str)?
        .trim()
        .to_string();
    if b64.is_empty() {
        return None;
    }
    let width = root
        .get("width")
        .or_else(|| root.pointer("/bounds/width"))
        .and_then(Value::as_u64)
        .unwrap_or(1440) as u32;
    let height = root
        .get("height")
        .or_else(|| root.pointer("/bounds/height"))
        .and_then(Value::as_u64)
        .unwrap_or(900) as u32;
    Some((b64, width, height))
}

/// Matches a target label against `parse_visual_regions` output (Apple Vision system OCR / icon regions)
/// and returns `(center_x, center_y, matched_label)` without requiring any local VLM.
pub fn match_visual_region_center(regions_payload: &Value, target: &str) -> Option<(i64, i64, String)> {
    let needle = target.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return None;
    }
    let regions = regions_payload
        .get("regions")
        .or_else(|| regions_payload.pointer("/structuredContent/regions"))
        .or_else(|| regions_payload.as_array().map(|_| regions_payload))
        .and_then(Value::as_array)?;

    let mut best: Option<(i32, i64, i64, String)> = None;
    for r in regions {
        let label = r
            .get("text")
            .or_else(|| r.get("label"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if label.is_empty() {
            continue;
        }
        let lower = label.to_ascii_lowercase();
        let score = if lower == needle {
            3
        } else if lower.contains(&needle) {
            2
        } else if needle.contains(&lower) && lower.chars().count() >= 2 {
            1
        } else {
            0
        };
        if score == 0 {
            continue;
        }

        let center = extract_region_center(r)?;
        if best.as_ref().is_none_or(|b| score > b.0) {
            best = Some((score, center.0, center.1, label.to_string()));
        }
    }
    best.map(|(_, x, y, label)| (x, y, label))
}

fn extract_region_center(region: &Value) -> Option<(i64, i64)> {
    if let (Some(cx), Some(cy)) = (
        region
            .pointer("/center/x")
            .or_else(|| region.get("x"))
            .and_then(Value::as_f64),
        region
            .pointer("/center/y")
            .or_else(|| region.get("y"))
            .and_then(Value::as_f64),
    ) {
        if region.get("width").is_none() && region.pointer("/bounds/width").is_none() {
            return Some((cx.round() as i64, cy.round() as i64));
        }
    }
    let bounds = region.get("bounds").or_else(|| region.get("frame")).unwrap_or(region);
    let x = bounds.get("x").and_then(Value::as_f64)?;
    let y = bounds.get("y").and_then(Value::as_f64)?;
    let w = bounds.get("width").and_then(Value::as_f64).unwrap_or(0.0);
    let h = bounds.get("height").and_then(Value::as_f64).unwrap_or(0.0);
    Some(((x + w * 0.5).round() as i64, (y + h * 0.5).round() as i64))
}

pub async fn locate_visual_in_window(
    config: &ComputerUseConfig,
    pid: Option<i64>,
    window_id: Option<i64>,
    target: &str,
) -> Result<Value, String> {
    let (resolved_pid, resolved_wid) =
        resolve_target_window(pid, window_id, None, None, false, None).await?;

    // Prefer native in-process macOS Apple Vision OCR whenever external VLM grounding is disabled.
    if config.grounding.provider == GroundingProvider::Disabled {
        let snap = call_cua_tool_with_session(
            "get_window_state",
            &json!({
                "pid": resolved_pid,
                "window_id": resolved_wid,
                "include_screenshot": true,
                "include_accessibility_tree": false,
            }),
            None,
            CUA_CALL_TIMEOUT_SECS,
        )
        .await?;
        let cid = extract_capture_id(&snap);
        if let Some((img_b64, width, height)) = extract_screenshot_and_size(&snap) {
            if let Ok(regions) =
                recognize_text_regions_from_base64(&img_b64, width, height, 120, 0.25).await
            {
                if let Some((x, y, matched)) = match_visual_region_center(&regions, target) {
                    return Ok(json!({
                        "x": x,
                        "y": y,
                        "matchedText": matched,
                        "captureId": cid,
                        "engine": "apple_vision_native",
                    }));
                }
            }
        }
        if !PARSE_VISUAL_REGIONS_UNAVAILABLE.load(Ordering::Relaxed) {
            if let Some(capture_id) = cid {
                match call_cua_tool_with_session(
                    "parse_visual_regions",
                    &json!({
                        "capture_id": capture_id,
                        "options": { "max_regions": 120, "min_confidence": 0.25 }
                    }),
                    None,
                    CUA_CALL_TIMEOUT_SECS,
                )
                .await
                {
                    Ok(regions) => {
                        if let Some((x, y, matched)) = match_visual_region_center(&regions, target) {
                            return Ok(json!({
                                "x": x,
                                "y": y,
                                "matchedText": matched,
                                "captureId": capture_id,
                                "engine": "cua_parse_visual_regions",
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
            "原生 Apple Vision OCR 未匹配到 `{target}`，请使用 desktop_inspect(includeScreenshot=true) 由当前主模型直接读取窗口画面定位。"
        ));
    }

    let snap = desktop_inspect(
        config,
        &InspectRequest {
            pid: Some(resolved_pid),
            window_id: Some(resolved_wid),
            include_screenshot: true,
            ..InspectRequest::default()
        },
    )
    .await?;
    let (img_b64, width, height) = extract_screenshot_and_size(&snap)
        .ok_or_else(|| "get_window_state 未返回窗口截图，无法执行视觉定位。".to_string())?;
    let point = locate_element_visual(&config.grounding, &img_b64, target, width, height).await?;
    Ok(json!({
        "x": point.x,
        "y": point.y,
        "width": width,
        "height": height,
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
    if ry.abs() >= rx.abs() {
        let dir = if ry < 0 { "up" } else { "down" };
        let notches = if ry == 0 {
            amount.unwrap_or(3)
        } else if ry.abs() > 50 {
            (ry.abs() / 80).max(1)
        } else {
            ry.abs()
        };
        (dir.to_string(), notches.clamp(1, 50))
    } else {
        let dir = if rx < 0 { "left" } else { "right" };
        let notches = if rx.abs() > 50 {
            (rx.abs() / 80).max(1)
        } else {
            rx.abs()
        };
        (dir.to_string(), notches.clamp(1, 50))
    }
}

fn can_compile_into_run_steps(step: &BatchStep) -> bool {
    !matches!(
        step,
        BatchStep::InvokeMenu { .. }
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
    let cached_cid = resolved_window
        .and_then(|(pid, wid)| cached_window_capture_id(req.session.as_deref(), pid, wid));

    for &(orig_idx, step) in segment {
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

                let tool_name = if is_right {
                    if !modifiers.is_empty() && x.is_some() && y.is_some() {
                        args.insert("modifier".to_string(), json!(modifiers));
                    }
                    "right_click"
                } else if is_double {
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

                out_steps.push(json!({ "tool": tool_name, "args": Value::Object(args) }));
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
                out_steps.push(json!({ "tool": "double_click", "args": Value::Object(args) }));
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
                out_steps.push(json!({ "tool": "right_click", "args": Value::Object(args) }));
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
                attach_pixel_coord_context(
                    &mut args,
                    *from_zoom,
                    capture_id.as_deref(),
                    cached_cid.as_deref(),
                );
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
                duration_ms,
                capture_id,
                delivery_mode,
            } => {
                let mut args = Map::new();
                args.insert("from_x".to_string(), json!(from_x));
                args.insert("from_y".to_string(), json!(from_y));
                args.insert("to_x".to_string(), json!(to_x));
                args.insert("to_y".to_string(), json!(to_y));
                if let Some(dur) = duration_ms {
                    args.insert("duration_ms".to_string(), json!((*dur).min(10_000)));
                }
                attach_pixel_coord_context(
                    &mut args,
                    false,
                    capture_id.as_deref(),
                    cached_cid.as_deref(),
                );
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
            BatchStep::InvokeMenu { .. }
            | BatchStep::Sleep { .. }
            | BatchStep::VisualClick { .. }
            | BatchStep::Paste { .. } => {
                return Err("内部错误：非 run_steps 步骤不应进入段编译器".to_string());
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
        .cloned()
        .map(strip_screenshot_payload);

    let top_ok = root.get("ok").and_then(Value::as_bool);
    let top_error = root
        .get("error")
        .and_then(|e| e.as_str().map(str::to_string).or_else(|| Some(e.to_string())));

    let mut outcomes = Vec::new();
    let mut failure_msg: Option<String> = None;
    let per_step_ms = if mapping.is_empty() {
        0
    } else {
        (elapsed_ms / mapping.len() as u64).max(1)
    };

    if let Some(arr) = step_results {
        for (pos, item) in arr.iter().enumerate() {
            let Some(&(orig_idx, ref action)) = mapping.get(pos) else {
                break;
            };
            if action == "type_submit" && item.get("ok").and_then(Value::as_bool) != Some(false) {
                continue;
            }
            let step_ok = item
                .get("ok")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| item.get("error").is_none());
            let err_detail = item
                .get("error")
                .or_else(|| item.get("message"))
                .and_then(|v| v.as_str().map(str::to_string).or_else(|| Some(v.to_string())));
            outcomes.push(BatchStepOutcome {
                index: orig_idx,
                action: if action == "type_submit" {
                    "type".to_string()
                } else {
                    action.clone()
                },
                ok: step_ok,
                duration_ms: item
                    .get("duration_ms")
                    .and_then(Value::as_u64)
                    .unwrap_or(per_step_ms),
                route_tier: "R3".to_string(),
                state_changed: None,
                retried_with_visual: false,
                auto_healed: false,
                detail: err_detail.clone(),
            });
            if !step_ok {
                failure_msg = err_detail
                    .or_else(|| top_error.clone())
                    .or_else(|| Some(format!("第 {} 步执行失败", orig_idx + 1)));
                break;
            }
        }
    } else {
        let succeeded = top_ok.unwrap_or(top_error.is_none());
        for &(orig_idx, ref action) in mapping {
            if action == "type_submit" {
                continue;
            }
            outcomes.push(BatchStepOutcome {
                index: orig_idx,
                action: action.clone(),
                ok: succeeded,
                duration_ms: per_step_ms,
                route_tier: "R3".to_string(),
                state_changed: None,
                retried_with_visual: false,
                auto_healed: false,
                detail: if succeeded { None } else { top_error.clone() },
            });
            if !succeeded {
                failure_msg = top_error.clone();
                break;
            }
        }
    }

    if failure_msg.is_none() && top_ok == Some(false) {
        failure_msg = top_error.or_else(|| Some("run_steps 批量执行返回未通过状态".to_string()));
    }

    (outcomes, observe, failure_msg)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HealingHint {
    StaleToken,
    EscalatePixel,
    EscalateForeground,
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
/// or `foreground` escalation on `off_space_or_ax_unresolved` / `background_unavailable` when allowed)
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
    }
    None
}

/// Produces a single self-healed variant of a failed step (e.g., stripping a stale `elementToken`
/// so `cua-driver` re-resolves via semantic `(role, name)`, dropping down to pixel coordinates,
/// or escalating `delivery_mode` to `foreground` when permitted).
pub fn build_healed_step(step: &BatchStep, hint: &HealingHint) -> Option<BatchStep> {
    let mut cloned = step.clone();
    match hint {
        HealingHint::StaleToken => match &mut cloned {
            BatchStep::Click { element_token, role, name, .. }
            | BatchStep::DoubleClick { element_token, role, name, .. }
            | BatchStep::TripleClick { element_token, role, name, .. }
            | BatchStep::RightClick { element_token, role, name, .. }
            | BatchStep::SetValue { element_token, role, name, .. }
            | BatchStep::Type { element_token, role, name, .. }
            | BatchStep::Paste { element_token, role, name, .. } => {
                let has_semantic = role.as_deref().is_some_and(|s| !s.trim().is_empty())
                    || name.as_deref().is_some_and(|s| !s.trim().is_empty());
                if element_token.is_some() && has_semantic {
                    *element_token = None;
                    Some(cloned)
                } else {
                    None
                }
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
                    Some(cloned)
                } else {
                    None
                }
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
    }
}

/// Executes a Code-as-Action batch sequence with native `cua-driver run_steps` compilation,
/// automatic window resolution, Rust-side L3 self-healing, stuck detection, and S4 telemetry.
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
    guard_batch_safety(config, &req)?;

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

    let resolved_window = resolve_target_window(
        req.pid,
        req.window_id,
        app_hint,
        req.window.as_deref(),
        false,
        session,
    )
    .await
    .ok();

    let total_steps = req.steps.len();
    let mut outcomes: Vec<BatchStepOutcome> = Vec::with_capacity(total_steps);
    let mut warnings: Vec<String> = Vec::new();
    let mut final_state: Option<Value> = None;
    let mut last_error: Option<String> = None;
    let mut used_visual = false;

    let mut cursor = 0usize;
    while cursor < total_steps {
        if can_compile_into_run_steps(&req.steps[cursor]) {
            let seg_start = cursor;
            while cursor < total_steps && can_compile_into_run_steps(&req.steps[cursor]) {
                cursor += 1;
            }
            let is_last_segment = cursor == total_steps;
            let segment: Vec<(usize, &BatchStep)> = req.steps[seg_start..cursor]
                .iter()
                .enumerate()
                .map(|(offset, st)| (seg_start + offset, st))
                .collect();

            let seg_started = Instant::now();
            let (payload, mapping) = compile_run_steps_segment(
                &req,
                resolved_window,
                &segment,
                config,
                is_last_segment,
            )?;

            let allow_fg = req
                .foreground_fallback
                .unwrap_or(config.allow_foreground_fallback);

            match call_cua_tool_with_session("run_steps", &payload, session, CUA_BATCH_TIMEOUT_SECS)
                .await
            {
                Ok(raw) => {
                    warnings.extend(extract_action_quality_warnings(&raw));
                    let elapsed = seg_started.elapsed().as_millis() as u64;
                    let (mut seg_outcomes, obs, err) = parse_run_steps_response(&raw, &mapping, elapsed);
                    if obs.is_some() {
                        final_state = obs;
                    }

                    let hint = if config.micro_reflection {
                        detect_healing_hint(Some(&raw), err.as_deref(), allow_fg)
                    } else {
                        None
                    };
                    let failed_orig_idx = seg_outcomes
                        .iter()
                        .rev()
                        .find(|o| !o.ok)
                        .map(|o| o.index)
                        .or_else(|| if hint.is_some() { seg_outcomes.last().map(|o| o.index) } else { None });

                    let mut healed_and_recovered = false;
                    if let (Some(h), Some(fail_idx)) = (hint, failed_orig_idx) {
                        if let Some(healed_step) = build_healed_step(&req.steps[fail_idx], &h) {
                            let mut retry_owned: Vec<(usize, BatchStep)> = Vec::new();
                            retry_owned.push((fail_idx, healed_step));
                            for &(idx, st) in &segment {
                                if idx > fail_idx {
                                    retry_owned.push((idx, st.clone()));
                                }
                            }
                            let retry_refs: Vec<(usize, &BatchStep)> = retry_owned
                                .iter()
                                .map(|(i, s)| (*i, s))
                                .collect();
                            if let Ok((retry_payload, retry_mapping)) = compile_run_steps_segment(
                                &req,
                                resolved_window,
                                &retry_refs,
                                config,
                                is_last_segment,
                            ) {
                                let retry_started = Instant::now();
                                if let Ok(retry_raw) = call_cua_tool_with_session(
                                    "run_steps",
                                    &retry_payload,
                                    session,
                                    CUA_BATCH_TIMEOUT_SECS,
                                )
                                .await
                                {
                                    let retry_elapsed = retry_started.elapsed().as_millis() as u64;
                                    let (mut retry_outcomes, retry_obs, retry_err) =
                                        parse_run_steps_response(&retry_raw, &retry_mapping, retry_elapsed);
                                    if let Some(first) = retry_outcomes.first_mut() {
                                        first.auto_healed = true;
                                        first.detail = Some(format!("auto-healed via {h:?}"));
                                    }
                                    if retry_err.is_none() {
                                        seg_outcomes.retain(|o| o.index < fail_idx);
                                        seg_outcomes.extend(retry_outcomes);
                                        if retry_obs.is_some() {
                                            final_state = retry_obs;
                                        }
                                        warnings.push(format!(
                                            "第 {} 步触发自动自愈（{h:?}）并已恢复执行。",
                                            fail_idx + 1
                                        ));
                                        healed_and_recovered = true;
                                    }
                                }
                            }
                        }
                    }

                    outcomes.extend(seg_outcomes);
                    if !healed_and_recovered {
                        if let Some(err_msg) = err {
                            last_error = Some(err_msg);
                            break;
                        }
                    }
                }
                Err(err) => {
                    let fail_idx = segment.first().map(|(i, _)| *i).unwrap_or(seg_start);
                    let mut healed_ok = false;
                    if config.micro_reflection {
                        if let Some(h) = detect_healing_hint(None, Some(&err), allow_fg) {
                            if let Some(healed_step) = build_healed_step(&req.steps[fail_idx], &h) {
                                let mut retry_owned: Vec<(usize, BatchStep)> = vec![(fail_idx, healed_step)];
                                for &(idx, st) in &segment {
                                    if idx > fail_idx {
                                        retry_owned.push((idx, st.clone()));
                                    }
                                }
                                let retry_refs: Vec<(usize, &BatchStep)> =
                                    retry_owned.iter().map(|(i, s)| (*i, s)).collect();
                                if let Ok((retry_payload, retry_mapping)) = compile_run_steps_segment(
                                    &req,
                                    resolved_window,
                                    &retry_refs,
                                    config,
                                    is_last_segment,
                                ) {
                                    let retry_started = Instant::now();
                                    if let Ok(retry_raw) = call_cua_tool_with_session(
                                        "run_steps",
                                        &retry_payload,
                                        session,
                                        CUA_BATCH_TIMEOUT_SECS,
                                    )
                                    .await
                                    {
                                        let retry_elapsed = retry_started.elapsed().as_millis() as u64;
                                        let (mut retry_outcomes, retry_obs, retry_err) =
                                            parse_run_steps_response(&retry_raw, &retry_mapping, retry_elapsed);
                                        if let Some(first) = retry_outcomes.first_mut() {
                                            first.auto_healed = true;
                                            first.detail = Some(format!("auto-healed via {h:?}"));
                                        }
                                        if retry_err.is_none() {
                                            outcomes.extend(retry_outcomes);
                                            if retry_obs.is_some() {
                                                final_state = retry_obs;
                                            }
                                            warnings.push(format!(
                                                "第 {} 步触发自动自愈（{h:?}）并已恢复执行。",
                                                fail_idx + 1
                                            ));
                                            healed_ok = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if !healed_ok {
                        outcomes.push(BatchStepOutcome {
                            index: fail_idx,
                            action: step_action_label(&req.steps[fail_idx]).to_string(),
                            ok: false,
                            duration_ms: seg_started.elapsed().as_millis() as u64,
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
        } else {
            let step = &req.steps[cursor];
            let step_started = Instant::now();
            match step {
                BatchStep::Sleep { ms } => {
                    tokio::time::sleep(Duration::from_millis((*ms).min(5_000))).await;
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
                    button,
                    clicks,
                } => {
                    let (pid_opt, wid_opt) = resolved_window
                        .map(|(p, w)| (Some(p), Some(w)))
                        .unwrap_or((req.pid, req.window_id));
                    match locate_visual_in_window(config, pid_opt, wid_opt, target).await {
                        Ok(located) => {
                            let Some((pid, wid)) = resolved_window else {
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
                            if let Some(cid) = located.get("captureId").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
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
                    let prev_clipboard_text: Option<String> = if *restore_clipboard {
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
                    let allow_fg = req
                        .foreground_fallback
                        .unwrap_or(config.allow_foreground_fallback);
                    let cached_cid = resolved_window
                        .and_then(|(pid, wid)| cached_window_capture_id(session, pid, wid));

                    let paste_res: Result<(), String> = async {
                        call_cua_tool_with_session(
                            "clipboard_write",
                            &json!({ "text": text }),
                            session,
                            CUA_CALL_TIMEOUT_SECS,
                        )
                        .await?;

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

                        let build_paste_payload = |dm_override: Option<&str>| -> Result<(Value, Vec<(usize, String)>), String> {
                            let effective_dm = dm_override
                                .or_else(|| delivery_mode.as_deref().filter(|s| !s.trim().is_empty()));
                            let mut paste_steps: Vec<Value> = Vec::new();
                            let mut paste_mapping: Vec<(usize, String)> = Vec::new();
                            let has_target = element_token
                                .as_deref()
                                .is_some_and(|s| !s.trim().is_empty())
                                || role.as_deref().is_some_and(|s| !s.trim().is_empty())
                                || name.as_deref().is_some_and(|s| !s.trim().is_empty())
                                || (x.is_some() && y.is_some());
                            if has_target {
                                let mut focus_args = Map::new();
                                apply_semantic_or_token_target(
                                    &mut focus_args,
                                    element_token,
                                    role,
                                    name,
                                    nth,
                                    *x,
                                    *y,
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
                            run_args.insert("steps".to_string(), Value::Array(paste_steps));
                            Ok((Value::Object(run_args), paste_mapping))
                        };

                        let (run_payload, paste_mapping) = build_paste_payload(None)?;
                        let raw = call_cua_tool_with_session(
                            "run_steps",
                            &run_payload,
                            session,
                            CUA_BATCH_TIMEOUT_SECS,
                        )
                        .await?;
                        warnings.extend(extract_action_quality_warnings(&raw));
                        let (_, _, paste_err) = parse_run_steps_response(&raw, &paste_mapping, 1);
                        if let Some(err_msg) = paste_err {
                            let should_escalate_fg = config.micro_reflection
                                && allow_fg
                                && delivery_mode.as_deref() != Some("foreground")
                                && detect_healing_hint(Some(&raw), Some(&err_msg), true)
                                    == Some(HealingHint::EscalateForeground);
                            if should_escalate_fg {
                                let (fg_payload, fg_mapping) = build_paste_payload(Some("foreground"))?;
                                let fg_raw = call_cua_tool_with_session(
                                    "run_steps",
                                    &fg_payload,
                                    session,
                                    CUA_BATCH_TIMEOUT_SECS,
                                )
                                .await?;
                                warnings.extend(extract_action_quality_warnings(&fg_raw));
                                let (_, _, fg_err) = parse_run_steps_response(&fg_raw, &fg_mapping, 1);
                                if let Some(e) = fg_err {
                                    return Err(e);
                                }
                                warnings.push(format!(
                                    "第 {} 步 paste 触发自动自愈（EscalateForeground）并已恢复执行。",
                                    cursor + 1
                                ));
                                return Ok(());
                            }
                            return Err(err_msg);
                        }
                        Ok(())
                    }
                    .await;

                    if let Some(prev) = prev_clipboard_text {
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        let _ = call_cua_tool_with_session(
                            "clipboard_write",
                            &json!({ "text": prev }),
                            session,
                            CUA_CALL_TIMEOUT_SECS,
                        )
                        .await;
                    }

                    match paste_res {
                        Ok(()) => {
                            outcomes.push(BatchStepOutcome {
                                index: cursor,
                                action: "paste".to_string(),
                                ok: true,
                                duration_ms: step_started.elapsed().as_millis() as u64,
                                route_tier: "R3".to_string(),
                                state_changed: None,
                                retried_with_visual: false,
                                auto_healed: false,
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
            cursor += 1;
        }
    }

    if final_state.is_none() {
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

    warnings.dedup();
    let ok = last_error.is_none() && outcomes.iter().all(|s| s.ok);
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

    if let Some(skill_name) = req.skill_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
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
            let has_verified = outcomes.iter().any(|o| {
                o.ok && (o.action == "assert_state" || o.action == "invoke_menu" || o.state_changed == Some(true))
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
    fn drag_defaults_to_background_and_propagates_capture_id() {
        let json_req = json!({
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
        assert_eq!(payload["steps"][1]["args"]["capture_id"], "cap_42");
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
    fn compiler_auto_attaches_cached_capture_id_for_raw_pixel_steps_but_not_from_zoom() {
        let sess = "test-capture-id-auto-attach";
        remember_window_capture_id(Some(sess), 321, 654, "cap_wps_99");

        let json_req = json!({
            "session": sess,
            "steps": [
                { "action": "click", "x": 531, "y": 329 },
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
        assert_eq!(steps[0]["args"]["capture_id"], "cap_wps_99");
        assert_eq!(steps[1]["args"]["from_zoom"], true);
        assert!(steps[1]["args"].get("capture_id").is_none());
        assert_eq!(steps[2]["args"]["capture_id"], "cap_wps_99");
        assert_eq!(steps[3]["args"]["capture_id"], "cap_wps_99");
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
}
