//! Google Antigravity CLI execution (`agy -p … --output-format stream-json`) for Wise sessions.

use crate::antigravity_binary::{
    antigravity_merged_path_env, apply_antigravity_child_env, find_antigravity_binary,
};
use crate::antigravity_stream_adapter::{
    antigravity_assistant_stream_line, antigravity_init_stream_line,
    antigravity_session_clear_line, AntigravityStdoutMap, AntigravityStdoutMapper,
};
use crate::child_slot_wait::wait_child_slot_exit_status;
use crate::claude_commands::{ClaudeProcessState, ClaudeSessionRegistry};
use crate::claude_events::{
    emit_adapted_stream_payload, CLAUDE_STREAM_EVENT_COMPLETE, CLAUDE_STREAM_EVENT_OUTPUT,
};
use crate::cli_probe::{output_with_timeout, ModelProbeCache};
use crate::wise_db::WiseDb;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::Mutex as TokioMutex;
use tokio::time::Duration;
use uuid::Uuid;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AntigravityCompletePayload {
    session_id: String,
    success: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityModelListItem {
    pub id: String,
    pub display_name: String,
}

const ANTIGRAVITY_BUILTIN_MODELS: &[(&str, &str)] = &[
    ("auto", "默认模型（Auto）"),
    ("gemini-4-neon-high", "Gemini 4 Neon (High)"),
    ("gemini-4-carbon-high", "Gemini 4 Carbon (High)"),
    ("gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"),
    ("gemini-3.1-pro-high", "Gemini 3.1 Pro (High)"),
];

/// 默认配置 DB key：Antigravity CLI 启动默认权限/沙箱设置（JSON）。
/// 与前端 `WISE_ANTIGRAVITY_DEFAULT_SETTINGS_KEY` 一致。
pub(crate) const ANTIGRAVITY_DEFAULT_SETTINGS_KEY: &str = "wise.antigravityDefaultSettings.v1";

/// Antigravity CLI 启动默认权限/沙箱设置。
/// 字段缺省（None）时回退现状：`--dangerously-skip-permissions`（保证非交互 `-p` 兼容）。
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AntigravityDefaultSettings {
    /// `"auto"` | `"accept-edits"` | `"plan"` | `"full"` | `"custom"`
    pub permission_mode: Option<String>,
    /// 是否显式传递 `--sandbox`（macOS Seatbelt / Linux namespace 终端沙箱）。
    pub sandbox: Option<bool>,
}

/// 从 DB 读取全局 Antigravity CLI 默认权限/沙箱设置；缺省或非法时返回 None。
pub(crate) fn load_antigravity_default_settings(db: &WiseDb) -> Option<AntigravityDefaultSettings> {
    db.get_setting(ANTIGRAVITY_DEFAULT_SETTINGS_KEY)
        .ok()
        .flatten()
        .and_then(|s| {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                serde_json::from_str::<AntigravityDefaultSettings>(t).ok()
            }
        })
}

struct AntigravitySpawnParams {
    antigravity_path: String,
    project_path: String,
    prompt: String,
    exec_model: Option<String>,
    resume_session_id: Option<String>,
    force_new_session: bool,
    path_env: String,
    default_settings: Option<AntigravityDefaultSettings>,
}

#[derive(Clone)]
struct AntigravityRuntimeContext {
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
    invocation_tab_session_by_key: Arc<TokioMutex<HashMap<String, String>>>,
    antigravity_path: String,
    path_env: String,
    default_settings: Option<AntigravityDefaultSettings>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AntigravityPersistentConfig {
    project_path: String,
    exec_model: Option<String>,
    default_settings: Option<AntigravityDefaultSettings>,
}

struct AntigravityActiveTurn {
    invocation_key: Option<String>,
    prompt: String,
    used_resume: bool,
    allow_resume_retry: bool,
}

struct AntigravityPersistentSession {
    config: AntigravityPersistentConfig,
    stdin: Arc<TokioMutex<ChildStdin>>,
    wait_child: Arc<TokioMutex<Option<Child>>>,
    active_turn: Arc<TokioMutex<Option<AntigravityActiveTurn>>>,
}

static ANTIGRAVITY_PERSISTENT_SESSIONS: OnceLock<
    TokioMutex<HashMap<String, Arc<AntigravityPersistentSession>>>,
> = OnceLock::new();

fn antigravity_persistent_sessions(
) -> &'static TokioMutex<HashMap<String, Arc<AntigravityPersistentSession>>> {
    ANTIGRAVITY_PERSISTENT_SESSIONS.get_or_init(|| TokioMutex::new(HashMap::new()))
}

fn normalize_antigravity_model(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "auto" || lower == "default" {
        return None;
    }
    Some(trimmed.to_string())
}

