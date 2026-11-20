//! Bot Workbench backend: persistent threads, safe workspace file explorer,
//! Bot-local skills & Teach capture, human-in-the-loop approvals, credential-free
//! Bot Blueprint export/import, and peer handoff activity feed.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::agents::{self, AgentConfig, AgentProfile, CreateAgentInput};
use super::automations::{self, Automation};
use super::error::{codes, CResult, CollabError};
use super::memory::{self, AddMemoryInput};
use super::requirements::{self, DispatchIntentInput};
use super::runtime;
use super::util::{new_id, now_ms, parse_value, truncate_chars, tx};
use super::RepoDirectory;

const MAX_READ_BYTES: usize = 512 * 1024;
const MAX_WRITE_BYTES: usize = 2 * 1024 * 1024;
const MAX_IMPORT_FILE_BYTES: u64 = 50 * 1024 * 1024;

// ── 1. Persistent Bot Threads ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotThread {
    pub id: String,
    pub agent_id: String,
    pub title: String,
    pub kind: String,
    pub automation_id: Option<String>,
    pub pinned: bool,
    pub archived: bool,
    pub last_message_preview: String,
    pub run_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub requirement_ids: Vec<String>,
    pub pending_approvals: i64,
}

fn map_thread_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<BotThread> {
    Ok(BotThread {
        id: r.get(0)?,
        agent_id: r.get(1)?,
        title: r.get(2)?,
        kind: r.get(3)?,
        automation_id: r.get(4)?,
        pinned: r.get::<_, i64>(5)? != 0,
        archived: r.get::<_, i64>(6)? != 0,
        last_message_preview: r.get(7)?,
        run_count: r.get(8)?,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
        requirement_ids: Vec::new(),
        pending_approvals: 0,
    })
}

