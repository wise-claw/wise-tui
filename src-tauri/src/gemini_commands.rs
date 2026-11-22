//! Gemini CLI execution (`gemini -p … --output-format stream-json --yolo`) for Wise sessions.

use crate::child_slot_wait::wait_child_slot_exit_status;
use crate::claude_commands::{ClaudeProcessState, ClaudeSessionRegistry};
use crate::claude_events::{
    emit_adapted_stream_payload, CLAUDE_STREAM_EVENT_COMPLETE, CLAUDE_STREAM_EVENT_OUTPUT,
};
use crate::gemini_binary::{apply_gemini_child_env, find_gemini_binary, gemini_merged_path_env};
use crate::gemini_stream_adapter::{
    gemini_assistant_stream_line, gemini_init_stream_line, gemini_session_clear_line,
    GeminiStdoutMap, GeminiStdoutMapper,
};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex as TokioMutex;
use uuid::Uuid;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GeminiCompletePayload {
    session_id: String,
    success: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiModelListItem {
    pub id: String,
    pub display_name: String,
}

const GEMINI_BUILTIN_MODELS: &[(&str, &str)] = &[
    ("auto", "智能路由（Auto）"),
    ("gemini-2.5-pro", "Gemini 2.5 Pro"),
    ("gemini-2.5-flash", "Gemini 2.5 Flash"),
    ("gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite"),
    ("gemini-3-pro-preview", "Gemini 3 Pro Preview"),
    ("gemini-3-flash-preview", "Gemini 3 Flash Preview"),
];

struct GeminiSpawnParams {
    gemini_path: String,
    project_path: String,
    prompt: String,
    exec_model: Option<String>,
    resume_session_id: Option<String>,
    force_new_session: bool,
    path_env: String,
}

#[derive(Clone)]
struct GeminiRuntimeContext {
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
    gemini_path: String,
    path_env: String,
}

fn normalize_gemini_model(raw: Option<&str>) -> Option<String> {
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

fn normalize_gemini_resume_session_id(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn emit_gemini_stdout_line(app: &AppHandle, sid: &str, line: &str, invocation_key: Option<&str>) {
    emit_adapted_stream_payload(app, CLAUDE_STREAM_EVENT_OUTPUT, sid, &line, invocation_key);
}

fn emit_gemini_complete(app: &AppHandle, sid: &str, success: bool, invocation_key: Option<&str>) {
    let payload = GeminiCompletePayload {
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

fn configure_gemini_print_command(
    cmd: &mut Command,
    prompt: &str,
    model: Option<&str>,
    resume_session_id: Option<&str>,
    force_new_session: bool,
) {
    // 非交互无头流式 JSON 模式，自动放行工具调用；使用 --prompt= 避免以 `-` 开头的提示词被 yargs 误判为参数。
    cmd.arg(format!("--prompt={prompt}"));
    cmd.arg("--output-format").arg("stream-json");
    cmd.arg("--yolo");
    if let Some(model_name) = normalize_gemini_model(model) {
        cmd.arg("--model").arg(model_name);
    }
    if !force_new_session {
        if let Some(resume_id) = resume_session_id {
            cmd.arg("--resume").arg(resume_id);
        }
    }
}

fn stderr_suggests_resume_session_missing(lines: &[String]) -> bool {
    lines.iter().any(|line| {
        let lower = line.to_lowercase();
        let has_session_word = lower.contains("session") || lower.contains("resume") || line.contains("会话");
        has_session_word
            && (lower.contains("not found")
                || lower.contains("no such")
                || lower.contains("unknown")
                || lower.contains("does not exist")
                || lower.contains("invalid")
                || lower.contains("expired")
                || lower.contains("no previous")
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
        || lower.contains("quota")
        || lower.contains("rate limit")
        || lower.contains("resource_exhausted")
        || lower.contains("401")
        || lower.contains("403")
        || lower.contains("429")
        || lower.contains("api key")
        || lower.contains("apikey")
        || lower.contains("gemini_api_key")
        || lower.contains("login")
        || lower.contains("auth")
}

fn build_gemini_failure_diagnostic(
    stderr_lines: &[String],
    stdout_error: Option<&str>,
    exit_code: Option<i32>,
) -> String {
    if exit_code == Some(42) {
        if let Some(msg) = stdout_error.map(str::trim).filter(|s| !s.is_empty()) {
            return format!("Gemini CLI 参数或输入错误（退出码 42）：{msg}");
        }
        return "Gemini CLI 参数或输入错误（退出码 42），请检查模型名称与提示词内容。".to_string();
    }
    if exit_code == Some(53) {
        return "Gemini CLI 已达到单次执行最大轮次上限（退出码 53）。".to_string();
    }
    if let Some(line) = stderr_lines
        .iter()
        .rev()
        .find(|l| stderr_line_is_actionable(l))
    {
        return format!("Gemini CLI 执行失败：{}", line.trim());
    }
    if let Some(msg) = stdout_error.map(str::trim).filter(|s| !s.is_empty()) {
        return format!("Gemini CLI 执行失败：{}", msg);
    }
    if let Some(last) = stderr_lines.iter().rev().find(|l| !l.trim().is_empty()) {
        return format!("Gemini CLI 执行失败：{}", last.trim());
    }
    "Gemini CLI 执行失败（未捕获到错误输出）。请检查 Google 登录状态（在终端运行 gemini 完成登录）\
或 GEMINI_API_KEY 与网络代理配置。"
        .to_string()
}

fn validate_gemini_project_path(project_path: &str) -> Result<(), String> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return Err("Gemini CLI 执行需要有效的仓库路径".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_dir() {
        return Err(format!("Gemini CLI 仓库路径不存在或不是目录: {trimmed}"));
    }
    Ok(())
}

fn build_gemini_command(params: &GeminiSpawnParams) -> Command {
    let mut cmd = Command::new(&params.gemini_path);
    configure_gemini_print_command(
        &mut cmd,
        params.prompt.trim(),
        params.exec_model.as_deref(),
        params.resume_session_id.as_deref(),
        params.force_new_session,
    );
    cmd.current_dir(&params.project_path);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    apply_gemini_child_env(&mut cmd, &params.path_env);
    cmd
}

fn spawn_gemini_process(params: &GeminiSpawnParams) -> Result<Child, String> {
    build_gemini_command(params)
        .spawn()
        .map_err(|e| format!("Failed to start gemini: {e}"))
}

fn attach_gemini_child_io(
    ctx: &GeminiRuntimeContext,
    mut child: Child,
    wait_child: Arc<TokioMutex<Option<Child>>>,
    used_resume: bool,
    allow_resume_retry: bool,
) -> Result<(), String> {
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to get gemini stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to get gemini stderr".to_string())?;

    {
        let mut slot = wait_child
            .try_lock()
            .map_err(|_| "Failed to lock gemini child slot".to_string())?;
        *slot = Some(child);
    }

    let stdout_error_message = Arc::new(TokioMutex::new(None::<String>));
    let saw_success_result = Arc::new(TokioMutex::new(false));
    let app_stdout = ctx.app.clone();
    let session_id_stdout = ctx.session_id.clone();
    let invocation_key_stdout = ctx.invocation_key.clone();
    let stdout_error_writer = stdout_error_message.clone();
    let saw_success_writer = saw_success_result.clone();
    tokio::spawn(async move {
        let reader = BufReader::new(stdout);
        let mut lines = reader.lines();
        let mut mapper = GeminiStdoutMapper::default();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim().is_empty() {
                continue;
            }
            let stream_lines = match mapper.map_line(&line) {
                GeminiStdoutMap::PlainText => vec![gemini_assistant_stream_line(&line)],
                GeminiStdoutMap::StreamLines(mapped) if mapped.is_empty() => continue,
                GeminiStdoutMap::StreamLines(mapped) => mapped,
            };
            if let Some(msg) = mapper.last_error() {
                *stdout_error_writer.lock().await = Some(msg.to_string());
            }
            if mapper.saw_success_result() {
                *saw_success_writer.lock().await = true;
            }
            for stream_line in stream_lines {
                emit_gemini_stdout_line(
                    &app_stdout,
                    &session_id_stdout,
                    &stream_line,
                    invocation_key_stdout.as_deref(),
                );
            }
        }
    });

    let stderr_lines = Arc::new(TokioMutex::new(
        crate::cli_stderr_log::BoundedStderrLog::default(),
    ));
    let stderr_lines_reader = stderr_lines.clone();
    let app_stderr = ctx.app.clone();
    let session_id_stderr = ctx.session_id.clone();
    let invocation_key_stderr = ctx.invocation_key.clone();
    tokio::spawn(async move {
        let reader = BufReader::new(stderr);
        let mut lines = reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            stderr_lines_reader.lock().await.push(trimmed);
            if stderr_line_is_actionable(trimmed) {
                emit_gemini_stdout_line(
                    &app_stderr,
                    &session_id_stderr,
                    &gemini_assistant_stream_line(&format!("Gemini CLI: {trimmed}")),
                    invocation_key_stderr.as_deref(),
                );
            }
        }
    });

    let app_wait = ctx.app.clone();
    let session_id_wait = ctx.session_id.clone();
    let invocation_key_wait = ctx.invocation_key.clone();
    let registry_wait = ctx.registry.clone();
    let runtime_wait = ctx.clone();
    let wait_child_wait = wait_child.clone();
    let stdout_error_reader = stdout_error_message.clone();
    let saw_success_reader = saw_success_result.clone();
    let active_child_by_invocation = ctx.active_child_by_invocation_key.clone();
    let active_child_by_session = ctx.active_child_by_claude_session.clone();
    tokio::spawn(async move {
        // 不可在持有 wait_child 锁时 await child.wait：否则 cancel_* 无法抢锁 kill。
        let exit_status = wait_child_slot_exit_status(&wait_child_wait).await;

        if let Some(inv) = invocation_key_wait.as_deref().filter(|s| !s.is_empty()) {
            active_child_by_invocation.lock().await.remove(inv);
        }
        if !session_id_wait.is_empty() {
            active_child_by_session.lock().await.remove(&session_id_wait);
        }

        let exit_code = exit_status.and_then(|s| s.code());
        let had_success_result = *saw_success_reader.lock().await;
        // Gemini CLI 偶发在输出 status=success 的 result 事件后退出码为 137，按成功兜底。
        let success = exit_status.map(|status| status.success()).unwrap_or(false)
            || (had_success_result && exit_code == Some(137));
        let stdout_err = stdout_error_reader.lock().await.clone();
        let lines = stderr_lines.lock().await.lines();
        if !success {
            if used_resume
                && allow_resume_retry
                && stderr_suggests_resume_session_missing(&lines)
            {
                emit_gemini_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &gemini_session_clear_line(),
                    invocation_key_wait.as_deref(),
                );
                emit_gemini_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &gemini_assistant_stream_line(
                        "Gemini CLI 续接会话已失效，正在自动以新会话重试…",
                    ),
                    invocation_key_wait.as_deref(),
                );
                let retry_params = GeminiSpawnParams {
                    gemini_path: runtime_wait.gemini_path.clone(),
                    project_path: runtime_wait.project_path.clone(),
                    prompt: runtime_wait.prompt.clone(),
                    exec_model: runtime_wait.exec_model.clone(),
                    resume_session_id: None,
                    force_new_session: true,
                    path_env: runtime_wait.path_env.clone(),
                };
                match spawn_gemini_process(&retry_params) {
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
                        if attach_gemini_child_io(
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
                        emit_gemini_stdout_line(
                            &app_wait,
                            &session_id_wait,
                            &gemini_assistant_stream_line(&format!(
                                "Gemini CLI 自动重试失败：{retry_err}"
                            )),
                            invocation_key_wait.as_deref(),
                        );
                    }
                }
            } else {
                let diagnostic = build_gemini_failure_diagnostic(
                    &lines,
                    stdout_err.as_deref(),
                    exit_code,
                );
                emit_gemini_stdout_line(
                    &app_wait,
                    &session_id_wait,
                    &gemini_assistant_stream_line(&diagnostic),
                    invocation_key_wait.as_deref(),
                );
            }
        }

        registry_wait.mark_completed(&session_id_wait, success);
        emit_gemini_complete(
            &app_wait,
            &session_id_wait,
            success,
            invocation_key_wait.as_deref(),
        );
    });

    Ok(())
}

#[tauri::command]
pub(crate) async fn execute_gemini_code(
    app: tauri::AppHandle,
    project_path: String,
    prompt: String,
    model: Option<String>,
    invocation_key: Option<String>,
    tab_session_id: Option<String>,
    gemini_resume_session_id: Option<String>,
    force_new_session: Option<bool>,
) -> Result<(), String> {
    let exec_model = normalize_gemini_model(model.as_deref());

    validate_gemini_project_path(&project_path)?;

    let trimmed_prompt = prompt.trim();
    if trimmed_prompt.is_empty() {
        return Err("Gemini CLI 执行需要非空提示词".to_string());
    }

    let registry = app.state::<ClaudeSessionRegistry>();
    let process_state = app.state::<ClaudeProcessState>();
    let session_id = tab_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("gemini-{}", Uuid::new_v4().simple()));

    let gemini_path = find_gemini_binary()?;
    let resume_id = normalize_gemini_resume_session_id(gemini_resume_session_id.as_deref());
    let force_new = force_new_session.unwrap_or(false);
    let used_resume = !force_new && resume_id.is_some();
    let path_env = gemini_merged_path_env();
    let spawn_params = GeminiSpawnParams {
        gemini_path,
        project_path: project_path.clone(),
        prompt: trimmed_prompt.to_string(),
        exec_model: exec_model.clone(),
        resume_session_id: resume_id.clone(),
        force_new_session: force_new,
        path_env,
    };

    let child = spawn_gemini_process(&spawn_params)?;
    let wait_child = Arc::new(TokioMutex::new(None));

    let model_label = exec_model.as_deref().unwrap_or("gemini").to_string();
    let runtime = GeminiRuntimeContext {
        app: app.clone(),
        session_id,
        invocation_key: invocation_key.clone(),
        project_path,
        prompt: trimmed_prompt.to_string(),
        exec_model,
        registry: registry.inner().clone(),
        active_child_by_invocation_key: process_state.active_child_by_invocation_key.clone(),
        active_child_by_claude_session: process_state.active_child_by_claude_session.clone(),
        gemini_path: spawn_params.gemini_path.clone(),
        path_env: spawn_params.path_env.clone(),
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

    emit_gemini_stdout_line(
        &app,
        &runtime.session_id,
        &gemini_init_stream_line(&runtime.session_id),
        invocation_key.as_deref(),
    );
    registry.register(
        runtime.session_id.clone(),
        runtime.project_path.clone(),
        model_label,
    );

    attach_gemini_child_io(&runtime, child, wait_child, used_resume, true)?;
    Ok(())
}

fn read_configured_gemini_model_from_settings(raw: &str) -> Option<String> {
    let val = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    val.get("model")
        .and_then(|m| {
            m.as_str()
                .map(|s| s.to_string())
                .or_else(|| m.get("name").and_then(serde_json::Value::as_str).map(|s| s.to_string()))
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn load_user_configured_gemini_models() -> Vec<GeminiModelListItem> {
    let mut out = Vec::new();
    if let Ok(env_model) = std::env::var("GEMINI_MODEL") {
        if let Some(model_id) = normalize_gemini_model(Some(&env_model)) {
            out.push(GeminiModelListItem {
                id: model_id.clone(),
                display_name: format!("{model_id}（环境变量）"),
            });
        }
    }
    let Some(home) = dirs::home_dir() else {
        return out;
    };
    let settings_path = home.join(".gemini").join("settings.json");
    if let Ok(raw) = std::fs::read_to_string(settings_path) {
        if let Some(model_id) = read_configured_gemini_model_from_settings(&raw) {
            if !model_id.eq_ignore_ascii_case("auto") && !model_id.eq_ignore_ascii_case("default") {
                out.push(GeminiModelListItem {
                    id: model_id.clone(),
                    display_name: format!("{model_id}（用户配置）"),
                });
            }
        }
    }
    out
}

/// 列出 Gemini CLI 可选模型：内置模型列表 + `~/.gemini/settings.json` 自定义默认模型。
#[tauri::command]
pub async fn gemini_list_models() -> Result<Vec<GeminiModelListItem>, String> {
    let mut out = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for (id, display_name) in GEMINI_BUILTIN_MODELS {
        if seen.insert((*id).to_string()) {
            out.push(GeminiModelListItem {
                id: (*id).to_string(),
                display_name: (*display_name).to_string(),
            });
        }
    }
    let configured = tokio::task::spawn_blocking(load_user_configured_gemini_models)
        .await
        .unwrap_or_default();
    for item in configured {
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
    fn normalize_model_skips_auto_and_default() {
        assert_eq!(normalize_gemini_model(Some("auto")), None);
        assert_eq!(normalize_gemini_model(Some("default")), None);
        assert_eq!(
            normalize_gemini_model(Some("gemini-2.5-pro")),
            Some("gemini-2.5-pro".to_string())
        );
    }

    #[test]
    fn resume_id_trim() {
        assert_eq!(
            normalize_gemini_resume_session_id(Some("  sess-123  ")),
            Some("sess-123".to_string())
        );
        assert_eq!(normalize_gemini_resume_session_id(Some("   ")), None);
    }

    #[test]
    fn reads_model_from_settings_json() {
        assert_eq!(
            read_configured_gemini_model_from_settings(r#"{"model":"gemini-2.5-pro"}"#),
            Some("gemini-2.5-pro".to_string())
        );
        assert_eq!(
            read_configured_gemini_model_from_settings(r#"{"model":{"name":"gemini-3-pro-preview"}}"#),
            Some("gemini-3-pro-preview".to_string())
        );
    }

    #[test]
    fn diagnostics_handle_standard_exit_codes() {
        assert!(build_gemini_failure_diagnostic(&[], None, Some(42)).contains("42"));
        assert!(build_gemini_failure_diagnostic(&[], None, Some(53)).contains("53"));
    }

    #[test]
    fn configure_command_uses_equals_prompt_for_leading_dash() {
        let mut cmd = Command::new("gemini");
        configure_gemini_print_command(
            &mut cmd,
            "- fix this bug",
            Some("gemini-2.5-pro"),
            Some("sess-123"),
            false,
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args[0], "--prompt=- fix this bug");
        assert!(args.contains(&"--output-format".to_string()));
        assert!(args.contains(&"stream-json".to_string()));
        assert!(args.contains(&"--yolo".to_string()));
        assert!(args.contains(&"--model".to_string()));
        assert!(args.contains(&"gemini-2.5-pro".to_string()));
        assert!(args.contains(&"--resume".to_string()));
        assert!(args.contains(&"sess-123".to_string()));
    }
}
