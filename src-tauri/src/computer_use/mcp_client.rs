//! Persistent in-memory `cua-driver mcp` JSON-RPC 2.0 stdio transport.
//!
//! Eliminates per-call OS process fork/exec overhead (~40-80ms -> ~1-2ms pipe I/O)
//! AND preserves connection-scoped driver state across tool calls:
//! - `zoom` -> `click/type_text(from_zoom=true)` coordinate projection context
//! - `get_browser_state` session-scoped `target_id` / `tab_id` / `refs` capabilities
//! - `get_window_state(since="latest")` incremental snapshot cache

use crate::cua_driver::{ensure_cua_daemon_running, resolve_cua_driver_executable_cached};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::Mutex;

const MCP_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(8);
const PROTOCOL_VERSION: &str = "2025-06-18";

struct LiveMcpTransport {
    binary_path: PathBuf,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    motion_sessions: std::collections::VecDeque<String>,
}

static GLOBAL_CUA_MCP: OnceLock<Mutex<Option<LiveMcpTransport>>> = OnceLock::new();

fn transport_slot() -> &'static Mutex<Option<LiveMcpTransport>> {
    GLOBAL_CUA_MCP.get_or_init(|| Mutex::new(None))
}

async fn write_jsonrpc_line(stdin: &mut ChildStdin, msg: &Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(msg).map_err(|e| format!("序列化 MCP 消息失败：{e}"))?;
    bytes.push(b'\n');
    stdin
        .write_all(&bytes)
        .await
        .map_err(|e| format!("写入 cua-driver MCP 管道失败：{e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("刷新 cua-driver MCP 管道失败：{e}"))
}

enum RpcReply {
    Result(Value),
    Rejected(String),
}

async fn read_jsonrpc_response(
    stdout: &mut BufReader<ChildStdout>,
    stdin: &mut ChildStdin,
    expected_id: u64,
) -> Result<RpcReply, String> {
    for _ in 0..256 {
        let mut line = String::new();
        let n = stdout
            .read_line(&mut line)
            .await
            .map_err(|e| format!("读取 cua-driver MCP 输出失败：{e}"))?;
        if n == 0 {
            return Err("cua-driver MCP 进程已关闭标准输出".to_string());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if msg.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            continue;
        }
        // Respond to server-initiated ping/requests while waiting for our tool result.
        if let Some(method) = msg.get("method").and_then(Value::as_str) {
            if let Some(req_id) = msg.get("id") {
                let reply = if method == "ping" {
                    json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })
                } else {
                    json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": { "code": -32601, "message": "Method not supported by host client" }
                    })
                };
                let _ = write_jsonrpc_line(stdin, &reply).await;
            }
            continue;
        }
        if msg.get("id").and_then(Value::as_u64) != Some(expected_id) {
            continue;
        }
        if let Some(err) = msg.get("error") {
            let err_msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("MCP 工具返回错误");
            return Ok(RpcReply::Rejected(format!(
                "cua-driver MCP 错误：{err_msg}"
            )));
        }
        return msg
            .get_mut("result")
            .map(|v| RpcReply::Result(v.take()))
            .ok_or_else(|| "cua-driver MCP 响应缺少 result 字段".to_string());
    }
    Err("cua-driver MCP 连续通知过多，未收到目标请求响应".to_string())
}

async fn spawn_initialized_transport(bin: &Path) -> Result<LiveMcpTransport, String> {
    let _ = ensure_cua_daemon_running(bin).await;

    let mut child = tokio::process::Command::new(bin)
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("无法启动持久 cua-driver mcp 进程：{e}"))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法获取 cua-driver mcp stdin".to_string())?;
    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| "无法获取 cua-driver mcp stdout".to_string())?;
    let mut stdout = BufReader::new(stdout_pipe);

    let handshake = async {
        write_jsonrpc_line(
            &mut stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {
                        "name": "wise-computer-use-pool",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }
            }),
        )
        .await?;
        if let RpcReply::Rejected(error) = read_jsonrpc_response(&mut stdout, &mut stdin, 1).await?
        {
            return Err(error);
        }
        write_jsonrpc_line(
            &mut stdin,
            &json!({
                "jsonrpc": "2.0",
                "method": "notifications/initialized"
            }),
        )
        .await?;
        Ok::<(), String>(())
    };

    if let Err(err) = tokio::time::timeout(MCP_HANDSHAKE_TIMEOUT, handshake)
        .await
        .map_err(|_| "cua-driver mcp 握手超时".to_string())
        .and_then(|r| r)
    {
        let _ = child.kill().await;
        return Err(err);
    }

    Ok(LiveMcpTransport {
        binary_path: bin.to_path_buf(),
        child,
        stdin,
        stdout,
        next_id: 2,
        motion_sessions: Default::default(),
    })
}