fn hydrate_thread(conn: &Connection, mut thread: BotThread) -> CResult<BotThread> {
    let mut stmt = conn.prepare(
        "SELECT requirement_id FROM agent_thread_runs WHERE thread_id = ?1 ORDER BY created_at ASC, rowid ASC",
    )?;
    thread.requirement_ids = stmt
        .query_map(params![thread.id], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    thread.run_count = thread.requirement_ids.len() as i64;
    thread.pending_approvals = conn.query_row(
        "SELECT COUNT(*) FROM agent_approvals WHERE thread_id = ?1 AND status = 'pending'",
        params![thread.id],
        |r| r.get(0),
    )?;
    Ok(thread)
}

pub fn get_thread(conn: &Connection, thread_id: &str) -> CResult<BotThread> {
    let row = conn
        .query_row(
            "SELECT id, agent_id, title, kind, automation_id, pinned, archived, last_message_preview, run_count, created_at, updated_at
             FROM agent_threads WHERE id = ?1",
            params![thread_id],
            map_thread_row,
        )
        .optional()?
        .ok_or_else(|| CollabError::not_found("智能体会话线程", thread_id))?;
    hydrate_thread(conn, row)
}

pub fn list_threads(conn: &Connection, agent_id: &str, include_archived: bool) -> CResult<Vec<BotThread>> {
    let mut stmt = conn.prepare(
        "SELECT id, agent_id, title, kind, automation_id, pinned, archived, last_message_preview, run_count, created_at, updated_at
         FROM agent_threads
         WHERE agent_id = ?1 AND (?2 = 1 OR archived = 0)
         ORDER BY pinned DESC, updated_at DESC, created_at DESC",
    )?;
    let rows = stmt
        .query_map(params![agent_id, include_archived as i64], map_thread_row)?
        .collect::<Result<Vec<_>, _>>()?;
    rows.into_iter().map(|t| hydrate_thread(conn, t)).collect()
}

pub fn create_thread(
    conn: &Connection,
    agent_id: &str,
    title: &str,
    kind: &str,
    automation_id: Option<&str>,
) -> CResult<BotThread> {
    let _ = agents::get_agent(conn, agent_id)?;
    let normalized_kind = match kind {
        "routine" | "event" | "webhook" | "handoff" => kind,
        _ => "chat",
    };
    let clean_title = {
        let t = title.trim();
        if t.is_empty() {
            "新对话".to_string()
        } else {
            truncate_chars(t, 120)
        }
    };
    let id = new_id("thr");
    let now = now_ms();
    conn.execute(
        "INSERT INTO agent_threads (id, agent_id, title, kind, automation_id, pinned, archived, last_message_preview, run_count, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, '', 0, ?6, ?6)",
        params![id, agent_id, clean_title, normalized_kind, automation_id, now],
    )?;
    get_thread(conn, &id)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateThreadInput {
    pub thread_id: String,
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
}

pub fn update_thread(conn: &Connection, input: &UpdateThreadInput) -> CResult<BotThread> {
    tx(conn, |conn| {
        let existing = get_thread(conn, &input.thread_id)?;
        let title = match input.title.as_deref() {
            Some(raw) => {
                let t = raw.trim();
                if t.is_empty() {
                    return Err(CollabError::invalid("线程标题不能为空"));
                }
                truncate_chars(t, 120)
            }
            None => existing.title,
        };
        let pinned = input.pinned.unwrap_or(existing.pinned);
        let archived = input.archived.unwrap_or(existing.archived);
        let now = now_ms();
        conn.execute(
            "UPDATE agent_threads SET title = ?2, pinned = ?3, archived = ?4, updated_at = ?5 WHERE id = ?1",
            params![existing.id, title, pinned as i64, archived as i64, now],
        )?;
        get_thread(conn, &existing.id)
    })
}

pub fn delete_thread(conn: &Connection, thread_id: &str) -> CResult<()> {
    tx(conn, |conn| {
        let _ = get_thread(conn, thread_id)?;
        conn.execute("DELETE FROM agent_thread_runs WHERE thread_id = ?1", params![thread_id])?;
        conn.execute("DELETE FROM agent_threads WHERE id = ?1", params![thread_id])?;
        Ok(())
    })
}

pub fn attach_run_to_thread(
    conn: &Connection,
    thread_id: &str,
    requirement_id: &str,
    preview: &str,
) -> CResult<()> {
    let now = now_ms();
    let snippet = truncate_chars(preview.trim().replace('\n', " ").as_str(), 140);
    conn.execute(
        "INSERT OR IGNORE INTO agent_thread_runs (thread_id, requirement_id, created_at) VALUES (?1, ?2, ?3)",
        params![thread_id, requirement_id, now],
    )?;
    // Auto-title generic "新对话" threads from the first user prompt.
    let current_title: Option<String> = conn
        .query_row(
            "SELECT title FROM agent_threads WHERE id = ?1",
            params![thread_id],
            |r| r.get(0),
        )
        .optional()?;
    let auto_title = if matches!(current_title.as_deref(), Some("新对话") | Some("")) && !snippet.is_empty() {
        Some(truncate_chars(&snippet, 42))
    } else {
        None
    };
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM agent_thread_runs WHERE thread_id = ?1",
        params![thread_id],
        |r| r.get(0),
    )?;
    if let Some(title) = auto_title {
        conn.execute(
            "UPDATE agent_threads SET title = ?2, last_message_preview = ?3, run_count = ?4, updated_at = ?5 WHERE id = ?1",
            params![thread_id, title, snippet, count, now],
        )?;
    } else {
        conn.execute(
            "UPDATE agent_threads SET last_message_preview = ?2, run_count = ?3, updated_at = ?4 WHERE id = ?1",
            params![thread_id, snippet, count, now],
        )?;
    }
    Ok(())
}

pub fn thread_id_for_requirement(conn: &Connection, requirement_id: &str) -> CResult<Option<String>> {
    conn.query_row(
        "SELECT thread_id FROM agent_thread_runs WHERE requirement_id = ?1 LIMIT 1",
        params![requirement_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(Into::into)
}

// ── 2. Bot Workspace File Explorer (Strictly Path-Contained) ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWorkspaceFileEntry {
    pub name: String,
    pub relative_path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_at: i64,
    pub extension: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWorkspaceFileContent {
    pub relative_path: String,
    pub full_path: String,
    pub content: String,
    pub size_bytes: u64,
    pub is_binary: bool,
    pub truncated: bool,
    pub modified_at: i64,
}

fn workspace_root_path(agent_id: &str) -> CResult<PathBuf> {
    let dir = PathBuf::from(runtime::global_workspace(agent_id)?);
    fs::create_dir_all(&dir).map_err(|e| CollabError::new(codes::IO_ERROR, format!("创建工作目录失败：{e}")))?;
    fs::canonicalize(&dir).map_err(|e| CollabError::new(codes::IO_ERROR, format!("解析工作目录失败：{e}")))
}

fn validate_relative_path(raw: &str) -> CResult<PathBuf> {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.contains('\0') {
        return Err(CollabError::invalid("路径包含非法字符"));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CollabError::new(codes::FORBIDDEN, "路径不允许超出智能体工作目录"));
            }
        }
    }
    Ok(out)
}

