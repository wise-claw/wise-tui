//! 仓库静态 Harness 规则受控进化（`AGENTS.md` / `CLAUDE.md` / `.claude/rules/<slug>.md`）：
//! 白名单路径校验 + SHA256 冲突检测 + Token 预算守卫 + 备份一键回滚。

use std::fs;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::project_relative_files::write_project_relative_file_blocking;
use crate::wise_paths::write_file_atomic;

use super::memory::get_experience;
use super::{
    append_audit_log, estimate_tokens, new_id, normalize_repo_path, now_ms, parse_string_vec_json,
    sha256_hex, wise_harness_backups_dir,
};

pub const STATIC_RULE_LINE_WARN_THRESHOLD: usize = 250;
pub const STATIC_RULE_TOKEN_WARN_THRESHOLD: i64 = 3000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessRuleProposal {
    pub id: String,
    pub repository_path: String,
    pub target_rel_path: String,
    pub operation: String,
    pub section_heading: Option<String>,
    pub proposed_content: String,
    pub base_file_sha256: Option<String>,
    pub estimated_token_delta: i64,
    pub rationale: String,
    pub source_session_ids: Vec<String>,
    pub source_experience_ids: Vec<String>,
    pub status: String,
    pub backup_path: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateRuleProposalInput {
    pub repository_path: String,
    pub target_rel_path: String,
    pub operation: String,
    pub section_heading: Option<String>,
    pub proposed_content: String,
    pub rationale: Option<String>,
    pub source_session_ids: Vec<String>,
    pub source_experience_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleProposalPreview {
    pub proposal: HarnessRuleProposal,
    pub current_content: Option<String>,
    pub proposed_file_content: String,
    pub current_sha256: Option<String>,
    pub has_conflict: bool,
    pub current_line_count: usize,
    pub proposed_line_count: usize,
    pub budget_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticRuleFileBudget {
    pub relative_path: String,
    pub exists: bool,
    pub line_count: usize,
    pub estimated_tokens: i64,
    pub over_budget: bool,
}

const COLS: &str = "id, repository_path, target_rel_path, operation, section_heading,
    proposed_content, base_file_sha256, estimated_token_delta, rationale,
    source_session_ids_json, source_experience_ids_json, status, backup_path,
    created_at, updated_at";

fn map_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<HarnessRuleProposal> {
    Ok(HarnessRuleProposal {
        id: r.get(0)?,
        repository_path: r.get(1)?,
        target_rel_path: r.get(2)?,
        operation: r.get(3)?,
        section_heading: r.get(4)?,
        proposed_content: r.get(5)?,
        base_file_sha256: r.get(6)?,
        estimated_token_delta: r.get(7)?,
        rationale: r.get(8)?,
        source_session_ids: parse_string_vec_json(&r.get::<_, String>(9)?),
        source_experience_ids: parse_string_vec_json(&r.get::<_, String>(10)?),
        status: r.get(11)?,
        backup_path: r.get(12)?,
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
    })
}

/// 严格白名单校验：仅允许 `AGENTS.md`、`CLAUDE.md`、`.claude/rules/<slug>.md`。
pub(crate) fn validate_rule_target_rel_path(raw: &str) -> Result<String, String> {
    let cleaned = raw.trim().replace('\\', "/");
    let cleaned = cleaned.trim_start_matches("./").to_string();
    if cleaned.is_empty() || cleaned.contains("..") || cleaned.starts_with('/') {
        return Err(format!("规则目标路径非法: {raw}"));
    }
    if cleaned == "AGENTS.md" || cleaned == "CLAUDE.md" {
        return Ok(cleaned);
    }
    if let Some(rest) = cleaned.strip_prefix(".claude/rules/") {
        if rest.contains('/') || !rest.ends_with(".md") || rest.len() <= 3 || rest.len() > 80 {
            return Err(format!("规则子文件路径非法: {raw}"));
        }
        let stem = &rest[..rest.len() - 3];
        if stem.is_empty()
            || !stem
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(format!("规则文件名仅允许 ASCII 字母数字与 -/_: {raw}"));
        }
        return Ok(cleaned);
    }
    Err(format!(
        "仅允许修订白名单 Harness 文件（AGENTS.md / CLAUDE.md / .claude/rules/*.md），收到: {raw}"
    ))
}

fn normalize_operation(raw: &str) -> Result<&'static str, String> {
    match raw.trim() {
        "append_section" => Ok("append_section"),
        "update_section" => Ok("update_section"),
        "create_rule_file" => Ok("create_rule_file"),
        "prune_obsolete" => Ok("prune_obsolete"),
        other => Err(format!("不支持的规则操作类型: {other}")),
    }
}

/// 将提案内容合并进现有文件内容，产出最终文件内容。
pub(crate) fn compute_patched_rule_content(
    current: Option<&str>,
    operation: &str,
    section_heading: Option<&str>,
    proposed_content: &str,
) -> String {
    let body = proposed_content.trim();
    match operation {
        "create_rule_file" => {
            if let Some(heading) = section_heading.map(str::trim).filter(|s| !s.is_empty()) {
                if body.starts_with('#') {
                    format!("{body}\n")
                } else {
                    format!("# {heading}\n\n{body}\n")
                }
            } else {
                format!("{body}\n")
            }
        }
        "update_section" => {
            let base = current.unwrap_or("");
            let Some(heading) = section_heading.map(str::trim).filter(|s| !s.is_empty()) else {
                return format!("{body}\n");
            };
            let normalized = base.replace("\r\n", "\n");
            let lines: Vec<&str> = normalized.lines().collect();
            let heading_norm = heading.trim_start_matches('#').trim().to_lowercase();
            let mut start_idx: Option<(usize, usize)> = None;
            for (i, line) in lines.iter().enumerate() {
                let trimmed = line.trim();
                if trimmed.starts_with('#') {
                    let level = trimmed.chars().take_while(|c| *c == '#').count();
                    let text = trimmed[level..].trim().to_lowercase();
                    if text == heading_norm {
                        start_idx = Some((i, level));
                        break;
                    }
                }
            }
            if let Some((start, level)) = start_idx {
                let mut end = lines.len();
                for (i, line) in lines.iter().enumerate().skip(start + 1) {
                    let trimmed = line.trim();
                    if trimmed.starts_with('#') {
                        let next_level = trimmed.chars().take_while(|c| *c == '#').count();
                        if next_level <= level {
                            end = i;
                            break;
                        }
                    }
                }
                let heading_line = if heading.starts_with('#') {
                    heading.to_string()
                } else {
                    format!("{} {heading}", "#".repeat(level))
                };
                let mut rebuilt = Vec::new();
                rebuilt.extend_from_slice(&lines[..start]);
                rebuilt.push(heading_line.as_str());
                rebuilt.push("");
                rebuilt.push(body);
                if end < lines.len() {
                    rebuilt.push("");
                    rebuilt.extend_from_slice(&lines[end..]);
                }
                format!("{}\n", rebuilt.join("\n").trim_end())
            } else {
                // 未找到对应小节，回退为追加新节
                compute_patched_rule_content(current, "append_section", section_heading, proposed_content)
            }
        }
        "prune_obsolete" => {
            // `proposed_content` 存放要移除的片段或更新后的精简正文
            let base = current.unwrap_or("");
            if !body.is_empty() && base.contains(body) {
                let pruned = base.replace(body, "");
                let collapsed = pruned.replace("\n\n\n", "\n\n");
                format!("{}\n", collapsed.trim_end())
            } else {
                format!("{body}\n")
            }
        }
        _ => {
            // append_section
            let base = current.unwrap_or("").trim_end();
            let block = match section_heading.map(str::trim).filter(|s| !s.is_empty()) {
                Some(h) => {
                    let h_line = if h.starts_with('#') {
                        h.to_string()
                    } else {
                        format!("## {h}")
                    };
                    if body.starts_with('#') {
                        body.to_string()
                    } else {
                        format!("{h_line}\n\n{body}")
                    }
                }
                None => body.to_string(),
            };
            if base.is_empty() {
                format!("{block}\n")
            } else {
                format!("{base}\n\n{block}\n")
            }
        }
    }
}

pub(crate) fn get_rule_proposal(conn: &Connection, id: &str) -> Result<HarnessRuleProposal, String> {
    conn.query_row(
        &format!("SELECT {COLS} FROM harness_rule_proposals WHERE id = ?1"),
        params![id],
        map_row,
    )
    .optional()
    .map_err(|e| format!("查询规则提案失败: {e}"))?
    .ok_or_else(|| format!("规则提案不存在: {id}"))
}

pub(crate) fn create_rule_proposal(
    conn: &Connection,
    input: CreateRuleProposalInput,
) -> Result<HarnessRuleProposal, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let target_rel = validate_rule_target_rel_path(&input.target_rel_path)?;
    let operation = normalize_operation(&input.operation)?;
    let proposed_content = input.proposed_content.trim();
    if proposed_content.is_empty() {
        return Err("规则提案内容不能为空".to_string());
    }

    let live_path = Path::new(&repo).join(&target_rel);
    let current_content = if live_path.is_file() {
        fs::read_to_string(&live_path).ok()
    } else {
        None
    };
    let base_sha = current_content.as_deref().map(sha256_hex);
    let next_file_content = compute_patched_rule_content(
        current_content.as_deref(),
        operation,
        input.section_heading.as_deref(),
        proposed_content,
    );
    let delta_tokens =
        estimate_tokens(&next_file_content) - current_content.as_deref().map_or(0, estimate_tokens);

    let id = new_id("hrule");
    let now = now_ms();
    let rationale = input.rationale.unwrap_or_default().trim().to_string();
    let sessions_json =
        serde_json::to_string(&input.source_session_ids).unwrap_or_else(|_| "[]".to_string());
    let exps_json =
        serde_json::to_string(&input.source_experience_ids).unwrap_or_else(|_| "[]".to_string());

    conn.execute(
        "INSERT INTO harness_rule_proposals (
            id, repository_path, target_rel_path, operation, section_heading,
            proposed_content, base_file_sha256, estimated_token_delta, rationale,
            source_session_ids_json, source_experience_ids_json, status, backup_path,
            created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', NULL, ?12, ?12)",
        params![
            id,
            repo,
            target_rel,
            operation,
            input.section_heading,
            proposed_content,
            base_sha,
            delta_tokens,
            rationale,
            sessions_json,
            exps_json,
            now
        ],
    )
    .map_err(|e| format!("写入规则提案失败: {e}"))?;

    let saved = get_rule_proposal(conn, &id)?;
    append_audit_log(
        conn,
        &repo,
        "rule_proposal_created",
        Some("rule"),
        Some(&saved.id),
        &format!(
            "生成规则补丁提案 {}（{}，Δ{} tokens）",
            saved.target_rel_path, saved.operation, saved.estimated_token_delta
        ),
        &json!({ "target": saved.target_rel_path, "operation": saved.operation }),
    )?;
    Ok(saved)
}

