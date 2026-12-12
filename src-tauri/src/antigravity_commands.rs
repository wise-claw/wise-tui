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
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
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
    antigravity_path: String,
    path_env: String,
    default_settings: Option<AntigravityDefaultSettings>,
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
        default_settings,
    };

    let child = spawn_antigravity_process(&spawn_params)?;
    let wait_child = Arc::new(TokioMutex::new(None));

    let model_label = exec_model.as_deref().unwrap_or("antigravity").to_string();
    let runtime = AntigravityRuntimeContext {
        app: app.clone(),
        session_id,
        invocation_key: invocation_key.clone(),
        project_path,
        prompt: effective_prompt,
        exec_model,
        registry: registry.inner().clone(),
        active_child_by_invocation_key: process_state.active_child_by_invocation_key.clone(),
        active_child_by_claude_session: process_state.active_child_by_claude_session.clone(),
        antigravity_path: spawn_params.antigravity_path.clone(),
        path_env: spawn_params.path_env.clone(),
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
}
