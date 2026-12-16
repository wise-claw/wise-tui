//! High-level session manager for the Codex App-Server JSON-RPC protocol.
//!
//! [`CodexRpcSession`] wraps [`CodexRpcTransport`] and provides a typed,
//! ergonomic API for the Phase 1 lifecycle:
//!
//! 1. `bootstrap` — spawn the subprocess, run the `initialize` handshake.
//! 2. `start_thread` / `resume_thread` — open or continue a conversation.
//! 3. `start_turn` / `interrupt_turn` — drive the conversation.
//! 4. `poll_notification` / `next_notification` — consume server events.
//! 5. `shutdown` — tear down the subprocess.

use anyhow::{anyhow, Context, Result};
use serde_json::Value;
use tokio::sync::{mpsc, watch};

use crate::codex_rpc_transport::{CodexRpcTransport, QueuedRpcEvent};
use crate::rpc_background_tasks::RpcBackgroundTasks;
use crate::codex_rpc_types::{
    parse_notification, parse_server_request, ApprovalDecision, ClientCapabilities, ClientInfo,
    CommandExecParams, CommandExecResponse, CommandExecResizeParams, CommandExecTerminateParams,
    CommandExecWriteParams, FsCopyParams, FsCreateDirectoryParams, FsGetMetadataParams,
    FsGetMetadataResponse, FsReadDirectoryParams, FsReadDirectoryResponse, FsReadFileParams,
    FsReadFileResponse, FsRemoveParams, FsUnwatchParams, FsWatchParams, FsWatchResponse,
    FsWriteFileParams, InitializeParams, InitializeResponse, McpElicitationResponse,
    McpOAuthLoginParams, McpOAuthLoginResponse, McpServerStatusInfo, McpServerStatusListResponse,
    McpToolCallParams, McpToolCallResponse, ReviewStartParams, ReviewStartResponse,
    ServerNotification, ServerRequest, SkillInfo, SkillsListParams, ThreadArchiveParams,
    ThreadDeleteParams, ThreadForkParams, ThreadGoal, ThreadGoalClearParams, ThreadGoalGetParams,
    ThreadGoalSetParams, ThreadListParams, ThreadListResponse, ThreadReadParams,
    ThreadResumeParams, ThreadStartParams, ThreadStartResponse, ThreadSummary,
    ThreadUnarchiveParams, TurnInterruptParams, TurnInputItem, TurnStartParams, TurnStartResponse,
    TurnSteerParams, parse_thread_goal,
};

/// A fully-initialized Codex App-Server session.
pub struct CodexRpcSession {
    transport: CodexRpcTransport,
    notification_rx: mpsc::Receiver<QueuedRpcEvent<ServerNotification>>,
    /// Receiver for typed server-initiated requests (approval prompts, etc.).
    server_request_rx: mpsc::Receiver<QueuedRpcEvent<ServerRequest>>,
    event_stop: watch::Sender<bool>,
    current_thread_id: Option<String>,
    current_turn_id: Option<String>,
    /// Effective model used for turn input shaping (vision vs path-only).
    active_model: Option<String>,
    initialized: bool,
    background_tasks: RpcBackgroundTasks,
}

impl Drop for CodexRpcSession {
    fn drop(&mut self) {
        self.event_stop.send_replace(true);
    }
}

pub(crate) enum CodexRpcSessionEvent {
    Notification(ServerNotification),
    ServerRequest(ServerRequest),
    Disconnected,
}

/// Owned by the event task, independently of the session's RPC/control mutex.
pub(crate) struct CodexRpcEvents {
    notifications: mpsc::Receiver<QueuedRpcEvent<ServerNotification>>,
    requests: mpsc::Receiver<QueuedRpcEvent<ServerRequest>>,
    stopped: watch::Receiver<bool>,
}

impl CodexRpcEvents {
    fn discard_queued(&mut self) {
        self.notifications.close();
        self.requests.close();
        while self.notifications.try_recv().is_ok() {}
        while self.requests.try_recv().is_ok() {}
    }

    pub(crate) async fn next(&mut self) -> CodexRpcSessionEvent {
        loop {
            if *self.stopped.borrow() {
                self.discard_queued();
                return CodexRpcSessionEvent::Disconnected;
            }
            tokio::select! {
                _ = self.stopped.changed() => {
                    self.discard_queued();
                    return CodexRpcSessionEvent::Disconnected;
                },
                notification = self.notifications.recv() => {
                    return notification.map(|event| CodexRpcSessionEvent::Notification(event.value))
                        .unwrap_or(CodexRpcSessionEvent::Disconnected);
                }
                // A closed approval stream must not spin or terminate live notifications.
                request = self.requests.recv(), if !self.requests.is_closed() || !self.requests.is_empty() => {
                    if let Some(request) = request {
                        return CodexRpcSessionEvent::ServerRequest(request.value);
                    }
                }
            }
        }
    }
}

fn poll_session_event(
    notifications: &mut mpsc::Receiver<QueuedRpcEvent<ServerNotification>>,
    requests: &mut mpsc::Receiver<QueuedRpcEvent<ServerRequest>>,
) -> Option<CodexRpcSessionEvent> {
    use mpsc::error::TryRecvError;
    match notifications.try_recv() {
        Ok(notification) => Some(CodexRpcSessionEvent::Notification(notification.value)),
        // Drain buffered notifications first, including a final turn/completed.
        // Empty is temporary; Disconnected must end the owner task.
        Err(TryRecvError::Disconnected) => Some(CodexRpcSessionEvent::Disconnected),
        Err(TryRecvError::Empty) => requests
            .try_recv()
            .ok()
            .map(|event| CodexRpcSessionEvent::ServerRequest(event.value)),
    }
}

#[allow(dead_code)]
impl CodexRpcSession {
    /// Bootstrap a new session:
    ///
    /// 1. Spawn `codex app-server --stdio`.
    /// 2. Send `initialize` request with client metadata.
    /// 3. Send `initialized` notification.
    /// 4. Start a forwarding task that converts raw `(method, params)` into
    ///    typed [`ServerNotification`] values.
    pub async fn bootstrap(
        binary_path: &str,
        spawn_env_overrides: Option<&(String, String)>,
        cwd: Option<&str>,
    ) -> Result<Self> {
        Self::bootstrap_with_trace(binary_path, spawn_env_overrides, cwd, None).await
    }

    pub(crate) async fn bootstrap_with_trace(
        binary_path: &str, spawn_env_overrides: Option<&(String, String)>, cwd: Option<&str>,
        trace: Option<crate::codex_rpc_disk::CodexRpcWireTrace>,
    ) -> Result<Self> {
        Self::bootstrap_with_home(binary_path,spawn_env_overrides,cwd,trace,None).await
    }

