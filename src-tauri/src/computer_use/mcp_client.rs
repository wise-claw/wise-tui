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

async fn read_jsonrpc_response(
    stdout: &mut BufReader<ChildStdout>,
    stdin: &mut ChildStdin,
    expected_id: u64,
) -> Result<Value, String> {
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
        let msg: Value = match serde_json::from_str(trimmed) {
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
            return Err(format!("cua-driver MCP 错误：{err_msg}"));
        }
        return msg
            .get("result")
            .cloned()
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
        let _init_res = read_jsonrpc_response(&mut stdout, &mut stdin, 1).await?;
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
    })
}

/// Extracts structured JSON output from an MCP `tools/call` result envelope:
/// prefers `structuredContent`, otherwise parses the first `content[type="text"].text` JSON payload,
/// and surfaces `isError: true` cleanly as `Err(...)`.
pub fn unpack_mcp_tool_call_result(tool_name: &str, result: Value) -> Result<Value, String> {
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);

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
        .get("content")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().find_map(|item| {
                if item.get("type").and_then(Value::as_str) == Some("image") {
                    item.get("data")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                } else {
                    None
                }
            })
        });

    if let Some(mut sc) = result.get("structuredContent").cloned() {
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
) -> Result<Value, String> {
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
    .map_err(|_| format!("cua-driver `{tool_name}` 持久通道调用超时（>{}s）", timeout.as_secs()))??;

    unpack_mcp_tool_call_result(tool_name, raw_result)
}

/// Calls a `cua-driver` MCP tool over the persistent warm stdio connection,
/// automatically reconnecting once if the transport pipe closed or binary path changed.
pub async fn call_cua_mcp_persistent(
    tool_name: &str,
    args: &Value,
    timeout: Duration,
) -> Result<Value, String> {
    let bin = resolve_cua_driver_executable_cached()
        .await
        .ok_or_else(|| "未检测到 cua-driver，请先在桌面控制设置中完成安装。".to_string())?;

    let mut guard = transport_slot().lock().await;

    let needs_spawn = match guard.as_mut() {
        None => true,
        Some(existing) => {
            existing.binary_path != bin || matches!(existing.child.try_wait(), Ok(Some(_)))
        }
    };

    if needs_spawn {
        if let Some(mut old) = guard.take() {
            let _ = old.child.kill().await;
        }
        *guard = Some(spawn_initialized_transport(&bin).await?);
    }

    let first_attempt = {
        let live = guard.as_mut().expect("initialized transport");
        invoke_on_live_transport(live, tool_name, args, timeout).await
    };

    match first_attempt {
        Ok(val) => Ok(val),
        Err(err) => {
            // If pipe broke or process exited mid-call, respawn once and retry idempotent/safe recovery.
            let broken_pipe = err.contains("管道")
                || err.contains("已关闭")
                || err.contains("已退出")
                || err.contains("读取 cua-driver MCP 输出失败");
            if !broken_pipe {
                return Err(err);
            }
            if let Some(mut old) = guard.take() {
                let _ = old.child.kill().await;
            }
            let mut fresh = spawn_initialized_transport(&bin).await?;
            let retry_res = invoke_on_live_transport(&mut fresh, tool_name, args, timeout).await;
            if retry_res.is_ok() {
                *guard = Some(fresh);
            } else {
                let _ = fresh.child.kill().await;
            }
            retry_res
        }
    }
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
}
