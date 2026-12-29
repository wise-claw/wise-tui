//! Full-duplex multiplexed persistent `cua-driver mcp` JSON-RPC 2.0 stdio transport.
//!
//! Features:
//! - Eliminates per-call OS process fork/exec overhead (~40-80ms -> ~1-2ms pipe I/O)
//! - Multiplexes concurrent read-only requests over one warm pipe without head-of-line blocking
//! - Isolates read-only timeouts & cancellations without tearing down the warm connection
//! - Captures a bounded 4KB stderr ring buffer for clear crash diagnostics
//! - Preserves connection-scoped driver state (`zoom`, `get_browser_state`, `since:"latest"`)
//! - Strictly preserves no-replay semantics for mutating actions whose reply is lost

use crate::cua_driver::{ensure_cua_daemon_running, resolve_cua_driver_executable_cached};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::{mpsc, oneshot, Mutex};

const MCP_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(8);
const PROTOCOL_VERSION: &str = "2025-06-18";
const MAX_STDERR_TAIL_BYTES: usize = 4096;
const MAX_CONSECUTIVE_TIMEOUTS: usize = 3;
const WRITER_QUEUE_CAPACITY: usize = 64;

enum RpcReply {
    Result(Value),
    Rejected(String),
    TransportLost(String),
}

struct PendingGuard {
    id: u64,
    pending: Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<RpcReply>>>>,
    disarmed: bool,
}

impl PendingGuard {
    fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            let mut map = self.pending.lock().unwrap_or_else(|p| p.into_inner());
            map.remove(&self.id);
        }
    }
}

struct MultiplexedTransport {
    binary_path: PathBuf,
    next_id: AtomicU64,
    alive: AtomicBool,
    consecutive_timeouts: AtomicUsize,
    in_flight: AtomicU64,
    tx: mpsc::Sender<Vec<u8>>,
    pending: Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<RpcReply>>>>,
    motion_sessions: std::sync::Mutex<VecDeque<String>>,
    stderr_tail: Arc<std::sync::Mutex<VecDeque<u8>>>,
    child: Mutex<Option<Child>>,
}

