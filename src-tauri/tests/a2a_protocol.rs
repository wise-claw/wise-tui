//! Comprehensive end-to-end A2A (Agent2Agent) protocol tests:
//! - Protocol schema compatibility (A2A v0.3 & v1.0, extensions, push notifications)
//! - SQLite persistence (`075_a2a_protocol.sql` + `076_a2a_enhancements.sql`)
//! - Outbound file/data part assembly & base64 encoding
//! - Axum A2A Server HTTP + JSON-RPC 2.0 + HTTP+JSON REST (`/v1/...`) + CORS + Hop Guard + SSE

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use axum::body::{to_bytes, Body};
use axum::http::{Method, Request, StatusCode};
use rusqlite::Connection;
use serde_json::{json, Value};
use tower::ServiceExt;

use tauri_app_lib::a2a::client::{
    assemble_message_parts, normalize_rpc_result_to_task, resolve_outbound_file_part,
    A2aOutboundFileSpec,
};
use tauri_app_lib::a2a::protocol::{
    build_hub_agent_card, build_local_agent_card, candidate_card_urls, extract_text_from_parts,
    resolve_rpc_endpoint_from_card, AgentCard, AgentInterface, AgentSkill, Artifact, Message, Part,
    PushNotificationConfig, Role, TaskListParams, TaskListResult, TaskPushNotificationConfig,
    TaskState, A2A_HOP_HEADER, A2A_PROTOCOL_VERSION, A2A_VERSION_HEADER, ERR_HOP_LIMIT_EXCEEDED,
    ERR_TASK_NOT_CANCELABLE, ERR_TASK_NOT_FOUND, MAX_A2A_HOP_DEPTH,
};
use tauri_app_lib::a2a::server::{build_router, A2aBackend};
use tauri_app_lib::a2a::storage::{
    self, A2aServerConfig, A2aTaskRecord, SaveA2aRemoteAgentInput,
};

const MIGRATION_075: &str = include_str!("../migrations/075_a2a_protocol.sql");
const MIGRATION_076: &str = include_str!("../migrations/076_a2a_enhancements.sql");

// ── 1. Protocol & Rich Parts Tests ──

#[test]
fn protocol_parses_v03_and_v10_and_encodes_file_and_data_parts() {
    assert_eq!(TaskState::parse("completed"), TaskState::Completed);
    assert_eq!(TaskState::parse("TASK_STATE_COMPLETED"), TaskState::Completed);
    assert_eq!(TaskState::parse("INPUT_REQUIRED"), TaskState::InputRequired);
    assert_eq!(TaskState::parse("input-required"), TaskState::InputRequired);
    assert_eq!(TaskState::parse("cancelled"), TaskState::Canceled);

    assert_eq!(Role::parse("ROLE_USER"), Role::User);
    assert_eq!(Role::parse("ROLE_AGENT"), Role::Agent);

    let p_v03: Part = serde_json::from_value(json!({ "kind": "text", "text": "hello v0.3" })).unwrap();
    let p_v02: Part = serde_json::from_value(json!({ "type": "text", "text": "hello v0.2" })).unwrap();
    let p_v10: Part = serde_json::from_value(json!({ "text": "hello v1.0" })).unwrap();
    let p_data: Part = serde_json::from_value(json!({ "kind": "data", "data": { "x": 1 } })).unwrap();
    let combined = extract_text_from_parts(&[p_v03, p_v02, p_v10, p_data]);
    assert!(combined.contains("hello v0.3"));
    assert!(combined.contains("hello v0.2"));
    assert!(combined.contains("hello v1.0"));
    assert!(combined.contains("\"x\": 1"));

    // Temp file -> base64 FilePart
    let tmp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(tmp.path(), b"sample-file-payload").unwrap();
    let file_part = resolve_outbound_file_part(&A2aOutboundFileSpec {
        path: Some(tmp.path().to_string_lossy().into_owned()),
        name: Some("notes.txt".into()),
        ..Default::default()
    })
    .unwrap();
    let parts = assemble_message_parts("Please inspect", Some(&json!({"priority": "high"})), vec![file_part]).unwrap();
    assert_eq!(parts.len(), 3);
    let summary = extract_text_from_parts(&parts);
    assert!(summary.contains("Please inspect"));
    assert!(summary.contains("\"priority\": \"high\""));
    assert!(summary.contains("[file: notes.txt]"));

    let urls = candidate_card_urls("http://127.0.0.1:9321").unwrap();
    assert_eq!(urls[0], "http://127.0.0.1:9321/.well-known/agent-card.json");
    assert_eq!(urls[1], "http://127.0.0.1:9321/.well-known/agent.json");
    assert_eq!(urls[2], "http://127.0.0.1:9321/v1/card");

    let card_v10 = AgentCard {
        name: "V1 Agent".into(),
        supported_interfaces: vec![AgentInterface {
            url: "https://v1.example.com/a2a/rpc".into(),
            transport: "JSON-RPC".into(),
        }],
        ..Default::default()
    };
    assert_eq!(
        resolve_rpc_endpoint_from_card(&card_v10, "https://v1.example.com/.well-known/agent-card.json"),
        "https://v1.example.com/a2a/rpc"
    );
}

