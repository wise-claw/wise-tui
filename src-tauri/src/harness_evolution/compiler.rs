//! 跨引擎 Harness 编译器（M2）：
//! 将仓库已验证/已批准的经验记忆与仓库技能目录编译为受管区块（`<!-- wise-harness:begin/end -->`），
//! 安全同步到 Claude（`.claude/rules/harness-learned.md`）、Codex/通用（`AGENTS.md`）与 Cursor（`.cursor/rules/wise-harness.mdc`），
//! 绝不覆盖用户手写段落，并提供 SHA256 冲突检测与按批次一键回滚。

use std::fs;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::project_relative_files::write_project_relative_file_blocking;
use crate::wise_paths::write_file_atomic;

use super::memory::list_experiences;
use super::rules::{STATIC_RULE_LINE_WARN_THRESHOLD, STATIC_RULE_TOKEN_WARN_THRESHOLD};
use super::skills::list_repo_skills_catalog;
use super::{
    append_audit_log, estimate_tokens, new_id, normalize_repo_path, now_ms, sha256_hex,
    wise_harness_backups_dir,
};

pub const MANAGED_BEGIN_MARKER: &str = "<!-- wise-harness:begin -->";
pub const MANAGED_END_MARKER: &str = "<!-- wise-harness:end -->";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompilerTargetSpec {
    pub target_engine: String,
    pub target_rel_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompilerSyncPreview {
    pub target_engine: String,
    pub target_rel_path: String,
    pub current_content: Option<String>,
    pub proposed_content: String,
    pub current_sha256: Option<String>,
    pub has_conflict: bool,
    pub changed: bool,
    pub estimated_token_delta: i64,
    pub proposed_line_count: usize,
    pub over_budget: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompilerSyncApplyResult {
    pub batch_id: String,
    pub repository_path: String,
    pub applied_targets: Vec<CompilerTargetSpec>,
    pub skipped_unchanged_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupTargetMeta {
    target_engine: String,
    target_rel_path: String,
    existed: bool,
    backup_file_name: String,
    original_sha256: Option<String>,
}

pub(crate) fn default_compiler_targets() -> Vec<CompilerTargetSpec> {
    vec![
        CompilerTargetSpec {
            target_engine: "codex".to_string(),
            target_rel_path: "AGENTS.md".to_string(),
        },
        CompilerTargetSpec {
            target_engine: "claude".to_string(),
            target_rel_path: ".claude/rules/harness-learned.md".to_string(),
        },
        CompilerTargetSpec {
            target_engine: "cursor".to_string(),
            target_rel_path: ".cursor/rules/wise-harness.mdc".to_string(),
        },
    ]
}

pub(crate) fn validate_compiler_target(spec: &CompilerTargetSpec) -> Result<CompilerTargetSpec, String> {
    let engine = match spec.target_engine.trim().to_ascii_lowercase().as_str() {
        "claude" => "claude",
        "codex" => "codex",
        "cursor" => "cursor",
        "deepseek" => "deepseek",
        "codebuddy" => "codebuddy",
        "opencode" => "opencode",
        "gemini" => "gemini",
        "qoder" => "qoder",
        "antigravity" => "antigravity",
        other => return Err(format!("不支持的编译目标引擎: {other}")),
    };
    let rel = spec.target_rel_path.trim().replace('\\', "/");
    let rel = rel.trim_start_matches("./").to_string();
    if rel.is_empty() || rel.contains("..") || rel.starts_with('/') {
        return Err(format!("编译目标路径非法: {}", spec.target_rel_path));
    }
    let allowed = rel == "AGENTS.md"
        || rel == "CLAUDE.md"
        || (rel.starts_with(".claude/rules/") && rel.ends_with(".md"))
        || (rel.starts_with(".cursor/rules/") && rel.ends_with(".mdc"));
    if !allowed {
        return Err(format!(
            "仅允许编译同步到 AGENTS.md / CLAUDE.md / .claude/rules/*.md / .cursor/rules/*.mdc，收到: {rel}"
        ));
    }
    Ok(CompilerTargetSpec {
        target_engine: engine.to_string(),
        target_rel_path: rel,
    })
}

/// 生成受管区块内部 Markdown 正文（不含起止 marker）。
fn build_managed_body(conn: &Connection, repository_path: &str, target_engine: &str) -> Result<String, String> {
    let all = list_experiences(conn, repository_path, None, false, 120)?;
    let active: Vec<_> = all
        .into_iter()
        .filter(|e| e.trust == "verified" || e.trust == "approved")
        .take(24)
        .collect();
    let skills = list_repo_skills_catalog(repository_path).unwrap_or_default();

    let mut lines: Vec<String> = Vec::new();
    lines.push("## Wise Harness 自动同步规则".to_string());
    lines.push(String::new());
    lines.push("> 本区块由 Wise Harness 编译器托管；区块外的手写规则将被完整保留。".to_string());

    if !active.is_empty() {
        lines.push(String::new());
        lines.push("### 仓库经验与约束".to_string());
        for exp in &active {
            let kind_tag = match exp.kind.as_str() {
                "pitfall" => "避坑",
                "verification_cmd" => "验证",
                "fact" => "事实",
                _ => "策略",
            };
            let verified_badge = if exp.trust == "verified" { " [已验证]" } else { "" };
            let path_hint = if exp.related_paths.is_empty() {
                String::new()
            } else {
                format!("（`{}`）", exp.related_paths.iter().take(2).cloned().collect::<Vec<_>>().join("`, `"))
            };
            lines.push(format!(
                "- **[{}]{}** {}：{}{}",
                kind_tag, verified_badge, exp.title, exp.content, path_hint
            ));
        }
    }

    // Claude 原生发现 `.claude/skills`，非 Claude 目标附带 Level-1 技能目录索引
    if target_engine != "claude" && !skills.is_empty() {
        lines.push(String::new());
        lines.push("### 可复用仓库技能目录（按需读取 SKILL.md）".to_string());
        for s in skills.iter().take(20) {
            lines.push(format!("- `{}`（`{}`）：{}", s.skill_id, s.relative_path, s.description));
        }
    }

    if active.is_empty() && (target_engine == "claude" || skills.is_empty()) {
        lines.push(String::new());
        lines.push("- 暂无已批准的仓库经验或技能条目。".to_string());
    }

    Ok(lines.join("\n"))
}

/// 将受管区块幂等合并到目标文件：若已有 marker 仅替换区间内内容；否则在文件末尾追加（Cursor `.mdc` 自动补 frontmatter）。
pub(crate) fn merge_managed_block(
    current: Option<&str>,
    target_rel_path: &str,
    managed_body: &str,
) -> String {
    let wrapped = format!(
        "{MANAGED_BEGIN_MARKER}\n{}\n{MANAGED_END_MARKER}",
        managed_body.trim()
    );
    if let Some(existing) = current {
        let normalized = existing.replace("\r\n", "\n");
        if let Some(start) = normalized.find(MANAGED_BEGIN_MARKER) {
            if let Some(rel_end) = normalized[start..].find(MANAGED_END_MARKER) {
                let end = start + rel_end + MANAGED_END_MARKER.len();
                let before = &normalized[..start];
                let after = &normalized[end..];
                return format!("{before}{wrapped}{after}");
            }
        }
        let trimmed = normalized.trim_end();
        if trimmed.is_empty() {
            return format!("{wrapped}\n");
        }
        return format!("{trimmed}\n\n{wrapped}\n");
    }

    if target_rel_path.ends_with(".mdc") {
        return format!(
            "---\ndescription: Wise Harness 同步的仓库经验与约束\nalwaysApply: false\n---\n\n{wrapped}\n"
        );
    }
    format!("{wrapped}\n")
}

fn load_last_compiled_sha(
    conn: &Connection,
    repository_path: &str,
    target_engine: &str,
    target_rel_path: &str,
) -> Option<String> {
    conn.query_row(
        "SELECT last_compiled_sha256 FROM harness_compiler_targets
         WHERE repository_path = ?1 AND target_engine = ?2 AND target_rel_path = ?3",
        params![repository_path, target_engine, target_rel_path],
        |r| r.get::<_, Option<String>>(0),
    )
    .optional()
    .ok()
    .flatten()
    .flatten()
}

pub(crate) fn preview_compiler_sync(
    conn: &Connection,
    repository_path: &str,
    targets: Option<Vec<CompilerTargetSpec>>,
) -> Result<Vec<CompilerSyncPreview>, String> {
    let repo = normalize_repo_path(repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let resolved_targets: Vec<CompilerTargetSpec> = match targets {
        Some(list) if !list.is_empty() => list
            .iter()
            .map(validate_compiler_target)
            .collect::<Result<Vec<_>, _>>()?,
        _ => default_compiler_targets(),
    };

    let mut previews = Vec::with_capacity(resolved_targets.len());
    for target in resolved_targets {
        let full_path = Path::new(&repo).join(&target.target_rel_path);
        let current_content = if full_path.is_file() {
            fs::read_to_string(&full_path).ok()
        } else {
            None
        };
        let current_sha = current_content.as_deref().map(sha256_hex);
        let last_sha = load_last_compiled_sha(
            conn,
            &repo,
            &target.target_engine,
            &target.target_rel_path,
        );
        let has_conflict = match (&last_sha, &current_sha) {
            (Some(prev), Some(curr)) => prev != curr,
            (Some(_), None) => true,
            _ => false,
        };

        let managed_body = build_managed_body(conn, &repo, &target.target_engine)?;
        let proposed_content =
            merge_managed_block(current_content.as_deref(), &target.target_rel_path, &managed_body);
        let changed = current_content.as_deref() != Some(proposed_content.as_str());
        let curr_tokens = current_content.as_deref().map_or(0, estimate_tokens);
        let next_tokens = estimate_tokens(&proposed_content);
        let proposed_lines = proposed_content.lines().count();
        let over_budget = proposed_lines > STATIC_RULE_LINE_WARN_THRESHOLD
            || next_tokens > STATIC_RULE_TOKEN_WARN_THRESHOLD;

        previews.push(CompilerSyncPreview {
            target_engine: target.target_engine,
            target_rel_path: target.target_rel_path,
            current_content,
            proposed_content,
            current_sha256: current_sha,
            has_conflict,
            changed,
            estimated_token_delta: next_tokens - curr_tokens,
            proposed_line_count: proposed_lines,
            over_budget,
        });
    }

    Ok(previews)
}

pub(crate) fn apply_compiler_sync(
    conn: &Connection,
    repository_path: &str,
    targets: Option<Vec<CompilerTargetSpec>>,
    force_on_conflict: bool,
) -> Result<CompilerSyncApplyResult, String> {
    let repo = normalize_repo_path(repository_path);
    let previews = preview_compiler_sync(conn, &repo, targets)?;
    if !force_on_conflict {
        if let Some(conflicted) = previews.iter().find(|p| p.has_conflict && p.changed) {
            return Err(format!(
                "目标文件 {} 自上次同步后被外部修改，请先刷新预览确认后强制同步",
                conflicted.target_rel_path
            ));
        }
    }

    let batch_id = new_id("hsync");
    let backup_dir = wise_harness_backups_dir(&repo)?.join(format!("compiler_{batch_id}"));
    let mut backup_metas: Vec<BackupTargetMeta> = Vec::new();
    let mut applied_targets: Vec<CompilerTargetSpec> = Vec::new();
    let mut skipped_unchanged_count = 0usize;
    let now = now_ms();

    for (idx, prev) in previews.into_iter().enumerate() {
        if !prev.changed {
            skipped_unchanged_count += 1;
            continue;
        }
        let backup_file_name = format!("orig_{idx}.txt");
        if let Some(orig) = &prev.current_content {
            write_file_atomic(&backup_dir.join(&backup_file_name), orig)?;
        }
        backup_metas.push(BackupTargetMeta {
            target_engine: prev.target_engine.clone(),
            target_rel_path: prev.target_rel_path.clone(),
            existed: prev.current_content.is_some(),
            backup_file_name,
            original_sha256: prev.current_sha256.clone(),
        });

        write_project_relative_file_blocking(
            repo.clone(),
            prev.target_rel_path.clone(),
            prev.proposed_content.clone(),
        )?;

        let new_sha = sha256_hex(&prev.proposed_content);
        conn.execute(
            "INSERT INTO harness_compiler_targets (
                repository_path, target_engine, target_rel_path, enabled, last_compiled_sha256, last_compiled_at
             ) VALUES (?1, ?2, ?3, 1, ?4, ?5)
             ON CONFLICT(repository_path, target_engine, target_rel_path) DO UPDATE SET
                enabled = 1,
                last_compiled_sha256 = excluded.last_compiled_sha256,
                last_compiled_at = excluded.last_compiled_at",
            params![repo, prev.target_engine, prev.target_rel_path, new_sha, now],
        )
        .map_err(|e| format!("更新编译目标状态失败: {e}"))?;

        applied_targets.push(CompilerTargetSpec {
            target_engine: prev.target_engine,
            target_rel_path: prev.target_rel_path,
        });
    }

    if !applied_targets.is_empty() {
        let meta_json = serde_json::to_string_pretty(&backup_metas).unwrap_or_else(|_| "[]".to_string());
        write_file_atomic(&backup_dir.join("manifest.json"), &meta_json)?;
        let targets_json = serde_json::to_string(&applied_targets).unwrap_or_else(|_| "[]".to_string());
        let backup_dir_str = backup_dir.to_string_lossy().to_string();
        conn.execute(
            "INSERT INTO harness_compiler_sync_batches (id, repository_path, targets_json, backup_dir, status, created_at)
             VALUES (?1, ?2, ?3, ?4, 'applied', ?5)",
            params![batch_id, repo, targets_json, backup_dir_str, now],
        )
        .map_err(|e| format!("记录编译同步批次失败: {e}"))?;

        append_audit_log(
            conn,
            &repo,
            "compiler_sync_applied",
            Some("rule"),
            Some(&batch_id),
            &format!("跨引擎同步 {} 个规则目标文件", applied_targets.len()),
            &json!({ "batchId": batch_id, "targets": applied_targets }),
        )?;
    }

    Ok(CompilerSyncApplyResult {
        batch_id,
        repository_path: repo,
        applied_targets,
        skipped_unchanged_count,
    })
}

pub(crate) fn rollback_compiler_sync(
    conn: &Connection,
    repository_path: &str,
    sync_batch_id: &str,
) -> Result<u32, String> {
    let repo = normalize_repo_path(repository_path);
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT backup_dir, status FROM harness_compiler_sync_batches
             WHERE id = ?1 AND repository_path = ?2",
            params![sync_batch_id, repo],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("查询同步批次失败: {e}"))?;
    let Some((backup_dir_str, status)) = row else {
        return Err(format!("同步批次不存在: {sync_batch_id}"));
    };
    if status != "applied" {
        return Err(format!("同步批次当前状态为 {status}，不可重复回滚"));
    }

    let backup_dir = Path::new(&backup_dir_str);
    let manifest_raw = fs::read_to_string(backup_dir.join("manifest.json"))
        .map_err(|e| format!("读取同步备份清单失败: {e}"))?;
    let metas: Vec<BackupTargetMeta> =
        serde_json::from_str(&manifest_raw).map_err(|e| format!("解析同步备份清单失败: {e}"))?;

    let mut restored_count = 0u32;
    let now = now_ms();
    for meta in metas {
        if meta.existed {
            let orig = fs::read_to_string(backup_dir.join(&meta.backup_file_name))
                .map_err(|e| format!("读取目标备份失败: {e}"))?;
            write_project_relative_file_blocking(
                repo.clone(),
                meta.target_rel_path.clone(),
                orig,
            )?;
        } else {
            let live = Path::new(&repo).join(&meta.target_rel_path);
            if live.is_file() {
                fs::remove_file(&live)
                    .map_err(|e| format!("回滚删除新建同步文件失败: {e}"))?;
            }
        }
        let _ = conn.execute(
            "UPDATE harness_compiler_targets
             SET last_compiled_sha256 = ?1, last_compiled_at = ?2
             WHERE repository_path = ?3 AND target_engine = ?4 AND target_rel_path = ?5",
            params![
                meta.original_sha256,
                now,
                repo,
                meta.target_engine,
                meta.target_rel_path
            ],
        );
        restored_count += 1;
    }

    conn.execute(
        "UPDATE harness_compiler_sync_batches SET status = 'rolled_back' WHERE id = ?1",
        params![sync_batch_id],
    )
    .map_err(|e| format!("更新同步批次回滚状态失败: {e}"))?;

    append_audit_log(
        conn,
        &repo,
        "compiler_sync_rolled_back",
        Some("rule"),
        Some(sync_batch_id),
        &format!("回滚跨引擎同步批次 {sync_batch_id}（恢复 {restored_count} 个文件）"),
        &json!({ "batchId": sync_batch_id, "restoredCount": restored_count }),
    )?;

    Ok(restored_count)
}
