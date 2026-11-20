//! 仓库经验记忆库：策略 / 避坑 / 事实 / 验证命令的单写者 CRUD、去重合并、路径+词元 Top-K 检索与晋升衰减。

use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    append_audit_log, estimate_tokens, extract_search_tokens, new_id, normalize_rel_path_list,
    normalize_repo_path, now_ms, parse_string_vec_json, parse_value_json, sha256_hex,
};

pub const DEFAULT_RETRIEVE_TOP_K: usize = 3;
pub const MAX_RETRIEVE_TOP_K: usize = 5;
pub const DEFAULT_RETRIEVE_TOKEN_BUDGET: i64 = 600;
pub const PROMOTE_VERIFIED_MIN_HELPFUL: i64 = 3;
pub const DECAY_ARCHIVE_MIN_HARMFUL: i64 = 2;
pub const STALE_ARCHIVE_DAYS: i64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExperienceMemory {
    pub id: String,
    pub scope: String,
    pub scope_key: String,
    pub kind: String,
    pub outcome: String,
    pub title: String,
    pub description: String,
    pub content: String,
    pub related_paths: Vec<String>,
    pub tags: Vec<String>,
    pub evidence: Value,
    pub source_session_id: Option<String>,
    pub source_engine: Option<String>,
    pub source_attempt_id: Option<String>,
    pub trust: String,
    pub revision: i64,
    pub dedupe_key: String,
    pub helpful_count: i64,
    pub harmful_count: i64,
    pub hit_count: i64,
    pub last_hit_at: Option<i64>,
    pub promoted_rule_proposal_id: Option<String>,
    pub expires_at: Option<i64>,
    pub deleted_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateExperienceCandidateInput {
    pub scope: Option<String>,
    pub repository_path: String,
    pub kind: String,
    pub outcome: Option<String>,
    pub title: String,
    pub description: String,
    pub content: String,
    pub related_paths: Vec<String>,
    pub tags: Vec<String>,
    pub evidence: Option<Value>,
    pub source_session_id: Option<String>,
    pub source_engine: Option<String>,
    pub source_attempt_id: Option<String>,
    pub trust: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateExperienceInput {
    pub id: String,
    pub expected_revision: i64,
    pub title: Option<String>,
    pub description: Option<String>,
    pub content: Option<String>,
    pub kind: Option<String>,
    pub related_paths: Option<Vec<String>>,
    pub tags: Option<Vec<String>>,
    pub trust: Option<String>,
    pub change_note: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RetrieveExperiencesInput {
    pub repository_path: String,
    pub query: String,
    pub touched_paths: Vec<String>,
    pub top_k: Option<usize>,
    pub max_tokens: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrievedExperience {
    pub memory: ExperienceMemory,
    pub score: f64,
    pub matched_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidateResult {
    pub memory: ExperienceMemory,
    pub action: String, // "created" | "merged"
}

const COLS: &str = "id, scope, scope_key, kind, outcome, title, description, content,
    related_paths_json, tags_json, evidence_json, source_session_id, source_engine, source_attempt_id,
    trust, revision, dedupe_key, helpful_count, harmful_count, hit_count, last_hit_at,
    promoted_rule_proposal_id, expires_at, deleted_at, created_at, updated_at";

fn map_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ExperienceMemory> {
    Ok(ExperienceMemory {
        id: r.get(0)?,
        scope: r.get(1)?,
        scope_key: r.get(2)?,
        kind: r.get(3)?,
        outcome: r.get(4)?,
        title: r.get(5)?,
        description: r.get(6)?,
        content: r.get(7)?,
        related_paths: parse_string_vec_json(&r.get::<_, String>(8)?),
        tags: parse_string_vec_json(&r.get::<_, String>(9)?),
        evidence: parse_value_json(&r.get::<_, String>(10)?),
        source_session_id: r.get(11)?,
        source_engine: r.get(12)?,
        source_attempt_id: r.get(13)?,
        trust: r.get(14)?,
        revision: r.get(15)?,
        dedupe_key: r.get(16)?,
        helpful_count: r.get(17)?,
        harmful_count: r.get(18)?,
        hit_count: r.get(19)?,
        last_hit_at: r.get(20)?,
        promoted_rule_proposal_id: r.get(21)?,
        expires_at: r.get(22)?,
        deleted_at: r.get(23)?,
        created_at: r.get(24)?,
        updated_at: r.get(25)?,
    })
}

fn normalize_scope(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim) {
        Some("project") => "project",
        Some("global") => "global",
        _ => "repository",
    }
}

fn normalize_kind(raw: &str) -> Result<&'static str, String> {
    match raw.trim() {
        "strategy" => Ok("strategy"),
        "pitfall" => Ok("pitfall"),
        "fact" => Ok("fact"),
        "verification_cmd" => Ok("verification_cmd"),
        other => Err(format!("不支持的经验类型: {other}")),
    }
}

fn normalize_outcome(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim) {
        Some("success") => "success",
        Some("failure") => "failure",
        Some("user_correction") => "user_correction",
        _ => "unknown",
    }
}

fn normalize_trust(raw: Option<&str>) -> Result<&'static str, String> {
    match raw.map(str::trim) {
        None | Some("") | Some("candidate") => Ok("candidate"),
        Some("approved") => Ok("approved"),
        Some("verified") => Ok("verified"),
        Some("archived") => Ok("archived"),
        Some(other) => Err(format!("不支持的信任等级: {other}")),
    }
}

fn compute_dedupe_key(scope: &str, scope_key: &str, kind: &str, title: &str) -> String {
    let norm_title: String = title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    sha256_hex(&format!("{scope}|{scope_key}|{kind}|{norm_title}"))
}

fn insert_revision(
    conn: &Connection,
    memory_id: &str,
    revision: i64,
    title: &str,
    description: &str,
    content: &str,
    trust: &str,
    change_note: Option<&str>,
    created_at: i64,
) -> Result<(), String> {
    let rev_id = new_id("emrev");
    conn.execute(
        "INSERT INTO experience_memory_revisions
         (id, memory_id, revision, title, description, content, trust, change_note, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            rev_id,
            memory_id,
            revision,
            title,
            description,
            content,
            trust,
            change_note,
            created_at
        ],
    )
    .map_err(|e| format!("写入经验修订历史失败: {e}"))?;
    Ok(())
}

pub(crate) fn get_experience(conn: &Connection, id: &str) -> Result<ExperienceMemory, String> {
    conn.query_row(
        &format!("SELECT {COLS} FROM experience_memories WHERE id = ?1"),
        params![id],
        map_row,
    )
    .optional()
    .map_err(|e| format!("读取经验记忆失败: {e}"))?
    .ok_or_else(|| format!("经验记忆不存在: {id}"))
}

fn token_jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.intersection(b).count() as f64;
    let union = a.union(b).count() as f64;
    if union == 0.0 {
        0.0
    } else {
        inter / union
    }
}

