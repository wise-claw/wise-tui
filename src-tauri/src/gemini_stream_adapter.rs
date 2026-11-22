//! Map Gemini CLI (`gemini --output-format stream-json`) NDJSON stdout into Claude Code stream-json lines.
//!
//! Gemini CLI headless `stream-json` emits NDJSON events:
//! - `init`: `{ "type": "init", "session_id": "...", "model": "..." }`
//! - `message`: `{ "type": "message", "role": "assistant"|"user", "content": "...", "delta": true|false }`
//! - `tool_use`: `{ "type": "tool_use", "tool_name": "...", "tool_id": "...", "parameters": { ... } }`
//! - `tool_result`: `{ "type": "tool_result", "tool_id": "...", "status": "success"|"error", "output": "...", "error": { ... } }`
//! - `error`: `{ "type": "error", "message": "..." }`
//! - `result`: `{ "type": "result", "status": "success"|"error", "stats": { ... } }`

use serde_json::{json, Value};

#[derive(Debug, PartialEq, Eq)]
pub enum GeminiStdoutMap {
    PlainText,
    StreamLines(Vec<String>),
}

#[derive(Default)]
pub struct GeminiStdoutMapper {
    emitted_session_id: Option<String>,
    last_error: Option<String>,
    saw_assistant_delta: bool,
    emitted_assistant_text: bool,
    saw_success_result: bool,
}

impl GeminiStdoutMapper {
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    pub fn saw_success_result(&self) -> bool {
        self.saw_success_result
    }

    pub fn map_line(&mut self, raw_line: &str) -> GeminiStdoutMap {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            return GeminiStdoutMap::StreamLines(vec![]);
        }
        if is_gemini_stdout_noise(trimmed) {
            return GeminiStdoutMap::StreamLines(vec![]);
        }
        if !trimmed.starts_with('{') {
            return GeminiStdoutMap::PlainText;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            return GeminiStdoutMap::PlainText;
        };
        if !value.is_object() {
            return GeminiStdoutMap::PlainText;
        }
        let event_type = value.get("type").and_then(Value::as_str).unwrap_or("");
        if !looks_like_gemini_or_claude_event(event_type) {
            return GeminiStdoutMap::PlainText;
        }
        GeminiStdoutMap::StreamLines(self.map_event(event_type, trimmed, &value))
    }
}

/// Gemini CLI 在 headless/YOLO 模式下会向 stdout 输出若干纯文本状态提示，不应污染助手回复气泡。
pub fn is_gemini_stdout_noise(line: &str) -> bool {
    let t = line.trim_start();
    let lower = t.to_ascii_lowercase();
    lower.starts_with("yolo mode is enabled")
        || lower.starts_with("all tool calls will be automatically")
        || lower.starts_with("sandbox is disabled")
        || lower.starts_with("sandbox is enabled")
        || lower.starts_with("mcp issues detected")
        || lower.starts_with("loaded cached credentials")
        || lower.starts_with("hook registry initialized")
        || lower.starts_with("data collection is disabled")
}

fn looks_like_gemini_or_claude_event(event_type: &str) -> bool {
    matches!(
        event_type,
        "init"
            | "message"
            | "tool_use"
            | "tool_result"
            | "error"
            | "result"
            | "system"
            | "assistant"
            | "user"
            | "stream_event"
            | "gemini_session"
    )
}

pub fn gemini_session_stream_line(session_id: &str) -> String {
    json!({
        "type": "gemini_session",
        "sessionId": session_id,
    })
    .to_string()
}

pub fn gemini_session_clear_line() -> String {
    gemini_session_stream_line("")
}

pub fn gemini_assistant_stream_line(text: &str) -> String {
    json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [{ "type": "text", "text": text }]
        }
    })
    .to_string()
}

pub fn gemini_text_delta_stream_line(text: &str) -> String {
    json!({
        "type": "content_block_delta",
        "delta": {
            "type": "text_delta",
            "text": text
        }
    })
    .to_string()
}

