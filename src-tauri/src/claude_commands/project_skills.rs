use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

// ── Claude Code project skills (.claude/skills/{name}/SKILL.md) ──

pub(crate) fn validate_claude_skill_name(name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("技能名称不能为空".to_string());
    }
    if name.len() > 128 {
        return Err("技能名称过长（最多 128 字符）".to_string());
    }
    let ok = name.chars().all(|c| {
        c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ':'
    });
    if !ok {
        return Err("仅允许 ASCII 字母、数字、下划线、连字符与冒号".to_string());
    }
    Ok(())
}

fn project_claude_skills_dir(project_path: &str) -> Result<PathBuf, String> {
    let p = project_path.trim();
    if p.is_empty() {
        return Err("项目路径无效".to_string());
    }
    let root = PathBuf::from(p);
    if !root.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let canon = fs::canonicalize(&root).map_err(|e| format!("无法解析项目路径: {}", e))?;
    Ok(canon.join(".claude").join("skills"))
}

fn project_claude_commands_dir(project_path: &str) -> Result<PathBuf, String> {
    let p = project_path.trim();
    if p.is_empty() {
        return Err("项目路径无效".to_string());
    }
    let root = PathBuf::from(p);
    if !root.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let canon = fs::canonicalize(&root).map_err(|e| format!("无法解析项目路径: {}", e))?;
    Ok(canon.join(".claude").join("commands"))
}

fn skill_preview_from_markdown(text: &str) -> Option<String> {
    let mut in_frontmatter = false;
    let mut frontmatter_started = false;

    for line in text.lines() {
        let t = line.trim();
        if !frontmatter_started && t == "---" {
            in_frontmatter = true;
            frontmatter_started = true;
            continue;
        }
        if in_frontmatter {
            if t == "---" {
                in_frontmatter = false;
            }
            continue;
        }
        if t.is_empty() {
            continue;
        }
        let s = t.strip_prefix('#').map(str::trim).unwrap_or(t);
        if s.is_empty() {
            continue;
        }
        let mut out: String = s.chars().take(100).collect();
        if s.chars().count() > 100 {
            out.push('…');
        }
        return Some(out);
    }
    None
}

/// frontmatter 顶层的 `key:` 行（无缩进），用于块标量结束判断。
fn skill_frontmatter_root_key_line(line: &str) -> bool {
    let t = line.trim_start();
    if t.is_empty() || t.starts_with('#') {
        return false;
    }
    if line.starts_with(' ') || line.starts_with('\t') {
        return false;
    }
    let Some((k, _)) = t.split_once(':') else {
        return false;
    };
    let k = k.trim();
    !k.is_empty()
        && k.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// 将块标量各行去掉公共前导空白；`fold` 为 true 时按 YAML `>` 的简化语义把行合并为单段空格分隔。
fn skill_description_format_block(lines: &[String], fold: bool) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let non_empty: Vec<&String> = lines.iter().filter(|l| !l.trim().is_empty()).collect();
    let min_indent = if non_empty.is_empty() {
        0usize
    } else {
        non_empty
            .iter()
            .map(|l| l.chars().take_while(|c| *c == ' ' || *c == '\t').count())
            .min()
            .unwrap_or(0)
    };
    let dedented: Vec<String> = lines
        .iter()
        .map(|l| {
            if l.trim().is_empty() {
                String::new()
            } else {
                l.chars().skip(min_indent).collect::<String>()
            }
        })
        .collect();
    if fold {
        dedented
            .iter()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        dedented.join("\n")
    }
}