fn find_similar_existing(
    conn: &Connection,
    scope: &str,
    scope_key: &str,
    kind: &str,
    dedupe_key: &str,
    title: &str,
    content: &str,
) -> Result<Option<ExperienceMemory>, String> {
    // 1. 精确 dedupe_key 命中
    let exact = conn
        .query_row(
            &format!(
                "SELECT {COLS} FROM experience_memories
                 WHERE scope = ?1 AND scope_key = ?2 AND dedupe_key = ?3 AND deleted_at IS NULL
                 ORDER BY updated_at DESC LIMIT 1"
            ),
            params![scope, scope_key, dedupe_key],
            map_row,
        )
        .optional()
        .map_err(|e| format!("查询重复经验失败: {e}"))?;
    if exact.is_some() {
        return Ok(exact);
    }

    // 2. 同 scope + kind 标题/内容高相似去重（Jaccard >= 0.72）
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLS} FROM experience_memories
             WHERE scope = ?1 AND scope_key = ?2 AND kind = ?3 AND deleted_at IS NULL AND trust != 'archived'
             ORDER BY updated_at DESC LIMIT 100"
        ))
        .map_err(|e| format!("查询候选去重池失败: {e}"))?;
    let rows = stmt
        .query_map(params![scope, scope_key, kind], map_row)
        .map_err(|e| format!("读取去重池失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射去重池失败: {e}"))?;

    let incoming_tokens = extract_search_tokens(&format!("{title} {content}"));
    for existing in rows {
        let existing_tokens = extract_search_tokens(&format!("{} {}", existing.title, existing.content));
        if token_jaccard(&incoming_tokens, &existing_tokens) >= 0.72 {
            return Ok(Some(existing));
        }
    }
    Ok(None)
}