    pub(crate) async fn bootstrap_with_home(
        binary_path: &str, spawn_env_overrides: Option<&(String,String)>, cwd: Option<&str>,
        trace: Option<crate::codex_rpc_disk::CodexRpcWireTrace>, home: Option<&std::path::Path>,
    ) -> Result<Self> {
        let mut transport = CodexRpcTransport::spawn_with_trace_and_home(binary_path, &["--stdio"], spawn_env_overrides, cwd, trace,home).await?;

        // --- Initialize handshake ---
        let init_params = InitializeParams {
            client_info: ClientInfo {
                name: "wise".to_string(),
                version: "0.1.0".to_string(),
            },
            capabilities: Some(ClientCapabilities {
                experimental_api: Some(true),
            }),
        };
        let params_value = serde_json::to_value(&init_params)
            .context("Failed to serialize initialize params")?;

        let response = match transport
            .send_request("initialize", Some(params_value))
            .await
        {
            Ok(r) => r,
            Err(e) => {
                let _ = transport.shutdown().await;
                return Err(e).context("initialize request failed");
            }
        };

        // Validate the response shape (best-effort — log but don't fail on extra fields).
        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let _init_resp: InitializeResponse = serde_json::from_value(result.clone())
                    .unwrap_or_else(|_| {
                        InitializeResponse {
                            user_agent: None,
                            codex_home: None,
                            platform_family: None,
                            platform_os: None,
                        }
                    });
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => {
                let _ = transport.shutdown().await;
                return Err(anyhow!(
                    "initialize failed: [{}] {}",
                    error.code,
                    error.message
                ));
            }
            _ => {
                let _ = transport.shutdown().await;
                return Err(anyhow!("Unexpected response type for initialize"));
            }
        }

        // Send the `initialized` notification to complete the handshake.
        if let Err(e) = transport.send_notification("initialized", None).await {
            let _ = transport.shutdown().await;
            return Err(e).context("Failed to send initialized notification");
        }

        // --- Notification forwarding ---
        // Take the raw notification receiver from the transport and spawn a
        // forwarding task that converts (method, params) → ServerNotification.
        let raw_rx = transport.take_notification_rx();
        let (typed_tx, typed_rx) = mpsc::channel(256);
        let mut background_tasks = RpcBackgroundTasks::default();
        background_tasks.spawn(async move {
            let mut raw_rx = raw_rx;
            while let Some(event) = raw_rx.recv().await {
                let notification = event.map(|(method, params)| parse_notification(&method, params));
                if typed_tx.send(notification).await.is_err() {
                    break; // receiver dropped
                }
            }
        });

        // --- Server-request forwarding ---
        // Take the raw server-request receiver from the transport and spawn a
        // forwarding task that converts (id, method, params) → ServerRequest.
        let raw_srv_rx = transport.take_server_request_rx();
        let (srv_tx, srv_rx) = mpsc::channel(128);
        background_tasks.spawn(async move {
            let mut raw_srv_rx = raw_srv_rx;
            while let Some(event) = raw_srv_rx.recv().await {
                let request = event.map(|(id, method, params)| parse_server_request(id, &method, params));
                if srv_tx.send(request).await.is_err() {
                    break; // receiver dropped
                }
            }
        });