pub(crate) fn list_rule_proposals(
    conn: &Connection,
    repository_path: &str,
    status_filter: Option<&str>,
    limit: i64,
) -> Result<Vec<HarnessRuleProposal>, String> {
    let repo = normalize_repo_path(repository_path);
    let safe_limit = limit.clamp(1, 200);
    let status = status_filter.map(str::trim).filter(|s| !s.is_empty() && *s != "all");

    let mut sql = format!("SELECT {COLS} FROM harness_rule_proposals WHERE repository_path = ?1");
    if status.is_some() {
        sql.push_str(" AND status = ?2");
    }
    sql.push_str(" ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'applied' THEN 1 ELSE 2 END, updated_at DESC LIMIT ");
    sql.push_str(&safe_limit.to_string());

    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询规则提案列表失败: {e}"))?;
    let rows = if let Some(st) = status {
        stmt.query_map(params![repo, st], map_row)
    } else {
        stmt.query_map(params![repo], map_row)
    }
    .map_err(|e| format!("读取规则提案列表失败: {e}"))?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| format!("映射规则提案列表失败: {e}"))?;
    Ok(rows)
}

pub(crate) fn preview_rule_proposal(
    conn: &Connection,
    id: &str,
) -> Result<RuleProposalPreview, String> {
    let proposal = get_rule_proposal(conn, id)?;
    let live_path = Path::new(&proposal.repository_path).join(&proposal.target_rel_path);
    let current_content = if live_path.is_file() {
        fs::read_to_string(&live_path).ok()
    } else {
        None
    };
    let current_sha = current_content.as_deref().map(sha256_hex);
    let has_conflict = proposal.base_file_sha256 != current_sha;
    let proposed_file_content = compute_patched_rule_content(
        current_content.as_deref(),
        &proposal.operation,
        proposal.section_heading.as_deref(),
        &proposal.proposed_content,
    );
    let current_lines = current_content.as_deref().map_or(0, |s| s.lines().count());
    let proposed_lines = proposed_file_content.lines().count();
    let proposed_tokens = estimate_tokens(&proposed_file_content);

    let budget_warning = if proposed_lines > STATIC_RULE_LINE_WARN_THRESHOLD
        || proposed_tokens > STATIC_RULE_TOKEN_WARN_THRESHOLD
    {
        Some(format!(
            "应用后 {} 约 {} 行 / {} tokens，超过建议预算（{} 行 / {} tokens），建议拆分到 .claude/rules/*.md 或先精简旧规则。",
            proposal.target_rel_path,
            proposed_lines,
            proposed_tokens,
            STATIC_RULE_LINE_WARN_THRESHOLD,
            STATIC_RULE_TOKEN_WARN_THRESHOLD
        ))
    } else {
        None
    };

    Ok(RuleProposalPreview {
        proposal,
        current_content,
        proposed_file_content,
        current_sha256: current_sha,
        has_conflict,
        current_line_count: current_lines,
        proposed_line_count: proposed_lines,
        budget_warning,
    })
}

