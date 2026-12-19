//! Skydive runtime state, live telemetry feed, interactive high-risk safety gate,
//! dry-run visual preview executor, private-scope guard, and on-screen annotations.

use crate::computer_use::executor::{
    project_step_visual_target, BatchActionReport, BatchActionRequest, BatchStep, BatchStepOutcome,
};
use crate::computer_use::skydive_overlay::{
    self, SkydiveActionKind, SkydiveAnnotationShape, SkydiveVisualStyle,
};
use crate::computer_use::{ComputerUseConfig, SkydiveActionSpeed, SkydiveExecutionMode};
use crate::wise_db::unix_now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

/// Live per-step observer passed via task-local into `execute_act_batch` so every step
/// animates on the native macOS overlay and streams to the Skydive Companion Pill in real time.
#[derive(Clone)]
pub(super) struct LiveStepObserver {
    pub app: AppHandle,
    pub runtime: Arc<SkydiveRuntime>,
    pub config: ComputerUseConfig,
    pub app_name: Option<String>,
    pub window_title: Option<String>,
    pub session: Option<String>,
    pub total_steps: usize,
}

tokio::task_local! {
    static LIVE_STEP_OBSERVER: Option<LiveStepObserver>;
}

pub(super) async fn with_live_step_observer<F: std::future::Future>(
    observer: Option<LiveStepObserver>,
    fut: F,
) -> F::Output {
    LIVE_STEP_OBSERVER.scope(observer, fut).await
}

pub(super) fn notify_live_step_start(
    step_idx: usize,
    step: &BatchStep,
    resolved_window: Option<(i64, i64)>,
) {
    let Ok(Some(obs)) = LIVE_STEP_OBSERVER.try_with(Clone::clone) else {
        return;
    };
    if !obs.config.skydive_enabled {
        return;
    }
    let (pid, wid) = resolved_window.unzip();
    let (kind, _verb, raw_label, _, _) = describe_step_visual(step);
    let bounds = resolved_window.and_then(|(p, w)| skydive_overlay::query_window_screen_bounds(p, w));
    let projected = resolved_window.map(|(p, w)| {
        project_step_visual_target(obs.session.as_deref(), p, w, step, bounds)
    });
    let label = projected
        .as_ref()
        .and_then(|p| p.resolved_label.clone())
        .unwrap_or(raw_label);

    obs.runtime.begin_activity(
        SkydivePhase::Acting,
        obs.app_name.clone(),
        obs.window_title.clone(),
        pid,
        wid,
        Some(label.clone()),
        step_idx + 1,
        obs.total_steps,
    );
    if resolved_window.is_some() {
        visualize_step_with_projection(
            &obs.config,
            obs.app_name.as_deref(),
            step,
            kind,
            label,
            bounds,
            projected.as_ref(),
            None,
        );
    }
    obs.runtime.emit_state(&obs.app, &obs.config, false);
}

pub(super) fn notify_live_step_outcome(
    step: &BatchStep,
    outcome: &BatchStepOutcome,
    resolved_window: Option<(i64, i64)>,
) {
    let Ok(Some(obs)) = LIVE_STEP_OBSERVER.try_with(Clone::clone) else {
        return;
    };
    if !obs.config.skydive_enabled {
        return;
    }
    let (_kind, verb, raw_label, raw_pt, _) = describe_step_visual(step);
    let has_token = crate::computer_use::executor::extract_step_element_token(step).is_some();
    let projected = if raw_pt.is_some() || has_token {
        resolved_window.map(|(p, w)| {
            let bounds = skydive_overlay::query_window_screen_bounds(p, w);
            project_step_visual_target(obs.session.as_deref(), p, w, step, bounds)
        })
    } else {
        None
    };
    let label = projected
        .as_ref()
        .and_then(|p| p.resolved_label.clone())
        .unwrap_or(raw_label);
    let pt = projected.as_ref().and_then(|p| p.screen_pt);
    obs.runtime.push_event(SkydiveActionEvent {
        id: uuid::Uuid::new_v4().simple().to_string(),
        timestamp_ms: unix_now_ms(),
        verb: verb.to_string(),
        label,
        app: obs.app_name.clone(),
        route_tier: outcome.route_tier.clone(),
        status: if outcome.ok { "ok" } else { "error" }.to_string(),
        duration_ms: Some(outcome.duration_ms),
        x: pt.map(|p| p.0),
        y: pt.map(|p| p.1),
    });
    obs.runtime.emit_state(&obs.app, &obs.config, false);
}

pub const SKYDIVE_STATE_EVENT: &str = "computer-use-skydive-state";
pub const SKYDIVE_EMERGENCY_STOP_EVENT: &str = "computer-use-emergency-stop";
pub const COMPUTER_USE_CONFIG_CHANGED_EVENT: &str = "computer-use-config-changed";

const MAX_RECENT_EVENTS: usize = 30;
const CONFIRMATION_TIMEOUT_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SkydivePhase {
    Idle,
    Observing,
    Acting,
    DryRun,
    AwaitingConfirmation,
    Paused,
    EmergencyStopped,
}