fn normalize_antigravity_resume_session_id(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn emit_antigravity_stdout_line(
    app: &AppHandle,
    sid: &str,
    line: &str,
    invocation_key: Option<&str>,
) {
    emit_adapted_stream_payload(app, CLAUDE_STREAM_EVENT_OUTPUT, sid, &line, invocation_key);
}

fn emit_antigravity_complete(
    app: &AppHandle,
    sid: &str,
    success: bool,
    invocation_key: Option<&str>,
) {
    let payload = AntigravityCompletePayload {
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

fn append_antigravity_permission_args(
    cmd: &mut Command,
    settings: Option<&AntigravityDefaultSettings>,
) {
    let raw_mode = settings
        .and_then(|s| s.permission_mode.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let sandbox_pref = settings.and_then(|s| s.sandbox);

    match raw_mode {
        Some("auto") => {
            cmd.arg("--mode").arg("auto");
            if sandbox_pref != Some(false) {
                cmd.arg("--sandbox");
            }
        }
        Some("accept-edits") => {
            cmd.arg("--mode").arg("accept-edits");
            if sandbox_pref == Some(true) {
                cmd.arg("--sandbox");
            }
        }
        Some("plan") => {
            cmd.arg("--mode").arg("plan");
            if sandbox_pref == Some(true) {
                cmd.arg("--sandbox");
            }
        }
        Some("custom") => {
            // 遵循 ~/.gemini/antigravity-cli/settings.json 自身规则，不强制注入模式参数。
            if sandbox_pref == Some(true) {
                cmd.arg("--sandbox");
            }
        }
        // 未设置或显式 "full"：跳过交互审批，保证非交互 `-p` 兼容。
        _ => {
            cmd.arg("--dangerously-skip-permissions");
            if sandbox_pref == Some(true) {
                cmd.arg("--sandbox");
            }
        }
    }
}

fn configure_antigravity_print_command(
    cmd: &mut Command,
    prompt: &str,
    model: Option<&str>,
    resume_session_id: Option<&str>,
    force_new_session: bool,
    settings: Option<&AntigravityDefaultSettings>,
) {
    // Headless print mode with NDJSON streaming output.
    cmd.arg("-p").arg(prompt);
    cmd.arg("--output-format").arg("stream-json");
    append_antigravity_permission_args(cmd, settings);
    if let Some(model_name) = normalize_antigravity_model(model) {
        cmd.arg("--model").arg(model_name);
    }
    if !force_new_session {
        if let Some(resume_id) = resume_session_id {
            cmd.arg("--conversation").arg(resume_id);
        }
    }
}

/// Antigravity CLI 自身直接处理的斜杠命令（如 `/model`、`/usage`）不支持 `--input-format stream-json`，
/// 官方文档要求通过独立 `agy -p` 执行。
fn is_antigravity_cli_only_slash_command(prompt: &str) -> bool {
    let trimmed = prompt.trim();
    let Some(token) = trimmed.split_whitespace().next() else {
        return false;
    };
    if !token.starts_with('/') {
        return false;
    }
    matches!(
        token.to_ascii_lowercase().as_str(),
        "/model"
            | "/usage"
            | "/agents"
            | "/changelog"
            | "/codesearch"
            | "/context"
            | "/credits"
            | "/diff"
            | "/effort"
            | "/permissions"
            | "/resume"
            | "/statusline"
            | "/title"
            | "/voice"
    )
}

/// 构造 `--input-format stream-json` 的单行用户消息。
fn build_antigravity_stream_user_message(prompt: &str) -> String {
    serde_json::json!({
        "event": "user",
        "message": {
            "content": prompt,
        }
    })
    .to_string()
}

/// 长驻双向流式会话模式：`--input-format stream-json --output-format stream-json`（不传 `-p`）。
fn configure_antigravity_streaming_command(
    cmd: &mut Command,
    model: Option<&str>,
    resume_session_id: Option<&str>,
    force_new_session: bool,
    settings: Option<&AntigravityDefaultSettings>,
) {
    cmd.arg("--input-format").arg("stream-json");
    cmd.arg("--output-format").arg("stream-json");
    append_antigravity_permission_args(cmd, settings);
    if let Some(model_name) = normalize_antigravity_model(model) {
        cmd.arg("--model").arg(model_name);
    }
    if !force_new_session {
        if let Some(resume_id) = resume_session_id {
            cmd.arg("--conversation").arg(resume_id);
        }
    }
}

fn stderr_suggests_resume_session_missing(lines: &[String]) -> bool {
    lines.iter().any(|line| {
        let lower = line.to_lowercase();
        let has_session_word = lower.contains("conversation")
            || lower.contains("session")
            || line.contains("会话");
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
        || lower.contains("not found")
        || lower.contains("denied")
        || lower.contains("usage limit")
        || lower.contains("rate limit")
        || lower.contains("quota")
        || lower.contains("401")
        || lower.contains("403")
        || lower.contains("429")
        || lower.contains("api key")
        || lower.contains("apikey")
        || lower.contains("login")
        || lower.contains("auth")
        || lower.contains("token")
}

fn build_antigravity_failure_diagnostic(stderr_lines: &[String]) -> String {
    if let Some(line) = stderr_lines
        .iter()
        .rev()
        .find(|l| stderr_line_is_actionable(l))
    {
        return format!("Antigravity CLI 执行失败：{}", line.trim());
    }
    if let Some(last) = stderr_lines.iter().rev().find(|l| !l.trim().is_empty()) {
        return format!("Antigravity CLI 执行失败：{}", last.trim());
    }
    "Antigravity CLI 执行失败（未捕获到错误输出）。请检查 agy 登录状态、网络与模型配额。"
        .to_string()
}

fn validate_antigravity_project_path(project_path: &str) -> Result<(), String> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return Err("Antigravity CLI 执行需要有效的仓库路径".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_dir() {
        return Err(format!("Antigravity CLI 仓库路径不存在或不是目录: {trimmed}"));
    }
    Ok(())
}

fn build_antigravity_command(params: &AntigravitySpawnParams) -> Command {
    let mut cmd = Command::new(&params.antigravity_path);
    configure_antigravity_print_command(
        &mut cmd,
        params.prompt.trim(),
        params.exec_model.as_deref(),
        params.resume_session_id.as_deref(),
        params.force_new_session,
        params.default_settings.as_ref(),
    );
    cmd.current_dir(&params.project_path);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    apply_antigravity_child_env(&mut cmd, &params.path_env);
    cmd
}

fn spawn_antigravity_process(params: &AntigravitySpawnParams) -> Result<Child, String> {
    build_antigravity_command(params)
        .spawn()
        .map_err(|e| format!("Failed to start agy: {e}"))
}

fn build_antigravity_streaming_command(params: &AntigravitySpawnParams) -> Command {
    let mut cmd = Command::new(&params.antigravity_path);
    configure_antigravity_streaming_command(
        &mut cmd,
        params.exec_model.as_deref(),
        params.resume_session_id.as_deref(),
        params.force_new_session,
        params.default_settings.as_ref(),
    );
    cmd.current_dir(&params.project_path);
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(true);
    apply_antigravity_child_env(&mut cmd, &params.path_env);
    cmd
}

fn spawn_antigravity_streaming_process(params: &AntigravitySpawnParams) -> Result<Child, String> {
    build_antigravity_streaming_command(params)
        .spawn()
        .map_err(|e| format!("Failed to start agy streaming session: {e}"))
}

async fn write_antigravity_stream_prompt(
    stdin: &Arc<TokioMutex<ChildStdin>>,
    prompt: &str,
) -> Result<(), String> {
    let payload = format!("{}\n", build_antigravity_stream_user_message(prompt));
    let mut guard = stdin.lock().await;
    guard
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("Failed to write prompt to agy stdin: {e}"))?;
    guard
        .flush()
        .await
        .map_err(|e| format!("Failed to flush agy stdin: {e}"))?;
    Ok(())
}

async fn shutdown_antigravity_persistent_session(session: &Arc<AntigravityPersistentSession>) {
    let mut slot = session.wait_child.lock().await;
    if let Some(ref mut child) = *slot {
        let _ = child.start_kill();
        let _ = child.kill().await;
    }
    *slot = None;
}

async fn is_antigravity_persistent_session_alive(
    session: &Arc<AntigravityPersistentSession>,
) -> bool {
    let mut slot = session.wait_child.lock().await;
    match slot.as_mut() {
        Some(child) => matches!(child.try_wait(), Ok(None)),
        None => false,
    }
}

fn attach_antigravity_streaming_io(
    ctx: &AntigravityRuntimeContext,
    session: Arc<AntigravityPersistentSession>,
    stdout: tokio::process::ChildStdout,
    stderr: tokio::process::ChildStderr,
) {
    let stderr_lines =
        Arc::new(TokioMutex::new(crate::cli_stderr_log::BoundedStderrLog::default()));
    let stderr_lines_reader = stderr_lines.clone();
    let stderr_handle = tokio::spawn(async move {
        let reader = BufReader::new(stderr);
        let mut lines = reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            stderr_lines_reader.lock().await.push(trimmed);
        }
    });

    let runtime = ctx.clone();
    tokio::spawn(async move {
        let reader = BufReader::new(stdout);
        let mut lines = reader.lines();
        let mut mapper = AntigravityStdoutMapper::default();

        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim().is_empty() {
                continue;
            }
            let current_inv = session
                .active_turn
                .lock()
                .await
                .as_ref()
                .and_then(|t| t.invocation_key.clone());

            let stream_lines = match mapper.map_line(&line) {
                AntigravityStdoutMap::PlainText => vec![antigravity_assistant_stream_line(&line)],
                AntigravityStdoutMap::StreamLines(mapped) => mapped,
            };
            for stream_line in stream_lines {
                emit_antigravity_stdout_line(
                    &runtime.app,
                    &runtime.session_id,
                    &stream_line,
                    current_inv.as_deref(),
                );
            }

            if let Some(turn_ok) = mapper.take_turn_result() {
                let finished_turn = session.active_turn.lock().await.take();
                let finished_inv = finished_turn
                    .as_ref()
                    .and_then(|t| t.invocation_key.clone())
                    .or(current_inv);
                if let Some(inv) = finished_inv.as_deref().filter(|s| !s.is_empty()) {
                    let mut by_inv = runtime.active_child_by_invocation_key.lock().await;
                    if by_inv
                        .get(inv)
                        .is_some_and(|arc| Arc::ptr_eq(arc, &session.wait_child))
                    {
                        by_inv.remove(inv);
                    }
                    runtime.invocation_tab_session_by_key.lock().await.remove(inv);
                }
                runtime.registry.mark_completed(&runtime.session_id, turn_ok);
                emit_antigravity_complete(
                    &runtime.app,
                    &runtime.session_id,
                    turn_ok,
                    finished_inv.as_deref(),
                );
                mapper.clear_last_error();
            }
        }

        // 子进程退出或被取消：清理会话池与进程槽位。
        {
            let mut pool = antigravity_persistent_sessions().lock().await;
            if pool
                .get(&runtime.session_id)
                .is_some_and(|existing| Arc::ptr_eq(existing, &session))
            {
                pool.remove(&runtime.session_id);
            }
        }
        {
            let mut by_session = runtime.active_child_by_claude_session.lock().await;
            if by_session
                .get(&runtime.session_id)
                .is_some_and(|arc| Arc::ptr_eq(arc, &session.wait_child))
            {
                by_session.remove(&runtime.session_id);
            }
        }

        let exit_status = wait_child_slot_exit_status(&session.wait_child).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), stderr_handle).await;

        let Some(turn) = session.active_turn.lock().await.take() else {
            return;
        };
        if let Some(inv) = turn.invocation_key.as_deref().filter(|s| !s.is_empty()) {
            let mut by_inv = runtime.active_child_by_invocation_key.lock().await;
            if by_inv
                .get(inv)
                .is_some_and(|arc| Arc::ptr_eq(arc, &session.wait_child))
            {
                by_inv.remove(inv);
            }
            runtime.invocation_tab_session_by_key.lock().await.remove(inv);
        }

        // 用户主动点击停止时，cancel_claude_* 已清空 wait_child 槽并补发 complete(false)。
        if exit_status.is_none() {
            return;
        }

        let lines = stderr_lines.lock().await.lines();
        if turn.used_resume
            && turn.allow_resume_retry
            && stderr_suggests_resume_session_missing(&lines)
        {
            emit_antigravity_stdout_line(
                &runtime.app,
                &runtime.session_id,
                &antigravity_session_clear_line(),
                turn.invocation_key.as_deref(),
            );
            emit_antigravity_stdout_line(
                &runtime.app,
                &runtime.session_id,
                &antigravity_assistant_stream_line(
                    "Antigravity CLI 续接会话已失效，正在自动以新会话重试…",
                ),
                turn.invocation_key.as_deref(),
            );
            let retry_params = AntigravitySpawnParams {
                antigravity_path: runtime.antigravity_path.clone(),
                project_path: runtime.project_path.clone(),
                prompt: turn.prompt.clone(),
                exec_model: runtime.exec_model.clone(),
                resume_session_id: None,
                force_new_session: true,
                path_env: runtime.path_env.clone(),
                default_settings: runtime.default_settings.clone(),
            };
            match spawn_antigravity_streaming_process(&retry_params) {
                Ok(mut child) => {
                    if let (Some(stdin), Some(stdout), Some(stderr)) =
                        (child.stdin.take(), child.stdout.take(), child.stderr.take())
                    {
                        let retry_session = Arc::new(AntigravityPersistentSession {
                            config: session.config.clone(),
                            stdin: Arc::new(TokioMutex::new(stdin)),
                            wait_child: Arc::new(TokioMutex::new(Some(child))),
                            active_turn: Arc::new(TokioMutex::new(Some(AntigravityActiveTurn {
                                invocation_key: turn.invocation_key.clone(),
                                prompt: turn.prompt.clone(),
                                used_resume: false,
                                allow_resume_retry: false,
                            }))),
                        });
                        if write_antigravity_stream_prompt(&retry_session.stdin, &turn.prompt)
                            .await
                            .is_ok()
                        {
                            antigravity_persistent_sessions()
                                .lock()
                                .await
                                .insert(runtime.session_id.clone(), retry_session.clone());
                            runtime.active_child_by_claude_session.lock().await.insert(
                                runtime.session_id.clone(),
                                retry_session.wait_child.clone(),
                            );
                            if let Some(inv) =
                                turn.invocation_key.as_deref().filter(|s| !s.is_empty())
                            {
                                runtime
                                    .active_child_by_invocation_key
                                    .lock()
                                    .await
                                    .insert(inv.to_string(), retry_session.wait_child.clone());
                                runtime
                                    .invocation_tab_session_by_key
                                    .lock()
                                    .await
                                    .insert(inv.to_string(), runtime.session_id.clone());
                            }
                            attach_antigravity_streaming_io(
                                &runtime,
                                retry_session,
                                stdout,
                                stderr,
                            );
                            return;
                        }
                        shutdown_antigravity_persistent_session(&retry_session).await;
                    }
                }
                Err(retry_err) => {
                    emit_antigravity_stdout_line(
                        &runtime.app,
                        &runtime.session_id,
                        &antigravity_assistant_stream_line(&format!(
                            "Antigravity CLI 自动重试失败：{retry_err}"
                        )),
                        turn.invocation_key.as_deref(),
                    );
                }
            }
        } else if mapper.last_error().is_none() {
            let diagnostic = build_antigravity_failure_diagnostic(&lines);
            emit_antigravity_stdout_line(
                &runtime.app,
                &runtime.session_id,
                &antigravity_assistant_stream_line(&diagnostic),
                turn.invocation_key.as_deref(),
            );
        }

        runtime.registry.mark_completed(&runtime.session_id, false);
        emit_antigravity_complete(
            &runtime.app,
            &runtime.session_id,
            false,
            turn.invocation_key.as_deref(),
        );
    });
}

fn attach_antigravity_child_io(
    ctx: &AntigravityRuntimeContext,
    mut child: Child,
    wait_child: Arc<TokioMutex<Option<Child>>>,
    used_resume: bool,
    allow_resume_retry: bool,
) -> Result<(), String> {
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to get agy stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to get agy stderr".to_string())?;

    {
        let mut slot = wait_child
            .try_lock()
            .map_err(|_| "Failed to lock agy child slot".to_string())?;
        *slot = Some(child);
    }

    let stdout_error_message = Arc::new(TokioMutex::new(None::<String>));
    let app_stdout = ctx.app.clone();
    let session_id_stdout = ctx.session_id.clone();
    let invocation_key_stdout = ctx.invocation_key.clone();
    let stdout_error_writer = stdout_error_message.clone();
    let stdout_handle = tokio::spawn(async move {
        let reader = BufReader::new(stdout);
        let mut lines = reader.lines();
        let mut mapper = AntigravityStdoutMapper::default();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim().is_empty() {
                continue;
            }
            let stream_lines = match mapper.map_line(&line) {
                AntigravityStdoutMap::PlainText => vec![antigravity_assistant_stream_line(&line)],
                AntigravityStdoutMap::StreamLines(mapped) if mapped.is_empty() => continue,
                AntigravityStdoutMap::StreamLines(mapped) => mapped,
            };
            if let Some(msg) = mapper.last_error() {
                *stdout_error_writer.lock().await = Some(msg.to_string());
            }
            for stream_line in stream_lines {
                emit_antigravity_stdout_line(
                    &app_stdout,
                    &session_id_stdout,
                    &stream_line,
                    invocation_key_stdout.as_deref(),
                );
            }
        }
    });

    let stderr_lines =
        Arc::new(TokioMutex::new(crate::cli_stderr_log::BoundedStderrLog::default()));
    let stderr_lines_reader = stderr_lines.clone();
    let stderr_handle = tokio::spawn(async move {
        let reader = BufReader::new(stderr);
        let mut lines = reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            stderr_lines_reader.lock().await.push(trimmed);
        }
    });

    let app_wait = ctx.app.clone();
    let session_id_wait = ctx.session_id.clone();
    let invocation_key_wait = ctx.invocation_key.clone();
    let registry_wait = ctx.registry.clone();
    let runtime_wait = ctx.clone();
    let wait_child_wait = wait_child.clone();
    let stdout_error_reader = stdout_error_message.clone();
    let active_child_by_invocation = ctx.active_child_by_invocation_key.clone();
    let active_child_by_session = ctx.active_child_by_claude_session.clone();
    tokio::spawn(async move {
        // 不可在持有 wait_child 锁时 await child.wait：否则 cancel_* 无法抢锁 kill。
        let exit_status = wait_child_slot_exit_status(&wait_child_wait).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), stdout_handle).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), stderr_handle).await;

        if let Some(inv) = invocation_key_wait.as_deref().filter(|s| !s.is_empty()) {
            active_child_by_invocation.lock().await.remove(inv);
        }
        if !session_id_wait.is_empty() {
            active_child_by_session.lock().await.remove(&session_id_wait);
        }

        let success = exit_status.map(|status| status.success()).unwrap_or(false);
        let stdout_err = stdout_error_reader.lock().await.clone();
        let lines = stderr_lines.lock().await.lines();
        if !success {
            if used_resume && allow_resume_retry && stderr_suggests_resume_session_missing(&lines) {
                emit_antigravity_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &antigravity_session_clear_line(),
                    invocation_key_wait.as_deref(),
                );
                emit_antigravity_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &antigravity_assistant_stream_line(
                        "Antigravity CLI 续接会话已失效，正在自动以新会话重试…",
                    ),
                    invocation_key_wait.as_deref(),
                );
                let retry_params = AntigravitySpawnParams {
                    antigravity_path: runtime_wait.antigravity_path.clone(),
                    project_path: runtime_wait.project_path.clone(),
                    prompt: runtime_wait.prompt.clone(),
                    exec_model: runtime_wait.exec_model.clone(),
                    resume_session_id: None,
                    force_new_session: true,
                    path_env: runtime_wait.path_env.clone(),
                    default_settings: runtime_wait.default_settings.clone(),
                };
                match spawn_antigravity_process(&retry_params) {
                    Ok(child) => {
                        let retry_wait_child = Arc::new(TokioMutex::new(None));
                        if let Some(inv) =
                            invocation_key_wait.as_deref().filter(|s| !s.is_empty())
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
                        if attach_antigravity_child_io(
                            &runtime_wait,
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
                        emit_antigravity_stdout_line(
                            &app_wait,
                            &session_id_wait,
                            &antigravity_assistant_stream_line(&format!(
                                "Antigravity CLI 自动重试失败：{retry_err}"
                            )),
                            invocation_key_wait.as_deref(),
                        );
                    }
                }
            } else if stdout_err.is_none() {
                // 仅当 stdout 未产生结构化 result 错误事件时，才用 stderr 补发一条诊断消息，避免重复提示。
                let diagnostic = build_antigravity_failure_diagnostic(&lines);
                emit_antigravity_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &antigravity_assistant_stream_line(&diagnostic),
                    invocation_key_wait.as_deref(),
                );
            }
        }

        registry_wait.mark_completed(&session_id_wait, success);
        emit_antigravity_complete(
            &app_wait,
            &session_id_wait,
            success,
            invocation_key_wait.as_deref(),
        );
    });

    Ok(())
}

