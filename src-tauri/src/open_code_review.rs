//! Alibaba Open Code Review CLI adapter. No shell interpolation or repository refs changed.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

static ACTIVE: LazyLock<Mutex<HashMap<String, oneshot::Sender<()>>>> =
    LazyLock::new(Default::default);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OcrStatus {
    installed: bool,
    version: Option<String>,
    path: Option<String>,
    configured: bool,
    model: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OcrReviewArgs {
    repository_path: String,
    scope: String,
    base_ref: Option<String>,
    expected_tree: Option<String>,
    invocation_key: String,
    timeout_ms: Option<u64>,
}

pub(crate) fn find_binary() -> Result<PathBuf, String> {
    if let Ok(path) = crate::open_code_review_setup::managed_binary_path() {
        if path.is_file() {
            return Ok(path);
        }
    }
    let mut dirs = crate::claude_commands::claude_path_search_prefixes();
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    #[cfg(windows)]
    let names = ["ocr.exe", "opencodereview.exe", "ocr.cmd"];
    #[cfg(not(windows))]
    let names = ["ocr", "opencodereview"];
    for dir in dirs {
        for name in names {
            let path = dir.join(name);
            if !path.is_file() {
                continue;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if path
                    .metadata()
                    .map(|m| m.permissions().mode() & 0o111 == 0)
                    .unwrap_or(true)
                {
                    continue;
                }
            }
            return Ok(path);
        }
    }
    #[cfg(unix)]
    if let Some(path) = crate::login_shell_probe::find_in_login_shell("command -v ocr") {
        return Ok(path.into());
    }
    Err(
        "未安装 Open Code Review。请在 Git 与代码审查设置中点击「一键添加」安装并配置。"
            .into(),
    )
}

pub(crate) fn command(binary: &std::path::Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(binary);
    cmd.env(
        "PATH",
        crate::claude_commands::merge_path_env(
            &crate::claude_commands::claude_path_search_prefixes(),
        ),
    )
    .env("OCR_NO_UPDATE", "1")
    .stdin(Stdio::null())
    .kill_on_drop(true);
    cmd
}

#[tauri::command]
pub(crate) async fn open_code_review_status(
    repository_path: Option<String>,
) -> Result<OcrStatus, String> {
    let binding = tokio::task::spawn_blocking(move || {
        repository_path.as_deref().and_then(|path| {
            crate::open_code_review_setup::configured_provider(path)
                .ok()
                .flatten()
        })
    })
    .await
    .map_err(|e| e.to_string())?;
    let configured = binding.is_some();
    let model = binding.map(|(_, model)| model);
    let binary = tokio::task::spawn_blocking(find_binary)
        .await
        .map_err(|e| e.to_string())?;
    let Ok(binary) = binary else {
        return Ok(OcrStatus {
            installed: false,
            version: None,
            path: None,
            configured,
            model,
        });
    };
    let output = crate::cli_probe::output_with_timeout(
        command(&binary).arg("--version"),
        Duration::from_secs(8),
    )
    .await;
    let version = match output {
        Ok(Ok(out)) if out.status.success() => Some(
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string(),
        ),
        _ => None,
    };
    Ok(OcrStatus {
        installed: version.is_some(),
        version,
        path: Some(binary.to_string_lossy().into_owned()),
        configured,
        model,
    })
}

pub(crate) fn snapshot_tree(path: &str, scope: &str) -> Result<git2::Oid, String> {
    let repo = git2::Repository::open(path).map_err(|e| e.to_string())?;
    if !matches!(scope, "staged" | "uncommitted" | "branch") {
        return Err("不支持的审查范围".into());
    }
    let mut index = repo.index().map_err(|e| e.to_string())?;
    if scope != "staged" {
        index
            .add_all(["*"], git2::IndexAddOption::DEFAULT, None)
            .map_err(|e| e.to_string())?;
    }
    index.write_tree().map_err(|e| e.to_string())
}

/// Snapshot trees/commits are unreachable objects; HEAD, branches, worktree and disk index stay intact.
fn snapshot_range(
    path: &str,
    scope: &str,
    base_ref: Option<&str>,
    expected_tree: Option<&str>,
) -> Result<(String, String), String> {
    let repo = git2::Repository::open(path).map_err(|e| e.to_string())?;
    let sig =
        git2::Signature::now("Wise Review", "review@wise.local").map_err(|e| e.to_string())?;
    if scope == "commit" {
        let target_ref = base_ref
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("HEAD");
        let commit = repo
            .revparse_single(target_ref)
            .and_then(|o| o.peel_to_commit())
            .map_err(|e| format!("无法解析提交 {target_ref}：{e}"))?;
        let base = if let Ok(parent) = commit.parent(0) {
            parent.id().to_string()
        } else {
            let empty_id = repo
                .treebuilder(None)
                .and_then(|builder| builder.write())
                .map_err(|e| e.to_string())?;
            let empty = repo.find_tree(empty_id).map_err(|e| e.to_string())?;
            repo.commit(None, &sig, &sig, "Wise review empty base", &empty, &[])
                .map_err(|e| e.to_string())?
                .to_string()
        };
        return Ok((base, commit.id().to_string()));
    }
    let tree_id = snapshot_tree(path, scope)?;
    if expected_tree.is_some_and(|expected| expected != tree_id.to_string()) {
        return Err("审查内容已变化，请重新发起审查后提交".into());
    }
    let parent = match repo.head().and_then(|head| head.peel_to_commit()) {
        Ok(commit) => commit,
        Err(_) => {
            let empty_id = repo
                .treebuilder(None)
                .and_then(|builder| builder.write())
                .map_err(|e| e.to_string())?;
            let empty = repo.find_tree(empty_id).map_err(|e| e.to_string())?;
            let id = repo
                .commit(None, &sig, &sig, "Wise review empty base", &empty, &[])
                .map_err(|e| e.to_string())?;
            repo.find_commit(id).map_err(|e| e.to_string())?
        }
    };
    let base = if scope == "branch" {
        let base_ref = base_ref.ok_or("相对主干审查缺少 base ref")?;
        let base = repo
            .revparse_single(base_ref)
            .and_then(|o| o.peel_to_commit())
            .map_err(|e| e.to_string())?;
        repo.merge_base(base.id(), parent.id())
            .map_err(|e| e.to_string())?
            .to_string()
    } else {
        parent.id().to_string()
    };
    let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;
    let target = repo
        .commit(None, &sig, &sig, "Wise review snapshot", &tree, &[&parent])
        .map_err(|e| e.to_string())?;
    Ok((base, target.to_string()))
}

struct ActiveGuard(String);
impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE.lock() {
            active.remove(&self.0);
        }
    }
}

