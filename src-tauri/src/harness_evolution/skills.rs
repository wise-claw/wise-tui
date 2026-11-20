//! 技能草稿库与跨引擎 Level-1 技能目录：
//! 真理来源始终是磁盘 `SKILL.md` 目录；草稿隔离在 `~/.wise/skills-drafts/`，审阅批准后再安装到 `<repo>/.claude/skills/`。

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::claude_commands::project_skills::parse_skill_md_frontmatter_description;
use crate::claude_commands::validate_claude_skill_name;
use crate::project_relative_files::write_project_relative_file_blocking;
use crate::wise_paths::write_file_atomic;

use super::{
    append_audit_log, estimate_tokens, new_id, normalize_repo_path, now_ms, sha256_hex,
    wise_skills_drafts_dir, wise_skills_snapshots_dir,
};

pub const MAX_SKILL_BODY_TOKENS: i64 = 2000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSkillDraft {
    pub id: String,
    pub repository_path: String,
    pub skill_id: String,
    pub name: String,
    pub description: String,
    pub action: String,
    pub draft_path: String,
    pub target_rel_path: String,
    pub rationale: String,
    pub source_session_id: Option<String>,
    pub source_engine: Option<String>,
    pub status: String,
    pub snapshot_path: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateSkillDraftInput {
    pub repository_path: String,
    pub skill_id: String,
    pub name: Option<String>,
    pub description: String,
    pub body_markdown: String,
    pub action: Option<String>,
    pub rationale: Option<String>,
    pub source_session_id: Option<String>,
    pub source_engine: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDraftPreview {
    pub draft: HarnessSkillDraft,
    pub draft_content: String,
    pub installed_content: Option<String>,
    pub estimated_tokens: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSkillCatalogEntry {
    pub skill_id: String,
    pub description: String,
    pub relative_path: String,
}

const COLS: &str = "id, repository_path, skill_id, name, description, action, draft_path,
    target_rel_path, rationale, source_session_id, source_engine, status, snapshot_path,
    created_at, updated_at";

fn map_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<HarnessSkillDraft> {
    Ok(HarnessSkillDraft {
        id: r.get(0)?,
        repository_path: r.get(1)?,
        skill_id: r.get(2)?,
        name: r.get(3)?,
        description: r.get(4)?,
        action: r.get(5)?,
        draft_path: r.get(6)?,
        target_rel_path: r.get(7)?,
        rationale: r.get(8)?,
        source_session_id: r.get(9)?,
        source_engine: r.get(10)?,
        status: r.get(11)?,
        snapshot_path: r.get(12)?,
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
    })
}

fn normalize_action(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim) {
        Some("refine") => "refine",
        Some("retire") => "retire",
        _ => "create",
    }
}

fn yaml_quote_scalar(s: &str) -> String {
    let escaped = s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', " ");
    format!("\"{escaped}\"")
}

pub(crate) fn render_skill_md(name: &str, description: &str, body_markdown: &str) -> String {
    let trimmed_body = body_markdown.trim();
    // 若调用方已包含 frontmatter，直接规范化保留
    if trimmed_body.starts_with("---\n") || trimmed_body.starts_with("---\r\n") {
        return format!("{trimmed_body}\n");
    }
    format!(
        "---\nname: {}\ndescription: {}\n---\n\n{}\n",
        yaml_quote_scalar(name.trim()),
        yaml_quote_scalar(description.trim()),
        trimmed_body
    )
}

pub(crate) fn get_skill_draft(conn: &Connection, id: &str) -> Result<HarnessSkillDraft, String> {
    conn.query_row(
        &format!("SELECT {COLS} FROM harness_skill_drafts WHERE id = ?1"),
        params![id],
        map_row,
    )
    .optional()
    .map_err(|e| format!("查询技能草稿失败: {e}"))?
    .ok_or_else(|| format!("技能草稿不存在: {id}"))
}

pub(crate) fn create_skill_draft(
    conn: &Connection,
    input: CreateSkillDraftInput,
) -> Result<HarnessSkillDraft, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let skill_id = input.skill_id.trim().to_string();
    validate_claude_skill_name(&skill_id)?;

    let description = input.description.trim();
    if description.is_empty() {
        return Err("技能 description 不能为空（需说明做什么与何时触发）".to_string());
    }
    let body = input.body_markdown.trim();
    if body.is_empty() {
        return Err("技能正文不能为空".to_string());
    }
    let body_tokens = estimate_tokens(body);
    if body_tokens > MAX_SKILL_BODY_TOKENS {
        return Err(format!(
            "技能正文估算约 {body_tokens} tokens，超过上限 {MAX_SKILL_BODY_TOKENS}，请精简或拆至 reference/scripts"
        ));
    }

    let name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&skill_id)
        .to_string();
    let action = normalize_action(input.action.as_deref());
    let rationale = input.rationale.unwrap_or_default().trim().to_string();
    let full_markdown = render_skill_md(&name, description, body);

    let draft_file = wise_skills_drafts_dir(&repo)?
        .join(&skill_id)
        .join("SKILL.md");
    write_file_atomic(&draft_file, &full_markdown)
        .map_err(|e| format!("写入技能草稿文件失败: {e}"))?;

    let target_rel_path = format!(".claude/skills/{skill_id}/SKILL.md");
    let draft_path_str = draft_file.to_string_lossy().to_string();
    let now = now_ms();

    // 若同仓库同 skill_id 已有 pending 草稿，就地更新而非重复堆积
    let existing_id: Option<String> = conn
        .query_row(
            "SELECT id FROM harness_skill_drafts
             WHERE repository_path = ?1 AND skill_id = ?2 AND status = 'pending'
             ORDER BY updated_at DESC LIMIT 1",
            params![repo, skill_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("检查已有技能草稿失败: {e}"))?;

    let id = if let Some(existing) = existing_id {
        conn.execute(
            "UPDATE harness_skill_drafts
             SET name = ?1, description = ?2, action = ?3, draft_path = ?4,
                 target_rel_path = ?5, rationale = ?6, source_session_id = ?7,
                 source_engine = ?8, updated_at = ?9
             WHERE id = ?10",
            params![
                name,
                description,
                action,
                draft_path_str,
                target_rel_path,
                rationale,
                input.source_session_id,
                input.source_engine,
                now,
                existing
            ],
        )
        .map_err(|e| format!("更新技能草稿索引失败: {e}"))?;
        existing
    } else {
        let new_draft_id = new_id("hskill");
        conn.execute(
            "INSERT INTO harness_skill_drafts (
                id, repository_path, skill_id, name, description, action, draft_path,
                target_rel_path, rationale, source_session_id, source_engine, status,
                snapshot_path, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', NULL, ?12, ?12)",
            params![
                new_draft_id,
                repo,
                skill_id,
                name,
                description,
                action,
                draft_path_str,
                target_rel_path,
                rationale,
                input.source_session_id,
                input.source_engine,
                now
            ],
        )
        .map_err(|e| format!("写入技能草稿索引失败: {e}"))?;
        new_draft_id
    };

    let saved = get_skill_draft(conn, &id)?;
    append_audit_log(
        conn,
        &repo,
        "skill_draft_created",
        Some("skill"),
        Some(&saved.id),
        &format!("沉淀技能草稿「{}」（{}）", saved.skill_id, saved.action),
        &json!({ "skillId": saved.skill_id, "action": saved.action, "sourceSessionId": saved.source_session_id }),
    )?;
    Ok(saved)
}

pub(crate) fn list_skill_drafts(
    conn: &Connection,
    repository_path: &str,
    status_filter: Option<&str>,
    limit: i64,
) -> Result<Vec<HarnessSkillDraft>, String> {
    let repo = normalize_repo_path(repository_path);
    let safe_limit = limit.clamp(1, 200);
    let status = status_filter.map(str::trim).filter(|s| !s.is_empty() && *s != "all");

    let mut sql = format!("SELECT {COLS} FROM harness_skill_drafts WHERE repository_path = ?1");
    if status.is_some() {
        sql.push_str(" AND status = ?2");
    }
    sql.push_str(" ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'installed' THEN 1 ELSE 2 END, updated_at DESC LIMIT ");
    sql.push_str(&safe_limit.to_string());

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询技能草稿列表失败: {e}"))?;
    let rows = if let Some(st) = status {
        stmt.query_map(params![repo, st], map_row)
    } else {
        stmt.query_map(params![repo], map_row)
    }
    .map_err(|e| format!("读取技能草稿列表失败: {e}"))?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| format!("映射技能草稿列表失败: {e}"))?;
    Ok(rows)
}