/// Extracts structured JSON output from an MCP `tools/call` result envelope:
/// prefers `structuredContent`, otherwise parses the first `content[type="text"].text` JSON payload,
/// and surfaces `isError: true` cleanly as `Err(...)`.
pub fn unpack_mcp_tool_call_result(tool_name: &str, mut result: Value) -> Result<Value, String> {
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    // The driver marks a partial batch as an MCP error. Keep its exact committed
    // prefix and failed phase, otherwise a retry could repeat the first action.
    if is_error && tool_name == "run_steps" {
        if let Some(sc) = result.get_mut("structuredContent") {
            if sc.get("steps").is_some_and(Value::is_array) {
                sc["ok"] = json!(false);
                return Ok(sc.take());
            }
        }
    }
    if is_error {
        let msg = result
            .get("structuredContent")
            .and_then(|sc| {
                sc.get("error")
                    .or_else(|| sc.get("message"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| Some(sc.to_string()))
            })
            .or_else(|| {
                result
                    .get("content")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter().find_map(|item| {
                            item.get("text")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                        })
                    })
            })
            .unwrap_or_else(|| format!("cua-driver `{tool_name}` 返回未指明错误"));
        return Err(msg);
    }

    // Extract inline base64 image block if present (e.g. `zoom` or `get_window_state` screenshot)
    let inline_image = result
        .get_mut("content")
        .and_then(Value::as_array_mut)
        .and_then(|items| {
            items.iter_mut().find_map(|item| {
                if item.get("type")?.as_str()? != "image" {
                    return None;
                }
                match item.get_mut("data")?.take() {
                    Value::String(data) => Some(data),
                    _ => None,
                }
            })
        });

    if let Some(mut sc) = result
        .get_mut("structuredContent")
        .filter(|v| !v.is_null())
        .map(Value::take)
    {
        if let (Some(img), Some(obj)) = (inline_image, sc.as_object_mut()) {
            obj.entry("screenshot".to_string())
                .or_insert_with(|| Value::String(img));
        }
        return Ok(sc);
    }

    if let Some(arr) = result.get("content").and_then(Value::as_array) {
        if let Some(text) = arr.iter().find_map(|item| {
            if item.get("type").and_then(Value::as_str) == Some("text") {
                item.get("text").and_then(Value::as_str)
            } else {
                None
            }
        }) {
            let trimmed = text.trim();
            if let Ok(mut parsed) = serde_json::from_str::<Value>(trimmed) {
                if let (Some(img), Some(obj)) = (inline_image, parsed.as_object_mut()) {
                    obj.entry("screenshot".to_string())
                        .or_insert_with(|| Value::String(img));
                }
                return Ok(parsed);
            }
            if let Some(img) = inline_image {
                return Ok(json!({ "text": trimmed, "screenshot": img }));
            }
            return Ok(json!({ "text": trimmed }));
        }
    }

    if let Some(img) = inline_image {
        return Ok(json!({ "screenshot": img }));
    }
    Ok(result)
}

async fn invoke_on_live_transport(
    transport: &mut LiveMcpTransport,
    tool_name: &str,
    args: &Value,
    timeout: Duration,
) -> Result<RpcReply, String> {
    if let Ok(Some(_status)) = transport.child.try_wait() {
        return Err("持久 cua-driver mcp 子进程已退出".to_string());
    }
    let id = transport.next_id;
    transport.next_id = transport.next_id.wrapping_add(1).max(2);

    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": args
        }
    });

    let raw_result = tokio::time::timeout(timeout, async {
        write_jsonrpc_line(&mut transport.stdin, &req).await?;
        read_jsonrpc_response(&mut transport.stdout, &mut transport.stdin, id).await
    })
    .await
    .map_err(|_| {
        format!(
            "cua-driver `{tool_name}` 持久通道调用超时（>{}ms）",
            timeout.as_millis()
        )
    })??;

    Ok(raw_result)
}