/// `SKILL.md` 首段 YAML frontmatter 中的 `description:`（与 Claude Code 技能约定一致）。
/// 支持：单行标量、引号包裹、`|` / `|-` / `>` / `>-` 块标量、以及 `description:` 后仅缩进续行（隐式块）。
pub(crate) fn parse_skill_md_frontmatter_description(text: &str) -> Option<String> {
    let normalized = text.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    if lines.is_empty() || lines[0].trim() != "---" {
        return None;
    }
    let mut end_idx: Option<usize> = None;
    for (i, line) in lines.iter().enumerate().skip(1) {
        if line.trim() == "---" {
            end_idx = Some(i);
            break;
        }
    }
    let e = end_idx?;
    let fm: &[&str] = &lines[1..e];

    for (idx, line) in fm.iter().enumerate() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let Some((k, rest)) = t.split_once(':') else {
            continue;
        };
        if k.trim() != "description" {
            continue;
        }

        let mut first = rest;
        if let Some(pos) = first.find(" #") {
            first = &first[..pos];
        }
        let first_trim = first.trim();

        if first_trim.starts_with('|') || first_trim.starts_with('>') {
            let fold = first_trim.starts_with('>');
            let mut raw: Vec<String> = Vec::new();
            for ln in fm.iter().skip(idx + 1) {
                if skill_frontmatter_root_key_line(ln) {
                    break;
                }
                raw.push((*ln).to_string());
            }
            let out = skill_description_format_block(&raw, fold);
            let out = out.trim().to_string();
            if !out.is_empty() {
                return Some(out);
            }
            continue;
        }

        if first_trim.is_empty() {
            let mut raw: Vec<String> = Vec::new();
            for ln in fm.iter().skip(idx + 1) {
                if skill_frontmatter_root_key_line(ln) {
                    break;
                }
                if ln.trim().is_empty() {
                    if raw.is_empty() {
                        continue;
                    }
                    raw.push(String::new());
                    continue;
                }
                let indent = ln.chars().take_while(|c| *c == ' ' || *c == '\t').count();
                if indent == 0 && !raw.is_empty() {
                    break;
                }
                raw.push((*ln).to_string());
            }
            let out = skill_description_format_block(&raw, false);
            let out = out.trim().to_string();
            if !out.is_empty() {
                return Some(out);
            }
            continue;
        }

        let mut val = first_trim.to_string();
        if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            val = val[1..val.len() - 1].trim().to_string();
        } else if let Some(i) = val.find(" #") {
            val = val[..i].trim_end().to_string();
        }
        if !val.is_empty() {
            return Some(val);
        }
    }
    None
}

fn read_command_markdown_description(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    parse_skill_md_frontmatter_description(&text).or_else(|| skill_preview_from_markdown(&text))
}

fn resolve_skill_markdown_path(skill_dir: &Path) -> Option<PathBuf> {
    let canonical = skill_dir.join("SKILL.md");
    if canonical.is_file() {
        return Some(canonical);
    }
    let Ok(entries) = fs::read_dir(skill_dir) else {
        return None;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.eq_ignore_ascii_case("skill.md") {
            return Some(path);
        }
    }
    None
}

/// 读取技能目录的 `SKILL.md`（不区分大小写）与描述；Codex 用户级技能复用同一解析。
pub(crate) fn read_claude_skill_entry(skill_dir: &Path) -> (bool, Option<String>) {
    let Some(md) = resolve_skill_markdown_path(skill_dir) else {
        return (false, None);
    };
    let Ok(text) = fs::read_to_string(&md) else {
        return (true, None);
    };
    let desc = parse_skill_md_frontmatter_description(&text)
        .or_else(|| skill_preview_from_markdown(&text));
    (true, desc)
}

pub(crate) fn count_skill_files_recursive(dir: &Path) -> usize {
    let mut total = 0usize;
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let p = entry.path();
        if ft.is_file() {
            total += 1;
        } else if ft.is_dir() {
            total += count_skill_files_recursive(&p);
        }
    }
    total
}