pub(crate) fn create_or_consolidate_experience(
    conn: &Connection,
    input: CreateExperienceCandidateInput,
) -> Result<ConsolidateResult, String> {
    let scope = normalize_scope(input.scope.as_deref());
    let repo_norm = normalize_repo_path(&input.repository_path);
    if scope != "global" && repo_norm.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let scope_key = if scope == "global" {
        "global".to_string()
    } else {
        repo_norm.clone()
    };
    let kind = normalize_kind(&input.kind)?;
    let outcome = normalize_outcome(input.outcome.as_deref());
    let trust = normalize_trust(input.trust.as_deref())?;

    let title = input.title.trim();
    let description = input.description.trim();
    let content = input.content.trim();
    if title.is_empty() || content.is_empty() {
        return Err("经验标题和正文均不能为空".to_string());
    }
    if title.chars().count() > 200 {
        return Err("经验标题不能超过 200 字".to_string());
    }
    if content.chars().count() > 2000 {
        return Err("单条经验正文不能超过 2000 字".to_string());
    }
    let effective_desc = if description.is_empty() {
        title
    } else {
        description
    };

    let related_paths = normalize_rel_path_list(&input.related_paths);
    let tags: Vec<String> = input
        .tags
        .iter()
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty())
        .take(10)
        .collect();
    let dedupe_key = compute_dedupe_key(scope, &scope_key, kind, title);
    let now = now_ms();

    if let Some(existing) =
        find_similar_existing(conn, scope, &scope_key, kind, &dedupe_key, title, content)?
    {
        let mut merged_paths = existing.related_paths.clone();
        for p in &related_paths {
            if !merged_paths.contains(p) {
                merged_paths.push(p.clone());
            }
        }
        let mut merged_tags = existing.tags.clone();
        for t in &tags {
            if !merged_tags.contains(t) {
                merged_tags.push(t.clone());
            }
        }
        let next_rev = existing.revision + 1;
        // 合并时保留更丰富的正文，保留更高的信任状态（不把已 approved/verified 降级回 candidate）
        let next_content = if content.chars().count() > existing.content.chars().count() {
            content
        } else {
            existing.content.as_str()
        };
        let next_desc = if effective_desc.chars().count() > existing.description.chars().count() {
            effective_desc
        } else {
            existing.description.as_str()
        };
        let paths_json = serde_json::to_string(&merged_paths).unwrap_or_else(|_| "[]".to_string());
        let tags_json = serde_json::to_string(&merged_tags).unwrap_or_else(|_| "[]".to_string());
        let evidence_json = input
            .evidence
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok())
            .unwrap_or_else(|| serde_json::to_string(&existing.evidence).unwrap_or_else(|_| "{}".to_string()));

        conn.execute(
            "UPDATE experience_memories
             SET description = ?1, content = ?2, related_paths_json = ?3, tags_json = ?4,
                 evidence_json = ?5, revision = ?6, updated_at = ?7
             WHERE id = ?8",
            params![
                next_desc,
                next_content,
                paths_json,
                tags_json,
                evidence_json,
                next_rev,
                now,
                existing.id
            ],
        )
        .map_err(|e| format!("合并更新经验记忆失败: {e}"))?;

        insert_revision(
            conn,
            &existing.id,
            next_rev,
            &existing.title,
            next_desc,
            next_content,
            &existing.trust,
            Some("去重合并新会话证据"),
            now,
        )?;
        let updated = get_experience(conn, &existing.id)?;
        append_audit_log(
            conn,
            &repo_norm,
            "experience_merged",
            Some("experience"),
            Some(&updated.id),
            &format!("合并经验「{}」（rev {}）", updated.title, updated.revision),
            &json!({ "sourceSessionId": input.source_session_id, "revision": updated.revision }),
        )?;
        return Ok(ConsolidateResult {
            memory: updated,
            action: "merged".to_string(),
        });
    }

    let id = new_id("exp");
    let paths_json = serde_json::to_string(&related_paths).unwrap_or_else(|_| "[]".to_string());
    let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());
    let evidence_json = input
        .evidence
        .as_ref()
        .and_then(|v| serde_json::to_string(v).ok())
        .unwrap_or_else(|| "{}".to_string());

    conn.execute(
        "INSERT INTO experience_memories (
            id, scope, scope_key, kind, outcome, title, description, content,
            related_paths_json, tags_json, evidence_json,
            source_session_id, source_engine, source_attempt_id,
            trust, revision, dedupe_key,
            helpful_count, harmful_count, hit_count, last_hit_at,
            promoted_rule_proposal_id, expires_at, deleted_at, created_at, updated_at
        ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
            ?9, ?10, ?11,
            ?12, ?13, ?14,
            ?15, 1, ?16,
            0, 0, 0, NULL,
            NULL, NULL, NULL, ?17, ?17
        )",
        params![
            id,
            scope,
            scope_key,
            kind,
            outcome,
            title,
            effective_desc,
            content,
            paths_json,
            tags_json,
            evidence_json,
            input.source_session_id,
            input.source_engine,
            input.source_attempt_id,
            trust,
            dedupe_key,
            now
        ],
    )
    .map_err(|e| format!("写入经验记忆失败: {e}"))?;

    insert_revision(
        conn,
        &id,
        1,
        title,
        effective_desc,
        content,
        trust,
        Some("首次沉淀创建"),
        now,
    )?;

    let created = get_experience(conn, &id)?;
    append_audit_log(
        conn,
        &repo_norm,
        "experience_created",
        Some("experience"),
        Some(&created.id),
        &format!("沉淀新经验候选「{}」", created.title),
        &json!({ "kind": created.kind, "trust": created.trust, "sourceSessionId": created.source_session_id }),
    )?;
    Ok(ConsolidateResult {
        memory: created,
        action: "created".to_string(),
    })
}