pub(crate) fn apply_rule_proposal(
    conn: &Connection,
    id: &str,
    force_on_conflict: bool,
) -> Result<HarnessRuleProposal, String> {
    let preview = preview_rule_proposal(conn, id)?;
    let proposal = preview.proposal;
    if proposal.status != "pending" {
        return Err(format!("提案当前状态为 {}，不可重复应用", proposal.status));
    }
    if preview.has_conflict && !force_on_conflict {
        return Err(format!(
            "目标文件 {} 在提案生成后已被修改，请先刷新预览确认无冲突后再强制应用",
            proposal.target_rel_path
        ));
    }

    let backup_dir = wise_harness_backups_dir(&proposal.repository_path)?.join(&proposal.id);
    let backup_meta_path = backup_dir.join("meta.json");
    let backup_content_path = backup_dir.join("original.md");
    let existed = preview.current_content.is_some();
    if let Some(orig) = &preview.current_content {
        write_file_atomic(&backup_content_path, orig)?;
    }
    write_file_atomic(
        &backup_meta_path,
        &serde_json::to_string_pretty(&json!({
            "targetRelPath": proposal.target_rel_path,
            "existed": existed,
            "originalSha256": preview.current_sha256,
            "backedUpAt": now_ms(),
        }))
        .unwrap_or_else(|_| "{}".to_string()),
    )?;

    write_project_relative_file_blocking(
        proposal.repository_path.clone(),
        proposal.target_rel_path.clone(),
        preview.proposed_file_content,
    )?;

    let now = now_ms();
    let backup_dir_str = backup_dir.to_string_lossy().to_string();
    conn.execute(
        "UPDATE harness_rule_proposals SET status = 'applied', backup_path = ?1, updated_at = ?2 WHERE id = ?3",
        params![backup_dir_str, now, proposal.id],
    )
    .map_err(|e| format!("更新规则提案应用状态失败: {e}"))?;

    let updated = get_rule_proposal(conn, &proposal.id)?;
    append_audit_log(
        conn,
        &updated.repository_path,
        "rule_proposal_applied",
        Some("rule"),
        Some(&updated.id),
        &format!("批准应用规则补丁到 {}", updated.target_rel_path),
        &json!({ "target": updated.target_rel_path, "backupPath": updated.backup_path }),
    )?;
    Ok(updated)
}