pub fn gemini_init_stream_line(session_id: &str) -> String {
    json!({
        "type": "system",
        "subtype": "init",
        "session_id": session_id,
    })
    .to_string()
}

fn extract_text_content(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return s.to_string();
    }
    if let Some(arr) = value.as_array() {
        let mut out = String::new();
        for item in arr {
            if let Some(s) = item.as_str() {
                out.push_str(s);
            } else if let Some(text) = item.get("text").and_then(Value::as_str) {
                out.push_str(text);
            }
        }
        return out;
    }
    String::new()
}

fn extract_error_message(value: &Value) -> Option<String> {
    value
        .get("error")
        .and_then(|e| {
            e.as_str()
                .map(|s| s.to_string())
                .or_else(|| e.get("message").and_then(Value::as_str).map(|s| s.to_string()))
        })
        .or_else(|| {
            value
                .get("message")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

impl GeminiStdoutMapper {
    fn maybe_emit_session_id(&mut self, value: &Value) -> Vec<String> {
        let session_id = value
            .get("session_id")
            .or_else(|| value.get("sessionId"))
            .or_else(|| value.get("sessionID"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(session_id) = session_id else {
            return vec![];
        };
        if self.emitted_session_id.as_deref() == Some(session_id) {
            return vec![];
        }
        self.emitted_session_id = Some(session_id.to_string());
        vec![gemini_session_stream_line(session_id)]
    }

    fn map_event(&mut self, event_type: &str, raw_line: &str, value: &Value) -> Vec<String> {
        let mut out = self.maybe_emit_session_id(value);
        match event_type {
            "init" => {
                // 会话 id 已通过 gemini_session_stream_line 发出；补充 Claude system/init 便于指标归属。
                let sid = value
                    .get("session_id")
                    .or_else(|| value.get("sessionId"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let model = value.get("model").and_then(Value::as_str).unwrap_or("");
                if !sid.is_empty() || !model.is_empty() {
                    out.push(
                        json!({
                            "type": "system",
                            "subtype": "init",
                            "session_id": sid,
                            "model": model,
                        })
                        .to_string(),
                    );
                }
            }
            "message" => {
                let role = value
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("assistant")
                    .to_ascii_lowercase();
                // 忽略 CLI 回显的 user 消息，避免重复写入助手气泡。
                if role == "user" {
                    return out;
                }
                let content = value
                    .get("content")
                    .map(extract_text_content)
                    .unwrap_or_default();
                if content.is_empty() {
                    return out;
                }
                let is_delta = value.get("delta").and_then(Value::as_bool).unwrap_or(false);
                if is_delta {
                    self.saw_assistant_delta = true;
                    self.emitted_assistant_text = true;
                    out.push(gemini_text_delta_stream_line(&content));
                } else if !self.saw_assistant_delta {
                    self.emitted_assistant_text = true;
                    out.push(gemini_assistant_stream_line(&content));
                }
            }
            "tool_use" => {
                let tool_name = value
                    .get("tool_name")
                    .or_else(|| value.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let tool_id = value
                    .get("tool_id")
                    .or_else(|| value.get("id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("gemini-tool-{}", tool_name));
                let input = value
                    .get("parameters")
                    .or_else(|| value.get("input"))
                    .or_else(|| value.get("args"))
                    .cloned()
                    .filter(|v| v.is_object())
                    .unwrap_or_else(|| json!({}));
                out.push(
                    json!({
                        "type": "assistant",
                        "message": {
                            "role": "assistant",
                            "content": [{
                                "type": "tool_use",
                                "id": tool_id,
                                "name": tool_name,
                                "input": input,
                            }]
                        }
                    })
                    .to_string(),
                );
            }
            "tool_result" => {
                let tool_id = value
                    .get("tool_id")
                    .or_else(|| value.get("tool_use_id"))
                    .or_else(|| value.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if tool_id.is_empty() {
                    return out;
                }
                let status = value
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("success")
                    .to_ascii_lowercase();
                let is_error = status == "error"
                    || status == "failed"
                    || value.get("is_error").and_then(Value::as_bool).unwrap_or(false)
                    || value.get("error").is_some();
                let output = value
                    .get("output")
                    .map(extract_text_content)
                    .filter(|s| !s.is_empty())
                    .or_else(|| extract_error_message(value))
                    .unwrap_or_default();
                out.push(
                    json!({
                        "type": "user",
                        "message": {
                            "role": "user",
                            "content": [{
                                "type": "tool_result",
                                "tool_use_id": tool_id,
                                "content": output,
                                "is_error": is_error,
                            }]
                        }
                    })
                    .to_string(),
                );
            }
            "error" => {
                let msg = extract_error_message(value)
                    .unwrap_or_else(|| "Gemini CLI 执行出错".to_string());
                self.last_error = Some(msg.clone());
                out.push(
                    json!({
                        "type": "system",
                        "subtype": "error",
                        "message": msg,
                    })
                    .to_string(),
                );
            }
            "result" => {
                let status = value
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("success")
                    .to_ascii_lowercase();
                let is_error = status == "error"
                    || status == "failed"
                    || value.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                if !is_error {
                    self.saw_success_result = true;
                } else if let Some(err_msg) = extract_error_message(value) {
                    self.last_error = Some(err_msg);
                }

                let stats = value.get("stats");
                let input_tokens = stats
                    .and_then(|s| s.get("input_tokens").or_else(|| s.get("input")))
                    .and_then(Value::as_u64);
                let output_tokens = stats
                    .and_then(|s| s.get("output_tokens").or_else(|| s.get("output")))
                    .and_then(Value::as_u64);
                let cache_read = stats
                    .and_then(|s| s.get("cached").or_else(|| s.get("cache_read_input_tokens")))
                    .and_then(Value::as_u64);
                let duration_ms = stats
                    .and_then(|s| s.get("duration_ms"))
                    .and_then(Value::as_u64);

                let response_text = value
                    .get("response")
                    .or_else(|| value.get("result"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                let mut payload = json!({
                    "type": "result",
                    "subtype": if is_error { "error" } else { "success" },
                    "is_error": is_error,
                });
                if let Some(obj) = payload.as_object_mut() {
                    if let Some(sid) = self.emitted_session_id.as_deref() {
                        obj.insert("session_id".to_string(), json!(sid));
                    }
                    if input_tokens.is_some() || output_tokens.is_some() || cache_read.is_some() {
                        let mut usage = serde_json::Map::new();
                        if let Some(v) = input_tokens {
                            usage.insert("input_tokens".to_string(), json!(v));
                        }
                        if let Some(v) = output_tokens {
                            usage.insert("output_tokens".to_string(), json!(v));
                        }
                        if let Some(v) = cache_read {
                            usage.insert("cache_read_input_tokens".to_string(), json!(v));
                        }
                        obj.insert("usage".to_string(), Value::Object(usage));
                    }
                    if let Some(ms) = duration_ms {
                        obj.insert("duration_ms".to_string(), json!(ms));
                    }
                    if is_error {
                        if let Some(err) = self.last_error.as_deref() {
                            obj.insert("result".to_string(), json!(err));
                        }
                    } else if !self.emitted_assistant_text {
                        if let Some(resp) = response_text {
                            obj.insert("result".to_string(), json!(resp));
                        }
                    }
                }
                out.push(payload.to_string());
            }
            "gemini_session" => {
                out.push(raw_line.to_string());
            }
            _ => {
                // Claude-compatible event passthrough.
                out.push(raw_line.to_string());
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_init_and_captures_session_id() {
        let mut mapper = GeminiStdoutMapper::default();
        let line = r#"{"type":"init","session_id":"gem-sess-001","model":"gemini-2.5-pro"}"#;
        match mapper.map_line(line) {
            GeminiStdoutMap::StreamLines(lines) => {
                assert!(lines.iter().any(|l| l.contains(r#""type":"gemini_session""#) && l.contains("gem-sess-001")));
                assert!(lines.iter().any(|l| l.contains(r#""subtype":"init""#) && l.contains("gemini-2.5-pro")));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn ignores_user_message_echo_and_streams_assistant_deltas() {
        let mut mapper = GeminiStdoutMapper::default();
        let user_line = r#"{"type":"message","role":"user","content":"hello"}"#;
        assert_eq!(mapper.map_line(user_line), GeminiStdoutMap::StreamLines(vec![]));

        let delta_line = r#"{"type":"message","role":"assistant","content":"Hi ","delta":true}"#;
        match mapper.map_line(delta_line) {
            GeminiStdoutMap::StreamLines(lines) => {
                assert_eq!(lines.len(), 1);
                assert!(lines[0].contains(r#""type":"text_delta""#));
                assert!(lines[0].contains("Hi "));
            }
            other => panic!("unexpected: {other:?}"),
        }

        // 已有 delta 后，最终非 delta 汇总消息不重复发出
        let final_msg = r#"{"type":"message","role":"assistant","content":"Hi there","delta":false}"#;
        assert_eq!(mapper.map_line(final_msg), GeminiStdoutMap::StreamLines(vec![]));
    }

    #[test]
    fn maps_tool_use_and_tool_result() {
        let mut mapper = GeminiStdoutMapper::default();
        let use_line = r#"{"type":"tool_use","tool_name":"read_file","tool_id":"rf_1","parameters":{"path":"README.md"}}"#;
        match mapper.map_line(use_line) {
            GeminiStdoutMap::StreamLines(lines) => {
                assert_eq!(lines.len(), 1);
                assert!(lines[0].contains(r#""type":"tool_use""#));
                assert!(lines[0].contains(r#""name":"read_file""#));
                assert!(lines[0].contains(r#""id":"rf_1""#));
                assert!(lines[0].contains("README.md"));
            }
            other => panic!("unexpected: {other:?}"),
        }

        let res_line = r#"{"type":"tool_result","tool_id":"rf_1","status":"success","output":"file contents"}"#;
        match mapper.map_line(res_line) {
            GeminiStdoutMap::StreamLines(lines) => {
                assert_eq!(lines.len(), 1);
                assert!(lines[0].contains(r#""type":"tool_result""#));
                assert!(lines[0].contains(r#""tool_use_id":"rf_1""#));
                assert!(lines[0].contains(r#""is_error":false"#));
                assert!(lines[0].contains("file contents"));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn maps_result_with_usage_and_filters_noise() {
        let mut mapper = GeminiStdoutMapper::default();
        assert_eq!(
            mapper.map_line("YOLO mode is enabled. All tool calls will be automatically approved."),
            GeminiStdoutMap::StreamLines(vec![])
        );
        assert_eq!(
            mapper.map_line("MCP issues detected. Run /mcp list for status."),
            GeminiStdoutMap::StreamLines(vec![])
        );

        let result_line = r#"{"type":"result","status":"success","stats":{"input_tokens":120,"output_tokens":45,"duration_ms":850}}"#;
        match mapper.map_line(result_line) {
            GeminiStdoutMap::StreamLines(lines) => {
                assert_eq!(lines.len(), 1);
                assert!(lines[0].contains(r#""type":"result""#));
                assert!(lines[0].contains(r#""input_tokens":120"#));
                assert!(lines[0].contains(r#""output_tokens":45"#));
                assert!(mapper.saw_success_result());
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn plain_text_flagged() {
        let mut mapper = GeminiStdoutMapper::default();
        assert_eq!(mapper.map_line("hello world"), GeminiStdoutMap::PlainText);
    }
}
