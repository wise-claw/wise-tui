//! Pure Rust Streamable HTTP MCP Gateway for Wise Hybrid Computer Use.
//!
//! Exposes 5 high-cohesion MCP tools over local Streamable HTTP protected by
//! a per-session random token:
//!   - `desktop_inspect`
//!   - `desktop_act_batch`
//!   - `desktop_locate_visual`
//!   - `desktop_list_skills`
//!   - `desktop_record_skill`

use crate::computer_use::executor::{
    desktop_inspect, execute_act_batch, locate_visual_in_window, BatchActionRequest, InspectRequest,
};
use crate::computer_use::store::{
    list_skills, load_config, router_skill_path, skill_counts, upsert_evolved_skill,
    RecordSkillInput,
};
use crate::computer_use::ComputerUseGatewayStatus;
use crate::wise_db::WiseDb;
use axum::extract::State as AxumState;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

const MCP_PROTOCOL_VERSION: &str = "2025-03-26";

struct RunningGateway {
    url: String,
    auth_token: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
pub struct ComputerUseGatewayState {
    inner: Mutex<Option<RunningGateway>>,
}

#[derive(Clone)]
struct GatewayContext {
    app: AppHandle,
    auth_token: String,
}

impl ComputerUseGatewayState {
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

        let bind_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
        let listener = tokio::net::TcpListener::bind(bind_addr)
            .await
            .map_err(|e| format!("无法绑定桌面控制 MCP 网关本地端口：{e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("无法读取网关监听地址：{e}"))?;
        let url = format!("http://localhost:{}/mcp", addr.port());
        let auth_token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());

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
            *guard = Some(RunningGateway {
                url: url.clone(),
                auth_token: auth_token.clone(),
                shutdown_tx: Some(tx),
            });
        }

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
        if let Some(mut running) = guard.take() {
            if let Some(tx) = running.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
    }
}

async fn handle_health() -> impl IntoResponse {
    (StatusCode::OK, Json(json!({ "ok": true, "service": "wise-computer-use" })))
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

    if method == "notifications/initialized" || method.starts_with("notifications/") {
        return StatusCode::ACCEPTED.into_response();
    }

    let response_id = id.unwrap_or(Value::Null);
    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "wise-computer-use", "version": "1.0.0" }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": mcp_tool_definitions() })),
        "tools/call" => handle_tool_call(&ctx.app, &params).await,
        other => Err((-32601, format!("Method not found: {other}"))),
    };

    let payload = match result {
        Ok(res) => json!({ "jsonrpc": "2.0", "id": response_id, "result": res }),
        Err((code, message)) => json!({
            "jsonrpc": "2.0",
            "id": response_id,
            "error": { "code": code, "message": message }
        }),
    };
    (StatusCode::OK, Json(payload)).into_response()
}

fn tool_text_result(value: Value, is_error: bool) -> Value {
    let text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error
    })
}

async fn handle_tool_call(app: &AppHandle, params: &Value) -> Result<Value, (i32, String)> {
    let tool_name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or((-32602, "tools/call 缺少 name 字段".to_string()))?;
    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let db = app.state::<WiseDb>();
    let config = load_config(&db).unwrap_or_default();

    let outcome: Result<Value, String> = match tool_name {
        "desktop_inspect" => match serde_json::from_value::<InspectRequest>(args) {
            Ok(req) => desktop_inspect(&req).await,
            Err(e) => Err(format!("desktop_inspect 参数无效：{e}")),
        },
        "desktop_act_batch" => match serde_json::from_value::<BatchActionRequest>(args) {
            Ok(req) => execute_act_batch(&db, &config, req)
                .await
                .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
            Err(e) => Err(format!("desktop_act_batch 参数无效：{e}")),
        },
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
                    locate_visual_in_window(&config, pid, window_id, t).await
                }
                None => Err("desktop_locate_visual 缺少 target 描述".to_string()),
            }
        }
        "desktop_list_skills" => {
            let app_bundle = args
                .get("appBundleId")
                .or_else(|| args.get("app_bundle_id"))
                .and_then(Value::as_str);
            list_skills(&db, app_bundle)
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
                        &db,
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
        other => return Err((-32602, format!("未知工具：{other}"))),
    };

    match outcome {
        Ok(val) => Ok(tool_text_result(val, false)),
        Err(err) => Ok(tool_text_result(json!({ "error": err }), true)),
    }
}

pub fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "desktop_inspect",
            "description": "R3 AX-first window inspection via cua-driver. Returns compact Accessibility Tree by default (includeScreenshot=false) to minimize latency and tokens.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pid": { "type": "integer", "description": "Optional target process ID" },
                    "windowId": { "type": "integer", "description": "Optional target window ID" },
                    "query": { "type": "string", "description": "Optional control filter query" },
                    "includeScreenshot": { "type": "boolean", "default": false }
                }
            }
        },
        {
            "name": "desktop_act_batch",
            "description": "Code-as-Action atomic batch executor with L3 Micro-Reflection state verification and automatic R4 visual retry. Batches click/visual_click/type/press/scroll/wait_for/assert_state into one round-trip.",
            "inputSchema": {
                "type": "object",
                "required": ["steps"],
                "properties": {
                    "appBundleId": { "type": "string" },
                    "goal": { "type": "string" },
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" },
                    "skillName": { "type": "string", "description": "Optional S4 skill slug for circuit-breaker telemetry" },
                    "steps": { "type": "array", "items": { "type": "object" } }
                }
            }
        },
        {
            "name": "desktop_locate_visual",
            "description": "R4 dedicated visual grounding. Captures target window and queries the configured lightweight VLM (e.g. local MAI-UI-8B / UI-TARS) for exact pixel coordinates.",
            "inputSchema": {
                "type": "object",
                "required": ["target"],
                "properties": {
                    "target": { "type": "string", "description": "Visual description of the UI control" },
                    "pid": { "type": "integer" },
                    "windowId": { "type": "integer" }
                }
            }
        },
        {
            "name": "desktop_list_skills",
            "description": "R2 S4 Evolved App Skills lookup. Lists active/stale evolved desktop skills before attempting raw UI clicks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "appBundleId": { "type": "string" }
                }
            }
        },
        {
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
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_five_hybrid_mcp_tools() {
        let tools = mcp_tool_definitions();
        let names: Vec<&str> = tools
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(
            names,
            vec![
                "desktop_inspect",
                "desktop_act_batch",
                "desktop_locate_visual",
                "desktop_list_skills",
                "desktop_record_skill",
            ]
        );
    }

    #[test]
    fn bearer_authorization_rejects_missing_or_mismatched_tokens() {
        let mut headers = HeaderMap::new();
        assert!(!is_authorized(&headers, "secret-token"));
        headers.insert(header::AUTHORIZATION, "Bearer wrong".parse().unwrap());
        assert!(!is_authorized(&headers, "secret-token"));
        headers.insert(header::AUTHORIZATION, "Bearer secret-token".parse().unwrap());
        assert!(is_authorized(&headers, "secret-token"));
    }
}