fn resolve_contained_path(agent_id: &str, relative: &str, must_exist: bool) -> CResult<(PathBuf, PathBuf)> {
    let root = workspace_root_path(agent_id)?;
    let rel = validate_relative_path(relative)?;
    let target = if rel.as_os_str().is_empty() {
        root.clone()
    } else {
        root.join(&rel)
    };
    if target.exists() {
        let canon = fs::canonicalize(&target)
            .map_err(|e| CollabError::new(codes::IO_ERROR, format!("无法访问路径：{e}")))?;
        if !canon.starts_with(&root) {
            return Err(CollabError::new(codes::FORBIDDEN, "符号链接超出智能体工作目录范围"));
        }
        return Ok((root, canon));
    }
    if must_exist {
        return Err(CollabError::not_found("工作区文件", relative));
    }
    // Verify nearest existing ancestor is contained within root (prevents symlink escape on write).
    let mut ancestor = target.as_path();
    while !ancestor.exists() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| CollabError::new(codes::FORBIDDEN, "路径超出工作目录"))?;
    }
    let canon_ancestor = fs::canonicalize(ancestor)
        .map_err(|e| CollabError::new(codes::IO_ERROR, format!("无法解析父目录：{e}")))?;
    if !canon_ancestor.starts_with(&root) {
        return Err(CollabError::new(codes::FORBIDDEN, "目标目录超出智能体工作目录范围"));
    }
    Ok((root, target))
}

fn modified_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn list_workspace_files(agent_id: &str, relative_dir: &str) -> CResult<Vec<BotWorkspaceFileEntry>> {
    let (root, dir) = resolve_contained_path(agent_id, relative_dir, true)?;
    if !dir.is_dir() {
        return Err(CollabError::invalid("指定路径不是目录"));
    }
    let mut entries = Vec::new();
    let rd = fs::read_dir(&dir).map_err(|e| CollabError::new(codes::IO_ERROR, format!("读取目录失败：{e}")))?;
    for entry in rd.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".DS_Store" {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let rel = path
            .strip_prefix(&root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| name.clone());
        let is_dir = meta.is_dir();
        let extension = if is_dir {
            String::new()
        } else {
            path.extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
        };
        entries.push(BotWorkspaceFileEntry {
            name,
            relative_path: rel,
            is_dir,
            size_bytes: if is_dir { 0 } else { meta.len() },
            modified_at: modified_ms(&meta),
            extension,
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    Ok(entries)
}

pub fn read_workspace_file(agent_id: &str, relative_path: &str) -> CResult<BotWorkspaceFileContent> {
    let (root, path) = resolve_contained_path(agent_id, relative_path, true)?;
    if !path.is_file() {
        return Err(CollabError::invalid("只能读取普通文件"));
    }
    let meta = fs::metadata(&path).map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    let size_bytes = meta.len();
    let bytes = fs::read(&path).map_err(|e| CollabError::new(codes::IO_ERROR, format!("读取文件失败：{e}")))?;
    let truncated = bytes.len() > MAX_READ_BYTES;
    let slice = if truncated { &bytes[..MAX_READ_BYTES] } else { &bytes[..] };
    let looks_binary = slice.iter().take(4096).any(|&b| b == 0);
    let (content, is_binary) = if looks_binary {
        (String::new(), true)
    } else {
        match std::str::from_utf8(slice) {
            Ok(text) => (text.to_string(), false),
            Err(_) => (String::new(), true),
        }
    };
    let rel = path
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| relative_path.to_string());
    Ok(BotWorkspaceFileContent {
        relative_path: rel,
        full_path: path.to_string_lossy().into_owned(),
        content,
        size_bytes,
        is_binary,
        truncated,
        modified_at: modified_ms(&meta),
    })
}

pub fn write_workspace_file(agent_id: &str, relative_path: &str, content: &str) -> CResult<BotWorkspaceFileContent> {
    if relative_path.trim().is_empty() {
        return Err(CollabError::invalid("请填写文件路径"));
    }
    if content.len() > MAX_WRITE_BYTES {
        return Err(CollabError::invalid("单次写入内容不能超过 2 MB"));
    }
    let rel = validate_relative_path(relative_path)?;
    if rel.as_os_str().is_empty() || rel.to_string_lossy() == "agent.json" {
        return Err(CollabError::new(codes::FORBIDDEN, "不能直接覆盖内部系统文件 agent.json"));
    }
    let (_, path) = resolve_contained_path(agent_id, relative_path, false)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    }
    crate::wise_paths::write_file_atomic(&path, content)
        .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
    read_workspace_file(agent_id, relative_path)
}

pub fn delete_workspace_file(agent_id: &str, relative_path: &str) -> CResult<()> {
    let rel = validate_relative_path(relative_path)?;
    if rel.as_os_str().is_empty() {
        return Err(CollabError::new(codes::FORBIDDEN, "不能删除智能体工作根目录"));
    }
    if rel.to_string_lossy() == "agent.json" {
        return Err(CollabError::new(codes::FORBIDDEN, "不能删除内部系统文件 agent.json"));
    }
    let (_, path) = resolve_contained_path(agent_id, relative_path, true)?;
    if path.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| CollabError::new(codes::IO_ERROR, format!("删除目录失败：{e}")))?;
    } else {
        fs::remove_file(&path).map_err(|e| CollabError::new(codes::IO_ERROR, format!("删除文件失败：{e}")))?;
    }
    Ok(())
}