impl Default for SkydivePhase {
    fn default() -> Self {
        Self::Idle
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveActionEvent {
    pub id: String,
    pub timestamp_ms: i64,
    pub verb: String,
    pub label: String,
    pub app: Option<String>,
    pub route_tier: String,
    pub status: String,
    pub duration_ms: Option<u64>,
    pub x: Option<f64>,
    pub y: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveConfirmationPrompt {
    pub id: String,
    pub app: Option<String>,
    pub window_title: Option<String>,
    pub step_index: usize,
    pub action_summary: String,
    pub reason: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkydiveRuntimeSnapshot {
    pub phase: SkydivePhase,
    pub execution_mode: SkydiveExecutionMode,
    pub action_speed: SkydiveActionSpeed,
    pub private_scope_app: Option<String>,
    pub active_app: Option<String>,
    pub active_window_title: Option<String>,
    pub active_pid: Option<i64>,
    pub active_window_id: Option<i64>,
    pub current_action_label: Option<String>,
    pub step_index: usize,
    pub step_total: usize,
    pub recent_events: Vec<SkydiveActionEvent>,
    pub pending_confirmation: Option<SkydiveConfirmationPrompt>,
    pub emergency_stop_count: u64,
    pub last_emergency_stop_ms: Option<i64>,
    pub companion_visible: bool,
    pub paused: bool,
}

impl Default for SkydiveRuntimeSnapshot {
    fn default() -> Self {
        Self {
            phase: SkydivePhase::Idle,
            execution_mode: SkydiveExecutionMode::Background,
            action_speed: SkydiveActionSpeed::Normal,
            private_scope_app: None,
            active_app: None,
            active_window_title: None,
            active_pid: None,
            active_window_id: None,
            current_action_label: None,
            step_index: 0,
            step_total: 0,
            recent_events: Vec::new(),
            pending_confirmation: None,
            emergency_stop_count: 0,
            last_emergency_stop_ms: None,
            companion_visible: false,
            paused: false,
        }
    }
}

struct PendingConfirmationEntry {
    prompt: SkydiveConfirmationPrompt,
    tx: oneshot::Sender<bool>,
}

struct SkydiveInner {
    snapshot: SkydiveRuntimeSnapshot,
    events: VecDeque<SkydiveActionEvent>,
    pending_confirm: Option<PendingConfirmationEntry>,
}

impl Default for SkydiveInner {
    fn default() -> Self {
        Self {
            snapshot: SkydiveRuntimeSnapshot::default(),
            events: VecDeque::with_capacity(MAX_RECENT_EVENTS),
            pending_confirm: None,
        }
    }
}

#[derive(Default)]
pub struct SkydiveRuntime {
    inner: Mutex<SkydiveInner>,
}

impl SkydiveRuntime {
    pub fn snapshot(&self, config: &ComputerUseConfig, paused: bool) -> SkydiveRuntimeSnapshot {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.snapshot.execution_mode = config.skydive_execution_mode;
        guard.snapshot.action_speed = config.skydive_action_speed;
        guard.snapshot.private_scope_app = config.skydive_private_scope_app.clone();
        guard.snapshot.paused = paused;
        if paused && !matches!(guard.snapshot.phase, SkydivePhase::EmergencyStopped) {
            guard.snapshot.phase = SkydivePhase::Paused;
        } else if !paused
            && matches!(
                guard.snapshot.phase,
                SkydivePhase::Paused | SkydivePhase::EmergencyStopped
            )
        {
            guard.snapshot.phase = SkydivePhase::Idle;
        }
        guard.snapshot.recent_events = guard.events.iter().cloned().collect();
        guard.snapshot.clone()
    }

    pub fn emit_state(&self, app: &AppHandle, config: &ComputerUseConfig, paused: bool) {
        let snap = self.snapshot(config, paused);
        let _ = app.emit(SKYDIVE_STATE_EVENT, &snap);
    }

    pub fn set_companion_visible(&self, visible: bool) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.snapshot.companion_visible = visible;
    }

    /// Returns true if Skydive is currently active (observing/acting/dry-run/confirming) or its companion pill is visible.
    pub fn is_active_or_visible(&self) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.snapshot.companion_visible
            || !matches!(
                guard.snapshot.phase,
                SkydivePhase::Idle | SkydivePhase::Paused | SkydivePhase::EmergencyStopped
            )
    }

    pub fn push_event(&self, event: SkydiveActionEvent) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard.events.len() >= MAX_RECENT_EVENTS {
            guard.events.pop_back();
        }
        guard.events.push_front(event);
    }

    pub fn clear_events(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.events.clear();
    }

    pub fn begin_activity(
        &self,
        phase: SkydivePhase,
        app_name: Option<String>,
        window_title: Option<String>,
        pid: Option<i64>,
        window_id: Option<i64>,
        label: Option<String>,
        step_index: usize,
        step_total: usize,
    ) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.snapshot.phase = phase;
        if app_name.is_some() {
            guard.snapshot.active_app = app_name;
        }
        if window_title.is_some() {
            guard.snapshot.active_window_title = window_title;
        }
        if pid.is_some() {
            guard.snapshot.active_pid = pid;
        }
        if window_id.is_some() {
            guard.snapshot.active_window_id = window_id;
        }
        guard.snapshot.current_action_label = label;
        guard.snapshot.step_index = step_index;
        guard.snapshot.step_total = step_total;
    }

    pub fn finish_activity(&self, paused: bool) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.snapshot.current_action_label = None;
        guard.snapshot.step_index = 0;
        guard.snapshot.step_total = 0;
        if paused {
            if !matches!(guard.snapshot.phase, SkydivePhase::EmergencyStopped) {
                guard.snapshot.phase = SkydivePhase::Paused;
            }
        } else {
            guard.snapshot.phase = SkydivePhase::Idle;
        }
    }

    pub fn record_emergency_stop(&self, reason: &str) {
        let now = unix_now_ms();
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.snapshot.phase = SkydivePhase::EmergencyStopped;
        guard.snapshot.paused = true;
        guard.snapshot.emergency_stop_count += 1;
        guard.snapshot.last_emergency_stop_ms = Some(now);
        guard.snapshot.current_action_label = Some(reason.to_string());
        guard.snapshot.pending_confirmation = None;
        if let Some(pending) = guard.pending_confirm.take() {
            let _ = pending.tx.send(false);
        }
        if guard.events.len() >= MAX_RECENT_EVENTS {
            guard.events.pop_back();
        }
        let active_app = guard.snapshot.active_app.clone();
        guard.events.push_front(SkydiveActionEvent {
            id: uuid::Uuid::new_v4().simple().to_string(),
            timestamp_ms: now,
            verb: "emergency_stop".to_string(),
            label: reason.to_string(),
            app: active_app,
            route_tier: "GUARD".to_string(),
            status: "blocked".to_string(),
            duration_ms: Some(0),
            x: None,
            y: None,
        });
    }

    /// Registers a high-risk confirmation prompt and returns a receiver resolved when the user clicks Allow/Deny.
    pub fn open_confirmation(
        &self,
        app_name: Option<String>,
        window_title: Option<String>,
        step_index: usize,
        action_summary: String,
        reason: String,
    ) -> (SkydiveConfirmationPrompt, oneshot::Receiver<bool>) {
        let now = unix_now_ms();
        let prompt = SkydiveConfirmationPrompt {
            id: uuid::Uuid::new_v4().simple().to_string(),
            app: app_name,
            window_title,
            step_index,
            action_summary,
            reason,
            created_at_ms: now,
            expires_at_ms: now + CONFIRMATION_TIMEOUT_MS,
        };
        let (tx, rx) = oneshot::channel();
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(prev) = guard.pending_confirm.take() {
            let _ = prev.tx.send(false);
        }
        guard.snapshot.phase = SkydivePhase::AwaitingConfirmation;
        guard.snapshot.pending_confirmation = Some(prompt.clone());
        guard.pending_confirm = Some(PendingConfirmationEntry {
            prompt: prompt.clone(),
            tx,
        });
        (prompt, rx)
    }

    pub fn resolve_confirmation(&self, confirmation_id: &str, approved: bool) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let expired = guard.pending_confirm.as_ref().is_some_and(|entry| {
            entry.prompt.id == confirmation_id && unix_now_ms() >= entry.prompt.expires_at_ms
        });
        let matches = guard.pending_confirm.as_ref().is_some_and(|entry| {
            entry.prompt.id == confirmation_id && !expired
        });
        if expired {
            if let Some(entry) = guard.pending_confirm.take() {
                guard.snapshot.pending_confirmation = None;
                if guard.snapshot.phase == SkydivePhase::AwaitingConfirmation {
                    guard.snapshot.phase = SkydivePhase::Idle;
                }
                let _ = entry.tx.send(false);
            }
            return false;
        }
        if !matches {
            return false;
        }
        if let Some(entry) = guard.pending_confirm.take() {
            guard.snapshot.pending_confirmation = None;
            if guard.snapshot.phase == SkydivePhase::AwaitingConfirmation {
                guard.snapshot.phase = if approved {
                    SkydivePhase::Acting
                } else {
                    SkydivePhase::Idle
                };
            }
            let _ = entry.tx.send(approved);
            return true;
        }
        false
    }

    pub fn cancel_confirmation_if_matches(&self, confirmation_id: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard
            .pending_confirm
            .as_ref()
            .is_some_and(|e| e.prompt.id == confirmation_id)
        {
            guard.pending_confirm = None;
            guard.snapshot.pending_confirmation = None;
            if guard.snapshot.phase == SkydivePhase::AwaitingConfirmation {
                guard.snapshot.phase = SkydivePhase::Idle;
            }
        }
    }
}