pub(crate) fn preview_skill_draft(
    conn: &Connection,
    id: &str,
) -> Result<SkillDraftPreview, String> {
    let draft = get_skill_draft(conn, id)?;
    let draft_content = fs::read_to_string(&draft.draft_path)
        .map_err(|e| format!("读取技能草稿文件失败: {e}"))?;
    let installed_path = Path::new(&draft.repository_path).join(&draft.target_rel_path);
    let installed_content = if installed_path.is_file() {
        fs::read_to_string(&installed_path).ok()
    } else {
        None
    };
    let tokens = estimate_tokens(&draft_content);
    Ok(SkillDraftPreview {
        draft,
        draft_content,
        installed_content,
        estimated_tokens: tokens,
    })
}

pub(crate) fn install_skill_draft(
    conn: &Connection,
    id: &str,
    override_content: Option<String>,
) -> Result<HarnessSkillDraft, String> {
    let draft = get_skill_draft(conn, id)?;
    validate_claude_skill_name(&draft.skill_id)?;

    let content = match override_content {
        Some(text) if !text.trim().is_empty() => {
            let tokens = estimate_tokens(&text);
            if tokens > MAX_SKILL_BODY_TOKENS + 200 {
                return Err(format!("技能内容过大（约 {tokens} tokens）"));
            }
            write_file_atomic(Path::new(&draft.draft_path), &text)?;
            text
        }
        _ => fs::read_to_string(&draft.draft_path)
            .map_err(|e| format!("读取技能草稿文件失败: {e}"))?,
    };

    let installed_path = Path::new(&draft.repository_path).join(&draft.target_rel_path);
    let mut snapshot_path_str: Option<String> = None;
    if installed_path.is_file() {
        if let Ok(prev) = fs::read_to_string(&installed_path) {
            let sha = sha256_hex(&prev).chars().take(12).collect::<String>();
            let snap_file = wise_skills_snapshots_dir(&draft.repository_path)?
                .join(&draft.skill_id)
                .join(format!("{sha}.SKILL.md"));
            write_file_atomic(&snap_file, &prev)?;
            snapshot_path_str = Some(snap_file.to_string_lossy().to_string());
        }
    }

    if draft.action == "retire" {
        if installed_path.is_file() {
            fs::remove_file(&installed_path)
                .map_err(|e| format!("归档移除技能文件失败: {e}"))?;
        }
    } else {
        write_project_relative_file_blocking(
            draft.repository_path.clone(),
            draft.target_rel_path.clone(),
            content,
        )?;
    }

    let now = now_ms();
    conn.execute(
        "UPDATE harness_skill_drafts SET status = 'installed', snapshot_path = ?1, updated_at = ?2 WHERE id = ?3",
        params![snapshot_path_str, now, draft.id],
    )
    .map_err(|e| format!("更新技能草稿安装状态失败: {e}"))?;

    let updated = get_skill_draft(conn, &draft.id)?;
    append_audit_log(
        conn,
        &updated.repository_path,
        "skill_draft_installed",
        Some("skill"),
        Some(&updated.id),
        &format!("批准安装技能「{}」到 {}", updated.skill_id, updated.target_rel_path),
        &json!({ "skillId": updated.skill_id, "snapshotPath": updated.snapshot_path }),
    )?;
    Ok(updated)
}

