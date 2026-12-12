//! Antigravity 用户级全局技能扫描。
//!
//! 覆盖 Google Antigravity / Antigravity CLI 的官方与兼容全局技能目录：
//! - `$ANTIGRAVITY_CONFIG_DIR/skills`（若显式配置）
//! - `~/.gemini/config/skills`（Antigravity App 与 CLI 统一 Personal 作用域）
//! - `~/.gemini/antigravity-cli/skills`（Antigravity CLI 专属全局目录）
//! - `~/.gemini/antigravity/skills`（早期版本及 `skills add -a antigravity` 目录）
//! - `~/.gemini/antigravity/global_skills`（Antigravity Agent 全局技能目录）
//! - `~/.gemini/skills`（Antigravity CLI / Gemini CLI 共享全局目录）
//! - `~/.agents/skills`（通用 Agent Skills 全局目录）
//!
//! 行格式复用 `ClaudeProjectSkill`，供斜杠菜单与 `/skills` 在 Antigravity 执行环境下展示与触发。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::claude_commands::project_skills::{
    count_skill_files_recursive, read_claude_skill_entry, skill_dir_root_path,
    validate_claude_skill_name, ClaudeProjectSkill,
};

/// Antigravity 用户级全局技能根目录集合（按优先级排序并去重）。
fn antigravity_user_skill_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(cfg) = std::env::var("ANTIGRAVITY_CONFIG_DIR") {
        let cfg = cfg.trim();
        if !cfg.is_empty() {
            roots.push(PathBuf::from(cfg).join("skills"));
        }
    }
    if let Some(home) = crate::skills::source::home_dir_for_skills() {
        roots.push(home.join(".gemini").join("config").join("skills"));
        roots.push(home.join(".gemini").join("antigravity-cli").join("skills"));
        roots.push(home.join(".gemini").join("antigravity").join("skills"));
        roots.push(home.join(".gemini").join("antigravity").join("global_skills"));
        roots.push(home.join(".gemini").join("skills"));
        roots.push(home.join(".agents").join("skills"));
    }
    let mut seen = HashSet::new();
    roots.retain(|p| seen.insert(p.clone()));
    roots
}

/// 枚举单个 Antigravity 技能目录下的技能（支持符号链接目录；无 `SKILL.md`/`skill.md` 的目录跳过）。
fn list_antigravity_skills_under_dir(skills_dir: &Path) -> Result<Vec<ClaudeProjectSkill>, String> {
    if !skills_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(skills_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if !ft.is_dir() && !ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if validate_claude_skill_name(&name).is_err() {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let (has_skill_md, description) = read_claude_skill_entry(&path);
        if !has_skill_md {
            continue;
        }
        let (skill_source, _) = crate::skills::source::classify(&path);
        out.push(ClaudeProjectSkill {
            name,
            entry_kind: Some("skill".to_string()),
            command_rel_path: None,
            has_skill_md,
            description,
            file_count: count_skill_files_recursive(&path),
            plugin_cache_rel_path: None,
            plugin_cache_root: None,
            source: Some(skill_source),
            is_symlink: crate::skills::source::is_symlink(&path),
            skill_scope: Some("user".to_string()),
            skill_root_path: Some(skill_dir_root_path(&path)),
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// 枚举 Antigravity 用户级全局技能；跨目录同名技能保留高优先级来源。
#[tauri::command]
pub(crate) async fn list_antigravity_user_skills() -> Result<Vec<ClaudeProjectSkill>, String> {
    crate::blocking_ipc::run_blocking("list_antigravity_user_skills", move || {
        list_antigravity_user_skills_blocking()
    })
    .await
}

pub(crate) fn list_antigravity_user_skills_blocking() -> Result<Vec<ClaudeProjectSkill>, String> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for root in antigravity_user_skill_roots() {
        for skill in list_antigravity_skills_under_dir(&root)? {
            let key = skill.name.to_lowercase();
            if seen.insert(key) {
                out.push(skill);
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn user_skill_roots_includes_official_and_legacy_antigravity_dirs() {
        let dir = tempdir().unwrap();
        let prev = std::env::var("ANTIGRAVITY_CONFIG_DIR").ok();
        std::env::set_var("ANTIGRAVITY_CONFIG_DIR", dir.path());
        let roots = antigravity_user_skill_roots();
        match prev {
            Some(v) => std::env::set_var("ANTIGRAVITY_CONFIG_DIR", v),
            None => std::env::remove_var("ANTIGRAVITY_CONFIG_DIR"),
        }
        assert!(roots.iter().any(|p| p == &dir.path().join("skills")));
        assert!(roots
            .iter()
            .any(|p| p.ends_with(Path::new(".gemini").join("config").join("skills"))));
        assert!(roots
            .iter()
            .any(|p| p.ends_with(Path::new(".gemini").join("antigravity-cli").join("skills"))));
        assert!(roots
            .iter()
            .any(|p| p.ends_with(Path::new(".gemini").join("antigravity").join("skills"))));
        assert!(roots
            .iter()
            .any(|p| p.ends_with(Path::new(".gemini").join("antigravity").join("global_skills"))));
        assert!(roots
            .iter()
            .any(|p| p.ends_with(Path::new(".gemini").join("skills"))));
        assert!(roots
            .iter()
            .any(|p| p.ends_with(Path::new(".agents").join("skills"))));
    }

    #[test]
    fn skips_dirs_without_skill_md_and_keeps_symlinked_skills() {
        let dir = tempdir().unwrap();
        let skills_root = dir.path().join("skills");
        fs::create_dir_all(skills_root.join("web-helper")).unwrap();
        fs::write(
            skills_root.join("web-helper").join("SKILL.md"),
            "---\ndescription: Antigravity web helper\n---\n",
        )
        .unwrap();
        fs::create_dir_all(skills_root.join("empty")).unwrap();

        #[cfg(unix)]
        {
            let target = dir.path().join("linked-target");
            fs::create_dir_all(&target).unwrap();
            fs::write(target.join("SKILL.md"), "---\ndescription: linked\n---\n").unwrap();
            std::os::unix::fs::symlink(&target, skills_root.join("linked-skill")).unwrap();
        }

        let rows = list_antigravity_skills_under_dir(&skills_root).unwrap();
        assert!(rows
            .iter()
            .any(|r| r.name == "web-helper" && r.description.as_deref() == Some("Antigravity web helper")));
        assert!(!rows.iter().any(|r| r.name == "empty"));
        #[cfg(unix)]
        {
            assert!(rows.iter().any(|r| r.name == "linked-skill" && r.is_symlink));
        }
    }
}
