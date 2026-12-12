//! OpenAI Codex CLI execution (`codex exec`) for Wise main / member sessions.

use crate::child_slot_wait::wait_child_slot_exit_status;
use crate::claude_commands::{ClaudeProcessState, ClaudeSessionRegistry};
use crate::claude_events::{
    emit_adapted_stream_payload, CLAUDE_STREAM_EVENT_COMPLETE, CLAUDE_STREAM_EVENT_OUTPUT,
};
use crate::claude_model_profiles::ensure_codex_profile_applied_for_model;
use crate::codex_binary::{apply_codex_child_env, codex_merged_path_env, find_codex_binary};
use crate::codex_stream_adapter::{map_codex_exec_stdout_line, CodexStdoutMap};
use crate::wise_db::WiseDb;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex as TokioMutex;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexAuthStatus {
    ready: bool,
    mode: String,
    detail: String,
}

fn parse_codex_login_status(success: bool, output: &str) -> CodexAuthStatus {
    let detail = output.trim();
    if !success {
        return CodexAuthStatus {
            ready: false,
            mode: "missing".to_string(),
            detail: if detail.is_empty() {
                "Codex 尚未登录".to_string()
            } else {
                detail.to_string()
            },
        };
    }
    let lower = detail.to_lowercase();
    let mode = if lower.contains("chatgpt") {
        "chatgpt"
    } else if lower.contains("api key") || lower.contains("apikey") {
        "api_key"
    } else {
        "authenticated"
    };
    CodexAuthStatus {
        ready: true,
        mode: mode.to_string(),
        detail: if detail.is_empty() {
            "Codex 已认证".to_string()
        } else {
            detail.to_string()
        },
    }
}

fn auth_map_has_api_key(auth: &serde_json::Map<String, serde_json::Value>) -> bool {
    auth.get("OPENAI_API_KEY")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .is_some()
}

fn api_key_is_configured() -> bool {
    let envelope = crate::codex_config_dir::read_codex_profile_envelope();
    auth_map_has_api_key(&envelope.auth)
        || std::env::var("OPENAI_API_KEY")
            .map(|key| !key.trim().is_empty())
            .unwrap_or(false)
}

async fn query_codex_auth_status() -> Result<CodexAuthStatus, String> {
    let codex_path = find_codex_binary()?;
    let path_env = codex_merged_path_env();
    let mut cmd = Command::new(codex_path);
    cmd.arg("login").arg("status");
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    apply_codex_child_env(&mut cmd, &path_env);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("读取 Codex 登录状态失败: {e}"))?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let status = parse_codex_login_status(output.status.success(), &text);
    if status.ready || !api_key_is_configured() {
        return Ok(status);
    }

    // `codex login status` only reports the CLI's stored login session. An API
    // key can also be supplied by auth.json or the process environment, and is
    // a valid Codex credential even when the CLI reports "Not logged in".
    Ok(CodexAuthStatus {
        ready: true,
        mode: "api_key".to_string(),
        detail: "已配置 OpenAI Platform API Key".to_string(),
    })
}

/// Wise 内的 Codex 认证预检。只返回状态与可展示说明，不返回任何凭据。
#[tauri::command]
pub(crate) async fn codex_auth_status() -> Result<CodexAuthStatus, String> {
    query_codex_auth_status().await
}

/// 从 Wise 启动 Codex 官方 ChatGPT 登录；CLI 会在系统浏览器完成 OAuth。
#[tauri::command]
pub(crate) async fn codex_login_chatgpt() -> Result<CodexAuthStatus, String> {
    let codex_path = find_codex_binary()?;
    let path_env = codex_merged_path_env();
    let mut cmd = Command::new(codex_path);
    cmd.arg("login");
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    apply_codex_child_env(&mut cmd, &path_env);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("启动 Codex 登录失败: {e}"))?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    if !output.status.success() {
        let detail = text.trim();
        return Err(if detail.is_empty() {
            "Codex 登录未完成，请重试".to_string()
        } else {
            format!("Codex 登录未完成：{detail}")
        });
    }
    crate::codex_config_dir::invalidate_codex_disk_cache();
    query_codex_auth_status().await
}

/// 从 Wise 启动 Codex 官方 API key 登录；Key 通过 stdin 传给 CLI，不出现在命令行参数中。
#[tauri::command]
pub(crate) async fn codex_login_api_key(
    db: tauri::State<'_, WiseDb>,
    api_key: String,
) -> Result<CodexAuthStatus, String> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err("OpenAI Platform API Key 不能为空".to_string());
    }

    let codex_path = find_codex_binary()?;
    let path_env = codex_merged_path_env();
    let mut cmd = Command::new(codex_path);
    cmd.arg("login").arg("--with-api-key");
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    apply_codex_child_env(&mut cmd, &path_env);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 Codex API Key 登录失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(key.as_bytes())
            .await
            .map_err(|e| format!("传递 Codex API Key 失败: {e}"))?;
        stdin
            .write_all(b"\n")
            .await
            .map_err(|e| format!("提交 Codex API Key 失败: {e}"))?;
        drop(stdin);
    }

    let output = child
        .wait_with_output()
        .await
        .map_err(|e| format!("读取 Codex API Key 登录结果失败: {e}"))?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    if !output.status.success() {
        let detail = text.trim().replace(key, "[已隐藏]");
        return Err(if detail.is_empty() {
            "Codex API Key 登录未完成，请检查 Key 后重试".to_string()
        } else {
            format!("Codex API Key 登录未完成：{detail}")
        });
    }

    crate::codex_config_dir::invalidate_codex_disk_cache();
    crate::claude_model_profiles::persist_codex_api_key_to_active_openai_profile(&db, key)?;
    query_codex_auth_status().await
}