pub(crate) fn reject_skill_draft(conn: &Connection, id: &str) -> Result<HarnessSkillDraft, String> {
    let draft = get_skill_draft(conn, id)?;
    let now = now_ms();
    conn.execute(
        "UPDATE harness_skill_drafts SET status = 'rejected', updated_at = ?1 WHERE id = ?2",
        params![now, draft.id],
    )
    .map_err(|e| format!("拒绝技能草稿失败: {e}"))?;
    let updated = get_skill_draft(conn, &draft.id)?;
    append_audit_log(
        conn,
        &updated.repository_path,
        "skill_draft_rejected",
        Some("skill"),
        Some(&updated.id),
        &format!("忽略技能草稿「{}」", updated.skill_id),
        &json!({ "skillId": updated.skill_id }),
    )?;
    Ok(updated)
}

pub(crate) fn rollback_skill_draft(conn: &Connection, id: &str) -> Result<HarnessSkillDraft, String> {
    let draft = get_skill_draft(conn, id)?;
    if draft.status != "installed" {
        return Err("仅已安装的技能草稿支持回滚".to_string());
    }
    let installed_path = Path::new(&draft.repository_path).join(&draft.target_rel_path);
    if let Some(snap) = &draft.snapshot_path {
        let prev = fs::read_to_string(snap).map_err(|e| format!("读取技能快照失败: {e}"))?;
        write_project_relative_file_blocking(
            draft.repository_path.clone(),
            draft.target_rel_path.clone(),
            prev,
        )?;
    } else if installed_path.is_file() {
        fs::remove_file(&installed_path).map_err(|e| format!("回滚移除技能文件失败: {e}"))?;
    }

    let now = now_ms();
    conn.execute(
        "UPDATE harness_skill_drafts SET status = 'rolled_back', updated_at = ?1 WHERE id = ?2",
        params![now, draft.id],
    )
    .map_err(|e| format!("更新技能回滚状态失败: {e}"))?;

    let updated = get_skill_draft(conn, &draft.id)?;
    append_audit_log(
        conn,
        &updated.repository_path,
        "skill_draft_rolled_back",
        Some("skill"),
        Some(&updated.id),
        &format!("回滚技能「{}」安装", updated.skill_id),
        &json!({ "skillId": updated.skill_id }),
    )?;
    Ok(updated)
}