impl MultiplexedTransport {
    fn from_child(binary_path: PathBuf, mut child: Child) -> Result<Arc<Self>, String> {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法获取 cua-driver mcp stdin".to_string())?;
        let stdout_pipe = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取 cua-driver mcp stdout".to_string())?;
        let stderr_pipe = child.stderr.take();

        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(WRITER_QUEUE_CAPACITY);
        let pending: Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<RpcReply>>>> =
            Arc::new(std::sync::Mutex::new(HashMap::new()));
        let stderr_tail: Arc<std::sync::Mutex<VecDeque<u8>>> =
            Arc::new(std::sync::Mutex::new(VecDeque::with_capacity(MAX_STDERR_TAIL_BYTES)));

        let transport = Arc::new(Self {
            binary_path,
            next_id: AtomicU64::new(2),
            alive: AtomicBool::new(true),
            consecutive_timeouts: AtomicUsize::new(0),
            in_flight: AtomicU64::new(0),
            tx: tx.clone(),
            pending: pending.clone(),
            motion_sessions: std::sync::Mutex::new(VecDeque::new()),
            stderr_tail: stderr_tail.clone(),
            child: Mutex::new(Some(child)),
        });

        // Dedicated stderr reader keeps a bounded tail for crash diagnostics.
        if let Some(mut stderr) = stderr_pipe {
            let tail = stderr_tail.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                while let Ok(n) = stderr.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let mut guard = tail.lock().unwrap_or_else(|p| p.into_inner());
                    for &b in &buf[..n] {
                        if guard.len() >= MAX_STDERR_TAIL_BYTES {
                            guard.pop_front();
                        }
                        guard.push_back(b);
                    }
                }
            });
        }

        // Dedicated writer task serializes framed JSON-RPC lines without blocking callers.
        let writer_alive = Arc::downgrade(&transport);
        tokio::spawn(async move {
            while let Some(bytes) = rx.recv().await {
                if stdin.write_all(&bytes).await.is_err() || stdin.flush().await.is_err() {
                    if let Some(t) = writer_alive.upgrade() {
                        t.mark_dead("cua-driver MCP stdin 写入中断");
                    }
                    break;
                }
            }
        });

        // Dedicated stdout reader task routes replies by `id` and handles server pings.
        let reader_weak = Arc::downgrade(&transport);
        let reader_tx = tx;
        let reader_pending = pending;
        tokio::spawn(async move {
            let mut stdout = BufReader::new(stdout_pipe);
            let mut line = String::new();
            loop {
                line.clear();
                match stdout.read_line(&mut line).await {
                    Ok(0) => {
                        if let Some(t) = reader_weak.upgrade() {
                            t.mark_dead("cua-driver MCP 进程已关闭标准输出");
                        } else {
                            drain_pending(&reader_pending, "cua-driver MCP 进程已关闭标准输出");
                        }
                        break;
                    }
                    Ok(_) => {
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
                        // Reply to server-initiated ping/requests immediately without blocking callers.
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
                                if let Ok(mut encoded) = serde_json::to_vec(&reply) {
                                    encoded.push(b'\n');
                                    let _ = reader_tx.try_send(encoded);
                                }
                            }
                            continue;
                        }
                        let Some(id) = msg.get("id").and_then(Value::as_u64) else {
                            continue;
                        };
                        let sender = {
                            let mut map = reader_pending.lock().unwrap_or_else(|p| p.into_inner());
                            map.remove(&id)
                        };
                        let Some(sender) = sender else {
                            continue;
                        };
                        let reply = if let Some(err) = msg.get("error") {
                            let err_msg = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("MCP 工具返回错误");
                            RpcReply::Rejected(format!("cua-driver MCP 错误：{err_msg}"))
                        } else if let Some(res) = msg.get_mut("result").map(Value::take) {
                            RpcReply::Result(res)
                        } else {
                            RpcReply::Rejected("cua-driver MCP 响应缺少 result 字段".to_string())
                        };
                        let _ = sender.send(reply);
                    }
                    Err(err) => {
                        let reason = format!("读取 cua-driver MCP 输出失败：{err}");
                        if let Some(t) = reader_weak.upgrade() {
                            t.mark_dead(&reason);
                        } else {
                            drain_pending(&reader_pending, &reason);
                        }
                        break;
                    }
                }
            }
        });

        Ok(transport)
    }

    fn stderr_snippet(&self) -> String {
        let guard = self.stderr_tail.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_empty() {
            return String::new();
        }
        let bytes: Vec<u8> = guard.iter().copied().collect();
        String::from_utf8_lossy(&bytes)
            .lines()
            .filter(|line| !line.contains("content-free product telemetry"))
            .collect::<Vec<_>>()
            .join(" | ")
            .trim()
            .chars()
            .take(360)
            .collect()
    }

    fn mark_dead(&self, base_reason: &str) {
        self.alive.store(false, Ordering::SeqCst);
        let snippet = self.stderr_snippet();
        let reason = if snippet.is_empty() {
            base_reason.to_string()
        } else {
            format!("{base_reason}（stderr: {snippet}）")
        };
        drain_pending(&self.pending, &reason);
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    async fn kill(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let child_opt = { self.child.lock().await.take() };
        if let Some(mut child) = child_opt {
            if tokio::time::timeout(Duration::from_millis(250), child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
            }
        }
        drain_pending(&self.pending, "cua-driver MCP 传输已关闭");
    }

    fn send_notification(&self, method: &str) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "method": method
        }))
        .map_err(|e| format!("序列化 MCP 通知失败：{e}"))?;
        bytes.push(b'\n');
        self.tx
            .try_send(bytes)
            .map_err(|_| "cua-driver MCP 写入队列已满或已关闭".to_string())
    }

    async fn request_raw(
        &self,
        id: u64,
        msg: Value,
        timeout: Duration,
    ) -> Result<RpcReply, RequestError> {
        if !self.is_alive() {
            return Err(RequestError::NotSent("持久 cua-driver mcp 子进程已退出".to_string()));
        }
        let mut bytes = serde_json::to_vec(&msg)
            .map_err(|e| RequestError::NotSent(format!("序列化 MCP 消息失败：{e}")))?;
        bytes.push(b'\n');

        let (reply_tx, reply_rx) = oneshot::channel();
        {
            let mut map = self.pending.lock().unwrap_or_else(|p| p.into_inner());
            map.insert(id, reply_tx);
        }
        let mut guard = PendingGuard {
            id,
            pending: self.pending.clone(),
            disarmed: false,
        };

        if self.tx.send(bytes).await.is_err() {
            self.mark_dead("写入 cua-driver MCP 管道失败");
            return Err(RequestError::NotSent("写入 cua-driver MCP 管道失败".to_string()));
        }

        let active = self.in_flight.fetch_add(1, Ordering::Relaxed) + 1;
        super::metrics().record_concurrent_peak(active);
        struct InFlightGuard<'a>(&'a AtomicU64);
        impl Drop for InFlightGuard<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::Relaxed);
            }
        }
        let _inflight = InFlightGuard(&self.in_flight);

        match tokio::time::timeout(timeout, reply_rx).await {
            Ok(Ok(reply)) => {
                guard.disarm();
                self.consecutive_timeouts.store(0, Ordering::Relaxed);
                Ok(reply)
            }
            Ok(Err(_)) => {
                guard.disarm();
                let snippet = self.stderr_snippet();
                let reason = if snippet.is_empty() {
                    "cua-driver MCP 进程在等待响应期间退出".to_string()
                } else {
                    format!("cua-driver MCP 进程在等待响应期间退出（stderr: {snippet}）")
                };
                Err(RequestError::LostAfterSend(reason))
            }
            Err(_) => {
                let count = self.consecutive_timeouts.fetch_add(1, Ordering::Relaxed) + 1;
                if count >= MAX_CONSECUTIVE_TIMEOUTS {
                    self.mark_dead("cua-driver MCP 连续超时达到上限");
                }
                Err(RequestError::TimedOutAfterSend(format!(
                    "持久通道调用超时（>{}ms）",
                    timeout.as_millis()
                )))
            }
        }
    }

    async fn call_tool(
        &self,
        tool_name: &str,
        args: &Value,
        timeout: Duration,
    ) -> Result<RpcReply, RequestError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).max(2);
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": args
            }
        });
        self.request_raw(id, req, timeout).await
    }

    fn has_motion_session(&self, session: &str) -> bool {
        let guard = self.motion_sessions.lock().unwrap_or_else(|p| p.into_inner());
        guard.iter().any(|s| s == session)
    }

    fn mark_motion_session(&self, session: &str) {
        let mut guard = self.motion_sessions.lock().unwrap_or_else(|p| p.into_inner());
        if guard.iter().any(|s| s == session) {
            return;
        }
        if guard.len() >= 64 {
            guard.pop_front();
        }
        guard.push_back(session.to_owned());
    }
}

