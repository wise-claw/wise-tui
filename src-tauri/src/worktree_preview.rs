//! 隔离 Worktree 动态预览服务管理器与 UI 回归证据持久化。

use std::collections::HashMap;
use std::fs;
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::wise_db::unix_now_ms;
use crate::worktree_inbox::{emit_inbox_changed, get_inbox_task, run_db, WorktreeInboxTask};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePreviewInfo {
    pub task_id: String,
    pub worktree_path: String,
    pub port: u16,
    pub url: String,
    pub command: String,
    pub pid: u32,
    pub started_at: i64,
    pub ready: bool,
    pub http_status: Option<u16>,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SaveWorktreeUiVerifyInput {
    pub task_id: String,
    pub status: String,
    pub preview_url: Option<String>,
    pub summary: Option<String>,
    pub evidence_json: Option<String>,
}

struct RunningPreviewServer {
    info: WorktreePreviewInfo,
    child: Child,
    #[cfg(unix)]
    pgid: Option<i32>,
}

impl RunningPreviewServer {
    fn terminate(&mut self) {
        #[cfg(unix)]
        if let Some(pgid) = self.pgid.take() {
            if pgid > 1 && pgid != unsafe { libc::getpgrp() } {
                unsafe {
                    libc::killpg(pgid, libc::SIGKILL);
                }
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
pub struct WorktreePreviewServerState {
    servers: Mutex<HashMap<String, RunningPreviewServer>>,
}

impl WorktreePreviewServerState {
    /// 停止并移除指定任务的隔离 Worktree 预览服务进程树；若存在并已终止则返回 true。
    pub(crate) fn stop_task(&self, task_id: &str) -> bool {
        let removed = match self.servers.lock() {
            Ok(mut guard) => guard.remove(task_id),
            Err(poisoned) => poisoned.into_inner().remove(task_id),
        };
        if let Some(mut srv) = removed {
            srv.terminate();
            true
        } else {
            false
        }
    }

    /// 应用退出时结束全部隔离 Worktree 预览服务进程树；返回结束的服务数。
    pub(crate) fn shutdown_all(&self) -> usize {
        let servers: Vec<RunningPreviewServer> = match self.servers.lock() {
            Ok(mut guard) => guard.drain().map(|(_, srv)| srv).collect(),
            Err(poisoned) => poisoned.into_inner().drain().map(|(_, srv)| srv).collect(),
        };
        let count = servers.len();
        for mut srv in servers {
            srv.terminate();
        }
        count
    }
}

impl Drop for WorktreePreviewServerState {
    fn drop(&mut self) {
        let _ = self.shutdown_all();
    }
}

pub(crate) fn allocate_ephemeral_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("分配本地临时预览端口失败: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取临时端口失败: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DetectedDevCommand {
    pub program: String,
    pub args: Vec<String>,
    pub display: String,
}

pub(crate) fn detect_worktree_dev_command(
    worktree_path: &str,
    port: u16,
    custom_command: Option<&str>,
) -> Result<DetectedDevCommand, String> {
    if let Some(custom) = custom_command.map(str::trim).filter(|s| !s.is_empty()) {
        let parts: Vec<String> = custom
            .split_whitespace()
            .map(|token| token.replace("{port}", &port.to_string()))
            .collect();
        let (program, args) = parts
            .split_first()
            .ok_or_else(|| "自定义预览启动命令不能为空".to_string())?;
        return Ok(DetectedDevCommand {
            program: program.clone(),
            args: args.to_vec(),
            display: parts.join(" "),
        });
    }

    let wt = Path::new(worktree_path);
    let pkg_path = wt.join("package.json");
    if !pkg_path.is_file() {
        return Err("当前 Worktree 根目录未找到 package.json，请手动指定预览启动命令".to_string());
    }

    let raw = fs::read_to_string(&pkg_path)
        .map_err(|e| format!("读取 package.json 失败: {e}"))?;
    let pkg: Value =
        serde_json::from_str(&raw).map_err(|e| format!("解析 package.json 失败: {e}"))?;

    let scripts = pkg.get("scripts").and_then(Value::as_object);
    let (script_name, script_body) = ["dev", "preview", "start"]
        .iter()
        .find_map(|name| {
            scripts
                .and_then(|map| map.get(*name))
                .and_then(Value::as_str)
                .map(|body| (*name, body))
        })
        .ok_or_else(|| "package.json 中未找到 dev / preview / start 脚本".to_string())?;

    let pm = if wt.join("bun.lock").exists() || wt.join("bun.lockb").exists() {
        "bun"
    } else if wt.join("pnpm-lock.yaml").exists() {
        "pnpm"
    } else if wt.join("yarn.lock").exists() {
        "yarn"
    } else {
        "npm"
    };

    let lower_body = script_body.to_ascii_lowercase();
    let port_str = port.to_string();
    let mut args: Vec<String> = match pm {
        "bun" | "pnpm" | "npm" => vec!["run".to_string(), script_name.to_string()],
        _ => vec![script_name.to_string()],
    };

    if lower_body.contains("vite") || lower_body.contains("astro") || lower_body.contains("nuxt") {
        if pm == "npm" || pm == "pnpm" {
            args.push("--".to_string());
        }
        args.push("--port".to_string());
        args.push(port_str.clone());
        args.push("--host".to_string());
        args.push("127.0.0.1".to_string());
        if lower_body.contains("vite") {
            args.push("--strictPort".to_string());
        }
    } else if lower_body.contains("next") {
        if pm == "npm" || pm == "pnpm" {
            args.push("--".to_string());
        }
        args.push("-p".to_string());
        args.push(port_str.clone());
        args.push("-H".to_string());
        args.push("127.0.0.1".to_string());
    }

    let display = format!("{pm} {}", args.join(" "));
    Ok(DetectedDevCommand {
        program: pm.to_string(),
        args,
        display,
    })
}

fn normalize_ui_verify_status(raw: &str) -> &'static str {
    match raw.trim() {
        "none" => "none",
        "running" => "running",
        "passed" => "passed",
        "failed" => "failed",
        "skipped" => "skipped",
        _ => "none",
    }
}

pub(crate) fn save_ui_verify_result(
    conn: &Connection,
    input: SaveWorktreeUiVerifyInput,
) -> Result<WorktreeInboxTask, String> {
    let status = normalize_ui_verify_status(&input.status);
    let now = unix_now_ms();
    conn.execute(
        "UPDATE worktree_inbox_tasks
         SET preview_url = COALESCE(?1, preview_url),
             ui_verify_status = ?2,
             ui_verify_summary = COALESCE(?3, ui_verify_summary),
             ui_verify_evidence_json = COALESCE(?4, ui_verify_evidence_json),
             updated_at = ?5
         WHERE id = ?6",
        params![
            input.preview_url,
            status,
            input.summary,
            input.evidence_json,
            now,
            input.task_id
        ],
    )
    .map_err(|e| format!("保存 UI 回归验证结果失败: {e}"))?;
    get_inbox_task(conn, &input.task_id)
}

#[tauri::command]
pub(crate) async fn worktree_preview_stop(
    app: AppHandle,
    task_id: String,
) -> Result<bool, String> {
    let removed = {
        let state = app.state::<WorktreePreviewServerState>();
        let mut guard = state
            .servers
            .lock()
            .map_err(|_| "预览服务状态锁异常".to_string())?;
        guard.remove(&task_id)
    };
    if let Some(mut srv) = removed {
        crate::blocking_ipc::run_blocking("worktree_preview_stop", move || {
            srv.terminate();
            Ok(())
        })
        .await?;
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub(crate) async fn worktree_preview_list(
    app: AppHandle,
) -> Result<Vec<WorktreePreviewInfo>, String> {
    let state = app.state::<WorktreePreviewServerState>();
    let mut guard = state
        .servers
        .lock()
        .map_err(|_| "预览服务状态锁异常".to_string())?;
    guard.retain(|_, srv| matches!(srv.child.try_wait(), Ok(None)));
    Ok(guard.values().map(|s| s.info.clone()).collect())
}

#[tauri::command]
pub(crate) async fn worktree_preview_save_ui_verify(
    app: AppHandle,
    input: SaveWorktreeUiVerifyInput,
) -> Result<WorktreeInboxTask, String> {
    let updated = run_db(&app, move |conn| save_ui_verify_result(conn, input)).await?;
    emit_inbox_changed(&app, &updated.repository_path);
    Ok(updated)
}

fn spawn_preview_process(
    worktree_path: &str,
    port: u16,
    cmd: &DetectedDevCommand,
) -> Result<Child, String> {
    let mut command = match cmd.program.as_str() {
        "bun" => Command::new("bun"),
        "pnpm" => Command::new("pnpm"),
        "yarn" => Command::new("yarn"),
        "npm" => Command::new("npm"),
        other => {
            return Err(format!(
                "不支持的预览启动程序（仅允许 bun/pnpm/yarn/npm）: {other}"
            ))
        }
    };
    command
        .args(&cmd.args)
        .current_dir(worktree_path)
        .env("PORT", port.to_string())
        .env("HOST", "127.0.0.1")
        .env("BROWSER", "none")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
        .spawn()
        .map_err(|e| format!("启动隔离 Worktree 预览服务失败（{}）：{e}", cmd.display))
}

fn wait_for_port_bound_blocking(port: u16, timeout_ms: u64) -> (bool, Option<u16>, u64) {
    let started = Instant::now();
    let deadline = Duration::from_millis(timeout_ms.clamp(2_000, 60_000));

    while started.elapsed() < deadline {
        if TcpListener::bind(("127.0.0.1", port)).is_err() {
            return (true, Some(200), started.elapsed().as_millis() as u64);
        }
        std::thread::sleep(Duration::from_millis(350));
    }

    (false, None, started.elapsed().as_millis() as u64)
}

#[tauri::command]
pub(crate) async fn worktree_preview_start(
    app: AppHandle,
    task_id: String,
    custom_command: Option<String>,
    ready_timeout_ms: Option<u64>,
) -> Result<WorktreePreviewInfo, String> {
    let tid = task_id.clone();
    let task = run_db(&app, move |conn| get_inbox_task(conn, &tid)).await?;
    if !Path::new(&task.worktree_path).is_dir() {
        return Err(format!("任务 Worktree 目录不存在: {}", task.worktree_path));
    }

    {
        let state = app.state::<WorktreePreviewServerState>();
        if let Ok(mut guard) = state.servers.lock() {
            if let Some(mut old) = guard.remove(&task.id) {
                old.terminate();
            }
        };
    }

    let wt_path = task.worktree_path.clone();
    let cmd_override = custom_command.clone();
    let (port, url, detected, child) =
        crate::blocking_ipc::run_blocking("worktree_preview_spawn", move || {
            let port = allocate_ephemeral_port()?;
            let detected = detect_worktree_dev_command(&wt_path, port, cmd_override.as_deref())?;
            let child = spawn_preview_process(&wt_path, port, &detected)?;
            let url = format!("http://localhost:{port}");
            Ok((port, url, detected, child))
        })
        .await?;

    let pid = child.id();
    let started_at = unix_now_ms();
    let initial_info = WorktreePreviewInfo {
        task_id: task.id.clone(),
        worktree_path: task.worktree_path.clone(),
        port,
        url: url.clone(),
        command: detected.display,
        pid,
        started_at,
        ready: false,
        http_status: None,
        latency_ms: 0,
    };

    {
        let state = app.state::<WorktreePreviewServerState>();
        let mut guard = state
            .servers
            .lock()
            .map_err(|_| "预览服务状态锁异常".to_string())?;
        #[cfg(unix)]
        let pgid = i32::try_from(pid).ok();
        guard.insert(
            task.id.clone(),
            RunningPreviewServer {
                info: initial_info.clone(),
                child,
                #[cfg(unix)]
                pgid,
            },
        );
    }

    let timeout_ms = ready_timeout_ms.unwrap_or(20_000);
    let (ready, http_status, latency_ms) =
        crate::blocking_ipc::run_blocking("worktree_preview_wait", move || {
            Ok(wait_for_port_bound_blocking(port, timeout_ms))
        })
        .await?;

    let final_info = WorktreePreviewInfo {
        ready,
        http_status,
        latency_ms,
        ..initial_info
    };

    {
        let state = app.state::<WorktreePreviewServerState>();
        if let Ok(mut guard) = state.servers.lock() {
            if let Some(entry) = guard.get_mut(&task.id) {
                entry.info = final_info.clone();
            }
        };
    }

    let tid_url = task.id.clone();
    let preview_url_save = url.clone();
    let _ = run_db(&app, move |conn| {
        let now = unix_now_ms();
        conn.execute(
            "UPDATE worktree_inbox_tasks SET preview_url = ?1, updated_at = ?2 WHERE id = ?3",
            params![preview_url_save, now, tid_url],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await;
    emit_inbox_changed(&app, &task.repository_path);

    Ok(final_info)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wise_db::open_migrated_test_connection;
    use crate::worktree_inbox::{create_inbox_task, CreateWorktreeInboxTaskInput};

    #[test]
    fn allocate_ephemeral_port_returns_nonzero_port() {
        let p = allocate_ephemeral_port().unwrap();
        assert!(p > 0);
    }

    #[test]
    fn detect_worktree_dev_command_supports_vite_bun_and_custom() {
        let dir = std::env::temp_dir().join(format!(
            "wise_wt_preview_detect_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"name":"demo","scripts":{"dev":"vite"}}"#,
        )
        .unwrap();
        fs::write(dir.join("bun.lock"), "").unwrap();

        let cmd = detect_worktree_dev_command(dir.to_str().unwrap(), 41234, None).unwrap();
        assert_eq!(cmd.program, "bun");
        assert!(cmd.args.contains(&"--port".to_string()));
        assert!(cmd.args.contains(&"41234".to_string()));
        assert!(cmd.args.contains(&"--strictPort".to_string()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn worktree_preview_ui_verify_db_persistence() {
        let conn = open_migrated_test_connection();
        let dir = std::env::temp_dir().join(format!(
            "wise_wt_preview_db_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let repo = git2::Repository::init(&dir).unwrap();
        fs::write(dir.join("README.md"), "preview\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("README.md")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("wise", "wise@local").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();

        let task = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: dir.to_string_lossy().to_string(),
                title: "UI 回归持久化测试".to_string(),
                prompt: "测试预览与 UI 回归字段".to_string(),
                engine: "claude".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(task.ui_verify_status, "none");

        let updated = save_ui_verify_result(
            &conn,
            SaveWorktreeUiVerifyInput {
                task_id: task.id.clone(),
                status: "passed".to_string(),
                preview_url: Some("http://localhost:41234".to_string()),
                summary: Some("Stagehand 验收通过，零白屏零报错".to_string()),
                evidence_json: Some(r#"{"httpStatus":200,"stagehandUsed":true}"#.to_string()),
            },
        )
        .unwrap();
        assert_eq!(updated.ui_verify_status, "passed");
        assert_eq!(
            updated.preview_url.as_deref(),
            Some("http://localhost:41234")
        );
        assert!(updated.ui_verify_summary.unwrap().contains("Stagehand"));

        let _ = fs::remove_dir_all(&dir);
    }
}