fn command_skill_name_from_relative(rel: &Path) -> Option<String> {
    let rel_no_ext = rel.with_extension("");
    let parts: Vec<String> = rel_no_ext
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(segment) => {
                let segment = segment.to_string_lossy();
                if segment.is_empty() {
                    None
                } else {
                    Some(segment.into_owned())
                }
            }
            _ => None,
        })
        .collect();
    if parts.is_empty() {
        return None;
    }
    let name = parts.join(":");
    if name.is_empty() || validate_claude_skill_name(&name).is_err() {
        None
    } else {
        Some(name)
    }
}

fn list_claude_command_skills_under_dir(commands_dir: &Path) -> Result<Vec<ClaudeProjectSkill>, String> {
    if !commands_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();

    fn walk(root: &Path, dir: &Path, out: &mut Vec<ClaudeProjectSkill>) -> Result<(), String> {
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            let ft = entry.file_type().map_err(|e| e.to_string())?;
            if ft.is_dir() {
                walk(root, &path, out)?;
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let is_md = path
                .extension()
                .and_then(|x| x.to_str())
                .map(|x| x.eq_ignore_ascii_case("md"))
                .unwrap_or(false);
            if !is_md {
                continue;
            }
            let rel = match path.strip_prefix(root) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let Some(name) = command_skill_name_from_relative(rel) else {
                continue;
            };
            let description = read_command_markdown_description(&path);
            let is_symlink = crate::skills::source::is_symlink(&path);
            let command_rel_path = rel.to_string_lossy().replace('\\', "/");
            out.push(ClaudeProjectSkill {
                name,
                entry_kind: Some("command".to_string()),
                command_rel_path: Some(command_rel_path),
                has_skill_md: false,
                description,
                file_count: 1,
                plugin_cache_rel_path: None,
                plugin_cache_root: None,
                source: Some(crate::skills::source::SkillSource::Custom),
                is_symlink,
                skill_scope: Some("project".to_string()),
                skill_root_path: Some(skill_dir_root_path(&path)),
            });
        }
        Ok(())
    }

    walk(commands_dir, commands_dir, &mut out)?;
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClaudeProjectSkill {
    pub(crate) name: String,
    /// `skill` = 仓库 `.claude/skills/{name}/`；`command` = 仓库 `.claude/commands/` 下 Markdown 命令文件。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) entry_kind: Option<String>,
    /// `entry_kind == command` 时：相对 `.claude/commands/` 的路径（含 `.md`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) command_rel_path: Option<String>,
    pub(crate) has_skill_md: bool,
    pub(crate) description: Option<String>,
    pub(crate) file_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) plugin_cache_rel_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) plugin_cache_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) source: Option<crate::skills::source::SkillSource>,
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    pub(crate) is_symlink: bool,
    /// `project` = 仓库 `.claude/skills`；`user` = 用户级 `~/.claude/skills`（或自定义配置目录下 `skills`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) skill_scope: Option<String>,
    /// 技能目录绝对路径，便于前端打开文件夹与展示路径。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) skill_root_path: Option<String>,
}