/// 扫描仓库内已安装的 `.claude/skills/*/SKILL.md`（及 `.agents/skills`），产出 Level-1 目录供非 Claude 引擎按需发现。
pub(crate) fn list_repo_skills_catalog(repository_path: &str) -> Result<Vec<RepoSkillCatalogEntry>, String> {
    let repo = normalize_repo_path(repository_path);
    if repo.is_empty() {
        return Ok(Vec::new());
    }
    let repo_dir = PathBuf::from(&repo);
    if !repo_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for root_rel in [".claude/skills", ".agents/skills"] {
        let dir = repo_dir.join(root_rel);
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        for item in read_dir.flatten() {
            let path = item.path();
            if !path.is_dir() {
                continue;
            }
            let Some(skill_id) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else {
                continue;
            };
            if skill_id.starts_with('.') || !seen.insert(skill_id.clone()) {
                continue;
            }
            let skill_md = path.join("SKILL.md");
            if !skill_md.is_file() {
                continue;
            }
            let Ok(text) = fs::read_to_string(&skill_md) else {
                continue;
            };
            let description = parse_skill_md_frontmatter_description(&text)
                .unwrap_or_else(|| format!("仓库技能 {skill_id}"));
            entries.push(RepoSkillCatalogEntry {
                skill_id: skill_id.clone(),
                description,
                relative_path: format!("{root_rel}/{skill_id}/SKILL.md"),
            });
        }
    }

    entries.sort_by(|a, b| a.skill_id.cmp(&b.skill_id));
    Ok(entries)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSkillMetric {
    pub repository_path: String,
    pub skill_id: String,
    pub description: Option<String>,
    pub relative_path: Option<String>,
    pub installed: bool,
    pub catalog_injected_count: i64,
    pub actual_loaded_count: i64,
    pub hard_pass_count: i64,
    pub hard_fail_count: i64,
    pub selection_rate: f64,
    pub hard_pass_rate: Option<f64>,
    pub last_loaded_at: Option<i64>,
    pub lifecycle_status: String,
    pub updated_at: i64,
}

fn compute_skill_lifecycle_status(
    current_status: &str,
    injected: i64,
    loaded: i64,
    hard_pass: i64,
    hard_fail: i64,
) -> String {
    if current_status == "retired" {
        return "retired".to_string();
    }
    let hard_total = hard_pass + hard_fail;
    if loaded >= 3 && hard_total >= 3 && (hard_fail as f64) / (hard_total as f64) >= 0.5 {
        return "retire_suggested".to_string();
    }
    if injected >= 10 && (loaded as f64) / (injected as f64) < 0.05 {
        return "refine_suggested".to_string();
    }
    "active".to_string()
}

/// 结算单个技能在本次会话中的注入、实际加载与硬验证通过/失败指标。
pub(crate) fn record_skill_attribution_outcome(
    conn: &Connection,
    repository_path: &str,
    skill_id: &str,
    was_injected: bool,
    was_loaded: bool,
    outcome: &str,
    evidence_source: &str,
) -> Result<(), String> {
    let repo = normalize_repo_path(repository_path);
    let sid = skill_id.trim();
    if repo.is_empty() || sid.is_empty() {
        return Ok(());
    }
    let now = now_ms();
    let existing: Option<(i64, i64, i64, i64, Option<i64>, String)> = conn
        .query_row(
            "SELECT catalog_injected_count, actual_loaded_count, hard_pass_count, hard_fail_count,
                    last_loaded_at, lifecycle_status
             FROM harness_skill_metrics
             WHERE repository_path = ?1 AND skill_id = ?2",
            params![repo, sid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(|e| format!("查询技能指标失败: {e}"))?;

    let (cur_inj, cur_load, cur_pass, cur_fail, cur_last_load, cur_status) = existing
        .unwrap_or((0, 0, 0, 0, None, "active".to_string()));

    let next_inj = cur_inj + i64::from(was_injected);
    let next_load = cur_load + i64::from(was_loaded);
    let is_hard = evidence_source == "hard_gate";
    let next_pass = cur_pass + i64::from(is_hard && was_loaded && outcome == "helpful");
    let next_fail = cur_fail + i64::from(is_hard && was_loaded && outcome == "harmful");
    let next_last_load = if was_loaded { Some(now) } else { cur_last_load };
    let next_status =
        compute_skill_lifecycle_status(&cur_status, next_inj, next_load, next_pass, next_fail);

    conn.execute(
        "INSERT INTO harness_skill_metrics (
            repository_path, skill_id, catalog_injected_count, actual_loaded_count,
            hard_pass_count, hard_fail_count, last_loaded_at, lifecycle_status, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(repository_path, skill_id) DO UPDATE SET
            catalog_injected_count = excluded.catalog_injected_count,
            actual_loaded_count = excluded.actual_loaded_count,
            hard_pass_count = excluded.hard_pass_count,
            hard_fail_count = excluded.hard_fail_count,
            last_loaded_at = excluded.last_loaded_at,
            lifecycle_status = excluded.lifecycle_status,
            updated_at = excluded.updated_at",
        params![
            repo,
            sid,
            next_inj,
            next_load,
            next_pass,
            next_fail,
            next_last_load,
            next_status,
            now
        ],
    )
    .map_err(|e| format!("更新技能指标失败: {e}"))?;
    Ok(())
}

/// 合并 SQLite 技能指标与磁盘已安装技能目录，返回完整的仓库技能遥测列表。
pub(crate) fn list_skill_metrics(
    conn: &Connection,
    repository_path: &str,
) -> Result<Vec<HarnessSkillMetric>, String> {
    let repo = normalize_repo_path(repository_path);
    if repo.is_empty() {
        return Ok(Vec::new());
    }
    let catalog = list_repo_skills_catalog(&repo).unwrap_or_default();
    let mut catalog_map: std::collections::HashMap<String, RepoSkillCatalogEntry> =
        catalog.into_iter().map(|e| (e.skill_id.clone(), e)).collect();

    let mut stmt = conn
        .prepare(
            "SELECT skill_id, catalog_injected_count, actual_loaded_count,
                    hard_pass_count, hard_fail_count, last_loaded_at, lifecycle_status, updated_at
             FROM harness_skill_metrics
             WHERE repository_path = ?1
             ORDER BY updated_at DESC",
        )
        .map_err(|e| format!("查询技能指标列表失败: {e}"))?;

    let mut out: Vec<HarnessSkillMetric> = Vec::new();
    let rows = stmt
        .query_map(params![repo], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, Option<i64>>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, i64>(7)?,
            ))
        })
        .map_err(|e| format!("读取技能指标列表失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射技能指标列表失败: {e}"))?;

    for (skill_id, inj, load, pass, fail, last_loaded_at, status, updated_at) in rows {
        let cat = catalog_map.remove(&skill_id);
        let selection_rate = if inj > 0 {
            (load as f64) / (inj as f64)
        } else {
            0.0
        };
        let hard_total = pass + fail;
        let hard_pass_rate = if hard_total > 0 {
            Some((pass as f64) / (hard_total as f64))
        } else {
            None
        };
        out.push(HarnessSkillMetric {
            repository_path: repo.clone(),
            skill_id,
            description: cat.as_ref().map(|c| c.description.clone()),
            relative_path: cat.as_ref().map(|c| c.relative_path.clone()),
            installed: cat.is_some(),
            catalog_injected_count: inj,
            actual_loaded_count: load,
            hard_pass_count: pass,
            hard_fail_count: fail,
            selection_rate,
            hard_pass_rate,
            last_loaded_at,
            lifecycle_status: status,
            updated_at,
        });
    }

    for (_, cat) in catalog_map {
        out.push(HarnessSkillMetric {
            repository_path: repo.clone(),
            skill_id: cat.skill_id,
            description: Some(cat.description),
            relative_path: Some(cat.relative_path),
            installed: true,
            catalog_injected_count: 0,
            actual_loaded_count: 0,
            hard_pass_count: 0,
            hard_fail_count: 0,
            selection_rate: 0.0,
            hard_pass_rate: None,
            last_loaded_at: None,
            lifecycle_status: "active".to_string(),
            updated_at: 0,
        });
    }

    out.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "retire_suggested" => 0,
            "refine_suggested" => 1,
            "active" => 2,
            _ => 3,
        };
        rank(&a.lifecycle_status)
            .cmp(&rank(&b.lifecycle_status))
            .then_with(|| a.skill_id.cmp(&b.skill_id))
    });
    Ok(out)
}