/// Codex `exec` defaults to read-only; Wise main/member chat needs repo edits in the session workdir.
const WISE_CODEX_EXEC_SANDBOX: &str = "workspace-write";

/// 默认配置 DB key：codex 启动默认沙箱/审批设置（JSON）。
/// 与前端 `WISE_CODEX_DEFAULT_SETTINGS_KEY` 一致。
pub(crate) const CODEX_DEFAULT_SETTINGS_KEY: &str = "wise.codexDefaultSettings.v1";

/// codex 启动默认设置（经 `-s`/`-c` 注入 `codex exec`，或 RPC `thread/start.config`）。
/// 字段缺省（None）时回退现状：sandbox=workspace-write、不传 approval_policy。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexDefaultSettings {
    pub sandbox_mode: Option<String>,    // read-only | workspace-write | danger-full-access
    pub approval_policy: Option<String>, // untrusted | on-request | never
}

pub(crate) fn codex_read_only_settings() -> CodexDefaultSettings {
    CodexDefaultSettings {
        sandbox_mode: Some("read-only".to_string()),
        approval_policy: Some("never".to_string()),
    }
}

/// 从 DB 读取全局 Codex 默认沙箱/审批设置；缺省或非法时返回 None。
pub(crate) fn load_codex_default_settings(db: &WiseDb) -> Option<CodexDefaultSettings> {
    db.get_setting(CODEX_DEFAULT_SETTINGS_KEY)
        .ok()
        .flatten()
        .and_then(|s| {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                serde_json::from_str::<CodexDefaultSettings>(&t).ok()
            }
        })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CodexCompletePayload {
    session_id: String,
    success: bool,
}

struct CodexSpawnParams {
    codex_path: String,
    project_path: String,
    prompt: String,
    exec_model: Option<String>,
    resume_session_id: Option<String>,
    force_new_session: bool,
    path_env: String,
    spawn_env_overrides: Option<(String, String)>,
    default_settings: Option<CodexDefaultSettings>,
}

#[derive(Clone)]
struct CodexRuntimeContext {
    app: AppHandle,
    session_id: String,
    invocation_key: Option<String>,
    project_path: String,
    prompt: String,
    exec_model: Option<String>,
    registry: ClaudeSessionRegistry,
    active_child_by_invocation_key:
        Arc<TokioMutex<HashMap<String, Arc<TokioMutex<Option<Child>>>>>>,
    active_child_by_claude_session:
        Arc<TokioMutex<HashMap<String, Arc<TokioMutex<Option<Child>>>>>>,
    codex_path: String,
    path_env: String,
    spawn_env_overrides: Option<(String, String)>,
    default_settings: Option<CodexDefaultSettings>,
}