// ── 2. SQLite Storage, Pagination, Cleanup & Push Config Tests ──

#[test]
fn storage_crud_pagination_cleanup_and_push_configs() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(MIGRATION_075).unwrap();
    conn.execute_batch(MIGRATION_076).unwrap();

    let saved = storage::upsert_remote_agent(
        &conn,
        &SaveA2aRemoteAgentInput {
            name: "Calendar Agent".into(),
            description: "Manages meetings".into(),
            endpoint_url: "http://127.0.0.1:8080/a2a".into(),
            card_url: "http://127.0.0.1:8080/.well-known/agent-card.json".into(),
            auth_type: Some("bearer".into()),
            auth_token: Some("secret-123".into()),
            enabled: Some(true),
            last_status: Some("online".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(saved.name, "Calendar Agent");

    let now = chrono::Utc::now().timestamp_millis();
    for idx in 1..=3 {
        let task = A2aTaskRecord {
            id: format!("a2a-in-test-{idx}"),
            direction: "inbound".into(),
            remote_agent_id: None,
            remote_agent_name: Some("Reviewer".into()),
            local_agent_id: Some("local-1".into()),
            context_id: "ctx-shared".into(),
            remote_task_id: None,
            requirement_id: None,
            state: if idx < 3 {
                TaskState::Completed
            } else {
                TaskState::Working
            },
            request_text: format!("Req {idx}"),
            response_text: format!("Resp {idx}"),
            messages: vec![Message::user_text(format!("Req {idx}"), Some("ctx-shared".into()), None)],
            artifacts: vec![Artifact {
                artifact_id: format!("art-{idx}"),
                name: Some("response".into()),
                description: None,
                parts: vec![Part::text(format!("Resp {idx}"))],
                metadata: None,
            }],
            error_message: None,
            metadata: json!({}),
            duration_ms: Some(125 * idx),
            created_at: now + idx,
            updated_at: now + idx,
        };
        storage::save_task_record(&conn, &task).unwrap();
    }

    // Paginated `list_inbound_protocol_tasks`
    let page1 = storage::list_inbound_protocol_tasks(
        &conn,
        Some("local-1"),
        &TaskListParams {
            context_id: Some("ctx-shared".into()),
            page_size: Some(2),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(page1.total_size, 3);
    assert_eq!(page1.tasks.len(), 2);
    assert_eq!(page1.next_page_token, "2");

    // Push notification config CRUD
    let push_saved = storage::save_push_notification_config(
        &conn,
        "a2a-in-test-3",
        &PushNotificationConfig {
            id: Some("pnc-1".into()),
            url: "https://webhook.example.com/a2a".into(),
            token: Some("notify-tok".into()),
            authentication: None,
        },
    )
    .unwrap();
    assert_eq!(push_saved.url, "https://webhook.example.com/a2a");
    storage::record_push_delivery_result(&conn, "pnc-1", "delivered", None).unwrap();
    let push_list = storage::list_push_notification_configs(&conn, "a2a-in-test-3").unwrap();
    assert_eq!(push_list.len(), 1);
    assert_eq!(push_list[0].last_delivery_status.as_deref(), Some("delivered"));

    // Clear finished tasks leaves the active Working task intact
    let cleared = storage::clear_finished_tasks(&conn, Some("inbound")).unwrap();
    assert_eq!(cleared, 2);
    let remaining = storage::list_task_records(&conn, Some("inbound"), None, 20).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, "a2a-in-test-3");
}

// ── 3. End-to-End HTTP + JSON-RPC + REST + CORS + Hop Guard + SSE Tests ──

struct MockA2aBackend {
    base_url: String,
    cfg: A2aServerConfig,
    tasks: Mutex<HashMap<String, A2aTaskRecord>>,
    push_configs: Mutex<HashMap<String, Vec<TaskPushNotificationConfig>>>,
}

#[async_trait]
impl A2aBackend for MockA2aBackend {
    async fn server_config(&self) -> Result<A2aServerConfig, String> {
        Ok(self.cfg.clone())
    }

    async fn base_url(&self) -> String {
        self.base_url.clone()
    }

    async fn hub_agent_card(&self) -> Result<AgentCard, String> {
        Ok(build_hub_agent_card(
            &self.base_url,
            &self.cfg.auth_mode,
            &[(
                "reviewer".into(),
                "代码评审官".into(),
                "负责自动化代码审查".into(),
                "global".into(),
            )],
        ))
    }

    async fn list_local_agent_cards(&self) -> Result<Vec<(String, AgentCard)>, String> {
        let card = build_local_agent_card(
            &self.base_url,
            &self.cfg.auth_mode,
            "reviewer",
            "代码评审官",
            "负责自动化代码审查",
            "global",
            vec![AgentSkill {
                id: "code-review".into(),
                name: "代码审查".into(),
                description: "检查安全与性能问题".into(),
                tags: vec!["review".into()],
                ..Default::default()
            }],
        );
        Ok(vec![("reviewer".into(), card)])
    }

    async fn local_agent_card(&self, agent_id: &str) -> Result<Option<AgentCard>, String> {
        Ok(self
            .list_local_agent_cards()
            .await?
            .into_iter()
            .find(|(id, _)| id == agent_id)
            .map(|(_, c)| c))
    }

    async fn dispatch_inbound_message(
        &self,
        target_agent_id: Option<String>,
        params: tauri_app_lib::a2a::protocol::MessageSendParams,
        hop_depth: u32,
    ) -> Result<A2aTaskRecord, (i64, String)> {
        if hop_depth > MAX_A2A_HOP_DEPTH {
            return Err((ERR_HOP_LIMIT_EXCEEDED, "Max hop depth exceeded".into()));
        }
        let text = extract_text_from_parts(&params.message.parts);
        let now = chrono::Utc::now().timestamp_millis();
        let id = params
            .message
            .task_id
            .clone()
            .unwrap_or_else(|| format!("mock-task-{}", uuid::Uuid::new_v4().simple()));
        let ctx = params
            .message
            .context_id
            .clone()
            .unwrap_or_else(|| "ctx-mock".into());
        let stay_working = text.contains("[LONG]");
        let reply = if stay_working {
            String::new()
        } else {
            format!(
                "ACK from {}: {}",
                target_agent_id.as_deref().unwrap_or("hub"),
                text
            )
        };
        let state = if stay_working {
            TaskState::Working
        } else {
            TaskState::Completed
        };
        let mut messages = vec![params.message.clone()];
        let mut artifacts = Vec::new();
        if !reply.is_empty() {
            messages.push(Message::agent_text(
                reply.clone(),
                Some(ctx.clone()),
                Some(id.clone()),
            ));
            artifacts.push(Artifact {
                artifact_id: format!("art-{id}"),
                name: Some("response".into()),
                description: Some("Mock response".into()),
                parts: vec![Part::text(reply.clone())],
                metadata: None,
            });
        }
        let rec = A2aTaskRecord {
            id: id.clone(),
            direction: "inbound".into(),
            remote_agent_id: None,
            remote_agent_name: Some("代码评审官".into()),
            local_agent_id: target_agent_id.or(Some("reviewer".into())),
            context_id: ctx,
            remote_task_id: None,
            requirement_id: None,
            state,
            request_text: text,
            response_text: reply,
            messages,
            artifacts,
            error_message: None,
            metadata: params.metadata.unwrap_or_else(|| json!({})),
            duration_ms: Some(12),
            created_at: now,
            updated_at: now,
        };
        self.tasks.lock().unwrap().insert(id, rec.clone());
        Ok(rec)
    }

    async fn get_task_record(&self, task_id: &str) -> Result<Option<A2aTaskRecord>, String> {
        Ok(self.tasks.lock().unwrap().get(task_id).cloned())
    }

    async fn list_tasks(
        &self,
        _target_agent_id: Option<String>,
        params: TaskListParams,
    ) -> Result<TaskListResult, String> {
        let map = self.tasks.lock().unwrap();
        let tasks: Vec<_> = map
            .values()
            .filter(|t| {
                params
                    .context_id
                    .as_deref()
                    .map_or(true, |c| t.context_id == c)
            })
            .map(|r| r.to_protocol_task(params.history_length))
            .collect();
        let total = tasks.len() as u32;
        Ok(TaskListResult {
            tasks,
            next_page_token: String::new(),
            page_size: params.page_size.unwrap_or(20),
            total_size: total,
        })
    }

    async fn cancel_task_record(&self, task_id: &str) -> Result<A2aTaskRecord, (i64, String)> {
        let mut map = self.tasks.lock().unwrap();
        let Some(rec) = map.get_mut(task_id) else {
            return Err((ERR_TASK_NOT_FOUND, format!("Task not found: {task_id}")));
        };
        if rec.state.is_terminal() {
            return Err((ERR_TASK_NOT_CANCELABLE, "Task already terminal".into()));
        }
        rec.state = TaskState::Canceled;
        Ok(rec.clone())
    }

    async fn set_push_config(
        &self,
        task_id: &str,
        mut cfg: PushNotificationConfig,
    ) -> Result<TaskPushNotificationConfig, (i64, String)> {
        if !self.tasks.lock().unwrap().contains_key(task_id) {
            return Err((ERR_TASK_NOT_FOUND, "Task not found".into()));
        }
        if cfg.id.is_none() {
            cfg.id = Some(format!("pnc-{task_id}"));
        }
        let item = TaskPushNotificationConfig {
            task_id: task_id.to_string(),
            push_notification_config: cfg,
        };
        self.push_configs
            .lock()
            .unwrap()
            .entry(task_id.to_string())
            .or_default()
            .push(item.clone());
        Ok(item)
    }

    async fn get_push_config(
        &self,
        task_id: &str,
        config_id: Option<String>,
    ) -> Result<TaskPushNotificationConfig, (i64, String)> {
        let map = self.push_configs.lock().unwrap();
        let list = map
            .get(task_id)
            .ok_or_else(|| (ERR_TASK_NOT_FOUND, "No push config".into()))?;
        let found = match config_id {
            Some(cid) => list
                .iter()
                .find(|x| x.push_notification_config.id.as_deref() == Some(cid.as_str())),
            None => list.first(),
        };
        found
            .cloned()
            .ok_or_else(|| (ERR_TASK_NOT_FOUND, "Config not found".into()))
    }

    async fn list_push_configs(
        &self,
        task_id: &str,
    ) -> Result<Vec<TaskPushNotificationConfig>, (i64, String)> {
        Ok(self
            .push_configs
            .lock()
            .unwrap()
            .get(task_id)
            .cloned()
            .unwrap_or_default())
    }

    async fn delete_push_config(
        &self,
        task_id: &str,
        config_id: &str,
    ) -> Result<(), (i64, String)> {
        let mut map = self.push_configs.lock().unwrap();
        let Some(list) = map.get_mut(task_id) else {
            return Err((ERR_TASK_NOT_FOUND, "Not found".into()));
        };
        let before = list.len();
        list.retain(|x| x.push_notification_config.id.as_deref() != Some(config_id));
        if list.len() == before {
            return Err((ERR_TASK_NOT_FOUND, "Config not found".into()));
        }
        Ok(())
    }
}

#[tokio::test]
async fn end_to_end_a2a_server_jsonrpc_rest_cors_push_and_sse_flow() {
    let base_url = "http://127.0.0.1:9321".to_string();
    let secret = "wise-test-token-42";

    let cfg = A2aServerConfig {
        enabled: true,
        host: "127.0.0.1".into(),
        port: 9321,
        auth_mode: "bearer".into(),
        auth_token: secret.into(),
        ..Default::default()
    };

    let backend: Arc<dyn A2aBackend> = Arc::new(MockA2aBackend {
        base_url: base_url.clone(),
        cfg,
        tasks: Mutex::new(HashMap::new()),
        push_configs: Mutex::new(HashMap::new()),
    });
    let router = build_router(backend);

    // 1. CORS OPTIONS Preflight + A2A-Version header
    let preflight = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/a2a")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        preflight
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "*"
    );
    assert_eq!(
        preflight.headers().get(A2A_VERSION_HEADER).unwrap(),
        A2A_PROTOCOL_VERSION
    );

    // 2. Discover Hub Agent Card via well-known, legacy, and REST `/v1/card`
    for path in ["/.well-known/agent-card.json", "/.well-known/agent.json", "/v1/card"] {
        let res = router
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
        let card: AgentCard = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(card.name, "Wise AI Workbench");
        assert!(card.capabilities.streaming);
        assert!(card.capabilities.push_notifications);
        assert_eq!(card.supported_interfaces.len(), 2);
    }

    // 3. JSON-RPC `message/send` + `tasks/list` + `pushNotificationConfig` lifecycle
    let rpc_send_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "message/send",
        "params": {
            "message": {
                "role": "user",
                "contextId": "ctx-pr-101",
                "parts": [{ "kind": "text", "text": "请评审 PR #101" }]
            },
            "configuration": { "blocking": true }
        }
    });
    let send_res = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/a2a/agents/reviewer")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {secret}"))
                .body(Body::from(rpc_send_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let send_json: Value =
        serde_json::from_slice(&to_bytes(send_res.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    let task = normalize_rpc_result_to_task(send_json["result"].clone(), "fb", "ctx-pr-101", None)
        .unwrap();
    assert_eq!(task.status.state, TaskState::Completed);

    // JSON-RPC `tasks/list`
    let list_body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tasks/list",
        "params": { "contextId": "ctx-pr-101" }
    });
    let list_res = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/a2a")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {secret}"))
                .body(Body::from(list_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let list_json: Value =
        serde_json::from_slice(&to_bytes(list_res.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(list_json["result"]["totalSize"], 1);

    // JSON-RPC `tasks/pushNotificationConfig/set` -> `get` -> `delete`
    let set_push_body = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tasks/pushNotificationConfig/set",
        "params": {
            "taskId": task.id,
            "pushNotificationConfig": {
                "id": "cfg-1",
                "url": "https://callback.example.com/a2a",
                "token": "cb-tok"
            }
        }
    });
    let set_push_res = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/a2a")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {secret}"))
                .body(Body::from(set_push_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let set_push_json: Value =
        serde_json::from_slice(&to_bytes(set_push_res.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    assert_eq!(
        set_push_json["result"]["pushNotificationConfig"]["url"],
        "https://callback.example.com/a2a"
    );

    let del_push_body = json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tasks/pushNotificationConfig/delete",
        "params": { "id": task.id, "pushNotificationConfigId": "cfg-1" }
    });
    let del_push_res = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/a2a")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {secret}"))
                .body(Body::from(del_push_body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let del_push_json: Value =
        serde_json::from_slice(&to_bytes(del_push_res.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    assert!(del_push_json.get("error").is_none());

    // 4. HTTP+JSON REST Binding (`/v1/message:send` -> `/v1/tasks/{id}` -> `/v1/tasks/{id}:cancel`)
    let rest_send_payload = json!({
        "message": {
            "role": "user",
            "contextId": "ctx-rest",
            "parts": [{ "kind": "text", "text": "[LONG] REST async task" }]
        },
        "configuration": { "blocking": false }
    });
    let rest_send_res = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/message:send")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {secret}"))
                .body(Body::from(rest_send_payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rest_send_res.status(), StatusCode::OK);
    let rest_task: Value =
        serde_json::from_slice(&to_bytes(rest_send_res.into_body(), 1024 * 1024).await.unwrap())
            .unwrap();
    let rest_task_id = rest_task["id"].as_str().unwrap().to_string();
    assert_eq!(rest_task["status"]["state"], "working");

    let rest_get_res = router
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!("/v1/tasks/{rest_task_id}"))
                .header("authorization", format!("Bearer {secret}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rest_get_res.status(), StatusCode::OK);

    let rest_cancel_res = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/v1/tasks/{rest_task_id}:cancel"))
                .header("authorization", format!("Bearer {secret}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rest_cancel_res.status(), StatusCode::OK);
    let rest_canceled: Value = serde_json::from_slice(
        &to_bytes(rest_cancel_res.into_body(), 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(rest_canceled["status"]["state"], "canceled");

    // 5. Hop-Depth Loop Protection (`X-Wise-A2A-Hop: 9` -> HTTP 508 on REST / `-32010` on JSON-RPC)
    let loop_res = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/message:send")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {secret}"))
                .header(A2A_HOP_HEADER, "9")
                .body(Body::from(rest_send_payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(loop_res.status(), StatusCode::LOOP_DETECTED);

    // 6. SSE Streaming on `/v1/message:stream`
    let stream_payload = json!({
        "message": {
            "role": "user",
            "contextId": "ctx-sse",
            "parts": [{ "kind": "text", "text": "REST 流式测试" }]
        }
    });
    let stream_res = router
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/message:stream")
                .header("content-type", "application/json")
                .header("accept", "text/event-stream")
                .header("authorization", format!("Bearer {secret}"))
                .body(Body::from(stream_payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stream_res.status(), StatusCode::OK);
    let sse_text = String::from_utf8(
        to_bytes(stream_res.into_body(), 1024 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(sse_text.contains("artifact-update"));
    assert!(sse_text.contains("status-update"));
    assert!(sse_text.contains("REST 流式测试"));
}

// ── 4. Global A2A Interconnection for Wise-Created Agents (Global + Repository) ──

#[test]
fn wise_created_agents_support_global_a2a_interconnection() {
    use rusqlite::params;
    use tauri_app_lib::collaboration::{
        agents::{AgentConfig, SkillBinding},
        bridge::{self, Step},
        management, repo_directory,
        requirements::{self, DispatchIntentInput},
        runtime,
        scheduler::{self, ClaimInput, FinishInput},
        RepoInfo,
    };

    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    for sql in [
        include_str!("../migrations/001_init.sql"),
        include_str!("../migrations/003_projects_and_settings.sql"),
        include_str!("../migrations/014_project_repository_display_order.sql"),
        include_str!("../migrations/024_skills_external_path.sql"),
        include_str!("../migrations/025_mcp_server.sql"),
        include_str!("../migrations/054_collaboration.sql"),
        include_str!("../migrations/055_agent_groups.sql"),
        include_str!("../migrations/057_global_agent_automation.sql"),
        include_str!("../migrations/056_agent_groups_runtime.sql"),
        include_str!("../migrations/058_agent_immediate_use.sql"),
        include_str!("../migrations/061_bot_workbench.sql"),
        include_str!("../migrations/074_bot_studio_orchestration.sql"),
        MIGRATION_075,
        MIGRATION_076,
    ] {
        conn.execute_batch(sql).unwrap();
    }

    // 1. Default A2A server config is enabled & auto_start out of the box
    let srv_cfg = storage::load_server_config(&conn).unwrap();
    assert!(srv_cfg.enabled, "Wise A2A bus should be enabled by default");
    assert!(
        srv_cfg.auto_start,
        "Wise A2A bus should auto-start by default"
    );
    assert!(srv_cfg.expose_all_enabled);

    // 2. Seed a Wise Global Agent + a Wise Repository Agent + an External A2A Agent
    let mut global_cfg = AgentConfig::default();
    global_cfg.scope = "global".into();
    global_cfg.run_policy.isolation = "best_effort".into();
    global_cfg.skill_bindings.push(SkillBinding {
        id: "arch-audit".into(),
        label: "架构安全评审".into(),
        source_path: None,
        version: None,
        required: false,
        repository_ids: vec![],
        params: json!({}),
    });
    let global_cfg_json = serde_json::to_string(&global_cfg).unwrap();

    let mut repo_cfg = AgentConfig::default();
    repo_cfg.scope = "repository".into();
    repo_cfg.run_policy.isolation = "best_effort".into();
    repo_cfg.agents_md = "负责 API 仓库契约检查与代码审查".into();
    let repo_cfg_json = serde_json::to_string(&repo_cfg).unwrap();

    conn.execute(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj-core', '核心平台', 0, 0)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO project_repositories (project_id, repository_id, created_at, display_order) VALUES ('proj-core', 101, 0, 0)",
        [],
    )
    .unwrap();

    for (id, name, desc, cfg_json) in [
        (
            "agent-global-sec",
            "安全架构师",
            "全局跨工作区安全与合规评审智能体",
            global_cfg_json.as_str(),
        ),
        (
            "agent-repo-api",
            "接口守门员",
            "负责后端 API 仓库接口兼容性审查",
            repo_cfg_json.as_str(),
        ),
    ] {
        conn.execute(
            "INSERT INTO repository_agent_profiles (
                id, name, description, status, active_revision, draft_json, draft_updated_at, row_version, auth_version, created_at, updated_at
             ) VALUES (?1, ?2, ?3, 'enabled', 1, ?4, 1000, 1, 1, 1000, 1000)",
            params![id, name, desc, cfg_json],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO repository_agent_revisions (
                agent_id, revision, config_json, config_hash, source, note, created_at
             ) VALUES (?1, 1, ?2, 'hash-v1', 'publish', 'v1', 1000)",
            params![id, cfg_json],
        )
        .unwrap();
    }

    conn.execute(
        "INSERT INTO repository_agent_bindings (
            id, agent_id, project_id, repository_id, responsibility, role_tags_json, access_scope, override_json, is_default, status, auth_version, created_at, updated_at
         ) VALUES ('bind-api-1', 'agent-repo-api', 'proj-core', 101, '负责 API 服务', '[\"backend\"]', 'read_write', '{}', 1, 'active', 1, 1000, 1000)",
        [],
    )
    .unwrap();

    let ext = storage::upsert_remote_agent(
        &conn,
        &SaveA2aRemoteAgentInput {
            name: "Cloud Billing Agent".into(),
            description: "External FinOps agent".into(),
            endpoint_url: "https://finops.example.com/a2a".into(),
            card_url: "https://finops.example.com/.well-known/agent-card.json".into(),
            enabled: Some(true),
            last_status: Some("online".into()),
            ..Default::default()
        },
    )
    .unwrap();

    // 3. Global A2A peer directory exposes both Wise-created agents (`local:*`) and external agents
    let peers = storage::list_global_a2a_peers(&conn, Some(9455), true).unwrap();
    assert_eq!(peers.len(), 3);
    let sec_peer = peers
        .iter()
        .find(|p| p.id == "local:agent-global-sec")
        .expect("Wise global agent should be registered on A2A bus");
    assert_eq!(sec_peer.scope, "global");
    assert_eq!(
        sec_peer.endpoint_url,
        "http://127.0.0.1:9455/a2a/agents/agent-global-sec"
    );
    assert!(sec_peer.skills.iter().any(|s| s.name == "架构安全评审"));

    let repo_peer = peers
        .iter()
        .find(|p| p.id == "local:agent-repo-api")
        .expect("Wise repository agent should be registered on A2A bus");
    assert_eq!(repo_peer.scope, "repository");
    assert_eq!(
        repo_peer.endpoint_url,
        "http://127.0.0.1:9455/a2a/agents/agent-repo-api"
    );

    // 4. Unified target resolver resolves `local:<id>`, bare `<id>`, Chinese name, external ID, and URL
    let r_by_prefix = storage::resolve_a2a_target(&conn, Some(9455), "local:agent-global-sec")
        .unwrap()
        .unwrap();
    assert_eq!(r_by_prefix.source, "local");
    assert_eq!(
        r_by_prefix.endpoint_url,
        "http://127.0.0.1:9455/a2a/agents/agent-global-sec"
    );

    let r_by_bare_id = storage::resolve_a2a_target(&conn, Some(9455), "agent-repo-api")
        .unwrap()
        .unwrap();
    assert_eq!(r_by_bare_id.peer_id, "local:agent-repo-api");
    assert_eq!(
        r_by_bare_id.target_local_agent_id.as_deref(),
        Some("agent-repo-api")
    );

    let r_by_cn_name = storage::resolve_a2a_target(&conn, Some(9455), "安全架构师")
        .unwrap()
        .unwrap();
    assert_eq!(r_by_cn_name.peer_id, "local:agent-global-sec");

    let r_by_ext = storage::resolve_a2a_target(&conn, Some(9455), &ext.id)
        .unwrap()
        .unwrap();
    assert_eq!(r_by_ext.source, "remote");

    // 5. Inbound A2A execution on a Wise Repository Agent (`origin_session_id = "wise-a2a"`):
    //    creates a direct `a2aTask: true` implement task, exposes global A2A peers in prompt & CLI,
    //    settles directly to `done` on reply, and syncs response back to `a2a_tasks`.
    let repo_dir = std::env::temp_dir().join(format!(
        "wise-a2a-repo-test-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&repo_dir).unwrap();
    let repos = repo_directory([RepoInfo {
        id: 101,
        name: "api-service".into(),
        path: repo_dir.to_string_lossy().into_owned(),
        role_tags: vec!["backend".into()],
    }]);
    let matrix = runtime::load_matrix(&conn).unwrap();

    let dispatched = requirements::dispatch_to_agent(
        &conn,
        &DispatchIntentInput {
            request_id: "a2a-req-repo-1".into(),
            origin_session_id: Some("wise-a2a".into()),
            agent_id: "agent-repo-api".into(),
            mode: "execute".into(),
            body: "请检查 /v1/orders 接口的向后兼容性并给出结论".into(),
            ..Default::default()
        },
        &repos,
        &matrix,
    )
    .unwrap();
    let req_id = dispatched.requirement_id.expect("execute mode creates requirement");

    // Link inbound A2A task record to this requirement
    let now = chrono::Utc::now().timestamp_millis();
    let inbound_task = A2aTaskRecord {
        id: "a2a-in-repo-1".into(),
        direction: "inbound".into(),
        remote_agent_id: None,
        remote_agent_name: Some("local:agent-global-sec".into()),
        local_agent_id: Some("agent-repo-api".into()),
        context_id: "ctx-cross-agent-1".into(),
        remote_task_id: None,
        requirement_id: Some(req_id.clone()),
        state: TaskState::Working,
        request_text: "请检查 /v1/orders 接口的向后兼容性并给出结论".into(),
        response_text: String::new(),
        messages: vec![Message::user_text(
            "请检查 /v1/orders 接口的向后兼容性并给出结论",
            Some("ctx-cross-agent-1".into()),
            Some("a2a-in-repo-1".into()),
        )],
        artifacts: vec![],
        error_message: None,
        metadata: json!({}),
        duration_ms: None,
        created_at: now,
        updated_at: now,
    };
    storage::save_task_record(&conn, &inbound_task).unwrap();

    // Claim the task and inspect its prompt + bridge CLI `a2a-agents` + management `a2a.peers`
    let claimed = scheduler::claim_next(
        &conn,
        &ClaimInput {
            lease_owner: "test-a2a".into(),
            global_limit: Some(4),
            requirement_id: Some(req_id.clone()),
            task_id: None,
            known_mcp_server_ids: None,
        },
        &repos,
        &matrix,
    )
    .unwrap()
    .claimed
    .expect("A2A repository task should be immediately ready & claimable");

    assert_eq!(claimed.task.kind, "implement");
    assert_eq!(claimed.task.spec["a2aTask"], json!(true));

    assert!(
        claimed.prompt.contains("安全架构师"),
        "Prompt should inject other Wise agents on the global A2A bus"
    );
    assert!(
        claimed.prompt.contains("Cloud Billing Agent"),
        "Prompt should inject external A2A agents"
    );
    assert!(claimed.prompt.contains("a2a-send"));

    let Step::Done(cli_agents) =
        bridge::agent_command(&conn, &repos, &claimed.attempt, "a2a-agents", &json!({})).unwrap()
    else {
        panic!("expected Step::Done from a2a-agents");
    };
    let visible_peers = cli_agents["agents"].as_array().unwrap();
    assert_eq!(
        visible_peers.len(),
        2,
        "a2a-agents returns all other Wise local + external A2A peers (excluding self)"
    );
    assert!(visible_peers
        .iter()
        .any(|p| p["id"] == "local:agent-global-sec"));
    assert!(visible_peers
        .iter()
        .any(|p| p["name"] == "Cloud Billing Agent"));

    assert!(management::COMMANDS.contains(&"a2a.peers"));
    assert!(management::COMMANDS.contains(&"a2a.send"));

    // Confirm launch, bind session, and finish attempt with direct reply (no manual `verifying` block)
    let launch =
        scheduler::confirm_launch(&conn, &claimed.attempt.id, claimed.attempt.fencing_token)
            .unwrap();
    assert!(launch.proceed);
    scheduler::bind_session(
        &conn,
        &claimed.attempt.id,
        claimed.attempt.fencing_token,
        "sess-a2a-repo-1",
    )
    .unwrap();
    scheduler::finish_attempt(
        &conn,
        &FinishInput {
            attempt_id: claimed.attempt.id.clone(),
            fencing_token: claimed.attempt.fencing_token,
            outcome: "completed".into(),
            message: None,
            reply: Some("审查通过：/v1/orders 新增字段均为可选字段，100% 向后兼容。".into()),
            duration_ms: Some(320),
            tokens: Some(512),
        },
    )
    .unwrap();

    // Sync inbound A2A task from collaboration requirement -> should be `Completed` with reply & artifact
    let synced = storage::sync_inbound_task_from_collab(&conn, "a2a-in-repo-1")
        .unwrap()
        .expect("inbound task exists");
    assert_eq!(synced.state, TaskState::Completed);
    assert!(synced.response_text.contains("100% 向后兼容"));
    assert_eq!(synced.artifacts.len(), 1);
    assert_eq!(synced.messages.len(), 2);

    let _ = std::fs::remove_dir_all(&repo_dir);
}
