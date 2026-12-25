//! Adapt ACP `session/update` notifications into Claude-compatible stream JSON.

use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{json, Value};

use crate::acp_engine::AcpEngine;
use crate::opencode_acp_types::{permission_cancelled_result, permission_selected_result};

use crate::claude_events::{
    emit_adapted_stream_payload, CLAUDE_STREAM_EVENT_COMPLETE, CLAUDE_STREAM_EVENT_OUTPUT,
};

/// Map one ACP notification into zero or more Claude-compatible stream lines.
///
/// Known `session/update` kinds (verified against opencode 1.18.4 and dsh ACP):
/// agent_thought_chunk / agent_message_chunk / tool_call / tool_call_update /
/// available_commands_update / usage_update.
pub fn adapt_acp_notification_to_stream_lines(
    engine: AcpEngine,
    method: &str,
    params: Option<&Value>,
    wise_session_id: &str,
) -> Vec<String> {
    let _ = wise_session_id;
    if method != "session/update" {
        return vec![];
    }
    let Some(params) = params else {
        return vec![];
    };
    let Some(update) = params.get("update") else {
        return vec![];
    };
    let Some(kind) = update.get("sessionUpdate").and_then(|v| v.as_str()) else {
        return vec![];
    };

    match kind {
        // `agent_message` / `agent_thought` are tolerant aliases for agents that
        // send committed snapshots instead of the ACP chunk kinds.
        "agent_message_chunk" => map_text_chunk(update, "assistant", true),
        "agent_message" => map_text_chunk(update, "assistant", false),
        "agent_thought_chunk" | "agent_thought" | "agent_reasoning_chunk" => map_thought_chunk(update),
        "tool_call" => map_tool_call(update, "running"),
        "tool_call_update" => map_tool_call_update(update),
        "available_commands_update"
        | "usage_update"
        | "session_info_update"
        | "config_option_update"
        | "user_message_chunk" => vec![],
        other => {
            if std::env::var(engine.debug_env()).ok().as_deref() == Some("1") {
                eprintln!("[{}_acp] unhandled sessionUpdate: {other}", engine.kind());
            }
            vec![]
        }
    }
}

fn content_text(content: &Value) -> Option<String> {
    if let Some(t) = content.as_str() {
        let trimmed = t.trim();
        if trimmed.is_empty() {
            return None;
        }
        return Some(t.to_string());
    }
    if content.get("type").and_then(|v| v.as_str()) == Some("text") {
        let t = content.get("text").and_then(|v| v.as_str())?;
        if t.is_empty() {
            return None;
        }
        return Some(t.to_string());
    }
    None
}

/// 增量文本块唯一标识：前端实时速率采样按 `stream_id` 识别增量正文，
/// 缺失会把整段输出当作非增量快照忽略（CodeBuddy 等 ACP 引擎状态栏无速度）。
static ACP_TEXT_CHUNK_SEQ: AtomicU64 = AtomicU64::new(1);

fn text_chunk_stream_id(update: &Value) -> String {
    update
        .get("messageId")
        .or_else(|| update.get("message_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "acp-text-{}",
                ACP_TEXT_CHUNK_SEQ.fetch_add(1, Ordering::Relaxed)
            )
        })
}

fn map_text_chunk(update: &Value, role: &str, incremental: bool) -> Vec<String> {
    let Some(content) = update.get("content") else {
        return vec![];
    };
    let Some(text) = content_text(content) else {
        return vec![];
    };
    let mut block = json!({ "type": "text", "text": text });
    if incremental {
        block["stream_id"] = json!(text_chunk_stream_id(update));
    }
    vec![json!({
        "type": "assistant",
        "message": {
            "role": role,
            "content": [block]
        }
    })
    .to_string()]
}

fn map_thought_chunk(update: &Value) -> Vec<String> {
    let Some(content) = update.get("content") else {
        return vec![];
    };
    let Some(text) = content_text(content) else {
        return vec![];
    };
    vec![json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [{ "type": "thinking", "thinking": text, "stream_id": text_chunk_stream_id(update) }]
        }
    })
    .to_string()]
}