/// Deterministic Private Mode guard: when `skydive_private_scope_app` is set, only matching apps may be accessed.
pub fn guard_private_scope(
    config: &ComputerUseConfig,
    app_hint: Option<&str>,
    bundle_id: Option<&str>,
) -> Result<(), String> {
    let Some(scope) = config
        .skydive_private_scope_app
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(());
    };
    let scope_lower = scope.to_ascii_lowercase();
    let candidates: Vec<String> = [app_hint, bundle_id]
        .into_iter()
        .flatten()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if candidates.is_empty() {
        return Err(format!(
            "[PRIVATE_SCOPE_BLOCKED] 当前已开启隐私锁窗模式（仅允许操作「{scope}」），请明确指定目标应用或在 Skydive 面板解除锁窗。"
        ));
    }
    let matched = candidates
        .iter()
        .any(|c| c == &scope_lower || c.contains(&scope_lower) || scope_lower.contains(c.as_str()));
    if !matched {
        return Err(format!(
            "[PRIVATE_SCOPE_BLOCKED] 当前已开启隐私锁窗模式（仅允许操作「{scope}」），已拦截对其他应用（{}）的访问。",
            candidates.join(" / ")
        ));
    }
    Ok(())
}

pub fn guard_private_scope_pid(config: &ComputerUseConfig, pid: i64) -> Result<(), String> {
    if config
        .skydive_private_scope_app
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSRunningApplication;
        let pid_i32 = i32::try_from(pid).ok().filter(|p| *p > 0).ok_or("目标进程无效")?;
        let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid_i32)
            .ok_or("[PRIVATE_SCOPE_BLOCKED] 隐私锁窗模式下目标进程不可访问，已停止操作")?;
        let name = app.localizedName().map(|s| s.to_string());
        let bundle = app.bundleIdentifier().map(|s| s.to_string());
        if name.is_none() && bundle.is_none() {
            return Err("[PRIVATE_SCOPE_BLOCKED] 隐私锁窗模式下无法确认目标进程身份，已停止操作".into());
        }
        guard_private_scope(config, name.as_deref(), bundle.as_deref())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = pid;
    Ok(())
}

/// Maps execution mode to visual accent style on the native Skydive overlay.
pub fn style_for_mode(mode: SkydiveExecutionMode) -> SkydiveVisualStyle {
    match mode {
        SkydiveExecutionMode::Background => SkydiveVisualStyle::Background,
        SkydiveExecutionMode::Drive => SkydiveVisualStyle::Drive,
        SkydiveExecutionMode::DryRun => SkydiveVisualStyle::DryRun,
    }
}

pub fn badge_for_window(
    mode: SkydiveExecutionMode,
    app_name: Option<&str>,
    private_scope: Option<&str>,
) -> String {
    let mode_label = match mode {
        SkydiveExecutionMode::Background => "后台操控",
        SkydiveExecutionMode::Drive => "前台协同",
        SkydiveExecutionMode::DryRun => "预演模式",
    };
    let prefix = if private_scope.is_some() {
        "🔒 "
    } else {
        ""
    };
    match app_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => format!("{prefix}Skydive · {name} · {mode_label}"),
        None => format!("{prefix}Skydive · {mode_label}"),
    }
}