enum RequestError {
    NotSent(String),
    LostAfterSend(String),
    TimedOutAfterSend(String),
}

fn drain_pending(
    pending: &std::sync::Mutex<HashMap<u64, oneshot::Sender<RpcReply>>>,
    reason: &str,
) {
    let drained: Vec<_> = {
        let mut map = pending.lock().unwrap_or_else(|p| p.into_inner());
        map.drain().collect()
    };
    for (_, tx) in drained {
        let _ = tx.send(RpcReply::TransportLost(reason.to_string()));
    }
}

static GLOBAL_CUA_MCP: OnceLock<Mutex<Option<Arc<MultiplexedTransport>>>> = OnceLock::new();

fn transport_slot() -> &'static Mutex<Option<Arc<MultiplexedTransport>>> {
    GLOBAL_CUA_MCP.get_or_init(|| Mutex::new(None))
}

async fn spawn_initialized_transport(bin: &Path) -> Result<Arc<MultiplexedTransport>, String> {
    let _ = ensure_cua_daemon_running(bin).await;

    let child = tokio::process::Command::new(bin)
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("无法启动持久 cua-driver mcp 进程：{e}"))?;

    let transport = MultiplexedTransport::from_child(bin.to_path_buf(), child)?;

    let handshake = async {
        match transport
            .request_raw(
                1,
                json!({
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
                MCP_HANDSHAKE_TIMEOUT,
            )
            .await
        {
            Ok(RpcReply::Result(_)) => {}
            Ok(RpcReply::Rejected(err)) | Ok(RpcReply::TransportLost(err)) => return Err(err),
            Err(RequestError::NotSent(err))
            | Err(RequestError::LostAfterSend(err))
            | Err(RequestError::TimedOutAfterSend(err)) => return Err(err),
        }
        transport.send_notification("notifications/initialized")?;
        Ok::<(), String>(())
    };

    if let Err(err) = handshake.await {
        transport.kill().await;
        return Err(err);
    }

    Ok(transport)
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
        "glide_duration_ms": 45, "dwell_after_click_ms": 0,
        "effects": {"trail":"off", "glow":"off", "squish":"off"}
    })
}