pub fn import_file_to_workspace(
    agent_id: &str,
    source_path: &str,
    target_relative_dir: &str,
) -> CResult<BotWorkspaceFileEntry> {
    let src = PathBuf::from(source_path.trim());
    if !src.is_file() {
        return Err(CollabError::not_found("待导入文件", source_path));
    }
    let meta = fs::metadata(&src).map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    if meta.len() > MAX_IMPORT_FILE_BYTES {
        return Err(CollabError::invalid("单个导入文件不能超过 50 MB"));
    }
    let file_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|n| !n.is_empty() && *n != "agent.json")
        .ok_or_else(|| CollabError::invalid("无法识别源文件名"))?;
    let rel_target = if target_relative_dir.trim().is_empty() {
        file_name.to_string()
    } else {
        format!("{}/{}", target_relative_dir.trim().trim_matches('/'), file_name)
    };
    let (root, dest) = resolve_contained_path(agent_id, &rel_target, false)?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    }
    fs::copy(&src, &dest).map_err(|e| CollabError::new(codes::IO_ERROR, format!("导入文件失败：{e}")))?;
    let dest_meta = fs::metadata(&dest).map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    let rel = dest
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or(rel_target);
    let extension = dest
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    Ok(BotWorkspaceFileEntry {
        name: file_name.to_string(),
        relative_path: rel,
        is_dir: false,
        size_bytes: dest_meta.len(),
        modified_at: modified_ms(&dest_meta),
        extension,
    })
}

// ── 3. Bot-Local Skills & Teach Capture ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotLocalSkill {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub skill_md_path: String,
    pub relative_path: String,
    pub content: String,
    pub updated_at: i64,
    pub file_count: usize,
}

pub fn sanitize_skill_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if ch == '-' || ch == '_' || ch.is_whitespace() {
            if !out.is_empty() && !prev_dash {
                out.push('-');
                prev_dash = true;
            }
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        format!("skill-{}", &new_id("s")[2..8])
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn parse_skill_frontmatter(content: &str, fallback_slug: &str) -> (String, String) {
    let mut name = fallback_slug.to_string();
    let mut desc = String::new();
    let trimmed = content.trim_start();
    if let Some(rest) = trimmed.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            let yaml_block = &rest[..end];
            if let Ok(Value::Object(map)) = serde_yaml::from_str::<Value>(yaml_block) {
                if let Some(n) = map.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    name = n.to_string();
                }
                if let Some(d) = map
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    desc = d.to_string();
                }
            }
        }
    }
    (name, desc)
}

pub fn list_bot_local_skills(agent_id: &str) -> CResult<Vec<BotLocalSkill>> {
    let root = workspace_root_path(agent_id)?;
    let skills_dir = root.join("skills");
    if !skills_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    let rd = fs::read_dir(&skills_dir).map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    for entry in rd.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let slug = entry.file_name().to_string_lossy().into_owned();
        let skill_md = dir.join("SKILL.md");
        if !skill_md.is_file() {
            continue;
        }
        let Ok(content) = fs::read_to_string(&skill_md) else { continue };
        let Ok(meta) = fs::metadata(&skill_md) else { continue };
        let (name, description) = parse_skill_frontmatter(&content, &slug);
        let file_count = walkdir::WalkDir::new(&dir)
            .max_depth(3)
            .into_iter()
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_file())
            .count();
        items.push(BotLocalSkill {
            relative_path: format!("skills/{slug}/SKILL.md"),
            skill_md_path: skill_md.to_string_lossy().into_owned(),
            slug,
            name,
            description,
            content,
            updated_at: modified_ms(&meta),
            file_count,
        });
    }
    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.slug.cmp(&b.slug)));
    Ok(items)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveBotLocalSkillInput {
    pub agent_id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub content: String,
}