/// Extracts a concise Chinese visual label, action kind, and optional local coordinates from a `BatchStep`.
pub fn describe_step_visual(
    step: &BatchStep,
) -> (SkydiveActionKind, &'static str, String, Option<(f64, f64)>, Option<(f64, f64)>) {
    let pt_i64 = |x: Option<i64>, y: Option<i64>| x.zip(y).map(|(a, b)| (a as f64, b as f64));
    match step {
        BatchStep::Click { name, x, y, .. } => {
            let label = match name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(n) => format!("点击「{n}」"),
                None => "点击目标".to_string(),
            };
            (SkydiveActionKind::Click, "click", label, pt_i64(*x, *y), None)
        }
        BatchStep::DoubleClick { name, x, y, .. } => {
            let label = match name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(n) => format!("双击「{n}」"),
                None => "双击目标".to_string(),
            };
            (SkydiveActionKind::DoubleClick, "double_click", label, pt_i64(*x, *y), None)
        }
        BatchStep::TripleClick { name, x, y, .. } => {
            let label = match name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(n) => format!("三击「{n}」"),
                None => "三击选中".to_string(),
            };
            (SkydiveActionKind::DoubleClick, "triple_click", label, pt_i64(*x, *y), None)
        }
        BatchStep::RightClick { name, x, y, .. } => {
            let label = match name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(n) => format!("右键「{n}」"),
                None => "右键菜单".to_string(),
            };
            (SkydiveActionKind::RightClick, "right_click", label, pt_i64(*x, *y), None)
        }
        BatchStep::VisualClick { target, .. } => (
            SkydiveActionKind::Click,
            "visual_click",
            format!("视觉点击「{target}」"),
            None,
            None,
        ),
        BatchStep::Type { text, name, x, y, .. } => {
            let preview: String = text.chars().take(16).collect();
            let suffix = if text.chars().count() > 16 { "…" } else { "" };
            let label = match name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(n) => format!("在「{n}」输入 {preview}{suffix}"),
                None => format!("输入 {preview}{suffix}"),
            };
            (SkydiveActionKind::Type, "type", label, pt_i64(*x, *y), None)
        }
        BatchStep::Paste { text, name, x, y, .. } => {
            let preview: String = text.chars().take(16).collect();
            let suffix = if text.chars().count() > 16 { "…" } else { "" };
            let label = match name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(n) => format!("粘贴到「{n}」: {preview}{suffix}"),
                None => format!("粘贴文本 {preview}{suffix}"),
            };
            (SkydiveActionKind::Type, "paste", label, pt_i64(*x, *y), None)
        }
        BatchStep::SetValue { name, .. } => {
            let label = match name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(n) => format!("设置「{n}」的值"),
                None => "设置控件值".to_string(),
            };
            (SkydiveActionKind::Type, "set_value", label, None, None)
        }
        BatchStep::SetChecked(target) => (
            SkydiveActionKind::Click,
            "set_checked",
            format!(
                "{}「{}」",
                if target.checked { "勾选" } else { "取消勾选" },
                target.name
            ),
            None,
            None,
        ),
        BatchStep::Scroll { direction, dy, x, y, .. } => {
            let dir = match direction.as_deref().map(str::trim) {
                Some("up") => "向上滚动",
                Some("down") => "向下滚动",
                Some("left") => "向左滚动",
                Some("right") => "向右滚动",
                _ => if dy.unwrap_or(0) >= 0 { "向下滚动" } else { "向上滚动" },
            };
            (SkydiveActionKind::Scroll, "scroll", dir.to_string(), pt_i64(*x, *y), None)
        }
        BatchStep::ScrollTo(target) => (
            SkydiveActionKind::Scroll,
            "scroll_to",
            format!("滚动至 {:.0}%", target.percent),
            None,
            None,
        ),
        BatchStep::Drag {
            from_x,
            from_y,
            to_x,
            to_y,
            ..
        } => (
            SkydiveActionKind::Drag,
            "drag",
            "拖拽操作".to_string(),
            Some((*to_x, *to_y)),
            Some((*from_x, *from_y)),
        ),
        BatchStep::Hotkey { keys, x, y, .. } => (
            SkydiveActionKind::Hotkey,
            "hotkey",
            format!("快捷键 {}", keys.join("+")),
            pt_i64(*x, *y),
            None,
        ),
        BatchStep::Press { key, modifiers, x, y, .. } => {
            let chord = if modifiers.is_empty() {
                key.clone()
            } else {
                format!("{}+{}", modifiers.join("+"), key)
            };
            (SkydiveActionKind::Hotkey, "press", format!("按键 {chord}"), pt_i64(*x, *y), None)
        }
        BatchStep::InvokeMenu { path } => (
            SkydiveActionKind::Click,
            "invoke_menu",
            format!("菜单 {}", path.join(" › ")),
            None,
            None,
        ),
        BatchStep::WaitFor { name, .. } => (
            SkydiveActionKind::Inspect,
            "wait_for",
            format!("等待「{}」", name.as_deref().unwrap_or("元素")),
            None,
            None,
        ),
        BatchStep::AssertState { .. } => (
            SkydiveActionKind::Inspect,
            "assert_state",
            "校验界面状态".to_string(),
            None,
            None,
        ),
        BatchStep::Sleep { ms } => (
            SkydiveActionKind::Inspect,
            "sleep",
            format!("等待 {ms}ms"),
            None,
            None,
        ),
    }
}

/// Extended Freefall-grade interactive safety patterns (messaging, email sending, file deletion, publishing)
/// checked when `skydive_interactive_safety` is enabled.
const INTERACTIVE_HIGH_RISK_PATTERNS: &[&str] = &[
    "send email",
    "send message",
    "move to trash",
    "delete file",
    "delete folder",
    "publish now",
    "发送邮件",
    "发送消息",
    "立即发送",
    "移到废纸篓",
    "删除文件",
    "删除文件夹",
    "立即发布",
    "确认发布",
];

fn match_interactive_label(label: &str) -> Option<&'static str> {
    let lower = label.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    INTERACTIVE_HIGH_RISK_PATTERNS
        .iter()
        .copied()
        .find(|pat| lower.contains(pat))
}

/// Validates a request against Private Scope Lock:
/// - If `app_hint` or `bundle_id` is given, validates them immediately.
/// - Else if `pid` is given, validates the real OS process identity for `pid`.
/// - Else rejects with `[PRIVATE_SCOPE_BLOCKED]`.
pub fn guard_private_scope_request(
    config: &ComputerUseConfig,
    app_hint: Option<&str>,
    bundle_id: Option<&str>,
    pid: Option<i64>,
) -> Result<(), String> {
    let has_scope = config
        .skydive_private_scope_app
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();
    if !has_scope {
        return Ok(());
    }
    let has_name_hint = app_hint.map(str::trim).filter(|s| !s.is_empty()).is_some()
        || bundle_id.map(str::trim).filter(|s| !s.is_empty()).is_some();
    if has_name_hint {
        guard_private_scope(config, app_hint, bundle_id)?;
    }
    if let Some(p) = pid {
        guard_private_scope_pid(config, p)?;
    } else if !has_name_hint {
        guard_private_scope(config, None, None)?;
    }
    Ok(())
}

/// Checks both hard destructive safety rules (`safety::detect_high_risk_step`) and
/// Freefall-grade interactive confirmation patterns (sending messages/emails, deleting files, publishing).
pub fn detect_interactive_high_risk_step(step: &BatchStep) -> Option<String> {
    detect_interactive_high_risk_with_anchor(step, None)
}

/// Checks both explicit step labels and a resolved `elementToken` anchor label (so token-only clicks
/// cannot bypass the interactive Skydive safety confirmation card).
pub fn detect_interactive_high_risk_with_anchor(
    step: &BatchStep,
    anchor_name: Option<&str>,
) -> Option<String> {
    if let Some(hard) = crate::computer_use::safety::detect_high_risk_step(step) {
        return Some(hard);
    }
    if let BatchStep::Click {
        fallback_visual_target: Some(label),
        ..
    } = step
    {
        if let Err(_) = crate::computer_use::safety::guard_click_label(step, label, 0) {
            return Some(format!("点击高风险目标「{label}」"));
        }
        if let Some(pat) = match_interactive_label(label) {
            return Some(format!("点击敏感操作控件「{label}」（命中交互安全规则：{pat}）"));
        }
    }
    if let Some(label) = anchor_name.map(str::trim).filter(|s| !s.is_empty()) {
        if crate::computer_use::safety::guard_click_label(step, label, 0).is_err() {
            return Some(format!("点击高风险控件「{label}」"));
        }
        if let Some(pat) = match_interactive_label(label) {
            return Some(format!("点击敏感操作控件「{label}」（命中交互安全规则：{pat}）"));
        }
    }
    match step {
        BatchStep::Click { name, .. }
        | BatchStep::DoubleClick { name, .. }
        | BatchStep::TripleClick { name, .. }
        | BatchStep::RightClick { name, .. } => name.as_deref().and_then(|label| {
            match_interactive_label(label)
                .map(|pat| format!("点击敏感操作控件「{label}」（命中交互安全规则：{pat}）"))
        }),
        BatchStep::VisualClick { target, .. } => match_interactive_label(target)
            .map(|pat| format!("视觉点击敏感操作「{target}」（命中交互安全规则：{pat}）")),
        BatchStep::InvokeMenu { path } => path.iter().find_map(|seg| {
            match_interactive_label(seg).map(|pat| {
                format!(
                    "调用敏感菜单「{}」（命中交互安全规则：{pat}）",
                    path.join(" › ")
                )
            })
        }),
        _ => None,
    }
}