async fn prepare_motion(live: &MultiplexedTransport, tool: &str, args: &Value) {
    if !matches!(
        tool,
        "run_steps" | "click" | "run_script" | "invoke_menu" | "browser_click" | "browser_type"
    ) {
        return;
    }
    let Some(session) = args.get("session").and_then(Value::as_str) else {
        return;
    };
    if live.has_motion_session(session) {
        return;
    }
    // Optional optimization only: never tear down the warm pipe if an older
    // driver rejects or times out on `set_agent_cursor_motion`.
    let _ = live
        .call_tool(
            "set_agent_cursor_motion",
            &motion_profile(session),
            Duration::from_millis(750),
        )
        .await;
    live.mark_motion_session(session);
}

async fn acquire_transport(
    slot: &Mutex<Option<Arc<MultiplexedTransport>>>,
    bin: &Path,
) -> Result<Arc<MultiplexedTransport>, McpFailure> {
    let mut guard = slot.lock().await;
    super::control::check().map_err(McpFailure::Failed)?;
    if let Some(existing) = guard.as_ref() {
        if existing.binary_path == bin && existing.is_alive() {
            return Ok(Arc::clone(existing));
        }
    }
    if let Some(old) = guard.take() {
        super::metrics().mcp_reconnects.fetch_add(1, Ordering::Relaxed);
        tokio::spawn(async move {
            old.kill().await;
        });
    }
    let fresh = spawn_initialized_transport(bin)
        .await
        .map_err(|_| McpFailure::Unavailable)?;
    *guard = Some(Arc::clone(&fresh));
    Ok(fresh)
}

async fn invalidate_transport(
    slot: &Mutex<Option<Arc<MultiplexedTransport>>>,
    dead: &Arc<MultiplexedTransport>,
) {
    let mut guard = slot.lock().await;
    if guard
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, dead))
    {
        guard.take();
    }
    drop(guard);
    dead.kill().await;
}