fn extract_locations(update: &Value) -> Option<Value> {
    let locs = update.get("locations")?.as_array()?;
    let mut out = Vec::new();
    for item in locs {
        let Some(path) = item
            .get("path")
            .or_else(|| item.get("file_path"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let mut loc = json!({ "path": path });
        if let Some(obj) = loc.as_object_mut() {
            if let Some(line) = item.get("line").and_then(|v| v.as_i64()) {
                obj.insert("line".to_string(), json!(line));
            }
            if let Some(end_line) = item
                .get("endLine")
                .or_else(|| item.get("end_line"))
                .and_then(|v| v.as_i64())
            {
                obj.insert("endLine".to_string(), json!(end_line));
            }
        }
        out.push(loc);
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Array(out))
    }
}

fn is_placeholder_tool_label(label: &str) -> bool {
    let t = label.trim();
    t.is_empty() || t.eq_ignore_ascii_case("tool") || t.eq_ignore_ascii_case("unknown")
}

fn map_tool_call(update: &Value, status: &str) -> Vec<String> {
    let tool_call_id = update
        .get("toolCallId")
        .or_else(|| update.get("tool_call_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("tool");
    // ACP patch semantics: omitted title/kind must NOT become fabricated "Tool",
    // otherwise tool_call_update overwrites a good earlier title on merge.
    let title_opt = update
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title = title_opt.unwrap_or("");
    let kind = update
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let locations = extract_locations(update);
    let mut input = update
        .get("rawInput")
        .cloned()
        .or_else(|| update.get("input").cloned())
        .unwrap_or_else(|| json!({}));
    if !input.is_object() {
        input = json!({ "value": input });
    }
    if let Some(t) = title_opt {
        if !is_placeholder_tool_label(t) {
            if let Some(obj) = input.as_object_mut() {
                obj.entry("title".to_string())
                    .or_insert_with(|| Value::String(t.to_string()));
            }
        }
    }
    enrich_input_from_locations(&mut input, locations.as_ref());
    enrich_input_from_acp_diffs(&mut input, update);

    let name = map_tool_name(kind, title);
    let mut tool_use = json!({
        "type": "tool_use",
        "id": tool_call_id,
        "name": name,
        "input": input,
        "status": status,
    });
    if let Some(locs) = locations {
        if let Some(obj) = tool_use.as_object_mut() {
            obj.insert("locations".to_string(), locs);
        }
    }

    vec![json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [tool_use]
        }
    })
    .to_string()]
}

fn map_tool_call_update(update: &Value) -> Vec<String> {
    let status = update
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("completed");
    let mapped_status = match status {
        "pending" | "in_progress" | "running" => "running",
        "failed" | "error" => "error",
        _ => "completed",
    };

    let mut lines = map_tool_call(update, mapped_status);

    // Emit tool_result when completed with content.
    if mapped_status == "completed" || mapped_status == "error" {
        let tool_call_id = update
            .get("toolCallId")
            .or_else(|| update.get("tool_call_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("tool");
        let output = extract_tool_output_text(update).or_else(|| extract_raw_output_text(update));
        if let Some(out) = output {
            lines.push(
                json!({
                    "type": "user",
                    "message": {
                        "role": "user",
                        "content": [{
                            "type": "tool_result",
                            "tool_use_id": tool_call_id,
                            "content": out,
                            "is_error": mapped_status == "error",
                        }]
                    }
                })
                .to_string(),
            );
        }
    }
    lines
}

fn extract_tool_output_text(update: &Value) -> Option<String> {
    let content = update.get("content")?;
    if let Some(arr) = content.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(inner) = item.get("content") {
                if let Some(t) = content_text(inner) {
                    parts.push(t);
                }
            } else if let Some(t) = content_text(item) {
                parts.push(t);
            } else if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                parts.push(t.to_string());
            }
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join("\n"))
        }
    } else {
        content_text(content)
    }
}

