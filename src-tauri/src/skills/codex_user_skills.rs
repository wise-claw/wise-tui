//! Codex 用户级全局技能（`~/.codex/skills`、`~/.agents/skills`、`$CODEX_HOME/skills`）。
//!
//! 与 Claude 的 `list_claude_user_skills` 对齐，供斜杠菜单 / `/skills` 命令在
//! Codex（CLI 与 RPC）执行环境下识别全局技能。行格式复用 `ClaudeProjectSkill`，
//! 字段本身与引擎无关（name / hasSkillMd / description / skillRootPath 等）。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::claude_commands::project_skills::{
    count_skill_files_recursive, read_claude_skill_entry, skill_dir_root_path,
    validate_claude_skill_name, ClaudeProjectSkill,
};

/// Codex 用户级技能根目录集合（按 `$CODEX_HOME`、`~/.codex`、`~/.agents` 顺序，去重）。
fn codex_user_skill_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(home) = std::env::var("CODEX_HOME") {
        let home = home.trim();
        if !home.is_empty() {
            roots.push(PathBuf::from(home).join("skills"));
        }
    }
    if let Some(home) = dirs::home_dir() {
        roots.push(home.join(".codex").join("skills"));
        roots.push(home.join(".agents").join("skills"));
    }
    let mut seen = HashSet::new();
    roots.retain(|p| seen.insert(p.clone()));
    roots
}