pub(crate) fn list_experiences(
    conn: &Connection,
    repository_path: &str,
    trust_filter: Option<&str>,
    include_deleted: bool,
    limit: i64,
) -> Result<Vec<ExperienceMemory>, String> {
    let repo = normalize_repo_path(repository_path);
    let safe_limit = limit.clamp(1, 500);
    let mut sql = format!(
        "SELECT {COLS} FROM experience_memories WHERE ((scope = 'repository' AND scope_key = ?1) OR scope = 'global')"
    );
    if !include_deleted {
        sql.push_str(" AND deleted_at IS NULL");
    }
    let trust = trust_filter.map(str::trim).filter(|s| !s.is_empty() && *s != "all");
    if trust.is_some() {
        sql.push_str(" AND trust = ?2");
    }
    sql.push_str(" ORDER BY CASE trust WHEN 'candidate' THEN 0 WHEN 'verified' THEN 1 WHEN 'approved' THEN 2 ELSE 3 END, updated_at DESC LIMIT ");
    sql.push_str(&safe_limit.to_string());

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询经验列表失败: {e}"))?;
    let rows = if let Some(t) = trust {
        stmt.query_map(params![repo, t], map_row)
    } else {
        stmt.query_map(params![repo], map_row)
    }
    .map_err(|e| format!("读取经验列表失败: {e}"))?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| format!("映射经验列表失败: {e}"))?;
    Ok(rows)
}