#[derive(Debug)]
pub(super) enum McpFailure {
    // No requested action was sent, or a read-only request lost its pipe.
    Unavailable,
    Failed(String),
}

pub(super) fn replay_safe(tool: &str) -> bool {
    matches!(
        tool,
        "list_windows"
            | "list_apps"
            | "get_window_state"
            | "verify_state"
            | "zoom"
            | "clipboard_read"
            | "parse_visual_regions"
            | "get_browser_state"
    )
}

fn motion_profile(session: &str) -> Value {
    json!({
        "session": session, "style": "adaptive", "timing": "fixed",
        "glide_duration_ms": 105, "dwell_after_click_ms": 12,
        "effects": {"trail":"off", "glow":"off", "squish":"off"}
    })
}

async fn prepare_motion(
    live: &mut LiveMcpTransport,
    tool: &str,
    args: &Value,
) -> Result<(), String> {
    if !matches!(
        tool,
        "run_steps" | "click" | "run_script" | "invoke_menu" | "browser_click" | "browser_type"
    ) {
        return Ok(());
    }
    let Some(session) = args.get("session").and_then(Value::as_str) else {
        return Ok(());
    };
    if live.motion_sessions.iter().any(|s| s == session) {
        return Ok(());
    }
    // Only touch this Wise session. Older drivers can reject the optional tool.
    invoke_on_live_transport(
        live,
        "set_agent_cursor_motion",
        &motion_profile(session),
        Duration::from_millis(750),
    )
    .await?;
    if live.motion_sessions.len() >= 64 {
        live.motion_sessions.pop_front();
    }
    live.motion_sessions.push_back(session.to_owned());
    Ok(())
}

/// Keep a connection only after reading a complete reply. Cancellation during a
/// partial write/read drops the child instead of poisoning the next request.
pub(super) async fn call_cua_mcp_persistent(
    tool_name: &str,
    args: &Value,
    timeout: Duration,
) -> Result<Value, McpFailure> {
    let bin = resolve_cua_driver_executable_cached()
        .await
        .ok_or(McpFailure::Unavailable)?;
    dispatch(transport_slot(), &bin, tool_name, args, timeout).await
}

async fn dispatch(
    slot: &Mutex<Option<LiveMcpTransport>>,
    bin: &Path,
    tool_name: &str,
    args: &Value,
    timeout: Duration,
) -> Result<Value, McpFailure> {
    let mut guard = slot.lock().await;
    super::control::check().map_err(McpFailure::Failed)?;
    for attempt in 0..2 {
        let available = guard.as_mut().is_some_and(|live| {
            live.binary_path == bin && matches!(live.child.try_wait(), Ok(None))
        });
        let mut live = match guard.take() {
            Some(live) if available => live,
            _ => spawn_initialized_transport(bin)
                .await
                .map_err(|_| McpFailure::Unavailable)?,
        };
        if prepare_motion(&mut live, tool_name, args).await.is_err() {
            return Err(McpFailure::Unavailable);
        }
        if let Err(error) = super::control::check() {
            *guard = Some(live);
            return Err(McpFailure::Failed(error));
        }
        match invoke_on_live_transport(&mut live, tool_name, args, timeout).await {
            Ok(RpcReply::Result(raw)) => {
                *guard = Some(live);
                drop(guard);
                return unpack_mcp_tool_call_result(tool_name, raw).map_err(McpFailure::Failed);
            }
            Ok(RpcReply::Rejected(err)) => {
                *guard = Some(live);
                return Err(McpFailure::Failed(err));
            }
            Err(err) if !replay_safe(tool_name) => {
                return Err(McpFailure::Failed(format!(
                    "[ACTION_OUTCOME_UNKNOWN] {err}。操作可能已生效，请先核对窗口状态，勿重复执行。"
                )));
            }
            Err(err) if err.contains("超时") => return Err(McpFailure::Failed(err)),
            Err(_) if attempt == 0 => continue,
            Err(_) => return Err(McpFailure::Unavailable),
        }
    }
    unreachable!()
}