struct ProcessGroupGuard(u32);
impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(self.0 as i32), libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &self.0.to_string(), "/T", "/F"])
                .output();
        }
    }
}

#[tauri::command]
pub(crate) async fn open_code_review_run(args: OcrReviewArgs) -> Result<Value, String> {
    run_review_internal(
        args.repository_path,
        args.scope,
        args.base_ref,
        args.expected_tree,
        args.invocation_key,
        args.timeout_ms,
    )
    .await
}

pub(crate) async fn run_review_internal(
    repository_path: String,
    scope: String,
    base_ref: Option<String>,
    expected_tree: Option<String>,
    invocation_key: String,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    let key = invocation_key.trim().to_string();
    if key.is_empty() {
        return Err("缺少审查执行标识".into());
    }
    let (tx, mut rx) = oneshot::channel();
    {
        let mut active = ACTIVE.lock().map_err(|e| e.to_string())?;
        if active.contains_key(&key) {
            return Err("审查已经在运行".into());
        }
        active.insert(key.clone(), tx);
    }
    let _active = ActiveGuard(key);
    let repo_for_snap = repository_path.clone();
    let scope_for_snap = scope.clone();
    let base_ref_for_snap = base_ref.clone();
    let expected_tree_for_snap = expected_tree.clone();
    let (binary, (base, target)) = tokio::task::spawn_blocking(move || {
        Ok::<_, String>((
            find_binary()?,
            snapshot_range(
                &repo_for_snap,
                &scope_for_snap,
                base_ref_for_snap.as_deref(),
                expected_tree_for_snap.as_deref(),
            )?,
        ))
    })
    .await
    .map_err(|e| e.to_string())??;
    if rx.try_recv().is_ok() {
        return Err("代码审查已取消".into());
    }
    let mut cmd = command(&binary);
    cmd.current_dir(&repository_path)
        .args([
            "review",
            "--format",
            "json",
            "--audience",
            "agent",
            "--from",
            &base,
            "--to",
            &target,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some((provider, model)) =
        crate::open_code_review_setup::configured_provider(&repository_path)?
    {
        cmd.args(["--provider", &provider, "--model", &model]);
    }
    #[cfg(unix)]
    cmd.process_group(0);
    let child = cmd
        .spawn()
        .map_err(|e| format!("启动 Open Code Review 失败：{e}"))?;
    let _group = child.id().map(ProcessGroupGuard);
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(180_000).clamp(1_000, 900_000));
    let output = tokio::select! {
        result = tokio::time::timeout(timeout, child.wait_with_output()) => result.map_err(|_| "Open Code Review 执行超时".to_string())?.map_err(|e| e.to_string())?,
        _ = &mut rx => return Err("代码审查已取消".into()),
    };
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Open Code Review 执行失败：{}",
            detail
                .chars()
                .rev()
                .take(3000)
                .collect::<String>()
                .chars()
                .rev()
                .collect::<String>()
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("Open Code Review 未返回合法 JSON：{e}"))
}