/// Visualizes a target window and step on the native Skydive overlay using exact
/// `CaptureSize` / `ZoomProjection` / `ElementAnchor` logical screen projection.
fn visualize_step_with_projection(
    config: &ComputerUseConfig,
    app_name: Option<&str>,
    step: &BatchStep,
    kind: SkydiveActionKind,
    effective_label: String,
    bounds: Option<(f64, f64, f64, f64)>,
    projected: Option<&crate::computer_use::executor::ProjectedStepVisual>,
    override_style: Option<SkydiveVisualStyle>,
) -> Option<(f64, f64)> {
    let style = override_style.unwrap_or_else(|| style_for_mode(config.skydive_execution_mode));
    let badge = badge_for_window(
        config.skydive_execution_mode,
        app_name,
        config.skydive_private_scope_app.as_deref(),
    );
    if let Some((wx, wy, ww, wh)) = bounds {
        skydive_overlay::highlight_window_rect(wx, wy, ww, wh, style, &badge, 2600);
    }

    let label = if config.skydive_execution_mode == SkydiveExecutionMode::DryRun {
        format!("预演: {effective_label}")
    } else {
        effective_label
    };
    let screen_pt = projected
        .and_then(|p| p.screen_pt)
        .or_else(|| bounds.map(|(wx, wy, ww, wh)| (wx + ww * 0.5, wy + wh * 0.42)));
    let screen_from = projected.and_then(|p| p.screen_from);
    if let Some((sx, sy)) = screen_pt {
        skydive_overlay::show_action_indicator(sx, sy, screen_from, None, kind, style, &label, 2200);
    }
    match step {
        BatchStep::Hotkey { keys, .. } => {
            let formatted = skydive_overlay::format_macos_keycap(keys);
            if !formatted.is_empty() {
                skydive_overlay::show_keycap_hud(&formatted, screen_pt, style, 1250);
            }
        }
        BatchStep::Press { key, modifiers, .. } => {
            let mut chord = modifiers.clone();
            chord.push(key.clone());
            let formatted = skydive_overlay::format_macos_keycap(&chord);
            if !formatted.is_empty() {
                skydive_overlay::show_keycap_hud(&formatted, screen_pt, style, 1150);
            }
        }
        _ => {}
    }
    screen_pt
}

pub fn visualize_window_and_step(
    config: &ComputerUseConfig,
    session: Option<&str>,
    pid: i64,
    window_id: i64,
    app_name: Option<&str>,
    step: &BatchStep,
    override_style: Option<SkydiveVisualStyle>,
) -> Option<(f64, f64)> {
    if !config.skydive_enabled {
        return None;
    }
    let bounds = skydive_overlay::query_window_screen_bounds(pid, window_id);
    let (kind, _verb, raw_label, _, _) = describe_step_visual(step);
    let projected = project_step_visual_target(session, pid, window_id, step, bounds);
    let effective_label = projected.resolved_label.clone().unwrap_or(raw_label);
    visualize_step_with_projection(
        config,
        app_name,
        step,
        kind,
        effective_label,
        bounds,
        Some(&projected),
        override_style,
    )
}

/// Executes a `desktop_act_batch` in Dry-Run mode: animates every step on the Skydive overlay
/// and records live events without mutating the target application.
pub async fn execute_dry_run_batch(
    app: &AppHandle,
    runtime: &SkydiveRuntime,
    config: &ComputerUseConfig,
    req: &BatchActionRequest,
    resolved_window: (i64, i64),
) -> Result<BatchActionReport, String> {
    let app_name = req
        .app
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            if req.app_bundle_id.trim().is_empty() {
                None
            } else {
                Some(req.app_bundle_id.clone())
            }
        });
    let total = req.steps.len();
    let step_delay = config.skydive_action_speed.step_delay_ms().max(260);
    let mut outcomes = Vec::with_capacity(total);
    let started = std::time::Instant::now();

    for (idx, step) in req.steps.iter().enumerate() {
        crate::computer_use::control::check()?;
        let (_kind, verb, raw_label, _pt, _from) = describe_step_visual(step);
        let high_risk = detect_interactive_high_risk_step(step);
        let label = match &high_risk {
            Some(_) => format!("⚠️ 高风险预演: {raw_label}"),
            None => format!("预演: {raw_label}"),
        };
        let step_style = if high_risk.is_some() {
            SkydiveVisualStyle::Confirm
        } else {
            SkydiveVisualStyle::DryRun
        };
        runtime.begin_activity(
            SkydivePhase::DryRun,
            app_name.clone(),
            req.window.clone(),
            Some(resolved_window.0),
            Some(resolved_window.1),
            Some(label.clone()),
            idx + 1,
            total,
        );
        let pt = visualize_window_and_step(
            config,
            req.session.as_deref(),
            resolved_window.0,
            resolved_window.1,
            app_name.as_deref(),
            step,
            Some(step_style),
        );
        runtime.push_event(SkydiveActionEvent {
            id: uuid::Uuid::new_v4().simple().to_string(),
            timestamp_ms: unix_now_ms(),
            verb: verb.to_string(),
            label: label.clone(),
            app: app_name.clone(),
            route_tier: if high_risk.is_some() { "GUARD" } else { "DRY_RUN" }.to_string(),
            status: if high_risk.is_some() { "blocked" } else { "dry_run" }.to_string(),
            duration_ms: Some(step_delay),
            x: pt.map(|p| p.0),
            y: pt.map(|p| p.1),
        });
        runtime.emit_state(app, config, false);

        outcomes.push(BatchStepOutcome {
            index: idx,
            action: verb.to_string(),
            ok: true,
            duration_ms: step_delay,
            route_tier: "DRY_RUN".to_string(),
            state_changed: Some(false),
            retried_with_visual: false,
            auto_healed: false,
            detail: Some(match high_risk {
                Some(reason) => format!("预演提示（实时模式将触发安全确认）：{reason}"),
                None => format!("预演完成（未真实执行）：{raw_label}"),
            }),
        });

        crate::computer_use::control::sleep(Duration::from_millis(step_delay)).await?;
    }

    runtime.finish_activity(false);
    runtime.emit_state(app, config, false);

    Ok(BatchActionReport {
        ok: true,
        completed_steps: total,
        total_steps: total,
        total_duration_ms: started.elapsed().as_millis() as u64,
        route_tier: "DRY_RUN".to_string(),
        trajectory_id: None,
        resolved_pid: Some(resolved_window.0),
        resolved_window_id: Some(resolved_window.1),
        stuck_detected: false,
        unchanged_streak: 0,
        warnings: vec![
            "当前处于 Skydive 预演模式（Dry-run），未产生真实键鼠写入。如需执行，请在 Skydive 面板切换至「后台无感」或「前台协同」。".to_string(),
        ],
        steps: outcomes,
        final_state_summary: Some(json!({
            "dryRun": true,
            "message": format!("预演模式：已在屏幕叠加层完整演示 {total} 步动作，未对目标应用执行真实写入。")
        })),
        error: None,
    })
}

