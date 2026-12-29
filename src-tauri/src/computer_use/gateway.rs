//! Pure Rust Streamable HTTP MCP Gateway for Wise Hybrid Computer Use.
//!
//! Features:
//! - Stable persisted port (`43829` preferred) & bearer token in SQLite so `~/.claude.json` never goes stale across restarts
//! - Automatic background boot on Wise startup when Hybrid mode is active
//! - Persistent `cua-driver mcp` warm pipe integration (~1-2ms tool dispatch)
//! - Complete typed MCP tool schemas (`desktop_windows`, `desktop_inspect`, `desktop_act_batch`,
//!   `desktop_zoom`, `desktop_browser`, `desktop_verify`, `desktop_list_skills`, `desktop_record_skill`)

use crate::computer_use::executor::{
    desktop_browser, desktop_inspect, desktop_run_script, desktop_verify, desktop_windows,
    desktop_zoom, execute_act_batch, extract_step_element_token, locate_visual_in_window,
    lookup_element_anchor, resolve_target_window, BatchActionRequest, BrowserRequest,
    InspectRequest, RunScriptRequest, VerifyRequest, WindowsRequest, ZoomRequest,
};
use crate::computer_use::mcp_client::{shutdown_cua_mcp_persistent, warm_cua_mcp_persistent};
use crate::computer_use::safety::{guard_batch_safety, guard_protected_app};
use crate::computer_use::skydive::{
    self, AnnotateRequest, LiveStepObserver, SkydiveActionEvent, SkydivePhase, SkydiveRuntime,
    SKYDIVE_EMERGENCY_STOP_EVENT,
};
use crate::computer_use::skydive_overlay::{self, SkydiveVisualStyle};
use crate::computer_use::store::{
    has_saved_gateway_credentials, list_skills, load_config, load_or_init_gateway_credentials,
    router_skill_path, save_gateway_credentials, skill_counts, sync_router_skill_with_config,
    upsert_evolved_skill, RecordSkillInput,
};
use crate::computer_use::{
    ComputerUseGatewayStatus, ComputerUseMode, GroundingProvider, PersistedGatewayCredentials,
    SkydiveExecutionMode,
};
use crate::cua_driver::{ensure_cua_daemon_running, resolve_cua_driver_executable_cached};
use crate::wise_db::{unix_now_ms, WiseDb};
use axum::extract::State as AxumState;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

const MCP_PROTOCOL_VERSION: &str = "2025-06-18";

struct RunningGateway {
    url: String,
    auth_token: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
pub struct ComputerUseGatewayState {
    inner: Mutex<Option<RunningGateway>>,
    control: super::control::Control,
    pub skydive: Arc<SkydiveRuntime>,
    guards_installed: AtomicBool,
}

struct UserOverrideArmGuard;

impl Drop for UserOverrideArmGuard {
    fn drop(&mut self) {
        skydive_overlay::set_user_override_armed(false);
    }
}

#[derive(Clone)]
struct GatewayContext {
    app: AppHandle,
    auth_token: String,
}

impl ComputerUseGatewayState {
    pub fn is_paused(&self) -> bool {
        self.control.paused()
    }

    pub fn set_paused(&self, paused: bool) -> bool {
        self.control.pause(paused);
        paused
    }

    /// Idempotently installs macOS global Double-Esc emergency stop & physical user input monitors
    /// so they work whether started by the MCP gateway, the Skydive Companion Pill, or the visual demo.
    pub fn ensure_global_guards_installed(&self, app: &AppHandle) {
        if self.guards_installed.swap(true, Ordering::SeqCst) {
            return;
        }
        let esc_app = app.clone();
        let input_app = app.clone();
        skydive_overlay::install_global_guards(
            move || {
                let enabled = esc_app
                    .try_state::<WiseDb>()
                    .and_then(|db| load_config(&db).ok())
                    .map(|c| c.skydive_double_esc_stop)
                    .unwrap_or(true);
                if !enabled {
                    return;
                }
                if let Some(gw) = esc_app.try_state::<ComputerUseGatewayState>() {
                    if !gw.is_paused() && gw.skydive.is_active_or_visible() {
                        gw.trigger_emergency_stop(&esc_app, "双击 Esc 急停生效 · 剩余桌面动作已中止");
                    }
                }
            },
            move || {
                let enabled = input_app
                    .try_state::<WiseDb>()
                    .and_then(|db| load_config(&db).ok())
                    .map(|c| c.skydive_user_override_on_input)
                    .unwrap_or(true);
                if !enabled {
                    return;
                }
                if let Some(gw) = input_app.try_state::<ComputerUseGatewayState>() {
                    if !gw.is_paused() {
                        gw.trigger_emergency_stop(&input_app, "检测到手动键鼠操作 · 已自动暂停让权");
                    }
                }
            },
        );
    }

    pub fn trigger_emergency_stop(&self, app: &AppHandle, reason: &str) {
        self.control.pause(true);
        self.skydive.record_emergency_stop(reason);
        skydive_overlay::set_user_override_armed(false);
        skydive_overlay::show_banner(
            "Skydive 已紧急暂停",
            reason,
            SkydiveVisualStyle::Danger,
            2400,
        );
        let cfg = app
            .try_state::<WiseDb>()
            .and_then(|db| load_config(&db).ok())
            .unwrap_or_default();
        self.skydive.emit_state(app, &cfg, true);
        let _ = app.emit(
            SKYDIVE_EMERGENCY_STOP_EVENT,
            json!({ "reason": reason, "timestampMs": unix_now_ms() }),
        );
    }

    pub fn snapshot(&self, db: &WiseDb) -> ComputerUseGatewayStatus {
        let (running, url, auth_token) = {
            let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            match guard.as_ref() {
                Some(g) => (true, Some(g.url.clone()), Some(g.auth_token.clone())),
                None => (false, None, None),
            }
        };
        let router_path = router_skill_path().ok();
        let router_installed = router_path.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let (active_skill_count, stale_skill_count, candidate_trajectory_count) =
            skill_counts(db).unwrap_or((0, 0, 0));
        ComputerUseGatewayStatus {
            running,
            paused: self.is_paused(),
            url,
            auth_token,
            router_skill_installed: router_installed,
            router_skill_path: router_path.map(|p| p.to_string_lossy().to_string()),
            active_skill_count,
            stale_skill_count,
            candidate_trajectory_count,
        }
    }

    pub async fn ensure_started(&self, app: &AppHandle) -> Result<(String, String), String> {
        {
            let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(existing) = guard.as_ref() {
                return Ok((existing.url.clone(), existing.auth_token.clone()));
            }
        }

        let db = app.state::<WiseDb>();
        let creds = load_or_init_gateway_credentials(&db)?;
        #[cfg(target_os = "macos")]
        if let Ok(cfg) = load_config(&db) {
            if cfg.native_ax_actions {
                super::native_ax::warm();
            }
            if cfg.mode == ComputerUseMode::Hybrid && cfg.auto_visual_regions_on_empty_ax {
                super::vision_ocr::warm_local_vision();
            }
        }

        // Bind saved preferred port first so `~/.claude.json` URL never drifts across Wise restarts;
        // fall back to OS-assigned port and persist it only if the saved port is occupied by another app.
        let listener = match tokio::net::TcpListener::bind(SocketAddr::from((
            Ipv4Addr::LOCALHOST,
            creds.port,
        )))
        .await
        {
            Ok(l) => l,
            Err(_) => tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                .await
                .map_err(|e| format!("无法绑定桌面控制 MCP 网关本地端口：{e}"))?,
        };

        let addr = listener
            .local_addr()
            .map_err(|e| format!("无法读取网关监听地址：{e}"))?;
        let actual_port = addr.port();
        if actual_port != creds.port {
            let _ = save_gateway_credentials(
                &db,
                &PersistedGatewayCredentials {
                    port: actual_port,
                    auth_token: creds.auth_token.clone(),
                },
            );
        }

        let url = format!("http://localhost:{actual_port}/mcp");
        let auth_token = creds.auth_token;

        let (tx, rx) = oneshot::channel::<()>();
        let ctx = GatewayContext {
            app: app.clone(),
            auth_token: auth_token.clone(),
        };

        let router = Router::new()
            .route("/health", get(handle_health))
            .route("/mcp", post(handle_mcp_rpc))
            .with_state(ctx);

        {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(existing) = guard.as_ref() {
                return Ok((existing.url.clone(), existing.auth_token.clone()));
            }
            self.control.set_stopped(false);
            *guard = Some(RunningGateway {
                url: url.clone(),
                auth_token: auth_token.clone(),
                shutdown_tx: Some(tx),
            });
        }

        // Install global macOS Double-Esc emergency stop & physical user input override monitors.
        self.ensure_global_guards_installed(app);

        tauri::async_runtime::spawn(async move {
            let server = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = rx.await;
            });
            if let Err(e) = server.await {
                eprintln!("[computer-use-gateway] server exited with error: {e}");
            }
        });

