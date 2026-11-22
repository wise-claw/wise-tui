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
    emitted_tool_results: BTreeSet<i64>,
    last_error: Option<String>,
}

impl AntigravityStdoutMapper {
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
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
                        let tool_use_id = if step_index >= 0 {
                            format!("agy-step-{step_index}")
                        } else {
                            format!("agy-tool-{tool_name}")
                        };
                        let tool_input = tool_info
                            .and_then(|ti| ti.get("parameters"))
                            .cloned()
                            .unwrap_or_else(|| json!({}));

                        if step_index < 0 || self.emitted_tool_uses.insert(step_index) {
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

                if !self.emitted_text_delta && !response_text.trim().is_empty() {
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
}