/// Interactive confirmation flow for high-risk actions.
pub async fn request_interactive_confirmation(
    app: &AppHandle,
    runtime: &SkydiveRuntime,
    config: &ComputerUseConfig,
    app_name: Option<String>,
    window_title: Option<String>,
    pid: Option<i64>,
    window_id: Option<i64>,
    step_index: usize,
    action_summary: String,
    reason: String,
) -> Result<bool, String> {
    if config.skydive_enabled {
        if let (Some(p), Some(w)) = (pid, window_id) {
            if let Some((wx, wy, ww, wh)) = skydive_overlay::query_window_screen_bounds(p, w) {
                skydive_overlay::highlight_window_rect(
                    wx,
                    wy,
                    ww,
                    wh,
                    SkydiveVisualStyle::Confirm,
                    "Skydive · 等待高风险操作确认",
                    60_000,
                );
            }
        }
        let _ = crate::computer_use::skydive_window::ensure_and_show_companion(app, true);
    }

    let (prompt, rx) = runtime.open_confirmation(
        app_name,
        window_title,
        step_index,
        action_summary,
        reason,
    );
    let prompt_id = prompt.id.clone();
    runtime.emit_state(app, config, false);

    let decision = tokio::select! {
        res = tokio::time::timeout(Duration::from_millis(CONFIRMATION_TIMEOUT_MS as u64), rx) => {
            match res {
                Ok(Ok(approved)) => Ok(approved),
                _ => Ok(false),
            }
        }
        interrupt = crate::computer_use::control::sleep(Duration::from_millis(CONFIRMATION_TIMEOUT_MS as u64 + 500)) => {
            match interrupt {
                Err(reason) => Err(reason),
                Ok(()) => Ok(false),
            }
        }
    };

    runtime.cancel_confirmation_if_matches(&prompt_id);
    if !matches!(decision, Ok(true)) && config.skydive_enabled {
        if let (Some(p), Some(w)) = (pid, window_id) {
            if let Some((wx, wy, ww, wh)) = skydive_overlay::query_window_screen_bounds(p, w) {
                skydive_overlay::highlight_window_rect(
                    wx,
                    wy,
                    ww,
                    wh,
                    SkydiveVisualStyle::Danger,
                    "Skydive · 高风险动作已拦截",
                    650,
                );
            }
        }
    }
    runtime.emit_state(app, config, crate::computer_use::control::check().is_err());
    decision
}

/// Re-highlights a previously recorded screen point on the native Skydive overlay (for timeline inspection).
pub fn ping_screen_point(x: f64, y: f64, label: &str) {
    if !x.is_finite() || !y.is_finite() {
        return;
    }
    let clean_label = if label.trim().is_empty() {
        "历史定位点"
    } else {
        label.trim()
    };
    skydive_overlay::show_action_indicator(
        x,
        y,
        None,
        None,
        SkydiveActionKind::Click,
        SkydiveVisualStyle::Observing,
        clean_label,
        1700,
    );
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotateItem {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default = "default_annot_shape")]
    pub shape: String,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(default)]
    pub to_x: Option<f64>,
    #[serde(default)]
    pub to_y: Option<f64>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub ttl_ms: Option<i32>,
    #[serde(default)]
    pub spotlight: bool,
}

fn default_annot_shape() -> String {
    "circle".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotateRequest {
    #[serde(default = "default_annotate_action")]
    pub action: String,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default, alias = "window_id")]
    pub window_id: Option<i64>,
    #[serde(default)]
    pub annotations: Vec<AnnotateItem>,
}

fn default_annotate_action() -> String {
    "draw".to_string()
}

fn parse_annotation_shape(raw: &str) -> SkydiveAnnotationShape {
    match raw.trim().to_ascii_lowercase().as_str() {
        "rect" | "box" | "highlight" => SkydiveAnnotationShape::Rect,
        "arrow" | "pointer" => SkydiveAnnotationShape::Arrow,
        "callout" | "label" | "text" => SkydiveAnnotationShape::Callout,
        _ => SkydiveAnnotationShape::Circle,
    }
}

fn parse_annotation_style(raw: Option<&str>) -> SkydiveVisualStyle {
    match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "cyan" | "blue" | "info" => SkydiveVisualStyle::Observing,
        "violet" | "purple" | "dry_run" => SkydiveVisualStyle::DryRun,
        "amber" | "yellow" | "warn" => SkydiveVisualStyle::Confirm,
        "red" | "danger" | "crimson" => SkydiveVisualStyle::Danger,
        "green" | "emerald" | "success" => SkydiveVisualStyle::Success,
        "coral" | "drive" => SkydiveVisualStyle::Drive,
        _ => SkydiveVisualStyle::Background,
    }
}