fn normalize_codex_model(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn codex_assistant_stream_line(text: &str) -> String {
    serde_json::json!({
        "type": "assistant",
        "message": {
            "role": "assistant",
            "content": [{ "type": "text", "text": text }]
        }
    })
    .to_string()
}

fn codex_session_clear_stream_line() -> String {
    serde_json::json!({
        "type": "codex_session",
        "sessionId": "",
    })
    .to_string()
}

fn codex_init_stream_line(session_id: &str) -> String {
    serde_json::json!({
        "type": "system",
        "subtype": "init",
        "session_id": session_id,
    })
    .to_string()
}

fn emit_codex_stdout_line(app: &AppHandle, sid: &str, line: &str, invocation_key: Option<&str>) {
    emit_adapted_stream_payload(app, CLAUDE_STREAM_EVENT_OUTPUT, sid, &line, invocation_key);
}

fn emit_codex_complete(app: &AppHandle, sid: &str, success: bool, invocation_key: Option<&str>) {
    let payload = CodexCompletePayload {
        session_id: sid.to_string(),
        success,
    };
    emit_adapted_stream_payload(
        app,
        CLAUDE_STREAM_EVENT_COMPLETE,
        sid,
        &payload,
        invocation_key,
    );
}

fn normalize_codex_resume_session_id(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn append_codex_exec_shared_args(cmd: &mut Command, model: Option<&str>) {
    cmd.arg("--json");
    cmd.arg("--skip-git-repo-check");
    if let Some(model_name) = normalize_codex_model(model) {
        cmd.arg("-m").arg(model_name);
    }
}

fn resolve_codex_sandbox_mode(settings: Option<&CodexDefaultSettings>) -> &str {
    settings
        .and_then(|s| s.sandbox_mode.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(WISE_CODEX_EXEC_SANDBOX)
}

fn resolve_codex_approval_policy(settings: Option<&CodexDefaultSettings>) -> Option<&str> {
    settings
        .and_then(|s| s.approval_policy.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// `codex exec [OPTIONS] [PROMPT]` — supports sandbox + color flags.
///
/// fresh 会话按默认设置注入沙箱/审批：`-s <sandbox_mode>`（缺省 `workspace-write`）
/// + `-c approval_policy=<v>`（仅当显式配置时）。
///
/// resume 不接受 `-s`，但接受 `-c`：必须注入 `sandbox_mode`，否则早期以 read-only
/// 创建的会话会在续接时永久写不了文件。
fn append_codex_exec_fresh_args(
    cmd: &mut Command,
    model: Option<&str>,
    project_path: &str,
    settings: Option<&CodexDefaultSettings>,
) {
    cmd.arg("--color").arg("never");
    append_codex_exec_shared_args(cmd, model);
    cmd.arg("-s").arg(resolve_codex_sandbox_mode(settings));
    if let Some(policy) = resolve_codex_approval_policy(settings) {
        cmd.arg("-c").arg(format!("approval_policy={policy}"));
    }
    if !project_path.trim().is_empty() {
        cmd.arg("-C").arg(project_path.trim());
    }
}

/// `codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]` — options must precede id/prompt；无 `-s`/`--color`。
fn append_codex_exec_resume_args(
    cmd: &mut Command,
    model: Option<&str>,
    settings: Option<&CodexDefaultSettings>,
) {
    append_codex_exec_shared_args(cmd, model);
    // resume 无 `-s`：用 `-c sandbox_mode=…` 覆盖会话内可能残留的 read-only。
    cmd.arg("-c")
        .arg(format!("sandbox_mode={}", resolve_codex_sandbox_mode(settings)));
    if let Some(policy) = resolve_codex_approval_policy(settings) {
        cmd.arg("-c").arg(format!("approval_policy={policy}"));
    }
}

fn configure_codex_exec_command(
    cmd: &mut Command,
    prompt: &str,
    model: Option<&str>,
    project_path: &str,
    resume_session_id: Option<&str>,
    force_new_session: bool,
    settings: Option<&CodexDefaultSettings>,
) {
    cmd.arg("exec");
    if !force_new_session {
        if let Some(resume_id) = resume_session_id {
            cmd.arg("resume");
            append_codex_exec_resume_args(cmd, model, settings);
            cmd.arg(resume_id);
            cmd.arg(prompt);
            return;
        }
    }
    append_codex_exec_fresh_args(cmd, model, project_path, settings);
    cmd.arg(prompt);
}

fn stderr_suggests_resume_session_missing(lines: &[String]) -> bool {
    lines.iter().any(|line| {
        let lower = line.to_lowercase();
        let has_session_word = lower.contains("session") || line.contains("会话");
        has_session_word
            && (lower.contains("not found")
                || lower.contains("no such")
                || lower.contains("unknown")
                || lower.contains("does not exist")
                || lower.contains("invalid")
                || lower.contains("expired")
                || lower.contains("找不到")
                || lower.contains("不存在"))
    })
}

fn stderr_line_is_actionable(line: &str) -> bool {
    let lower = line.to_lowercase();
    lower.contains("error")
        || lower.contains("unauthorized")
        || lower.contains("failed")
        || lower.contains("legacy")
        || lower.contains("not found")
        || lower.contains("panic")
        || lower.contains("denied")
        || lower.contains("usage limit")
        || lower.contains("rate limit")
        || lower.contains("401")
        || lower.contains("403")
        || lower.contains("429")
        || lower.contains("config")
        || lower.contains("api key")
        || lower.contains("apikey")
}

/// 判定一行 codex 输出是否为可忽略的内部噪音（非用户可行动错误）。
///
/// codex 会在 stdout/stderr 混入两类干扰：
/// 1. `codex_core::util: ... without active item` —— 某些模型 provider 的流式事件顺序
///    与 codex 内部预期不符时打出的追踪日志，会随每个 delta 反复刷屏，但不影响最终结果。
/// 2. `Model metadata for <model> not found. Defaulting to fallback metadata` —— codex
///    未识别该模型元数据，回退后仍可运行，属一次性非致命警告。
/// 两者既不该作为正文展示，也不该计入失败诊断（避免遮蔽真实错误），统一过滤。
pub(crate) fn codex_line_is_benign_noise(line: &str) -> bool {
    let lower = line.to_lowercase();
    lower.contains("without active item")
        || lower.contains("defaulting to fallback metadata")
        || lower.contains("is deprecated")
        || lower.contains("deprecated")
        || is_codex_websocket_fallback_noise(&lower)
        || is_codex_reconnect_progress(&lower)
}

fn is_codex_websocket_fallback_noise(lower: &str) -> bool {
    let trimmed = lower.trim();
    trimmed.starts_with("falling back from websockets to https")
        && !trimmed.contains("401")
        && !trimmed.contains("402")
        && !trimmed.contains("invalid_api_key")
        && !trimmed.contains("incorrect api key")
}

fn is_codex_reconnect_progress(lower: &str) -> bool {
    let trimmed = lower.trim();
    trimmed.starts_with("reconnecting") && trimmed.contains('/')
}

/// Codex RPC / exec 展示用错误文案：余额类错误给出可行动说明，其余保持 `Codex error:` 前缀。
pub(crate) fn format_codex_rpc_error_line(message: &str) -> String {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return "Codex error: 执行失败".to_string();
    }
    if let Some(friendly) = codex_payment_error_display(trimmed) {
        return friendly;
    }
    if let Some(friendly) = codex_auth_error_display(trimmed) {
        return friendly;
    }
    format!("Codex error: {trimmed}")
}

fn codex_payment_error_display(message: &str) -> Option<String> {
    let lower = message.to_lowercase();
    let payment = lower.contains("402")
        || lower.contains("payment required")
        || lower.contains("insufficient balance")
        || lower.contains("insufficient_quota");
    if !payment {
        return None;
    }
    let provider = if lower.contains("deepseek") {
        "DeepSeek "
    } else if lower.contains("openai.com") || lower.contains("api.openai") {
        "OpenAI "
    } else {
        ""
    };
    Some(format!(
        "{provider}账户额度不足，请充值或更换 Codex 档案后再试。\n{message}"
    ))
}

fn codex_auth_error_display(message: &str) -> Option<String> {
    let lower = message.to_lowercase();
    let missing_credentials = lower.contains("missing bearer")
        || lower.contains("missing authentication")
        || lower.contains("no api key");
    let invalid_key = lower.contains("invalid_api_key")
        || lower.contains("incorrect api key")
        || (lower.contains("401")
            && (lower.contains("openai.com")
                || lower.contains("api.openai")
                || lower.contains("unauthorized")));
    if !invalid_key {
        return None;
    }
    if missing_credentials {
        return Some(format!(
            "Codex 尚未连接。请在终端运行 codex 并按提示登录，完成后重试。\n{message}"
        ));
    }
    Some(format!(
        "OpenAI API Key 无效。请检查「openAI default」档案中的 Platform Key 后再试。\n{message}"
    ))
}

/// Strip benign-noise lines from a multi-line text block.
/// Returns `None` if all lines were noise (nothing meaningful remains).
pub(crate) fn strip_benign_noise(text: &str) -> Option<String> {
    let remaining: Vec<&str> = text
        .lines()
        .filter(|line| !codex_line_is_benign_noise(line))
        .collect();
    if remaining.is_empty() {
        None
    } else {
        Some(remaining.join("\n"))
    }
}

fn validate_codex_project_path(project_path: &str) -> Result<(), String> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return Err("Codex 执行需要有效的仓库路径".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_dir() {
        return Err(format!("Codex 仓库路径不存在或不是目录: {trimmed}"));
    }
    Ok(())
}

fn build_codex_command(params: &CodexSpawnParams) -> Command {
    let mut cmd = Command::new(&params.codex_path);
    configure_codex_exec_command(
        &mut cmd,
        params.prompt.trim(),
        params.exec_model.as_deref(),
        &params.project_path,
        params.resume_session_id.as_deref(),
        params.force_new_session,
        params.default_settings.as_ref(),
    );
    cmd.current_dir(&params.project_path);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    apply_codex_child_env(&mut cmd, &params.path_env);
    if let Some((api_key, base_url)) = params.spawn_env_overrides.as_ref() {
        cmd.env("OPENAI_API_KEY", api_key);
        cmd.env("OPENAI_BASE_URL", base_url);
    }
    if params.spawn_env_overrides.is_none() {
        let (overrides, env) = crate::claude_llm_proxy::codex_spawn_config_overrides();
        cmd.envs(env);
        for value in overrides {
            cmd.arg("-c").arg(value);
        }
    }
    cmd
}

fn spawn_codex_process(params: &CodexSpawnParams) -> Result<Child, String> {
    build_codex_command(params)
        .spawn()
        .map_err(|e| format!("Failed to start codex: {e}"))
}

fn attach_codex_child_io(
    ctx: &CodexRuntimeContext,
    mut child: Child,
    wait_child: Arc<TokioMutex<Option<Child>>>,
    used_resume: bool,
    allow_resume_retry: bool,
) -> Result<(), String> {
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to get codex stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to get codex stderr".to_string())?;

    {
        let mut slot = wait_child
            .try_lock()
            .map_err(|_| "Failed to lock codex child slot".to_string())?;
        *slot = Some(child);
    }

    // 捕获 stdout JSON 错误事件中的真实消息，供进程退出后的等待任务复用，
    // 避免在 stdout 已吐出真实错误的情况下仍回退成「无 stderr 输出」的兜底。
    let stdout_error_message = Arc::new(TokioMutex::new(None::<String>));
    let app_stdout = ctx.app.clone();
    let session_id_stdout = ctx.session_id.clone();
    let invocation_key_stdout = ctx.invocation_key.clone();
    let stdout_error_writer = stdout_error_message.clone();
    tokio::spawn(async move {
        let reader = BufReader::new(stdout);
        let mut lines = reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim().is_empty() {
                continue;
            }
            // 在传给 mapper 之前先尝试从 JSON error 事件中提取错误文本，
            // 确保等待任务能拿到 stdout 上的真实错误消息。
            capture_codex_stdout_error(&line, &stdout_error_writer).await;
            let stream_lines = match map_codex_exec_stdout_line(&line) {
                CodexStdoutMap::PlainText => {
                    // codex 会把非 JSON 的内部日志/警告（如模型元数据回退）混入 stdout，
                    // 它们不是模型回复，跳过避免当成正文展示。
                    if codex_line_is_benign_noise(&line) {
                        continue;
                    }
                    vec![codex_assistant_stream_line(&line)]
                }
                CodexStdoutMap::StreamLines(mapped) if mapped.is_empty() => continue,
                CodexStdoutMap::StreamLines(mapped) => mapped,
            };
            for stream_line in stream_lines {
                emit_codex_stdout_line(
                    &app_stdout,
                    &session_id_stdout,
                    &stream_line,
                    invocation_key_stdout.as_deref(),
                );
            }
        }
    });

    let stderr_lines = Arc::new(TokioMutex::new(crate::cli_stderr_log::BoundedStderrLog::default()));
    let stderr_lines_reader = stderr_lines.clone();
    let app_stderr = ctx.app.clone();
    let session_id_stderr = ctx.session_id.clone();
    let invocation_key_stderr = ctx.invocation_key.clone();
    tokio::spawn(async move {
        let reader = BufReader::new(stderr);
        let mut lines = reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim().is_empty() {
                continue;
            }
            // codex_core 的流式追踪噪音（如 "without active item"）会随每个 delta 反复刷屏，
            // 既不展示也不计入失败诊断，避免遮蔽真实错误。
            if codex_line_is_benign_noise(&line) {
                continue;
            }
            stderr_lines_reader.lock().await.push(&line);
            if stderr_line_is_actionable(&line) {
                emit_codex_stdout_line(
                    &app_stderr,
                    &session_id_stderr,
                    &codex_assistant_stream_line(&format!("Codex: {}", line.trim())),
                    invocation_key_stderr.as_deref(),
                );
            }
        }
    });

    let app_wait = ctx.app.clone();
    let registry_wait = ctx.registry.clone();
    let session_id_wait = ctx.session_id.clone();
    let invocation_key_wait = ctx.invocation_key.clone();
    let active_child_by_invocation = ctx.active_child_by_invocation_key.clone();
    let active_child_by_session = ctx.active_child_by_claude_session.clone();
    let stderr_lines_wait = stderr_lines.clone();
    let stdout_error_reader = stdout_error_message.clone();
    let used_resume_wait = used_resume;
    let retry_ctx = if allow_resume_retry && used_resume {
        Some(ctx.clone())
    } else {
        None
    };

    tokio::spawn(async move {
        // 不可在持有 wait_child 锁时 await child.wait：否则 cancel_* 无法抢锁 kill。
        let exit_status = wait_child_slot_exit_status(&wait_child).await;

        if let Some(inv) = invocation_key_wait.as_deref().filter(|s| !s.is_empty()) {
            active_child_by_invocation.lock().await.remove(inv);
        }
        if !session_id_wait.is_empty() {
            active_child_by_session.lock().await.remove(&session_id_wait);
        }

        let success = exit_status.map(|status| status.success()).unwrap_or(false);
        let lines = stderr_lines_wait.lock().await.lines();
        let stdout_err = stdout_error_reader.lock().await.clone();
        if !success {
            if used_resume_wait
                && allow_resume_retry
                && stderr_suggests_resume_session_missing(lines.as_slice())
            {
                if let Some(runtime) = retry_ctx {
                    let spawn = CodexSpawnParams {
                        codex_path: runtime.codex_path.clone(),
                        project_path: runtime.project_path.clone(),
                        prompt: runtime.prompt.clone(),
                        exec_model: runtime.exec_model.clone(),
                        resume_session_id: None,
                        force_new_session: true,
                        path_env: runtime.path_env.clone(),
                        spawn_env_overrides: runtime.spawn_env_overrides.clone(),
                        default_settings: runtime.default_settings.clone(),
                    };
                    emit_codex_stdout_line(
                        &app_wait,
                        &session_id_wait,
                        &codex_session_clear_stream_line(),
                        invocation_key_wait.as_deref(),
                    );
                    emit_codex_stdout_line(
                        &app_wait,
                        &session_id_wait,
                        &codex_assistant_stream_line(
                            "Codex 续接会话已失效，正在自动以新会话重试…",
                        ),
                        invocation_key_wait.as_deref(),
                    );
                    match spawn_codex_process(&spawn) {
                        Ok(child) => {
                            let retry_runtime = runtime.clone();
                            let retry_wait_child = Arc::new(TokioMutex::new(None));
                            if let Some(inv) = invocation_key_wait.as_deref().filter(|s| !s.is_empty())
                            {
                                active_child_by_invocation
                                    .lock()
                                    .await
                                    .insert(inv.to_string(), retry_wait_child.clone());
                            }
                            if !session_id_wait.is_empty() {
                                active_child_by_session
                                    .lock()
                                    .await
                                    .insert(session_id_wait.clone(), retry_wait_child.clone());
                            }
                            if attach_codex_child_io(
                                &retry_runtime,
                                child,
                                retry_wait_child,
                                false,
                                false,
                            )
                            .is_ok()
                            {
                                return;
                            }
                        }
                        Err(retry_err) => {
                            emit_codex_stdout_line(
                                &app_wait,
                                &session_id_wait,
                                &codex_assistant_stream_line(&format!(
                                    "Codex 自动重试失败：{retry_err}"
                                )),
                                invocation_key_wait.as_deref(),
                            );
                        }
                    }
                } else {
                    emit_codex_stdout_line(
                        &app_wait,
                        &session_id_wait,
                        &codex_session_clear_stream_line(),
                        invocation_key_wait.as_deref(),
                    );
                    let diagnostic =
                        "Codex 会话已失效，已清除续接 id；请重试，必要时简要说明上一轮背景。";
                    emit_codex_stdout_line(
                        &app_wait,
                        &session_id_wait,
                        &codex_assistant_stream_line(diagnostic),
                        invocation_key_wait.as_deref(),
                    );
                }
            } else if let Some(msg) = stdout_err.as_ref().map(String::as_str).filter(|s| !s.trim().is_empty()) {
                let diagnostic = format!("Codex 执行失败：{}", msg.trim());
                emit_codex_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &codex_assistant_stream_line(&diagnostic),
                    invocation_key_wait.as_deref(),
                );
            } else if let Some(last_line) = lines.iter().rev().find(|line| !line.trim().is_empty())
            {
                let diagnostic = format!("Codex 执行失败：{}", last_line.trim());
                emit_codex_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &codex_assistant_stream_line(&diagnostic),
                    invocation_key_wait.as_deref(),
                );
            } else {
                emit_codex_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &codex_assistant_stream_line(
                        "Codex 执行失败（无 stderr 输出）。请检查 API Key、模型配置与网络连接。",
                    ),
                    invocation_key_wait.as_deref(),
                );
            }
        }

        registry_wait.mark_completed(&session_id_wait, success);
        emit_codex_complete(
            &app_wait,
            &session_id_wait,
            success,
            invocation_key_wait.as_deref(),
        );
    });

    Ok(())
}

