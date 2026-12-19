//! Run verified work across pinned windows without asking an agent to relay
//! data through the clipboard, or giving page text the ability to run code.
use super::executor::{
    call_cua_tool_with_session, compile_run_steps_segment, desktop_inspect, execute_act_batch,
    BatchActionReport, BatchActionRequest, BatchStep, InspectRequest,
};
use super::safety::{guard_batch_safety, guard_resolved_process};
use super::ComputerUseConfig;
use crate::wise_db::WiseDb;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::time::Instant;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Workflow {
    stages: Vec<Stage>,
}

#[derive(Debug, Deserialize)]
#[serde(from = "StageInput")]
struct Stage {
    copy_previous: Option<Transfer>,
    request: BatchActionRequest,
}

// Be strict at the workflow boundary. Silently ignoring a misspelled
// copyPrevious could submit an old value from the destination window.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageInput {
    pid: i64,
    window_id: i64,
    steps: Vec<BatchStep>,
    #[serde(default)]
    goal: String,
    #[serde(default)]
    skip_observe: bool,
    #[serde(default)]
    confirm_high_risk: bool,
    #[serde(default)]
    copy_previous: Option<Transfer>,
}

impl From<StageInput> for Stage {
    fn from(stage: StageInput) -> Self {
        Self {
            copy_previous: stage.copy_previous,
            request: BatchActionRequest {
                pid: Some(stage.pid),
                window_id: Some(stage.window_id),
                steps: stage.steps,
                goal: stage.goal,
                skip_observe: stage.skip_observe,
                confirm_high_risk: stage.confirm_high_risk,
                app_bundle_id: String::new(),
                app: None,
                window: None,
                skill_name: None,
                foreground_fallback: None,
                delay_ms: None,
                session: None,
            },
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Transfer {
    source_label: String,
    destination_label: String,
}

type Window = (i64, i64);

fn address(req: &BatchActionRequest) -> Result<Window, String> {
    match (req.pid, req.window_id) {
        (Some(pid), Some(wid))
            if (1..=i32::MAX as i64).contains(&pid) && (1..=u32::MAX as i64).contains(&wid) =>
        {
            Ok((pid, wid))
        }
        _ => Err("跨窗口操作须先用 desktop_windows 确认每个阶段的 pid 和 windowId".into()),
    }
}

fn prepare(
    flow: &mut Workflow,
    config: &ComputerUseConfig,
    session: Option<&str>,
) -> Result<BTreeSet<Window>, String> {
    let mut windows = BTreeSet::new();
    if !(1..=16).contains(&flow.stages.len()) {
        return Err("请提供 1 至 16 个阶段".into());
    }
    let mut total = 0;
    for (i, stage) in flow.stages.iter_mut().enumerate() {
        let req = &mut stage.request;
        let window = address(req)?;
        windows.insert(window);
        req.session = session.map(str::to_owned);
        if let Some(copy) = &stage.copy_previous {
            if i == 0
                || copy.source_label.trim().is_empty()
                || copy.destination_label.trim().is_empty()
            {
                return Err("字段传递需要上一阶段和两个明确的文本框名称".into());
            }
            req.steps.insert(
                0,
                BatchStep::SetValue {
                    role: Some("textfield".into()),
                    name: Some(copy.destination_label.clone()),
                    element_token: None,
                    nth: None,
                    value: String::new(),
                },
            );
        }
        total += req.steps.len();
        if total > 64 || req.steps.is_empty() {
            return Err("各阶段至少需要一步，含字段传递最多 64 步".into());
        }
        guard_batch_safety(config, req)?;
        // Unlike a per-window batch, snapshots and zoom offsets from other
        // stages cannot be assumed current. Require stable semantic targets.
        for step in &req.steps {
            match step {
                BatchStep::SetChecked(_) | BatchStep::ScrollTo(_) => (),
                BatchStep::SetValue { element_token:None, role:Some(role), name:Some(name), .. }
                | BatchStep::Click { element_token:None, role:Some(role), name:Some(name), x:None, y:None, capture_id:None, from_zoom:false, .. }
                | BatchStep::Type { element_token:None, role:Some(role), name:Some(name), x:None, y:None, capture_id:None, from_zoom:false, .. }
                    if !role.trim().is_empty() && !name.trim().is_empty() => (),
                BatchStep::WaitFor { text_contains, role, name, .. } if nonempty(text_contains) || nonempty(role) || nonempty(name) => (),
                BatchStep::AssertState { text_contains, text_not_contains, role, name, value_contains, .. }
                    if [text_contains,text_not_contains,role,name,value_contains].into_iter().any(nonempty) => (),
                _ => return Err(format!("第 {} 阶段需要带 role、name 的语义操作或明确的校验条件。坐标和其他动作请用 desktop_act_batch。", i+1)),
            }
        }
        let refs = req.steps.iter().enumerate()
            .filter(|(_, step)| !matches!(step, BatchStep::SetChecked(_) | BatchStep::ScrollTo(_)))
            .collect::<Vec<_>>();
        if !refs.is_empty() {
            compile_run_steps_segment(req, Some(window), &refs, config, false)?;
        }
    }
    Ok(windows)
}

fn nonempty(field: &Option<String>) -> bool {
    field.as_deref().is_some_and(|s| !s.trim().is_empty())
}

fn field<'a>(snapshot: &'a Value, label: &str) -> Result<&'a Value, String> {
    let elements = snapshot["elements"]
        .as_array()
        .ok_or("没有可用的原生控件列表")?;
    if elements.len() >= 512 || snapshot["truncated"] == true || snapshot["has_more"] == true {
        return Err("控件列表不完整，无法确认字段唯一性".into());
    }
    let mut matches = elements
        .iter()
        .filter(|e| e["role"] == "AXTextField" && e["label"] == label);
    let element = matches.next().ok_or("未找到指定文本框")?;
    if matches.next().is_some()
        || element["enabled"] == false
        || element["subrole"] == "AXSecureTextField"
        || element["secure"] == true
    {
        return Err("指定字段重名、受保护或不可用".into());
    }
    Ok(element)
}

async fn read_fields(
    config: &ComputerUseConfig,
    pair: Window,
    session: Option<&str>,
) -> Result<Value, String> {
    let mut local = config.clone();
    local.auto_visual_regions_on_empty_ax = false;
    desktop_inspect(
        &local,
        &InspectRequest {
            pid: Some(pair.0),
            window_id: Some(pair.1),
            session: session.map(str::to_owned),
            max_elements: Some(512),
            tree_format: Some("elements".into()),
            ..Default::default()
        },
    )
    .await
}

async fn inspect_field(
    config: &ComputerUseConfig,
    window: Window,
    session: Option<&str>,
    label: &str,
    read: bool,
) -> Result<String, String> {
    guard_resolved_process(config, window.0)?;
    super::control::check()?;
    #[cfg(target_os = "macos")]
    if config.native_ax_actions {
        if let Some(result) = super::native_ax::field(window, label, read).await {
            return result;
        }
    }
    let snapshot = read_fields(config, window, session).await?;
    let entry = field(&snapshot, label)?;
    if !read {
        return Ok(String::new());
    }
    entry["value"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "源字段没有可用的纯文本".into())
}

async fn transfer(
    config: &ComputerUseConfig,
    source: Window,
    destination: Window,
    session: Option<&str>,
    copy: &Transfer,
) -> Result<String, String> {
    // Read and validate independently. Never capture the destination's
    // existing contents on the direct route, or write before both finish.
    let (text, _) = tokio::try_join!(
        inspect_field(config, source, session, &copy.source_label, true),
        inspect_field(config, destination, session, &copy.destination_label, false)
    )?;
    if text.is_empty()
        || text.len() > 65536
        || text.contains('\0')
        || text.chars().all(|c| matches!(c, '•' | '●' | '*'))
    {
        return Err("源字段为空、受保护或过长".into());
    }
    Ok(text)
}

// The receiver may transform or reject a value. Do not let the next
// command (often Submit) run until this exact assignment is verified.
async fn run_stage(
    db: &WiseDb,
    config: &ComputerUseConfig,
    mut stage: Stage,
    previous: Option<Window>,
    paused: &impl Fn() -> bool,
) -> Result<BatchActionReport, String> {
    let mut req = stage.request;
    let Some(copy) = stage.copy_previous.take() else {
        return Box::pin(execute_act_batch(db, config, req)).await;
    };
    let pair = address(&req)?;
    let text = transfer(
        config,
        previous.ok_or("缺少来源窗口")?,
        pair,
        req.session.as_deref(),
        &copy,
    )
    .await?;
    super::control::check()?;
    if paused() {
        return Err("[COMPUTER_USE_PAUSED] 已停止字段传递".into());
    }
    let mut assignment = req.clone();
    assignment.steps.truncate(1);
    let Some(BatchStep::SetValue { value, .. }) = assignment.steps.first_mut() else {
        return Err("字段传递缺少赋值步骤".into());
    };
    *value = text.clone();
    req.steps.remove(0);
    if !req.steps.is_empty() {
        assignment.skip_observe = true;
    }
    let mut local = config.clone();
    local.record_trajectories = false;
    let mut first = Box::pin(execute_act_batch(db, &local, assignment)).await?;
    first.total_steps += req.steps.len();
    if !first.ok {
        return Ok(first);
    }
    let native = first.steps.first().is_some_and(|s| s.route_tier == "R3-AX");
    if !native {
        let verified = read_fields(config, pair, req.session.as_deref())
            .await
            .is_ok_and(|state| {
                field(&state, &copy.destination_label)
                    .is_ok_and(|f| f["value"].as_str() == Some(text.as_str()))
            });
        if !verified {
            first.ok = false;
            first.error =
                Some("[ACTION_OUTCOME_UNKNOWN] 已发送字段，回读不一致，未执行后续步骤。".into());
            return Ok(first);
        }
    }
    if req.steps.is_empty() {
        return Ok(first);
    }
    let suffix = if let Err(error) = super::control::check() {
        Err(error)
    } else if paused() {
        Err("[COMPUTER_USE_PAUSED] 已完成字段传递，后续动作已停止".to_string())
    } else {
        Box::pin(execute_act_batch(db, &local, req)).await
    };
    match suffix {
        Err(err) => {
            first.ok = false;
            first.error = Some(err);
            Ok(first)
        }
        Ok(mut report) => {
            for step in &mut report.steps {
                step.index += 1;
            }
            first.steps.append(&mut report.steps);
            report.steps = first.steps;
            report.total_steps = first.total_steps;
            report.completed_steps += first.completed_steps;
            report.total_duration_ms += first.total_duration_ms;
            report.warnings.extend(first.warnings);
            Ok(report)
        }
    }
}

pub(super) async fn run(
    db: &WiseDb,
    config: &ComputerUseConfig,
    mut flow: Workflow,
    session: Option<&str>,
    paused: impl Fn() -> bool,
) -> Result<Value, String> {
    let started = Instant::now();
    let windows = prepare(&mut flow, config, session)?;
    #[cfg(target_os = "macos")]
    if config.native_ax_actions {
        // Start both read-only probes in parallel with the window preflight.
        super::native_ax::warm();
    }
    // Reject a bad later address or protected app before writing the prefix.
    // Group by distinct PID and verify all target processes in parallel.
    let mut windows_by_pid: std::collections::BTreeMap<i64, Vec<i64>> =
        std::collections::BTreeMap::new();
    for &(pid, wid) in &windows {
        if paused() {
            return Err("[COMPUTER_USE_PAUSED] 已暂停".into());
        }
        guard_resolved_process(config, pid)?;
        windows_by_pid.entry(pid).or_default().push(wid);
    }
    let paused_ref = &paused;
    let preflight_checks = windows_by_pid.into_iter().map(|(pid, wids)| async move {
        if paused_ref() {
            return Err("[COMPUTER_USE_PAUSED] 已暂停".into());
        }
        let list =
            call_cua_tool_with_session("list_windows", &json!({"pid":pid}), session, 5).await?;
        let rows = super::executor::extract_windows_array(&list);
        for wid in wids {
            if !rows
                .iter()
                .any(|w| w["pid"] == pid && w["window_id"] == wid)
            {
                return Err(format!("目标窗口 {pid}/{wid} 不存在，未执行任何动作"));
            }
        }
        Ok::<(), String>(())
    });
    futures_util::future::try_join_all(preflight_checks).await?;
    // Enrol the whole flow before the first write. Activation of a future
    // destination also revokes the current stage and any pending transfer.
    #[cfg(target_os = "macos")]
    {
        let mut pids = BTreeSet::new();
        for &(pid, _) in &windows {
            if flow.stages.iter().filter(|s| s.request.pid == Some(pid))
                .all(|s| super::executor::background_request(&s.request, config))
            {
                if let Ok(pid) = i32::try_from(pid) {
                    pids.insert(pid);
                }
            }
        }
        super::control::watch_background(pids.into_iter().collect()).await?;
    }
    let count = flow.stages.len();
    let mut reports = Vec::with_capacity(count);
    let mut previous = None;
    let mut completed = 0;
    let mut completed_steps = 0;
    let mut error = None;
    let mut last_state = None;
    for (index, stage) in flow.stages.into_iter().enumerate() {
        let stage_start = Instant::now();
        let pair = address(&stage.request)?;
        if let Err(reason) = super::control::check() {
            error = Some(reason);
            break;
        }
        if paused() {
            error = Some("[COMPUTER_USE_PAUSED] 已在阶段之间停止".to_string());
            break;
        }
        // Stage execution nests batch, snapshot and OCR futures. Keep only
        // the active stage on the heap, still polled by this task so the
        // task-local cancellation permit and ordered receipts are preserved.
        let report = match Box::pin(run_stage(db, config, stage, previous, &paused)).await {
            Ok(report) => report,
            Err(e) => {
                error = Some(e);
                break;
            }
        };
        completed_steps += report.completed_steps;
        let steps=report.steps.iter().map(|s|json!({"index":s.index,"action":s.action,"ok":s.ok,"routeTier":s.route_tier,"durationMs":s.duration_ms})).collect::<Vec<_>>();
        reports.push(
            json!({"stage":index,"pid":pair.0,"windowId":pair.1,"ok":report.ok,
            "completedSteps":report.completed_steps,"durationMs":stage_start.elapsed().as_millis() as u64,
            "steps":steps,"warnings":report.warnings,"trajectoryId":report.trajectory_id}),
        );
        if !report.ok {
            error = Some(
                report
                    .error
                    .unwrap_or_else(|| "阶段未完成，请核对已执行步骤".to_string()),
            );
            break;
        }
        if index + 1 == count {
            last_state = report.final_state_summary;
        }
        previous = Some(pair);
        completed += 1;
    }
    Ok(
        json!({"ok":error.is_none(),"completedStages":completed,"totalStages":count,
        "completedSteps":completed_steps,"stoppedAtStage":error.as_ref().map(|_|completed),
        "stages":reports,"finalStateSummary":last_state,"error":error,
        "totalDurationMs":started.elapsed().as_millis() as u64}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_entire_workflow_before_a_write() {
        let stage = json!({"pid":10,"windowId":11,"steps":[{"action":"click","role":"button","name":"继续"}]});
        let check = |second: Value| {
            let mut flow: Workflow = serde_json::from_value(json!({"stages":[stage,second]}))
                .map_err(|e| e.to_string())?;
            prepare(&mut flow, &ComputerUseConfig::default(), Some("test"))
        };
        assert!(check(stage.clone()).is_ok());
        let checkboxes = json!({"pid":10,"windowId":12,"steps":[
            {"action":"set_checked","name":"显示行号","checked":true},
            {"action":"set_checked","name":"启用预览","checked":false}
        ]});
        assert_eq!(check(checkboxes).is_ok(), cfg!(target_os="macos"));
        let scroll = json!({"pid":10,"windowId":12,"steps":[
            {"action":"scroll_to","name":"正文","percent":42.5,"durationMs":250},
            {"action":"click","role":"button","name":"继续"}
        ]});
        assert_eq!(check(scroll).is_ok(), cfg!(target_os="macos"));
        for invalid in [
            json!({"pid":10,"windowId":12,"steps":[{"action":"scroll_to","percent":101}]}),
            json!({"pid":10,"windowId":12,"steps":[{"action":"scroll_to","percent":5,"x":7}]}),
            json!({"pid":10,"windowId":12,"steps":[{"action":"set_checked","name":"已读","checked":true,"role":"button"}]}),
            json!({"pid":10,"windowId":12,"steps":[{"action":"set_checked","name":"已读","checked":true,"nth":0}]}),
            json!({"pid":10,"steps":[]}),
            json!({"pid":10,"windowId":12,"copyPrevius":{},"steps":[{"action":"click","role":"button","name":"继续"}]}),
            json!({"pid":10,"windowId":12,"steps":[{"action":"click","x":1,"y":2}]}),
            json!({"pid":10,"windowId":12,"steps":[{"action":"click","role":"button","name":"确认支付"}]}),
            json!({"pid":10,"windowId":12,"steps":[{"action":"wait_for"}]}),
        ] {
            assert!(check(invalid).is_err());
        }
    }
    #[test]
    fn rejects_ambiguous_truncated_and_secure_fields() {
        let row = json!({"role":"AXTextField","label":"输入","value":"中文"});
        assert!(field(&json!({"elements":[row]}), "输入").is_ok());
        for snap in [
            json!({"elements":[row,row]}),
            json!({"elements":[row],"truncated":true}),
            json!({"elements":[{"role":"AXTextField","label":"输入","subrole":"AXSecureTextField"}]}),
        ] {
            assert!(field(&snap, "输入").is_err());
        }
    }
}