#[tauri::command]
pub(crate) fn open_code_review_cancel(invocation_key: String) -> bool {
    ACTIVE
        .lock()
        .ok()
        .and_then(|mut active| active.remove(&invocation_key))
        .is_some_and(|sender| sender.send(()).is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshots_only_index_for_commit_review_and_never_move_head_or_write_index() {
        let dir = tempfile::tempdir().unwrap();
        let repo = git2::Repository::init(dir.path()).unwrap();
        let file = dir.path().join("page.ts");
        std::fs::write(&file, "initial\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new("page.ts")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("test", "test@local").unwrap();
        let head = repo
            .commit(Some("HEAD"), &sig, &sig, "initial", &tree, &[])
            .unwrap();
        std::fs::write(&file, "staged\n").unwrap();
        index.add_path(std::path::Path::new("page.ts")).unwrap();
        index.write().unwrap();
        let staged_tree = index.write_tree().unwrap().to_string();
        std::fs::write(&file, "unstaged\n").unwrap();
        let disk_index = std::fs::read(repo.path().join("index")).unwrap();
        let (_, staged) = snapshot_range(
            dir.path().to_str().unwrap(),
            "staged",
            None,
            Some(&staged_tree),
        )
        .unwrap();
        let staged = repo
            .find_commit(git2::Oid::from_str(&staged).unwrap())
            .unwrap();
        assert_eq!(staged.tree_id().to_string(), staged_tree);
        let (_, working) =
            snapshot_range(dir.path().to_str().unwrap(), "uncommitted", None, None).unwrap();
        assert_ne!(
            repo.find_commit(git2::Oid::from_str(&working).unwrap())
                .unwrap()
                .tree_id()
                .to_string(),
            staged_tree
        );
        assert_eq!(repo.head().unwrap().target().unwrap(), head);
        assert_eq!(
            std::fs::read(repo.path().join("index")).unwrap(),
            disk_index
        );
        assert_eq!(std::fs::read_to_string(file).unwrap(), "unstaged\n");
        assert!(
            snapshot_range(dir.path().to_str().unwrap(), "staged", None, Some("stale")).is_err()
        );
    }
}