/// Handles the `desktop_annotate` MCP tool (Skydive-style on-screen circles, arrows, callouts).
pub fn handle_desktop_annotate(
    app: &AppHandle,
    runtime: &SkydiveRuntime,
    config: &ComputerUseConfig,
    req: AnnotateRequest,
) -> Result<Value, String> {
    if req.action.eq_ignore_ascii_case("clear") {
        skydive_overlay::clear_annotations();
        runtime.push_event(SkydiveActionEvent {
            id: uuid::Uuid::new_v4().simple().to_string(),
            timestamp_ms: unix_now_ms(),
            verb: "annotate_clear".to_string(),
            label: "清除屏幕标注".to_string(),
            app: None,
            route_tier: "OVERLAY".to_string(),
            status: "ok".to_string(),
            duration_ms: Some(0),
            x: None,
            y: None,
        });
        runtime.emit_state(app, config, false);
        return Ok(json!({ "ok": true, "action": "clear" }));
    }

    let window_origin = match (req.pid, req.window_id) {
        (Some(p), Some(w)) => skydive_overlay::query_window_screen_bounds(p, w).map(|(x, y, _, _)| (x, y)),
        _ => None,
    };

    let mut drawn = 0usize;
    for item in &req.annotations {
        let (ox, oy) = window_origin.unwrap_or((0.0, 0.0));
        let sx = ox + item.x;
        let sy = oy + item.y;
        let w = item.width.unwrap_or(56.0).max(16.0);
        let h = item.height.unwrap_or(56.0).max(16.0);
        let to = item.to_x.zip(item.to_y).map(|(tx, ty)| (ox + tx, oy + ty));
        let shape = parse_annotation_shape(&item.shape);
        let style = parse_annotation_style(item.color.as_deref());
        let id = item
            .id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
        let ttl_ms = item.ttl_ms.unwrap_or(6000).clamp(500, 60_000);
        skydive_overlay::show_annotation(
            &id,
            shape,
            sx,
            sy,
            w,
            h,
            to,
            style,
            item.title.as_deref().unwrap_or(""),
            item.body.as_deref().unwrap_or(""),
            ttl_ms,
            item.spotlight,
        );
        drawn += 1;
    }

    runtime.push_event(SkydiveActionEvent {
        id: uuid::Uuid::new_v4().simple().to_string(),
        timestamp_ms: unix_now_ms(),
        verb: "annotate".to_string(),
        label: format!("屏幕视觉标注（{drawn} 项）"),
        app: None,
        route_tier: "OVERLAY".to_string(),
        status: "ok".to_string(),
        duration_ms: Some(0),
        x: None,
        y: None,
    });
    runtime.emit_state(app, config, false);

    Ok(json!({
        "ok": true,
        "action": "draw",
        "drawn": drawn,
        "windowRelative": window_origin.is_some(),
    }))
}