        Ok(Self {
            transport,
            notification_rx: typed_rx,
            server_request_rx: srv_rx,
            event_stop: watch::channel(false).0,
            current_thread_id: None,
            current_turn_id: None,
            active_model: None,
            initialized: true,
            background_tasks,
        })
    }

    /// Record the effective model for subsequent turn input shaping.
    pub fn set_active_model(&mut self, model: Option<&str>) {
        self.active_model = model
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
    }

    pub fn active_model(&self) -> Option<&str> {
        self.active_model.as_deref()
    }

    /// The current thread id, if any.
    pub fn current_thread_id(&self) -> Option<&str> {
        self.current_thread_id.as_deref()
    }

    /// Start a new thread and return its id.
    pub async fn start_thread(
        &mut self,
        cwd: Option<&str>,
        model: Option<&str>,
        config: Option<std::collections::HashMap<String, serde_json::Value>>,
    ) -> Result<String> {
        self.set_active_model(model);
        let params = ThreadStartParams {
            model: model.map(str::to_string),
            cwd: cwd.map(str::to_string),
            config,
        };
        let mut params_value = serde_json::to_value(&params).context("Failed to serialize thread/start params")?;
        if let Some(instructions)=params_value["config"].as_object_mut().and_then(|config|config.remove("developer_instructions")) { params_value["developerInstructions"]=instructions; }

        let response = self
            .transport
            .send_request("thread/start", Some(params_value))
            .await
            .context("thread/start request failed")?;

        let thread_id = match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let thread_resp: ThreadStartResponse = serde_json::from_value(result.clone())
                    .with_context(|| {
                        format!(
                            "Failed to parse thread/start response: {}",
                            truncate_json_for_error(result)
                        )
                    })?;
                if let Some(model) = thread_resp.model.as_deref() {
                    self.set_active_model(Some(model));
                }
                thread_resp.thread.id
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => {
                return Err(anyhow!(
                    "thread/start failed: [{}] {}",
                    error.code,
                    error.message
                ));
            }
            _ => return Err(anyhow!("Unexpected response type for thread/start")),
        };

        self.current_thread_id = Some(thread_id.clone());
        Ok(thread_id)
    }

    pub(crate) async fn read_configuration(&mut self,cwd:&str)->Result<Value> {
        let response=self.transport.send_request("config/read",Some(serde_json::json!({"cwd":cwd,"includeLayers":false}))).await?;
        match response {
            crate::codex_rpc_transport::JsonRpcMessage::Response {result,..} => result.get("config").cloned().ok_or_else(||anyhow!("Codex config/read 未返回配置，无法核对隔离")),
            _=>Err(anyhow!("Codex 不支持 config/read，无法核对 MCP 隔离")),
        }
    }

    /// Resume an existing thread by id.
    pub async fn resume_thread(
        &mut self,
        thread_id: &str,
        cwd: Option<&str>,
        model: Option<&str>,
        config: Option<std::collections::HashMap<String, serde_json::Value>>,
    ) -> Result<()> {
        let params = ThreadResumeParams {
            thread_id: thread_id.to_string(),
            exclude_turns: true,
            model: model.map(str::to_string),
            cwd: cwd.map(str::to_string),
            config,
        };
        let mut params_value = serde_json::to_value(&params).context("Failed to serialize thread/resume params")?;
        if let Some(instructions)=params_value["config"].as_object_mut().and_then(|config|config.remove("developer_instructions")) { params_value["developerInstructions"]=instructions; }

        let response = self
            .transport
            .send_request("thread/resume", Some(params_value))
            .await
            .context("thread/resume request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                // Prefer the id returned by the server when present.
                if let Ok(parsed) =
                    serde_json::from_value::<crate::codex_rpc_types::ThreadResumeResponse>(
                        result.clone(),
                    )
                {
                    self.set_active_model(parsed.model.as_deref().or(model));
                    self.current_thread_id = Some(parsed.thread.id);
                } else {
                    self.set_active_model(model);
                    self.current_thread_id = Some(thread_id.to_string());
                }
                Ok(())
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/resume failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/resume")),
        }
    }

    /// Start a new turn from Wise Composer outbound text.
    ///
    /// Vision models: `附图：@/abs/path` → inline `image` / `localImage`.
    /// Non-vision models: keep path text only (avoids `[Unsupported Image]`).
    ///
    /// `effort` maps to app-server `turn/start.effort` (ChatGPT-style reasoning intensity).
    pub async fn start_turn(
        &mut self,
        input: &str,
        effort: Option<&str>,
    ) -> Result<String> {
        // Preserve user input; Codex owns its instructions and execution strategy.
        let items = crate::codex_rpc_types::build_turn_input_items_from_composer_prompt_for_model(
            input, self.active_model.as_deref(),
        );
        self.start_turn_with_items(items, effort).await
    }

    /// Start a new turn with pre-built app-server input items.
    pub async fn start_turn_with_items(
        &mut self,
        input: Vec<TurnInputItem>,
        effort: Option<&str>,
    ) -> Result<String> {
        let thread_id = self
            .current_thread_id
            .clone()
            .ok_or_else(|| anyhow!("No active thread — call start_thread or resume_thread first"))?;

        if input.is_empty() {
            return Err(anyhow!("turn/start requires at least one input item"));
        }

        let summary: Vec<&'static str> = input
            .iter()
            .map(|item| match item {
                TurnInputItem::Text { .. } => "text",
                TurnInputItem::LocalImage { .. } => "localImage",
                TurnInputItem::Image { .. } => "image",
            })
            .collect();
        let effort_trimmed = effort
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        eprintln!(
            "[codex_rpc] turn/start input items: {} {:?} effort={:?}",
            summary.len(),
            summary,
            effort_trimmed.as_deref()
        );

        let params = TurnStartParams {
            thread_id,
            input,
            effort: effort_trimmed,
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize turn/start params")?;

        let response = self
            .transport
            .send_request("turn/start", Some(params_value))
            .await
            .context("turn/start request failed")?;

        let turn_id = match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let turn_resp: TurnStartResponse = serde_json::from_value(result.clone())
                    .with_context(|| {
                        format!(
                            "Failed to parse turn/start response: {}",
                            truncate_json_for_error(result)
                        )
                    })?;
                turn_resp.turn.id
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => {
                return Err(anyhow!(
                    "turn/start failed: [{}] {}",
                    error.code,
                    error.message
                ));
            }
            _ => return Err(anyhow!("Unexpected response type for turn/start")),
        };

        self.current_turn_id = Some(turn_id.clone());
        Ok(turn_id)
    }

    /// Interrupt the current in-flight turn.
    pub async fn interrupt_turn(&mut self) -> Result<()> {
        let turn_id = self
            .current_turn_id
            .clone()
            .ok_or_else(|| anyhow!("No active turn to interrupt"))?;

        let params = TurnInterruptParams { turn_id };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize turn/interrupt params")?;

        let response = self
            .transport
            .send_request("turn/interrupt", Some(params_value))
            .await
            .context("turn/interrupt request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => {
                self.current_turn_id = None;
                Ok(())
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "turn/interrupt failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for turn/interrupt")),
        }
    }

    /// Non-blocking poll for the next server notification.
    pub fn poll_notification(&mut self) -> Option<ServerNotification> {
        self.notification_rx.try_recv().ok().map(|event| event.value)
    }

    pub(crate) fn poll_event(&mut self) -> Option<CodexRpcSessionEvent> {
        if !self.initialized {
            return Some(CodexRpcSessionEvent::Disconnected);
        }
        poll_session_event(&mut self.notification_rx, &mut self.server_request_rx)
    }

    pub(crate) fn take_events(&mut self) -> CodexRpcEvents {
        CodexRpcEvents {
            notifications: std::mem::replace(&mut self.notification_rx, mpsc::channel(1).1),
            requests: std::mem::replace(&mut self.server_request_rx, mpsc::channel(1).1),
            stopped: self.event_stop.subscribe(),
        }
    }

    /// Return the event receivers to an idle runtime before handing it to another turn.
    pub(crate) fn restore_events(&mut self, events: CodexRpcEvents) {
        self.notification_rx = events.notifications;
        self.server_request_rx = events.requests;
        self.current_turn_id = None;
    }

    /// 丢弃空闲控制请求留下的目标/线程通知，避免下一次回合重放旧状态。
    /// 只清 notification 队列；server request（审批等）必须保留给宿主处理。
    pub(crate) fn drain_queued_notifications(&mut self) {
        while self.notification_rx.try_recv().is_ok() {}
    }

    pub(crate) fn is_connected(&self) -> bool {
        self.initialized && !self.notification_rx.is_closed() && !*self.event_stop.borrow()
    }

    pub(crate) fn resident_bytes(&self) -> Option<u64> {
        self.transport.resident_bytes()
    }

    /// Blocking wait for the next server notification.
    ///
    /// Returns `None` when the notification channel is closed (e.g. the
    /// subprocess has exited).
    pub async fn next_notification(&mut self) -> Option<ServerNotification> {
        self.notification_rx.recv().await.map(|event| event.value)
    }

    /// Non-blocking poll for the next server-initiated request.
    pub fn poll_server_request(&mut self) -> Option<ServerRequest> {
        self.server_request_rx.try_recv().ok().map(|event| event.value)
    }

    /// Blocking wait for the next server-initiated request.
    ///
    /// Returns `None` when the server-request channel is closed.
    pub async fn next_server_request(&mut self) -> Option<ServerRequest> {
        self.server_request_rx.recv().await.map(|event| event.value)
    }

    /// Send an approval decision back to the server for a server-initiated request.
    ///
    /// `request_id` must match the `id` from the incoming [`ServerRequest`].
    /// The decision is wrapped in `{ "decision": ... }` as required by the
    /// Codex App-Server protocol.
    pub async fn respond_to_request(
        &mut self,
        request_id: u64,
        decision: &ApprovalDecision,
    ) -> Result<()> {
        let decision_value =
            serde_json::to_value(decision).context("Failed to serialize approval decision")?;
        let response = serde_json::json!({ "decision": decision_value });
        self.transport.send_response(request_id, response).await
    }

    /// Shut down the session: kill the child process and clean up state.
    pub async fn shutdown(&mut self) -> Result<()> {
        self.event_stop.send_replace(true);
        self.initialized = false;
        self.current_thread_id = None;
        self.current_turn_id = None;
        self.active_model = None;
        self.background_tasks.shutdown().await;
        self.notification_rx.close();
        self.server_request_rx.close();
        while self.notification_rx.try_recv().is_ok() {}
        while self.server_request_rx.try_recv().is_ok() {}
        self.transport.shutdown().await
    }

    /// Whether the session has completed the initialize handshake.
    pub fn is_initialized(&self) -> bool {
        self.initialized
    }

    /// The current turn id, if any.
    pub fn current_turn_id(&self) -> Option<&str> {
        self.current_turn_id.as_deref()
    }

    // -----------------------------------------------------------------------
    // MCP methods (Phase 3)
    // -----------------------------------------------------------------------

    /// List MCP server statuses.
    pub async fn list_mcp_server_statuses(&mut self) -> Result<Vec<McpServerStatusInfo>> {
        let params=Some(serde_json::json!({"threadId":self.current_thread_id}));
        let mut response=self.transport.send_request("mcpServerStatus/list",params.clone()).await.context("mcpServerStatus/list request failed")?;
        if matches!(&response,crate::codex_rpc_transport::JsonRpcMessage::Error {error,..} if error.message.contains("unknown variant")) {
            response=self.transport.send_request("mcpServer/listStatuses",params).await?;
        }

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let list_resp: McpServerStatusListResponse = serde_json::from_value(result.clone())
                    .context("Failed to parse mcpServer/listStatuses response")?;
                Ok(list_resp.data)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => {
                Err(anyhow!(
                    "mcpServer/listStatuses failed: [{}] {}",
                    error.code,
                    error.message
                ))
            }
            _ => Err(anyhow!("Unexpected response type for mcpServer/listStatuses")),
        }
    }

    /// Call an MCP tool directly.
    pub async fn call_mcp_tool(
        &mut self,
        server: &str,
        tool: &str,
        arguments: Option<serde_json::Value>,
    ) -> Result<McpToolCallResponse> {
        let thread_id = self.current_thread_id.clone().unwrap_or_default();
        let params = McpToolCallParams {
            server: server.to_string(),
            tool: tool.to_string(),
            arguments,
            thread_id: if thread_id.is_empty() { None } else { Some(thread_id) },
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize mcpServer/tool/call params")?;

        let response = self
            .transport
            .send_request("mcpServer/tool/call", Some(params_value))
            .await
            .context("mcpServer/tool/call request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let tool_resp: McpToolCallResponse = serde_json::from_value(result.clone())
                    .context("Failed to parse mcpServer/tool/call response")?;
                Ok(tool_resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => {
                Err(anyhow!(
                    "mcpServer/tool/call failed: [{}] {}",
                    error.code,
                    error.message
                ))
            }
            _ => Err(anyhow!("Unexpected response type for mcpServer/tool/call")),
        }
    }

    /// Start MCP OAuth login for a server.
    pub async fn start_mcp_oauth_login(&mut self, server_name: &str) -> Result<McpOAuthLoginResponse> {
        let params = McpOAuthLoginParams {
            name: server_name.to_string(),
            thread_id: self.current_thread_id.clone(),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize mcpServer/oauth/login params")?;

        let response = self
            .transport
            .send_request("mcpServer/oauth/login", Some(params_value))
            .await
            .context("mcpServer/oauth/login request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let login_resp: McpOAuthLoginResponse = serde_json::from_value(result.clone())
                    .unwrap_or(McpOAuthLoginResponse { authorization_url: None });
                Ok(login_resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => {
                Err(anyhow!(
                    "mcpServer/oauth/login failed: [{}] {}",
                    error.code,
                    error.message
                ))
            }
            _ => Err(anyhow!("Unexpected response type for mcpServer/oauth/login")),
        }
    }

    /// Respond to an MCP elicitation request.
    pub async fn respond_to_mcp_elicitation(
        &mut self,
        request_id: u64,
        action: &str,
        content: Option<serde_json::Value>,
    ) -> Result<()> {
        let response_payload = McpElicitationResponse {
            action: action.to_string(),
            content,
        };
        let result = serde_json::to_value(&response_payload)
            .context("Failed to serialize MCP elicitation response")?;
        self.transport.send_response(request_id, result).await
    }

    // -----------------------------------------------------------------------
    // Command execution methods (Phase 4)
    // -----------------------------------------------------------------------

    /// Run a sandboxed command via `command/exec`.
    pub async fn exec_command(&mut self, params: CommandExecParams) -> Result<CommandExecResponse> {
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize command/exec params")?;

        let response = self
            .transport
            .send_request("command/exec", Some(params_value))
            .await
            .context("command/exec request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let exec_resp: CommandExecResponse = serde_json::from_value(result.clone())
                    .context("Failed to parse command/exec response")?;
                Ok(exec_resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "command/exec failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for command/exec")),
        }
    }

    /// Write stdin bytes to a running command via `command/exec/write`.
    pub async fn write_command_stdin(&mut self, params: CommandExecWriteParams) -> Result<()> {
        let params_value = serde_json::to_value(&params)
            .context("Failed to serialize command/exec/write params")?;

        let response = self
            .transport
            .send_request("command/exec/write", Some(params_value))
            .await
            .context("command/exec/write request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "command/exec/write failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for command/exec/write")),
        }
    }

    /// Terminate a running command via `command/exec/terminate`.
    pub async fn terminate_command(&mut self, process_id: &str) -> Result<()> {
        let params = CommandExecTerminateParams {
            process_id: process_id.to_string(),
        };
        let params_value = serde_json::to_value(&params)
            .context("Failed to serialize command/exec/terminate params")?;

        let response = self
            .transport
            .send_request("command/exec/terminate", Some(params_value))
            .await
            .context("command/exec/terminate request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "command/exec/terminate failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for command/exec/terminate")),
        }
    }

    /// Resize a PTY-backed command via `command/exec/resize`.
    pub async fn resize_command(
        &mut self,
        process_id: &str,
        rows: u16,
        cols: u16,
    ) -> Result<()> {
        let params = CommandExecResizeParams {
            process_id: process_id.to_string(),
            size: crate::codex_rpc_types::CommandExecTerminalSize { rows, cols },
        };
        let params_value = serde_json::to_value(&params)
            .context("Failed to serialize command/exec/resize params")?;

        let response = self
            .transport
            .send_request("command/exec/resize", Some(params_value))
            .await
            .context("command/exec/resize request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "command/exec/resize failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for command/exec/resize")),
        }
    }

    // -----------------------------------------------------------------------
    // Filesystem methods (Phase 4)
    // -----------------------------------------------------------------------

    /// Read a file via `fs/readFile`. Returns base64-encoded contents.
    pub async fn fs_read_file(&mut self, path: &str) -> Result<FsReadFileResponse> {
        let params = FsReadFileParams {
            path: path.to_string(),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize fs/readFile params")?;

        let response = self
            .transport
            .send_request("fs/readFile", Some(params_value))
            .await
            .context("fs/readFile request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let resp: FsReadFileResponse = serde_json::from_value(result.clone())
                    .context("Failed to parse fs/readFile response")?;
                Ok(resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/readFile failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/readFile")),
        }
    }

    /// Write a file via `fs/writeFile`.
    pub async fn fs_write_file(&mut self, path: &str, data_base64: &str) -> Result<()> {
        let params = FsWriteFileParams {
            path: path.to_string(),
            data_base64: data_base64.to_string(),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize fs/writeFile params")?;

        let response = self
            .transport
            .send_request("fs/writeFile", Some(params_value))
            .await
            .context("fs/writeFile request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/writeFile failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/writeFile")),
        }
    }

    /// Create a directory via `fs/createDirectory`.
    pub async fn fs_create_directory(&mut self, path: &str, recursive: bool) -> Result<()> {
        let params = FsCreateDirectoryParams {
            path: path.to_string(),
            recursive: Some(recursive),
        };
        let params_value = serde_json::to_value(&params)
            .context("Failed to serialize fs/createDirectory params")?;

        let response = self
            .transport
            .send_request("fs/createDirectory", Some(params_value))
            .await
            .context("fs/createDirectory request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/createDirectory failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/createDirectory")),
        }
    }

    /// Get metadata for a path via `fs/getMetadata`.
    pub async fn fs_get_metadata(&mut self, path: &str) -> Result<FsGetMetadataResponse> {
        let params = FsGetMetadataParams {
            path: path.to_string(),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize fs/getMetadata params")?;

        let response = self
            .transport
            .send_request("fs/getMetadata", Some(params_value))
            .await
            .context("fs/getMetadata request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let resp: FsGetMetadataResponse = serde_json::from_value(result.clone())
                    .context("Failed to parse fs/getMetadata response")?;
                Ok(resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/getMetadata failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/getMetadata")),
        }
    }

    /// Read a directory via `fs/readDirectory`.
    pub async fn fs_read_directory(&mut self, path: &str) -> Result<FsReadDirectoryResponse> {
        let params = FsReadDirectoryParams {
            path: path.to_string(),
        };
        let params_value = serde_json::to_value(&params)
            .context("Failed to serialize fs/readDirectory params")?;

        let response = self
            .transport
            .send_request("fs/readDirectory", Some(params_value))
            .await
            .context("fs/readDirectory request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let resp: FsReadDirectoryResponse = serde_json::from_value(result.clone())
                    .context("Failed to parse fs/readDirectory response")?;
                Ok(resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/readDirectory failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/readDirectory")),
        }
    }

    /// Remove a file or directory via `fs/remove`.
    pub async fn fs_remove(&mut self, path: &str, recursive: bool, force: bool) -> Result<()> {
        let params = FsRemoveParams {
            path: path.to_string(),
            recursive: Some(recursive),
            force: Some(force),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize fs/remove params")?;

        let response = self
            .transport
            .send_request("fs/remove", Some(params_value))
            .await
            .context("fs/remove request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/remove failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/remove")),
        }
    }

    /// Copy a file or directory via `fs/copy`.
    pub async fn fs_copy(
        &mut self,
        source_path: &str,
        destination_path: &str,
        recursive: bool,
    ) -> Result<()> {
        let params = FsCopyParams {
            source_path: source_path.to_string(),
            destination_path: destination_path.to_string(),
            recursive,
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize fs/copy params")?;

        let response = self
            .transport
            .send_request("fs/copy", Some(params_value))
            .await
            .context("fs/copy request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/copy failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/copy")),
        }
    }

    /// Start a filesystem watch via `fs/watch`.
    pub async fn fs_watch(&mut self, watch_id: &str, path: &str) -> Result<FsWatchResponse> {
        let params = FsWatchParams {
            watch_id: watch_id.to_string(),
            path: path.to_string(),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize fs/watch params")?;

        let response = self
            .transport
            .send_request("fs/watch", Some(params_value))
            .await
            .context("fs/watch request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let resp: FsWatchResponse = serde_json::from_value(result.clone())
                    .context("Failed to parse fs/watch response")?;
                Ok(resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/watch failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/watch")),
        }
    }

    /// Stop a filesystem watch via `fs/unwatch`.
    pub async fn fs_unwatch(&mut self, watch_id: &str) -> Result<()> {
        let params = FsUnwatchParams {
            watch_id: watch_id.to_string(),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize fs/unwatch params")?;

        let response = self
            .transport
            .send_request("fs/unwatch", Some(params_value))
            .await
            .context("fs/unwatch request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "fs/unwatch failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for fs/unwatch")),
        }
    }

    // -----------------------------------------------------------------------
    // Thread management methods (Phase 5)
    // -----------------------------------------------------------------------

    /// List threads via `thread/list`.
    pub async fn list_threads(&mut self, params: Option<ThreadListParams>) -> Result<ThreadListResponse> {
        let params_value = params
            .map(|p| serde_json::to_value(&p))
            .transpose()
            .context("Failed to serialize thread/list params")?;

        let response = self
            .transport
            .send_request("thread/list", params_value)
            .await
            .context("thread/list request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let list_resp: ThreadListResponse = serde_json::from_value(result.clone())
                    .context("Failed to parse thread/list response")?;
                Ok(list_resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/list failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/list")),
        }
    }

    /// Archive a thread via `thread/archive`.
    pub async fn archive_thread(&mut self, thread_id: &str) -> Result<()> {
        let params = ThreadArchiveParams { thread_id: thread_id.to_string() };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize thread/archive params")?;

        let response = self
            .transport
            .send_request("thread/archive", Some(params_value))
            .await
            .context("thread/archive request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/archive failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/archive")),
        }
    }

    /// Unarchive a thread via `thread/unarchive`.
    pub async fn unarchive_thread(&mut self, thread_id: &str) -> Result<()> {
        let params = ThreadUnarchiveParams { thread_id: thread_id.to_string() };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize thread/unarchive params")?;

        let response = self
            .transport
            .send_request("thread/unarchive", Some(params_value))
            .await
            .context("thread/unarchive request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/unarchive failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/unarchive")),
        }
    }

    /// Delete a thread via `thread/delete`.
    pub async fn delete_thread(&mut self, thread_id: &str) -> Result<()> {
        let params = ThreadDeleteParams { thread_id: thread_id.to_string() };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize thread/delete params")?;

        let response = self
            .transport
            .send_request("thread/delete", Some(params_value))
            .await
            .context("thread/delete request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/delete failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/delete")),
        }
    }

    /// Fork a thread via `thread/fork`.
    pub async fn fork_thread(&mut self, thread_id: &str, name: Option<&str>) -> Result<ThreadSummary> {
        let params = ThreadForkParams {
            thread_id: thread_id.to_string(),
            name: name.map(str::to_string),
            exclude_turns: true,
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize thread/fork params")?;

        let response = self
            .transport
            .send_request("thread/fork", Some(params_value))
            .await
            .context("thread/fork request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let summary: ThreadSummary = serde_json::from_value(result.clone())
                    .context("Failed to parse thread/fork response")?;
                Ok(summary)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/fork failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/fork")),
        }
    }

    /// Read a thread via `thread/read`.
    pub async fn read_thread(&mut self, thread_id: &str) -> Result<serde_json::Value> {
        let params = ThreadReadParams {
            thread_id: thread_id.to_string(),
            include_turns: false,
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize thread/read params")?;

        let response = self
            .transport
            .send_request("thread/read", Some(params_value))
            .await
            .context("thread/read request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                Ok(result.clone())
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/read failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/read")),
        }
    }

    // -----------------------------------------------------------------------
    // Thread goal methods (`thread/goal/*`)
    // -----------------------------------------------------------------------

    /// 设置或更新线程持久目标。缺省参数保持服务端原值（只改 status 即暂停/继续）。
    /// `token_budget`：None 不改；Some(None) 取消预算；Some(Some(n)) 设为 n。
    pub async fn set_thread_goal(
        &mut self,
        thread_id: &str,
        objective: Option<&str>,
        status: Option<&str>,
        token_budget: Option<Option<u64>>,
    ) -> Result<ThreadGoal> {
        let params = ThreadGoalSetParams {
            thread_id: thread_id.to_string(),
            origin: Some("user".to_string()),
            objective: objective.map(str::to_string),
            status: status.map(str::to_string),
            token_budget,
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize thread/goal/set params")?;
        let response = self
            .transport
            .send_request("thread/goal/set", Some(params_value))
            .await
            .context("thread/goal/set request failed")?;
        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => result
                .get("goal")
                .and_then(parse_thread_goal)
                .ok_or_else(|| {
                    anyhow!(
                        "Failed to parse thread/goal/set response: {}",
                        truncate_json_for_error(result)
                    )
                }),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/goal/set failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/goal/set")),
        }
    }

    /// 目标模式：设置持久目标后由 app-server 自动开启 turn。
    /// 返回服务端确认的目标快照，真实 turn id 由 `turn/started` 通知回填。
    pub async fn start_goal_turn(
        &mut self,
        objective: &str,
        token_budget: Option<u64>,
    ) -> Result<ThreadGoal> {
        let thread_id = self
            .current_thread_id
            .clone()
            .ok_or_else(|| anyhow!("No active thread for thread/goal/set"))?;
        // 同时把目标置为 active：app-server 只在目标由暂停/完成重新激活，
        // 或首次设置目标时自动开启回合；仅更新 objective 可能不会触发执行。
        let goal = self.set_thread_goal(
            &thread_id,
            Some(objective),
            Some("active"),
            token_budget.map(Some),
        )
        .await?;
        self.current_turn_id = None;
        Ok(goal)
    }

    /// 服务端主动开启的 turn（目标模式）回填 id，供 turn/interrupt 使用。
    pub fn note_server_turn(&mut self, turn_id: String) {
        self.current_turn_id = Some(turn_id);
    }

    /// 目标回合结束后清空 turn id；下一个自动回合会由 turn/started 重新回填。
    pub fn clear_current_turn(&mut self) {
        self.current_turn_id = None;
    }

    /// 读取线程持久目标；无目标时返回 None。
    pub async fn get_thread_goal(&mut self, thread_id: &str) -> Result<Option<ThreadGoal>> {
        let params = ThreadGoalGetParams {
            thread_id: thread_id.to_string(),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize thread/goal/get params")?;
        let response = self
            .transport
            .send_request("thread/goal/get", Some(params_value))
            .await
            .context("thread/goal/get request failed")?;
        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                Ok(result.get("goal").and_then(parse_thread_goal))
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/goal/get failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/goal/get")),
        }
    }

    /// 清除线程持久目标，返回服务端是否确实清除了目标。
    pub async fn clear_thread_goal(&mut self, thread_id: &str) -> Result<bool> {
        let params = ThreadGoalClearParams {
            thread_id: thread_id.to_string(),
            origin: Some("user".to_string()),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize thread/goal/clear params")?;
        let response = self
            .transport
            .send_request("thread/goal/clear", Some(params_value))
            .await
            .context("thread/goal/clear request failed")?;
        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                Ok(result.get("cleared").and_then(Value::as_bool).unwrap_or(false))
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "thread/goal/clear failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for thread/goal/clear")),
        }
    }

    // -----------------------------------------------------------------------
    // Turn steering methods (Phase 5)
    // -----------------------------------------------------------------------

    /// Steer the active turn via `turn/steer` (same input-item shape as `turn/start`).
    pub async fn steer_turn(&mut self, turn_id: &str, input: &str) -> Result<()> {
        let items =
            crate::codex_rpc_types::build_turn_input_items_from_composer_prompt_for_model(
                input,
                self.active_model.as_deref(),
            );
        self.steer_turn_with_items(turn_id, items).await
    }

    /// Steer with pre-built app-server input items (supports `localImage` / `image`).
    pub async fn steer_turn_with_items(
        &mut self,
        turn_id: &str,
        input: Vec<TurnInputItem>,
    ) -> Result<()> {
        if input.is_empty() {
            return Err(anyhow!("turn/steer requires at least one input item"));
        }
        let params = TurnSteerParams {
            thread_id: self
                .current_thread_id
                .clone()
                .ok_or_else(|| anyhow!("No active thread"))?,
            expected_turn_id: turn_id.to_string(),
            input,
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize turn/steer params")?;

        let response = self
            .transport
            .send_request("turn/steer", Some(params_value))
            .await
            .context("turn/steer request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { .. } => Ok(()),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "turn/steer failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for turn/steer")),
        }
    }

    // -----------------------------------------------------------------------
    // Code review methods (Phase 5)
    // -----------------------------------------------------------------------

    /// Start a code review via `review/start`.
    pub async fn start_review(&mut self, thread_id: &str, instruction: Option<&str>) -> Result<ReviewStartResponse> {
        let params = ReviewStartParams {
            thread_id: thread_id.to_string(),
            instruction: instruction.map(str::to_string),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize review/start params")?;

        let response = self
            .transport
            .send_request("review/start", Some(params_value))
            .await
            .context("review/start request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let review_resp: ReviewStartResponse = serde_json::from_value(result.clone())
                    .unwrap_or(ReviewStartResponse { review_id: None, extra: None });
                Ok(review_resp)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "review/start failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for review/start")),
        }
    }

    // -----------------------------------------------------------------------
    // Skills methods (Phase 5)
    // -----------------------------------------------------------------------

    /// List skills via `skills/list`.
    pub async fn list_skills(&mut self, cwd: Option<&str>) -> Result<Vec<SkillInfo>> {
        let params = SkillsListParams {
            cwd: cwd.map(str::to_string),
        };
        let params_value =
            serde_json::to_value(&params).context("Failed to serialize skills/list params")?;

        let response = self
            .transport
            .send_request("skills/list", Some(params_value))
            .await
            .context("skills/list request failed")?;

        match &response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => {
                let skills: Vec<SkillInfo> = serde_json::from_value(result.clone())
                    .unwrap_or_default();
                Ok(skills)
            }
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => Err(anyhow!(
                "skills/list failed: [{}] {}",
                error.code,
                error.message
            )),
            _ => Err(anyhow!("Unexpected response type for skills/list")),
        }
    }

    /// Read-only account usage request; never starts a thread or consumes a reset.
    pub async fn read_account_rate_limits(&mut self) -> Result<serde_json::Value> {
        let response = self.transport.send_request("account/rateLimits/read", None).await?;
        match response {
            crate::codex_rpc_transport::JsonRpcMessage::Response { result, .. } => Ok(result),
            crate::codex_rpc_transport::JsonRpcMessage::Error { error, .. } => {
                Err(anyhow!("Rate limits unavailable: {}", error.message))
            }
            _ => Err(anyhow!("Unexpected rate-limit response")),
        }
    }

    // -----------------------------------------------------------------------
    // Dynamic tool response (Phase 5)
    // -----------------------------------------------------------------------

    /// Respond to a dynamic tool call server request.
    pub async fn respond_to_dynamic_tool(
        &mut self,
        request_id: u64,
        result: serde_json::Value,
    ) -> Result<()> {
        self.transport.send_response(request_id, result).await
    }
}