        Ok((url, auth_token))
    }

    pub fn stop(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        self.control.set_stopped(true);
        if let Some(mut running) = guard.take() {
            if let Some(tx) = running.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
        tauri::async_runtime::spawn(async {
            shutdown_cua_mcp_persistent().await;
        });
    }
}

/// Automatically boots the Wise Computer Use HTTP MCP gateway on app startup when Hybrid mode is active
/// so existing `wise-computer-use` registrations in Claude Code stay live across restarts.
pub fn spawn_auto_start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let should_boot = {
            let Some(db) = app.try_state::<WiseDb>() else {
                return;
            };
            let cfg = load_config(&db).unwrap_or_default();
            if cfg.mode != ComputerUseMode::Hybrid {
                return;
            }
            let _ = sync_router_skill_with_config(&cfg);
            has_saved_gateway_credentials(&db)
        };

        let bin = resolve_cua_driver_executable_cached().await;
        if !should_boot && bin.is_none() {
            return;
        }
        if let Some(ref exe) = bin {
            let _ = ensure_cua_daemon_running(exe).await;
            let _ = warm_cua_mcp_persistent().await;
        }
        if let Some(gw) = app.try_state::<ComputerUseGatewayState>() {
            if let Err(err) = gw.ensure_started(&app).await {
                eprintln!("[computer-use-gateway] auto-start skipped: {err}");
            }
        }
    });
}

async fn handle_health() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "service": "wise-computer-use",
            "version": "2.2.0",
            "metrics": crate::computer_use::metrics().snapshot()
        })),
    )
}

fn is_authorized(headers: &HeaderMap, expected: &str) -> bool {
    let Some(raw) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(token) = raw.strip_prefix("Bearer ").map(str::trim) else {
        return false;
    };
    token == expected
}

fn extract_header_session(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get("mcp-session-id").and_then(|v| v.to_str().ok())?;
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(48)
        .collect();
    if cleaned.is_empty() || cleaned == "default" {
        None
    } else {
        Some(format!("wise-{cleaned}"))
    }
}

async fn handle_mcp_rpc(
    AxumState(ctx): AxumState<GatewayContext>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if !is_authorized(&headers, &ctx.auth_token) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "jsonrpc": "2.0",
                "id": body.get("id").cloned().unwrap_or(Value::Null),
                "error": { "code": -32001, "message": "Unauthorized" }
            })),
        )
            .into_response();
    }

    let id = body.get("id").cloned();
    let method = body.get("method").and_then(Value::as_str).unwrap_or("");
    let params = body.get("params").cloned().unwrap_or_else(|| json!({}));
    let header_session = extract_header_session(&headers);

    if method == "notifications/initialized" || method.starts_with("notifications/") {
        return StatusCode::ACCEPTED.into_response();
    }

    let response_id = id.unwrap_or(Value::Null);
    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "wise-computer-use", "version": "2.2.0" }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => {
            let db = ctx.app.state::<WiseDb>();
            let cfg = load_config(&db).unwrap_or_default();
            let include_visual = cfg.grounding.provider != GroundingProvider::Disabled;
            Ok(json!({ "tools": mcp_tool_definitions_with_options(include_visual) }))
        }
        "tools/call" => handle_tool_call(&ctx.app, &params, header_session).await,
        other => Err((-32601, format!("Method not found: {other}"))),
    };

    let payload = match result {
        Ok(res) => {
            let mut payload = json!({ "jsonrpc": "2.0", "id": response_id });
            payload["result"] = res;
            payload
        }
        Err((code, message)) => json!({
            "jsonrpc": "2.0",
            "id": response_id,
            "error": { "code": code, "message": message }
        }),
    };
    (StatusCode::OK, Json(payload)).into_response()
}

fn take_inline_image_from_object(obj: &mut serde_json::Map<String, Value>) -> Option<(String, &'static str)> {
    for key in ["screenshot", "screenshot_base64", "image_base64", "image"] {
        if let Some(Value::String(val)) = obj.remove(key) {
            let raw = val.trim();
            if !raw.is_empty() {
                let (mime, cleaned) = if let Some(rest) = raw.strip_prefix("data:image/jpeg;base64,") {
                    ("image/jpeg", rest.trim())
                } else if let Some(rest) = raw.strip_prefix("data:image/png;base64,") {
                    ("image/png", rest.trim())
                } else if let Some(rest) = raw.strip_prefix("data:image/webp;base64,") {
                    ("image/webp", rest.trim())
                } else if raw.starts_with("/9j/") {
                    ("image/jpeg", raw)
                } else {
                    ("image/png", raw)
                };
                if !cleaned.is_empty() {
                    let data = if cleaned.len() == val.len() {
                        val
                    } else {
                        cleaned.to_owned()
                    };
                    return Some((data, mime));
                }
            }
        }
    }
    None
}