pub fn save_bot_local_skill(input: &SaveBotLocalSkillInput) -> CResult<BotLocalSkill> {
    if input.content.trim().is_empty() {
        return Err(CollabError::invalid("技能内容不能为空"));
    }
    let slug = sanitize_skill_slug(if input.slug.trim().is_empty() {
        &input.name
    } else {
        &input.slug
    });
    let rel = format!("skills/{slug}/SKILL.md");
    let final_content = if input.content.trim_start().starts_with("---") {
        input.content.clone()
    } else {
        let safe_name = input.name.trim().replace('\n', " ");
        let safe_desc = input.description.trim().replace('\n', " ");
        format!(
            "---\nname: {}\ndescription: {}\n---\n\n{}\n",
            serde_json::to_string(if safe_name.is_empty() { slug.as_str() } else { safe_name.as_str() })?,
            serde_json::to_string(safe_desc.as_str())?,
            input.content.trim()
        )
    };
    write_workspace_file(&input.agent_id, &rel, &final_content)?;
    list_bot_local_skills(&input.agent_id)?
        .into_iter()
        .find(|s| s.slug == slug)
        .ok_or_else(|| CollabError::new(codes::IO_ERROR, "保存技能后无法读取"))
}

pub fn delete_bot_local_skill(agent_id: &str, slug: &str) -> CResult<()> {
    let clean = sanitize_skill_slug(slug);
    let rel = format!("skills/{clean}");
    delete_workspace_file(agent_id, &rel)
}

pub fn export_bot_skill_to_wise_library(agent_id: &str, slug: &str) -> CResult<String> {
    let clean = sanitize_skill_slug(slug);
    let (_, src_md) = resolve_contained_path(agent_id, &format!("skills/{clean}/SKILL.md"), true)?;
    let content = fs::read_to_string(&src_md).map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    let wise_skills = crate::wise_dir()
        .map_err(|e| CollabError::new(codes::IO_ERROR, e))?
        .join("skills")
        .join(&clean);
    fs::create_dir_all(&wise_skills).map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    let dest = wise_skills.join("SKILL.md");
    crate::wise_paths::write_file_atomic(&dest, &content)
        .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
    Ok(dest.to_string_lossy().into_owned())
}

// ── 4. Human-in-the-Loop Bot Approvals ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotApproval {
    pub id: String,
    pub agent_id: String,
    pub thread_id: Option<String>,
    pub requirement_id: Option<String>,
    pub attempt_id: Option<String>,
    pub category: String,
    pub risk_level: String,
    pub title: String,
    pub action_summary: String,
    pub payload: Value,
    pub status: String,
    pub decision_note: String,
    pub decided_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateApprovalInput {
    pub agent_id: String,
    pub thread_id: Option<String>,
    pub requirement_id: Option<String>,
    pub attempt_id: Option<String>,
    pub category: Option<String>,
    pub risk_level: Option<String>,
    pub title: String,
    pub action_summary: String,
    pub payload: Option<Value>,
}

fn map_approval_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<BotApproval> {
    Ok(BotApproval {
        id: r.get(0)?,
        agent_id: r.get(1)?,
        thread_id: r.get(2)?,
        requirement_id: r.get(3)?,
        attempt_id: r.get(4)?,
        category: r.get(5)?,
        risk_level: r.get(6)?,
        title: r.get(7)?,
        action_summary: r.get(8)?,
        payload: parse_value(&r.get::<_, String>(9)?),
        status: r.get(10)?,
        decision_note: r.get(11)?,
        decided_at: r.get(12)?,
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
    })
}

const APPROVAL_COLS: &str = "id, agent_id, thread_id, requirement_id, attempt_id, category, risk_level, title, action_summary, payload_json, status, decision_note, decided_at, created_at, updated_at";

pub fn get_approval(conn: &Connection, approval_id: &str) -> CResult<BotApproval> {
    conn.query_row(
        &format!("SELECT {APPROVAL_COLS} FROM agent_approvals WHERE id = ?1"),
        params![approval_id],
        map_approval_row,
    )
    .optional()?
    .ok_or_else(|| CollabError::not_found("审批请求", approval_id))
}

