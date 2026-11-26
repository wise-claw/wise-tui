//! Cua-Driver Execution Layer + Code-as-Action Batch Runner + L3 Micro-Reflection.

use crate::computer_use::grounding::locate_element_visual;
use crate::computer_use::store::{insert_trajectory, record_skill_outcome_conn};
use crate::computer_use::ComputerUseConfig;
use crate::cua_driver::resolve_cua_driver_executable;
use crate::wise_db::{unix_now_ms, WiseDb};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

const CUA_CALL_TIMEOUT_SECS: u64 = 15;
const MAX_BATCH_STEPS: usize = 32;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectRequest {
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default)]
    pub window_id: Option<i64>,
    #[serde(default)]
    pub query: Option<String>,
    /// 默认 false：优先返回轻量 AX 树，避免给主模型传几 MB 截图。
    #[serde(default)]
    pub include_screenshot: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchActionRequest {
    #[serde(default)]
    pub app_bundle_id: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default)]
    pub window_id: Option<i64>,
    /// 若本次执行源自某个 S4 技能，传入 skill_name 用于更新成功/失败计数与自动熔断。
    #[serde(default)]
    pub skill_name: Option<String>,
    pub steps: Vec<BatchStep>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BatchStep {
    Click {
        #[serde(default)]
        element_id: Option<String>,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
        #[serde(default)]
        button: Option<String>,
        #[serde(default)]
        clicks: Option<u8>,
        /// AX 点击未生效时用于 L3 自愈降级到 R4 视觉定位的描述。
        #[serde(default)]
        fallback_visual_target: Option<String>,
        #[serde(default)]
        expect_change: bool,
    },
    VisualClick {
        target: String,
        #[serde(default)]
        button: Option<String>,
        #[serde(default)]
        clicks: Option<u8>,
    },
    Type {
        text: String,
        #[serde(default)]
        element_id: Option<String>,
        #[serde(default)]
        submit: bool,
    },
    Press {
        key: String,
        #[serde(default)]
        modifiers: Vec<String>,
    },
    Scroll {
        dx: i64,
        dy: i64,
        #[serde(default)]
        x: Option<i64>,
        #[serde(default)]
        y: Option<i64>,
    },
    Sleep {
        ms: u64,
    },
    WaitFor {
        text_contains: String,
        #[serde(default = "default_wait_timeout_ms")]
        timeout_ms: u64,
    },
    AssertState {
        #[serde(default)]
        text_contains: Option<String>,
        #[serde(default)]
        text_not_contains: Option<String>,
    },
}

fn default_wait_timeout_ms() -> u64 {
    3_000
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
    pub steps: Vec<BatchStepOutcome>,
    pub final_state_summary: Option<Value>,
    pub error: Option<String>,
}

/// Invokes a single cua-driver CLI tool call (`cua-driver <tool> '<json>'`) with bounded timeout.
pub async fn call_cua_tool(tool_name: &str, args: &Value) -> Result<Value, String> {
    let bin = tokio::task::spawn_blocking(resolve_cua_driver_executable)
        .await
        .map_err(|e| format!("解析 cua-driver 被中断：{e}"))?
        .ok_or_else(|| "未检测到 cua-driver，请先在桌面控制设置中完成安装。".to_string())?;

    let payload = serde_json::to_string(args).map_err(|e| format!("序列化 cua-driver 参数失败：{e}"))?;
    let out = tokio::time::timeout(
        Duration::from_secs(CUA_CALL_TIMEOUT_SECS),
        tokio::process::Command::new(bin)
            .kill_on_drop(true)
            .arg(tool_name)
            .arg(&payload)
            .output(),
    )
    .await
    .map_err(|_| format!("cua-driver `{tool_name}` 调用超时（>{CUA_CALL_TIMEOUT_SECS}s）"))?
    .map_err(|e| format!("执行 cua-driver `{tool_name}` 失败：{e}"))?;

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        return Err(format!(
            "cua-driver `{tool_name}` 退出码 {:?}：{}",
            out.status.code(),
            if stderr.is_empty() {
                stdout.chars().take(600).collect::<String>()
            } else {
                stderr.chars().take(600).collect::<String>()
            }
        ));
    }
    if stdout.is_empty() {
        return Ok(json!({ "ok": true }));
    }
    serde_json::from_str::<Value>(&stdout).or_else(|_| Ok(json!({ "text": stdout })))
}