pub(crate) fn reject_rule_proposal(conn: &Connection, id: &str) -> Result<HarnessRuleProposal, String> {
    let proposal = get_rule_proposal(conn, id)?;
    let now = now_ms();
    conn.execute(
        "UPDATE harness_rule_proposals SET status = 'rejected', updated_at = ?1 WHERE id = ?2",
        params![now, proposal.id],
    )
    .map_err(|e| format!("拒绝规则提案失败: {e}"))?;
    let updated = get_rule_proposal(conn, &proposal.id)?;
    append_audit_log(
        conn,
        &updated.repository_path,
        "rule_proposal_rejected",
        Some("rule"),
        Some(&updated.id),
        &format!("忽略规则补丁提案 {}", updated.target_rel_path),
        &json!({ "target": updated.target_rel_path }),
    )?;
    Ok(updated)
}

pub(crate) fn rollback_rule_proposal(conn: &Connection, id: &str) -> Result<HarnessRuleProposal, String> {
    let proposal = get_rule_proposal(conn, id)?;
    if proposal.status != "applied" {
        return Err("仅已应用的规则补丁支持回滚".to_string());
    }
    let backup_dir = proposal
        .backup_path
        .as_deref()
        .map(Path::new)
        .ok_or_else(|| "缺少备份路径，无法回滚".to_string())?;
    let meta_text = fs::read_to_string(backup_dir.join("meta.json"))
        .map_err(|e| format!("读取备份元数据失败: {e}"))?;
    let meta: serde_json::Value =
        serde_json::from_str(&meta_text).map_err(|e| format!("解析备份元数据失败: {e}"))?;
    let existed = meta.get("existed").and_then(|v| v.as_bool()).unwrap_or(false);

    if existed {
        let orig = fs::read_to_string(backup_dir.join("original.md"))
            .map_err(|e| format!("读取原始备份内容失败: {e}"))?;
        write_project_relative_file_blocking(
            proposal.repository_path.clone(),
            proposal.target_rel_path.clone(),
            orig,
        )?;
    } else {
        let live_path = Path::new(&proposal.repository_path).join(&proposal.target_rel_path);
        if live_path.is_file() {
            fs::remove_file(&live_path).map_err(|e| format!("回滚删除新建规则文件失败: {e}"))?;
        }
    }

    let now = now_ms();
    conn.execute(
        "UPDATE harness_rule_proposals SET status = 'rolled_back', updated_at = ?1 WHERE id = ?2",
        params![now, proposal.id],
    )
    .map_err(|e| format!("更新规则回滚状态失败: {e}"))?;

    let updated = get_rule_proposal(conn, &proposal.id)?;
    append_audit_log(
        conn,
        &updated.repository_path,
        "rule_proposal_rolled_back",
        Some("rule"),
        Some(&updated.id),
        &format!("回滚规则补丁 {}", updated.target_rel_path),
        &json!({ "target": updated.target_rel_path }),
    )?;
    Ok(updated)
}