/// Calls a `cua-driver` tool over the shared full-duplex multiplexed MCP stdio pipe.
/// Concurrent read-only requests share the pipe without head-of-line blocking, while
/// non-`replay_safe` mutating actions preserve strict no-replay semantics on lost replies.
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
    slot: &Mutex<Option<Arc<MultiplexedTransport>>>,
    bin: &Path,
    tool_name: &str,
    args: &Value,
    timeout: Duration,
) -> Result<Value, McpFailure> {
    super::metrics().mcp_calls.fetch_add(1, Ordering::Relaxed);
    super::control::check().map_err(McpFailure::Failed)?;

    for attempt in 0..2 {
        let live = acquire_transport(slot, bin).await?;
        prepare_motion(&live, tool_name, args).await;
        super::control::check().map_err(McpFailure::Failed)?;

        match live.call_tool(tool_name, args, timeout).await {
            Ok(RpcReply::Result(raw)) => {
                return unpack_mcp_tool_call_result(tool_name, raw).map_err(McpFailure::Failed);
            }
            Ok(RpcReply::Rejected(err)) => {
                return Err(McpFailure::Failed(err));
            }
            Ok(RpcReply::TransportLost(err)) => {
                invalidate_transport(slot, &live).await;
                if !replay_safe(tool_name) {
                    return Err(McpFailure::Failed(format!(
                        "[ACTION_OUTCOME_UNKNOWN] {err}。操作可能已生效，请先核对窗口状态，勿重复执行。"
                    )));
                }
                if attempt == 0 {
                    continue;
                }
                return Err(McpFailure::Unavailable);
            }
            Err(RequestError::NotSent(_)) => {
                invalidate_transport(slot, &live).await;
                if attempt == 0 {
                    continue;
                }
                return Err(McpFailure::Unavailable);
            }
            Err(RequestError::LostAfterSend(err)) => {
                invalidate_transport(slot, &live).await;
                if !replay_safe(tool_name) {
                    return Err(McpFailure::Failed(format!(
                        "[ACTION_OUTCOME_UNKNOWN] {err}。操作可能已生效，请先核对窗口状态，勿重复执行。"
                    )));
                }
                if attempt == 0 {
                    continue;
                }
                return Err(McpFailure::Unavailable);
            }
            Err(RequestError::TimedOutAfterSend(err)) => {
                if !replay_safe(tool_name) {
                    if !live.is_alive() {
                        invalidate_transport(slot, &live).await;
                    }
                    return Err(McpFailure::Failed(format!(
                        "[ACTION_OUTCOME_UNKNOWN] cua-driver `{tool_name}` {err}。操作可能已生效，请先核对窗口状态，勿重复执行。"
                    )));
                }
                // Read-only timeout isolation: keep the warm pipe alive unless circuit breaker tripped.
                super::metrics()
                    .mcp_timeout_recoveries
                    .fetch_add(1, Ordering::Relaxed);
                if !live.is_alive() {
                    invalidate_transport(slot, &live).await;
                }
                return Err(McpFailure::Failed(format!(
                    "cua-driver `{tool_name}` {err}"
                )));
            }
        }
    }
    Err(McpFailure::Unavailable)
}

/// Pre-warms the persistent `cua-driver mcp` stdio pipe in the background so the first desktop
/// action pays ~1-2ms IPC instead of child-process spawn + JSON-RPC handshake latency.
pub async fn warm_cua_mcp_persistent() -> Result<(), String> {
    let bin = resolve_cua_driver_executable_cached()
        .await
        .ok_or_else(|| "未检测到 cua-driver，无法预热持久管道。".to_string())?;

    let mut guard = transport_slot().lock().await;
    if let Some(existing) = guard.as_ref() {
        if existing.binary_path == bin && existing.is_alive() {
            return Ok(());
        }
    }
    if let Some(old) = guard.take() {
        old.kill().await;
    }
    *guard = Some(spawn_initialized_transport(&bin).await?);
    Ok(())
}