pub async fn desktop_inspect(req: &InspectRequest) -> Result<Value, String> {
    let mut args = serde_json::Map::new();
    if let Some(pid) = req.pid {
        args.insert("pid".to_string(), json!(pid));
    }
    if let Some(wid) = req.window_id {
        args.insert("window_id".to_string(), json!(wid));
    }
    if let Some(q) = req.query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        args.insert("query".to_string(), json!(q));
    }
    if !req.include_screenshot {
        args.insert("include_screenshot".to_string(), json!(false));
    }
    let raw = call_cua_tool("get_window_state", &Value::Object(args)).await?;
    Ok(if req.include_screenshot {
        raw
    } else {
        strip_screenshot_payload(raw)
    })
}

/// Removes bulky base64 screenshot fields when the caller only needs the lightweight AX tree.
pub fn strip_screenshot_payload(mut value: Value) -> Value {
    if let Some(obj) = value.as_object_mut() {
        obj.remove("screenshot");
        obj.remove("image");
        obj.remove("image_base64");
        obj.remove("screenshot_base64");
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

fn state_contains_text(value: &Value, needle: &str) -> bool {
    let needle_lower = needle.trim().to_ascii_lowercase();
    if needle_lower.is_empty() {
        return true;
    }
    let stripped = strip_screenshot_payload(value.clone());
    let hay = serde_json::to_string(&stripped)
        .unwrap_or_default()
        .to_ascii_lowercase();
    hay.contains(&needle_lower)
}

fn extract_screenshot_and_size(value: &Value) -> Option<(String, u32, u32)> {
    let b64 = value
        .get("screenshot")
        .or_else(|| value.get("screenshot_base64"))
        .or_else(|| value.get("image_base64"))
        .or_else(|| value.get("image"))
        .and_then(Value::as_str)?
        .trim()
        .to_string();
    if b64.is_empty() {
        return None;
    }
    let width = value
        .get("width")
        .or_else(|| value.pointer("/bounds/width"))
        .and_then(Value::as_u64)
        .unwrap_or(1440) as u32;
    let height = value
        .get("height")
        .or_else(|| value.pointer("/bounds/height"))
        .and_then(Value::as_u64)
        .unwrap_or(900) as u32;
    Some((b64, width, height))
}

pub async fn locate_visual_in_window(
    config: &ComputerUseConfig,
    pid: Option<i64>,
    window_id: Option<i64>,
    target: &str,
) -> Result<Value, String> {
    let snap = desktop_inspect(&InspectRequest {
        pid,
        window_id,
        query: None,
        include_screenshot: true,
    })
    .await?;
    let (img_b64, width, height) = extract_screenshot_and_size(&snap)
        .ok_or_else(|| "get_window_state 未返回窗口截图，无法执行 R4 视觉定位。".to_string())?;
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

/// Executes a Code-as-Action batch sequence in a single MCP round-trip with
/// L3 Micro-Reflection (zero-LLM state-diff verification + optional R4 visual retry).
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

    let started = Instant::now();
    let total_steps = req.steps.len();
    let mut outcomes = Vec::with_capacity(total_steps);
    let mut used_visual = false;
    let mut last_error: Option<String> = None;

    for (idx, step) in req.steps.iter().enumerate() {
        let step_started = Instant::now();
        let outcome = run_single_step(idx, step, &req, config).await;
        match outcome {
            Ok(step_res) => {
                if step_res.route_tier == "R4" {
                    used_visual = true;
                }
                let ok = step_res.ok;
                let detail = step_res.detail.clone();
                outcomes.push(step_res);
                if !ok {
                    last_error = detail.or_else(|| Some(format!("第 {} 步执行未通过校验", idx + 1)));
                    break;
                }
            }
            Err(err) => {
                outcomes.push(BatchStepOutcome {
                    index: idx,
                    action: step_action_label(step).to_string(),
                    ok: false,
                    duration_ms: step_started.elapsed().as_millis() as u64,
                    route_tier: "R3".to_string(),
                    state_changed: None,
                    retried_with_visual: false,
                    detail: Some(err.clone()),
                });
                last_error = Some(err);
                break;
            }
        }
    }

    let ok = last_error.is_none() && outcomes.len() == total_steps;
    let total_duration_ms = started.elapsed().as_millis() as u64;
    let route_tier = if req.skill_name.is_some() {
        "R2"
    } else if used_visual {
        "R4"
    } else {
        "R3"
    };

    let final_state = desktop_inspect(&InspectRequest {
        pid: req.pid,
        window_id: req.window_id,
        query: None,
        include_screenshot: false,
    })
    .await
    .ok();

    let trajectory_id = if config.record_trajectories {
        let steps_json = serde_json::to_string(&req.steps).unwrap_or_else(|_| "[]".to_string());
        insert_trajectory(
            db,
            &req.app_bundle_id,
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

    Ok(BatchActionReport {
        ok,
        completed_steps: outcomes.iter().filter(|s| s.ok).count(),
        total_steps,
        total_duration_ms,
        route_tier: route_tier.to_string(),
        trajectory_id,
        steps: outcomes,
        final_state_summary: final_state,
        error: last_error,
    })
}

async fn run_single_step(
    index: usize,
    step: &BatchStep,
    req: &BatchActionRequest,
    config: &ComputerUseConfig,
) -> Result<BatchStepOutcome, String> {
    let started = Instant::now();
    let base_inspect = InspectRequest {
        pid: req.pid,
        window_id: req.window_id,
        query: None,
        include_screenshot: false,
    };

    match step {
        BatchStep::Click {
            element_id,
            x,
            y,
            button,
            clicks,
            fallback_visual_target,
            expect_change,
        } => {
            let need_verify = *expect_change && config.micro_reflection;
            let before_fp = if need_verify {
                desktop_inspect(&base_inspect)
                    .await
                    .ok()
                    .map(|v| fingerprint_state(&v))
            } else {
                None
            };

            let mut args = base_window_args(req);
            if let Some(el) = element_id.as_deref().filter(|s| !s.trim().is_empty()) {
                args.insert("element_id".to_string(), json!(el));
            } else if let (Some(px), Some(py)) = (x, y) {
                args.insert("x".to_string(), json!(px));
                args.insert("y".to_string(), json!(py));
            } else {
                return Err("click 步骤必须提供 element_id 或 (x, y)".to_string());
            }
            if let Some(btn) = button {
                args.insert("button".to_string(), json!(btn));
            }
            if let Some(cnt) = clicks {
                args.insert("clicks".to_string(), json!(cnt));
            }
            call_cua_tool("click", &Value::Object(args)).await?;

            let mut changed: Option<bool> = None;
            let mut retried_with_visual = false;
            let mut route = "R3".to_string();

            if let Some(before) = before_fp {
                tokio::time::sleep(Duration::from_millis(160)).await;
                let after = desktop_inspect(&base_inspect)
                    .await
                    .ok()
                    .map(|v| fingerprint_state(&v));
                let is_changed = after.as_deref() != Some(before.as_str());
                if !is_changed {
                    // Wait one short repaint interval for GTK/Electron background click repaint.
                    tokio::time::sleep(Duration::from_millis(220)).await;
                    let after_wait = desktop_inspect(&base_inspect)
                        .await
                        .ok()
                        .map(|v| fingerprint_state(&v));
                    if after_wait.as_deref() != Some(before.as_str()) {
                        changed = Some(true);
                    } else if let Some(target) = fallback_visual_target.as_deref().filter(|s| !s.trim().is_empty()) {
                        // L3 auto-heal -> R4 visual grounding single retry
                        let located = locate_visual_in_window(config, req.pid, req.window_id, target).await?;
                        let mut vargs = base_window_args(req);
                        vargs.insert("x".to_string(), located["x"].clone());
                        vargs.insert("y".to_string(), located["y"].clone());
                        call_cua_tool("click", &Value::Object(vargs)).await?;
                        tokio::time::sleep(Duration::from_millis(180)).await;
                        let after_visual = desktop_inspect(&base_inspect)
                            .await
                            .ok()
                            .map(|v| fingerprint_state(&v));
                        retried_with_visual = true;
                        route = "R4".to_string();
                        changed = Some(after_visual.as_deref() != Some(before.as_str()));
                    } else {
                        changed = Some(false);
                    }
                } else {
                    changed = Some(true);
                }
            }

            let ok = changed.unwrap_or(true);
            Ok(BatchStepOutcome {
                index,
                action: "click".to_string(),
                ok,
                duration_ms: started.elapsed().as_millis() as u64,
                route_tier: route,
                state_changed: changed,
                retried_with_visual,
                detail: if ok {
                    None
                } else {
                    Some("L3 状态校验未检测到窗口变化，请检查目标元素是否被遮挡或已变更。".to_string())
                },
            })
        }
        BatchStep::VisualClick {
            target,
            button,
            clicks,
        } => {
            let located = locate_visual_in_window(config, req.pid, req.window_id, target).await?;
            let mut args = base_window_args(req);
            args.insert("x".to_string(), located["x"].clone());
            args.insert("y".to_string(), located["y"].clone());
            if let Some(btn) = button {
                args.insert("button".to_string(), json!(btn));
            }
            if let Some(cnt) = clicks {
                args.insert("clicks".to_string(), json!(cnt));
            }
            call_cua_tool("click", &Value::Object(args)).await?;
            Ok(BatchStepOutcome {
                index,
                action: "visual_click".to_string(),
                ok: true,
                duration_ms: started.elapsed().as_millis() as u64,
                route_tier: "R4".to_string(),
                state_changed: None,
                retried_with_visual: false,
                detail: Some(format!("visual({}, {})", located["x"], located["y"])),
            })
        }
        BatchStep::Type {
            text,
            element_id,
            submit,
        } => {
            if let Some(el) = element_id.as_deref().filter(|s| !s.trim().is_empty()) {
                let mut click_args = base_window_args(req);
                click_args.insert("element_id".to_string(), json!(el));
                call_cua_tool("click", &Value::Object(click_args)).await?;
            }
            let mut type_args = base_window_args(req);
            type_args.insert("text".to_string(), json!(text));
            call_cua_tool("type_text", &Value::Object(type_args)).await?;
            if *submit {
                let mut key_args = base_window_args(req);
                key_args.insert("key".to_string(), json!("Return"));
                call_cua_tool("press_key", &Value::Object(key_args)).await?;
            }
            Ok(BatchStepOutcome {
                index,
                action: "type".to_string(),
                ok: true,
                duration_ms: started.elapsed().as_millis() as u64,
                route_tier: "R3".to_string(),
                state_changed: None,
                retried_with_visual: false,
                detail: None,
            })
        }
        BatchStep::Press { key, modifiers } => {
            let mut args = base_window_args(req);
            args.insert("key".to_string(), json!(key));
            if !modifiers.is_empty() {
                args.insert("modifiers".to_string(), json!(modifiers));
            }
            call_cua_tool("press_key", &Value::Object(args)).await?;
            Ok(BatchStepOutcome {
                index,
                action: "press".to_string(),
                ok: true,
                duration_ms: started.elapsed().as_millis() as u64,
                route_tier: "R3".to_string(),
                state_changed: None,
                retried_with_visual: false,
                detail: None,
            })
        }
        BatchStep::Scroll { dx, dy, x, y } => {
            let mut args = base_window_args(req);
            args.insert("dx".to_string(), json!(dx));
            args.insert("dy".to_string(), json!(dy));
            if let (Some(px), Some(py)) = (x, y) {
                args.insert("x".to_string(), json!(px));
                args.insert("y".to_string(), json!(py));
            }
            call_cua_tool("scroll", &Value::Object(args)).await?;
            Ok(BatchStepOutcome {
                index,
                action: "scroll".to_string(),
                ok: true,
                duration_ms: started.elapsed().as_millis() as u64,
                route_tier: "R3".to_string(),
                state_changed: None,
                retried_with_visual: false,
                detail: None,
            })
        }
        BatchStep::Sleep { ms } => {
            tokio::time::sleep(Duration::from_millis((*ms).min(5_000))).await;
            Ok(BatchStepOutcome {
                index,
                action: "sleep".to_string(),
                ok: true,
                duration_ms: started.elapsed().as_millis() as u64,
                route_tier: "R3".to_string(),
                state_changed: None,
                retried_with_visual: false,
                detail: None,
            })
        }
        BatchStep::WaitFor {
            text_contains,
            timeout_ms,
        } => {
            let deadline = Instant::now() + Duration::from_millis((*timeout_ms).clamp(200, 15_000));
            let mut matched = false;
            while Instant::now() < deadline {
                if let Ok(state) = desktop_inspect(&base_inspect).await {
                    if state_contains_text(&state, text_contains) {
                        matched = true;
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Ok(BatchStepOutcome {
                index,
                action: "wait_for".to_string(),
                ok: matched,
                duration_ms: started.elapsed().as_millis() as u64,
                route_tier: "R3".to_string(),
                state_changed: Some(matched),
                retried_with_visual: false,
                detail: if matched {
                    None
                } else {
                    Some(format!("等待目标文本超时：{text_contains}"))
                },
            })
        }
        BatchStep::AssertState {
            text_contains,
            text_not_contains,
        } => {
            let state = desktop_inspect(&base_inspect).await?;
            let mut ok = true;
            let mut reason = None;
            if let Some(must_have) = text_contains.as_deref().filter(|s| !s.trim().is_empty()) {
                if !state_contains_text(&state, must_have) {
                    ok = false;
                    reason = Some(format!("断言失败：窗口状态未包含 `{must_have}`"));
                }
            }
            if ok {
                if let Some(must_not) = text_not_contains.as_deref().filter(|s| !s.trim().is_empty()) {
                    if state_contains_text(&state, must_not) {
                        ok = false;
                        reason = Some(format!("断言失败：窗口状态仍包含 `{must_not}`"));
                    }
                }
            }
            Ok(BatchStepOutcome {
                index,
                action: "assert_state".to_string(),
                ok,
                duration_ms: started.elapsed().as_millis() as u64,
                route_tier: "R3".to_string(),
                state_changed: None,
                retried_with_visual: false,
                detail: reason,
            })
        }
    }
}

fn base_window_args(req: &BatchActionRequest) -> serde_json::Map<String, Value> {
    let mut map = serde_json::Map::new();
    if let Some(pid) = req.pid {
        map.insert("pid".to_string(), json!(pid));
    }
    if let Some(wid) = req.window_id {
        map.insert("window_id".to_string(), json!(wid));
    }
    map
}

fn step_action_label(step: &BatchStep) -> &'static str {
    match step {
        BatchStep::Click { .. } => "click",
        BatchStep::VisualClick { .. } => "visual_click",
        BatchStep::Type { .. } => "type",
        BatchStep::Press { .. } => "press",
        BatchStep::Scroll { .. } => "scroll",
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
            "elements": [{ "id": "btn_1", "title": "Save" }]
        });
        let stripped = strip_screenshot_payload(raw);
        assert!(stripped.get("screenshot").is_none());
        assert_eq!(stripped["elements"][0]["title"], "Save");
    }

    #[test]
    fn fingerprint_ignores_screenshot_noise_and_detects_ax_change() {
        let a = json!({ "title": "Doc", "screenshot": "aaa", "elements": [{"id": "1"}] });
        let b = json!({ "title": "Doc", "screenshot": "bbb", "elements": [{"id": "1"}] });
        let c = json!({ "title": "Doc", "screenshot": "bbb", "elements": [{"id": "1"}, {"id": "2"}] });
        assert_eq!(fingerprint_state(&a), fingerprint_state(&b));
        assert_ne!(fingerprint_state(&a), fingerprint_state(&c));
    }
}
