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

/// 解析指定技能名对应的 `SKILL.md`（或 `skill.md`）绝对路径。
///
/// 优先级：项目内 `.agents/skills` / `.gemini/skills` > 用户级全局技能目录（与斜杠菜单一致）。
pub(crate) fn resolve_antigravity_skill_md_path(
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
        roots.push(proj.join(".gemini").join("skills"));
    }
    roots.extend(antigravity_user_skill_roots());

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

/// 从提示词中提取首个斜杠技能名，自动跳过 Wise 前端注入的
/// `<wise-builtin-browser>` 与 `【会话回复语言要求】` 前缀块。
pub(crate) fn extract_leading_slash_skill_name(prompt: &str) -> Option<String> {
    let mut rest = prompt.trim_start();
    loop {
        if let Some(after_open) = rest.strip_prefix("<wise-builtin-browser>") {
            if let Some(end_idx) = after_open.find("</wise-builtin-browser>") {
                rest = after_open[end_idx + "</wise-builtin-browser>".len()..].trim_start();
                continue;
            }
        }
        if rest.starts_with("【会话回复语言要求】") || rest.starts_with("## 会话回复语言") {
            if let Some(sep_idx) = rest.find("\n\n") {
                rest = rest[sep_idx + 2..].trim_start();
                continue;
            }
        }
        break;
    }
    let after_slash = rest.strip_prefix('/')?;
    let skill_name = after_slash.split_whitespace().next().unwrap_or("").trim();
    if skill_name.is_empty() {
        None
    } else {
        Some(skill_name.to_string())
    }
}

/// 检测 `SKILL.md` 是否包含需要浏览器操作或网页发布的流程关键字（最多读取 32 KB）。
pub(crate) fn skill_md_mentions_browser_workflow(skill_md_path: &Path) -> bool {
    use std::io::Read;
    let Ok(file) = fs::File::open(skill_md_path) else {
        return false;
    };
    let mut buf = Vec::with_capacity(8192);
    if file.take(32 * 1024).read_to_end(&mut buf).is_err() {
        return false;
    }
    let lower = String::from_utf8_lossy(&buf).to_lowercase();
    const KEYWORDS: &[&str] = &[
        "mp.weixin.qq.com",
        "微信公众号",
        "微信公众平台",
        "公众号编辑器",
        "公众号后台",
        "草稿箱",
        "内置浏览器",
        "浏览器",
        "browser",
        "playwright",
        "puppeteer",
        "selenium",
        "wise web",
        "wise-web",
        "open_web",
        "web_preview",
        "小红书",
        "xiaohongshu",
        "知乎",
        "zhihu",
    ];
    KEYWORDS.iter().any(|kw| lower.contains(kw))
}

/// 当非交互 `agy -p` 的提示词调用 `/<skill-name>` 且命中本地技能目录时，
/// 注入精确的 `SKILL.md` 绝对路径提示；若该技能涉及浏览器操作且尚未注入内置浏览器上下文，
/// 同步注入 Wise 内置浏览器调用指引，确保直接启用 Wise 分屏内置浏览器。
pub(crate) fn enrich_antigravity_slash_skill_prompt(project_path: &str, prompt: &str) -> String {
    let trimmed = prompt.trim();
    let Some(skill_name) = extract_leading_slash_skill_name(trimmed) else {
        return trimmed.to_string();
    };
    let Some(skill_md_path) = resolve_antigravity_skill_md_path(project_path, &skill_name) else {
        return trimmed.to_string();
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
        && skill_md_mentions_browser_workflow(&skill_md_path)
    {
        hints.push(
            "[Wise Built-in Browser] This skill requires browser interaction. Directly operate Wise's built-in split-screen browser (persistent login cookies) via shell commands: `wise web open <url>`, `wise web snapshot`, `wise web click <ref>`, `wise web fill <ref> <value>`, `wise web eval <js>`, `wise web screenshot`, `wise web wait <ms>`. Calling `wise web open <url>` automatically opens Wise's built-in browser pane; do NOT skip browser steps by only printing a localhost preview URL or asking the user to manually open a browser."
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

    #[test]
    fn enrich_slash_skill_prompt_resolves_project_skill_and_preserves_unknown_commands() {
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
            "---\ndescription: writer\n---\n打开 mp.weixin.qq.com 公众号编辑器并保存草稿箱。\n",
        )
        .unwrap();

        let proj = dir.path().to_string_lossy().to_string();
        let enriched = enrich_antigravity_slash_skill_prompt(
            &proj,
            "/wechat-mp-article-writer 写一篇关于鱼油的文章",
        );
        assert!(enriched.contains("[Skill Path Hint]"));
        assert!(enriched.contains("[Wise Built-in Browser]"));
        assert!(enriched.contains(&skill_md.display().to_string()));
        assert!(enriched.ends_with("/wechat-mp-article-writer 写一篇关于鱼油的文章"));

        let with_prefixes = enrich_antigravity_slash_skill_prompt(
            &proj,
            "<wise-builtin-browser>\nrules\n</wise-builtin-browser>\n\n【会话回复语言要求】\n## 会话回复语言\n请使用简体中文。\n\n/wechat-mp-article-writer 写一篇护肝文章",
        );
        assert!(with_prefixes.contains("[Skill Path Hint]"));
        assert!(!with_prefixes.contains("[Wise Built-in Browser]"));
        assert!(with_prefixes.ends_with("/wechat-mp-article-writer 写一篇护肝文章"));

        let untouched = enrich_antigravity_slash_skill_prompt(&proj, "/plan 优化构建速度");
        assert_eq!(untouched, "/plan 优化构建速度");

        let plain = enrich_antigravity_slash_skill_prompt(&proj, "普通问题");
        assert_eq!(plain, "普通问题");
    }
}