/// 将已验证/已批准的经验记忆一键晋升为仓库静态规则提案。
pub(crate) fn promote_experience_to_rule_proposal(
    conn: &Connection,
    experience_id: &str,
    target_rel_path: Option<String>,
) -> Result<HarnessRuleProposal, String> {
    let exp = get_experience(conn, experience_id)?;
    if exp.scope != "repository" {
        return Err("仅仓库级经验支持晋升为仓库静态规则".to_string());
    }
    let target = target_rel_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(".claude/rules/harness-learned.md")
        .to_string();
    let live_exists = Path::new(&exp.scope_key).join(&target).is_file();
    let operation = if !live_exists && target.starts_with(".claude/rules/") {
        "create_rule_file"
    } else {
        "append_section"
    };
    let kind_label = match exp.kind.as_str() {
        "pitfall" => "避坑约束",
        "verification_cmd" => "验证基线",
        "fact" => "仓库事实",
        _ => "工程策略",
    };
    let paths_line = if exp.related_paths.is_empty() {
        String::new()
    } else {
        format!("\n- 关联路径：`{}`", exp.related_paths.join("`, `"))
    };
    let content = format!("- **[{}]** {}：{}{}", kind_label, exp.title, exp.content, paths_line);
    let proposal = create_rule_proposal(
        conn,
        CreateRuleProposalInput {
            repository_path: exp.scope_key.clone(),
            target_rel_path: target,
            operation: operation.to_string(),
            section_heading: Some("Harness 沉淀规则".to_string()),
            proposed_content: content,
            rationale: Some(format!(
                "由经验「{}」（helpful={} / hit={}）晋升为仓库常驻规则",
                exp.title, exp.helpful_count, exp.hit_count
            )),
            source_session_ids: exp.source_session_id.clone().into_iter().collect(),
            source_experience_ids: vec![exp.id.clone()],
        },
    )?;

    conn.execute(
        "UPDATE experience_memories SET promoted_rule_proposal_id = ?1, updated_at = ?2 WHERE id = ?3",
        params![proposal.id, now_ms(), exp.id],
    )
    .map_err(|e| format!("关联经验晋升提案失败: {e}"))?;

    Ok(proposal)
}