/// 枚举单个用户级技能目录下的技能（目录名即技能名；无 `SKILL.md` 的目录不视为技能，
/// 避免空目录 / 临时目录占位。符号链接目录同样识别）。
fn list_codex_skills_under_dir(skills_dir: &Path) -> Result<Vec<ClaudeProjectSkill>, String> {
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

/// 枚举 Codex 用户级全局技能（`~/.codex/skills`、`~/.agents/skills`、`$CODEX_HOME/skills`）。
/// 多根同名技能只保留首个来源，跨根排序后返回。
#[tauri::command]
pub(crate) async fn list_codex_user_skills() -> Result<Vec<ClaudeProjectSkill>, String> {
    crate::blocking_ipc::run_blocking("list_codex_user_skills", move || {
        list_codex_user_skills_blocking()
    })
    .await
}

pub(crate) fn list_codex_user_skills_blocking() -> Result<Vec<ClaudeProjectSkill>, String> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for root in codex_user_skill_roots() {
        for skill in list_codex_skills_under_dir(&root)? {
            let key = skill.name.to_lowercase();
            if seen.insert(key) {
                out.push(skill);
            }
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// 解析指定 Codex 技能名对应的 `SKILL.md`（或 `skill.md`）绝对路径。
///
/// 优先级：项目内 `.agents/skills` / `.codex/skills` > 用户级全局技能目录（`$CODEX_HOME/skills`、`~/.codex/skills`、`~/.agents/skills`）。
pub(crate) fn resolve_codex_skill_md_path(
    project_path: &str,
    skill_name: &str,
) -> Option<PathBuf> {
    let normalized = skill_name.trim();
    if validate_claude_skill_name(normalized).is_err() {
        return None;
    }

    let mut roots: Vec<PathBuf> = Vec::new();
    let trimmed_project = project_path.trim();
    if !trimmed_project.is_empty() {
        let proj = PathBuf::from(trimmed_project);
        roots.push(proj.join(".agents").join("skills"));
        roots.push(proj.join(".codex").join("skills"));
    }
    roots.extend(codex_user_skill_roots());

    let mut seen = HashSet::new();
    for root in roots {
        if !seen.insert(root.clone()) {
            continue;
        }
        let skill_dir = root.join(normalized);
        if !skill_dir.is_dir() {
            continue;
        }
        for filename in ["SKILL.md", "skill.md"] {
            let candidate = skill_dir.join(filename);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 当 Wise 斜杠菜单传入 `/<skill-name>` 且命中本地 Codex 技能目录时，
/// 注入精确的 `SKILL.md` 绝对路径提示，避免 Codex 因原生习惯 `$skill-name`
/// 而额外花多轮命令扫描 `.agents/skills` / `~/.codex/skills`；
/// 若该技能涉及浏览器操作且尚未注入内置浏览器上下文，同步注入 Wise 内置浏览器指引。
pub(crate) fn enrich_codex_slash_skill_prompt(project_path: &str, prompt: &str) -> String {
    let trimmed = prompt.trim();
    let Some(skill_name) =
        crate::skills::antigravity_user_skills::extract_leading_slash_skill_name(trimmed)
    else {
        return prompt.to_string();
    };
    let Some(skill_md_path) = resolve_codex_skill_md_path(project_path, &skill_name) else {
        return prompt.to_string();
    };
    let skill_dir = skill_md_path
        .parent()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    let mut hints = vec![format!(
        "[Skill Path Hint] The invoked skill `/{skill_name}` is defined at `{}` (skill directory: `{skill_dir}`). Read that `SKILL.md` directly first and follow its workflow; do not spend extra steps scanning other skill directories.",
        skill_md_path.display()
    )];
    if !trimmed.contains("<wise-builtin-browser>")
        && !trimmed.contains("Wise Built-in Browser")
        && crate::skills::antigravity_user_skills::skill_md_mentions_browser_workflow(
            &skill_md_path,
        )
    {
        hints.push(
            "[Wise Built-in Browser] This skill requires browser interaction. Directly operate Wise's built-in split-screen browser (persistent login cookies) using the `wise-web` MCP tools (`wise_web_open`, `wise_web_snapshot`, `wise_web_click`, `wise_web_fill`, `wise_web_eval`, `wise_web_screenshot`, `wise_web_wait`) or shell commands (`wise web open <url>`, etc.). Calling `wise_web_open` / `wise web open` automatically opens Wise's built-in browser pane; do NOT skip browser steps by only printing a localhost preview URL."
                .to_string(),
        );
    }
    format!("{}\n\n{trimmed}", hints.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn user_skill_roots_respects_codex_home_and_dedups() {
        let dir = tempdir().unwrap();
        let prev = std::env::var("CODEX_HOME").ok();
        std::env::set_var("CODEX_HOME", dir.path());
        let roots = codex_user_skill_roots();
        match prev {
            Some(v) => std::env::set_var("CODEX_HOME", v),
            None => std::env::remove_var("CODEX_HOME"),
        }
        let codex_home = roots
            .iter()
            .any(|p| p == &dir.path().join("skills"));
        let codex_default = roots
            .iter()
            .any(|p| p.ends_with(Path::new(".codex").join("skills")));
        let agents = roots
            .iter()
            .any(|p| p.ends_with(Path::new(".agents").join("skills")));
        assert!(codex_home, "CODEX_HOME/skills should be included");
        assert!(codex_default, "~/.codex/skills should be included");
        assert!(agents, "~/.agents/skills should be included");
    }

    #[test]
    fn skips_dirs_without_skill_md_and_keeps_symlinked_skills() {
        let dir = tempdir().unwrap();
        let skills_root = dir.path().join("skills");
        fs::create_dir_all(skills_root.join("good")).unwrap();
        fs::write(skills_root.join("good").join("SKILL.md"), "---\ndescription: hi\n---\n").unwrap();
        fs::create_dir_all(skills_root.join("empty")).unwrap();
        fs::create_dir_all(skills_root.join(".system")).unwrap();
        fs::write(skills_root.join(".system").join("SKILL.md"), "x").unwrap();

        #[cfg(unix)]
        {
            let target = dir.path().join("target-skill");
            fs::create_dir_all(&target).unwrap();
            fs::write(target.join("SKILL.md"), "---\ndescription: linked\n---\n").unwrap();
            std::os::unix::fs::symlink(&target, skills_root.join("linked")).unwrap();
        }

        let rows = list_codex_skills_under_dir(&skills_root).unwrap();
        let names: Vec<&str> = rows.iter().map(|r| r.name.as_str()).collect();
        assert!(names.contains(&"good"));
        assert!(!names.contains(&"empty"));
        assert!(!names.contains(&".system"));
        #[cfg(unix)]
        {
            assert!(rows.iter().any(|r| r.name == "linked" && r.is_symlink));
        }
    }

    #[test]
    fn scan_merges_multiple_roots_deduplicated_by_name() {
        let dir = tempdir().unwrap();
        let root_a = dir.path().join("a");
        let root_b = dir.path().join("b");
        for root in [&root_a, &root_b] {
            fs::create_dir_all(root.join("shared")).unwrap();
            fs::write(root.join("shared").join("SKILL.md"), "x").unwrap();
        }
        fs::create_dir_all(root_b.join("unique")).unwrap();
        fs::write(root_b.join("unique").join("SKILL.md"), "y").unwrap();

        let mut out = Vec::new();
        for root in [root_a, root_b] {
            out.extend(list_codex_skills_under_dir(&root).unwrap());
        }
        let mut seen = HashSet::new();
        let mut deduped = Vec::new();
        for skill in out {
            if seen.insert(skill.name.to_lowercase()) {
                deduped.push(skill.name);
            }
        }
        assert_eq!(deduped, ["shared", "unique"]);
    }

    #[test]
    fn enrich_codex_slash_skill_prompt_resolves_project_skill_and_preserves_other_prompts() {
        let dir = tempdir().unwrap();
        let skill_dir = dir
            .path()
            .join(".agents")
            .join("skills")
            .join("wechat-mp-article-writer");
        fs::create_dir_all(&skill_dir).unwrap();
        let skill_md = skill_dir.join("SKILL.md");
        fs::write(
            &skill_md,
            "---\ndescription: writer\n---\n打开 mp.weixin.qq.com 公众号编辑器。\n",
        )
        .unwrap();

        let proj = dir.path().to_string_lossy().to_string();
        let enriched = enrich_codex_slash_skill_prompt(
            &proj,
            "/wechat-mp-article-writer 写一篇关于鱼油的文章",
        );
        assert!(enriched.contains("[Skill Path Hint]"));
        assert!(enriched.contains("[Wise Built-in Browser]"));
        assert!(enriched.contains(&skill_md.display().to_string()));
        assert!(enriched.ends_with("/wechat-mp-article-writer 写一篇关于鱼油的文章"));

        let untouched = enrich_codex_slash_skill_prompt(&proj, "/plan 优化构建速度");
        assert_eq!(untouched, "/plan 优化构建速度");

        let plain = enrich_codex_slash_skill_prompt(&proj, "普通问题");
        assert_eq!(plain, "普通问题");
    }
}