/// Serializes a tool result into MCP multimodal `content` blocks:
/// strips any bulky base64 screenshot from the JSON text block and emits it as a native MCP
/// `{ "type": "image", "data": ..., "mimeType": ... }` block so multimodal models see it directly
/// without exploding text token counts.
pub fn tool_mcp_result(mut value: Value, is_error: bool) -> Value {
    let mut extracted_image: Option<(String, &'static str)> = None;
    if let Some(obj) = value.as_object_mut() {
        extracted_image = take_inline_image_from_object(obj);
        if extracted_image.is_none() {
            if let Some(sc) = obj.get_mut("structuredContent").and_then(Value::as_object_mut) {
                extracted_image = take_inline_image_from_object(sc);
            }
        }
    }

    if extracted_image.is_none() {
        extracted_image = value
            .get_mut("finalState")
            .and_then(Value::as_object_mut)
            .and_then(take_inline_image_from_object);
    }
    let text = serde_json::to_string(&value).unwrap_or_else(|_| value.to_string());
    let mut block = json!({ "type": "text" });
    block["text"] = Value::String(text);
    let mut content = vec![block];
    if let Some((data, mime_type)) = extracted_image {
        let mut block = json!({"type":"image", "mimeType":mime_type});
        block["data"] = Value::String(data);
        content.push(block);
    }
    let mut result = json!({"isError":is_error});
    result["content"] = Value::Array(content);
    result
}

async fn handle_tool_call(
    app: &AppHandle,
    params: &Value,
    header_session: Option<String>,
) -> Result<Value, (i32, String)> {
    let tool_name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or((-32602, "tools/call 缺少 name 字段".to_string()))?;
    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let db = app.state::<WiseDb>();
    let gateway_state = app.state::<ComputerUseGatewayState>();
    let is_mutating_call = match tool_name {
        "desktop_act_batch" | "desktop_run_script" | "desktop_run_workflow" => true,
        "desktop_inspect" => args
            .get("launchIfNeeded")
            .or_else(|| args.get("launch_if_needed"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "desktop_browser" => args
            .get("action")
            .and_then(Value::as_str)
            .map(|a| !a.eq_ignore_ascii_case("state"))
            .unwrap_or(false),
        "desktop_windows" => args
            .get("action")
            .and_then(Value::as_str)
            .map(|a| {
                !a.eq_ignore_ascii_case("list_windows") && !a.eq_ignore_ascii_case("list_apps")
            })
            .unwrap_or(false),
        _ => false,
    };
    let execute = execute_tool(app, &db, &gateway_state, tool_name, args, header_session);
    if is_mutating_call {
        match gateway_state.control.run(execute).await {
            Ok(result) => result,
            Err(error) => Ok(tool_mcp_result(json!({ "error": error }), true)),
        }
    } else {
        execute.await
    }
}

async fn execute_tool(
    app: &AppHandle,
    db: &WiseDb,
    gateway_state: &ComputerUseGatewayState,
    tool_name: &str,
    args: Value,
    header_session: Option<String>,
) -> Result<Value, (i32, String)> {
    let config = load_config(db).unwrap_or_default();
    let outcome: Result<Value, String> = match tool_name {
        "desktop_windows" => match serde_json::from_value::<WindowsRequest>(args) {
            Ok(mut req) => {
                if req.session.is_none() {
                    req.session = header_session;
                }
                let is_readonly_win = req
                    .action
                    .as_deref()
                    .map(|a| a.eq_ignore_ascii_case("list_windows") || a.eq_ignore_ascii_case("list_apps"))
                    .unwrap_or(true);
                if let Err(err) = guard_protected_app(&config, req.app.as_deref(), req.bundle_id.as_deref()) {
                    Err(err)
                } else if !is_readonly_win
                    && skydive::guard_private_scope_request(&config, req.app.as_deref(), req.bundle_id.as_deref(), req.pid).is_err()
                {
                    skydive::guard_private_scope_request(&config, req.app.as_deref(), req.bundle_id.as_deref(), req.pid).map(|_| Value::Null)
                } else {
                    desktop_windows(&req).await
                }
            }
            Err(e) => Err(format!("desktop_windows 参数无效：{e}")),
        },
        "desktop_inspect" => match serde_json::from_value::<InspectRequest>(args) {
            Ok(mut req) => {
                if req.session.is_none() {
                    req.session = header_session;
                }
                if let Err(err) = skydive::guard_private_scope_request(&config, req.app.as_deref(), None, req.pid) {
                    Err(err)
                } else {
                    if config.skydive_enabled {
                        gateway_state.skydive.begin_activity(
                            SkydivePhase::Observing,
                            req.app.clone(),
                            req.window_title.clone(),
                            req.pid,
                            req.window_id,
                            Some("正在读取窗口结构…".to_string()),
                            0,
                            0,
                        );
                        gateway_state.skydive.emit_state(app, &config, gateway_state.is_paused());
                    }
                    let started = std::time::Instant::now();
                    let res = desktop_inspect(&config, &req).await;
                    if config.skydive_enabled {
                        if let Ok(ref val) = res {
                            let pid = val
                                .get("resolvedPid")
                                .or_else(|| val.get("pid"))
                                .and_then(Value::as_i64)
                                .or(req.pid);
                            let wid = val
                                .get("resolvedWindowId")
                                .or_else(|| val.get("windowId"))
                                .or_else(|| val.get("window_id"))
                                .and_then(Value::as_i64)
                                .or(req.window_id);
                            if let (Some(p), Some(w)) = (pid, wid) {
                                if let Some((wx, wy, ww, wh)) = skydive_overlay::query_window_screen_bounds(p, w) {
                                    let badge = skydive::badge_for_window(
                                        config.skydive_execution_mode,
                                        req.app.as_deref(),
                                        config.skydive_private_scope_app.as_deref(),
                                    );
                                    skydive_overlay::highlight_window_rect(wx, wy, ww, wh, SkydiveVisualStyle::Observing, &badge, 1800);
                                }
                            }
                        }
                        gateway_state.skydive.push_event(SkydiveActionEvent {
                            id: uuid::Uuid::new_v4().simple().to_string(),
                            timestamp_ms: unix_now_ms(),
                            verb: "inspect".to_string(),
                            label: format!("观察「{}」", req.app.as_deref().unwrap_or("窗口")),
                            app: req.app.clone(),
                            route_tier: "AX".to_string(),
                            status: if res.is_ok() { "ok" } else { "error" }.to_string(),
                            duration_ms: Some(started.elapsed().as_millis() as u64),
                            x: None,
                            y: None,
                        });
                        gateway_state.skydive.finish_activity(gateway_state.is_paused());
                        gateway_state.skydive.emit_state(app, &config, gateway_state.is_paused());
                    }
                    res
                }
            }
            Err(e) => Err(format!("desktop_inspect 参数无效：{e}")),
        },
        "desktop_act_batch" => match serde_json::from_value::<BatchActionRequest>(args) {
            Ok(mut req) => {
                if req.session.is_none() {
                    req.session = header_session;
                }
                let app_hint_owned: Option<String> = req
                    .app
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        let b = req.app_bundle_id.trim();
                        if b.is_empty() { None } else { Some(b.to_string()) }
                    });
                let app_hint = app_hint_owned.as_deref();
                if let Err(err) = skydive::guard_private_scope_request(
                    &config,
                    req.app.as_deref(),
                    if req.app_bundle_id.trim().is_empty() { None } else { Some(req.app_bundle_id.as_str()) },
                    req.pid,
                ) {
                    Err(err)
                } else {
                    if config.skydive_enabled {
                        let _ = crate::computer_use::skydive_window::ensure_and_show_companion(app, false);
                    }
                    // Only pre-resolve target window when interactive safety actually needs
                    // anchor-label resolution or a high-risk confirmation prompt.
                    let needs_interactive_check = config.skydive_execution_mode != SkydiveExecutionMode::DryRun
                        && config.safety_guard_enabled
                        && config.skydive_interactive_safety
                        && !req.confirm_high_risk
                        && req.steps.iter().any(|step| {
                            extract_step_element_token(step).is_some()
                                || skydive::detect_interactive_high_risk_with_anchor(step, None)
                                    .is_some()
                        });
                    let pre_resolved_win = if needs_interactive_check {
                        let resolved = resolve_target_window(
                            req.pid,
                            req.window_id,
                            app_hint,
                            req.window.as_deref(),
                            false,
                            req.session.as_deref(),
                        )
                        .await
                        .ok();
                        if let Some((p, w)) = resolved {
                            if req.pid.is_none() {
                                req.pid = Some(p);
                            }
                            if req.window_id.is_none() {
                                req.window_id = Some(w);
                            }
                        }
                        resolved
                    } else {
                        None
                    };
                    // Interactive high-risk confirmation gate (Freefall / Skydive safety card).
                    // Skipped in Dry-Run mode so users can safely preview which steps are flagged as high-risk.
                    let mut interactive_denied: Option<String> = None;
                    if needs_interactive_check {
                        for (idx, step) in req.steps.iter().enumerate() {
                            let resolved_anchor_name = pre_resolved_win
                                .and_then(|(p, w)| {
                                    extract_step_element_token(step).and_then(|tok| {
                                        lookup_element_anchor(req.session.as_deref(), p, w, tok)
                                    })
                                })
                                .and_then(|a| a.name);
                            if let Some(reason) = skydive::detect_interactive_high_risk_with_anchor(
                                step,
                                resolved_anchor_name.as_deref(),
                            ) {
                                let (_, _, raw_label, _, _) = skydive::describe_step_visual(step);
                                let label = resolved_anchor_name
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(|n| format!("操作「{n}」"))
                                    .unwrap_or(raw_label);
                                let (confirm_pid, confirm_wid) = pre_resolved_win
                                    .map(|(p, w)| (Some(p), Some(w)))
                                    .unwrap_or((req.pid, req.window_id));
                                let confirm_res = skydive::request_interactive_confirmation(
                                    app,
                                    &gateway_state.skydive,
                                    &config,
                                    app_hint.map(str::to_string),
                                    req.window.clone(),
                                    confirm_pid,
                                    confirm_wid,
                                    idx,
                                    label,
                                    reason.clone(),
                                )
                                .await;
                                match confirm_res {
                                    Ok(true) => {
                                        req.confirm_high_risk = true;
                                        break;
                                    }
                                    Err(interrupted_err) => {
                                        interactive_denied = Some(interrupted_err);
                                        break;
                                    }
                                    Ok(false) => {
                                        gateway_state.skydive.push_event(SkydiveActionEvent {
                                            id: uuid::Uuid::new_v4().simple().to_string(),
                                            timestamp_ms: unix_now_ms(),
                                            verb: "safety_denied".to_string(),
                                            label: format!("已拦截：{reason}"),
                                            app: app_hint.map(str::to_string),
                                            route_tier: "GUARD".to_string(),
                                            status: "denied".to_string(),
                                            duration_ms: Some(0),
                                            x: None,
                                            y: None,
                                        });
                                        gateway_state.skydive.emit_state(app, &config, gateway_state.is_paused());
                                        interactive_denied = Some(format!(
                                            "[SAFETY_GUARD_USER_DENIED] 用户在 Skydive 安全确认卡片中拦截了高风险操作：{reason}"
                                        ));
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    if let Some(denied_err) = interactive_denied {
                        Err(denied_err)
                    } else if config.skydive_execution_mode == SkydiveExecutionMode::DryRun {
                        if let Err(err) = guard_batch_safety(&config, &req) {
                            Err(err)
                        } else {
                            match resolve_target_window(
                                req.pid,
                                req.window_id,
                                app_hint,
                                req.window.as_deref(),
                                false,
                                req.session.as_deref(),
                            )
                            .await
                            {
                                Ok(win) => {
                                    if let Err(err) = skydive::guard_private_scope_pid(&config, win.0) {
                                        Err(err)
                                    } else {
                                        skydive::execute_dry_run_batch(
                                            app,
                                            &gateway_state.skydive,
                                            &config,
                                            &req,
                                            win,
                                        )
                                        .await
                                        .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string()))
                                    }
                                }
                                Err(e) => Err(e),
                            }
                        }
                    } else {
                        let mut effective_config = config.clone();
                        let _override_guard = if config.skydive_execution_mode == SkydiveExecutionMode::Drive {
                            effective_config.allow_foreground_fallback = true;
                            if config.skydive_user_override_on_input {
                                skydive_overlay::set_user_override_armed(true);
                            }
                            Some(UserOverrideArmGuard)
                        } else {
                            None
                        };

                        // Apply visual pacing only in Drive/Deliberate modes so silent Background
                        // batches execute at full speed and stay on the native macOS AX fast path.
                        let pace_ms = config.effective_step_delay_ms();
                        if pace_ms > 0 && req.delay_ms.is_none() && req.steps.len() > 1 {
                            req.delay_ms = Some(pace_ms);
                        }

                        let live_observer = if config.skydive_enabled {
                            Some(LiveStepObserver {
                                app: app.clone(),
                                runtime: gateway_state.skydive.clone(),
                                config: effective_config.clone(),
                                app_name: app_hint.map(str::to_string),
                                window_title: req.window.clone(),
                                session: req.session.clone(),
                                total_steps: req.steps.len(),
                            })
                        } else {
                            None
                        };

                        let started = std::time::Instant::now();
                        let batch_res = skydive::with_live_step_observer(
                            live_observer,
                            execute_act_batch(db, &effective_config, req),
                        )
                        .await;

                        if config.skydive_enabled {
                            let elapsed = started.elapsed().as_millis() as u64;
                            match &batch_res {
                                Ok(report) => {
                                    if let (Some(pid), Some(wid)) = (report.resolved_pid, report.resolved_window_id) {
                                        if let Some((wx, wy, ww, wh)) = skydive_overlay::query_window_screen_bounds(pid, wid) {
                                            let finish_style = if report.ok {
                                                SkydiveVisualStyle::Success
                                            } else {
                                                SkydiveVisualStyle::Danger
                                            };
                                            let finish_badge = if report.ok {
                                                format!("Skydive · 已完成 ({}/{})", report.completed_steps, report.total_steps)
                                            } else {
                                                "Skydive · 动作未全部完成".to_string()
                                            };
                                            skydive_overlay::highlight_window_rect(wx, wy, ww, wh, finish_style, &finish_badge, 950);
                                        }
                                    }
                                }
                                Err(err) => {
                                    gateway_state.skydive.push_event(SkydiveActionEvent {
                                        id: uuid::Uuid::new_v4().simple().to_string(),
                                        timestamp_ms: unix_now_ms(),
                                        verb: "batch_error".to_string(),
                                        label: err.chars().take(64).collect(),
                                        app: app_hint.map(str::to_string),
                                        route_tier: "ERROR".to_string(),
                                        status: "error".to_string(),
                                        duration_ms: Some(elapsed),
                                        x: None,
                                        y: None,
                                    });
                                }
                            }
                            gateway_state.skydive.finish_activity(gateway_state.is_paused());
                            gateway_state.skydive.emit_state(app, &config, gateway_state.is_paused());
                        }

                        batch_res.and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string()))
                    }
                }
            }
            Err(e) => Err(format!("desktop_act_batch 参数无效：{e}")),
        },
        "desktop_run_workflow" => {
            let stage_total = args
                .get("stages")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(1);
            match serde_json::from_value::<super::workflow::Workflow>(args) {
                Ok(flow) => {
                    if config.skydive_enabled {
                    let _ = crate::computer_use::skydive_window::ensure_and_show_companion(app, false);
                    gateway_state.skydive.begin_activity(
                        SkydivePhase::Acting,
                        Some("跨窗口工作流".to_string()),
                        None,
                        None,
                        None,
                        Some(format!("正在执行 {stage_total} 阶段跨窗口工作流…")),
                        1,
                        stage_total,
                    );
                    gateway_state.skydive.emit_state(app, &config, gateway_state.is_paused());
                }
                let started = std::time::Instant::now();
                let res = super::workflow::run(db, &config, flow, header_session.as_deref(), || super::control::check().is_err()).await;
                if config.skydive_enabled {
                    gateway_state.skydive.push_event(SkydiveActionEvent {
                        id: uuid::Uuid::new_v4().simple().to_string(),
                        timestamp_ms: unix_now_ms(),
                        verb: "workflow".to_string(),
                        label: format!("跨窗口工作流（{stage_total} 阶段）"),
                        app: Some("跨窗口工作流".to_string()),
                        route_tier: "WORKFLOW".to_string(),
                        status: if res.is_ok() { "ok" } else { "error" }.to_string(),
                        duration_ms: Some(started.elapsed().as_millis() as u64),
                        x: None,
                        y: None,
                    });
                    gateway_state.skydive.finish_activity(gateway_state.is_paused());
                    gateway_state.skydive.emit_state(app, &config, gateway_state.is_paused());
                }
                res
            }
            Err(e) => Err(format!("desktop_run_workflow 参数无效：{e}")),
        }
        },
        "desktop_run_script" => match serde_json::from_value::<RunScriptRequest>(args) {
            Ok(mut req) => {
                if req.session.is_none() {
                    req.session = header_session;
                }
                if let Err(err) = skydive::guard_private_scope_request(
                    &config,
                    req.app.as_deref(),
                    if req.app_bundle_id.trim().is_empty() { None } else { Some(req.app_bundle_id.as_str()) },
                    req.pid,
                ) {
                    Err(err)
                } else {
                    desktop_run_script(db, &config, &req).await
                }
            }
            Err(e) => Err(format!("desktop_run_script 参数无效：{e}")),
        },
        "desktop_zoom" => match serde_json::from_value::<ZoomRequest>(args) {
            Ok(mut req) => {
                if req.session.is_none() {
                    req.session = header_session;
                }
                if let Err(err) = skydive::guard_private_scope_request(&config, req.app.as_deref(), None, req.pid) {
                    Err(err)
                } else {
                    desktop_zoom(&req).await
                }
            }
            Err(e) => Err(format!("desktop_zoom 参数无效：{e}")),
        },
        "desktop_browser" => match serde_json::from_value::<BrowserRequest>(args) {
            Ok(mut req) => {
                if req.session.is_none() {
                    req.session = header_session;
                }
                desktop_browser(&req).await
            }
            Err(e) => Err(format!("desktop_browser 参数无效：{e}")),
        },
        "desktop_verify" => match serde_json::from_value::<VerifyRequest>(args) {
            Ok(mut req) => {
                if req.session.is_none() {
                    req.session = header_session;
                }
                if let Err(err) = skydive::guard_private_scope_request(&config, req.app.as_deref(), None, req.pid) {
                    Err(err)
                } else {
                    desktop_verify(&req).await
                }
            }
            Err(e) => Err(format!("desktop_verify 参数无效：{e}")),
        },
        "desktop_locate_many" => {
            let req_app = args.get("app").and_then(Value::as_str);
            let req_pid = args.get("pid").and_then(Value::as_i64);
            if let Err(err) = skydive::guard_private_scope_request(&config, req_app, None, req_pid) {
                Err(err)
            } else {
                match serde_json::from_value(args) {
                    Ok(request) => super::executor::desktop_locate_many(
                        &config, &request, header_session.as_deref()
                    ).await,
                    Err(e) => Err(format!("批量定位参数错误：{e}")),
                }
            }
        }
        "desktop_locate_visual" => {
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match target {
                Some(t) => {
                    let pid = args.get("pid").and_then(Value::as_i64);
                    let window_id = args
                        .get("windowId")
                        .or_else(|| args.get("window_id"))
                        .and_then(Value::as_i64);
                    let app_hint = args.get("app").and_then(Value::as_str);
                    let window_title = args
                        .get("windowTitle")
                        .or_else(|| args.get("window_title"))
                        .and_then(Value::as_str);
                    let nth = args
                        .get("nth")
                        .and_then(Value::as_u64)
                        .map(|n| n as usize);
                    if let Err(err) = skydive::guard_private_scope_request(&config, app_hint, None, pid) {
                        Err(err)
                    } else {
                        let res = locate_visual_in_window(
                            &config,
                            pid,
                            window_id,
                            app_hint,
                            window_title,
                            t,
                            nth,
                            header_session.as_deref(),
                            args.get("includeScreenshot")
                                .or_else(|| args.get("include_screenshot"))
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                        )
                        .await;
                        if config.skydive_enabled {
                            if let Ok(ref val) = res {
                                let res_pid = val
                                    .get("resolvedPid")
                                    .or_else(|| val.get("pid"))
                                    .and_then(Value::as_i64)
                                    .or(pid);
                                let res_wid = val
                                    .get("resolvedWindowId")
                                    .or_else(|| val.get("windowId"))
                                    .or_else(|| val.get("window_id"))
                                    .and_then(Value::as_i64)
                                    .or(window_id);
                                if let (Some(p), Some(w), Some(x), Some(y)) = (
                                    res_pid,
                                    res_wid,
                                    val.get("x").and_then(Value::as_f64),
                                    val.get("y").and_then(Value::as_f64),
                                ) {
                                    let dummy_step = super::executor::BatchStep::Click {
                                        element_token: None,
                                        role: None,
                                        name: Some(t.to_string()),
                                        nth: None,
                                        x: Some(x.round() as i64),
                                        y: Some(y.round() as i64),
                                        from_zoom: false,
                                        capture_id: None,
                                        button: None,
                                        clicks: None,
                                        ax_action: None,
                                        modifiers: vec![],
                                        delivery_mode: None,
                                        fallback_visual_target: None,
                                        timeout_ms: None,
                                        expect_change: false,
                                    };
                                    let bounds = skydive_overlay::query_window_screen_bounds(p, w);
                                    let proj = super::executor::project_step_visual_target(
                                        header_session.as_deref(),
                                        p,
                                        w,
                                        &dummy_step,
                                        bounds,
                                    );
                                    if let Some((sx, sy)) = proj.screen_pt {
                                        skydive_overlay::show_action_indicator(
                                            sx,
                                            sy,
                                            None,
                                            None,
                                            skydive_overlay::SkydiveActionKind::Inspect,
                                            SkydiveVisualStyle::Observing,
                                            &format!("视觉锁定「{t}」"),
                                            1600,
                                        );
                                    }
                                }
                            }
                        }
                        res
                    }
                }
                None => Err("desktop_locate_visual 缺少 target 描述".to_string()),
            }
        }
        "desktop_list_skills" => {
            let app_bundle = args
                .get("appBundleId")
                .or_else(|| args.get("app_bundle_id"))
                .and_then(Value::as_str);
            list_skills(db, app_bundle)
                .and_then(|rows| serde_json::to_value(rows).map_err(|e| e.to_string()))
        }
        "desktop_record_skill" => {
            let skill_name = args
                .get("skillName")
                .or_else(|| args.get("skill_name"))
                .and_then(Value::as_str);
            let instructions = args
                .get("instructionsMarkdown")
                .or_else(|| args.get("instructions_markdown"))
                .and_then(Value::as_str);
            match (skill_name, instructions) {
                (Some(skill_name), Some(instructions)) => {
                    let display_name = args
                        .get("displayName")
                        .or_else(|| args.get("display_name"))
                        .and_then(Value::as_str)
                        .unwrap_or(skill_name);
                    let description = args
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("Evolved Wise Computer Use skill");
                    let app_bundle_id = args
                        .get("appBundleId")
                        .or_else(|| args.get("app_bundle_id"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let script_content = args
                        .get("scriptContent")
                        .or_else(|| args.get("script_content"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let script_filename = args
                        .get("scriptFilename")
                        .or_else(|| args.get("script_filename"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let trajectory_id = args
                        .get("trajectoryId")
                        .or_else(|| args.get("trajectory_id"))
                        .and_then(Value::as_str)
                        .map(str::to_string);

                    upsert_evolved_skill(
                        db,
                        RecordSkillInput {
                            app_bundle_id: app_bundle_id.to_string(),
                            skill_name: skill_name.to_string(),
                            display_name: display_name.to_string(),
                            description: description.to_string(),
                            instructions_markdown: instructions.to_string(),
                            script_content,
                            script_filename,
                            trajectory_id,
                        },
                    )
                    .and_then(|rec| serde_json::to_value(rec).map_err(|e| e.to_string()))
                }
                (None, _) => Err("缺少 skillName".to_string()),
                (_, None) => Err("缺少 instructionsMarkdown".to_string()),
            }
        }
        "desktop_annotate" => match serde_json::from_value::<AnnotateRequest>(args) {
            Ok(req) => skydive::handle_desktop_annotate(app, &gateway_state.skydive, &config, req),
            Err(e) => Err(format!("desktop_annotate 参数无效：{e}")),
        },
        other => return Err((-32602, format!("未知工具：{other}"))),
    };

    match outcome {
        Ok(val) => {
            let failed = val.get("ok").and_then(Value::as_bool) == Some(false)
                || (tool_name == "desktop_verify"
                    && (val["status"] != "satisfied" || val["stable"] != true));
            Ok(tool_mcp_result(val, failed))
        }
        Err(err) => Ok(tool_mcp_result(json!({ "error": err }), true)),
    }
}

fn batch_step_item_schema() -> Value {
    let mut props = serde_json::Map::new();
    props.insert(
        "action".into(),
        json!({
            "type": "string",
            "enum": [
                "set_value", "set_checked", "paste", "invoke_menu", "click", "double_click",
                "triple_click", "right_click", "visual_click", "type", "press", "hotkey",
                "scroll", "scroll_to", "drag", "sleep", "wait_for", "assert_state"
            ]
        }),
    );
    props.insert("elementToken".into(), json!({ "type": "string", "description": "Snapshot token e.g. s0000002a:14" }));
    props.insert("role".into(), json!({ "type": "string", "description": "Semantic AX role (button, textfield, menuitem, checkbox, ...)" }));
    props.insert("name".into(), json!({ "type": "string", "description": "Control label/title for zero-snapshot targeting" }));
    props.insert("target".into(), json!({ "type": "string", "description": "Visible text/button label for visual_click (native Apple Vision OCR)" }));
    props.insert("fallbackVisualTarget".into(), json!({ "type": "string", "description": "Optional OCR text label used by L3 auto-healing if AX click misses" }));
    props.insert("nth".into(), json!({ "type": "integer", "description": "0-based match index when multiple elements share role+name or OCR label" }));
    props.insert("x".into(), json!({ "type": "integer" }));
    props.insert("y".into(), json!({ "type": "integer" }));
    props.insert("fromZoom".into(), json!({ "type": "boolean", "description": "True when (x,y) were measured on the latest desktop_zoom crop" }));
    props.insert("checked".into(), json!({
        "type": "boolean",
        "description": "Required for set_checked. Give the exact, unique checkbox name. macOS only. Reads before pressing, verifies the result and never blindly toggles or retries. stateChanged=false means already satisfied."
    }));
    props.insert("value".into(), json!({ "type": "string", "description": "Target value for set_value" }));
    props.insert("text".into(), json!({ "type": "string", "description": "Text for type or paste" }));
    props.insert("replace".into(), json!({ "type": "boolean", "description": "Select-all before paste" }));
    props.insert("restoreClipboard".into(), json!({ "type": "boolean", "default": true }));
    props.insert("submit".into(), json!({ "type": "boolean", "description": "Press Return after type/paste" }));
    props.insert("key".into(), json!({ "type": "string", "description": "Key name for press (return, tab, escape, space, ...)" }));
    props.insert("keys".into(), json!({ "type": "array", "items": { "type": "string" }, "description": "Key chord for hotkey e.g. [\"cmd\", \"s\"]" }));
    props.insert("modifiers".into(), json!({ "type": "array", "items": { "type": "string" } }));
    props.insert("direction".into(), json!({ "type": "string", "enum": ["up", "down", "left", "right"] }));
    props.insert("percent".into(), json!({
        "type":"number", "minimum":0, "maximum":100,
        "description":"Required for scroll_to. Absolute position in a native macOS top-level scroll area. Specify its unique name, or omit only for a sole area. Verifies the final position. Does not send wheel events."
    }));
    props.insert("axis".into(), json!({"type":"string","enum":["vertical","horizontal"],"default":"vertical"}));
    props.insert("amount".into(), json!({ "type": "integer", "description": "Scroll wheel notches (1..50)" }));
    props.insert("by".into(), json!({ "type": "string", "enum": ["line", "page"] }));
    props.insert("path".into(), json!({ "type": "array", "items": { "type": "string" }, "description": "Menu bar path for invoke_menu" }));
    props.insert("durationMs".into(), json!({ "type": "integer", "minimum": 0, "maximum": 10000, "description":"Duration in milliseconds. Drag defaults to 160–460 ms based on distance. scroll_to defaults to instant. Positive durations enable interruptible smooth scrolling." }));
    props.insert("fromX".into(), json!({ "type": "number" }));
    props.insert("fromY".into(), json!({ "type": "number" }));
    props.insert("toX".into(), json!({ "type": "number" }));
    props.insert("toY".into(), json!({ "type": "number" }));
    props.insert("ms".into(), json!({ "type": "integer" }));
    props.insert("textContains".into(), json!({ "type": "string", "description": "For wait_for and assert_state, use a literal substring of a visible status message. To wait for a specific native button, textfield or checkbox, use role and its full unique name without textContains." }));
    props.insert("textNotContains".into(), json!({ "type": "string" }));
    props.insert("valueContains".into(), json!({ "type": "string", "description": "For assert_state, match a substring of the field value. Use role=textfield and a unique name for each plain text field. Consecutive checks can share one native lookup." }));
    props.insert("gone".into(), json!({ "type": "boolean" }));
    props.insert("expectChange".into(), json!({"type":"boolean","description":"For click only. Compare AX state immediately before and after. Stop without replay if unchanged or unknown. Use assert_state for a specific or delayed effect."}));
    props.insert("captureId".into(), json!({ "type": "string", "description": "Source screenshot capture_id, single-use for bound clicks (auto-inherited from latest desktop_inspect screenshot when omitted)" }));
    props.insert("deliveryMode".into(), json!({ "type": "string", "enum": ["background", "foreground"], "description": "Optional delivery override; use \"foreground\" when background injection fails with off_space_or_ax_unresolved" }));
    props.insert("timeoutMs".into(), json!({ "type": "integer", "minimum":0, "maximum":10000, "description":"Named click target wait, wait_for or assert_state deadline. A click with explicit fallbackVisualTarget waits 450 ms by default before visual recovery." }));

    json!({
        "type": "object",
        "required": ["action"],
        "properties": Value::Object(props)
    })
}

fn browser_batch_step_item_schema() -> Value {
    let mut props = serde_json::Map::new();
    props.insert(
        "action".into(),
        json!({ "type": "string", "enum": ["navigate", "click", "type", "select", "dialog", "wait_ms"] }),
    );
    props.insert("ref".into(), json!({ "type": "string" }));
    props.insert("url".into(), json!({ "type": "string" }));
    props.insert("text".into(), json!({ "type": "string" }));
    props.insert("replace".into(), json!({ "type": "boolean" }));
    props.insert("mode".into(), json!({ "type": "string" }));
    props.insert("inputRoute".into(), json!({ "type": "string" }));
    props.insert("value".into(), json!({ "type": "string" }));
    props.insert("label".into(), json!({ "type": "string" }));
    props.insert("index".into(), json!({ "type": "integer" }));
    props.insert("dialogId".into(), json!({ "type": "string" }));
    props.insert("dialogAction".into(), json!({ "type": "string", "enum": ["accept", "dismiss"] }));
    props.insert("promptText".into(), json!({ "type": "string" }));
    props.insert("ms".into(), json!({ "type": "integer" }));
    json!({
        "type": "object",
        "required": ["action"],
        "properties": Value::Object(props)
    })
}

pub fn mcp_tool_definitions_with_options(include_visual_grounding: bool) -> Value {
    let step_item_schema = batch_step_item_schema();
    let browser_step_item_schema = browser_batch_step_item_schema();
    let mut workflow_step = step_item_schema.clone();
    workflow_step["properties"]["action"]["enum"] = json!(["set_value", "set_checked", "scroll_to", "type", "click", "wait_for", "assert_state"]);
    for key in ["elementToken","x","y","captureId","fromZoom","fromX","fromY","toX","toY"] {
        workflow_step["properties"].as_object_mut().unwrap().remove(key);
    }
    let mut tools = vec![
        json!({
            "name": "desktop_windows",
            "description": "Discover or manage macOS apps and windows WITHOUT stealing foreground focus. Actions: `list_windows` (default), `list_apps`, `launch_app` (hidden background launch with FocusRestoreGuard — NEVER use shell `open -a`), `set_window_frame`, `invoke_menu` (native AXMenuBar path).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list_windows", "list_apps", "launch_app", "set_window_frame", "invoke_menu"],
                        "default": "list_windows"
                    },
                    "app": { "type": "string", "description": "App name substring or bundle identifier (e.g. com.apple.finder)" },
                    "bundleId": { "type": "string" },
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" },
                    "onScreenOnly": { "type": "boolean" },
                    "urls": { "type": "array", "items": { "type": "string" }, "description": "Optional files/URLs to open via launch_app" },
                    "menuPath": { "type": "array", "items": { "type": "string" }, "description": "Menu path for invoke_menu, e.g. [\"File\", \"Save As...\"]" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "width": { "type": "number" },
                    "height": { "type": "number" }
                }
            }
        }),
        json!({
            "name": "desktop_inspect",
            "description": "Fast AX-first window snapshot with persistent `element_token`s (`<snapshot_id>:<N>`). Auto-resolves `(pid, windowId)` from `app`/`windowTitle`. Pass `since:\"latest\"` on re-reads for compact `+`/`~`/`-` diffs; pass `parseVisualRegions:true` for system OCR/icon coordinates on Canvas/non-AX windows; set `includeScreenshot:true` only when visual inspection is required.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" },
                    "app": { "type": "string", "description": "App name or bundle ID (auto-resolves pid & windowId)" },
                    "windowTitle": { "type": "string", "description": "Optional window title substring" },
                    "launchIfNeeded": { "type": "boolean", "default": false },
                    "query": { "type": "string", "description": "Case-insensitive AX filter query" },
                    "since": { "type": "string", "description": "Pass \"latest\" or prior snapshot_id for fast diff reads" },
                    "maxElements": { "type": "integer", "default": 250 },
                    "maxDepth": { "type": "integer" },
                    "treeFormat": { "type": "string", "enum": ["markdown", "elements", "both"] },
                    "parseVisualRegions": { "type": "boolean", "default": false, "description": "Extract text/icon coordinates via optional perception extension if installed" },
                    "includeScreenshot": { "type": "boolean", "default": false, "description": "Returned as a native MCP multimodal image block" },
                    "includeAccessibilityTree": { "type": "boolean", "description": "Set false with includeScreenshot:true to inspect pixels without invalidating current elementTokens" },
                    "maxDimension": { "type": "integer", "description": "Optional screenshot long-edge cap (defaults to 1280)" }
                }
            }
        }),
        json!({
            "name": "desktop_act_batch",
            "description": "Interruptible batch executor using direct native actions and a persistent driver connection with stale-token self-healing and incremental `observe` diff. Supports `set_value`, `set_checked` (verified native checkbox state), `paste` (verified atomic clipboard paste for CJK/code/rich editors), `invoke_menu`, `click`, `double_click`, `right_click`, `type`, `press`, `hotkey`, `scroll`, `scroll_to` (verified absolute position), `drag`, `wait_for`, `assert_state`.",
            "inputSchema": {
                "type": "object",
                "required": ["steps"],
                "properties": {
                    "appBundleId": { "type": "string" },
                    "app": { "type": "string", "description": "Default app name or bundle ID when pid/windowId omitted" },
                    "window": { "type": "string", "description": "Optional window title substring" },
                    "goal": { "type": "string" },
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" },
                    "skillName": { "type": "string", "description": "Optional S4 skill slug for circuit-breaker telemetry" },
                    "foregroundFallback": { "type": "boolean", "description": "Allow single-step foreground fallback when background input is rejected (e.g. off_space_or_ax_unresolved)" },
                    "confirmHighRisk": { "type": "boolean", "default": false, "description": "Set true ONLY after explicit user confirmation when a step triggers SAFETY_GUARD_CONFIRMATION_REQUIRED" },
                    "skipObserve": { "type": "boolean", "default": false, "description": "Skip trailing diff observe / desktop_inspect when chaining intermediate batches" },
                    "delayMs": { "type": "integer", "description": "Optional pause between steps (0..2000ms)" },
                    "steps": {
                        "type": "array",
                        "items": step_item_schema
                    }
                }
            }
        }),
        json!({
            "name": "desktop_run_workflow",
            "description": "Execute sequential verified batches across pinned windows in one call. Give every action a semantic role and name. Use wait_for or assert_state before switching windows. At most 64 steps. Stops on failure. Inspect completedStages, stoppedAtStage and per-stage receipts before resuming. Never replay a completed prefix.",
            "inputSchema": {
                "type":"object","required":["stages"],"additionalProperties":false,
                "properties":{"stages":{"type":"array","minItems":1,"maxItems":16,"items":{
                    "type":"object","required":["pid","windowId","steps"],"additionalProperties":false,
                    "properties":{
                        "pid":{"type":"integer","minimum":1},
                        "windowId":{"type":"integer","minimum":1},
                        "goal":{"type":"string"},
                        "skipObserve":{"type":"boolean","default":false},
                        "confirmHighRisk":{"type":"boolean","default":false,"description":"Only after explicit confirmation for this stage."},
                        "copyPrevious":{"type":"object","additionalProperties":false,
                            "description":"Only for an explicitly requested transfer. Prepend a set_value from a uniquely labeled plain text field of the previous window into the named field in this window. No clipboard. Counts as one step.",
                            "required":["sourceLabel","destinationLabel"],
                            "properties":{"sourceLabel":{"type":"string"},"destinationLabel":{"type":"string"}}},
                        "steps":{"type":"array","items":workflow_step}
                    }
                }}}
            }
        }),
        json!({
            "name": "desktop_run_script",
            "description": "Executes sandboxed JavaScript directly inside `cua-driver` (`run_script`) to collapse loops (scroll-until-found), conditional popups, and multi-row form fills into 1 MCP round-trip.",
            "inputSchema": {
                "type": "object",
                "required": ["script"],
                "properties": {
                    "script": { "type": "string", "description": "Async JS function body. With a window target, use const app = await cua.getApp(wiseTarget); return await app.getState({include_screenshot:false});" },
                    "appBundleId": { "type": "string" },
                    "app": { "type": "string" },
                    "windowTitle": { "type": "string" },
                    "goal": { "type": "string" },
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" },
                    "timeoutMs": { "type": "integer", "default": 20000 }
                }
            }
        }),
        json!({
            "name": "desktop_zoom",
            "description": "Captures a crisp <=500px cropped region `(x1, y1)-(x2, y2)` returned as a native MCP multimodal image block. Follow up with `click` or `type` setting `fromZoom: true` in `desktop_act_batch` for exact sub-pixel back-projection.",
            "inputSchema": {
                "type": "object",
                "required": ["x1", "y1", "x2", "y2"],
                "properties": {
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" },
                    "app": { "type": "string" },
                    "windowTitle": { "type": "string" },
                    "x1": { "type": "number" },
                    "y1": { "type": "number" },
                    "x2": { "type": "number" },
                    "y2": { "type": "number" }
                }
            }
        }),
        json!({
            "name": "desktop_browser",
            "description": "Background-safe typed Chromium/Electron page bridge (`semantic_v2` outline + action `refs`, auto-preparing when needed and defaulting to non-activating `dom_event` clicks on macOS). Actions: `state`, `prepare`, `navigate`, `click`, `type`, `select`, `dialog`, `batch` (executes multi-step browser flows in 1 LLM round-trip with optional final `semantic_v2` state).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["state", "prepare", "navigate", "click", "type", "select", "dialog", "batch"],
                        "default": "state"
                    },
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" },
                    "app": { "type": "string" },
                    "targetId": { "type": "string" },
                    "tabId": { "type": "string" },
                    "ref": { "type": "string" },
                    "url": { "type": "string" },
                    "text": { "type": "string" },
                    "value": { "type": "string", "description": "Option value for action=select" },
                    "label": { "type": "string", "description": "Visible option label for action=select" },
                    "index": { "type": "integer", "description": "0-based option index for action=select" },
                    "replace": { "type": "boolean" },
                    "query": { "type": "string" },
                    "scopeRef": { "type": "string" },
                    "continuation": { "type": "string" },
                    "includeScreenshot": { "type": "boolean", "default": false },
                    "dialogId": { "type": "string" },
                    "dialogAction": { "type": "string", "enum": ["accept", "dismiss"] },
                    "promptText": { "type": "string" },
                    "profileName": { "type": "string" },
                    "observeAfter": { "type": "boolean", "default": true, "description": "For action=batch, return a final semantic_v2 browser state after all steps complete" },
                    "steps": {
                        "type": "array",
                        "description": "Ordered browser steps for action=batch",
                        "items": browser_step_item_schema
                    }
                }
            }
        }),
        json!({
            "name": "desktop_verify",
            "description": "Deterministic postcondition verifier (`verify_state`). Evaluates 1..8 structured element/window predicates (`satisfied` / `unsatisfied` / `unknown`) without guessing.",
            "inputSchema": {
                "type": "object",
                "required": ["expect"],
                "properties": {
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" },
                    "app": { "type": "string" },
                    "windowTitle": { "type": "string" },
                    "expect": { "type": "array", "minItems": 1, "maxItems": 8, "items": { "type": "object" }, "description":"Example: [{\"element\":{\"selector\":{\"role\":\"AXTextField\",\"label_contains\":\"Email\"},\"value_equals\":\"ada@example.org\"}}]" },
                    "timeoutMs": { "type": "integer", "minimum": 0, "maximum": 10000 },
                    "stableSamples": { "type": "integer", "minimum": 1, "maximum": 5 },
                    "includeScreenshot": { "type": "boolean", "default": false }
                }
            }
        }),
    ];
    let locate_desc = if include_visual_grounding {
        "Locate an exact accessibility label (including icon buttons), printed text, or a model-described target. Returns screenshot pixel coordinates and captureId. Set includeScreenshot=true to verify the point on the original frame. If requiresVerification is true, check the target before clicking. The target may be absent."
    } else {
        "Locate exact control labels and icon buttons with AX or printed text with local OCR. Returns screenshot pixel coordinates and captureId. For requiresVerification, check the original frame with includeScreenshot=true before clicking."
    };
    tools.push(json!({
        "name": "desktop_locate_visual",
        "description": locate_desc,
        "inputSchema": {
            "type": "object",
            "required": ["target"],
            "properties": {
                "target": { "type": "string", "description": "Visible text, button label, or macOS system symbol such as symbol:gearshape. A configured visual model can also take a UI description." },
                "app": { "type": "string", "description": "App name or bundle ID (auto-resolves pid & windowId)" },
                "windowTitle": { "type": "string", "description": "Optional window title substring" },
                "pid": { "type": "integer" },
                "windowId": { "type": "integer" },
                "includeScreenshot": { "type": "boolean", "default": false, "description": "Return the same window image used for locating the candidate" },
                "nth": { "type": "integer", "description": "0-based match index when multiple OCR labels match" }
            }
        }
    }));
    tools.push(json!({
        "name": "desktop_locate_many",
        "description": "Find 1–32 named controls, macOS symbols (symbol:bell), or printed labels in a single local observation. Returns ordered candidates or null and one shared captureId. Inspect the frame before acting. After a UI change, locate again. No clicks or remote image calls.",
        "inputSchema": {
            "type":"object", "required":["targets"], "additionalProperties":false,
            "properties":{
                "targets":{"type":"array","minItems":1,"maxItems":32,
                    "items":{"type":"string","minLength":1,"maxLength":512}},
                "pid":{"type":"integer"}, "windowId":{"type":"integer"},
                "app":{"type":"string"}, "windowTitle":{"type":"string"},
                "useLocalModel":{"type":"boolean","default":false,
                    "description":"For up to 6 targets use the saved local MAI-UI or GTA1 adapter instead of OCR after AX and symbol matching. Requires the Wise loopback adapter."},
                "includeScreenshot":{"type":"boolean","default":false}
            }
        }
    }));
    tools.extend([
        json!({
            "name": "desktop_list_skills",
            "description": "R2 S4 Evolved App Skills lookup. Lists active/stale evolved desktop skills before attempting raw UI clicks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "appBundleId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "desktop_record_skill",
            "description": "S4 Skill Evolution. Distills a verified multi-step workflow into a reusable SKILL.md + optional script under ~/.wise/computer-use/skills and mirrors it to ~/.claude/skills.",
            "inputSchema": {
                "type": "object",
                "required": ["skillName", "instructionsMarkdown"],
                "properties": {
                    "appBundleId": { "type": "string" },
                    "skillName": { "type": "string" },
                    "displayName": { "type": "string" },
                    "description": { "type": "string" },
                    "instructionsMarkdown": { "type": "string" },
                    "scriptContent": { "type": "string" },
                    "scriptFilename": { "type": "string" },
                    "trajectoryId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "desktop_annotate",
            "description": "Skydive On-Screen Annotations. Draw non-blocking spotlight circles, highlight rectangles, pointing arrows, or instructional callout cards directly over macOS windows (invisible to screen capture) to guide the user visually, or clear them.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["draw", "clear"], "default": "draw" },
                    "pid": { "type": "integer", "description": "Optional target process PID for window-relative coordinates." },
                    "windowId": { "type": "integer", "description": "Optional target window ID for window-relative coordinates." },
                    "annotations": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["x", "y"],
                            "properties": {
                                "id": { "type": "string" },
                                "shape": { "type": "string", "enum": ["circle", "rect", "arrow", "callout"] },
                                "x": { "type": "number" },
                                "y": { "type": "number" },
                                "width": { "type": "number" },
                                "height": { "type": "number" },
                                "toX": { "type": "number" },
                                "toY": { "type": "number" },
                                "color": { "type": "string", "enum": ["orange", "cyan", "violet", "amber", "red", "green"] },
                                "title": { "type": "string" },
                                "body": { "type": "string" },
                                "ttlMs": { "type": "integer" },
                                "spotlight": { "type": "boolean", "description": "When true, gently dims the rest of the screen with a cutout around this annotation." }
                            }
                        }
                    }
                }
            }
        }),
    ]);
    Value::Array(tools)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_cohesive_mcp_tools_with_explicit_step_schema_and_no_local_vlm_by_default() {
        let tools = mcp_tool_definitions_with_options(false);
        let arr = tools.as_array().unwrap();
        let names: Vec<&str> = arr
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(
            names,
            vec![
                "desktop_windows",
                "desktop_inspect",
                "desktop_act_batch",
                "desktop_run_workflow",
                "desktop_run_script",
                "desktop_zoom",
                "desktop_browser",
                "desktop_verify",
                "desktop_locate_visual",
                "desktop_locate_many",
                "desktop_list_skills",
                "desktop_record_skill",
                "desktop_annotate",
            ]
        );

        let batch_tool = arr
            .iter()
            .find(|t| t["name"] == "desktop_act_batch")
            .unwrap();
        let action_enum = batch_tool
            .pointer("/inputSchema/properties/steps/items/properties/action/enum")
            .and_then(Value::as_array)
            .unwrap();
        assert!(action_enum.iter().any(|v| v == "paste"));
        assert!(action_enum.iter().any(|v| v == "set_value"));
        assert!(action_enum.iter().any(|v| v == "set_checked"));
        assert!(action_enum.iter().any(|v| v == "scroll_to"));
        assert!(action_enum.iter().any(|v| v == "invoke_menu"));
        assert!(action_enum.iter().any(|v| v == "visual_click"));
        assert!(batch_tool
            .pointer("/inputSchema/properties/steps/items/properties/captureId")
            .is_some());
        assert!(batch_tool
            .pointer("/inputSchema/properties/steps/items/properties/fallbackVisualTarget")
            .is_some());

        let flow = arr.iter().find(|t| t["name"]=="desktop_run_workflow").unwrap();
        assert_eq!(flow.pointer("/inputSchema/properties/stages/maxItems").unwrap(), 16);
        assert!(flow.pointer("/inputSchema/properties/stages/items/properties/copyPrevious").is_some());
        let browser_tool = arr
            .iter()
            .find(|t| t["name"] == "desktop_browser")
            .unwrap();
        assert!(batch_tool
            .pointer("/inputSchema/properties/skipObserve")
            .is_some());

        let browser_actions = browser_tool
            .pointer("/inputSchema/properties/action/enum")
            .and_then(Value::as_array)
            .unwrap();
        assert!(browser_actions.iter().any(|v| v == "select"));
        assert!(browser_actions.iter().any(|v| v == "batch"));
        assert!(browser_tool
            .pointer("/inputSchema/properties/steps")
            .is_some());

        let with_visual = mcp_tool_definitions_with_options(true);
        let visual_names: Vec<&str> = with_visual
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        assert!(visual_names.contains(&"desktop_locate_visual"));
    }

    #[test]
    fn tool_mcp_result_emits_native_multimodal_image_block_and_strips_base64_from_text() {
        let payload = json!({
            "snapshot_id": "s0000003c",
            "screenshot": "data:image/png;base64,iVBORw0KGgo=",
            "width": 1280
        });
        let res = tool_mcp_result(payload, false);
        let content = res["content"].as_array().unwrap();
        assert_eq!(content.len(), 2);
        assert_eq!(content[0]["type"], "text");
        assert!(!content[0]["text"].as_str().unwrap().contains("iVBORw0KGgo="));
        assert_eq!(content[1]["type"], "image");
        assert_eq!(content[1]["mimeType"], "image/png");
        assert_eq!(content[1]["data"], "iVBORw0KGgo=");
    }

    #[test]
    fn bearer_authorization_and_session_header_parsing_work() {
        let mut headers = HeaderMap::new();
        assert!(!is_authorized(&headers, "secret-token"));
        headers.insert(header::AUTHORIZATION, "Bearer wrong".parse().unwrap());
        assert!(!is_authorized(&headers, "secret-token"));
        headers.insert(header::AUTHORIZATION, "Bearer secret-token".parse().unwrap());
        assert!(is_authorized(&headers, "secret-token"));

        assert_eq!(extract_header_session(&headers), None);
        headers.insert("mcp-session-id", "agent-42!".parse().unwrap());
        assert_eq!(extract_header_session(&headers).as_deref(), Some("wise-agent-42"));
    }
}
