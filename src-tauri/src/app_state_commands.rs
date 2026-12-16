use crate::project_workspace_paths::{
    assert_repo_dir_under_project_root, canonicalize_existing_dir,
};
use crate::wise_paths::{
    wise_legacy_projects_json, wise_repositories_json, write_file_atomic,
};
use crate::{git_commands, wise_db};
use rayon::prelude::*;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Manager;
use uuid::Uuid;
use walkdir::WalkDir;

pub(crate) mod settings_commands;
mod repository_discovery;
pub(crate) mod workflow_graph_commands;
pub(crate) mod workflow_run_commands;

// 自动发现、手动添加与移除共享写入锁，避免旧扫描结果重新写回已移除仓库。
static REPOSITORY_MUTATION_LOCK: Mutex<()> = Mutex::new(());

// ── Repository (Wise sidebar workspace) Types ──

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredRepository {
    pub(crate) id: i64,
    /// 与 `path` 末段目录名一致（打开的仓库名）。
    pub(crate) name: String,
    path: String,
    #[serde(default = "default_repository_type", alias = "repository_type")]
    repository_type: String,
    /// 多角色标签（路径 X 引入）。空数组时读取 fallback 为 `[repository_type]`。
    #[serde(default, alias = "role_tags")]
    role_tags: Vec<String>,
    /// 侧栏圆形角标背景色（`#rgb` / `#rrggbb`）；为空则按 `repository_type` 使用默认色。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_color: Option<String>,
    /// 角标首字来源；为空则取 `name`（目录名）首字。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_display_name: Option<String>,
    /// 侧栏自定义显示名；为空则显示 `path` 末段目录名。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    /// 为 true 时左栏工作区列表不展示圆形角标（仍保留角标配置）。
    #[serde(default, alias = "icon_hidden_in_workspace_list")]
    icon_hidden_in_workspace_list: bool,
    /// 主 Owner 子代理展示名（与 `repositoryName` 中 `…/员工:姓名` 的姓名一致）；未设置则为人类主会话逻辑。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    main_owner_agent_name: Option<String>,
    /// 主会话执行引擎：`claude` | `codex` | `cursor`。
    #[serde(default = "default_execution_engine", alias = "execution_engine")]
    execution_engine: String,
    branch: Option<String>,
    #[serde(alias = "created_at")]
    created_at: String,
    #[serde(alias = "updated_at")]
    updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sdd_mode: Option<String>,
    /// 覆盖全局「打开方式」的 IDE/终端 id；为空则跟随顶栏全局默认。
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "open_app_id")]
    open_app_id: Option<String>,
}

impl StoredRepository {
    pub(crate) fn path(&self) -> &str {
        &self.path
    }

    pub(crate) fn effective_role_tags(&self) -> Vec<String> {
        if self.role_tags.is_empty() {
            vec![self.repository_type.clone()]
        } else {
            self.role_tags.clone()
        }
    }
}

fn default_repository_type() -> String {
    "frontend".to_string()
}

fn default_execution_engine() -> String {
    "claude".to_string()
}

fn normalize_execution_engine(raw: Option<String>) -> String {
    match raw.as_deref().map(str::trim) {
        Some("codex") => "codex".to_string(),
        Some("codex-rpc") => "codex-rpc".to_string(),
        Some("cursor") => "cursor".to_string(),
        Some("opencode") => "opencode".to_string(),
        Some("qoder") => "qoder".to_string(),
        _ => "claude".to_string(),
    }
}