/// 检查仓库静态 Harness 文件的当前行数与 Token 预算健康度。
pub(crate) fn inspect_repo_static_rule_budget(repository_path: &str) -> Vec<StaticRuleFileBudget> {
    let repo = normalize_repo_path(repository_path);
    if repo.is_empty() {
        return Vec::new();
    }
    let base = Path::new(&repo);
    let mut targets = vec!["AGENTS.md".to_string(), "CLAUDE.md".to_string()];
    let rules_dir = base.join(".claude").join("rules");
    if let Ok(read_dir) = fs::read_dir(&rules_dir) {
        let mut rule_files: Vec<String> = read_dir
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("md") {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| format!(".claude/rules/{n}"))
                } else {
                    None
                }
            })
            .collect();
        rule_files.sort();
        targets.extend(rule_files);
    }

    targets
        .into_iter()
        .map(|rel| {
            let full = base.join(&rel);
            match fs::read_to_string(&full) {
                Ok(text) => {
                    let lines = text.lines().count();
                    let tokens = estimate_tokens(&text);
                    StaticRuleFileBudget {
                        relative_path: rel,
                        exists: true,
                        line_count: lines,
                        estimated_tokens: tokens,
                        over_budget: lines > STATIC_RULE_LINE_WARN_THRESHOLD
                            || tokens > STATIC_RULE_TOKEN_WARN_THRESHOLD,
                    }
                }
                Err(_) => StaticRuleFileBudget {
                    relative_path: rel,
                    exists: false,
                    line_count: 0,
                    estimated_tokens: 0,
                    over_budget: false,
                },
            }
        })
        .collect()
}