/// Pre-warms the persistent `cua-driver mcp` stdio pipe in the background so the first desktop
/// action pays ~1-2ms IPC instead of child-process spawn + JSON-RPC handshake latency.
pub async fn warm_cua_mcp_persistent() -> Result<(), String> {
    let bin = resolve_cua_driver_executable_cached()
        .await
        .ok_or_else(|| "未检测到 cua-driver，无法预热持久管道。".to_string())?;

    let mut guard = transport_slot().lock().await;
    let already_warm = match guard.as_mut() {
        Some(existing) => {
            existing.binary_path == bin && matches!(existing.child.try_wait(), Ok(None))
        }
        None => false,
    };
    if already_warm {
        return Ok(());
    }
    if let Some(mut old) = guard.take() {
        let _ = old.child.kill().await;
    }
    *guard = Some(spawn_initialized_transport(&bin).await?);
    Ok(())
}

/// Cleanly terminates the persistent `cua-driver mcp` child process on gateway stop or app exit.
pub async fn shutdown_cua_mcp_persistent() {
    if let Some(slot) = GLOBAL_CUA_MCP.get() {
        let mut guard = slot.lock().await;
        if let Some(mut live) = guard.take() {
            drop(live.stdin);
            if tokio::time::timeout(Duration::from_millis(250), live.child.wait())
                .await
                .is_err()
            {
                let _ = live.child.kill().await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unpacks_structured_content_and_attaches_inline_screenshot() {
        let raw = json!({
            "structuredContent": {
                "snapshot_id": "s0000001a",
                "width": 800,
                "height": 600
            },
            "content": [
                { "type": "text", "text": "Window state" },
                { "type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png" }
            ],
            "isError": false
        });
        let unpacked = unpack_mcp_tool_call_result("get_window_state", raw).unwrap();
        assert_eq!(unpacked["snapshot_id"], "s0000001a");
        assert_eq!(unpacked["screenshot"], "iVBORw0KGgo=");
    }

    #[test]
    fn unpacks_is_error_envelope_into_err_string() {
        let raw = json!({
            "content": [{ "type": "text", "text": "window_id_not_found: 9999" }],
            "isError": true
        });
        let err = unpack_mcp_tool_call_result("get_window_state", raw).unwrap_err();
        assert!(err.contains("window_id_not_found"));
    }

    #[test]
    fn reconnect_replay_is_allowlisted_for_reads_only() {
        for tool in [
            "click",
            "run_steps",
            "type_text",
            "run_script",
            "clipboard_write",
            "browser_navigate",
            "unknown",
        ] {
            assert!(!replay_safe(tool));
        }
        assert!(replay_safe("get_window_state"));
        assert!(replay_safe("list_windows"));
    }

    #[tokio::test]
    async fn pause_while_waiting_for_transport_never_falls_back_to_cli() {
        let gate = crate::computer_use::control::Control::default();
        let slot = Mutex::new(None);
        let held = slot.lock().await;
        let args = json!({"steps":[]});
        let job = gate.run(dispatch(
            &slot, Path::new("nonexistent-test-driver"), "run_steps", &args, Duration::from_secs(1)
        ));
        tokio::pin!(job);
        tokio::select! {
            biased;
            _ = &mut job => panic!("transport should be locked"),
            _ = tokio::task::yield_now() => (),
        }
        gate.pause(true);
        gate.pause(false);
        drop(held);
        assert!(matches!(job.await, Ok(Err(McpFailure::Failed(msg))) if msg.contains("COMPUTER_USE_PAUSED")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn lost_reply_after_write_is_not_replayed_or_sent_to_cli() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("calls");
        let bin = Path::new("/bin/sh");
        let mut child = tokio::process::Command::new(bin)
            .args([
                "-c",
                r#"IFS= read -r line && printf '%s' "$line" > "$1""#,
                "fixture",
            ])
            .arg(&log)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let slot = Mutex::new(Some(LiveMcpTransport {
            binary_path: bin.to_owned(),
            stdin: child.stdin.take().unwrap(),
            stdout: BufReader::new(child.stdout.take().unwrap()),
            child,
            next_id: 2,
            motion_sessions: Default::default(),
        }));
        let result = dispatch(
            &slot,
            bin,
            "run_steps",
            &json!({"steps":[]}),
            Duration::from_secs(2),
        )
        .await;
        assert!(
            matches!(result, Err(McpFailure::Failed(ref msg)) if msg.contains("ACTION_OUTCOME_UNKNOWN"))
        );
        let sent: Value = serde_json::from_slice(&std::fs::read(log).unwrap()).unwrap();
        assert_eq!(sent["params"]["name"], "run_steps");
        assert!(slot.lock().await.is_none());
    }
}