fn truncate_json_for_error(value: &serde_json::Value) -> String {
    let raw = value.to_string();
    const MAX: usize = 400;
    if raw.len() <= MAX {
        raw
    } else {
        format!("{}…", &raw[..MAX])
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn native_session_uses_project_cwd_and_server_resolved_models() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("fake-codex");
        std::fs::write(&binary, r#"#!/bin/sh
pwd > spawn-cwd
turn_count=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> requests.jsonl
  case "$line" in
    *'"id":'*) id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p') ;;
    *) continue ;;
  esac
  case "$line" in
    *'"method":"initialize"'*) result='{}' ;;
    *'"method":"thread/start"'*) result='{"thread":{"id":"native-thread"},"model":"deepseek-v4-flash"}' ;;
    *'"method":"thread/resume"'*) result='{"thread":{"id":"native-thread"},"model":"gpt-5.4"}' ;;
    *'"method":"turn/start"'*)
      turn_count=$((turn_count + 1))
      result="{\"turn\":{\"id\":\"native-turn-$turn_count\"}}" ;;
    *) result='{}' ;;
  esac
  printf '{"id":%s,"result":%s}\n' "$id" "$result"
  case "$line" in
    *'"method":"turn/start"'*) printf '{"method":"turn/completed","params":{"threadId":"native-thread","turn":{"id":"native-turn-%s","status":"completed","error":null}}}\n' "$turn_count" ;;
  esac
