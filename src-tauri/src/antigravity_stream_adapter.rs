//! Map Google Antigravity CLI (`agy -p … --output-format stream-json`) NDJSON output
//! into Claude Code stream-json lines consumed by Wise's frontend stream parser.
//!
//! Reference schema (`https://antigravity.google/docs/cli/headless/`):
//! - `{"event":"init","conversation_id":"...","init":{...}}`
//! - `{"event":"step_update","step_update":{"conversation_id":"...","step_index":3,"state":"ACTIVE"|"DONE","step_type":"agent_response"|"tool"|...,"text_delta":"...","tool_name":"...","tool_info":{...}}}`
//! - `{"event":"result","result":{"conversation_id":"...","status":"SUCCESS"|"ERROR"|...,"response":"...","error":"..."}}`

use serde_json::{json, Value};
use std::collections::BTreeSet;

#[derive(Debug, PartialEq, Eq)]
pub enum AntigravityStdoutMap {
    PlainText,
    StreamLines(Vec<String>),
}

#[derive(Default)]
pub struct AntigravityStdoutMapper {
    emitted_session_id: Option<String>,
    emitted_text_delta: bool,
    emitted_tool_uses: BTreeSet<i64>,
    emitted_tool_use_inputs: BTreeSet<i64>,
    emitted_tool_results: BTreeSet<i64>,
    last_error: Option<String>,
    last_turn_result: Option<bool>,
    cumulative_input_tokens: u64,
    cumulative_output_tokens: u64,
    cumulative_cache_read_tokens: u64,
}

impl AntigravityStdoutMapper {
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    pub fn take_turn_result(&mut self) -> Option<bool> {
        self.last_turn_result.take()
    }

    pub fn clear_last_error(&mut self) {
        self.last_error = None;
    }

    pub fn map_line(&mut self, raw_line: &str) -> AntigravityStdoutMap {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            return AntigravityStdoutMap::StreamLines(vec![]);
        }
        if !trimmed.starts_with('{') {
            return AntigravityStdoutMap::PlainText;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            return AntigravityStdoutMap::PlainText;
        };
        if !value.is_object() {
            return AntigravityStdoutMap::PlainText;
        }

        if let Some(event_name) = value.get("event").and_then(Value::as_str) {
            if matches!(event_name, "init" | "step_update" | "result") {
                return AntigravityStdoutMap::StreamLines(
                    self.map_antigravity_event(event_name, &value),
                );
            }
        }

        let event_type = value.get("type").and_then(Value::as_str).unwrap_or("");
        if looks_like_claude_compat_event(event_type) {
            return AntigravityStdoutMap::StreamLines(
                self.map_claude_compat_event(event_type, trimmed, &value),
            );
        }

        AntigravityStdoutMap::PlainText
    }
}

fn looks_like_claude_compat_event(event_type: &str) -> bool {
    matches!(
        event_type,
        "system"
            | "assistant"
            | "user"
            | "result"
            | "stream_event"
            | "error"
            | "tool_progress"
            | "antigravity_session"
    )
}

pub fn antigravity_session_stream_line(session_id: &str) -> String {
    json!({
        "type": "antigravity_session",
        "sessionId": session_id,
    })
    .to_string()
}

pub fn antigravity_session_clear_line() -> String {
    antigravity_session_stream_line("")
}

pub fn antigravity_assistant_stream_line(text: &str) -> String {
    json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [{ "type": "text", "text": text }]
        }
    })
    .to_string()
}

pub fn antigravity_init_stream_line(session_id: &str) -> String {
    json!({
        "type": "system",
        "subtype": "init",
        "session_id": session_id,
    })
    .to_string()
}

