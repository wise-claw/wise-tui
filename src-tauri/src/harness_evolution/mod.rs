//! 仓库会话 Harness 自进化后端单写者：
//! - 经验记忆（`experience_memories` + CAS revision + 路径/词元检索 + 归因衰减）
//! - 技能草稿与目录（`~/.wise/skills-drafts/` 隔离草稿 → `<repo>/.claude/skills/` 安装与快照回滚）
//! - 仓库静态 Harness 规则受控提案（`AGENTS.md` / `CLAUDE.md` / `.claude/rules/*.md` 白名单 + SHA256 冲突检测 + 备份回滚）
//! - 蒸馏运行游标、注入归因与审计日志

pub(crate) mod arena;
pub(crate) mod attribution;
pub(crate) mod commands;
pub(crate) mod compiler;
pub(crate) mod eval_gate;
pub(crate) mod memory;
pub(crate) mod rules;
pub(crate) mod skills;
pub(crate) mod verifier;

#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::path::PathBuf;

use rusqlite::{params, Connection};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(crate) fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}

pub(crate) fn now_ms() -> i64 {
    crate::wise_db::unix_now_ms()
}

pub(crate) fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

pub(crate) fn normalize_repo_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let trimmed = trimmed.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        "/".to_string()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn repo_hash(repo_path: &str) -> String {
    let normalized = normalize_repo_path(repo_path);
    sha256_hex(&normalized).chars().take(16).collect()
}

pub(crate) fn wise_skills_drafts_dir(repo_path: &str) -> Result<PathBuf, String> {
    Ok(crate::wise_paths::wise_dir()?
        .join("skills-drafts")
        .join(repo_hash(repo_path)))
}

pub(crate) fn wise_skills_snapshots_dir(repo_path: &str) -> Result<PathBuf, String> {
    Ok(crate::wise_paths::wise_dir()?
        .join("skills-snapshots")
        .join(repo_hash(repo_path)))
}

pub(crate) fn wise_harness_backups_dir(repo_path: &str) -> Result<PathBuf, String> {
    Ok(crate::wise_paths::wise_dir()?
        .join("harness-backups")
        .join(repo_hash(repo_path)))
}

/// 粗略 token 估算（兼顾英文约 4 char/token 与中文约 1.5 char/token），仅用于预算护栏。
pub(crate) fn estimate_tokens(text: &str) -> i64 {
    let mut ascii_chars: usize = 0;
    let mut non_ascii_chars: usize = 0;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii_chars += 1;
        } else {
            non_ascii_chars += 1;
        }
    }
    let ascii_tokens = (ascii_chars + 3) / 4;
    let cjk_tokens = (non_ascii_chars * 2 + 2) / 3;
    (ascii_tokens + cjk_tokens) as i64
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

/// 提取中英文混合检索词元：ASCII 单词（≥2 字符）+ CJK 连续二元组/单字。
pub(crate) fn extract_search_tokens(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut ascii_buf = String::new();
    let mut cjk_buf: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, set: &mut HashSet<String>| {
        if buf.len() >= 2 {
            set.insert(buf.to_lowercase());
        }
        buf.clear();
    };
    let flush_cjk = |buf: &mut Vec<char>, set: &mut HashSet<String>| {
        if buf.len() == 1 {
            set.insert(buf[0].to_string());
        } else if buf.len() >= 2 {
            for win in buf.windows(2) {
                let mut s = String::with_capacity(6);
                s.push(win[0]);
                s.push(win[1]);
                set.insert(s);
            }
        }
        buf.clear();
    };

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            if !cjk_buf.is_empty() {
                flush_cjk(&mut cjk_buf, &mut out);
            }
            ascii_buf.push(ch);
        } else if is_cjk(ch) {
            if !ascii_buf.is_empty() {
                flush_ascii(&mut ascii_buf, &mut out);
            }
            cjk_buf.push(ch);
        } else {
            if !ascii_buf.is_empty() {
                flush_ascii(&mut ascii_buf, &mut out);
            }
            if !cjk_buf.is_empty() {
                flush_cjk(&mut cjk_buf, &mut out);
            }
        }
    }
    if !ascii_buf.is_empty() {
        flush_ascii(&mut ascii_buf, &mut out);
    }
    if !cjk_buf.is_empty() {
        flush_cjk(&mut cjk_buf, &mut out);
    }
    out
}

pub(crate) fn parse_string_vec_json(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

pub(crate) fn parse_value_json(raw: &str) -> Value {
    serde_json::from_str::<Value>(raw).unwrap_or_else(|_| Value::Object(Default::default()))
}

pub(crate) fn normalize_rel_path_list(paths: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in paths {
        let cleaned = p.trim().replace('\\', "/");
        let cleaned = cleaned.trim_start_matches("./").trim_start_matches('/');
        if cleaned.is_empty() || cleaned.contains("..") {
            continue;
        }
        if seen.insert(cleaned.to_string()) {
            out.push(cleaned.to_string());
        }
    }
    out
}

pub(crate) fn append_audit_log(
    conn: &Connection,
    repository_path: &str,
    event_type: &str,
    asset_kind: Option<&str>,
    asset_id: Option<&str>,
    summary: &str,
    detail: &Value,
) -> Result<(), String> {
    let id = new_id("haudit");
    let now = now_ms();
    let repo = normalize_repo_path(repository_path);
    let detail_json = serde_json::to_string(detail).unwrap_or_else(|_| "{}".to_string());
    conn.execute(
        "INSERT INTO harness_audit_logs (id, repository_path, event_type, asset_kind, asset_id, summary, detail_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, repo, event_type, asset_kind, asset_id, summary, detail_json, now],
    )
    .map_err(|e| format!("写入 Harness 审计日志失败: {e}"))?;
    Ok(())
}