pub(crate) fn update_experience(
    conn: &Connection,
    input: UpdateExperienceInput,
) -> Result<ExperienceMemory, String> {
    let current = get_experience(conn, &input.id)?;
    if current.revision != input.expected_revision {
        return Err(format!(
            "版本冲突：期望 revision={}，当前为 {}",
            input.expected_revision, current.revision
        ));
    }

    let next_title = input
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&current.title)
        .to_string();
    let next_desc = input
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&current.description)
        .to_string();
    let next_content = input
        .content
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&current.content)
        .to_string();
    let next_kind = match input.kind.as_deref() {
        Some(k) if !k.trim().is_empty() => normalize_kind(k)?.to_string(),
        _ => current.kind.clone(),
    };
    let next_trust = match input.trust.as_deref() {
        Some(t) if !t.trim().is_empty() => normalize_trust(Some(t))?.to_string(),
        _ => current.trust.clone(),
    };
    let next_paths = input
        .related_paths
        .as_deref()
        .map(normalize_rel_path_list)
        .unwrap_or_else(|| current.related_paths.clone());
    let next_tags = input
        .tags
        .unwrap_or_else(|| current.tags.clone())
        .into_iter()
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>();

    let next_rev = current.revision + 1;
    let next_dedupe = compute_dedupe_key(&current.scope, &current.scope_key, &next_kind, &next_title);
    let now = now_ms();

    let affected = conn
        .execute(
            "UPDATE experience_memories
             SET title = ?1, description = ?2, content = ?3, kind = ?4, trust = ?5,
                 related_paths_json = ?6, tags_json = ?7, dedupe_key = ?8,
                 revision = ?9, updated_at = ?10, deleted_at = CASE WHEN ?5 = 'archived' THEN deleted_at ELSE NULL END
             WHERE id = ?11 AND revision = ?12",
            params![
                next_title,
                next_desc,
                next_content,
                next_kind,
                next_trust,
                serde_json::to_string(&next_paths).unwrap_or_else(|_| "[]".to_string()),
                serde_json::to_string(&next_tags).unwrap_or_else(|_| "[]".to_string()),
                next_dedupe,
                next_rev,
                now,
                current.id,
                current.revision
            ],
        )
        .map_err(|e| format!("更新经验记忆失败: {e}"))?;
    if affected == 0 {
        return Err("并发更新冲突，请刷新后重试".to_string());
    }

    insert_revision(
        conn,
        &current.id,
        next_rev,
        &next_title,
        &next_desc,
        &next_content,
        &next_trust,
        input.change_note.as_deref(),
        now,
    )?;

    let updated = get_experience(conn, &current.id)?;
    append_audit_log(
        conn,
        &current.scope_key,
        if current.trust != updated.trust {
            "experience_trust_changed"
        } else {
            "experience_updated"
        },
        Some("experience"),
        Some(&updated.id),
        &format!(
            "更新经验「{}」({} -> {}, rev {})",
            updated.title, current.trust, updated.trust, updated.revision
        ),
        &json!({ "fromTrust": current.trust, "toTrust": updated.trust, "changeNote": input.change_note }),
    )?;
    Ok(updated)
}

pub(crate) fn soft_delete_experience(
    conn: &Connection,
    id: &str,
    expected_revision: i64,
) -> Result<ExperienceMemory, String> {
    let current = get_experience(conn, id)?;
    if current.revision != expected_revision {
        return Err(format!(
            "版本冲突：期望 revision={expected_revision}，当前为 {}",
            current.revision
        ));
    }
    let now = now_ms();
    let next_rev = current.revision + 1;
    conn.execute(
        "UPDATE experience_memories SET deleted_at = ?1, trust = 'archived', revision = ?2, updated_at = ?1
         WHERE id = ?3 AND revision = ?4",
        params![now, next_rev, id, expected_revision],
    )
    .map_err(|e| format!("删除经验记忆失败: {e}"))?;
    let updated = get_experience(conn, id)?;
    append_audit_log(
        conn,
        &current.scope_key,
        "experience_deleted",
        Some("experience"),
        Some(&updated.id),
        &format!("归档/忽略经验「{}」", updated.title),
        &json!({ "revision": updated.revision }),
    )?;
    Ok(updated)
}

fn common_dir_prefix_depth(a: &str, b: &str) -> usize {
    let a_dirs: Vec<&str> = a.rsplit_once('/').map(|(d, _)| d.split('/').collect()).unwrap_or_default();
    let b_dirs: Vec<&str> = b.rsplit_once('/').map(|(d, _)| d.split('/').collect()).unwrap_or_default();
    let mut depth = 0usize;
    for (x, y) in a_dirs.iter().zip(b_dirs.iter()) {
        if !x.is_empty() && x == y {
            depth += 1;
        } else {
            break;
        }
    }
    depth
}

fn path_match_score(mem_paths: &[String], query_paths: &[String], query_lower: &str) -> (f64, Vec<String>) {
    let mut matched = Vec::new();
    let mut best = 0.0_f64;
    for mp in mem_paths {
        let mp_low = mp.to_lowercase();
        let mp_file = mp_low.rsplit('/').next().unwrap_or(&mp_low);
        if !mp_file.is_empty() && query_lower.contains(mp_file) {
            best = best.max(4.0);
            matched.push(mp.clone());
            continue;
        }
        for qp in query_paths {
            let qp_low = qp.to_lowercase();
            if qp_low == mp_low {
                best = best.max(5.0);
                matched.push(mp.clone());
                break;
            }
            let prefix_depth = common_dir_prefix_depth(&mp_low, &qp_low);
            if prefix_depth > 0 {
                // 路径树公共目录前缀越深分越高（1 层 1.6、2 层 2.4、3+ 层 3.2）
                let depth_score = (1.6 + ((prefix_depth.min(3) - 1) as f64) * 0.8).min(3.4);
                best = best.max(depth_score);
                matched.push(mp.clone());
                break;
            }
        }
    }
    (best, matched)
}

