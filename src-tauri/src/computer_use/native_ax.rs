//! A read-only miss is safe to delegate. Once an AX write is attempted its
//! outcome must be reported, even if the IPC response was lost.
use super::executor::BatchStep;
use std::ffi::{c_char, c_void, CString};

type Check = extern "C" fn(*const c_void) -> bool;

#[repr(C)]
struct WiseAxPlanStep {
    op: i32,
    role: *const c_char,
    label: *const c_char,
    value: *const c_char,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum PlanOp {
    SetValue(String),
    SetChecked(bool),
    Press,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PlanStepSpec {
    pub(super) op: PlanOp,
    pub(super) role: &'static std::ffi::CStr,
    pub(super) label: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum NativePlanOutcome {
    UnsupportedTree,
    Miss,
    Executed {
        completed: usize,
        changed_mask: u64,
        error: Option<String>,
    },
}

extern "C" {
    fn wise_ax_prime(accessibility: bool);
    fn wise_ax_prepare_capture(pid: i32, wid: u32, allowed: Check, context: *const c_void);
    fn wise_capture_bounds(pid: i32, wid: u32, out: *mut f64) -> bool;
    fn wise_ax_excluded(pid: i32, wid: u32, labels: *const *const c_char, count: usize) -> u64;
    fn wise_ax_scroll_to(
        pid: i32,
        wid: u32,
        label: *const c_char,
        horizontal: bool,
        percent: f64,
        duration_ms: u32,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
    fn wise_ax_set_checked(
        pid: i32,
        wid: u32,
        label: *const c_char,
        checked: bool,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
    fn wise_ax_field(
        pid: i32,
        wid: u32,
        label: *const c_char,
        output: *mut u8,
        capacity: usize,
        length: *mut usize,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
    fn wise_ax_check_fields(
        pid: i32,
        wid: u32,
        labels: *const *const c_char,
        values: *const *const c_char,
        count: usize,
        verified: *mut usize,
        budget_ms: u32,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
    fn wise_ax_confirm(
        pid: i32,
        wid: u32,
        role: *const c_char,
        text: *const c_char,
        budget_ms: u32,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
    fn wise_ax_perform(
        pid: i32,
        wid: u32,
        role: *const c_char,
        label: *const c_char,
        value: *const c_char,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
    #[allow(dead_code)]
    fn wise_ax_perform_fields(
        pid: i32,
        wid: u32,
        labels: *const *const c_char,
        values: *const *const c_char,
        count: usize,
        completed: *mut usize,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
    fn wise_ax_perform_plan(
        pid: i32,
        wid: u32,
        steps: *const WiseAxPlanStep,
        count: usize,
        completed: *mut usize,
        changed_mask: *mut u64,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
    fn wise_ax_invoke_menu(
        pid: i32,
        path: *const *const c_char,
        count: usize,
        allowed: Check,
        context: *const c_void,
    ) -> i32;
}

pub(super) async fn prepare_capture(pid: i64, wid: i64) {
    let (Ok(pid), Ok(wid)) = (i32::try_from(pid), u32::try_from(wid)) else {
        return;
    };
    let permit = super::control::current();
    let _ = tokio::task::spawn_blocking(move || {
        // SAFETY: the permit outlives the synchronous geometry check.
        unsafe { wise_ax_prepare_capture(pid, wid, allowed, std::ptr::from_ref(&permit).cast()) }
    })
    .await;
}

pub(super) async fn capture_bounds(pid: i64, wid: i64) -> Option<[f64; 4]> {
    let pid = i32::try_from(pid).ok()?;
    let wid = u32::try_from(wid).ok()?;
    tokio::task::spawn_blocking(move || {
        let mut bounds = [0.0; 4];
        // SAFETY: the synchronous call writes at most four doubles and
        // retains neither the buffer nor the window.
        let found = unsafe { wise_capture_bounds(pid, wid, bounds.as_mut_ptr()) };
        (found && bounds.iter().all(|x| x.is_finite())).then_some(bounds)
    })
    .await
    .ok()
    .flatten()
}

// Only readiness is cached. Each actual request rechecks AX trust and
// resolves live window geometry. Never race a tentative write against a driver.
struct Warmup {
    started: std::time::Instant,
    ready: tokio::sync::watch::Receiver<bool>,
}

static PRIMING: std::sync::OnceLock<Warmup> = std::sync::OnceLock::new();

// A single shared grace period across all requests. A slow system probe
// must not charge every step its own timeout or race a second writer.
const STARTUP_GRACE: std::time::Duration = std::time::Duration::from_millis(100);

impl Warmup {
    async fn wait(&self, optional: bool) -> Result<bool, String> {
        super::control::check()?;
        if *self.ready.borrow() {
            return Ok(true);
        }
        let mut rx = self.ready.clone();
        let mut ready = false;
        let notified = async {
            ready = rx.wait_for(|ready| *ready).await.is_ok();
        };
        if optional {
            let remaining = STARTUP_GRACE.saturating_sub(self.started.elapsed());
            if remaining.is_zero() {
                return Ok(false);
            }
            super::control::wait_before_dispatch(async {
                let _ = tokio::time::timeout(remaining, notified).await;
            })
            .await?;
        } else {
            super::control::wait_before_dispatch(notified).await?;
        }
        Ok(ready)
    }
}

pub(super) fn warm() {
    PRIMING.get_or_init(|| {
        let started = std::time::Instant::now();
        let (tx, rx) = tokio::sync::watch::channel(false);
        tokio::spawn(async move {
            // SAFETY: both synchronous probes take a boolean by value.
            // Neither borrows nor returns any data.
            let ax = tokio::task::spawn_blocking(|| unsafe { wise_ax_prime(true) });
            let cg = tokio::task::spawn_blocking(|| unsafe { wise_ax_prime(false) });
            let _ = tokio::join!(ax, cg);
            tx.send_replace(true);
        });
        Warmup { started, ready: rx }
    });
}

// Benchmark identical writes while alternating only the observation path.
#[cfg(test)]
tokio::task_local! {
    pub(super) static DRIVER_READS: ();
}

fn priming() -> bool {
    PRIMING
        .get()
        .is_some_and(|state| !*state.ready.borrow() && state.ready.has_changed().is_ok())
}

pub(super) async fn wait_for_warmup() -> Result<(), String> {
    warm();
    if PRIMING.get().unwrap().wait(false).await? {
        Ok(())
    } else {
        Err("原生控件初始化中断，未执行操作。".into())
    }
}

extern "C" fn allowed(context: *const c_void) -> bool {
    // SAFETY: the bridge calls this synchronously with our own borrowed
    // permit pointer. No native operation retains it after returning.
    let permit = unsafe { &*context.cast::<Option<super::control::Permit>>() };
    permit.as_ref().is_none_or(super::control::Permit::valid)
}

fn target(step: &BatchStep) -> Option<(&'static std::ffi::CStr, &str, Option<&str>)> {
    let (role, name, text) = match step {
        BatchStep::SetValue {
            role: Some(role),
            name: Some(name),
            element_token: None,
            nth: None,
            value,
        } => {
            let ax_role = match role.trim().to_ascii_lowercase().as_str() {
                "axtextfield" | "textfield" | "axsearchfield" | "searchfield" => c"AXTextField",
                "axtextarea" | "textarea" => c"AXTextArea",
                _ => return None,
            };
            (ax_role, name.as_str(), Some(value.as_str()))
        }
        BatchStep::Click {
            role: Some(role),
            name: Some(name),
            element_token: None,
            nth: None,
            x: None,
            y: None,
            from_zoom: false,
            capture_id: None,
            button: None,
            clicks: None | Some(1),
            ax_action: None,
            modifiers,
            delivery_mode: None,
            fallback_visual_target: None,
            timeout_ms: None,
            expect_change: false,
        } if modifiers.is_empty() => {
            let ax_role = match role.trim().to_ascii_lowercase().as_str() {
                "axbutton" | "button" => c"AXButton",
                "axradiobutton" | "radiobutton" | "radio" => c"AXRadioButton",
                "axpopupbutton" | "popupbutton" => c"AXPopUpButton",
                "axmenubutton" | "menubutton" => c"AXMenuButton",
                _ => return None,
            };
            (ax_role, name.as_str(), None)
        }
        _ => return None,
    };
    (!name.trim().is_empty()
        && !name.contains('\0')
        && text.is_none_or(|v| v.len() <= 65536 && !v.contains('\0')))
    .then_some((role, name, text))
}

fn batch_text_field_write(step: &BatchStep) -> Option<(&str, &str)> {
    let (role, name, Some(value)) = target(step)? else {
        return None;
    };
    (role == c"AXTextField").then_some((name, value))
}

pub(super) fn plan_step(step: &BatchStep) -> Option<PlanStepSpec> {
    let spec = match step {
        BatchStep::SetValue {
            role: Some(role),
            name: Some(name),
            element_token: None,
            nth: None,
            value,
        } => {
            let ax_role = match role.trim().to_ascii_lowercase().as_str() {
                "axtextfield" | "textfield" | "axsearchfield" | "searchfield" => c"AXTextField",
                "axtextarea" | "textarea" => c"AXTextArea",
                _ => return None,
            };
            if value.len() > 65536 || value.contains('\0') {
                return None;
            }
            PlanStepSpec {
                op: PlanOp::SetValue(value.clone()),
                role: ax_role,
                label: name.clone(),
            }
        }
        BatchStep::SetChecked(target) => PlanStepSpec {
            op: PlanOp::SetChecked(target.checked),
            role: c"AXCheckBox",
            label: target.name.clone(),
        },
        BatchStep::Click {
            role: Some(role),
            name: Some(name),
            element_token: None,
            nth: None,
            x: None,
            y: None,
            from_zoom: false,
            capture_id: None,
            button: None,
            clicks: None | Some(1),
            ax_action: None,
            modifiers,
            delivery_mode: None,
            fallback_visual_target: None,
            timeout_ms: None,
            expect_change: false,
        } if modifiers.is_empty() => {
            let ax_role = match role.trim().to_ascii_lowercase().as_str() {
                "axbutton" | "button" => c"AXButton",
                "axradiobutton" | "radiobutton" | "radio" => c"AXRadioButton",
                "axpopupbutton" | "popupbutton" => c"AXPopUpButton",
                "axmenubutton" | "menubutton" => c"AXMenuButton",
                "axtab" | "tab" => c"AXTab",
                "axdisclosuretriangle" | "disclosuretriangle" => c"AXDisclosureTriangle",
                _ => return None,
            };
            PlanStepSpec {
                op: PlanOp::Press,
                role: ax_role,
                label: name.clone(),
            }
        }
        _ => return None,
    };
    (!spec.label.trim().is_empty() && !spec.label.contains('\0')).then_some(spec)
}

pub(super) fn menu_path_valid(path: &[String]) -> bool {
    (2..=8).contains(&path.len())
        && path
            .iter()
            .all(|seg| !seg.trim().is_empty() && !seg.contains('\0') && seg.len() <= 512)
}

fn result(code: i32) -> Option<Result<(), String>> {
    match code {
        0 | -12 => None,
        1 => Some(Ok(())),
        -2 => Some(Err(
            "原生窗口中存在多个同名控件，未操作。请指定 elementToken 或 nth。".into(),
        )),
        -7 => Some(Err(
            "[AX_TARGET_CHANGED] 窗口或控件已变化，已停止操作。请重新检查目标。".into(),
        )),
        -6 => Some(Err("指定控件受保护、不可用或值过长，已停止操作。".into())),
        -4 => Some(Err(super::control::check().err()
            .unwrap_or_else(|| super::control::INTERRUPTED.into()))),
        -5 => Some(Err(
            "[WINDOW_MODAL] 目标窗口被对话框阻挡，未操作。请先检查弹窗。".into(),
        )),
        -8 => Some(Err(
            "复选框为混合状态或无法读取勾选状态，未操作。".into(),
        )),
        -3 => Some(Err(
            "[ACTION_OUTCOME_UNKNOWN] 已发送赋值，但回读值不符。请先检查窗口，不要直接重试。"
                .into(),
        )),
        _ => Some(Err(
            "[ACTION_OUTCOME_UNKNOWN] 原生操作的执行结果无法确认。请核对窗口，不要直接重试。"
                .into(),
        )),
    }
}

/// A missing AX entry is not evidence of availability. Check the native
/// tree once for all unresolved names before considering OCR or a model.
pub(super) async fn excluded(window: (i64, i64), targets: &[&str]) -> u32 {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    if targets.is_empty() || targets.len() > 32 || priming() {
        return 0;
    }
    let (Ok(pid), Ok(wid)) = (i32::try_from(window.0), u32::try_from(window.1)) else {
        return 0;
    };
    let mut labels = Vec::new();
    for (i, target) in targets.iter().enumerate() {
        if target.is_empty() || target.trim().starts_with("symbol:") || target.len() > 4096 {
            continue;
        }
        let literal = target.trim();
        let hint = super::visual_match::label_hint(literal);
        for name in [Some(literal), (hint != literal).then_some(hint)]
            .into_iter()
            .flatten()
        {
            if let Ok(label) = CString::new(name) {
                labels.push((i, label));
            }
        }
    }
    if labels.is_empty() {
        return 0;
    }
    let Ok(slot) = SLOTS.try_acquire() else {
        return 0;
    };
    let task = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let names = labels
            .iter()
            .map(|(_, label)| label.as_ptr())
            .collect::<Vec<_>>();
        // SAFETY: the native call borrows at most 64 live C strings and
        // retains no addresses. Map literal and hint back to the same slot.
        let mask = unsafe { wise_ax_excluded(pid, wid, names.as_ptr(), names.len()) };
        let mut blocked = 0u32;
        for (bit, (target, _)) in labels.iter().enumerate() {
            if mask & (1u64 << bit) != 0 {
                blocked |= 1u32 << target;
            }
        }
        blocked
    });
    tokio::time::timeout(std::time::Duration::from_millis(90), task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(0)
}

pub(super) async fn scroll_to(
    window: (i64, i64),
    target: &super::executor::ScrollTarget,
) -> Result<bool, String> {
    let pid = i32::try_from(window.0).map_err(|_| "无效的进程标识")?;
    let wid = u32::try_from(window.1).map_err(|_| "无效的窗口标识")?;
    let label = target.name.as_deref().map(CString::new).transpose()
        .map_err(|_| "无效的滚动区域名称")?;
    let horizontal = matches!(target.axis, super::executor::ScrollAxis::Horizontal);
    let (percent, duration) = (target.percent, target.duration_ms);
    wait_for_warmup().await?;
    let permit = super::control::current();
    let code = tokio::task::spawn_blocking(move || {
        // SAFETY: the synchronous bridge borrows the optional label and
        // cancellation permit only for the duration of this call.
        unsafe {
            wise_ax_scroll_to(
                pid, wid, label.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                horizontal, percent, duration, allowed, std::ptr::from_ref(&permit).cast(),
            )
        }
    }).await.unwrap_or(-1);
    match code {
        1 => Ok(true),
        2 => Ok(false),
        0 => Err("未找到可精确定位的原生滚动条。请检查滚动区域及方向。".into()),
        -2 => Err("有多个匹配的滚动区域，未操作。请用 name 指定唯一的区域名称。".into()),
        -9 => Err("[SCROLL_INTERRUPTED] 滚动位置已被其他操作改变，已停止。".into()),
        _ => result(code).unwrap_or_else(|| Err("滚动状态未知".into())).map(|_| true),
    }
}

/// Returns true for a verified change and false for an already satisfied
/// state. There is no generic click fallback, even for a pre-dispatch miss.
pub(super) async fn set_checked(
    window: (i64, i64),
    name: &str,
    checked: bool,
) -> Result<bool, String> {
    let pid = i32::try_from(window.0).map_err(|_| "无效的进程标识")?;
    let wid = u32::try_from(window.1).map_err(|_| "无效的窗口标识")?;
    let label = CString::new(name).map_err(|_| "无效的复选框名称")?;
    wait_for_warmup().await?;
    let permit = super::control::current();
    let code = tokio::task::spawn_blocking(move || {
        // SAFETY: The label and permit outlive this synchronous call. The
        // native bridge never retains them or the callback context.
        unsafe {
            wise_ax_set_checked(
                pid,
                wid,
                label.as_ptr(),
                checked,
                allowed,
                std::ptr::from_ref(&permit).cast(),
            )
        }
    })
    .await
    .unwrap_or(-1);
    match code {
        1 => Ok(true),
        2 => Ok(false),
        -2 => Err("存在多个同名复选框，未操作。请检查窗口并明确目标。".into()),
        -8 => Err("复选框为混合状态或无法读取勾选状态，未操作。".into()),
        0 => Err("无法安全定位或操作该复选框，请检查窗口和辅助功能权限。".into()),
        _ => result(code)
            .unwrap_or_else(|| Err("复选框状态未知".into()))
            .map(|_| true),
    }
}

pub(super) async fn perform(window: (i64, i64), step: &BatchStep) -> Option<Result<(), String>> {
    let (role, label, text) = target(step)?;
    if let Some(state) = PRIMING.get() {
        match state.wait(true).await {
            Ok(true) => (),
            Ok(false) => return None,
            Err(error) => return Some(Err(error)),
        }
    }
    let pid = i32::try_from(window.0).ok()?;
    let wid = u32::try_from(window.1).ok()?;
    let name = CString::new(label).ok()?;
    let value = text.map(CString::new).transpose().ok()?;
    let permit = super::control::current();
    let code = tokio::task::spawn_blocking(move || {
        // SAFETY: role is static and both UTF-8 allocations outlive the synchronous call.
        // A null value denotes AXPress. Neither pointer is retained by the bridge.
        unsafe {
            wise_ax_perform(
                pid,
                wid,
                role.as_ptr(),
                name.as_ptr(),
                value.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
                allowed,
                std::ptr::from_ref(&permit).cast(),
            )
        }
    })
    .await
    .unwrap_or(-1);
    result(code)
}

/// Executes 2..=32 contiguous plain `AXTextField` `SetValue` steps over a single native window
/// and AX tree scan, while still checking the cancellation permit and validating live window
/// geometry/children/sheet invariants before every individual write.
/// Returns `None` only on a clean pre-write miss (`completed == 0 && code == 0`).
#[allow(dead_code)]
pub(super) async fn perform_fields(
    window: (i64, i64),
    steps: &[BatchStep],
) -> Option<(usize, Option<String>)> {
    let pairs: Vec<_> = steps
        .iter()
        .take(32)
        .map_while(|step| {
            let (name, value) = batch_text_field_write(step)?;
            Some((CString::new(name).ok()?, CString::new(value).ok()?))
        })
        .collect();
    if pairs.len() < 2 {
        return None;
    }
    if let Some(state) = PRIMING.get() {
        match state.wait(true).await {
            Ok(true) => (),
            Ok(false) => return None,
            Err(error) => return Some((0, Some(error))),
        }
    }
    let pid = i32::try_from(window.0).ok()?;
    let wid = u32::try_from(window.1).ok()?;
    let count = pairs.len();
    let permit = super::control::current();
    let (code, completed) = tokio::task::spawn_blocking(move || {
        let names: Vec<_> = pairs.iter().map(|(n, _)| n.as_ptr()).collect();
        let values: Vec<_> = pairs.iter().map(|(_, v)| v.as_ptr()).collect();
        let mut completed = 0usize;
        // SAFETY: both pointer arrays have equal length and all backing CStrings
        // and the cancellation permit outlive the synchronous native call.
        let code = unsafe {
            wise_ax_perform_fields(
                pid,
                wid,
                names.as_ptr(),
                values.as_ptr(),
                count,
                &mut completed,
                allowed,
                std::ptr::from_ref(&permit).cast(),
            )
        };
        (code, completed)
    })
    .await
    .unwrap_or((-1, 0));
    if completed > count || (code == 1) != (completed == count) {
        return Some((
            completed.min(count),
            Some("[ACTION_OUTCOME_UNKNOWN] 批量原生赋值回执不一致，已停止操作。".into()),
        ));
    }
    if code == 0 && completed == 0 {
        return None;
    }
    Some((completed, result(code).and_then(Result::err)))
}

/// Executes a contiguous heterogeneous prefix of native semantic AX steps (`SetValue` on
/// textfield/searchfield/textarea, `SetChecked`, and an optional trailing `Press`) in ONE
/// window + BFS scan while preserving strict per-step cancellation and read-back invariants.
pub(super) async fn perform_plan(window: (i64, i64), steps: &[BatchStep]) -> NativePlanOutcome {
    let mut specs = Vec::with_capacity(steps.len().min(32));
    for step in steps.iter().take(32) {
        let Some(spec) = plan_step(step) else {
            break;
        };
        let is_press = matches!(spec.op, PlanOp::Press);
        specs.push(spec);
        // Stop immediately after a Press because it may open a sheet or mutate window layout.
        if is_press {
            break;
        }
    }
    if specs.is_empty() {
        return NativePlanOutcome::Miss;
    }
    let has_checked = specs.iter().any(|s| matches!(s.op, PlanOp::SetChecked(_)));
    if let Some(state) = PRIMING.get() {
        match state.wait(!has_checked).await {
            Ok(true) => (),
            Ok(false) => return NativePlanOutcome::Miss,
            Err(error) => {
                return NativePlanOutcome::Executed {
                    completed: 0,
                    changed_mask: 0,
                    error: Some(error),
                };
            }
        }
    }
    let (Ok(pid), Ok(wid)) = (i32::try_from(window.0), u32::try_from(window.1)) else {
        return NativePlanOutcome::Miss;
    };
    let count = specs.len();
    let prepared: Option<Vec<_>> = specs
        .into_iter()
        .map(|spec| {
            let label = CString::new(spec.label).ok()?;
            let (op, value) = match spec.op {
                PlanOp::SetValue(v) => (1, Some(CString::new(v).ok()?)),
                PlanOp::SetChecked(checked) => {
                    (2, Some(CString::new(if checked { "1" } else { "0" }).ok()?))
                }
                PlanOp::Press => (3, None),
            };
            Some((op, spec.role, label, value))
        })
        .collect();
    let Some(prepared) = prepared else {
        return NativePlanOutcome::Miss;
    };
    let permit = super::control::current();
    let (code, completed, changed_mask) = tokio::task::spawn_blocking(move || {
        let c_steps: Vec<WiseAxPlanStep> = prepared
            .iter()
            .map(|(op, role, label, value)| WiseAxPlanStep {
                op: *op,
                role: role.as_ptr(),
                label: label.as_ptr(),
                value: value.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
            })
            .collect();
        let mut completed = 0usize;
        let mut changed_mask = 0u64;
        // SAFETY: c_steps, all backing CStrings, static role strings, and permit outlive the synchronous call.
        let code = unsafe {
            wise_ax_perform_plan(
                pid,
                wid,
                c_steps.as_ptr(),
                count,
                &mut completed,
                &mut changed_mask,
                allowed,
                std::ptr::from_ref(&permit).cast(),
            )
        };
        (code, completed, changed_mask)
    })
    .await
    .unwrap_or((-1, 0, 0));
    if completed > count || (code == 1) != (completed == count) {
        return NativePlanOutcome::Executed {
            completed: completed.min(count),
            changed_mask,
            error: Some("[ACTION_OUTCOME_UNKNOWN] 批量原生执行回执不一致，已停止操作。".into()),
        };
    }
    if code == -12 && completed == 0 {
        return NativePlanOutcome::UnsupportedTree;
    }
    if code == 0 && completed == 0 {
        return NativePlanOutcome::Miss;
    }
    NativePlanOutcome::Executed {
        completed,
        changed_mask,
        error: result(code).and_then(Result::err),
    }
}

/// Directly invokes a native macOS `AXMenuBar` item chain without AppleScript/System Events.
/// Returns `None` on a clean pre-write miss so the caller can delegate to `cua-driver`.
pub(super) async fn invoke_menu(pid: i64, path: &[String]) -> Option<Result<(), String>> {
    if !menu_path_valid(path) {
        return None;
    }
    if let Some(state) = PRIMING.get() {
        match state.wait(true).await {
            Ok(true) => (),
            Ok(false) => return None,
            Err(error) => return Some(Err(error)),
        }
    }
    let pid = i32::try_from(pid).ok()?;
    let segments: Vec<CString> = path
        .iter()
        .map(|s| CString::new(s.trim()).ok())
        .collect::<Option<Vec<_>>>()?;
    let permit = super::control::current();
    let code = tokio::task::spawn_blocking(move || {
        let ptrs: Vec<*const c_char> = segments.iter().map(|s| s.as_ptr()).collect();
        // SAFETY: ptrs, segments, and permit remain alive until the synchronous call returns.
        unsafe {
            wise_ax_invoke_menu(
                pid,
                ptrs.as_ptr(),
                ptrs.len(),
                allowed,
                std::ptr::from_ref(&permit).cast(),
            )
        }
    })
    .await
    .unwrap_or(-1);
    result(code)
}

// None is a read-only miss. The driver may take over, but duplicate,
// protected, interrupted or modal results must never be retried.
pub(super) async fn field(
    window: (i64, i64),
    label: &str,
    read: bool,
) -> Option<Result<String, String>> {
    if priming() {
        return None;
    }
    #[cfg(test)]
    if DRIVER_READS.try_with(|_| ()).is_ok() {
        return None;
    }
    let pid = i32::try_from(window.0).ok()?;
    let wid = u32::try_from(window.1).ok()?;
    let label = CString::new(label).ok()?;
    let permit = super::control::current();
    tokio::task::spawn_blocking(move || {
        let mut bytes = if read { vec![0u8; 65536] } else { Vec::new() };
        let mut len = 0;
        let output = if read {
            bytes.as_mut_ptr()
        } else {
            std::ptr::null_mut()
        };
        // SAFETY: the bridge borrows all pointers only during this call and
        // bounds every copy by the passed capacity. No NUL-terminated reads.
        let code = unsafe {
            wise_ax_field(
                pid,
                wid,
                label.as_ptr(),
                output,
                bytes.len(),
                &mut len,
                allowed,
                std::ptr::from_ref(&permit).cast(),
            )
        };
        result(code).map(|status| {
            status?;
            bytes.truncate(len);
            String::from_utf8(bytes).map_err(|_| "字段不是有效的 UTF-8 文本".into())
        })
    })
    .await
    .ok()
    .flatten()
}

fn field_assertion(step: &BatchStep) -> Option<(&str, &str, u64)> {
    let BatchStep::AssertState {
        role: Some(role),
        name: Some(name),
        value_contains: Some(value),
        text_contains: None,
        text_not_contains: None,
        timeout_ms,
    } = step
    else {
        return None;
    };
    let (name, value) = (name.trim(), value.trim());
    let timeout = timeout_ms.unwrap_or(2000).min(10_000);
    (timeout >= 400
        && (role.eq_ignore_ascii_case("textfield") || role.eq_ignore_ascii_case("axtextfield"))
        && [name, value]
            .iter()
            .all(|s| !s.is_empty() && s.len() <= 4096 && !s.contains('\0')))
    .then_some((name, value, timeout))
}

// Only the leading contiguous checks can share a lookup. Writes, other
// conditions and negative assertions are strict boundaries.
pub(super) async fn confirm_fields(
    window: (i64, i64),
    steps: &[(usize, BatchStep)],
    payload: &mut serde_json::Value,
) -> Option<(usize, Option<String>)> {
    let (_, _, timeout) = field_assertion(&steps.first()?.1)?;
    if priming() {
        return None;
    }
    #[cfg(test)]
    if DRIVER_READS.try_with(|_| ()).is_ok() {
        return None;
    }
    let pid = i32::try_from(window.0).ok()?;
    let wid = u32::try_from(window.1).ok()?;
    let checks: Vec<_> = steps
        .iter()
        .take(32)
        .map_while(|(_, step)| {
            let (name, value, _) = field_assertion(step)?;
            Some((CString::new(name).ok()?, CString::new(value).ok()?))
        })
        .collect();
    let count = checks.len();
    let permit = super::control::current();
    let start = std::time::Instant::now();
    let (code, verified) = tokio::task::spawn_blocking(move || {
        let names: Vec<_> = checks.iter().map(|(name, _)| name.as_ptr()).collect();
        let values: Vec<_> = checks.iter().map(|(_, value)| value.as_ptr()).collect();
        let mut verified = 0;
        // SAFETY: the two arrays are equally sized. Their backing strings
        // and the permit remain alive until the synchronous scan returns.
        let code = unsafe {
            wise_ax_check_fields(
                pid,
                wid,
                names.as_ptr(),
                values.as_ptr(),
                count,
                &mut verified,
                timeout.saturating_sub(start.elapsed().as_millis() as u64) as u32,
                allowed,
                std::ptr::from_ref(&permit).cast(),
            )
        };
        (code, verified)
    })
    .await
    .ok()?;
    if verified > count || (code == 1) != (verified == count) {
        return Some((0, Some("表单核验回执不一致，已停止操作。".into())));
    }
    if code == -10 {
        return Some((verified, Some("等待字段内容超时，后续步骤已取消。".into())));
    }
    if code == 0 && verified == 0 {
        // The driver may wait for a delayed value. Spend only the balance
        // of the original timeout on that same assertion.
        let remaining = timeout.saturating_sub(start.elapsed().as_millis() as u64);
        if remaining == 0 {
            return Some((0, Some("等待字段内容超时。".into())));
        }
        if let Some(ms) = payload.pointer_mut("/steps/0/expect/0/timeout_ms") {
            *ms = remaining.into();
        }
        return None;
    }
    Some((verified, result(code).and_then(Result::err)))
}

struct VisibleCondition<'a> {
    role: &'static std::ffi::CStr,
    needle: &'a str,
    timeout: u64,
}

fn proof(step: &BatchStep) -> Option<VisibleCondition<'_>> {
    let (text, role, name, timeout) = match step {
        BatchStep::WaitFor {
            text_contains,
            role,
            name,
            gone: false,
            timeout_ms,
        } => (text_contains, role, name, *timeout_ms),
        BatchStep::AssertState {
            text_contains,
            role,
            name,
            text_not_contains: None,
            value_contains: None,
            timeout_ms,
        } => (text_contains, role, name, timeout_ms.unwrap_or(2000)),
        _ => return None,
    };
    // A control name and visible text have different matching semantics.
    // Never discharge a compound check with evidence for just one part.
    let (role, needle) = match (text, role, name) {
        (Some(text), None, None) => (c"AXStaticText", text),
        (None, Some(role), Some(name)) => {
            let role = match role.trim().to_ascii_lowercase().as_str() {
                "button" | "axbutton" => c"AXButton",
                "textfield" | "axtextfield" => c"AXTextField",
                "checkbox" | "axcheckbox" => c"AXCheckBox",
                _ => return None,
            };
            (role, name)
        }
        _ => return None,
    };
    let needle = needle.trim();
    (!needle.is_empty() && needle.len() <= 4096 && !needle.contains('\0') && timeout >= 400)
        .then_some(VisibleCondition {
            role,
            needle,
            timeout: timeout.min(10_000),
        })
}

// Only positive evidence can end the wait early. Charge the native probe
// against the caller's original deadline before a driver fallback.
pub(super) async fn confirm(
    window: (i64, i64),
    step: &BatchStep,
    payload: &mut serde_json::Value,
) -> Option<Result<(), String>> {
    let VisibleCondition {
        role,
        needle,
        timeout,
    } = proof(step)?;
    let start = std::time::Instant::now();
    let ready = if let Some(state) = PRIMING.get() {
        match state.wait(true).await {
            Ok(ready) => ready,
            Err(error) => return Some(Err(error)),
        }
    } else {
        true
    };
    #[cfg(test)]
    if DRIVER_READS.try_with(|_| ()).is_ok() {
        return None;
    }
    let pid = i32::try_from(window.0).ok()?;
    let wid = u32::try_from(window.1).ok()?;
    let text = CString::new(needle).ok()?;
    let permit = super::control::current();
    let code = tokio::task::spawn_blocking(move || {
        if !ready {
            return 0;
        }
        // SAFETY: role is static. The callback and CString live until the private
        // run-loop source is detached and the synchronous call returns.
        unsafe {
            wise_ax_confirm(
                pid,
                wid,
                role.as_ptr(),
                text.as_ptr(),
                timeout.saturating_sub(start.elapsed().as_millis() as u64) as u32,
                allowed,
                std::ptr::from_ref(&permit).cast(),
            )
        }
    })
    .await
    .unwrap_or(0);
    if code == 0 {
        let remaining = timeout.saturating_sub(start.elapsed().as_millis() as u64);
        if remaining == 0 {
            return Some(Err("等待窗口条件超时".into()));
        }
        let path = if matches!(step, BatchStep::WaitFor { .. }) {
            "/steps/0/wait_for/timeout_ms"
        } else {
            "/steps/0/expect/0/timeout_ms"
        };
        if let Some(ms) = payload.pointer_mut(path) {
            *ms = remaining.into();
        }
    }
    result(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cold_grace_expires_once_and_late_readiness_still_wins() {
        let (tx, ready) = tokio::sync::watch::channel(false);
        let state = Warmup {
            started: std::time::Instant::now() - STARTUP_GRACE,
            ready,
        };
        for _ in 0..3 {
            assert!(!state.wait(true).await.unwrap());
        }
        tx.send_replace(true);
        assert!(state.wait(true).await.unwrap());
        drop(tx);
        assert!(state.wait(false).await.unwrap());
    }

    #[tokio::test]
    async fn warmup_notifies_all_waiters_and_handles_closed_probe() {
        let (tx, ready) = tokio::sync::watch::channel(false);
        let state = Warmup { started: std::time::Instant::now(), ready };
        let publish = async {
            tokio::task::yield_now().await;
            tx.send_replace(true);
        };
        let (first, second, _) = tokio::join!(state.wait(true), state.wait(false), publish);
        assert_eq!(first, Ok(true));
        assert_eq!(second, Ok(true));
        tx.send_replace(false);
        drop(tx);
        assert_eq!(state.wait(true).await, Ok(false));
    }

    #[tokio::test]
    async fn pausing_during_initialization_revokes_both_write_paths() {
        use crate::computer_use::control::{Control, INTERRUPTED};
        for optional in [true, false] {
            let gate = Control::default();
            let (tx, ready) = tokio::sync::watch::channel(false);
            let state = Warmup { started: std::time::Instant::now(), ready };
            let pulse = async {
                gate.pause(true);
                gate.pause(false);
                tx.send_replace(true);
            };
            let (result, _) = tokio::join!(biased; gate.run(state.wait(optional)), pulse);
            assert_eq!(result.unwrap().unwrap_err(), INTERRUPTED);
            assert_eq!(gate.run(state.wait(optional)).await.unwrap(), Ok(true));
        }
    }

    #[test]
    fn field_proof_requires_one_complete_plain_text_condition() {
        let base = json!({"action":"assert_state","role":"AXTextField","name":" 标题 ",
            "valueContains":" 文本 "});
        let eligible = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(field_assertion(&eligible), Some(("标题", "文本", 2000)));
        for (key, value) in [
            ("role", json!("AXSecureTextField")),
            ("role", json!("AXTextArea")),
            ("role", serde_json::Value::Null),
            ("name", json!(" ")),
            ("valueContains", json!("")),
            ("textContains", json!("同时可见")),
            ("textNotContains", json!("错误")),
            ("valueContains", json!("a\0b")),
            ("name", json!("a\0b")),
            ("valueContains", json!("x".repeat(4097))),
            ("timeoutMs", json!(50)),
        ] {
            let mut raw = base.clone();
            raw[key] = value;
            let step = serde_json::from_value(raw).unwrap();
            assert!(field_assertion(&step).is_none(), "{key}");
        }
    }

    #[test]
    fn named_proofs_require_a_single_complete_supported_selector() {
        for (input, expected) in [
            ("button", c"AXButton"),
            (" AXCheckBox ", c"AXCheckBox"),
            ("TextField", c"AXTextField"),
        ] {
            for action in ["wait_for", "assert_state"] {
                let step = serde_json::from_value(json!({
                    "action":action,"role":input,"name":" 保存 ","timeoutMs":25000
                }))
                .unwrap();
                let condition = proof(&step).unwrap();
                assert_eq!(condition.role, expected);
                assert_eq!(condition.needle, "保存");
                assert_eq!(condition.timeout, 10_000);
            }
        }
        for (key, value) in [
            ("role", json!("AXLink")),
            ("role", json!("AXSecureTextField")),
            ("role", serde_json::Value::Null),
            ("name", serde_json::Value::Null),
            ("name", json!(" ")),
            ("name", json!("保存\0")),
            ("name", json!("a".repeat(4097))),
            ("textContains", json!("已完成")),
            ("textNotContains", json!("失败")),
            ("valueContains", json!("保存")),
            ("timeoutMs", json!(120)),
        ] {
            let mut step = json!({"action":"assert_state","role":"button","name":"保存"});
            step[key] = value;
            assert!(
                proof(&serde_json::from_value(step).unwrap()).is_none(),
                "{key}"
            );
        }
        let gone = json!({"action":"wait_for","role":"button","name":"保存","gone":true});
        assert!(proof(&serde_json::from_value(gone).unwrap()).is_none());
    }

    #[test]
    fn visible_text_proofs_reject_partial_and_negative_conditions() {
        let eligible = json!({"action":"wait_for","textContains":"已完成"});
        assert!(proof(&serde_json::from_value(eligible.clone()).unwrap()).is_some());
        for (key, value) in [
            ("role", json!("button")),
            ("name", json!("继续")),
            ("gone", json!(true)),
            ("timeoutMs", json!(120)),
            ("textContains", json!(" ")),
        ] {
            let mut step = eligible.clone();
            step[key] = value;
            assert!(proof(&serde_json::from_value(step).unwrap()).is_none());
        }
        let compound =
            json!({"action":"assert_state","textContains":"已完成","textNotContains":"失败"});
        assert!(proof(&serde_json::from_value(compound).unwrap()).is_none());
    }

    #[test]
    fn respects_precise_or_nonstandard_action_requests() {
        let base = json!({"action":"click","role":"button","name":"确定"});
        assert!(target(&serde_json::from_value(base.clone()).unwrap()).is_some());
        for (key, value) in [
            ("nth", json!(0)),
            ("elementToken", json!("t")),
            ("modifiers", json!(["cmd"])),
            ("expectChange", json!(true)),
            ("deliveryMode", json!("foreground")),
            ("timeoutMs", json!(80)),
            ("fallbackVisualTarget", json!("确定")),
            ("count", json!(2)),
            ("fromZoom", json!(true)),
            ("button", json!("right")),
            ("x", json!(11)),
            ("captureId", json!("c")),
            ("role", json!("link")),
            ("name", json!(" ")),
        ] {
            let mut step = base.clone();
            step[key] = value;
            assert!(
                target(&serde_json::from_value(step).unwrap()).is_none(),
                "{key}"
            );
        }
        let edit = json!({"action":"set_value","role":"AXTextField","name":"标题","value":""});
        assert_eq!(
            target(&serde_json::from_value(edit).unwrap()),
            Some((c"AXTextField", "标题", Some("")))
        );
        let textarea = json!({"action":"set_value","role":"textarea","name":"备注","value":"hello"});
        assert_eq!(
            target(&serde_json::from_value(textarea.clone()).unwrap()),
            Some((c"AXTextArea", "备注", Some("hello")))
        );
        assert!(batch_text_field_write(&serde_json::from_value(textarea).unwrap()).is_none());
        let field_step =
            serde_json::from_value(json!({"action":"set_value","role":"searchfield","name":"搜索","value":"wise"}))
                .unwrap();
        assert_eq!(batch_text_field_write(&field_step), Some(("搜索", "wise")));
        for (role, expected) in [
            ("radio", c"AXRadioButton"),
            ("popupbutton", c"AXPopUpButton"),
            ("menubutton", c"AXMenuButton"),
        ] {
            let step = serde_json::from_value(json!({"action":"click","role":role,"name":"选项"}))
                .unwrap();
            assert_eq!(target(&step), Some((expected, "选项", None)));
        }
    }

    #[test]
    fn only_a_proven_no_write_can_fall_back() {
        assert!(result(0).is_none());
        assert!(result(-12).is_none());
        assert!(result(1).unwrap().is_ok());
        for code in [-1, -2, -3, -4, -5, -6, -7, -8, 99] {
            assert!(result(code).unwrap().is_err());
        }
    }

    #[test]
    fn plan_step_and_menu_path_validate_eligibility() {
        let tf: BatchStep = serde_json::from_value(
            json!({"action":"set_value","role":"textfield","name":"标题","value":"hi"}),
        )
        .unwrap();
        assert!(matches!(plan_step(&tf).unwrap().op, PlanOp::SetValue(_)));

        let ta: BatchStep = serde_json::from_value(
            json!({"action":"set_value","role":"textarea","name":"备注","value":"body"}),
        )
        .unwrap();
        assert_eq!(plan_step(&ta).unwrap().role, c"AXTextArea");

        let cb: BatchStep =
            serde_json::from_value(json!({"action":"set_checked","name":"启用","checked":true}))
                .unwrap();
        assert_eq!(plan_step(&cb).unwrap().op, PlanOp::SetChecked(true));

        let btn: BatchStep =
            serde_json::from_value(json!({"action":"click","role":"tab","name":"常规"})).unwrap();
        assert_eq!(plan_step(&btn).unwrap().op, PlanOp::Press);
        assert_eq!(plan_step(&btn).unwrap().role, c"AXTab");

        let bad_click: BatchStep = serde_json::from_value(
            json!({"action":"click","role":"button","name":"提交","expectChange":true}),
        )
        .unwrap();
        assert!(plan_step(&bad_click).is_none());

        assert!(menu_path_valid(&["File".into(), "Export...".into()]));
        assert!(!menu_path_valid(&["File".into()]));
        assert!(!menu_path_valid(&["File".into(), " ".into()]));
        assert!(!menu_path_valid(&["File".into(), "A\0B".into()]));
    }
}