#[tauri::command]
pub(crate) async fn execute_codex_code(
    app: tauri::AppHandle,
    db: tauri::State<'_, WiseDb>,
    project_path: String,
    prompt: String,
    model: Option<String>,
    invocation_key: Option<String>,
    tab_session_id: Option<String>,
    codex_resume_session_id: Option<String>,
    force_new_session: Option<bool>,
    read_only: Option<bool>,
) -> Result<(), String> {
    let proxy_model = crate::opencode_go_proxy::apply_codex_bridge_for_spawn(&db)?;
    let use_wise_bridge = proxy_model.is_some();
    if !use_wise_bridge {
        ensure_codex_profile_applied_for_model(&db, model.as_deref())?;
    }
    if let Err(e) = crate::codex_config_dir::ensure_codex_project_trusted(&project_path) {
        eprintln!("[codex] failed to mark project trusted: {e}");
    }
    // 模型白名单护栏：仅透传 codex 已知模型（config.toml 声明或运行态目录）；
    // 未知模型（如 Claude 侧泄漏的 MiniMax-M3）不下发，回退 config.toml 默认模型。
    let exec_model = if let Some(proxy) = proxy_model {
        Some(proxy)
    } else {
        match normalize_codex_model(model.as_deref()) {
            Some(m) if crate::codex_models::codex_model_is_known(&m).await => Some(m),
            _ => None,
        }
    };

    validate_codex_project_path(&project_path)?;

    let trimmed_prompt = prompt.trim();
    if trimmed_prompt.is_empty() {
        return Err("Codex 执行需要非空提示词".to_string());
    }

    let registry = app.state::<ClaudeSessionRegistry>();
    let process_state = app.state::<ClaudeProcessState>();
    let session_id = tab_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("codex-{}", Uuid::new_v4().simple()));

    let codex_path = find_codex_binary()?;
    let resume_id = normalize_codex_resume_session_id(codex_resume_session_id.as_deref());
    let force_new = force_new_session.unwrap_or(false);
    let used_resume = !force_new && resume_id.is_some();
    let path_env = codex_merged_path_env();
    let spawn_env_overrides = crate::opencode_go_proxy::codex_spawn_env_overrides(&db);
    // 全局默认配置：codex 启动沙箱/审批设置。DB 读失败或 JSON 非法时回退 None（现状）。
    let default_settings = if read_only.unwrap_or(false) {
        Some(codex_read_only_settings())
    } else {
        load_codex_default_settings(&db)
    };
    let dispatch_prompt =
        crate::skills::codex_user_skills::enrich_codex_slash_skill_prompt(&project_path, trimmed_prompt);
    let spawn_params = CodexSpawnParams {
        codex_path,
        project_path: project_path.clone(),
        prompt: dispatch_prompt.clone(),
        exec_model: exec_model.clone(),
        resume_session_id: resume_id.clone(),
        force_new_session: force_new,
        path_env,
        spawn_env_overrides,
        default_settings,
    };

    let child = spawn_codex_process(&spawn_params)?;
    let wait_child = Arc::new(TokioMutex::new(None));

    let model_label = exec_model.as_deref().unwrap_or("codex").to_string();
    let runtime = CodexRuntimeContext {
        app: app.clone(),
        session_id,
        invocation_key: invocation_key.clone(),
        project_path,
        prompt: dispatch_prompt,
        exec_model,
        registry: registry.inner().clone(),
        active_child_by_invocation_key: process_state.active_child_by_invocation_key.clone(),
        active_child_by_claude_session: process_state.active_child_by_claude_session.clone(),
        codex_path: spawn_params.codex_path.clone(),
        path_env: spawn_params.path_env.clone(),
        spawn_env_overrides: spawn_params.spawn_env_overrides.clone(),
        default_settings: spawn_params.default_settings.clone(),
    };

    if let Some(inv) = invocation_key.as_deref().filter(|s| !s.is_empty()) {
        process_state
            .active_child_by_invocation_key
            .lock()
            .await
            .insert(inv.to_string(), wait_child.clone());
        process_state
            .invocation_tab_session_by_key
            .lock()
            .await
            .insert(inv.to_string(), runtime.session_id.clone());
    }
    if !runtime.session_id.is_empty() {
        process_state
            .active_child_by_claude_session
            .lock()
            .await
            .insert(runtime.session_id.clone(), wait_child.clone());
    }

    emit_codex_stdout_line(
        &app,
        &runtime.session_id,
        &codex_init_stream_line(&runtime.session_id),
        invocation_key.as_deref(),
    );
    registry.register(
        runtime.session_id.clone(),
        runtime.project_path.clone(),
        model_label,
    );

    attach_codex_child_io(&runtime, child, wait_child, used_resume, true)?;
    Ok(())
}