/// 检索当前任务最相关的已批准/已验证经验（严格 Top-K 与 Token 预算上限）。
pub(crate) fn retrieve_relevant_experiences(
    conn: &Connection,
    input: RetrieveExperiencesInput,
) -> Result<Vec<RetrievedExperience>, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Ok(Vec::new());
    }
    let top_k = input
        .top_k
        .unwrap_or(DEFAULT_RETRIEVE_TOP_K)
        .clamp(1, MAX_RETRIEVE_TOP_K);
    let max_tokens = input
        .max_tokens
        .unwrap_or(DEFAULT_RETRIEVE_TOKEN_BUDGET)
        .clamp(120, 2000);
    let now = now_ms();

    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLS} FROM experience_memories
             WHERE ((scope = 'repository' AND scope_key = ?1) OR scope = 'global')
               AND trust IN ('approved', 'verified')
               AND deleted_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?2)
             ORDER BY updated_at DESC LIMIT 300"
        ))
        .map_err(|e| format!("查询可用经验池失败: {e}"))?;

    let pool = stmt
        .query_map(params![repo, now], map_row)
        .map_err(|e| format!("读取可用经验池失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射可用经验池失败: {e}"))?;

    if pool.is_empty() {
        return Ok(Vec::new());
    }

    let query_tokens = extract_search_tokens(&input.query);
    let query_lower = input.query.to_lowercase();
    let touched_paths = normalize_rel_path_list(&input.touched_paths);

    let mut scored: Vec<RetrievedExperience> = Vec::new();
    for mem in pool {
        let (path_score, matched_paths) =
            path_match_score(&mem.related_paths, &touched_paths, &query_lower);

        let title_tokens = extract_search_tokens(&mem.title);
        let body_tokens = extract_search_tokens(&format!(
            "{} {} {}",
            mem.description,
            mem.content,
            mem.tags.join(" ")
        ));

        let title_hits = query_tokens.intersection(&title_tokens).count() as f64;
        let body_hits = query_tokens.intersection(&body_tokens).count() as f64;
        let lexical_score = if query_tokens.is_empty() {
            0.0
        } else {
            let denom = (query_tokens.len() as f64).sqrt().max(1.0);
            (title_hits * 2.2 + body_hits * 1.0) / denom
        };

        let relevance = path_score + lexical_score;
        // 若有查询文本或路径，必须有最低相关性，避免塞入毫不相关的噪音经验
        if (!query_tokens.is_empty() || !touched_paths.is_empty()) && relevance < 0.85 {
            continue;
        }

        let trust_bonus = if mem.trust == "verified" { 1.2 } else { 0.4 };
        let quality_bonus = ((mem.helpful_count as f64) * 0.35 - (mem.harmful_count as f64) * 0.9)
            .clamp(-2.0, 2.5);
        let pitfall_bonus = if mem.kind == "pitfall" { 0.25 } else { 0.0 };
        let final_score = relevance + trust_bonus + quality_bonus + pitfall_bonus;

        if final_score > 0.5 {
            scored.push(RetrievedExperience {
                memory: mem,
                score: final_score,
                matched_paths,
            });
        }
    }

    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.memory.updated_at.cmp(&a.memory.updated_at))
    });

    let mut selected = Vec::new();
    let mut used_tokens: i64 = 0;
    for item in scored {
        if selected.len() >= top_k {
            break;
        }
        let item_tokens = estimate_tokens(&item.memory.title) + estimate_tokens(&item.memory.content) + 16;
        if !selected.is_empty() && used_tokens + item_tokens > max_tokens {
            continue;
        }
        used_tokens += item_tokens;
        selected.push(item);
    }

    Ok(selected)
}