#[tauri::command]
pub(crate) async fn execute_antigravity_code(
    app: tauri::AppHandle,
    db: tauri::State<'_, WiseDb>,
    project_path: String,
    prompt: String,
    model: Option<String>,
    invocation_key: Option<String>,
    tab_session_id: Option<String>,
    antigravity_resume_session_id: Option<String>,
    force_new_session: Option<bool>,
) -> Result<(), String> {
    let exec_model = normalize_antigravity_model(model.as_deref());

    validate_antigravity_project_path(&project_path)?;

    let trimmed_prompt = prompt.trim();
    if trimmed_prompt.is_empty() {
        return Err("Antigravity CLI 执行需要非空提示词".to_string());
    }

    let registry = app.state::<ClaudeSessionRegistry>();
    let process_state = app.state::<ClaudeProcessState>();
    let session_id = tab_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("antigravity-{}", Uuid::new_v4().simple()));

    let antigravity_path = find_antigravity_binary()?;
    let resume_id = normalize_antigravity_resume_session_id(antigravity_resume_session_id.as_deref());
    let force_new = force_new_session.unwrap_or(false);
    let used_resume = !force_new && resume_id.is_some();
    let path_env = antigravity_merged_path_env();
    let default_settings = load_antigravity_default_settings(&db);
    let effective_prompt =
        crate::skills::antigravity_user_skills::enrich_antigravity_slash_skill_prompt(
            &project_path,
            trimmed_prompt,
        );

    let spawn_params = AntigravitySpawnParams {
        antigravity_path,
        project_path: project_path.clone(),
        prompt: effective_prompt.clone(),
        exec_model: exec_model.clone(),
        resume_session_id: resume_id.clone(),
        force_new_session: force_new,
        path_env,
        default_settings: default_settings.clone(),
    };

    let model_label = exec_model.as_deref().unwrap_or("antigravity").to_string();
    let runtime = AntigravityRuntimeContext {
        app: app.clone(),
        session_id: session_id.clone(),
        invocation_key: invocation_key.clone(),
        project_path: project_path.clone(),
        prompt: effective_prompt.clone(),
        exec_model: exec_model.clone(),
        registry: registry.inner().clone(),
        active_child_by_invocation_key: process_state.active_child_by_invocation_key.clone(),
        active_child_by_claude_session: process_state.active_child_by_claude_session.clone(),
        invocation_tab_session_by_key: process_state.invocation_tab_session_by_key.clone(),
        antigravity_path: spawn_params.antigravity_path.clone(),
        path_env: spawn_params.path_env.clone(),
        default_settings: spawn_params.default_settings.clone(),
    };

    // CLI 自身直接处理的斜杠命令（/model、/usage 等）不支持 stream-json 输入，回退单次 `agy -p`。
    if is_antigravity_cli_only_slash_command(trimmed_prompt) {
        let child = spawn_antigravity_process(&spawn_params)?;
        let wait_child = Arc::new(TokioMutex::new(None));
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
        emit_antigravity_stdout_line(
            &app,
            &runtime.session_id,
            &antigravity_init_stream_line(&runtime.session_id),
            invocation_key.as_deref(),
        );
        registry.register(
            runtime.session_id.clone(),
            runtime.project_path.clone(),
            model_label,
        );
        attach_antigravity_child_io(&runtime, child, wait_child, used_resume, true)?;
        return Ok(());
    }

    // 优先复用同标签页的常驻 `--input-format stream-json` 进程，避免每轮冷启动与上下文重加载。
    let desired_config = AntigravityPersistentConfig {
        project_path: project_path.clone(),
        exec_model: exec_model.clone(),
        default_settings,
    };
    let existing_session = antigravity_persistent_sessions()
        .lock()
        .await
        .get(&session_id)
        .cloned();

    if let Some(existing) = existing_session {
        let can_reuse = !force_new
            && existing.config == desired_config
            && is_antigravity_persistent_session_alive(&existing).await
            && existing.active_turn.lock().await.is_none();
        if can_reuse {
            if let Some(inv) = invocation_key.as_deref().filter(|s| !s.is_empty()) {
                process_state
                    .active_child_by_invocation_key
                    .lock()
                    .await
                    .insert(inv.to_string(), existing.wait_child.clone());
                process_state
                    .invocation_tab_session_by_key
                    .lock()
                    .await
                    .insert(inv.to_string(), runtime.session_id.clone());
            }
            process_state
                .active_child_by_claude_session
                .lock()
                .await
                .insert(runtime.session_id.clone(), existing.wait_child.clone());
            *existing.active_turn.lock().await = Some(AntigravityActiveTurn {
                invocation_key: invocation_key.clone(),
                prompt: effective_prompt.clone(),
                used_resume: false,
                allow_resume_retry: false,
            });
            emit_antigravity_stdout_line(
                &app,
                &runtime.session_id,
                &antigravity_init_stream_line(&runtime.session_id),
                invocation_key.as_deref(),
            );
            registry.register(
                runtime.session_id.clone(),
                runtime.project_path.clone(),
                model_label.clone(),
            );
            if write_antigravity_stream_prompt(&existing.stdin, &effective_prompt)
                .await
                .is_ok()
            {
                return Ok(());
            }
            // 写入失败（进程刚退出/管道断开）：清理旧槽位后透明重建常驻进程。
            *existing.active_turn.lock().await = None;
        }
        {
            let mut pool = antigravity_persistent_sessions().lock().await;
            if pool
                .get(&session_id)
                .is_some_and(|s| Arc::ptr_eq(s, &existing))
            {
                pool.remove(&session_id);
            }
        }
        shutdown_antigravity_persistent_session(&existing).await;
    }

    let mut child = spawn_antigravity_streaming_process(&spawn_params)?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to get agy streaming stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to get agy streaming stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to get agy streaming stderr".to_string())?;

    let persistent = Arc::new(AntigravityPersistentSession {
        config: desired_config,
        stdin: Arc::new(TokioMutex::new(stdin)),
        wait_child: Arc::new(TokioMutex::new(Some(child))),
        active_turn: Arc::new(TokioMutex::new(Some(AntigravityActiveTurn {
            invocation_key: invocation_key.clone(),
            prompt: effective_prompt.clone(),
            used_resume,
            allow_resume_retry: true,
        }))),
    });

    antigravity_persistent_sessions()
        .lock()
        .await
        .insert(runtime.session_id.clone(), persistent.clone());
    if let Some(inv) = invocation_key.as_deref().filter(|s| !s.is_empty()) {
        process_state
            .active_child_by_invocation_key
            .lock()
            .await
            .insert(inv.to_string(), persistent.wait_child.clone());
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
            .insert(runtime.session_id.clone(), persistent.wait_child.clone());
    }

    emit_antigravity_stdout_line(
        &app,
        &runtime.session_id,
        &antigravity_init_stream_line(&runtime.session_id),
        invocation_key.as_deref(),
    );
    registry.register(
        runtime.session_id.clone(),
        runtime.project_path.clone(),
        model_label,
    );

    if let Err(err) = write_antigravity_stream_prompt(&persistent.stdin, &effective_prompt).await {
        antigravity_persistent_sessions()
            .lock()
            .await
            .remove(&runtime.session_id);
        shutdown_antigravity_persistent_session(&persistent).await;
        return Err(err);
    }

    attach_antigravity_streaming_io(&runtime, persistent, stdout, stderr);
    Ok(())
}

fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(ch) = chars.next() {
                    if ch.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn parse_antigravity_models_cli_output(stdout: &str) -> Vec<AntigravityModelListItem> {
    let cleaned = strip_ansi_codes(stdout);
    let mut out = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for line in cleaned.lines() {
        let t = line.trim();
        if t.is_empty()
            || t.starts_with("Error")
            || t.starts_with("Not logged")
            || t.starts_with("Unknown")
            || t.starts_with("Commands:")
            || t.starts_with("Options:")
            || t.starts_with("Usage:")
            || t.starts_with("Available")
            || t.starts_with("MODEL")
        {
            continue;
        }
        let mut parts = t.split_whitespace();
        let Some(id) = parts.next() else {
            continue;
        };
        if id.starts_with('-') || id.starts_with('┌') || id.starts_with('│') || id.starts_with('─') {
            continue;
        }
        if id.len() < 2 {
            continue;
        }
        if !seen.insert(id.to_string()) {
            continue;
        }
        let rest = parts.collect::<Vec<_>>().join(" ");
        let display_name = if rest.is_empty() {
            id.to_string()
        } else {
            rest
        };
        out.push(AntigravityModelListItem {
            id: id.to_string(),
            display_name,
        });
    }
    out
}

static ANTIGRAVITY_MODEL_CACHE: ModelProbeCache<AntigravityModelListItem> = ModelProbeCache::new();

async fn try_list_antigravity_models_via_cli() -> Vec<AntigravityModelListItem> {
    ANTIGRAVITY_MODEL_CACHE
        .get_or_load(load_antigravity_models_via_cli)
        .await
}

async fn load_antigravity_models_via_cli() -> Vec<AntigravityModelListItem> {
    let Ok(Ok((bin, path_env))) = tokio::task::spawn_blocking(|| {
        find_antigravity_binary().map(|bin| (bin, antigravity_merged_path_env()))
    })
    .await
    else {
        return Vec::new();
    };
    let mut cmd = Command::new(&bin);
    apply_antigravity_child_env(&mut cmd, &path_env);
    cmd.arg("models");
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    let Ok(output) = output_with_timeout(&mut cmd, Duration::from_secs(4)).await else {
        return Vec::new();
    };
    let Ok(output) = output else {
        return Vec::new();
    };
    let mut items =
        parse_antigravity_models_cli_output(&String::from_utf8_lossy(&output.stdout));
    if items.is_empty() {
        items = parse_antigravity_models_cli_output(&String::from_utf8_lossy(&output.stderr));
    }
    items
}

/// 列出 Antigravity 可选模型：内置默认档位 + `agy models` 动态补充。
#[tauri::command]
pub async fn antigravity_list_models() -> Result<Vec<AntigravityModelListItem>, String> {
    let mut out = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for (id, display_name) in ANTIGRAVITY_BUILTIN_MODELS {
        if seen.insert((*id).to_string()) {
            out.push(AntigravityModelListItem {
                id: (*id).to_string(),
                display_name: (*display_name).to_string(),
            });
        }
    }
    for item in try_list_antigravity_models_via_cli().await {
        if seen.insert(item.id.clone()) {
            out.push(item);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_model_skips_auto() {
        assert_eq!(normalize_antigravity_model(Some("auto")), None);
        assert_eq!(normalize_antigravity_model(Some("default")), None);
        assert_eq!(
            normalize_antigravity_model(Some("gemini-4-neon-high")),
            Some("gemini-4-neon-high".to_string())
        );
    }

    #[test]
    fn resume_id_trim() {
        assert_eq!(
            normalize_antigravity_resume_session_id(Some("  conv-123  ")),
            Some("conv-123".to_string())
        );
        assert_eq!(normalize_antigravity_resume_session_id(Some("   ")), None);
    }

    #[test]
    fn parse_list_models_lines() {
        let raw = "gemini-4-neon-xhigh  Gemini 4 Neon (XHigh)\ngemini-3.8-flash-high  Gemini 3.8 Flash (High)\n";
        let items = parse_antigravity_models_cli_output(raw);
        assert!(items.iter().any(|i| i.id == "gemini-4-neon-xhigh"));
        assert!(items.iter().any(|i| i.id == "gemini-3.8-flash-high"));
    }

    fn collect_args(settings: Option<&AntigravityDefaultSettings>) -> Vec<String> {
        let mut cmd = Command::new("agy");
        configure_antigravity_print_command(&mut cmd, "hello", None, None, false, settings);
        cmd.as_std()
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn permission_args_default_to_skip_permissions() {
        let args = collect_args(None);
        assert!(args.contains(&"--dangerously-skip-permissions".to_string()));
        assert!(!args.contains(&"--sandbox".to_string()));
        assert!(!args.contains(&"--mode".to_string()));
    }

    #[test]
    fn permission_args_map_auto_accept_edits_plan_full_and_custom() {
        let auto_args = collect_args(Some(&AntigravityDefaultSettings {
            permission_mode: Some("auto".to_string()),
            sandbox: None,
        }));
        assert!(auto_args.windows(2).any(|w| w[0] == "--mode" && w[1] == "auto"));
        assert!(auto_args.contains(&"--sandbox".to_string()));
        assert!(!auto_args.contains(&"--dangerously-skip-permissions".to_string()));

        let plan_args = collect_args(Some(&AntigravityDefaultSettings {
            permission_mode: Some("plan".to_string()),
            sandbox: Some(false),
        }));
        assert!(plan_args.windows(2).any(|w| w[0] == "--mode" && w[1] == "plan"));
        assert!(!plan_args.contains(&"--sandbox".to_string()));

        let edit_args = collect_args(Some(&AntigravityDefaultSettings {
            permission_mode: Some("accept-edits".to_string()),
            sandbox: Some(true),
        }));
        assert!(edit_args.windows(2).any(|w| w[0] == "--mode" && w[1] == "accept-edits"));
        assert!(edit_args.contains(&"--sandbox".to_string()));

        let full_sandbox_args = collect_args(Some(&AntigravityDefaultSettings {
            permission_mode: Some("full".to_string()),
            sandbox: Some(true),
        }));
        assert!(full_sandbox_args.contains(&"--dangerously-skip-permissions".to_string()));
        assert!(full_sandbox_args.contains(&"--sandbox".to_string()));

        let custom_args = collect_args(Some(&AntigravityDefaultSettings {
            permission_mode: Some("custom".to_string()),
            sandbox: None,
        }));
        assert!(!custom_args.contains(&"--mode".to_string()));
        assert!(!custom_args.contains(&"--dangerously-skip-permissions".to_string()));
        assert!(!custom_args.contains(&"--sandbox".to_string()));
    }

    #[test]
    fn streaming_command_uses_stream_json_stdin_without_print_flag() {
        let mut cmd = Command::new("agy");
        configure_antigravity_streaming_command(
            &mut cmd,
            Some("gemini-4-neon-medium"),
            Some("conv-42"),
            false,
            None,
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w[0] == "--input-format" && w[1] == "stream-json"));
        assert!(args.windows(2).any(|w| w[0] == "--output-format" && w[1] == "stream-json"));
        assert!(!args.contains(&"-p".to_string()));
        assert!(args.windows(2).any(|w| w[0] == "--model" && w[1] == "gemini-4-neon-medium"));
        assert!(args.windows(2).any(|w| w[0] == "--conversation" && w[1] == "conv-42"));
    }

    #[test]
    fn cli_only_slash_commands_fallback_to_oneshot_while_skills_use_streaming() {
        assert!(is_antigravity_cli_only_slash_command("/model"));
        assert!(is_antigravity_cli_only_slash_command("  /usage "));
        assert!(is_antigravity_cli_only_slash_command("/effort high"));
        assert!(!is_antigravity_cli_only_slash_command("/wechat-mp-article-writer 写一篇鱼油文章"));
        assert!(!is_antigravity_cli_only_slash_command("普通写作请求"));
    }

    #[test]
    fn stream_user_message_matches_antigravity_schema() {
        let raw = build_antigravity_stream_user_message("hello world");
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["event"], "user");
        assert_eq!(parsed["message"]["content"], "hello world");
    }
}