pub fn create_approval(conn: &Connection, input: &CreateApprovalInput) -> CResult<BotApproval> {
    let title = input.title.trim();
    let summary = input.action_summary.trim();
    if title.is_empty() || summary.is_empty() {
        return Err(CollabError::invalid("审批请求需要标题和操作说明"));
    }
    let _ = agents::get_agent(conn, &input.agent_id)?;
    let risk_level = match input.risk_level.as_deref() {
        Some("low") => "low",
        Some("high") => "high",
        Some("critical") => "critical",
        _ => "medium",
    };
    let category = input
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("general");
    let thread_id = match input.thread_id.as_deref().filter(|s| !s.is_empty()) {
        Some(t) => Some(t.to_string()),
        None => match input.requirement_id.as_deref() {
            Some(req_id) => thread_id_for_requirement(conn, req_id)?,
            None => None,
        },
    };
    let id = new_id("appr");
    let now = now_ms();
    let payload_str = input
        .payload
        .as_ref()
        .map(Value::to_string)
        .unwrap_or_else(|| "{}".to_string());
    conn.execute(
        "INSERT INTO agent_approvals (
            id, agent_id, thread_id, requirement_id, attempt_id, category, risk_level,
            title, action_summary, payload_json, status, decision_note, decided_at, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', '', NULL, ?11, ?11)",
        params![
            id,
            input.agent_id,
            thread_id,
            input.requirement_id,
            input.attempt_id,
            category,
            risk_level,
            truncate_chars(title, 200),
            truncate_chars(summary, 4000),
            payload_str,
            now
        ],
    )?;
    get_approval(conn, &id)
}