/// 归因更新后自动执行晋升（verified）与降权归档（archived）。
pub(crate) fn apply_attribution_outcome_for_experience(
    conn: &Connection,
    memory_id: &str,
    outcome: &str,
) -> Result<Option<ExperienceMemory>, String> {
    apply_attribution_outcome_for_experience_with_hit_delta(conn, memory_id, outcome, true)
}

pub(crate) fn apply_attribution_outcome_for_experience_with_hit_delta(
    conn: &Connection,
    memory_id: &str,
    outcome: &str,
    increment_hit: bool,
) -> Result<Option<ExperienceMemory>, String> {
    let Some(current) = conn
        .query_row(
            &format!("SELECT {COLS} FROM experience_memories WHERE id = ?1 AND deleted_at IS NULL"),
            params![memory_id],
            map_row,
        )
        .optional()
        .map_err(|e| format!("查询待归因经验失败: {e}"))?
    else {
        return Ok(None);
    };

    let now = now_ms();
    let next_hit = current.hit_count + i64::from(increment_hit);
    let next_helpful = current.helpful_count + i64::from(outcome == "helpful");
    let next_harmful = current.harmful_count + i64::from(outcome == "harmful");

    let mut next_trust = current.trust.clone();
    let mut transition_note: Option<&str> = None;

    if next_harmful >= DECAY_ARCHIVE_MIN_HARMFUL && next_trust != "archived" {
        next_trust = "archived".to_string();
        transition_note = Some("归因失败达到阈值，自动降权归档");
    } else if next_helpful >= PROMOTE_VERIFIED_MIN_HELPFUL
        && next_harmful == 0
        && next_trust == "approved"
    {
        next_trust = "verified".to_string();
        transition_note = Some("多次会话归因有效，自动晋升为已验证");
    }

    let next_rev = if transition_note.is_some() {
        current.revision + 1
    } else {
        current.revision
    };

    conn.execute(
        "UPDATE experience_memories
         SET hit_count = ?1, helpful_count = ?2, harmful_count = ?3, last_hit_at = ?4,
             trust = ?5, revision = ?6, updated_at = ?4
         WHERE id = ?7",
        params![
            next_hit,
            next_helpful,
            next_harmful,
            now,
            next_trust,
            next_rev,
            current.id
        ],
    )
    .map_err(|e| format!("更新经验归因计数失败: {e}"))?;

    if let Some(note) = transition_note {
        insert_revision(
            conn,
            &current.id,
            next_rev,
            &current.title,
            &current.description,
            &current.content,
            &next_trust,
            Some(note),
            now,
        )?;
        append_audit_log(
            conn,
            &current.scope_key,
            if next_trust == "verified" {
                "experience_auto_promoted"
            } else {
                "experience_auto_decayed"
            },
            Some("experience"),
            Some(&current.id),
            &format!("{}：「{}」", note, current.title),
            &json!({
                "helpfulCount": next_helpful,
                "harmfulCount": next_harmful,
                "hitCount": next_hit,
                "trust": next_trust
            }),
        )?;
    }

    Ok(Some(get_experience(conn, &current.id)?))
}

/// 定期衰减扫描：长期（60 天）零命中的 approved 经验自动软归档。
pub(crate) fn run_stale_decay_sweep(conn: &Connection, repository_path: &str) -> Result<u32, String> {
    let repo = normalize_repo_path(repository_path);
    let now = now_ms();
    let cutoff = now - STALE_ARCHIVE_DAYS * 24 * 60 * 60 * 1000;
    let affected = conn
        .execute(
            "UPDATE experience_memories
             SET trust = 'archived', revision = revision + 1, updated_at = ?1
             WHERE scope = 'repository' AND scope_key = ?2
               AND trust = 'approved' AND deleted_at IS NULL
               AND COALESCE(last_hit_at, created_at) < ?3
               AND helpful_count = 0",
            params![now, repo, cutoff],
        )
        .map_err(|e| format!("执行过期经验衰减失败: {e}"))? as u32;
    if affected > 0 {
        append_audit_log(
            conn,
            &repo,
            "experience_stale_decay",
            Some("experience"),
            None,
            &format!("自动归档 {affected} 条超过 {STALE_ARCHIVE_DAYS} 天零命中的经验"),
            &json!({ "archivedCount": affected }),
        )?;
    }
    Ok(affected)
}