done
"#).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cwd = dir.path().to_str().unwrap();
        let mut session = CodexRpcSession::bootstrap(binary.to_str().unwrap(), None, Some(cwd)).await.unwrap();
        session.start_thread(Some(cwd), None, None).await.unwrap();
        assert_eq!(session.active_model(), Some("deepseek-v4-flash"));
        session.start_turn("查看\n附图：@/tmp/example.png", None).await.unwrap();
        let mut events = session.take_events();
        let completion = tokio::time::timeout(std::time::Duration::from_secs(2), events.next()).await.unwrap();
        assert!(matches!(completion, CodexRpcSessionEvent::Notification(ServerNotification::TurnCompleted { turn_id, status, .. }) if turn_id == "native-turn-1" && status == "completed"));
        session.restore_events(events);
        assert!(session.current_turn_id().is_none());
        let mut pool = crate::codex_rpc_reuse::IdleSessionPool::default();
        let now = std::time::Instant::now();
        pool.set_persistent("tab", true, now);
        assert!(pool.park("tab".into(), "native-thread".into(), 1, session, now).is_empty());
        let later = now + std::time::Duration::from_secs(86_400);
        assert!(pool.expire(later).is_empty());
        assert!(pool.get("tab").unwrap().is_connected());
        let (cached, retired) = pool.take("tab", Some("native-thread"), 1, later);
        assert!(retired.is_empty());
        let mut session = cached.unwrap();
        assert!(session.is_connected());
        session.start_turn("继续", Some("low")).await.unwrap();
        let mut events = session.take_events();
        let completion = tokio::time::timeout(std::time::Duration::from_secs(2), events.next()).await.unwrap();
        assert!(matches!(completion, CodexRpcSessionEvent::Notification(ServerNotification::TurnCompleted { turn_id, .. }) if turn_id == "native-turn-2"));
        session.restore_events(events);
        session.resume_thread("native-thread", Some(cwd), None, None).await.unwrap();
        assert_eq!(session.active_model(), Some("gpt-5.4"));
        session.resume_thread("native-thread", Some(cwd), Some("private-model"), None).await.unwrap();
        session.shutdown().await.unwrap();
        assert!(!session.is_connected());
        let actual_cwd = std::fs::read_to_string(dir.path().join("spawn-cwd")).unwrap();
        assert_eq!(std::path::Path::new(actual_cwd.trim()).canonicalize().unwrap(), dir.path().canonicalize().unwrap());
        let requests = std::fs::read_to_string(dir.path().join("requests.jsonl")).unwrap();
        let requests: Vec<serde_json::Value> = requests.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(requests.iter().filter(|r| r["method"] == "initialize").count(), 1);
        assert_eq!(requests.iter().filter(|r| r["method"] == "thread/start").count(), 1);
        let turns: Vec<_> = requests.iter().filter(|r| r["method"] == "turn/start").collect();
        assert_eq!(turns.len(), 2);
        assert!(turns[0]["params"].get("effort").is_none());
        assert_eq!(turns[1]["params"]["effort"], "low");
        assert_eq!(turns[1]["params"]["input"], serde_json::json!([
            { "type": "text", "text": "继续" }
        ]));
        let thread_requests: Vec<_> = requests.iter().filter(|r| r["method"] == "thread/start" || r["method"] == "thread/resume").collect();
        for request in &thread_requests[..2] {
            assert!(request["params"].get("model").is_none(), "native model precedence must be preserved");
        }
        assert_eq!(thread_requests[2]["params"]["model"], "private-model");
        let turn = requests.iter().find(|r| r["method"] == "turn/start").unwrap();
        assert!(turn["params"]["input"].as_array().unwrap().iter().all(|item| item["type"] == "text"));
        assert!(turn["params"]["input"].to_string().contains("/tmp/example.png"));
        assert_eq!(turn["params"]["input"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn event_wait_delivers_completion_before_eof_with_closed_requests() {
        let (tx, notifications) = mpsc::channel(4);
        let (stop, stopped) = watch::channel(false);
        let mut events = CodexRpcEvents { notifications, requests: mpsc::channel(1).1, stopped };
        tx.send(QueuedRpcEvent::for_test(parse_notification("turn/completed", Some(serde_json::json!({
            "threadId": "thread", "turn": { "id": "turn", "status": "completed" }
        }))))).await.unwrap();
        drop(tx);
        assert!(matches!(events.next().await, CodexRpcSessionEvent::Notification(ServerNotification::TurnCompleted { .. })));
        assert!(matches!(events.next().await, CodexRpcSessionEvent::Disconnected));
        drop(stop);
    }

    #[tokio::test]
    async fn event_wait_sleeps_until_input_and_shutdown_wakes_it_without_polling() {
        let (_tx, notifications) = mpsc::channel(1);
        let (stop, stopped) = watch::channel(false);
        let mut events = CodexRpcEvents { notifications, requests: mpsc::channel(1).1, stopped };
        // A closed approval stream cannot cause a busy loop or a false disconnect.
        assert!(tokio::time::timeout(std::time::Duration::from_millis(10), events.next()).await.is_err());
        let waiter = tokio::spawn(async move { events.next().await });
        tokio::task::yield_now().await;
        stop.send_replace(true);
        let event = tokio::time::timeout(std::time::Duration::from_secs(1), waiter).await.unwrap().unwrap();
        assert!(matches!(event, CodexRpcSessionEvent::Disconnected));
    }

    #[tokio::test]
    async fn event_wait_receives_approval_without_needing_a_notification() {
        let (_tx, notifications) = mpsc::channel(1);
        let (request_tx, requests) = mpsc::channel(1);
        let (_stop, stopped) = watch::channel(false);
        let mut events = CodexRpcEvents { notifications, requests, stopped };
        request_tx.send(QueuedRpcEvent::for_test(parse_server_request(42, "test/approval".into(), None))).await.unwrap();
        assert!(matches!(events.next().await, CodexRpcSessionEvent::ServerRequest(_)));
    }

    #[test]
    fn idle_channel_and_disconnected_session_are_distinct() {
        for _ in 0..10_000 {
            let (notifications_tx, mut notifications) = mpsc::channel(2);
            let (_requests_tx, mut requests) = mpsc::channel(2);
            assert!(poll_session_event(&mut notifications, &mut requests).is_none());
            drop(notifications_tx);
            assert!(matches!(
                poll_session_event(&mut notifications, &mut requests),
                Some(CodexRpcSessionEvent::Disconnected)
            ));
        }
    }

    #[test]
    fn queued_completion_is_delivered_before_disconnect() {
        let (notifications_tx, mut notifications) = mpsc::channel(2);
        let (_requests_tx, mut requests) = mpsc::channel(2);
        notifications_tx.try_send(QueuedRpcEvent::for_test(parse_notification(
            "turn/completed",
            Some(serde_json::json!({
                "threadId": "thread", "turn": { "id": "turn", "status": "completed" }
            })),
        ))).unwrap();
        drop(notifications_tx);
        assert!(matches!(
            poll_session_event(&mut notifications, &mut requests),
            Some(CodexRpcSessionEvent::Notification(ServerNotification::TurnCompleted { .. }))
        ));
        assert!(matches!(
            poll_session_event(&mut notifications, &mut requests),
            Some(CodexRpcSessionEvent::Disconnected)
        ));
    }

    #[test]
    fn closing_only_the_request_channel_does_not_end_a_live_turn() {
        let (_notifications_tx, mut notifications) = mpsc::channel(2);
        let (requests_tx, mut requests) = mpsc::channel(2);
        drop(requests_tx);
        assert!(poll_session_event(&mut notifications, &mut requests).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn goal_turn_backfills_server_turn_and_sends_explicit_null_budget() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("fake-codex");
        std::fs::write(&binary, r#"#!/bin/sh
goal='{"threadId":"goal-thread","objective":"完成登录页","status":"active","tokenBudget":50000,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":1,"updatedAt":2}'
while IFS= read -r line; do
  printf '%s\n' "$line" >> requests.jsonl
  case "$line" in
    *'"id":'*) id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p') ;;
    *) continue ;;
  esac
  case "$line" in
    *'"method":"initialize"'*) result='{}' ;;
    *'"method":"thread/start"'*) result='{"thread":{"id":"goal-thread"}}' ;;
    *'"method":"thread/goal/set"'*) result="{\"goal\":$goal}" ;;
    *'"method":"thread/goal/get"'*) result="{\"goal\":$goal}" ;;
    *'"method":"thread/goal/clear"'*) result='{"cleared":true}' ;;
    *) result='{}' ;;
  esac
  printf '{"id":%s,"result":%s}\n' "$id" "$result"
  case "$line" in
    *'"method":"thread/goal/set"'*)
      case "$line" in
        *'"objective"'*)
          printf '{"method":"thread/goal/updated","params":{"threadId":"goal-thread","goal":%s}}\n' "$goal"
          printf '{"method":"turn/started","params":{"threadId":"goal-thread","turn":{"id":"goal-turn-1"}}}\n'
          printf '{"method":"turn/completed","params":{"threadId":"goal-thread","turn":{"id":"goal-turn-1","status":"completed","error":null}}}\n'
          ;;
      esac ;;
  esac