pub fn list_approvals(
    conn: &Connection,
    agent_id: Option<&str>,
    status: Option<&str>,
    thread_id: Option<&str>,
) -> CResult<Vec<BotApproval>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {APPROVAL_COLS} FROM agent_approvals
         WHERE (?1 IS NULL OR agent_id = ?1)
           AND (?2 IS NULL OR status = ?2)
           AND (?3 IS NULL OR thread_id = ?3)
         ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
         LIMIT 200"
    ))?;
    let rows = stmt
        .query_map(params![agent_id, status, thread_id], map_approval_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecideApprovalInput {
    pub approval_id: String,
    pub decision: String, // "approved" | "rejected"
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub auto_continue: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecideApprovalResult {
    pub approval: BotApproval,
    pub continued_requirement_id: Option<String>,
}

pub fn decide_approval(
    conn: &Connection,
    input: &DecideApprovalInput,
    repos: &RepoDirectory,
) -> CResult<DecideApprovalResult> {
    tx(conn, |conn| {
        let existing = get_approval(conn, &input.approval_id)?;
        if existing.status != "pending" {
            return Err(CollabError::state(format!("该审批已处理（{}）", existing.status)));
        }
        let next_status = match input.decision.trim() {
            "approved" => "approved",
            "rejected" => "rejected",
            other => return Err(CollabError::invalid(format!("无效审批结论：{other}"))),
        };
        let note = truncate_chars(input.note.trim(), 2000);
        let now = now_ms();
        conn.execute(
            "UPDATE agent_approvals SET status = ?2, decision_note = ?3, decided_at = ?4, updated_at = ?4 WHERE id = ?1",
            params![existing.id, next_status, note, now],
        )?;
        let approval = get_approval(conn, &existing.id)?;
        let mut continued_requirement_id = None;
        if input.auto_continue {
            let profile = agents::get_agent(conn, &approval.agent_id)?;
            if profile.status == "enabled" && profile.active_revision > 0 {
                let status_label = if next_status == "approved" {
                    "已批准"
                } else {
                    "已拒绝"
                };
                let body = if note.is_empty() {
                    format!(
                        "【人工审批结果：{}】「{}」（审批单 {}）\n操作摘要：{}\n{}",
                        status_label,
                        approval.title,
                        approval.id,
                        approval.action_summary,
                        if next_status == "approved" {
                            "请继续执行已获批准的后续操作，并汇报结果。"
                        } else {
                            "请勿执行该敏感操作；如有安全替代方案请说明。"
                        }
                    )
                } else {
                    format!(
                        "【人工审批结果：{}】「{}」（审批单 {}）\n审批备注：{}\n操作摘要：{}\n{}",
                        status_label,
                        approval.title,
                        approval.id,
                        note,
                        approval.action_summary,
                        if next_status == "approved" {
                            "请按审批备注继续执行后续操作，并汇报结果。"
                        } else {
                            "请按审批备注中止或调整方案。"
                        }
                    )
                };
                let matrix = runtime::load_matrix(conn)?;
                let dispatched = requirements::dispatch_to_agent(
                    conn,
                    &DispatchIntentInput {
                        request_id: format!("appr-resume:{}:{}", approval.id, next_status),
                        agent_id: approval.agent_id.clone(),
                        mode: "execute".into(),
                        body,
                        thread_id: approval.thread_id.clone(),
                        ..Default::default()
                    },
                    repos,
                    &matrix,
                )?;
                continued_requirement_id = dispatched.requirement_id;
            }
        }
        Ok(DecideApprovalResult {
            approval,
            continued_requirement_id,
        })
    })
}

// ── 5. Shareable Bot Blueprint Export & Import (Credential-Free) ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintSkillFile {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintRoutine {
    pub name: String,
    pub prompt: String,
    pub trigger_kind: String,
    pub interval_minutes: i64,
    #[serde(default)]
    pub schedule_expr: String,
    #[serde(default)]
    pub event_name: String,
    #[serde(default)]
    pub skill_id: Option<String>,
    #[serde(default = "default_true")]
    pub isolate_thread: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotBlueprint {
    pub schema_version: u32,
    pub kind: String,
    pub exported_at: i64,
    pub name: String,
    pub description: String,
    pub avatar_color: Option<String>,
    pub config: AgentConfig,
    #[serde(default)]
    pub local_skills: Vec<BlueprintSkillFile>,
    #[serde(default)]
    pub routines: Vec<BlueprintRoutine>,
    #[serde(default)]
    pub starter_memories: Vec<String>,
}

pub fn export_bot_blueprint(
    conn: &Connection,
    agent_id: &str,
    include_memories: bool,
) -> CResult<BotBlueprint> {
    let mut profile = agents::get_agent(conn, agent_id)?;
    agents::sync_global_workspace_markdown(agent_id, &mut profile);

    // Strip credentials and machine-specific file paths before export.
    let mut sanitized = profile.draft.clone().without_credentials();
    for mcp in &mut sanitized.mcp_bindings {
        mcp.source_path = None;
    }
    for skill in &mut sanitized.skill_bindings {
        skill.source_path = None;
        skill.repository_ids.clear();
    }
    sanitized.knowledge_refs.clear();
    sanitized.delegation_policy.allowed_executor_agent_ids.clear();

    let local_skills = if profile.draft.scope == "global" {
        list_bot_local_skills(agent_id)?
            .into_iter()
            .map(|s| BlueprintSkillFile {
                slug: s.slug,
                name: s.name,
                description: s.description,
                content: s.content,
            })
            .collect()
    } else {
        Vec::new()
    };

    // Export routines WITHOUT webhook tokens and always imported disabled by default.
    let routines = automations::list(conn)?
        .into_iter()
        .filter(|r| r.agent_id == agent_id)
        .map(|r| BlueprintRoutine {
            name: r.name,
            prompt: r.prompt,
            trigger_kind: r.trigger_kind,
            interval_minutes: r.interval_minutes,
            schedule_expr: r.schedule_expr,
            event_name: r.event_name,
            skill_id: r.skill_id,
            isolate_thread: r.isolate_thread,
        })
        .collect();

    let starter_memories = if include_memories {
        memory::list_memories(conn, agent_id, false)?
            .into_iter()
            .filter(|m| m.scope == "agent" && matches!(m.trust.as_str(), "user" | "verified"))
            .take(50)
            .map(|m| m.content)
            .collect()
    } else {
        Vec::new()
    };

    Ok(BotBlueprint {
        schema_version: 1,
        kind: "wise-bot-blueprint".into(),
        exported_at: now_ms(),
        name: profile.name,
        description: profile.description,
        avatar_color: profile.avatar_color,
        config: sanitized,
        local_skills,
        routines,
        starter_memories,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBotBlueprintInput {
    pub blueprint_json: String,
    pub name_override: Option<String>,
    #[serde(default)]
    pub import_routines: bool,
    #[serde(default)]
    pub import_memories: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBotBlueprintResult {
    pub profile: AgentProfile,
    pub imported_skills: usize,
    pub imported_routines: usize,
    pub imported_memories: usize,
}

pub fn import_bot_blueprint(
    conn: &Connection,
    input: &ImportBotBlueprintInput,
) -> CResult<ImportBotBlueprintResult> {
    let bp: BotBlueprint = serde_json::from_str(&input.blueprint_json)
        .map_err(|e| CollabError::invalid(format!("蓝图 JSON 格式无效：{e}")))?;
    if bp.kind != "wise-bot-blueprint" || bp.schema_version != 1 {
        return Err(CollabError::invalid("不支持的智能体蓝图格式或版本"));
    }
    let name = input
        .name_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(bp.name.trim());
    if name.is_empty() {
        return Err(CollabError::invalid("蓝图缺少智能体名称"));
    }

    let mut clean_config = bp.config.without_credentials().normalized();
    if clean_config.scope != "global" {
        clean_config.scope = "global".into();
    }

    let profile = agents::create_agent(
        conn,
        CreateAgentInput {
            name: name.to_string(),
            description: bp.description,
            avatar_color: bp.avatar_color,
            assistant_id: None,
            default_owner_project_id: None,
            config: Some(clean_config),
        },
    )?;

    let mut imported_skills = 0usize;
    for sk in &bp.local_skills {
        if sk.content.trim().is_empty() {
            continue;
        }
        save_bot_local_skill(&SaveBotLocalSkillInput {
            agent_id: profile.id.clone(),
            slug: sk.slug.clone(),
            name: sk.name.clone(),
            description: sk.description.clone(),
            content: sk.content.clone(),
        })?;
        imported_skills += 1;
    }

    let mut imported_routines = 0usize;
    if input.import_routines {
        for r in &bp.routines {
            let rule = Automation {
                id: String::new(),
                name: r.name.clone(),
                agent_id: profile.id.clone(),
                prompt: r.prompt.clone(),
                trigger_kind: r.trigger_kind.clone(),
                interval_minutes: r.interval_minutes.clamp(1, 525600),
                schedule_expr: r.schedule_expr.clone(),
                event_name: r.event_name.clone(),
                webhook_token: None,
                skill_id: r.skill_id.clone(),
                isolate_thread: r.isolate_thread,
                // Safety: imported routines always start paused until the user reviews & enables them.
                enabled: false,
                next_run_at: 0,
                revision: 0,
                last_run: None,
            };
            if automations::save(conn, &rule).is_ok() {
                imported_routines += 1;
            }
        }
    }

    let mut imported_memories = 0usize;
    if input.import_memories {
        for mem in bp.starter_memories.iter().take(50) {
            if mem.trim().is_empty() {
                continue;
            }
            if memory::add_memory(
                conn,
                AddMemoryInput {
                    agent_id: profile.id.clone(),
                    scope: "agent".into(),
                    content: mem.clone(),
                    trust: Some("user".into()),
                    ..Default::default()
                },
            )
            .is_ok()
            {
                imported_memories += 1;
            }
        }
    }

    let fresh = agents::get_agent(conn, &profile.id)?;
    Ok(ImportBotBlueprintResult {
        profile: fresh,
        imported_skills,
        imported_routines,
        imported_memories,
    })
}

// ── 6. Peer Bot Handoff Activity Feed ──

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotHandoffEntry {
    pub request_id: String,
    pub direction: String, // "outgoing" | "incoming"
    pub peer_agent_id: Option<String>,
    pub peer_agent_name: String,
    pub requirement_id: Option<String>,
    pub content: String,
    pub status: String,
    pub created_at: i64,
}

pub fn list_bot_handoffs(conn: &Connection, agent_id: &str, limit: usize) -> CResult<Vec<BotHandoffEntry>> {
    let lim = limit.clamp(1, 100) as i64;
    let mut stmt = conn.prepare(
        "SELECT i.request_id,
                CASE WHEN i.agent_id = ?1 THEN 'incoming' ELSE 'outgoing' END AS direction,
                CASE WHEN i.agent_id = ?1
                     THEN CASE WHEN i.origin_session_id = 'wise-discussion' THEN i.origin_message_id ELSE t.executor_agent_id END
                     ELSE i.agent_id
                END AS peer_id,
                i.requirement_id,
                i.body,
                COALESCE(r.business_status, 'open') AS status,
                i.created_at
         FROM agent_dispatch_intents i
         LEFT JOIN collab_tasks t ON t.id = i.origin_message_id
         LEFT JOIN collab_requirements r ON r.id = i.requirement_id
         WHERE i.origin_session_id IN ('wise-peer', 'wise-discussion')
           AND (i.agent_id = ?1 OR t.executor_agent_id = ?1 OR (i.origin_session_id = 'wise-discussion' AND i.origin_message_id = ?1))
         ORDER BY i.created_at DESC
         LIMIT ?2",
    )?;
    let rows: Vec<(String, String, Option<String>, Option<String>, String, String, i64)> = stmt
        .query_map(params![agent_id, lim], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut out = Vec::with_capacity(rows.len());
    for (request_id, direction, peer_id, requirement_id, content, status, created_at) in rows {
        let peer_name = match peer_id.as_deref() {
            Some(pid) => agents::get_agent(conn, pid)
                .map(|p| p.name)
                .unwrap_or_else(|_| pid.to_string()),
            None => "未知智能体".to_string(),
        };
        out.push(BotHandoffEntry {
            request_id,
            direction,
            peer_agent_id: peer_id,
            peer_agent_name: peer_name,
            requirement_id,
            content: truncate_chars(&content, 300),
            status,
            created_at,
        });
    }
    Ok(out)
}