/// Cleanly terminates the persistent `cua-driver mcp` child process on gateway stop or app exit.
pub async fn shutdown_cua_mcp_persistent() {
    if let Some(slot) = GLOBAL_CUA_MCP.get() {
        let taken = { slot.lock().await.take() };
        if let Some(live) = taken {
            live.kill().await;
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
            &slot,
            Path::new("nonexistent-test-driver"),
            "run_steps",
            &args,
            Duration::from_secs(1),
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
        assert!(
            matches!(job.await, Ok(Err(McpFailure::Failed(msg))) if msg.contains("COMPUTER_USE_PAUSED"))
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn lost_reply_after_write_is_not_replayed_or_sent_to_cli() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("calls");
        let bin = Path::new("/bin/sh");
        let child = tokio::process::Command::new(bin)
            .args([
                "-c",
                r#"IFS= read -r line && printf '%s' "$line" > "$1""#,
                "fixture",
            ])
            .arg(&log)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let live = MultiplexedTransport::from_child(bin.to_owned(), child).unwrap();
        let slot = Mutex::new(Some(live));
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

    #[cfg(unix)]
    #[tokio::test]
    async fn multiplexes_out_of_order_read_responses_on_one_child() {
        let bin = Path::new("/bin/sh");
        let script = r#"
IFS= read -r first
IFS= read -r second
id1=$(printf '%s' "$first" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
id2=$(printf '%s' "$second" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
printf '{"jsonrpc":"2.0","id":%s,"result":{"structuredContent":{"order":"second"}}}\n' "$id2"
printf '{"jsonrpc":"2.0","id":%s,"result":{"structuredContent":{"order":"first"}}}\n' "$id1"
sleep 0.2
"#;
        let child = tokio::process::Command::new(bin)
            .args(["-c", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let live = MultiplexedTransport::from_child(bin.to_owned(), child).unwrap();
        let slot = Mutex::new(Some(live.clone()));

        let a1 = json!({"tag":1});
        let a2 = json!({"tag":2});
        let (r1, r2) = tokio::join!(
            dispatch(&slot, bin, "list_windows", &a1, Duration::from_secs(3)),
            dispatch(&slot, bin, "list_apps", &a2, Duration::from_secs(3)),
        );
        let orders = [r1.unwrap()["order"].as_str().unwrap().to_owned(), r2.unwrap()["order"].as_str().unwrap().to_owned()];
        assert!(orders.contains(&"first".to_owned()) && orders.contains(&"second".to_owned()));
        assert!(live.is_alive());
        live.kill().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_only_timeout_keeps_warm_transport_alive() {
        let bin = Path::new("/bin/sh");
        let script = r#"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"slow":true'*)
      sleep 0.4
      ;;
    *)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"structuredContent":{"ok":true}}}\n' "$id"
      ;;
  esac
done
"#;
        let child = tokio::process::Command::new(bin)
            .args(["-c", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let live = MultiplexedTransport::from_child(bin.to_owned(), child).unwrap();
        let slot = Mutex::new(Some(live.clone()));

        let slow = dispatch(
            &slot,
            bin,
            "get_window_state",
            &json!({"slow":true}),
            Duration::from_millis(80),
        )
        .await;
        assert!(matches!(slow, Err(McpFailure::Failed(ref msg)) if msg.contains("超时")));
        assert!(live.is_alive(), "single read-only timeout must preserve warm pipe");

        let fast = dispatch(
            &slot,
            bin,
            "list_windows",
            &json!({"slow":false}),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(fast["ok"], true);
        live.kill().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejected_optional_motion_probe_keeps_warm_transport_alive() {
        let bin = Path::new("/bin/sh");
        let script = r#"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"set_agent_cursor_motion"'*)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"unsupported"}}\n' "$id"
      ;;
    *)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"structuredContent":{"clicked":true}}}\n' "$id"
      ;;
  esac
done
"#;
        let child = tokio::process::Command::new(bin)
            .args(["-c", script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let live = MultiplexedTransport::from_child(bin.to_owned(), child).unwrap();
        let slot = Mutex::new(Some(live.clone()));

        let res = dispatch(
            &slot,
            bin,
            "click",
            &json!({"session":"s1","x":10,"y":10}),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(res["clicked"], true);
        assert!(live.is_alive());
        assert!(live.has_motion_session("s1"));
        live.kill().await;
    }
}