pub(crate) fn skill_dir_root_path(path: &Path) -> String {
    fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn list_claude_skills_under_dir(
    skills_dir: &Path,
    skill_scope: Option<&str>,
) -> Result<Vec<ClaudeProjectSkill>, String> {
    if !skills_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(skills_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if validate_claude_skill_name(&name).is_err() {
            continue;
        }
        let (has_skill_md, description) = read_claude_skill_entry(&entry.path());
        // 用户级 ~/.claude/skills：无 SKILL.md / skill.md 的目录不视为技能（避免空目录占位）。
        if skill_scope == Some("user") && !has_skill_md {
            continue;
        }
        let file_count = count_skill_files_recursive(&entry.path());
        let path = entry.path();
        let (skill_source, _) = crate::skills::source::classify(&path);
        let is_symlink = crate::skills::source::is_symlink(&path);
        out.push(ClaudeProjectSkill {
            name,
            entry_kind: Some("skill".to_string()),
            command_rel_path: None,
            has_skill_md,
            description,
            file_count,
            plugin_cache_rel_path: None,
            plugin_cache_root: None,
            source: Some(skill_source),
            is_symlink,
            skill_scope: skill_scope.map(str::to_string),
            skill_root_path: Some(skill_dir_root_path(&path)),
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

#[tauri::command]
pub(crate) async fn list_claude_project_skills(
    project_path: String,
) -> Result<Vec<ClaudeProjectSkill>, String> {
    crate::blocking_ipc::run_blocking("list_claude_project_skills", move || {
        list_claude_project_skills_blocking(project_path)
    })
    .await
}

pub(crate) fn list_claude_project_skills_blocking(
    project_path: String,
) -> Result<Vec<ClaudeProjectSkill>, String> {
    let skills_dir = project_claude_skills_dir(&project_path)?;
    let commands_dir = project_claude_commands_dir(&project_path)?;
    let mut out = list_claude_skills_under_dir(&skills_dir, Some("project"))?;
    let mut seen: HashSet<String> = out.iter().map(|s| s.name.to_lowercase()).collect();
    for cmd in list_claude_command_skills_under_dir(&commands_dir)? {
        let key = cmd.name.to_lowercase();
        if seen.insert(key) {
            out.push(cmd);
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// 用户级 `~/.claude/skills/`（与官方 `skills` CLI `-g` 一致；自定义目录时同步切换）。
#[tauri::command]
pub(crate) async fn list_claude_user_skills() -> Result<Vec<ClaudeProjectSkill>, String> {
    crate::blocking_ipc::run_blocking("list_claude_user_skills", move || {
        list_claude_user_skills_blocking()
    })
    .await
}

pub(crate) fn list_claude_user_skills_blocking() -> Result<Vec<ClaudeProjectSkill>, String> {
    let skills_dir = crate::claude_config_dir::user_claude_dir().join("skills");
    list_claude_skills_under_dir(&skills_dir, Some("user"))
}

pub(super) fn install_ref_from_cache_rel(rel: &str) -> Option<String> {
    let parts: Vec<&str> = rel
        .trim()
        .trim_matches('/')
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() < 2 {
        return None;
    }
    Some(format!("{}@{}", parts[1], parts[0]))
}

fn annotate_plugin_slash_entry(
    mut skill: ClaudeProjectSkill,
    cache_rel: &str,
    plugin_root: &Path,
    _install_ref: &str,
) -> ClaudeProjectSkill {
    skill.plugin_cache_rel_path = Some(cache_rel.to_string());
    skill.plugin_cache_root = Some(skill_dir_root_path(plugin_root));
    skill.source = Some(crate::skills::source::SkillSource::Builtin);
    skill.skill_scope = Some("plugin".to_string());
    skill
}

fn list_plugin_slash_entries_from_root(
    plugin_root: &Path,
    cache_rel: &str,
    install_ref: &str,
) -> Result<Vec<ClaudeProjectSkill>, String> {
    let mut out = Vec::new();
    let skills_dir = plugin_root.join("skills");
    let commands_dir = plugin_root.join("commands");

    if skills_dir.is_dir() {
        for row in list_claude_skills_under_dir(&skills_dir, Some("plugin"))? {
            out.push(annotate_plugin_slash_entry(row, cache_rel, plugin_root, install_ref));
        }
    }
    for row in list_claude_command_skills_under_dir(&commands_dir)? {
        out.push(annotate_plugin_slash_entry(row, cache_rel, plugin_root, install_ref));
    }
    Ok(out)
}

pub(crate) fn list_claude_plugin_cache_skills_sync(
    repository_path: Option<&str>,
) -> Result<Vec<ClaudeProjectSkill>, String> {
    let roots = super::plugin_market::enumerate_enabled_plugin_install_roots(repository_path)?;
    let mut out = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();

    for (install_ref, cache_rel, plugin_root) in roots {
        for row in list_plugin_slash_entries_from_root(&plugin_root, &cache_rel, &install_ref)? {
            let key = row.name.to_lowercase();
            if seen_names.insert(key) {
                out.push(row);
            }
        }
    }

    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// 枚举已启用插件在 `~/.claude/plugins/cache/**` 中注册的 skills / commands 斜杠命令。
#[tauri::command]
pub(crate) async fn list_claude_plugin_cache_skills(
    repository_path: Option<String>,
) -> Result<Vec<ClaudeProjectSkill>, String> {
    crate::blocking_ipc::run_blocking("list_claude_plugin_cache_skills", move || {
        list_claude_plugin_cache_skills_blocking(repository_path)
    })
    .await
}

pub(crate) fn list_claude_plugin_cache_skills_blocking(
    repository_path: Option<String>,
) -> Result<Vec<ClaudeProjectSkill>, String> {
    list_claude_plugin_cache_skills_sync(repository_path.as_deref())
}

#[cfg(test)]
mod plugin_cache_skill_tests {
    use super::command_skill_name_from_relative;
    use super::install_ref_from_cache_rel;
    use super::read_command_markdown_description;
    use std::io::Write;
    use std::path::Path;

    #[test]
    fn install_ref_from_cache_rel_parses_marketplace_and_plugin() {
        assert_eq!(
            install_ref_from_cache_rel("omc/oh-my-claudecode/4.14.6").as_deref(),
            Some("oh-my-claudecode@omc")
        );
        assert_eq!(
            install_ref_from_cache_rel("claude-code-plugins/code-review").as_deref(),
            Some("code-review@claude-code-plugins")
        );
    }

    #[test]
    fn command_skill_name_from_relative_joins_nested_paths_with_colon() {
        assert_eq!(
            command_skill_name_from_relative(Path::new("loom/init.md")).as_deref(),
            Some("loom:init")
        );
        assert_eq!(
            command_skill_name_from_relative(Path::new("loom:init.md")).as_deref(),
            Some("loom:init")
        );
        assert_eq!(
            command_skill_name_from_relative(Path::new("foo/bar/baz.md")).as_deref(),
            Some("foo:bar:baz")
        );
    }

    #[test]
    fn read_command_markdown_description_prefers_frontmatter() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("loom.md");
        let mut file = std::fs::File::create(&path).expect("create command md");
        writeln!(file, "---").expect("write frontmatter");
        writeln!(file, "description: 初始化 Loom 项目").expect("write description");
        writeln!(file, "---").expect("write frontmatter end");
        writeln!(file, "# Loom Init").expect("write heading");
        assert_eq!(
            read_command_markdown_description(&path).as_deref(),
            Some("初始化 Loom 项目")
        );
    }
}

#[tauri::command]
pub(crate) fn create_claude_project_skill(
    project_path: String,
    skill_name: String,
) -> Result<(), String> {
    validate_claude_skill_name(&skill_name)?;
    let skill_name = skill_name.trim().to_string();
    let skills_dir = project_claude_skills_dir(&project_path)?;
    let target = skills_dir.join(&skill_name);
    if target.exists() {
        return Err(format!("技能已存在: {}", skill_name));
    }
    fs::create_dir_all(&skills_dir).map_err(|e| e.to_string())?;
    fs::create_dir(&target).map_err(|e| e.to_string())?;
    let body = format!(
        "---\nname: {}\ndescription: 在此填写技能简介\n---\n\n# {}\n\n在此编写技能说明。\n",
        skill_name, skill_name
    );
    fs::write(target.join("SKILL.md"), body).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn delete_claude_project_skill(
    project_path: String,
    skill_name: String,
) -> Result<(), String> {
    crate::blocking_ipc::run_blocking("delete_claude_project_skill", move || {
        delete_claude_project_skill_blocking(project_path, skill_name)
    })
    .await
}

pub(crate) fn delete_claude_project_skill_blocking(
    project_path: String,
    skill_name: String,
) -> Result<(), String> {
    validate_claude_skill_name(&skill_name)?;
    let skill_name = skill_name.trim().to_string();
    let skills_dir = project_claude_skills_dir(&project_path)?;
    let target = skills_dir.join(&skill_name);
    if !target.is_dir() {
        return Err(format!("未找到技能: {}", skill_name));
    }
    let skills_canon = fs::canonicalize(&skills_dir).map_err(|e| e.to_string())?;
    let target_canon = fs::canonicalize(&target).map_err(|e| e.to_string())?;
    if !target_canon.starts_with(&skills_canon) {
        return Err("路径校验失败".to_string());
    }
    fs::remove_dir_all(&target_canon).map_err(|e| e.to_string())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClaudeProjectSkillFileEntry {
    path: String,
    is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    size_bytes: Option<u64>,
}

fn project_claude_skill_dir(project_path: &str, skill_name: &str) -> Result<PathBuf, String> {
    validate_claude_skill_name(skill_name)?;
    let skill_name = skill_name.trim();
    let skills_dir = project_claude_skills_dir(project_path)?;
    let target = skills_dir.join(skill_name);
    if !target.is_dir() {
        return Err(format!("未找到技能: {}", skill_name));
    }
    let skills_canon = fs::canonicalize(&skills_dir).map_err(|e| e.to_string())?;
    let target_canon = fs::canonicalize(&target).map_err(|e| e.to_string())?;
    if !target_canon.starts_with(&skills_canon) {
        return Err("路径校验失败".to_string());
    }
    Ok(target_canon)
}

fn parse_skill_relative_path(rel: &str) -> Result<Vec<String>, String> {
    let s = rel.trim().replace('\\', "/");
    if s.is_empty() {
        return Err("路径不能为空".to_string());
    }
    if s.len() > 512 {
        return Err("路径过长".to_string());
    }
    let parts: Vec<&str> = s.split('/').filter(|x| !x.is_empty()).collect();
    if parts.is_empty() {
        return Err("路径不能为空".to_string());
    }
    for p in &parts {
        if *p == "." || *p == ".." {
            return Err("路径中含非法段".to_string());
        }
    }
    Ok(parts.into_iter().map(|x| x.to_string()).collect())
}

fn skill_join_parts(skill_root: &Path, parts: &[String]) -> PathBuf {
    let mut out = skill_root.to_path_buf();
    for seg in parts {
        out.push(seg);
    }
    out
}

#[tauri::command]
pub(crate) async fn list_claude_project_skill_files(
    project_path: String,
    skill_name: String,
) -> Result<Vec<ClaudeProjectSkillFileEntry>, String> {
    crate::blocking_ipc::run_blocking("list_claude_project_skill_files", move || {
        list_claude_project_skill_files_blocking(project_path, skill_name)
    })
    .await
}

pub(crate) fn list_claude_project_skill_files_blocking(
    project_path: String,
    skill_name: String,
) -> Result<Vec<ClaudeProjectSkillFileEntry>, String> {
    let skill_root = project_claude_skill_dir(&project_path, &skill_name)?;
    let mut out = Vec::new();

    fn walk(
        root: &Path,
        dir: &Path,
        out: &mut Vec<ClaudeProjectSkillFileEntry>,
    ) -> Result<(), String> {
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
            let rel = path
                .strip_prefix(root)
                .map_err(|_| "路径前缀异常".to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            if meta.is_dir() {
                out.push(ClaudeProjectSkillFileEntry {
                    path: rel,
                    is_dir: true,
                    size_bytes: None,
                });
                walk(root, &path, out)?;
            } else if meta.is_file() {
                out.push(ClaudeProjectSkillFileEntry {
                    path: rel,
                    is_dir: false,
                    size_bytes: Some(meta.len()),
                });
            }
        }
        Ok(())
    }

    walk(&skill_root, &skill_root, &mut out)?;
    out.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    Ok(out)
}

#[tauri::command]
pub(crate) fn get_claude_project_skill_file(
    project_path: String,
    skill_name: String,
    relative_path: String,
) -> Result<String, String> {
    let skill_root = project_claude_skill_dir(&project_path, &skill_name)?;
    let parts = parse_skill_relative_path(&relative_path)?;
    let path = skill_join_parts(&skill_root, &parts);
    if !path.is_file() {
        return Err("不是文件或文件不存在".to_string());
    }
    let canon = fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if !canon.starts_with(&skill_root) {
        return Err("路径越界".to_string());
    }
    fs::read_to_string(&canon).map_err(|_| "文件不是 UTF-8 文本或无法读取".to_string())
}

#[tauri::command]
pub(crate) fn save_claude_project_skill_file(
    project_path: String,
    skill_name: String,
    relative_path: String,
    content: String,
) -> Result<(), String> {
    let skill_root = project_claude_skill_dir(&project_path, &skill_name)?;
    let parts = parse_skill_relative_path(&relative_path)?;
    let path = skill_join_parts(&skill_root, &parts);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, content).map_err(|e| e.to_string())?;
    let canon = fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if !canon.starts_with(&skill_root) {
        return Err("路径越界".to_string());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn delete_claude_project_skill_file(
    project_path: String,
    skill_name: String,
    relative_path: String,
) -> Result<(), String> {
    crate::blocking_ipc::run_blocking("delete_claude_project_skill_file", move || {
        delete_claude_project_skill_file_blocking(project_path, skill_name, relative_path)
    })
    .await
}

pub(crate) fn delete_claude_project_skill_file_blocking(
    project_path: String,
    skill_name: String,
    relative_path: String,
) -> Result<(), String> {
    let skill_root = project_claude_skill_dir(&project_path, &skill_name)?;
    let parts = parse_skill_relative_path(&relative_path)?;
    let path = skill_join_parts(&skill_root, &parts);
    if !path.exists() {
        return Err("路径不存在".to_string());
    }
    let canon = fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if !canon.starts_with(&skill_root) {
        return Err("路径越界".to_string());
    }
    let meta = fs::metadata(&canon).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        fs::remove_dir_all(&canon).map_err(|e| e.to_string())?;
    } else {
        fs::remove_file(&canon).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn run_formatter_command(bin: &str, args: &[&str], input: &str) -> Result<String, String> {
    let mut child = Command::new(bin)
        .args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|_| format!("未找到格式化工具：{}", bin))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(input.as_bytes())
            .map_err(|e| format!("写入格式化器 stdin 失败: {}", e))?;
    }

    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待格式化器输出失败: {}", e))?;

    if out.status.success() {
        String::from_utf8(out.stdout).map_err(|_| "格式化输出不是 UTF-8 文本".to_string())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if err.is_empty() {
            Err(format!("格式化失败：{}", bin))
        } else {
            Err(err)
        }
    }
}

#[tauri::command]
pub(crate) fn format_claude_project_skill_file(
    project_path: String,
    skill_name: String,
    relative_path: String,
    content: String,
) -> Result<String, String> {
    let _skill_root = project_claude_skill_dir(&project_path, &skill_name)?;
    let parts = parse_skill_relative_path(&relative_path)?;
    let rel = parts.join("/");
    let ext = Path::new(&rel)
        .extension()
        .and_then(|x| x.to_str())
        .map(|x| x.to_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "md" | "markdown" | "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "json" | "yml"
        | "yaml" => run_formatter_command("prettier", &["--stdin-filepath", &rel], &content),
        "py" => run_formatter_command("ruff", &["format", "-"], &content),
        "sh" | "bash" | "zsh" => run_formatter_command("shfmt", &[], &content),
        _ => Err("该文件类型暂不支持格式化（支持 md/js/py/sh）".to_string()),
    }
}