fn extract_raw_output_text(update: &Value) -> Option<String> {
    let raw = update.get("rawOutput")?;
    if let Some(s) = raw.as_str() {
        let t = s.trim();
        return if t.is_empty() {
            None
        } else {
            Some(s.to_string())
        };
    }
    if raw.is_null() {
        return None;
    }
    Some(raw.to_string())
}

fn title_looks_like_file_edit(title: &str) -> bool {
    let t = title.trim();
    let lower = t.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "edit" | "write" | "delete" | "strreplace" | "str_replace" | "apply_patch" | "apply patch"
    ) {
        return true;
    }
    let looks_like_path = t.contains('`') || t.contains('/') || t.contains('\\');
    if !looks_like_path {
        return false;
    }
    lower.starts_with("edit ")
        || lower.starts_with("edited ")
        || lower.starts_with("write ")
        || lower.starts_with("wrote ")
        || lower.starts_with("delete ")
        || lower.starts_with("deleted ")
        || lower.starts_with("str_replace")
        || lower.starts_with("strreplace")
        || lower.starts_with("apply_patch")
        || lower.starts_with("apply patch")
        || lower.starts_with("applied patch")
}

/// ACP `content[{type:"diff"}]` 才带 oldText/newText；写进 input 后会话才能画出变更。
fn enrich_input_from_acp_diffs(input: &mut Value, update: &Value) {
    let Some(items) = update.get("content").and_then(Value::as_array) else {
        return;
    };
    let mut diffs: Vec<(String, String, String)> = Vec::new();
    for item in items {
        if item.get("type").and_then(Value::as_str) != Some("diff") {
            continue;
        }
        let path = item
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let old = acp_diff_text(item, &["oldText", "old_text", "old_string"]);
        let new = acp_diff_text(item, &["newText", "new_text", "new_string"]);
        if path.is_empty() && old.is_empty() && new.is_empty() {
            continue;
        }
        diffs.push((path, old, new));
    }
    if diffs.is_empty() {
        return;
    }
    let Some(obj) = input.as_object_mut() else {
        return;
    };
    if diffs.len() == 1 {
        let (path, old, new) = &diffs[0];
        if !path.is_empty() {
            obj.entry("file_path".to_string())
                .or_insert_with(|| Value::String(path.clone()));
            obj.entry("path".to_string())
                .or_insert_with(|| Value::String(path.clone()));
        }
        obj.insert("old_string".to_string(), Value::String(old.clone()));
        obj.insert("new_string".to_string(), Value::String(new.clone()));
        return;
    }
    let edits = diffs
        .into_iter()
        .map(|(path, old, new)| {
            json!({
                "file_path": path,
                "old_string": old,
                "new_string": new,
            })
        })
        .collect::<Vec<_>>();
    if let Some(first) = edits
        .first()
        .and_then(|v| v.get("file_path"))
        .and_then(Value::as_str)
    {
        if !first.is_empty() {
            obj.entry("file_path".to_string())
                .or_insert_with(|| Value::String(first.to_string()));
        }
    }
    obj.insert("edits".to_string(), Value::Array(edits));
}

fn acp_diff_text(item: &Value, keys: &[&str]) -> String {
    for key in keys {
        match item.get(*key) {
            Some(Value::String(text)) => return text.clone(),
            Some(Value::Null) => return String::new(),
            _ => {}
        }
    }
    String::new()
}