/// 将已安装仓库技能安全退役：保存快照 + 归档草稿副本 + 移除生效 SKILL.md + 标记 retired。
pub(crate) fn retire_installed_skill(
    conn: &Connection,
    repository_path: &str,
    skill_id: &str,
) -> Result<HarnessSkillDraft, String> {
    let repo = normalize_repo_path(repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let sid = skill_id.trim().to_string();
    validate_claude_skill_name(&sid)?;

    let mut found_rel: Option<String> = None;
    for root_rel in [".claude/skills", ".agents/skills"] {
        let candidate_rel = format!("{root_rel}/{sid}/SKILL.md");
        if Path::new(&repo).join(&candidate_rel).is_file() {
            found_rel = Some(candidate_rel);
            break;
        }
    }
    let target_rel_path = found_rel.ok_or_else(|| format!("仓库中未找到已安装技能: {sid}"))?;
    let live_path = Path::new(&repo).join(&target_rel_path);
    let content = fs::read_to_string(&live_path)
        .map_err(|e| format!("读取待退役技能文件失败: {e}"))?;
    let description = parse_skill_md_frontmatter_description(&content)
        .unwrap_or_else(|| format!("已退役技能 {sid}"));

    let sha = sha256_hex(&content).chars().take(12).collect::<String>();
    let snap_file = wise_skills_snapshots_dir(&repo)?
        .join(&sid)
        .join(format!("retire_{sha}.SKILL.md"));
    write_file_atomic(&snap_file, &content)?;

    let draft_file = wise_skills_drafts_dir(&repo)?
        .join(&sid)
        .join("SKILL.md");
    write_file_atomic(&draft_file, &content)?;

    fs::remove_file(&live_path).map_err(|e| format!("移除已退役技能文件失败: {e}"))?;

    let now = now_ms();
    let draft_id = new_id("hskill");
    let draft_path_str = draft_file.to_string_lossy().to_string();
    let snap_path_str = snap_file.to_string_lossy().to_string();

    conn.execute(
        "INSERT INTO harness_skill_drafts (
            id, repository_path, skill_id, name, description, action, draft_path,
            target_rel_path, rationale, source_session_id, source_engine, status,
            snapshot_path, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, 'retire', ?6, ?7, '人工或遥测触发技能退役归档', NULL, NULL, 'archived', ?8, ?9, ?9)",
        params![
            draft_id,
            repo,
            sid,
            sid,
            description,
            draft_path_str,
            target_rel_path,
            snap_path_str,
            now
        ],
    )
    .map_err(|e| format!("写入技能退役草稿记录失败: {e}"))?;

    conn.execute(
        "INSERT INTO harness_skill_metrics (
            repository_path, skill_id, lifecycle_status, updated_at
         ) VALUES (?1, ?2, 'retired', ?3)
         ON CONFLICT(repository_path, skill_id) DO UPDATE SET
            lifecycle_status = 'retired',
            updated_at = excluded.updated_at",
        params![repo, sid, now],
    )
    .map_err(|e| format!("更新技能退役状态失败: {e}"))?;

    append_audit_log(
        conn,
        &repo,
        "skill_retired",
        Some("skill"),
        Some(&draft_id),
        &format!("已退役技能「{sid}」并归档快照"),
        &json!({ "skillId": sid, "snapshotPath": snap_path_str }),
    )?;

    get_skill_draft(conn, &draft_id)
}