done
"#).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cwd = dir.path().to_str().unwrap();
        let mut session = CodexRpcSession::bootstrap(binary.to_str().unwrap(), None, Some(cwd))
            .await
            .unwrap();
        let thread_id = session.start_thread(Some(cwd), None, None).await.unwrap();
        assert_eq!(thread_id, "goal-thread");

        let dispatched = session.start_goal_turn("完成登录页", Some(50_000)).await.unwrap();
        assert_eq!(dispatched.status, "active");
        assert_eq!(dispatched.token_budget, Some(50_000));
        assert!(session.current_turn_id().is_none());

        let mut events = session.take_events();
        let mut adapt_state = crate::codex_rpc_stream_adapter::CodexRpcStreamAdaptState::default();
        let mut saw_goal_line = false;
        let mut backfilled = String::new();
        let mut completed = false;
        for _ in 0..12 {
            let event = tokio::time::timeout(std::time::Duration::from_secs(2), events.next())
                .await
                .unwrap();
            let notification = match event {
                CodexRpcSessionEvent::Notification(notification) => notification,
                _ => continue,
            };
            if let ServerNotification::TurnStarted { turn_id, .. } = &notification {
                backfilled = turn_id.clone();
                session.note_server_turn(turn_id.clone());
            }
            let adapted = crate::codex_rpc_stream_adapter::adapt_notification_to_stream_lines(
                &notification,
                "tab-1",
                &mut adapt_state,
            );
            if adapted
                .emit
                .iter()
                .any(|line| line.contains("\"subtype\":\"thread_goal_updated\""))
            {
                saw_goal_line = true;
            }
            if let ServerNotification::TurnCompleted { turn_id, status, .. } = &notification {
                assert_eq!(turn_id, &backfilled);
                assert_eq!(status, "completed");
                completed = true;
                break;
            }
        }
        assert!(saw_goal_line, "目标快照必须投影成前端 system 行");
        assert_eq!(backfilled, "goal-turn-1");
        assert!(completed, "目标回合必须能正常收尾");
        assert_eq!(session.current_turn_id(), Some("goal-turn-1"));
        session.restore_events(events);

        // 回填的 turn id 必须可用于 interrupt。
        session.note_server_turn("goal-turn-1".to_string());
        session.interrupt_turn().await.unwrap();

        session
            .set_thread_goal(&thread_id, None, Some("paused"), Some(None))
            .await
            .unwrap();
        session
            .set_thread_goal(&thread_id, None, Some("active"), None)
            .await
            .unwrap();
        assert!(session.get_thread_goal(&thread_id).await.unwrap().is_some());
        assert!(session.clear_thread_goal(&thread_id).await.unwrap());
        session.shutdown().await.unwrap();

        let raw = std::fs::read_to_string(dir.path().join("requests.jsonl")).unwrap();
        let requests: Vec<serde_json::Value> = raw
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert!(
            !requests.iter().any(|r| r["method"] == "turn/start"),
            "目标模式由服务端开启回合，不得再发 turn/start"
        );
        let sets: Vec<_> = requests
            .iter()
            .filter(|r| r["method"] == "thread/goal/set")
            .collect();
        assert_eq!(sets.len(), 3);
        assert_eq!(sets[0]["params"]["objective"], "完成登录页");
        assert_eq!(sets[0]["params"]["status"], "active");
        assert_eq!(sets[0]["params"]["origin"], "user");
        assert_eq!(sets[0]["params"]["tokenBudget"], 50_000);
        let paused_params = sets[1]["params"].as_object().unwrap();
        assert!(paused_params.contains_key("tokenBudget"), "取消预算必须显式下发 null");
        assert!(paused_params["tokenBudget"].is_null());
        assert!(paused_params.get("objective").is_none());
        assert!(sets[2]["params"].as_object().unwrap().get("tokenBudget").is_none());
        let interrupt = requests
            .iter()
            .find(|r| r["method"] == "turn/interrupt")
            .expect("目标回合应可中断");
        assert_eq!(interrupt["params"]["turnId"], "goal-turn-1");
    }
}