/// 从 stdout 行中提前捕获 JSON error 事件的错误文本，供等待任务产出失败诊断。
///
/// Codex `exec --json` 的 error / turn.failed 等事件经 stdout JSONL 输出，
/// 但等待任务只持有 stderr 收集结果，不持有 stdout 映射后的状态。此函数在
/// stdout 逐行处理时并行捕获错误文本，通过 Arc<Mutex> 传递给等待任务，
/// 确保进程非零退出时诊断能取到 stdout 上的真实错误。
async fn capture_codex_stdout_error(
    line: &str,
    stdout_error_writer: &Arc<TokioMutex<Option<String>>>,
) {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return;
    };
    let Some(obj) = value.as_object() else {
        return;
    };
    let Some(event_type) = obj.get("type").and_then(serde_json::Value::as_str) else {
        return;
    };
    if event_type != "error" && !event_type.starts_with("turn.") {
        return;
    }
    if let Some(text) = crate::codex_stream_adapter::extract_codex_error_text_pub(&value) {
        if !text.trim().is_empty() {
            *stdout_error_writer.lock().await = Some(text);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_status_distinguishes_missing_chatgpt_and_api_key() {
        let missing = parse_codex_login_status(false, "Not logged in");
        assert!(!missing.ready);
        assert_eq!(missing.mode, "missing");

        let chatgpt = parse_codex_login_status(true, "Logged in using ChatGPT");
        assert!(chatgpt.ready);
        assert_eq!(chatgpt.mode, "chatgpt");

        let api_key = parse_codex_login_status(true, "Logged in using an API key");
        assert!(api_key.ready);
        assert_eq!(api_key.mode, "api_key");
    }

    #[test]
    fn auth_map_detects_non_empty_openai_api_key_without_exposing_it() {
        let empty = serde_json::json!({ "OPENAI_API_KEY": "  " });
        assert!(!auth_map_has_api_key(empty.as_object().unwrap()));

        let configured = serde_json::json!({ "OPENAI_API_KEY": "sk-test" });
        assert!(auth_map_has_api_key(configured.as_object().unwrap()));
    }

    #[test]
    fn missing_bearer_is_reported_as_not_connected() {
        let message = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
        let display = codex_auth_error_display(message).expect("auth error");
        assert!(display.contains("Codex 尚未连接"));
        assert!(!display.contains("API Key 无效"));
    }

    #[test]
    fn fresh_exec_argv_order() {
        let mut cmd = Command::new("codex");
        configure_codex_exec_command(
            &mut cmd,
            "hello",
            Some("gpt-5"),
            "/tmp/repo",
            None,
            false,
            None,
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            vec![
                "exec".to_string(),
                "--color".to_string(),
                "never".to_string(),
                "--json".to_string(),
                "--skip-git-repo-check".to_string(),
                "-m".to_string(),
                "gpt-5".to_string(),
                "-s".to_string(),
                WISE_CODEX_EXEC_SANDBOX.to_string(),
                "-C".to_string(),
                "/tmp/repo".to_string(),
                "hello".to_string(),
            ]
        );
    }

    #[test]
    fn resume_exec_argv_order() {
        let mut cmd = Command::new("codex");
        configure_codex_exec_command(
            &mut cmd,
            "continue",
            None,
            "/tmp/repo",
            Some("0199a213-81c0-7800-8aa1-bbab2a035a53"),
            false,
            None,
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            vec![
                "exec".to_string(),
                "resume".to_string(),
                "--json".to_string(),
                "--skip-git-repo-check".to_string(),
                "-c".to_string(),
                format!("sandbox_mode={WISE_CODEX_EXEC_SANDBOX}"),
                "0199a213-81c0-7800-8aa1-bbab2a035a53".to_string(),
                "continue".to_string(),
            ]
        );
    }

    #[test]
    fn force_new_skips_resume() {
        let mut cmd = Command::new("codex");
        configure_codex_exec_command(
            &mut cmd,
            "fresh",
            None,
            "/tmp/repo",
            Some("0199a213-81c0-7800-8aa1-bbab2a035a53"),
            true,
            None,
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .skip(1)
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(!args.contains(&"resume".to_string()));
        assert_eq!(args.last().map(String::as_str), Some("fresh"));
    }

    #[test]
    fn fresh_exec_injects_default_settings() {
        // 显式配置 sandbox_mode=danger-full-access + approval_policy=never（取消沙箱限制）
        // 时，fresh 会话 argv 应注入对应 -s / -c。
        let settings = CodexDefaultSettings {
            sandbox_mode: Some("danger-full-access".to_string()),
            approval_policy: Some("never".to_string()),
        };
        let mut cmd = Command::new("codex");
        configure_codex_exec_command(
            &mut cmd,
            "hello",
            None,
            "/tmp/repo",
            None,
            false,
            Some(&settings),
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w[0] == "-s" && w[1] == "danger-full-access"));
        assert!(args
            .windows(2)
            .any(|w| w[0] == "-c" && w[1] == "approval_policy=never"));
    }

    #[test]
    fn fresh_exec_none_keeps_workspace_write_no_config_flag() {
        // settings=None 时回退现状：-s workspace-write，且不含 -c。
        let mut cmd = Command::new("codex");
        configure_codex_exec_command(
            &mut cmd,
            "hello",
            None,
            "/tmp/repo",
            None,
            false,
            None,
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w[0] == "-s" && w[1] == WISE_CODEX_EXEC_SANDBOX));
        assert!(!args.contains(&"-c".to_string()));
    }

    #[test]
    fn resume_exec_injects_sandbox_via_config_override() {
        // resume 不接受 `-s`，但必须用 `-c sandbox_mode=…` 覆盖旧会话的 read-only。
        let settings = CodexDefaultSettings {
            sandbox_mode: Some("danger-full-access".to_string()),
            approval_policy: Some("never".to_string()),
        };
        let mut cmd = Command::new("codex");
        configure_codex_exec_command(
            &mut cmd,
            "continue",
            None,
            "/tmp/repo",
            Some("0199a213-81c0-7800-8aa1-bbab2a035a53"),
            false,
            Some(&settings),
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(!args.contains(&"-s".to_string()));
        assert!(args.contains(&"resume".to_string()));
        assert!(args
            .windows(2)
            .any(|w| w[0] == "-c" && w[1] == "sandbox_mode=danger-full-access"));
        assert!(args
            .windows(2)
            .any(|w| w[0] == "-c" && w[1] == "approval_policy=never"));
    }

    #[test]
    fn resume_exec_defaults_workspace_write_without_settings() {
        let mut cmd = Command::new("codex");
        configure_codex_exec_command(
            &mut cmd,
            "continue",
            None,
            "/tmp/repo",
            Some("0199a213-81c0-7800-8aa1-bbab2a035a53"),
            false,
            None,
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(args
            .windows(2)
            .any(|w| w[0] == "-c" && w[1] == format!("sandbox_mode={WISE_CODEX_EXEC_SANDBOX}")));
        assert!(!args.iter().any(|a| a.starts_with("approval_policy=")));
    }

    #[test]
    fn stderr_resume_missing_detection() {
        assert!(stderr_suggests_resume_session_missing(&[
            "session not found".to_string()
        ]));
        assert!(stderr_suggests_resume_session_missing(&[
            "会话不存在".to_string()
        ]));
    }

    #[test]
    fn benign_noise_filtered_from_codex_output() {
        // codex_core 流式追踪噪音：随每个 delta 反复刷屏，但不影响结果。
        assert!(codex_line_is_benign_noise(
            "2026-06-21T23:41:58.897639Z ERROR codex_core::util: ReasoningSummaryPartAdded without active item"
        ));
        assert!(codex_line_is_benign_noise(
            "2026-06-21T23:42:00.941926Z ERROR codex_core::util: OutputTextDelta without active item"
        ));
        // 模型元数据回退警告：codex 未识别该模型，回退后仍可运行，非致命。
        assert!(codex_line_is_benign_noise(
            "Model metadata for minimax-m3 not found. Defaulting to fallback metadata; this can degrade performance and cause issues."
        ));
        assert!(codex_line_is_benign_noise("Reconnecting... 1/5"));
        assert!(codex_line_is_benign_noise("Reconnecting... 5/5"));
        assert!(codex_line_is_benign_noise(
            "Falling back from WebSockets to HTTPS transport."
        ));
        let mixed = "Reconnecting... 1/5\nReconnecting... 2/5\nunexpected status 402 Payment Required: Insufficient Balance, url: https://api.deepseek.com/responses";
        let cleaned = strip_benign_noise(mixed).expect("402 line must survive reconnect noise");
        assert!(cleaned.contains("402"));
        assert!(!cleaned.to_lowercase().contains("reconnecting"));
    }

    #[test]
    fn real_errors_not_mistaken_for_benign_noise() {
        // 真实错误与续接失效信号不应被 benign 过滤吞掉。
        assert!(!codex_line_is_benign_noise("Error: unauthorized 401"));
        assert!(!codex_line_is_benign_noise("session not found"));
        assert!(!codex_line_is_benign_noise("API key invalid"));
        assert!(!codex_line_is_benign_noise(
            "Falling back from WebSockets to HTTPS transport. unexpected status 401 Unauthorized: { \"e, url: wss://api.openai.com/v1/responses"
        ));
        assert!(!codex_line_is_benign_noise(
            "unexpected status 402 Payment Required: Insufficient Balance, url: https://api.deepseek.com/responses"
        ));
    }

    #[test]
    fn payment_errors_are_formatted_for_users() {
        let line = format_codex_rpc_error_line(
            "unexpected status 402 Payment Required: Insufficient Balance, url: https://api.deepseek.com/responses",
        );
        assert!(line.contains("DeepSeek"));
        assert!(line.contains("账户额度不足"));
        assert!(line.contains("402"));
        assert_eq!(
            format_codex_rpc_error_line("API key invalid"),
            "Codex error: API key invalid"
        );
        let auth = format_codex_rpc_error_line(
            "unexpected status 401 Unauthorized: Incorrect API key provided: sk-test, url: https://api.openai.com/v1/responses, auth error code: invalid_api_key",
        );
        assert!(auth.contains("OpenAI API Key 无效"));
        assert!(auth.contains("openAI default"));
        assert!(!auth.starts_with("Codex error:"));
    }
}