/// Runs a safe, self-contained 4-step Skydive visual showcase on the user's screen
/// without sending any real OS clicks or keystrokes. Supports live Double-Esc cancellation!
pub async fn run_visual_demo(
    app: &AppHandle,
    runtime: &SkydiveRuntime,
    config: &ComputerUseConfig,
    is_paused: impl Fn() -> bool,
) -> Result<(), String> {
    let _ = crate::computer_use::skydive_window::ensure_and_show_companion(app, false);
    let (ox, oy, ow, oh) = (220.0, 140.0, 760.0, 480.0);

    let sleep_abortable = |ms: u64| {
        let is_paused = &is_paused;
        async move {
            let mut elapsed = 0u64;
            while elapsed < ms {
                if is_paused() {
                    return false;
                }
                let slice = (ms - elapsed).min(50);
                tokio::time::sleep(Duration::from_millis(slice)).await;
                elapsed += slice;
            }
            !is_paused()
        }
    };

    runtime.begin_activity(
        SkydivePhase::DryRun,
        Some("Wise 桌面演示".to_string()),
        Some("Skydive 视觉预演".to_string()),
        None,
        None,
        Some("1/4 锁定目标窗口光晕（可随时双击 Esc 急停）".to_string()),
        1,
        4,
    );
    runtime.emit_state(app, config, false);
    skydive_overlay::highlight_window_rect(
        ox,
        oy,
        ow,
        oh,
        SkydiveVisualStyle::DryRun,
        "Skydive · 预演模式（不触发真实键鼠）",
        5200,
    );
    if !sleep_abortable(650).await {
        return Ok(());
    }

    runtime.begin_activity(
        SkydivePhase::DryRun,
        Some("Wise 桌面演示".to_string()),
        Some("Skydive 视觉预演".to_string()),
        None,
        None,
        Some("2/4 贝塞尔光标与点击涟漪".to_string()),
        2,
        4,
    );
    runtime.push_event(SkydiveActionEvent {
        id: uuid::Uuid::new_v4().simple().to_string(),
        timestamp_ms: unix_now_ms(),
        verb: "click".to_string(),
        label: "预演: 点击「开始任务」".to_string(),
        app: Some("Wise 桌面演示".to_string()),
        route_tier: "DRY_RUN".to_string(),
        status: "dry_run".to_string(),
        duration_ms: Some(320),
        x: Some(ox + 210.0),
        y: Some(oy + 170.0),
    });
    runtime.emit_state(app, config, false);
    skydive_overlay::show_action_indicator(
        ox + 210.0,
        oy + 170.0,
        None,
        Some((ox + 150.0, oy + 152.0, 120.0, 36.0)),
        SkydiveActionKind::Click,
        SkydiveVisualStyle::Background,
        "预演: 点击「开始任务」",
        2200,
    );
    if !sleep_abortable(900).await {
        return Ok(());
    }

    runtime.begin_activity(
        SkydivePhase::DryRun,
        Some("Wise 桌面演示".to_string()),
        Some("Skydive 视觉预演".to_string()),
        None,
        None,
        Some("3/4 拖拽轨迹与悬浮按键 HUD".to_string()),
        3,
        4,
    );
    runtime.push_event(SkydiveActionEvent {
        id: uuid::Uuid::new_v4().simple().to_string(),
        timestamp_ms: unix_now_ms(),
        verb: "drag".to_string(),
        label: "预演: 拖拽目标并按 ⌘K".to_string(),
        app: Some("Wise 桌面演示".to_string()),
        route_tier: "DRY_RUN".to_string(),
        status: "dry_run".to_string(),
        duration_ms: Some(360),
        x: Some(ox + 520.0),
        y: Some(oy + 270.0),
    });
    runtime.emit_state(app, config, false);
    skydive_overlay::show_action_indicator(
        ox + 520.0,
        oy + 270.0,
        Some((ox + 210.0, oy + 170.0)),
        None,
        SkydiveActionKind::Drag,
        SkydiveVisualStyle::Drive,
        "预演: 拖拽至右侧区域",
        2200,
    );
    skydive_overlay::show_keycap_hud("⌘ K", Some((ox + 520.0, oy + 270.0)), SkydiveVisualStyle::Drive, 1300);
    if !sleep_abortable(950).await {
        return Ok(());
    }

    runtime.begin_activity(
        SkydivePhase::DryRun,
        Some("Wise 桌面演示".to_string()),
        Some("Skydive 视觉预演".to_string()),
        None,
        None,
        Some("4/4 聚光灯圈选标注与指引卡片".to_string()),
        4,
        4,
    );
    runtime.push_event(SkydiveActionEvent {
        id: uuid::Uuid::new_v4().simple().to_string(),
        timestamp_ms: unix_now_ms(),
        verb: "annotate".to_string(),
        label: "预演: 聚光灯高亮圈选与说明".to_string(),
        app: Some("Wise 桌面演示".to_string()),
        route_tier: "OVERLAY".to_string(),
        status: "ok".to_string(),
        duration_ms: Some(420),
        x: Some(ox + 480.0),
        y: Some(oy + 230.0),
    });
    runtime.emit_state(app, config, false);
    skydive_overlay::show_annotation(
        "demo-circle",
        SkydiveAnnotationShape::Circle,
        ox + 468.0,
        oy + 218.0,
        104.0,
        104.0,
        None,
        SkydiveVisualStyle::Observing,
        "Skydive 聚光灯视觉标注",
        "支持聚光灯圈选、按键 HUD、语音指令与双击 Esc 急停",
        2800,
        true,
    );
    if !sleep_abortable(1200).await {
        return Ok(());
    }
    skydive_overlay::highlight_window_rect(
        ox,
        oy,
        ow,
        oh,
        SkydiveVisualStyle::Success,
        "Skydive · 预演完成",
        900,
    );

    runtime.finish_activity(false);
    runtime.emit_state(app, config, false);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_scope_blocks_non_matching_apps_and_allows_matching() {
        let mut cfg = ComputerUseConfig::default();
        assert!(guard_private_scope(&cfg, Some("Safari"), Some("com.apple.Safari")).is_ok());

        cfg.skydive_private_scope_app = Some("Safari".to_string());
        assert!(guard_private_scope(&cfg, Some("Safari"), None).is_ok());
        assert!(guard_private_scope(&cfg, None, Some("com.apple.Safari")).is_ok());
        assert!(guard_private_scope(&cfg, Some("Finder"), Some("com.apple.finder")).is_err());
        assert!(guard_private_scope(&cfg, None, None).is_err());
    }

    #[test]
    fn confirmation_roundtrip_resolves_approved_and_denied() {
        let runtime = SkydiveRuntime::default();
        let (prompt, mut rx) = runtime.open_confirmation(
            Some("Mail".to_string()),
            Some("New Message".to_string()),
            0,
            "点击「发送」".to_string(),
            "命中高风险规则".to_string(),
        );
        assert!(runtime.resolve_confirmation(&prompt.id, true));
        assert_eq!(rx.try_recv(), Ok(true));
        // Second resolve on same id returns false.
        assert!(!runtime.resolve_confirmation(&prompt.id, false));
    }

    #[test]
    fn emergency_stop_denies_pending_confirmation_and_increments_counter() {
        let runtime = SkydiveRuntime::default();
        let (_prompt, mut rx) = runtime.open_confirmation(
            Some("Finder".to_string()),
            None,
            1,
            "清空废纸篓".to_string(),
            "高风险操作".to_string(),
        );
        runtime.record_emergency_stop("双击 Esc 紧急急停");
        assert_eq!(rx.try_recv(), Ok(false));
        let snap = runtime.snapshot(&ComputerUseConfig::default(), true);
        assert_eq!(snap.phase, SkydivePhase::EmergencyStopped);
        assert_eq!(snap.emergency_stop_count, 1);
        assert!(snap.pending_confirmation.is_none());
    }

    #[test]
    fn expired_confirmation_is_rejected_even_if_the_ui_races_timeout_cleanup() {
        let runtime = SkydiveRuntime::default();
        let (prompt, mut rx) = runtime.open_confirmation(
            Some("Mail".to_string()),
            None,
            0,
            "点击「发送」".to_string(),
            "高风险操作".to_string(),
        );
        {
            let mut guard = runtime.inner.lock().unwrap();
            guard
                .pending_confirm
                .as_mut()
                .expect("pending confirmation")
                .prompt
                .expires_at_ms = unix_now_ms() - 1;
        }
        assert!(!runtime.resolve_confirmation(&prompt.id, true));
        assert_eq!(rx.try_recv(), Ok(false));
        assert!(runtime.snapshot(&ComputerUseConfig::default(), false).pending_confirmation.is_none());
    }

    #[test]
    fn describe_step_visual_produces_chinese_labels() {
        let step: BatchStep = serde_json::from_value(json!({
            "action": "click",
            "name": "导出报告",
            "x": 120,
            "y": 80
        }))
        .unwrap();
        let (kind, verb, label, pt, _) = describe_step_visual(&step);
        assert_eq!(kind, SkydiveActionKind::Click);
        assert_eq!(verb, "click");
        assert_eq!(label, "点击「导出报告」");
        assert_eq!(pt, Some((120.0, 80.0)));
    }

    #[test]
    fn interactive_safety_detects_messaging_deletion_and_publish_actions() {
        let send_mail: BatchStep = serde_json::from_value(json!({
            "action": "click",
            "name": "发送邮件"
        }))
        .unwrap();
        assert!(detect_interactive_high_risk_step(&send_mail).is_some());

        let trash_menu: BatchStep = serde_json::from_value(json!({
            "action": "invoke_menu",
            "path": ["File", "Move to Trash"]
        }))
        .unwrap();
        assert!(detect_interactive_high_risk_step(&trash_menu).is_some());

        let benign: BatchStep = serde_json::from_value(json!({
            "action": "click",
            "name": "打开设置"
        }))
        .unwrap();
        assert!(detect_interactive_high_risk_step(&benign).is_none());
    }

    #[test]
    fn token_only_click_triggers_interactive_safety_via_resolved_anchor() {
        let token_click: BatchStep = serde_json::from_value(json!({
            "action": "click",
            "elementToken": "s00001:42"
        }))
        .unwrap();
        assert!(detect_interactive_high_risk_with_anchor(&token_click, None).is_none());
        assert!(detect_interactive_high_risk_with_anchor(&token_click, Some("确认支付 ¥199")).is_some());
        assert!(detect_interactive_high_risk_with_anchor(&token_click, Some("发送邮件")).is_some());
        assert!(detect_interactive_high_risk_with_anchor(&token_click, Some("关闭提示")).is_none());
    }

    #[test]
    fn private_scope_request_enforces_locked_app_and_rejects_unscoped() {
        let mut cfg = ComputerUseConfig::default();
        cfg.skydive_private_scope_app = Some("Safari".to_string());
        assert!(guard_private_scope_request(&cfg, Some("Safari"), None, None).is_ok());
        assert!(guard_private_scope_request(&cfg, Some("Finder"), None, None).is_err());
        assert!(guard_private_scope_request(&cfg, None, None, None).is_err());
    }
}