fn extract_conversation_id(value: &Value) -> Option<String> {
    let direct = value
        .get("conversation_id")
        .or_else(|| value.get("conversationId"))
        .or_else(|| value.get("session_id"))
        .or_else(|| value.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(id) = direct {
        return Some(id.to_string());
    }
    for nested_key in ["step_update", "result", "init"] {
        if let Some(nested) = value.get(nested_key) {
            if let Some(id) = nested
                .get("conversation_id")
                .or_else(|| nested.get("conversationId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(id.to_string());
            }
        }
    }
    None
}

fn value_to_display_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn normalize_tool_input_value(raw: Option<&Value>) -> Value {
    let mut val = match raw {
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.starts_with('{') {
                serde_json::from_str::<Value>(trimmed).unwrap_or_else(|_| json!({}))
            } else {
                json!({})
            }
        }
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    };

    if let Value::Object(ref mut map) = val {
        let has_command = map
            .get("command")
            .and_then(Value::as_str)
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if !has_command {
            let alias = [
                "CommandLine",
                "commandLine",
                "command_line",
                "cmd",
                "shell_command",
                "script",
            ]
            .iter()
            .find_map(|key| {
                map.get(*key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            });
            if let Some(cmd) = alias {
                map.insert("command".to_string(), Value::String(cmd));
            }
        }
    }

    val
}

fn extract_antigravity_tool_input(step: &Value, tool_info: Option<&Value>) -> Value {
    let candidate = tool_info
        .and_then(|ti| {
            ti.get("parameters")
                .filter(|v| !v.is_null())
                .or_else(|| ti.get("input").filter(|v| !v.is_null()))
                .or_else(|| ti.get("arguments").filter(|v| !v.is_null()))
                .or_else(|| ti.get("args").filter(|v| !v.is_null()))
        })
        .or_else(|| step.get("parameters").filter(|v| !v.is_null()))
        .or_else(|| step.get("tool_input").filter(|v| !v.is_null()));
    normalize_tool_input_value(candidate)
}

fn tool_input_has_entries(val: &Value) -> bool {
    val.as_object().map(|m| !m.is_empty()).unwrap_or(false)
}

fn is_antigravity_internal_bookkeeping_tool(tool_name: &str) -> bool {
    let normalized = tool_name.trim().to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "update_steps" | "task_boundary" | "todowrite" | "todo_write"
    )
}

impl AntigravityStdoutMapper {
    fn maybe_emit_session_id(&mut self, value: &Value) -> Vec<String> {
        let Some(conv_id) = extract_conversation_id(value) else {
            return vec![];
        };
        if self.emitted_session_id.as_deref() == Some(conv_id.as_str()) {
            return vec![];
        }
        self.emitted_session_id = Some(conv_id.clone());
        vec![antigravity_session_stream_line(&conv_id)]
    }

    fn map_antigravity_event(&mut self, event_name: &str, value: &Value) -> Vec<String> {
        let mut out = self.maybe_emit_session_id(value);
        match event_name {
            "init" => {
                // Conversation ID is already emitted via maybe_emit_session_id.
            }
            "step_update" => {
                let Some(step) = value.get("step_update") else {
                    return out;
                };
                let step_type = step
                    .get("step_type")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let state = step.get("state").and_then(Value::as_str).unwrap_or("");
                let step_index = step.get("step_index").and_then(Value::as_i64).unwrap_or(-1);

                match step_type {
                    "agent_response" => {
                        if let Some(delta) = step.get("text_delta").and_then(Value::as_str) {
                            if !delta.is_empty() {
                                self.emitted_text_delta = true;
                                out.push(
                                    json!({
                                        "type": "stream_event",
                                        "event": {
                                            "type": "content_block_delta",
                                            "index": 0,
                                            "delta": {
                                                "type": "text_delta",
                                                "text": delta,
                                            }
                                        }
                                    })
                                    .to_string(),
                                );
                            }
                        }
                    }
                    "tool" => {
                        let tool_info = step.get("tool_info");
                        let tool_name = tool_info
                            .and_then(|ti| ti.get("name"))
                            .and_then(Value::as_str)
                            .or_else(|| step.get("tool_name").and_then(Value::as_str))
                            .unwrap_or("tool");
                        if is_antigravity_internal_bookkeeping_tool(tool_name) {
                            return out;
                        }
                        let tool_use_id = if step_index >= 0 {
                            format!("agy-step-{step_index}")
                        } else {
                            format!("agy-tool-{tool_name}")
                        };
                        let tool_input = extract_antigravity_tool_input(step, tool_info);
                        let has_input = tool_input_has_entries(&tool_input);

                        let should_emit_tool_use = if step_index < 0 {
                            true
                        } else if self.emitted_tool_uses.insert(step_index) {
                            if has_input {
                                self.emitted_tool_use_inputs.insert(step_index);
                            }
                            true
                        } else if has_input && self.emitted_tool_use_inputs.insert(step_index) {
                            // 首次 ACTIVE 时 parameters 可能尚未填充；后续事件补齐时按同 id 回写 input。
                            true
                        } else {
                            false
                        };

                        if should_emit_tool_use {
                            out.push(
                                json!({
                                    "type": "assistant",
                                    "message": {
                                        "role": "assistant",
                                        "content": [{
                                            "type": "tool_use",
                                            "id": tool_use_id,
                                            "name": tool_name,
                                            "input": tool_input,
                                        }]
                                    }
                                })
                                .to_string(),
                            );
                        }

                        if state.eq_ignore_ascii_case("DONE")
                            && (step_index < 0 || self.emitted_tool_results.insert(step_index))
                        {
                            let error_val = tool_info.and_then(|ti| ti.get("error")).filter(|e| !e.is_null());
                            let is_error = error_val.is_some();
                            let content = if let Some(err) = error_val {
                                err.get("message")
                                    .and_then(Value::as_str)
                                    .map(|s| s.to_string())
                                    .unwrap_or_else(|| value_to_display_string(err))
                            } else {
                                tool_info
                                    .and_then(|ti| ti.get("output"))
                                    .map(value_to_display_string)
                                    .unwrap_or_default()
                            };
                            out.push(
                                json!({
                                    "type": "user",
                                    "message": {
                                        "role": "user",
                                        "content": [{
                                            "type": "tool_result",
                                            "tool_use_id": tool_use_id,
                                            "content": content,
                                            "is_error": is_error,
                                        }]
                                    }
                                })
                                .to_string(),
                            );
                        }
                    }
                    _ => {}
                }
            }
            "result" => {
                let Some(res) = value.get("result") else {
                    return out;
                };
                let status = res
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("SUCCESS");
                let is_success = status.eq_ignore_ascii_case("SUCCESS");
                let response_text = res
                    .get("response")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let error_text = res
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                let had_text_delta = self.emitted_text_delta;
                // 长驻流式会话中每轮都会产出独立 result，需复位本轮文本增量标记。
                self.emitted_text_delta = false;
                self.last_turn_result = Some(is_success);

                if !is_success {
                    // 直接以 Antigravity CLI 助手消息展示错误，不再透传 Claude `result(is_error:true)`，
                    // 避免前端弹出「Claude 轮次失败」以及因无可见助手消息触发「本轮未产出可见回复」兜底。
                    let display_msg = match error_text {
                        Some(err) => {
                            self.last_error = Some(err.to_string());
                            format!("Antigravity CLI 执行失败：{err}")
                        }
                        None => {
                            let fallback = format!("Antigravity CLI 执行失败（{status}）");
                            self.last_error = Some(fallback.clone());
                            fallback
                        }
                    };
                    out.push(antigravity_assistant_stream_line(&display_msg));
                    return out;
                }

                if !had_text_delta && !response_text.trim().is_empty() {
                    out.push(antigravity_assistant_stream_line(response_text));
                }

                let mut result_obj = json!({
                    "type": "result",
                    "subtype": "success",
                    "is_error": false,
                    "result": response_text,
                });
                if let Some(conv_id) = self.emitted_session_id.as_deref() {
                    result_obj["session_id"] = json!(conv_id);
                }
                if let Some(usage) = res.get("usage").and_then(Value::as_object) {
                    let raw_in = usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                    let raw_out = usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                    let raw_cache = usage
                        .get("cache_read_tokens")
                        .or_else(|| usage.get("cache_read_input_tokens"))
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    // Antigravity 长驻流式会话的 result.usage 是会话累计值，换算为单轮增量避免重复累加。
                    let delta_in = if raw_in >= self.cumulative_input_tokens {
                        raw_in - self.cumulative_input_tokens
                    } else {
                        raw_in
                    };
                    let delta_out = if raw_out >= self.cumulative_output_tokens {
                        raw_out - self.cumulative_output_tokens
                    } else {
                        raw_out
                    };
                    let delta_cache = if raw_cache >= self.cumulative_cache_read_tokens {
                        raw_cache - self.cumulative_cache_read_tokens
                    } else {
                        raw_cache
                    };
                    self.cumulative_input_tokens = raw_in;
                    self.cumulative_output_tokens = raw_out;
                    self.cumulative_cache_read_tokens = raw_cache;
                    if delta_in > 0 || delta_out > 0 || delta_cache > 0 {
                        result_obj["usage"] = json!({
                            "input_tokens": delta_in,
                            "output_tokens": delta_out,
                            "cache_read_input_tokens": delta_cache,
                        });
                    }
                }
                out.push(result_obj.to_string());
            }
            _ => {}
        }
        out
    }

    fn map_claude_compat_event(
        &mut self,
        event_type: &str,
        raw_line: &str,
        value: &Value,
    ) -> Vec<String> {
        let mut out = self.maybe_emit_session_id(value);
        if event_type == "error" {
            let msg = value
                .get("error")
                .and_then(|e| {
                    e.as_str().map(|s| s.to_string()).or_else(|| {
                        e.get("message")
                            .and_then(Value::as_str)
                            .map(|s| s.to_string())
                    })
                })
                .or_else(|| {
                    value
                        .get("message")
                        .and_then(Value::as_str)
                        .map(|s| s.to_string())
                })
                .unwrap_or_else(|| "Antigravity CLI 执行出错".to_string());
            if !msg.trim().is_empty() {
                self.last_error = Some(msg.trim().to_string());
            }
        }
        out.push(raw_line.to_string());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_init_and_agent_response_delta() {
        let mut mapper = AntigravityStdoutMapper::default();
        let init_line = r#"{"event":"init","conversation_id":"conv-42","init":{"cwd":"/tmp","model":"gemini-3.8-flash-high"}}"#;
        match mapper.map_line(init_line) {
            AntigravityStdoutMap::StreamLines(lines) => {
                assert_eq!(lines.len(), 1);
                assert!(lines[0].contains("antigravity_session"));
                assert!(lines[0].contains("conv-42"));
            }
            other => panic!("unexpected: {other:?}"),
        }

        let delta_line = r#"{"event":"step_update","step_update":{"conversation_id":"conv-42","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hello "}}"#;
        match mapper.map_line(delta_line) {
            AntigravityStdoutMap::StreamLines(lines) => {
                assert_eq!(lines.len(), 1);
                assert!(lines[0].contains("content_block_delta"));
                assert!(lines[0].contains("Hello "));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn maps_tool_active_and_done() {
        let mut mapper = AntigravityStdoutMapper::default();
        let active = r#"{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":3,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"path":"README.md"}}}}"#;
        match mapper.map_line(active) {
            AntigravityStdoutMap::StreamLines(lines) => {
                assert!(lines.iter().any(|l| l.contains("tool_use")));
                assert!(!lines.iter().any(|l| l.contains("tool_result")));
            }
            other => panic!("unexpected: {other:?}"),
        }

        let done = r#"{"event":"step_update","step_update":{"conversation_id":"conv-1","step_index":3,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"path":"README.md"},"output":"ok"}}}"#;
        match mapper.map_line(done) {
            AntigravityStdoutMap::StreamLines(lines) => {
                assert!(!lines.iter().any(|l| l.contains("tool_use")));
                assert!(lines.iter().any(|l| l.contains("tool_result")));
                assert!(lines.iter().any(|l| l.contains("agy-step-3")));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn maps_run_command_command_line_and_late_parameters() {
        let mut mapper = AntigravityStdoutMapper::default();
        let active_empty = r#"{"event":"step_update","step_update":{"conversation_id":"conv-2","step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{}}}}"#;
        match mapper.map_line(active_empty) {
            AntigravityStdoutMap::StreamLines(lines) => {
                assert!(lines.iter().any(|l| l.contains("tool_use")));
            }
            other => panic!("unexpected: {other:?}"),
        }

        let done_with_cmd = r#"{"event":"step_update","step_update":{"conversation_id":"conv-2","step_index":4,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"echo hello_headless_demo"},"output":"hello_headless_demo\r\n"}}}"#;
        match mapper.map_line(done_with_cmd) {
            AntigravityStdoutMap::StreamLines(lines) => {
                let tool_use_line = lines
                    .iter()
                    .find(|l| l.contains(r#""type":"tool_use""#))
                    .expect("late parameters should re-emit tool_use");
                let parsed: Value = serde_json::from_str(tool_use_line).unwrap();
                let input = &parsed["message"]["content"][0]["input"];
                assert_eq!(input["command"], "echo hello_headless_demo");
                assert_eq!(input["CommandLine"], "echo hello_headless_demo");
                assert!(lines.iter().any(|l| l.contains(r#""type":"tool_result""#)));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn maps_result_error_and_plain_text() {
        let mut mapper = AntigravityStdoutMapper::default();
        let err_line = r#"{"event":"result","result":{"conversation_id":"conv-9","status":"ERROR","error":"quota exceeded"}}"#;
        match mapper.map_line(err_line) {
            AntigravityStdoutMap::StreamLines(lines) => {
                assert!(!lines.iter().any(|l| l.contains(r#""is_error":true"#)));
                assert!(lines
                    .iter()
                    .any(|l| l.contains("Antigravity CLI 执行失败：quota exceeded")));
                assert_eq!(mapper.last_error(), Some("quota exceeded"));
            }
            other => panic!("unexpected: {other:?}"),
        }
        assert_eq!(mapper.map_line("plain text"), AntigravityStdoutMap::PlainText);
    }

    #[test]
    fn skips_internal_bookkeeping_tools_like_update_steps() {
        let mut mapper = AntigravityStdoutMapper::default();
        let active = r#"{"event":"step_update","step_update":{"conversation_id":"conv-7","step_index":5,"state":"ACTIVE","step_type":"tool","tool_name":"update_steps","tool_info":{"name":"update_steps","parameters":{"steps":["draft"]}}}}"#;
        match mapper.map_line(active) {
            AntigravityStdoutMap::StreamLines(lines) => {
                assert!(lines.iter().any(|l| l.contains("antigravity_session")));
                assert!(!lines.iter().any(|l| l.contains("tool_use")));
            }
            other => panic!("unexpected: {other:?}"),
        }

        let done = r#"{"event":"step_update","step_update":{"conversation_id":"conv-7","step_index":5,"state":"DONE","step_type":"tool","tool_name":"update_steps","tool_info":{"name":"update_steps","output":"ok"}}}"#;
        match mapper.map_line(done) {
            AntigravityStdoutMap::StreamLines(lines) => {
                assert!(lines.is_empty());
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn tracks_multi_turn_result_reset_and_usage_deltas() {
        let mut mapper = AntigravityStdoutMapper::default();
        let delta1 = r#"{"event":"step_update","step_update":{"conversation_id":"conv-s","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Turn 1"}}"#;
        let _ = mapper.map_line(delta1);
        let res1 = r#"{"event":"result","result":{"conversation_id":"conv-s","status":"SUCCESS","response":"Turn 1","num_turns":1,"usage":{"input_tokens":1000,"output_tokens":50,"cache_read_tokens":200}}}"#;
        let lines1 = match mapper.map_line(res1) {
            AntigravityStdoutMap::StreamLines(l) => l,
            other => panic!("unexpected: {other:?}"),
        };
        assert_eq!(mapper.take_turn_result(), Some(true));
        let parsed1: Value = serde_json::from_str(lines1.last().unwrap()).unwrap();
        assert_eq!(parsed1["usage"]["input_tokens"], 1000);
        assert_eq!(parsed1["usage"]["output_tokens"], 50);
        assert_eq!(parsed1["usage"]["cache_read_input_tokens"], 200);

        let res2 = r#"{"event":"result","result":{"conversation_id":"conv-s","status":"SUCCESS","response":"Turn 2 final","num_turns":2,"usage":{"input_tokens":1300,"output_tokens":80,"cache_read_tokens":900}}}"#;
        let lines2 = match mapper.map_line(res2) {
            AntigravityStdoutMap::StreamLines(l) => l,
            other => panic!("unexpected: {other:?}"),
        };
        assert_eq!(mapper.take_turn_result(), Some(true));
        assert!(lines2.iter().any(|l| l.contains("Turn 2 final") && l.contains(r#""type":"assistant""#)));
        let parsed2: Value = serde_json::from_str(lines2.last().unwrap()).unwrap();
        assert_eq!(parsed2["usage"]["input_tokens"], 300);
        assert_eq!(parsed2["usage"]["output_tokens"], 30);
        assert_eq!(parsed2["usage"]["cache_read_input_tokens"], 700);
    }
}