fn enrich_input_from_locations(input: &mut Value, locations: Option<&Value>) {
    let Some(obj) = input.as_object_mut() else {
        return;
    };
    let has_path = ["path", "file_path", "target_file", "target_directory"]
        .iter()
        .any(|k| {
            obj.get(*k)
                .and_then(|v| v.as_str())
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
        });
    if has_path {
        return;
    }
    let Some(first_path) = locations
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("path"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    obj.insert("path".to_string(), Value::String(first_path.to_string()));
}

fn map_tool_name(kind: &str, title: &str) -> String {
    let k = kind.to_ascii_lowercase();
    match k.as_str() {
        "read" | "read_file" => "Read".to_string(),
        "edit" | "write" | "edit_file" | "write_file" => "Edit".to_string(),
        "delete" => "Delete".to_string(),
        "move" => "Move".to_string(),
        "execute" | "shell" | "bash" | "terminal" => "Bash".to_string(),
        "search" | "grep" => "Grep".to_string(),
        "list" | "glob" => "Glob".to_string(),
        "fetch" | "web_fetch" => "WebFetch".to_string(),
        "think" => "Think".to_string(),
        _ => {
            if title_looks_like_file_edit(title) {
                return "Edit".to_string();
            }
            // Empty name lets frontend merge keep a previously good tool name when
            // tool_call_update omits title/kind (ACP patch semantics).
            if is_placeholder_tool_label(title) {
                String::new()
            } else {
                title.chars().take(48).collect()
            }
        }
    }
}

/// Bind line carrying the ACP session id — the frontend stores it in
/// `session.claudeSessionId` via the engine-specific `*ResumeSessionIdFromParsed`.
pub fn acp_bind_line(engine: AcpEngine, agent_id: &str) -> String {
    json!({
        "type": engine.session_bind_type(),
        "sessionId": agent_id,
    })
    .to_string()
}

pub fn opencode_acp_init_line(session_id: &str) -> String {
    json!({
        "type": "system",
        "subtype": "init",
        "session_id": session_id,
    })
    .to_string()
}

/// Complete payload for either ACP engine. The frontend keys on the bind line,
/// so the engine name only appears in the diagnostic field.
pub fn emit_acp_complete(
    engine: AcpEngine,
    app: &tauri::AppHandle,
    invocation_key: Option<&str>,
    session_id: &str,
    success: bool,
    acp_session_id: Option<&str>,
) {
    let payload = json!({
        "session_id": session_id,
        "success": success,
        "engine": engine.kind(),
        "acpSessionId": acp_session_id,
        "opencodeSessionId": acp_session_id,
        "deepseekSessionId": acp_session_id,
        "codebuddySessionId": acp_session_id,
    });
    emit_adapted_stream_payload(
        app,
        CLAUDE_STREAM_EVENT_COMPLETE,
        session_id,
        &payload,
        invocation_key,
    );
}

/// Resolve the ACP permission response for a UI decision against the option ids
/// advertised by the agent (OpenCode uses once/always/reject, dsh uses the
/// standard ACP option kinds). Falls back to the literal decision when unknown.
pub fn resolve_permission_decision_result(options: Option<&Value>, decision: &str) -> Value {
    let decision = decision.trim();
    // `wanted` matches the option the agent advertised; `fallback` is the legacy
    // OpenCode option id used when the request options are unavailable.
    let (wanted, fallback): (&[&str], &str) = match decision {
        "always" | "allow-always" | "allow_always" | "allowAlways" => (
            &["allow_always", "allow-always", "always", "always_allow"],
            "always",
        ),
        "once" | "allow-once" | "allow_once" | "allow" => (
            &["allow_once", "allow-once", "once", "allow", "proceed_once"],
            "once",
        ),
        "reject" | "reject-once" | "reject_once" | "deny" => (
            &["reject_once", "reject-once", "reject", "deny", "refuse"],
            "reject",
        ),
        "cancelled" | "cancel" => return permission_cancelled_result(),
        other => (&[other], other),
    };

    if let Some(id) = resolve_permission_option_by_kind(options, wanted) {
        return permission_selected_result(&id);
    }
    permission_selected_result(fallback)
}

fn resolve_permission_option_by_kind(options: Option<&Value>, wanted: &[&str]) -> Option<String> {
    let options = options?.as_array()?;
    for needle in wanted {
        for opt in options {
            let Some(id) = opt
                .get("optionId")
                .or_else(|| opt.get("option_id"))
                .or_else(|| opt.get("id"))
                .and_then(|v| v.as_str())
            else {
                continue;
            };
            let kind = opt.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if id == *needle || kind == *needle {
                return Some(id.to_string());
            }
        }
    }
    None
}

pub fn emit_opencode_acp_output_line(
    app: &tauri::AppHandle,
    session_id: &str,
    line: &str,
    invocation_key: Option<&str>,
) {
    emit_adapted_stream_payload(app, CLAUDE_STREAM_EVENT_OUTPUT, session_id, &line, invocation_key);
}

/// Map OpenCode ACP permission params into a Claude-like PermissionRequest payload for the Hub.
/// Option ids are `once` / `always` / `reject` (opencode), unlike Cursor's hyphenated ids.
pub fn permission_event_payload(
    wise_session_id: &str,
    request_id: &str,
    params: &Value,
) -> Value {
    let tool_name = params
        .get("toolCall")
        .and_then(|t| t.get("title"))
        .and_then(|v| v.as_str())
        .or_else(|| params.get("title").and_then(|v| v.as_str()))
        .unwrap_or("Tool");
    let description = params
        .get("toolCall")
        .and_then(|t| t.get("rawInput"))
        .map(|v| v.to_string())
        .or_else(|| {
            params
                .get("description")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_default();
    let options = params.get("options").cloned().unwrap_or_else(|| {
        json!([
            { "optionId": "once", "name": "允许一次", "kind": "allow_once" },
            { "optionId": "always", "name": "始终允许", "kind": "allow_always" },
            { "optionId": "reject", "name": "拒绝", "kind": "reject_once" },
        ])
    });

    json!({
        "sessionId": wise_session_id,
        "requestId": request_id,
        "toolName": tool_name,
        "description": description,
        "options": options,
        "raw": params,
    })
}

/// Pick the best option id for auto-approve: prefer `always`/`allow-always`,
/// then `once`/`allow-once`, then any first option.
pub fn auto_approve_option_id(params: &Value) -> String {
    let options = params
        .get("options")
        .and_then(|o| o.as_array())
        .cloned()
        .unwrap_or_default();
    for needle in ["always", "allow-always", "allow_always", "once", "allow-once", "allow_once"] {
        if let Some(id) = options.iter().find_map(|opt| {
            let id = opt.get("optionId").and_then(|v| v.as_str())?;
            if id == needle {
                Some(id.to_string())
            } else {
                None
            }
        }) {
            return id;
        }
    }
    options
        .first()
        .and_then(|opt| opt.get("optionId").and_then(|v| v.as_str()))
        .unwrap_or("once")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_agent_message_chunk() {
        let params = json!({
            "sessionId": "s",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "messageId": "m1",
                "content": { "type": "text", "text": "hi" },
            }
        });
        let lines = adapt_acp_notification_to_stream_lines(
            AcpEngine::OpenCode,
            "session/update",
            Some(&params),
            "tab",
        );
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains(r#""text":"hi""#));
        assert!(lines[0].contains(r#""stream_id":"m1""#));
    }

    #[test]
    fn text_chunk_without_message_id_gets_stream_id() {
        let params = json!({
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": "片段" },
            }
        });
        let lines = adapt_acp_notification_to_stream_lines(
            AcpEngine::CodeBuddy,
            "session/update",
            Some(&params),
            "tab",
        );
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains(r#""stream_id":"acp-text-"#));
    }

    #[test]
    fn committed_message_alias_has_no_stream_id() {
        let params = json!({
            "update": {
                "sessionUpdate": "agent_message",
                "content": { "type": "text", "text": "committed" },
            }
        });
        let lines = adapt_acp_notification_to_stream_lines(
            AcpEngine::DeepSeek,
            "session/update",
            Some(&params),
            "tab",
        );
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains(r#""text":"committed""#));
        assert!(!lines[0].contains("stream_id"));
    }

    #[test]
    fn maps_tool_call_update_completed() {
        let params = json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_1",
                "status": "completed",
                "title": "echo hi",
                "kind": "execute",
                "content": [{ "type": "content", "content": { "type": "text", "text": "hi\n" } }],
            }
        });
        let lines = adapt_acp_notification_to_stream_lines(
            AcpEngine::OpenCode,
            "session/update",
            Some(&params),
            "tab",
        );
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains(r#""name":"Bash""#));
        assert!(lines[1].contains(r#""type":"tool_result""#));
    }

    #[test]
    fn tool_call_diff_content_becomes_edit_input() {
        let params = json!({
            "update": {
                "sessionUpdate": "tool_call_update",
                "toolCallId": "call_edit",
                "status": "completed",
                "title": "Edit `/repo/src/a.ts`",
                "content": [{
                    "type": "diff",
                    "path": "/repo/src/a.ts",
                    "oldText": null,
                    "newText": "export const n = 1;\n"
                }]
            }
        });
        let lines = adapt_acp_notification_to_stream_lines(
            AcpEngine::OpenCode,
            "session/update",
            Some(&params),
            "tab",
        );
        assert!(!lines.is_empty());
        assert!(lines[0].contains(r#""name":"Edit""#));
        assert!(lines[0].contains("old_string"));
        assert!(lines[0].contains("export const n = 1;"));
        assert!(lines[0].contains("/repo/src/a.ts"));
    }

    #[test]
    fn permission_decision_uses_advertised_option_id() {
        let dsh_options = json!([
            { "optionId": "allow-once", "kind": "allow_once", "name": "Allow once" },
            { "optionId": "reject-once", "kind": "reject_once", "name": "Reject" }
        ]);
        let allow = resolve_permission_decision_result(Some(&dsh_options), "allow-once");
        assert_eq!(
            allow.pointer("/outcome/optionId").and_then(|v| v.as_str()),
            Some("allow-once")
        );
        let deny = resolve_permission_decision_result(Some(&dsh_options), "deny");
        assert_eq!(
            deny.pointer("/outcome/optionId").and_then(|v| v.as_str()),
            Some("reject-once")
        );
    }

    #[test]
    fn permission_decision_falls_back_to_opencode_literals() {
        let allow = resolve_permission_decision_result(None, "allow-once");
        assert_eq!(
            allow.pointer("/outcome/optionId").and_then(|v| v.as_str()),
            Some("once")
        );
        let always = resolve_permission_decision_result(None, "allow-always");
        assert_eq!(
            always.pointer("/outcome/optionId").and_then(|v| v.as_str()),
            Some("always")
        );
        let cancel = resolve_permission_decision_result(None, "cancelled");
        assert_eq!(
            cancel.pointer("/outcome/outcome").and_then(|v| v.as_str()),
            Some("cancelled")
        );
    }

    #[test]
    fn auto_approve_prefers_always() {
        let params = json!({
            "options": [
                { "optionId": "once", "kind": "allow_once" },
                { "optionId": "always", "kind": "allow_always" },
                { "optionId": "reject", "kind": "reject_once" },
            ]
        });
        assert_eq!(auto_approve_option_id(&params), "always");
    }

    #[test]
    fn bind_line_uses_opencode_session_type() {
        let line = acp_bind_line(AcpEngine::OpenCode, "ses_abc");
        assert!(line.contains(r#""type":"opencode_session""#));
        assert!(line.contains(r#""sessionId":"ses_abc""#));
        let ds_line = acp_bind_line(AcpEngine::DeepSeek, "dsh_1");
        assert!(ds_line.contains(r#""type":"deepseek_session""#));
        let cb_line = acp_bind_line(AcpEngine::CodeBuddy, "cb_1");
        assert!(cb_line.contains(r#""type":"codebuddy_session""#));
    }

    #[test]
    fn ignores_codebuddy_config_option_and_user_replay_chunks() {
        let cfg = json!({
            "sessionId": "cb_1",
            "update": { "sessionUpdate": "config_option_update", "configOptions": [] }
        });
        assert!(adapt_acp_notification_to_stream_lines(
            AcpEngine::CodeBuddy,
            "session/update",
            Some(&cfg),
            "wise-1",
        )
        .is_empty());

        let replay = json!({
            "sessionId": "cb_1",
            "update": { "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": "old" } }
        });
        assert!(adapt_acp_notification_to_stream_lines(
            AcpEngine::CodeBuddy,
            "session/update",
            Some(&replay),
            "wise-1",
        )
        .is_empty());
    }
}