fn normalize_open_app_id(raw: Option<String>) -> Result<Option<String>, String> {
    match raw {
        None => Ok(None),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.len() > 32 {
                return Err("WF_INVALID_INPUT: openAppId exceeds 32 chars".into());
            }
            if !trimmed
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
            {
                return Err("WF_INVALID_INPUT: openAppId contains invalid characters".into());
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn normalize_hex_icon_color(input: Option<String>) -> Option<String> {
    let raw = input?.trim().to_owned();
    if raw.is_empty() {
        return None;
    }
    let without_hash = raw.strip_prefix('#').unwrap_or(&raw);
    if without_hash.len() != 3 && without_hash.len() != 6 {
        return None;
    }
    if !without_hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("#{}", without_hash.to_ascii_lowercase()))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredProject {
    id: String,
    name: String,
    repository_ids: Vec<i64>,
    created_at: i64,
    updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_color: Option<String>,
    /// 项目根目录绝对路径；持有 `.trellis/`。空字符串表示尚未设置（迁移期或新建未配置）。
    root_path: String,
    /// 项目级 SDD 模式：`wise_trellis` | `project_owned`。
    sdd_mode: String,
    /// 项目级主会话 Agent（路径 Y 消费）。为空则未配置。
    #[serde(skip_serializing_if = "Option::is_none")]
    main_agent: Option<String>,
    /// 覆盖全局「打开方式」的 IDE/终端 id；为空则跟随顶栏全局默认。
    #[serde(skip_serializing_if = "Option::is_none")]
    open_app_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmployeeItem {
    id: String,
    name: String,
    agent_type: String,
    enabled: bool,
    created_at: i64,
    updated_at: i64,
    display_order: i64,
    repository_ids: Vec<i64>,
    project_ids: Vec<String>,
  execution_engine: String,
  default_instruction: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmployeeTaskCountItem {
    employee_id: String,
    task_count: i64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowTemplateAssignee {
    id: String,
    employee_id: String,
    required_count: i64,
    is_required: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowTemplateStage {
    id: String,
    name: String,
    stage_order: i64,
    pass_rule: String,
    reject_rule: String,
    assignees: Vec<WorkflowTemplateAssignee>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowTemplateItem {
    id: String,
    name: String,
    is_default: bool,
    created_at: i64,
    updated_at: i64,
    stages: Vec<WorkflowTemplateStage>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowTaskItem {
    id: String,
    title: String,
    content: String,
    creator: String,
    workflow_id: String,
    current_stage_index: i64,
    status: String,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkflowTaskEventItem {
    id: String,
    task_id: String,
    event_type: String,
    payload_json: String,
    created_at: i64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AcceptanceVerdictSourceStatsItem {
    verdict_source: String,
    count: i64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskPendingEmployeeItem {
    employee_id: String,
    name: String,
}

fn legacy_repositories_path(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .expect("failed to get app data dir")
        .join("projects.json")
}

/// Ensures `~/.wise/repositories.json` exists: migrates from `~/.wise/projects.json`, then app-data legacy.
fn migrate_repository_storage(app: &tauri::AppHandle) -> Result<(), String> {
    let dest = wise_repositories_json()?;
    if dest.exists() {
        return Ok(());
    }
    let old_wise = wise_legacy_projects_json()?;
    if old_wise.exists() {
        let contents = fs::read_to_string(&old_wise).map_err(|e| e.to_string())?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        write_file_atomic(&dest, &contents)?;
        let _ = fs::remove_file(&old_wise);
        return Ok(());
    }
    let legacy = legacy_repositories_path(app);
    if !legacy.exists() {
        return Ok(());
    }
    let contents = fs::read_to_string(&legacy).map_err(|e| e.to_string())?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    write_file_atomic(&dest, &contents)?;
    let _ = fs::remove_file(&legacy);
    Ok(())
}

// ── Repository Helpers ──

/// 分配不与 `existing` 冲突的仓库 id（同一毫秒内批量 reconcile 时避免覆盖）。
fn allocate_repository_id(existing: &[StoredRepository]) -> i64 {
    let mut id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(1, |d| d.as_millis() as i64);
    if id <= 0 {
        id = 1;
    }
    let used: HashSet<i64> = existing.iter().map(|repo| repo.id).collect();
    while used.contains(&id) {
        id += 1;
    }
    id
}

fn repository_folder_label_from_path(folder_path: &str) -> String {
    std::path::Path::new(folder_path)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "未命名仓库".to_string())
}

/// 将 `name` 规范为路径末段；若旧数据曾把自定义侧栏名写在 `name` 里，则迁入 `icon_display_name`。
fn normalize_stored_repository_row(mut r: StoredRepository) -> (StoredRepository, bool) {
    let folder = repository_folder_label_from_path(&r.path);
    let mut changed = false;
    if let Some(ref s) = r.icon_display_name {
        let t = s.trim().to_string();
        if t.is_empty() {
            r.icon_display_name = None;
            changed = true;
        } else if t != *s {
            r.icon_display_name = Some(t);
            changed = true;
        }
    }
    if let Some(ref s) = r.display_name {
        let t = s.trim().to_string();
        if t.is_empty() {
            r.display_name = None;
            changed = true;
        } else if t != *s {
            r.display_name = Some(t);
            changed = true;
        }
    }
    let old_name_trimmed = r.name.trim().to_string();
    if r.icon_display_name.is_none() && !old_name_trimmed.is_empty() && old_name_trimmed != folder {
        r.icon_display_name = Some(old_name_trimmed.clone());
        changed = true;
    }
    if r.name != folder {
        r.name = folder;
        changed = true;
    }
    (r, changed)
}

struct CachedRepositories {
    path: PathBuf,
    modified: Option<std::time::SystemTime>,
    len: u64,
    repos: Vec<StoredRepository>,
}

static REPOSITORIES_CACHE: std::sync::LazyLock<std::sync::RwLock<Option<CachedRepositories>>> =
    std::sync::LazyLock::new(|| std::sync::RwLock::new(None));
static REPOSITORY_MIGRATION_ONCE: std::sync::Once = std::sync::Once::new();

#[derive(Clone)]
struct CachedTabsMeta {
    modified: Option<std::time::SystemTime>,
    len: u64,
    content_sha256: [u8; 32],
    session_count: usize,
}

static TABS_FILE_CACHE: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<PathBuf, CachedTabsMeta>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

pub(crate) fn forget_tabs_file_cache(path: &std::path::Path) {
    if let Ok(mut cache) = TABS_FILE_CACHE.lock() {
        cache.remove(path);
    }
}

fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

fn file_meta_key(path: &std::path::Path) -> Option<(Option<std::time::SystemTime>, u64)> {
    let meta = fs::metadata(path).ok()?;
    Some((meta.modified().ok(), meta.len()))
}

pub(crate) fn load_repositories(app: &tauri::AppHandle) -> Vec<StoredRepository> {
    REPOSITORY_MIGRATION_ONCE.call_once(|| {
        let _ = migrate_repository_storage(app);
    });
    let path = match wise_repositories_json() {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    let Some((modified, len)) = file_meta_key(&path) else {
        if let Ok(mut guard) = REPOSITORIES_CACHE.write() {
            *guard = None;
        }
        return Vec::new();
    };
    if let Ok(guard) = REPOSITORIES_CACHE.read() {
        if let Some(cached) = guard.as_ref() {
            if cached.path == path && cached.modified == modified && cached.len == len {
                return cached.repos.clone();
            }
        }
    }
    let contents = match fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };
    let list: Vec<StoredRepository> = serde_json::from_str(&contents).unwrap_or_default();
    let mut any_changed = false;
    let mut next = Vec::with_capacity(list.len());
    for r in list {
        let (r2, ch) = normalize_stored_repository_row(r);
        any_changed |= ch;
        next.push(r2);
    }
    if any_changed {
        let _ = save_repositories(app, &next);
    } else if let Ok(mut guard) = REPOSITORIES_CACHE.write() {
        *guard = Some(CachedRepositories {
            path,
            modified,
            len,
            repos: next.clone(),
        });
    }
    next
}

fn save_repositories(
    _app: &tauri::AppHandle,
    repositories: &[StoredRepository],
) -> Result<(), String> {
    let path = wise_repositories_json()?;
    let json = serde_json::to_string_pretty(repositories).map_err(|e| e.to_string())?;
    write_file_atomic(&path, &json)?;
    if let Ok(mut guard) = REPOSITORIES_CACHE.write() {
        if let Some((modified, len)) = file_meta_key(&path) {
            *guard = Some(CachedRepositories {
                path,
                modified,
                len,
                repos: repositories.to_vec(),
            });
        } else {
            *guard = None;
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn load_session_tabs(window_label: Option<String>) -> Option<serde_json::Value> {
    crate::blocking_ipc::run_blocking("load_session_tabs", move || {
        Ok(load_session_tabs_blocking(window_label))
    })
    .await
    .ok()
    .flatten()
}

fn load_session_tabs_blocking(window_label: Option<String>) -> Option<serde_json::Value> {
    let path = crate::wise_paths::wise_tabs_json_for_window(window_label.as_deref()).ok()?;
    match read_session_tabs_file(&path) {
        Ok(Some(value)) => {
            if let Some((modified, len)) = file_meta_key(&path) {
                let session_count = value
                    .get("sessions")
                    .and_then(|v| v.as_array())
                    .map_or(0, |s| s.len());
                if let Ok(raw) = fs::read_to_string(&path) {
                    let content_sha256 = sha256_bytes(raw.trim().as_bytes());
                    if let Ok(mut cache) = TABS_FILE_CACHE.lock() {
                        cache.insert(
                            path.clone(),
                            CachedTabsMeta {
                                modified,
                                len,
                                content_sha256,
                                session_count,
                            },
                        );
                    }
                }
            }
            return Some(value);
        }
        // 首次启动或用户清空后确实没有存档：交给前端走 localStorage 备份。
        Ok(None) => return None,
        Err(err) => eprintln!("[wise] 会话标签读取失败：{err}"),
    }
    // 主文件损坏（例如被并发写坏）时回退到上一次快照，避免整份会话列表静默消失。
    let backup = session_tabs_backup_path(&path);
    match read_session_tabs_file(&backup) {
        Ok(Some(value)) => {
            eprintln!("[wise] 已从备份恢复会话标签：{}", backup.display());
            Some(value)
        }
        _ => {
            eprintln!(
                "[wise] 会话标签与备份均不可读，本次以空会话启动：{}",
                path.display()
            );
            None
        }
    }
}

/// 会话标签备份路径：主文件被写坏时用于恢复。
fn session_tabs_backup_path(path: &std::path::Path) -> PathBuf {
    path.with_extension("json.bak")
}

/// 读取会话标签文件：`Ok(None)` 表示文件不存在，`Err` 表示存在但不可读/不可解析。
fn read_session_tabs_file(path: &std::path::Path) -> Result<Option<serde_json::Value>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    let value = serde_json::from_str(&raw).map_err(|e| format!("解析 {} 失败: {e}", path.display()))?;
    Ok(Some(value))
}

#[tauri::command]
pub(crate) async fn save_session_tabs(
    window_label: Option<String>,
    state: serde_json::Value,
) -> Result<(), String> {
    crate::blocking_ipc::run_blocking("save_session_tabs", move || {
        save_session_tabs_blocking(window_label, state)
    })
    .await
}

fn save_session_tabs_blocking(
    window_label: Option<String>,
    state: serde_json::Value,
) -> Result<(), String> {
    let path = crate::wise_paths::wise_tabs_json_for_window(window_label.as_deref())?;
    let json = serde_json::to_string(&state).map_err(|e| e.to_string())?;
    let next_hash = sha256_bytes(json.as_bytes());
    let next_session_count = state
        .get("sessions")
        .and_then(|value| value.as_array())
        .map_or(0, |sessions| sessions.len());

    if let Some((modified, len)) = file_meta_key(&path) {
        let cached = TABS_FILE_CACHE
            .lock()
            .ok()
            .and_then(|map| map.get(&path).cloned());
        if let Some(meta) = cached {
            if meta.modified == modified && meta.len == len {
                if meta.content_sha256 == next_hash {
                    return Ok(());
                }
                if next_session_count < meta.session_count {
                    backup_session_tabs_with_count(&path, meta.session_count);
                }
            } else {
                // 外部或并发修改了文件：单次读取同时完成去重与备份校验，避免双读双解析。
                if let Some(unchanged) =
                    check_and_backup_tabs_from_disk(&path, &json, next_session_count)
                {
                    if unchanged {
                        return Ok(());
                    }
                }
            }
        } else if let Some(unchanged) =
            check_and_backup_tabs_from_disk(&path, &json, next_session_count)
        {
            if unchanged {
                if let Ok(mut map) = TABS_FILE_CACHE.lock() {
                    map.insert(
                        path.clone(),
                        CachedTabsMeta {
                            modified,
                            len,
                            content_sha256: next_hash,
                            session_count: next_session_count,
                        },
                    );
                }
                return Ok(());
            }
        }
    }

    write_file_atomic(&path, &json)?;
    if let Some((modified, len)) = file_meta_key(&path) {
        if let Ok(mut map) = TABS_FILE_CACHE.lock() {
            map.insert(
                path,
                CachedTabsMeta {
                    modified,
                    len,
                    content_sha256: next_hash,
                    session_count: next_session_count,
                },
            );
        }
    }
    Ok(())
}

/// 单次读取磁盘上的 `tabs.json`：内容未变返回 `Some(true)`；否则按会话数决定是否保留备份。
fn check_and_backup_tabs_from_disk(
    path: &std::path::Path,
    next_json: &str,
    next_session_count: usize,
) -> Option<bool> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(_) => return None,
    };
    if raw.trim() == next_json {
        return Some(true);
    }
    match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(existing) => {
            let existing_session_count = existing
                .get("sessions")
                .and_then(|value| value.as_array())
                .map_or(0, |sessions| sessions.len());
            if next_session_count < existing_session_count {
                backup_session_tabs_with_count(path, existing_session_count);
            }
        }
        Err(err) => {
            let corrupt = path.with_extension(format!("json.corrupt-{}", unix_now_ms()));
            let _ = fs::copy(path, &corrupt);
            eprintln!(
                "[wise] 会话标签损坏（{err}），已另存现场：{}",
                corrupt.display()
            );
        }
    }
    Some(false)
}

fn backup_session_tabs_with_count(path: &std::path::Path, existing_session_count: usize) {
    let backup = session_tabs_backup_path(path);
    // 备份只增不减：连续几次缩小写入不要把更完整的旧快照覆盖成同样退化的状态。
    let backup_session_count = read_session_tabs_file(&backup)
        .ok()
        .flatten()
        .and_then(|value| value.get("sessions").and_then(|s| s.as_array()).map(|s| s.len()))
        .unwrap_or(0);
    if existing_session_count <= backup_session_count {
        return;
    }
    let _ = fs::copy(path, backup);
}

/// 覆盖 `tabs.json` 前留一份上次快照（最佳努力，失败不影响写入）。
///
/// 另一个实例带着退化状态（例如启动时没读到存档，只剩空的新会话）覆盖写入后，
/// 会话列表不会就此永久丢失，可从 `.bak` 恢复。
/// 若主文件本身已经损坏，则另存 `.corrupt-<时间戳>` 保留现场，而不是把坏文件当备份。
#[cfg(test)]
fn backup_session_tabs_before_overwrite(path: &std::path::Path, next_session_count: usize) {
    if !path.exists() {
        return;
    }
    let existing = match read_session_tabs_file(path) {
        Ok(Some(value)) => value,
        Ok(None) => return,
        Err(err) => {
            let corrupt = path.with_extension(format!("json.corrupt-{}", unix_now_ms()));
            let _ = fs::copy(path, &corrupt);
            eprintln!("[wise] 会话标签损坏（{err}），已另存现场：{}", corrupt.display());
            return;
        }
    };
    let existing_session_count = existing
        .get("sessions")
        .and_then(|value| value.as_array())
        .map_or(0, |sessions| sessions.len());
    if next_session_count >= existing_session_count {
        return;
    }
    backup_session_tabs_with_count(path, existing_session_count);
}

/// 为每个仓库补齐当前 git 分支。
///
/// 各仓库的 `git2::Repository::open` + `head` 互相独立，使用 rayon 并行执行，
/// 将 N 个仓库的串行读取收敛为接近单仓库耗时。该函数在 `list_repositories`
/// （应用启动及每次仓库增删改）的关键路径上调用，并行化可显著缩短可交互等待。
fn enrich_repositories_with_branch(repositories: Vec<StoredRepository>) -> Vec<StoredRepository> {
    repositories
        .into_par_iter()
        .map(|mut p| {
            p.branch = git_commands::get_git_branch(&p.path);
            p
        })
        .collect()
}

// ── Repository Commands ──

#[tauri::command]
pub(crate) fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
pub(crate) async fn list_repositories(app: tauri::AppHandle) -> Result<Vec<StoredRepository>, String> {
    crate::blocking_ipc::run_blocking("list_repositories", move || {
        let repositories = load_repositories(&app);
        Ok(enrich_repositories_with_branch(repositories))
    })
    .await
}

/// Scan the immediate children of a standalone directory used as a workspace.
/// Registering the discovered repositories gives every Git card a stable id for
/// sessions and per-repository editor preferences.
#[tauri::command]
pub(crate) async fn reconcile_repository_children(
    app: tauri::AppHandle,
    parent_path: String,
) -> Result<Vec<StoredRepository>, String> {
    crate::blocking_ipc::run_blocking("reconcile_repository_children", move || {
        let parent = canonicalize_existing_dir(&parent_path)?;
        if parent.join(".git").exists() {
            return Ok(Vec::new());
        }
        let mut child_dirs = Vec::new();
        for entry in fs::read_dir(&parent).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if !entry.file_type().map_err(|e| e.to_string())?.is_dir() {
                continue;
            }
            let child = entry.path();
            if child.join(".git").exists() {
                child_dirs.push(child);
            }
        }
        child_dirs.sort();
        if child_dirs.len() < 2 {
            return Ok(Vec::new());
        }

        let _guard = REPOSITORY_MUTATION_LOCK.lock().map_err(|e| e.to_string())?;
        let db = app.state::<wise_db::WiseDb>();
        let excluded = repository_discovery::excluded_paths(&db)?;
        let mut repositories = load_repositories(&app);
        let mut discovered = Vec::with_capacity(child_dirs.len());
        let mut changed = false;
        for child in child_dirs {
            let child = canonicalize_existing_dir(&child.to_string_lossy())?;
            assert_repo_dir_under_project_root(&parent, &child)?;
            if repository_discovery::is_excluded(&excluded, &child) {
                continue;
            }
            if let Some(existing) = repositories.iter().find(|repo| {
                canonicalize_existing_dir(&repo.path)
                    .map(|path| path == child)
                    .unwrap_or(false)
            }) {
                discovered.push(existing.clone());
                continue;
            }

            let path = child.to_string_lossy().to_string();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_millis() as i64;
            let repository = StoredRepository {
                id: allocate_repository_id(&repositories),
                name: repository_folder_label_from_path(&path),
                path: path.clone(),
                role_tags: vec!["frontend".to_string()],
                repository_type: "frontend".to_string(),
                icon_color: None,
                icon_display_name: None,
                display_name: None,
                icon_hidden_in_workspace_list: false,
                main_owner_agent_name: None,
                execution_engine: default_execution_engine(),
                branch: git_commands::get_git_branch(&path),
                created_at: now.to_string(),
                updated_at: now.to_string(),
                sdd_mode: None,
                open_app_id: None,
            };
            repositories.push(repository.clone());
            discovered.push(repository);
            changed = true;
        }
        if changed {
            save_repositories(&app, &repositories)?;
        }
        Ok(discovered)
    })
    .await
}

#[tauri::command]
pub(crate) fn create_repository_from_path(
    app: tauri::AppHandle,
    folder_path: String,
    repository_type: String,
    icon_display_name: Option<String>,
    icon_color: Option<String>,
) -> Result<StoredRepository, String> {
    let _guard = REPOSITORY_MUTATION_LOCK.lock().map_err(|e| e.to_string())?;
    let db = app.state::<wise_db::WiseDb>();
    let folder_label = repository_folder_label_from_path(&folder_path);
    let icon_disp = icon_display_name
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let existing = load_repositories(&app);
    let candidate = canonicalize_existing_dir(&folder_path)?;
    for p in &existing {
        if let Ok(ep) = canonicalize_existing_dir(&p.path) {
            if ep == candidate {
                repository_discovery::set_excluded(&db, &candidate, false)?;
                return Ok(p.clone());
            }
        } else if p.path == folder_path {
            repository_discovery::set_excluded(&db, &candidate, false)?;
            return Ok(p.clone());
        }
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    let repository_id = allocate_repository_id(&existing);

    let normalized_repository_type = match repository_type.as_str() {
        "frontend" | "backend" | "document" => repository_type,
        _ => return Err("仓库类型无效，仅支持 frontend/backend/document".into()),
    };

    let repository = StoredRepository {
        id: repository_id,
        name: folder_label,
        path: folder_path.clone(),
        role_tags: vec![normalized_repository_type.clone()],
        repository_type: normalized_repository_type,
        icon_color: normalize_hex_icon_color(icon_color),
        icon_display_name: icon_disp,
        display_name: None,
        icon_hidden_in_workspace_list: false,
        main_owner_agent_name: None,
        execution_engine: default_execution_engine(),
        branch: git_commands::get_git_branch(&folder_path),
        created_at: now.to_string(),
        updated_at: now.to_string(),
        sdd_mode: None,
        open_app_id: None,
    };

    let mut repositories = load_repositories(&app);
    repositories.push(repository.clone());
    save_repositories(&app, &repositories)?;

    repository_discovery::set_excluded(&db, &candidate, false)?;
    Ok(repository)
}

#[tauri::command]
pub(crate) fn update_repository_icon_display(
    app: tauri::AppHandle,
    id: i64,
    icon_display_name: Option<String>,
) -> Result<StoredRepository, String> {
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    let trimmed = icon_display_name
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    repositories[idx].icon_display_name = trimmed;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&out.path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn update_repository_display_name(
    app: tauri::AppHandle,
    id: i64,
    display_name: Option<String>,
) -> Result<StoredRepository, String> {
    let trimmed = display_name
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    if let Some(ref name) = trimmed {
        if name.chars().count() > 64 {
            return Err("显示名不能超过 64 个字符".into());
        }
    }
    let _guard = REPOSITORY_MUTATION_LOCK.lock().map_err(|e| e.to_string())?;
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    repositories[idx].display_name = trimmed;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&out.path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn update_repository_path(
    app: tauri::AppHandle,
    id: i64,
    path: String,
) -> Result<StoredRepository, String> {
    let candidate = canonicalize_existing_dir(&path)?;
    let _guard = REPOSITORY_MUTATION_LOCK.lock().map_err(|e| e.to_string())?;
    let db = app.state::<wise_db::WiseDb>();
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    for (i, p) in repositories.iter().enumerate() {
        if i == idx {
            continue;
        }
        if let Ok(ep) = canonicalize_existing_dir(&p.path) {
            if ep == candidate {
                return Err("该目录已绑定其它仓库".into());
            }
        }
    }
    let new_path = candidate.to_string_lossy().to_string();
    repositories[idx].path = new_path.clone();
    repositories[idx].name = repository_folder_label_from_path(&new_path);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    repository_discovery::set_excluded(&db, &candidate, false)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&new_path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn update_repository_icon_badge(
    app: tauri::AppHandle,
    id: i64,
    repository_type: String,
    icon_display_name: Option<String>,
    icon_color: Option<String>,
) -> Result<StoredRepository, String> {
    let normalized_repository_type = match repository_type.as_str() {
        "frontend" | "backend" | "document" => repository_type,
        _ => return Err("WF_INVALID_INPUT: repositoryType value not allowed".into()),
    };
    let icon_name = icon_display_name
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let icon_color_sql = normalize_hex_icon_color(icon_color);
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    repositories[idx].repository_type = normalized_repository_type.clone();
    if repositories[idx].role_tags.is_empty() {
        repositories[idx].role_tags = vec![normalized_repository_type.clone()];
    }
    repositories[idx].icon_display_name = icon_name;
    repositories[idx].icon_color = icon_color_sql;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&out.path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn update_repository_main_owner_agent(
    app: tauri::AppHandle,
    id: i64,
    main_owner_agent_name: Option<String>,
) -> Result<StoredRepository, String> {
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    let trimmed = main_owner_agent_name
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    repositories[idx].main_owner_agent_name = trimmed;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&out.path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn update_repository_execution_engine(
    app: tauri::AppHandle,
    id: i64,
    execution_engine: Option<String>,
) -> Result<StoredRepository, String> {
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    repositories[idx].execution_engine = normalize_execution_engine(execution_engine);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&out.path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn update_repository_sdd_mode(
    app: tauri::AppHandle,
    id: i64,
    sdd_mode: Option<String>,
) -> Result<StoredRepository, String> {
    const ALLOWED: &[&str] = &["auto", "wise_trellis", "project_owned", "off"];
    let normalized = match sdd_mode {
        None => None,
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                None
            } else if !ALLOWED.contains(&trimmed) {
                return Err("WF_INVALID_INPUT: sddMode value not allowed".into());
            } else {
                Some(trimmed.to_string())
            }
        }
    };
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    repositories[idx].sdd_mode = normalized;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&out.path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn update_repository_open_app_id(
    app: tauri::AppHandle,
    id: i64,
    open_app_id: Option<String>,
) -> Result<StoredRepository, String> {
    let normalized = normalize_open_app_id(open_app_id)?;
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    repositories[idx].open_app_id = normalized;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&out.path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn update_repository_role_tags(
    app: tauri::AppHandle,
    id: i64,
    role_tags: Vec<String>,
) -> Result<StoredRepository, String> {
    let mut normalized: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for tag in role_tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            return Err("WF_INVALID_INPUT: roleTags entry must be non-empty".into());
        }
        if trimmed.chars().count() > 32 {
            return Err("WF_INVALID_INPUT: roleTags entry exceeds 32 chars".into());
        }
        let owned = trimmed.to_string();
        if seen.insert(owned.clone()) {
            normalized.push(owned);
        }
    }
    let mut repositories = load_repositories(&app);
    let idx = repositories
        .iter()
        .position(|p| p.id == id)
        .ok_or_else(|| "仓库未找到".to_string())?;
    repositories[idx].role_tags = normalized;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    repositories[idx].updated_at = now.to_string();
    save_repositories(&app, &repositories)?;
    let mut out = repositories[idx].clone();
    out.branch = git_commands::get_git_branch(&out.path);
    Ok(out)
}

#[tauri::command]
pub(crate) fn remove_repository(app: tauri::AppHandle, id: i64) -> Result<(), String> {
    let _guard = REPOSITORY_MUTATION_LOCK.lock().map_err(|e| e.to_string())?;
    let mut repositories = load_repositories(&app);
    let path = repositories.iter().find(|repo| repo.id == id)
        .map(|repo| PathBuf::from(&repo.path)).ok_or_else(|| "仓库未找到".to_string())?;
    let db = app.state::<wise_db::WiseDb>();
    let was_excluded = repository_discovery::is_excluded(&repository_discovery::excluded_paths(&db)?, &path);
    repository_discovery::set_excluded(&db, &path, true)?;
    let len_before = repositories.len();
    repositories.retain(|p| p.id != id);
    if repositories.len() == len_before {
        return Err("仓库未找到".into());
    }
    if let Err(error) = save_repositories(&app, &repositories) {
        if !was_excluded { repository_discovery::set_excluded(&db, &path, false)?; }
        return Err(error);
    }
    Ok(())
}

fn remove_repository_global_impl(
    app: &tauri::AppHandle,
    db: &wise_db::WiseDb,
    id: i64,
) -> Result<(), String> {
    db.purge_repository_database_refs(id)?;
    match remove_repository(app.clone(), id) {
        Ok(()) => {
            db.remove_repository_from_all_projects(id)?;
        }
        Err(err) if err == "仓库未找到" => {
            // 全局列表已缺失时仍清理 SQLite 侧残留关联（常见于仅工作区链接、无仓库展示）
            db.remove_repository_from_all_projects(id)?;
        }
        Err(err) => return Err(err),
    }
    Ok(())
}

fn map_project_row(row: wise_db::WiseProjectRow) -> StoredProject {
    StoredProject {
        id: row.id,
        name: row.name,
        repository_ids: row.repository_ids,
        created_at: row.created_at,
        updated_at: row.updated_at,
        icon_display_name: row.icon_display_name,
        icon_color: row.icon_color,
        root_path: row.root_path,
        sdd_mode: row.sdd_mode,
        main_agent: row.main_agent,
        open_app_id: row.open_app_id,
    }
}

fn map_projects(rows: Vec<wise_db::WiseProjectRow>) -> Vec<StoredProject> {
    rows.into_iter().map(map_project_row).collect()
}

/// 旧项目首次升级时只补齐主会话 Agent。Workspace rootPath 必须由用户显式选择，
/// 不能从成员 repo 的 `.trellis` 反推，否则 Workspace 会误读 repo 级 spec。
fn backfill_project_trellis_fields(
    app: &tauri::AppHandle,
    db: &wise_db::WiseDb,
    rows: &[wise_db::WiseProjectRow],
) -> Result<bool, String> {
    if !rows
        .iter()
        .any(|r| r.main_agent.is_none() && !r.repository_ids.is_empty())
    {
        return Ok(false);
    }
    let repositories = load_repositories(app);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    let mut changed = false;
    for row in rows {
        let Some(repo_id) = row.repository_ids.first().copied() else {
            continue;
        };
        let Some(repo) = repositories.iter().find(|r| r.id == repo_id) else {
            continue;
        };
        if row.main_agent.is_none() {
            if let Some(name) = repo.main_owner_agent_name.as_deref() {
                let trimmed = name.trim();
                if !trimmed.is_empty() {
                    db.update_project_main_agent(&row.id, Some(trimmed), now_ms)?;
                    changed = true;
                }
            }
        }
    }
    Ok(changed)
}

#[tauri::command]
pub(crate) async fn list_projects(
    app: tauri::AppHandle,
) -> Result<Vec<StoredProject>, String> {
    crate::blocking_ipc::run_blocking("list_projects", move || {
        let db = app.state::<wise_db::WiseDb>();
        let rows = db.list_projects()?;
        let final_rows = if backfill_project_trellis_fields(&app, &db, &rows)? {
            db.list_projects()?
        } else {
            rows
        };
        Ok(map_projects(final_rows))
    })
    .await
}

#[tauri::command]
pub(crate) fn create_project(
    db: tauri::State<'_, wise_db::WiseDb>,
    name: String,
    icon_display_name: Option<String>,
    icon_color: Option<String>,
    root_path: Option<String>,
) -> Result<StoredProject, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("项目名称不能为空".to_string());
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    let id = format!("project_{}", Uuid::new_v4().simple());
    let icon_name_sql = icon_display_name
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let icon_color_sql = normalize_hex_icon_color(icon_color);
    db.create_project(
        &id,
        trimmed,
        icon_name_sql,
        icon_color_sql.as_deref(),
        now_ms,
    )?;
    if let Some(candidate_path) = root_path
        .as_ref()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let canon = canonicalize_existing_dir(candidate_path)?;
        db.update_project_root_path(&id, &canon.to_string_lossy(), now_ms)?;
    }
    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| "项目创建失败".to_string())?;
    Ok(map_project_row(row))
}

#[tauri::command]
pub(crate) fn update_project_name(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    name: String,
) -> Result<StoredProject, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("项目名称不能为空".to_string());
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.update_project_name(&project_id, trimmed, now_ms)?;
    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    Ok(map_project_row(row))
}

#[tauri::command]
pub(crate) fn update_project_icon_badge(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    icon_display_name: Option<String>,
    icon_color: Option<String>,
) -> Result<StoredProject, String> {
    let icon_name_sql = icon_display_name
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let icon_color_sql = normalize_hex_icon_color(icon_color);
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.update_project_icon_badge(
        &project_id,
        icon_name_sql,
        icon_color_sql.as_deref(),
        now_ms,
    )?;
    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    Ok(map_project_row(row))
}

#[tauri::command]
pub(crate) fn update_project_root_path(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    root_path: String,
) -> Result<StoredProject, String> {
    let trimmed = root_path.trim();
    if trimmed.is_empty() {
        return Err("WF_INVALID_INPUT: rootPath must be non-empty".into());
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.update_project_root_path(&project_id, trimmed, now_ms)?;
    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    Ok(map_project_row(row))
}

#[tauri::command]
pub(crate) fn update_project_sdd_mode(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    sdd_mode: String,
) -> Result<StoredProject, String> {
    const ALLOWED: &[&str] = &["wise_trellis", "project_owned"];
    let trimmed = sdd_mode.trim();
    if !ALLOWED.contains(&trimmed) {
        return Err("WF_INVALID_INPUT: sddMode must be wise_trellis or project_owned".into());
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.update_project_sdd_mode(&project_id, trimmed, now_ms)?;
    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    Ok(map_project_row(row))
}

#[tauri::command]
pub(crate) fn update_project_main_agent(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    main_agent: Option<String>,
) -> Result<StoredProject, String> {
    let normalized = main_agent
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.update_project_main_agent(&project_id, normalized, now_ms)?;
    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    Ok(map_project_row(row))
}

#[tauri::command]
pub(crate) fn update_project_open_app_id(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    open_app_id: Option<String>,
) -> Result<StoredProject, String> {
    let normalized = normalize_open_app_id(open_app_id)?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.update_project_open_app_id(&project_id, normalized.as_deref(), now_ms)?;
    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    Ok(map_project_row(row))
}

#[tauri::command]
pub(crate) fn delete_project(
    app: tauri::AppHandle,
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
) -> Result<(), String> {
    let pid = project_id.trim();
    if pid.is_empty() {
        return Err("项目 id 无效".into());
    }
    let rows = db.list_projects()?;
    let member_ids = rows
        .iter()
        .find(|p| p.id == pid)
        .ok_or_else(|| "项目未找到".to_string())?
        .repository_ids
        .clone();
    db.delete_project(pid)?;
    let active = db.get_setting("active_project_id")?;
    if active.as_deref() == Some(pid) {
        db.delete_setting("active_project_id")?;
    }
    for rid in member_ids {
        if db.count_repository_project_links(rid)? == 0 {
            remove_repository_global_impl(&app, &db, rid)?;
        }
    }
    Ok(())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReconcileProjectWorkspaceResult {
    pub project: StoredProject,
    pub added_repository_paths: Vec<String>,
}

#[tauri::command]
pub(crate) async fn reconcile_project_workspace(
    app: tauri::AppHandle,
    project_id: String,
) -> Result<ReconcileProjectWorkspaceResult, String> {
    crate::blocking_ipc::run_blocking("reconcile_project_workspace", move || {
        let db = app.state::<wise_db::WiseDb>();
        reconcile_project_workspace_blocking(&app, &db, project_id)
    })
    .await
}

fn reconcile_project_workspace_blocking(
    app: &tauri::AppHandle,
    db: &wise_db::WiseDb,
    project_id: String,
) -> Result<ReconcileProjectWorkspaceResult, String> {
    let rows = db.list_projects()?;
    let project_row = rows
        .into_iter()
        .find(|p| p.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    let root_trim = project_row.root_path.trim();
    if root_trim.is_empty() {
        return Err("项目未配置根目录，无法同步".to_string());
    }
    let root_canon = canonicalize_existing_dir(root_trim)?;

    const MAX_DEPTH: usize = 12;
    const SKIP_NAMES: &[&str] = &[
        "node_modules",
        "target",
        ".cargo",
        "dist",
        "build",
        ".cache",
        "venv",
        "__pycache__",
        ".pnpm-store",
    ];

    let mut discovered: Vec<PathBuf> = Vec::new();
    let walker = WalkDir::new(&root_canon)
        .max_depth(MAX_DEPTH)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !SKIP_NAMES.contains(&name.as_ref())
        });
    for entry in walker {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().is_dir() {
            continue;
        }
        let dir = entry.path();
        if !dir.join(".git").exists() {
            continue;
        }
        discovered.push(dir.to_path_buf());
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;

    let _guard = REPOSITORY_MUTATION_LOCK.lock().map_err(|e| e.to_string())?;
    let excluded = repository_discovery::excluded_paths(db)?;
    let mut added_paths: Vec<String> = Vec::new();
    let mut current_member_ids: std::collections::HashSet<i64> =
        project_row.repository_ids.iter().copied().collect();

    // 在循环外一次性加载 repositories 并建立 canonical path -> id 索引，
    // 消除 O(D * R) 的重复磁盘读写与 realpath 系统调用。
    let mut repositories = load_repositories(&app);
    let mut canon_to_repo_id: std::collections::HashMap<PathBuf, i64> =
        std::collections::HashMap::with_capacity(repositories.len());
    for r in &repositories {
        if let Ok(canon) = canonicalize_existing_dir(&r.path) {
            canon_to_repo_id.entry(canon).or_insert(r.id);
        }
    }
    let mut repositories_dirty = false;

    for repo_dir in discovered {
        let repo_canon = match canonicalize_existing_dir(&repo_dir.to_string_lossy()) {
            Ok(p) => p,
            Err(_) => continue,
        };
        if assert_repo_dir_under_project_root(&root_canon, &repo_canon).is_err() {
            continue;
        }
        if repository_discovery::is_excluded(&excluded, &repo_canon) {
            continue;
        }
        let repo_path_str = repo_canon.to_string_lossy().to_string();

        if let Some(&rid) = canon_to_repo_id.get(&repo_canon) {
            if current_member_ids.contains(&rid) {
                continue;
            }
            db.add_repository_to_project(&project_id, rid, now_ms)?;
            current_member_ids.insert(rid);
            added_paths.push(repo_path_str);
            continue;
        }

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as i64;
        let folder_label = repository_folder_label_from_path(&repo_path_str);
        let repository_id = allocate_repository_id(&repositories);
        let new_repo = StoredRepository {
            id: repository_id,
            name: folder_label,
            path: repo_path_str.clone(),
            role_tags: vec!["frontend".to_string()],
            repository_type: "frontend".to_string(),
            icon_color: None,
            icon_display_name: None,
            display_name: None,
            icon_hidden_in_workspace_list: false,
            main_owner_agent_name: None,
            execution_engine: default_execution_engine(),
            branch: git_commands::get_git_branch(&repo_path_str),
            created_at: now.to_string(),
            updated_at: now.to_string(),
            sdd_mode: None,
            open_app_id: None,
        };
        repositories.push(new_repo);
        canon_to_repo_id.insert(repo_canon, repository_id);
        repositories_dirty = true;
        db.add_repository_to_project(&project_id, repository_id, now_ms)?;
        current_member_ids.insert(repository_id);
        added_paths.push(repo_path_str);
    }

    if repositories_dirty {
        save_repositories(&app, &repositories)?;
    }

    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    Ok(ReconcileProjectWorkspaceResult {
        project: map_project_row(row),
        added_repository_paths: added_paths,
    })
}

#[tauri::command]
pub(crate) fn add_repository_to_project(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    repository_id: i64,
) -> Result<StoredProject, String> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.add_repository_to_project(&project_id, repository_id, now_ms)?;
    let rows = db.list_projects()?;
    let row = rows
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or_else(|| "项目未找到".to_string())?;
    Ok(map_project_row(row))
}

#[tauri::command]
pub(crate) fn reorder_project_repositories(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    repository_ids: Vec<i64>,
) -> Result<(), String> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.reorder_project_repositories(&project_id, &repository_ids, now_ms)
}

#[tauri::command]
pub(crate) fn remove_repository_from_project(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: String,
    repository_id: i64,
) -> Result<(), String> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as i64;
    db.remove_repository_from_project(&project_id, repository_id, now_ms)
}

#[tauri::command]
pub(crate) fn remove_repository_global(
    app: tauri::AppHandle,
    db: tauri::State<'_, wise_db::WiseDb>,
    id: i64,
) -> Result<(), String> {
    remove_repository_global_impl(&app, &db, id)
}

#[tauri::command]
pub(crate) fn get_active_project_id(
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Option<String>, String> {
    db.get_setting("active_project_id")
}

#[tauri::command]
pub(crate) fn set_active_project_id(
    db: tauri::State<'_, wise_db::WiseDb>,
    project_id: Option<String>,
) -> Result<(), String> {
    if let Some(id) = project_id {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            db.delete_setting("active_project_id")
        } else {
            db.set_setting("active_project_id", trimmed)
        }
    } else {
        db.delete_setting("active_project_id")
    }
}

#[tauri::command]
pub(crate) fn list_employees(
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<EmployeeItem>, String> {
    let rows = db.list_employees()?;
    Ok(rows
        .into_iter()
        .map(|row| EmployeeItem {
            id: row.id,
            name: row.name,
            agent_type: row.agent_type,
            enabled: row.enabled,
            created_at: row.created_at,
            updated_at: row.updated_at,
            display_order: row.display_order,
            repository_ids: row.repository_ids,
            project_ids: row.project_ids,
            execution_engine: normalize_execution_engine(Some(row.execution_engine)),
            default_instruction: row.default_instruction,
        })
        .collect())
}

#[tauri::command]
pub(crate) fn create_employee(
    db: tauri::State<'_, wise_db::WiseDb>,
    name: String,
    agent_type: String,
    enabled: Option<bool>,
    repository_ids: Option<Vec<i64>>,
    project_ids: Option<Vec<String>>,
    execution_engine: Option<String>,
    default_instruction: Option<String>,
) -> Result<EmployeeItem, String> {
    let now_ms = unix_now_ms();
    let normalized_name = name.trim();
    let normalized_agent_type = agent_type.trim();
    if normalized_name.is_empty() {
        return Err("员工名称不能为空".to_string());
    }
    if normalized_agent_type.is_empty() {
        return Err("智能体不能为空".to_string());
    }
    let id = format!("employee_{}", Uuid::new_v4().simple());
    let repository_ids = repository_ids.unwrap_or_default();
    let _project_ids = project_ids.unwrap_or_default();
    let execution_engine = normalize_execution_engine(execution_engine);
    let default_instruction = default_instruction.unwrap_or_default().trim().to_string();
    db.create_employee(
        &id,
        normalized_name,
        normalized_agent_type,
        enabled.unwrap_or(true),
        now_ms,
        &repository_ids,
        &execution_engine,
        &default_instruction,
    )?;
    let created = db
        .list_employees()?
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| "员工创建后读取失败".to_string())?;
    Ok(EmployeeItem {
        id: created.id,
        name: created.name,
        agent_type: created.agent_type,
        enabled: created.enabled,
        created_at: created.created_at,
        updated_at: created.updated_at,
        display_order: created.display_order,
        repository_ids: created.repository_ids,
        project_ids: created.project_ids,
        execution_engine: normalize_execution_engine(Some(created.execution_engine)),
        default_instruction: created.default_instruction,
    })
}

#[tauri::command]
pub(crate) fn update_employee(
    db: tauri::State<'_, wise_db::WiseDb>,
    employee_id: String,
    name: String,
    agent_type: String,
    enabled: bool,
    repository_ids: Option<Vec<i64>>,
    project_ids: Option<Vec<String>>,
    execution_engine: Option<String>,
    default_instruction: Option<String>,
) -> Result<EmployeeItem, String> {
    let now_ms = unix_now_ms();
    let normalized_name = name.trim();
    let normalized_agent_type = agent_type.trim();
    if normalized_name.is_empty() {
        return Err("员工名称不能为空".to_string());
    }
    if normalized_agent_type.is_empty() {
        return Err("智能体不能为空".to_string());
    }
    let repository_ids = repository_ids.unwrap_or_default();
    let _new_project_ids = project_ids.unwrap_or_default();
    let execution_engine = normalize_execution_engine(execution_engine);
    let default_instruction = default_instruction.unwrap_or_default().trim().to_string();
    db.update_employee(
        &employee_id,
        normalized_name,
        normalized_agent_type,
        enabled,
        now_ms,
        &repository_ids,
        &execution_engine,
        &default_instruction,
    )?;

    let updated = db
        .list_employees()?
        .into_iter()
        .find(|item| item.id == employee_id)
        .ok_or_else(|| "员工更新后读取失败".to_string())?;

    Ok(EmployeeItem {
        id: updated.id,
        name: updated.name,
        agent_type: updated.agent_type,
        enabled: updated.enabled,
        created_at: updated.created_at,
        updated_at: updated.updated_at,
        display_order: updated.display_order,
        repository_ids: updated.repository_ids,
        project_ids: updated.project_ids,
        execution_engine: normalize_execution_engine(Some(updated.execution_engine)),
        default_instruction: updated.default_instruction,
    })
}

#[tauri::command]
pub(crate) fn move_employee_display_order(
    db: tauri::State<'_, wise_db::WiseDb>,
    employee_id: String,
    direction: String,
) -> Result<(), String> {
    db.move_employee_display_order(&employee_id, direction.trim())
}

#[tauri::command]
pub(crate) fn delete_employee(
    db: tauri::State<'_, wise_db::WiseDb>,
    employee_id: String,
) -> Result<(), String> {
    db.delete_employee(&employee_id)
}

#[tauri::command]
pub(crate) fn list_employee_task_counts(
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<EmployeeTaskCountItem>, String> {
    let rows = db.list_employee_task_counts()?;
    Ok(rows
        .into_iter()
        .map(|row| EmployeeTaskCountItem {
            employee_id: row.employee_id,
            task_count: row.task_count,
        })
        .collect())
}

#[tauri::command]
pub(crate) fn list_workflow_templates(
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<WorkflowTemplateItem>, String> {
    let templates = db.list_workflow_templates()?;
    let mut out = Vec::new();
    for tpl in templates {
        let stages = db.list_workflow_stages(&tpl.id)?;
        let stage_ids: Vec<String> = stages.iter().map(|s| s.id.clone()).collect();
        let assignees = db.list_stage_assignees(&stage_ids)?;
        let stage_items: Vec<WorkflowTemplateStage> = stages
            .into_iter()
            .map(|stage| {
                let stage_assignees = assignees
                    .iter()
                    .filter(|a| a.stage_id == stage.id)
                    .map(|a| WorkflowTemplateAssignee {
                        id: a.id.clone(),
                        employee_id: a.employee_id.clone(),
                        required_count: a.required_count,
                        is_required: a.is_required,
                    })
                    .collect();
                WorkflowTemplateStage {
                    id: stage.id,
                    name: stage.name,
                    stage_order: stage.stage_order,
                    pass_rule: stage.pass_rule,
                    reject_rule: stage.reject_rule,
                    assignees: stage_assignees,
                }
            })
            .collect();
        out.push(WorkflowTemplateItem {
            id: tpl.id,
            name: tpl.name,
            is_default: tpl.is_default,
            created_at: tpl.created_at,
            updated_at: tpl.updated_at,
            stages: stage_items,
        });
    }
    Ok(out)
}

#[tauri::command]
pub(crate) fn save_workflow_template(
    db: tauri::State<'_, wise_db::WiseDb>,
    workflow_id: Option<String>,
    name: String,
    is_default: bool,
    stages: Vec<WorkflowTemplateStage>,
    _project_ids: Option<Vec<String>>,
) -> Result<WorkflowTemplateItem, String> {
    let now_ms = unix_now_ms();
    let normalized_name = name.trim();
    if normalized_name.is_empty() {
        return Err("工作流名称不能为空".to_string());
    }
    if stages.is_empty() {
        return Err("至少需要一个阶段".to_string());
    }
    let workflow_id_value = workflow_id
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| format!("workflow_{}", Uuid::new_v4().simple()));
    let mut db_stages = Vec::new();
    let mut db_assignees = Vec::new();
    for (idx, stage) in stages.iter().enumerate() {
        let stage_name = stage.name.trim();
        if stage_name.is_empty() {
            return Err("阶段名称不能为空".to_string());
        }
        let stage_id = if stage.id.trim().is_empty() {
            format!("stage_{}", Uuid::new_v4().simple())
        } else {
            stage.id.trim().to_string()
        };
        db_stages.push(wise_db::WiseWorkflowStageRow {
            id: stage_id.clone(),
            workflow_id: workflow_id_value.clone(),
            name: stage_name.to_string(),
            stage_order: idx as i64,
            pass_rule: stage.pass_rule.trim().to_string(),
            reject_rule: stage.reject_rule.trim().to_string(),
        });
        for assignee in &stage.assignees {
            if assignee.employee_id.trim().is_empty() {
                continue;
            }
            let assignee_id = if assignee.id.trim().is_empty() {
                format!("stage_assignee_{}", Uuid::new_v4().simple())
            } else {
                assignee.id.trim().to_string()
            };
            db_assignees.push(wise_db::WiseStageAssigneeRow {
                id: assignee_id,
                stage_id: stage_id.clone(),
                employee_id: assignee.employee_id.trim().to_string(),
                required_count: assignee.required_count.max(1),
                is_required: assignee.is_required,
            });
        }
    }
    db.upsert_workflow_template(
        &workflow_id_value,
        normalized_name,
        is_default,
        now_ms,
        &db_stages,
        &db_assignees,
    )?;

    let templates = list_workflow_templates(db)?;
    templates
        .into_iter()
        .find(|item| item.id == workflow_id_value)
        .ok_or_else(|| "保存后读取工作流失败".to_string())
}

#[tauri::command]
pub(crate) fn delete_workflow_template(
    db: tauri::State<'_, wise_db::WiseDb>,
    workflow_id: String,
) -> Result<(), String> {
    db.delete_workflow_template(workflow_id.trim())
}

#[tauri::command]
pub(crate) fn create_workflow_task(
    db: tauri::State<'_, wise_db::WiseDb>,
    title: String,
    content: String,
    creator: String,
    workflow_id: Option<String>,
) -> Result<WorkflowTaskItem, String> {
    let now_ms = unix_now_ms();
    let title_value = title.trim();
    let creator_value = creator.trim();
    if title_value.is_empty() {
        return Err("任务标题不能为空".to_string());
    }
    if creator_value.is_empty() {
        return Err("任务创建者不能为空".to_string());
    }
    let workflow_id_value = if let Some(id) = workflow_id
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        id
    } else {
        let g = db.conn();
        let default_id: Option<String> = g
            .query_row(
                "SELECT id FROM workflows WHERE is_default = 1 ORDER BY updated_at DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .ok();
        drop(g);
        default_id.ok_or_else(|| "未找到默认工作流，请先配置工作流".to_string())?
    };
    let task_id = format!("task_{}", Uuid::new_v4().simple());
    let mut g = db.conn();
    let tx = g.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO tasks (id, title, content, creator, workflow_id, current_stage_index, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, 'in_progress', ?6, ?7)",
        params![task_id, title_value, content, creator_value, workflow_id_value, now_ms, now_ms],
    )
    .map_err(|e| e.to_string())?;
    let stage_id: String = tx
        .query_row(
            "SELECT id FROM workflow_stages WHERE workflow_id = ?1 ORDER BY stage_order ASC LIMIT 1",
            params![workflow_id_value],
            |row| row.get(0),
        )
        .map_err(|_| "工作流未配置阶段，无法创建任务".to_string())?;
    {
        let mut stmt = tx
            .prepare("SELECT employee_id, required_count FROM stage_assignees WHERE stage_id = ?1")
            .map_err(|e| e.to_string())?;
        let assignees = stmt
            .query_map(params![stage_id.clone()], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for item in assignees {
            let (employee_id, required_count) = item.map_err(|e| e.to_string())?;
            let count = required_count.max(1);
            for _ in 0..count {
                tx.execute(
                    "INSERT INTO task_stage_decisions (id, task_id, stage_id, employee_id, decision)
                     VALUES (?1, ?2, ?3, ?4, 'pending')",
                    params![format!("decision_{}", Uuid::new_v4().simple()), task_id, stage_id, employee_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }
    let payload = serde_json::json!({
        "action": "task_created",
        "currentStageIndex": 0,
        "workflowId": workflow_id_value,
    });
    tx.execute(
        "INSERT INTO task_events (id, task_id, event_type, payload_json, created_at)
         VALUES (?1, ?2, 'task_created', ?3, ?4)",
        params![
            format!("event_{}", Uuid::new_v4().simple()),
            task_id,
            payload.to_string(),
            now_ms
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(WorkflowTaskItem {
        id: task_id,
        title: title_value.to_string(),
        content,
        creator: creator_value.to_string(),
        workflow_id: workflow_id_value,
        current_stage_index: 0,
        status: "in_progress".to_string(),
        created_at: now_ms,
        updated_at: now_ms,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionWorkflowSnapshot {
    tasks: Vec<WorkflowTaskItem>,
    event_entries: Vec<(String, Vec<WorkflowTaskEventItem>)>,
    pending_entries: Vec<(String, Vec<TaskPendingEmployeeItem>)>,
}

/// 切换会话只需一次 IPC。仅取最近 8 项的详情，任务列表仍完整返回。
#[tauri::command]
pub(crate) async fn load_session_workflow_snapshot(
    app: tauri::AppHandle,
    creator: String,
) -> Result<SessionWorkflowSnapshot, String> {
    crate::blocking_ipc::run_blocking("load_session_workflow_snapshot", move || {
        session_workflow_snapshot(&app.state::<wise_db::WiseDb>().conn(), creator)
    })
    .await
}

fn session_workflow_snapshot(
    conn: &rusqlite::Connection,
    creator: String,
) -> Result<SessionWorkflowSnapshot, String> {
    let tasks = list_workflow_tasks_blocking(conn, Some(creator))?;
    let mut event_entries = Vec::new();
    let mut pending_entries = Vec::new();
    for task in tasks.iter().take(8) {
        let events = list_task_events_blocking(conn, &task.id)?;
        let pending = pending_employees_for_stage(
            conn, &task.id, &task.workflow_id, task.current_stage_index,
        )?;
        event_entries.push((task.id.clone(), events));
        pending_entries.push((task.id.clone(), pending));
    }
    Ok(SessionWorkflowSnapshot { tasks, event_entries, pending_entries })
}

#[tauri::command]
pub(crate) async fn list_workflow_tasks(
    app: tauri::AppHandle,
    creator: Option<String>,
) -> Result<Vec<WorkflowTaskItem>, String> {
    crate::blocking_ipc::run_blocking("list_workflow_tasks", move || {
        list_workflow_tasks_blocking(&app.state::<wise_db::WiseDb>().conn(), creator)
    })
    .await
}

fn list_workflow_tasks_blocking(
    g: &rusqlite::Connection,
    creator: Option<String>,
) -> Result<Vec<WorkflowTaskItem>, String> {
    let mut out = Vec::new();
    if let Some(creator_id) = creator
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        let mut stmt = g
            .prepare_cached(
                "SELECT id, title, content, creator, workflow_id, current_stage_index, status, created_at, updated_at
                 FROM tasks
                 WHERE creator = ?1
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![creator_id], |row| {
                Ok(WorkflowTaskItem {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    content: row.get(2)?,
                    creator: row.get(3)?,
                    workflow_id: row.get(4)?,
                    current_stage_index: row.get(5)?,
                    status: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for item in rows {
            out.push(item.map_err(|e| e.to_string())?);
        }
        return Ok(out);
    }
    let mut stmt = g
        .prepare_cached(
            "SELECT id, title, content, creator, workflow_id, current_stage_index, status, created_at, updated_at
             FROM tasks
             ORDER BY updated_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(WorkflowTaskItem {
                id: row.get(0)?,
                title: row.get(1)?,
                content: row.get(2)?,
                creator: row.get(3)?,
                workflow_id: row.get(4)?,
                current_stage_index: row.get(5)?,
                status: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for item in rows {
        out.push(item.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub(crate) async fn list_task_events(
    app: tauri::AppHandle,
    task_id: String,
) -> Result<Vec<WorkflowTaskEventItem>, String> {
    crate::blocking_ipc::run_blocking("list_task_events", move || {
        list_task_events_blocking(&app.state::<wise_db::WiseDb>().conn(), &task_id)
    })
    .await
}

fn list_task_events_blocking(
    g: &rusqlite::Connection,
    task_id: &str,
) -> Result<Vec<WorkflowTaskEventItem>, String> {
    let mut stmt = g
        .prepare_cached(
            "SELECT id, task_id, event_type, payload_json, created_at
             FROM task_events
             WHERE task_id = ?1
             ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![task_id.trim()], |row| {
            Ok(WorkflowTaskEventItem {
                id: row.get(0)?,
                task_id: row.get(1)?,
                event_type: row.get(2)?,
                payload_json: row.get(3)?,
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub(crate) fn get_acceptance_verdict_source_stats(
    db: tauri::State<'_, wise_db::WiseDb>,
    task_id: Option<String>,
) -> Result<Vec<AcceptanceVerdictSourceStatsItem>, String> {
    let g = db.conn();

    let sql_with_task =
        "SELECT COALESCE(json_extract(payload_json, '$.verdictSource'), 'unknown') AS verdict_source,
                COUNT(*) AS cnt
         FROM task_events
         WHERE task_id = ?1
           AND event_type IN ('workflow_acceptance_verdict_submitted', 'workflow_acceptance_verdict_unresolved')
         GROUP BY verdict_source
         ORDER BY cnt DESC, verdict_source ASC";
    let sql_all =
        "SELECT COALESCE(json_extract(payload_json, '$.verdictSource'), 'unknown') AS verdict_source,
                COUNT(*) AS cnt
         FROM task_events
         WHERE event_type IN ('workflow_acceptance_verdict_submitted', 'workflow_acceptance_verdict_unresolved')
         GROUP BY verdict_source
         ORDER BY cnt DESC, verdict_source ASC";

    let mut out = Vec::new();
    if let Some(task) = task_id
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        let mut stmt = g.prepare(sql_with_task).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![task], |row| {
                Ok(AcceptanceVerdictSourceStatsItem {
                    verdict_source: row.get(0)?,
                    count: row.get(1)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for item in rows {
            out.push(item.map_err(|e| e.to_string())?);
        }
        return Ok(out);
    }

    let mut stmt = g.prepare(sql_all).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(AcceptanceVerdictSourceStatsItem {
                verdict_source: row.get(0)?,
                count: row.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for item in rows {
        out.push(item.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub(crate) fn append_task_event(
    db: tauri::State<'_, wise_db::WiseDb>,
    task_id: String,
    event_type: String,
    payload_json: String,
) -> Result<WorkflowTaskEventItem, String> {
    let now_ms = unix_now_ms();
    let task_id_value = task_id.trim();
    let event_type_value = event_type.trim();
    let payload_value = payload_json.trim();
    if task_id_value.is_empty() {
        return Err("taskId 不能为空".to_string());
    }
    if event_type_value.is_empty() {
        return Err("eventType 不能为空".to_string());
    }
    if payload_value.is_empty() {
        return Err("payloadJson 不能为空".to_string());
    }
    let event_id = format!("event_{}", Uuid::new_v4().simple());
    let parsed_payload: serde_json::Value = serde_json::from_str(payload_value)
        .map_err(|_| "payloadJson 必须是合法 JSON".to_string())?;
    let payload_corr_id = parsed_payload
        .get("correlationId")
        .and_then(|v| v.as_str())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let payload_graph_node_id = parsed_payload
        .get("graphNodeId")
        .or_else(|| parsed_payload.get("nodeId"))
        .and_then(|v| v.as_str())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let g = db.conn();
    let insert_result = g.execute(
        "INSERT INTO task_events (id, task_id, event_type, payload_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            event_id,
            task_id_value,
            event_type_value,
            payload_value,
            now_ms
        ],
    );

    match insert_result {
        Ok(_) => Ok(WorkflowTaskEventItem {
            id: event_id,
            task_id: task_id_value.to_string(),
            event_type: event_type_value.to_string(),
            payload_json: payload_value.to_string(),
            created_at: now_ms,
        }),
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == rusqlite::ErrorCode::ConstraintViolation
                && payload_corr_id.is_some()
                && payload_graph_node_id.is_some()
                && (event_type_value == "workflow_acceptance_verdict_submitted"
                    || event_type_value == "workflow_acceptance_verdict_unresolved") =>
        {
            let existing = g
                .query_row(
                    "SELECT id, task_id, event_type, payload_json, created_at
                     FROM task_events
                     WHERE task_id = ?1
                       AND event_type = ?2
                       AND json_extract(payload_json, '$.graphNodeId') = ?3
                       AND json_extract(payload_json, '$.correlationId') = ?4
                     ORDER BY created_at ASC
                     LIMIT 1",
                    params![
                        task_id_value,
                        event_type_value,
                        payload_graph_node_id.unwrap(),
                        payload_corr_id.unwrap()
                    ],
                    |row| {
                        Ok(WorkflowTaskEventItem {
                            id: row.get(0)?,
                            task_id: row.get(1)?,
                            event_type: row.get(2)?,
                            payload_json: row.get(3)?,
                            created_at: row.get(4)?,
                        })
                    },
                )
                .map_err(|e| e.to_string())?;
            Ok(existing)
        }
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub(crate) async fn list_task_pending_employees(
    app: tauri::AppHandle,
    task_id: String,
) -> Result<Vec<TaskPendingEmployeeItem>, String> {
    crate::blocking_ipc::run_blocking("list_task_pending_employees", move || {
        list_task_pending_employees_blocking(&app.state::<wise_db::WiseDb>().conn(), &task_id)
    })
    .await
}

fn list_task_pending_employees_blocking(
    g: &rusqlite::Connection,
    task_id: &str,
) -> Result<Vec<TaskPendingEmployeeItem>, String> {
    let (workflow_id, current_stage_index): (String, i64) = g
        .query_row(
            "SELECT workflow_id, current_stage_index FROM tasks WHERE id = ?1",
            params![task_id.trim()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| "任务不存在".to_string())?;
    pending_employees_for_stage(g, task_id, &workflow_id, current_stage_index)
}

fn pending_employees_for_stage(
    g: &rusqlite::Connection,
    task_id: &str,
    workflow_id: &str,
    current_stage_index: i64,
) -> Result<Vec<TaskPendingEmployeeItem>, String> {
    let stage_id: String = g
        .prepare_cached("SELECT id FROM workflow_stages WHERE workflow_id = ?1 AND stage_order = ?2")
        .map_err(|_| "任务当前阶段不存在".to_string())?
        .query_row(params![workflow_id, current_stage_index], |row| row.get(0))
        .map_err(|_| "任务当前阶段不存在".to_string())?;
    let mut stmt = g
        .prepare_cached(
            "SELECT DISTINCT e.id, e.name
             FROM task_stage_decisions d
             JOIN employees e ON e.id = d.employee_id
             WHERE d.task_id = ?1
               AND d.stage_id = ?2
               AND d.decision = 'pending'
             ORDER BY e.name ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![task_id.trim(), stage_id], |row| {
            Ok(TaskPendingEmployeeItem {
                employee_id: row.get(0)?,
                name: row.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub(crate) fn decide_workflow_task_stage(
    db: tauri::State<'_, wise_db::WiseDb>,
    task_id: String,
    employee_id: String,
    decision: String,
    reason: Option<String>,
) -> Result<WorkflowTaskItem, String> {
    let now_ms = unix_now_ms();
    let normalized_decision = decision.trim().to_lowercase();
    if normalized_decision != "approved" && normalized_decision != "rejected" {
        return Err("decision 仅支持 approved/rejected".to_string());
    }
    let mut g = db.conn();
    let tx = g.transaction().map_err(|e| e.to_string())?;
    let (workflow_id, current_stage_index, _status): (String, i64, String) = tx
        .query_row(
            "SELECT workflow_id, current_stage_index, status FROM tasks WHERE id = ?1",
            params![task_id.trim()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|_| "任务不存在".to_string())?;
    let stage_id: String = tx
        .query_row(
            "SELECT id FROM workflow_stages WHERE workflow_id = ?1 AND stage_order = ?2",
            params![workflow_id, current_stage_index],
            |row| row.get(0),
        )
        .map_err(|_| "当前阶段不存在".to_string())?;
    let rows_updated = tx
        .execute(
            "UPDATE task_stage_decisions
             SET decision = ?1, reason = ?2, decided_at = ?3
             WHERE id = (
               SELECT id FROM task_stage_decisions
               WHERE task_id = ?4 AND stage_id = ?5 AND employee_id = ?6 AND decision = 'pending'
               ORDER BY rowid ASC
               LIMIT 1
             )",
            params![
                normalized_decision,
                reason.clone().unwrap_or_default(),
                now_ms,
                task_id.trim(),
                stage_id,
                employee_id.trim()
            ],
        )
        .map_err(|e| e.to_string())?;
    if rows_updated == 0 {
        return Err(
            "未写入阶段决议：该员工在当前阶段没有待决记录，请检查工作流参与人与节点绑定员工是否一致。"
                .to_string(),
        );
    }
    if normalized_decision == "rejected" {
        let next_stage_index = if current_stage_index > 0 {
            current_stage_index - 1
        } else {
            0
        };
        // 驳回时执行“回退上一阶段”；若已在首阶段则不再回退，保持首阶段进行中。
        let next_status = "in_progress";
        let rollback_stage_id: String = tx
            .query_row(
                "SELECT id FROM workflow_stages WHERE workflow_id = ?1 AND stage_order = ?2",
                params![workflow_id, next_stage_index],
                |row| row.get(0),
            )
            .map_err(|_| "回退目标阶段不存在".to_string())?;

        // 回退后重置目标阶段决策为 pending，确保员工可继续执行该阶段。
        tx.execute(
            "DELETE FROM task_stage_decisions WHERE task_id = ?1 AND stage_id = ?2",
            params![task_id.trim(), rollback_stage_id.clone()],
        )
        .map_err(|e| e.to_string())?;
        let mut rollback_stmt = tx
            .prepare("SELECT employee_id, required_count FROM stage_assignees WHERE stage_id = ?1")
            .map_err(|e| e.to_string())?;
        let rollback_assignees = rollback_stmt
            .query_map(params![rollback_stage_id.clone()], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for item in rollback_assignees {
            let (rollback_employee_id, required_count) = item.map_err(|e| e.to_string())?;
            let count = required_count.max(1);
            for _ in 0..count {
                tx.execute(
                    "INSERT INTO task_stage_decisions (id, task_id, stage_id, employee_id, decision)
                     VALUES (?1, ?2, ?3, ?4, 'pending')",
                    params![
                        format!("decision_{}", Uuid::new_v4().simple()),
                        task_id.trim(),
                        rollback_stage_id,
                        rollback_employee_id
                    ],
                )
                .map_err(|e| e.to_string())?;
            }
        }

        tx.execute(
            "UPDATE tasks SET current_stage_index = ?1, status = ?2, updated_at = ?3 WHERE id = ?4",
            params![next_stage_index, next_status, now_ms, task_id.trim()],
        )
        .map_err(|e| e.to_string())?;
        let payload = serde_json::json!({
            "action": "task_rejected",
            "employeeId": employee_id.trim(),
            "reason": reason.unwrap_or_default(),
            "fromStageIndex": current_stage_index,
            "toStageIndex": next_stage_index,
            "rollbackApplied": current_stage_index > 0,
        });
        tx.execute(
            "INSERT INTO task_events (id, task_id, event_type, payload_json, created_at)
             VALUES (?1, ?2, 'task_rejected', ?3, ?4)",
            params![
                format!("event_{}", Uuid::new_v4().simple()),
                task_id.trim(),
                payload.to_string(),
                now_ms
            ],
        )
        .map_err(|e| e.to_string())?;
    } else {
        let pass_rule: String = tx
            .query_row(
                "SELECT pass_rule FROM workflow_stages WHERE workflow_id = ?1 AND stage_order = ?2",
                params![workflow_id, current_stage_index],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let should_advance = if pass_rule == "ANY_APPROVE" {
            let approved_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM task_stage_decisions WHERE task_id = ?1 AND stage_id = ?2 AND decision = 'approved'",
                    params![task_id.trim(), stage_id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            approved_count > 0
        } else {
            let total_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM task_stage_decisions WHERE task_id = ?1 AND stage_id = ?2",
                    params![task_id.trim(), stage_id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            let approved_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM task_stage_decisions WHERE task_id = ?1 AND stage_id = ?2 AND decision = 'approved'",
                    params![task_id.trim(), stage_id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())?;
            total_count > 0 && total_count == approved_count
        };
        if should_advance {
            let next_stage_exists: Option<String> = tx
                .query_row(
                    "SELECT id FROM workflow_stages WHERE workflow_id = ?1 AND stage_order = ?2",
                    params![workflow_id, current_stage_index + 1],
                    |row| row.get(0),
                )
                .ok();
            if let Some(next_stage_id) = next_stage_exists {
                tx.execute(
                    "UPDATE tasks SET current_stage_index = ?1, status = 'in_progress', updated_at = ?2 WHERE id = ?3",
                    params![current_stage_index + 1, now_ms, task_id.trim()],
                )
                .map_err(|e| e.to_string())?;
                let mut stmt = tx
                    .prepare("SELECT employee_id, required_count FROM stage_assignees WHERE stage_id = ?1")
                    .map_err(|e| e.to_string())?;
                let next_assignees = stmt
                    .query_map(params![next_stage_id.clone()], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                for item in next_assignees {
                    let (next_employee_id, required_count) = item.map_err(|e| e.to_string())?;
                    let count = required_count.max(1);
                    for _ in 0..count {
                        tx.execute(
                            "INSERT INTO task_stage_decisions (id, task_id, stage_id, employee_id, decision)
                             VALUES (?1, ?2, ?3, ?4, 'pending')",
                            params![
                                format!("decision_{}", Uuid::new_v4().simple()),
                                task_id.trim(),
                                next_stage_id,
                                next_employee_id
                            ],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                }
            } else {
                tx.execute(
                    "UPDATE tasks SET status = 'completed', updated_at = ?1 WHERE id = ?2",
                    params![now_ms, task_id.trim()],
                )
                .map_err(|e| e.to_string())?;
            }
            let payload = serde_json::json!({
                "action": "task_approved",
                "employeeId": employee_id.trim(),
                "fromStageIndex": current_stage_index,
                "advanced": true
            });
            tx.execute(
                "INSERT INTO task_events (id, task_id, event_type, payload_json, created_at)
                 VALUES (?1, ?2, 'task_approved', ?3, ?4)",
                params![
                    format!("event_{}", Uuid::new_v4().simple()),
                    task_id.trim(),
                    payload.to_string(),
                    now_ms
                ],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    g.query_row(
        "SELECT id, title, content, creator, workflow_id, current_stage_index, status, created_at, updated_at
         FROM tasks WHERE id = ?1",
        params![task_id.trim()],
        |row| {
            Ok(WorkflowTaskItem {
                id: row.get(0)?,
                title: row.get(1)?,
                content: row.get(2)?,
                creator: row.get(3)?,
                workflow_id: row.get(4)?,
                current_stage_index: row.get(5)?,
                status: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        },
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) fn end_workflow_task(
    db: tauri::State<'_, wise_db::WiseDb>,
    task_id: String,
    reason: Option<String>,
) -> Result<WorkflowTaskItem, String> {
    let now_ms = unix_now_ms();
    let task_id_value = task_id.trim();
    if task_id_value.is_empty() {
        return Err("taskId 不能为空".to_string());
    }
    let mut g = db.conn();
    let tx = g.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE tasks
         SET status = 'archived', updated_at = ?1
         WHERE id = ?2",
        params![now_ms, task_id_value],
    )
    .map_err(|e| e.to_string())?;
    let payload = serde_json::json!({
        "action": "task_archived",
        "reason": reason.clone().unwrap_or_else(|| "手动结束".to_string()),
        "createdAt": now_ms,
    });
    tx.execute(
        "INSERT INTO task_events (id, task_id, event_type, payload_json, created_at)
         VALUES (?1, ?2, 'task_archived', ?3, ?4)",
        params![
            format!("event_{}", Uuid::new_v4().simple()),
            task_id_value,
            payload.to_string(),
            now_ms
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    g.query_row(
        "SELECT id, title, content, creator, workflow_id, current_stage_index, status, created_at, updated_at
         FROM tasks WHERE id = ?1",
        params![task_id_value],
        |row| {
            Ok(WorkflowTaskItem {
                id: row.get(0)?,
                title: row.get(1)?,
                content: row.get(2)?,
                creator: row.get(3)?,
                workflow_id: row.get(4)?,
                current_stage_index: row.get(5)?,
                status: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        },
    )
    .map_err(|e| e.to_string())
}

fn unix_now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod repository_id_tests {
    use super::*;

    fn sample_repo(id: i64, path: &str) -> StoredRepository {
        StoredRepository {
            id,
            name: path.to_string(),
            path: path.to_string(),
            role_tags: vec!["frontend".to_string()],
            repository_type: "frontend".to_string(),
            icon_color: None,
            icon_display_name: None,
            display_name: None,
            icon_hidden_in_workspace_list: false,
            main_owner_agent_name: None,
            execution_engine: default_execution_engine(),
            branch: None,
            created_at: "1".to_string(),
            updated_at: "1".to_string(),
            sdd_mode: None,
            open_app_id: None,
        }
    }

    #[test]
    fn allocate_repository_id_skips_used_ids() {
        let seed = unix_now_ms();
        let next = allocate_repository_id(&[sample_repo(seed, "/tmp/a")]);
        assert_eq!(next, seed + 1);

        let next2 = allocate_repository_id(&[sample_repo(seed, "/tmp/a"), sample_repo(seed + 1, "/tmp/b")]);
        assert_eq!(next2, seed + 2);
        assert!(!vec![seed, seed + 1].contains(&next2));
    }

    #[test]
    fn normalize_trims_display_name_and_keeps_folder_name() {
        let mut repo = sample_repo(1, "/tmp/wise-tui");
        repo.name = "wise-tui".to_string();
        repo.display_name = Some("  我的仓库  ".to_string());
        let (normalized, _) = normalize_stored_repository_row(repo);
        assert_eq!(normalized.name, "wise-tui");
        assert_eq!(normalized.display_name.as_deref(), Some("我的仓库"));

        let mut blank = sample_repo(2, "/tmp/wise-tui");
        blank.name = "wise-tui".to_string();
        blank.display_name = Some("   ".to_string());
        let (normalized, changed) = normalize_stored_repository_row(blank);
        assert!(changed);
        assert_eq!(normalized.display_name, None);
    }
}

#[cfg(test)]
mod session_tabs_file_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_dir(prefix: &str) -> PathBuf {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()))
    }

    #[test]
    fn read_session_tabs_file_distinguishes_missing_from_broken() {
        let dir = unique_dir("wise-tabs-read");
        fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("tabs.json");

        // 文件不存在：首次启动，不是错误。
        assert!(matches!(read_session_tabs_file(&path), Ok(None)));

        // 文件存在但解析不了：必须报错，避免上层把它当成「没有会话」而清空列表。
        fs::write(&path, r#"{"version":1,"sessions":[{"id":"#).expect("write broken");
        assert!(read_session_tabs_file(&path).is_err());

        fs::write(&path, r#"{"version":1,"sessions":[]}"#).expect("write good");
        let value = read_session_tabs_file(&path).expect("read").expect("some");
        assert_eq!(value["version"], 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_tabs_backup_keeps_previous_snapshot_before_overwrite() {
        let dir = unique_dir("wise-tabs-backup");
        fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("tabs.json");
        let backup = session_tabs_backup_path(&path);

        let full = serde_json::json!({
            "version": 1,
            "activeSessionId": "session_full",
            "sessions": (0..8)
                .map(|index| serde_json::json!({ "id": format!("session_{index}") }))
                .collect::<Vec<_>>(),
        });
        let degenerate = serde_json::json!({
            "version": 1,
            "activeSessionId": "session_new",
            "sessions": [{ "id": "session_new" }],
        });

        write_file_atomic(&path, &full.to_string()).expect("write full");
        let json = degenerate.to_string();
        // 模拟另一个实例带着退化的会话列表覆盖写入。
        backup_session_tabs_before_overwrite(&path, 0);
        write_file_atomic(&path, &json).expect("write degenerate");

        let restored = read_session_tabs_file(&backup)
            .expect("read backup")
            .expect("backup exists");
        assert_eq!(restored["sessions"].as_array().expect("sessions").len(), 8);
        assert_eq!(restored["activeSessionId"], "session_full");

        // 再缩小一次：更完整的旧快照不能被同样退化的状态覆盖。
        backup_session_tabs_before_overwrite(&path, 0);
        let still_full = read_session_tabs_file(&backup).expect("read").expect("exists");
        assert_eq!(still_full["sessions"].as_array().expect("sessions").len(), 8);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_tabs_backup_is_skipped_when_session_count_grows() {
        let dir = unique_dir("wise-tabs-grow");
        fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("tabs.json");
        fs::write(&path, r#"{"version":1,"sessions":[{"id":"a"}]}"#).expect("write");

        // 会话数没有变少：不做整份复制，避免流式期间反复拷贝 MB 级存档。
        backup_session_tabs_before_overwrite(&path, 2);
        assert!(!session_tabs_backup_path(&path).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn broken_tabs_file_is_preserved_before_overwrite() {
        let dir = unique_dir("wise-tabs-corrupt");
        fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("tabs.json");
        fs::write(&path, r#"{"version":1,"sessions":[{"id":"#).expect("write broken");

        backup_session_tabs_before_overwrite(&path, 1);

        let preserved: Vec<String> = fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.contains("corrupt"))
            .collect();
        assert_eq!(preserved.len(), 1, "损坏的主文件必须另存现场: {preserved:?}");
        assert!(
            !session_tabs_backup_path(&path).exists(),
            "损坏内容不能写进 .bak，否则回退读到的还是坏数据"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod session_workflow_snapshot_tests {
    use super::*;

    #[test]
    fn snapshot_matches_individual_commands_for_visible_tasks() {
        let conn = wise_db::open_migrated_test_connection();
        conn.execute_batch(
            "INSERT INTO workflows (id, name, created_at, updated_at) VALUES ('wf', 'demo', 1, 1);
             INSERT INTO workflow_stages (id, workflow_id, name, stage_order, pass_rule, reject_rule)
               VALUES ('stage', 'wf', 'review', 0, 'all', 'any');
             INSERT INTO employees (id, name, agent_type, created_at, updated_at)
               VALUES ('b', 'Bob', 'agent', 1, 1), ('a', 'Alice', 'agent', 1, 1);
             WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n < 9)
             INSERT INTO tasks (id, title, content, creator, workflow_id, current_stage_index, status, created_at, updated_at)
               SELECT 't'||n, 'title', 'body', CASE WHEN n=9 THEN 'other' ELSE 'tab' END, 'wf', 0, 'open', 1, n FROM seq;
             INSERT INTO task_events (id, task_id, event_type, payload_json, created_at)
               VALUES ('later', 't8', 'log', '{}', 2), ('first', 't8', 'log', '{}', 1);
             INSERT INTO task_stage_decisions (id, task_id, stage_id, employee_id, decision)
               VALUES ('d1','t8','stage','b','pending'), ('d2','t8','stage','a','pending'),
                      ('d3','t7','stage','a','approved');",
        ).unwrap();
        let snapshot = session_workflow_snapshot(&conn, " tab ".into()).unwrap();
        assert_eq!(snapshot.tasks.len(), 9);
        assert_eq!(snapshot.tasks[8].id, "t0");
        assert_eq!(snapshot.event_entries.len(), 8);
        assert_eq!(snapshot.pending_entries.len(), 8);
        assert_eq!(snapshot.event_entries[0].1[0].id, "first");
        assert_eq!(snapshot.pending_entries[0].1[0].name, "Alice");
        assert!(snapshot.pending_entries[1].1.is_empty());
        for (index, task) in snapshot.tasks.iter().take(8).enumerate() {
            let events = list_task_events_blocking(&conn, &task.id).unwrap();
            let pending = list_task_pending_employees_blocking(&conn, &task.id).unwrap();
            assert_eq!(
                serde_json::json!(snapshot.event_entries[index]),
                serde_json::json!([task.id, events])
            );
            assert_eq!(
                serde_json::json!(snapshot.pending_entries[index]),
                serde_json::json!([task.id, pending])
            );
        }
        let empty = session_workflow_snapshot(&conn, "missing".into()).unwrap();
        assert_eq!(
            serde_json::json!(empty),
            serde_json::json!({"tasks": [], "eventEntries": [], "pendingEntries": []})
        );
        conn.execute("UPDATE tasks SET current_stage_index = 99 WHERE id = 't8'", []).unwrap();
        assert_eq!(
            session_workflow_snapshot(&conn, "tab".into()).err(),
            list_task_pending_employees_blocking(&conn, "t8").err()
        );
    }
}
