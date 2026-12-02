//! 仓库深度检查与仓库智能体一站式创建/配置/绑定/启用/入队编排。
//!
//! 供 `wise-collab repository inspect`、`wise-collab agent provision-repo` 及 `agent.create` / `agent.bind` 复用，
//! 确保通过对话即可完成「发现仓库 → 读取技术栈与规范 → 创建/更新并绑定仓库智能体 → 检查启用 → 加入团队」全链路。

use std::collections::BTreeSet;
use std::path::Path;
use std::process::Command;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::agents::{
    self, AgentConfig, BindAgentInput, CreateAgentInput, KnowledgeRef, McpBinding, MemoryPolicy,
    RunPolicy, SkillBinding, UpdateAgentInput,
};
use super::bot_workbench::{self, UpdateBotRosterPrefsInput};
use super::error::{codes, CResult, CollabError};
use super::groups;
use super::runtime::{self, CapabilityMatrix, VERIFIED};
use super::util::{new_id, now_ms, truncate_chars};
use super::{RepoDirectory, RepoInfo};

const WISE_DEFAULT_CONFIG_KEY: &str = "wise.defaultConfig.v1";
const WISE_ENGINE_MODEL_DEFAULTS_KEY: &str = "wise.executionEngineModelDefaults.v1";
const MAX_DOC_CHARS: usize = 3_000;
const MAX_TOP_ENTRIES: usize = 40;

fn str_field<'a>(body: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| body.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn known_mcps(conn: &Connection) -> CResult<Vec<String>> {
    Ok(crate::mcp::storage::list(conn)
        .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?
        .iter()
        .filter(|s| s.enabled)
        .flat_map(|s| [s.id.clone(), s.name.clone()])
        .collect())
}

fn normalize_engine_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "claude".to_string();
    }
    if trimmed == "codex" {
        return "codex-rpc".to_string();
    }
    trimmed.to_string()
}

fn engine_supports_strict_isolation(matrix: &CapabilityMatrix, engine_id: &str) -> bool {
    let Some(cap) = matrix.get(engine_id) else {
        return false;
    };
    cap.independent_instructions == VERIFIED
        && cap.mcp_restriction == VERIFIED
        && cap.memory_isolation == VERIFIED
        && cap.skill_mount == VERIFIED
}

/// Reads Wise's persisted default execution engine and default model from `app_settings`,
/// preferring an engine with verified collaboration isolation.
pub fn preferred_collab_engine(conn: &Connection, matrix: &CapabilityMatrix) -> (String, Option<String>) {
    let default_engine = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            params![WISE_DEFAULT_CONFIG_KEY],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| {
            v.get("defaultExecutionEngine")
                .and_then(Value::as_str)
                .map(normalize_engine_id)
        });

    let model_defaults = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            params![WISE_ENGINE_MODEL_DEFAULTS_KEY],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());

    let engine = match default_engine {
        Some(ref e) if engine_supports_strict_isolation(matrix, e) => e.clone(),
        Some(ref e) => {
            if engine_supports_strict_isolation(matrix, "codex-rpc") {
                "codex-rpc".to_string()
            } else if engine_supports_strict_isolation(matrix, "claude") {
                "claude".to_string()
            } else {
                e.clone()
            }
        }
        None => {
            if engine_supports_strict_isolation(matrix, "claude") {
                "claude".to_string()
            } else if engine_supports_strict_isolation(matrix, "codex-rpc") {
                "codex-rpc".to_string()
            } else {
                "claude".to_string()
            }
        }
    };

    let model = model_defaults.as_ref().and_then(|map| {
        map.get(&engine)
            .or_else(|| {
                if engine == "codex-rpc" {
                    map.get("codex")
                } else {
                    None
                }
            })
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    });

    (engine, model)
}

/// Resolves a repository from Wise's `RepoDirectory` by `repositoryId`, `repositoryPath`/`path`, or `repositoryName`/`name`.
pub fn resolve_repository<'a>(repos: &'a RepoDirectory, body: &Value) -> CResult<&'a RepoInfo> {
    if let Some(id) = body.get("repositoryId").and_then(Value::as_i64) {
        return repos.get(&id).ok_or_else(|| {
            CollabError::not_found("仓库", &id.to_string())
        });
    }

    if let Some(raw_path) = str_field(body, &["repositoryPath", "path"]) {
        let target_canon = std::fs::canonicalize(raw_path).ok();
        let normalized_raw = raw_path.trim_end_matches('/');
        for repo in repos.values() {
            if repo.path.trim_end_matches('/') == normalized_raw {
                return Ok(repo);
            }
            if let (Some(ref target), Ok(repo_canon)) = (&target_canon, std::fs::canonicalize(&repo.path)) {
                if *target == repo_canon {
                    return Ok(repo);
                }
            }
        }
        return Err(CollabError::not_found("仓库路径", raw_path));
    }

    let query = str_field(body, &["repositoryName", "repository", "name", "query"])
        .ok_or_else(|| CollabError::invalid("缺少 repositoryId、repositoryName 或 repositoryPath"))?;
    let query_lower = query.to_lowercase();

    let mut exact: Vec<&RepoInfo> = repos
        .values()
        .filter(|r| {
            let basename = Path::new(&r.path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            r.name.eq_ignore_ascii_case(query)
                || r.name.to_lowercase() == query_lower
                || basename.eq_ignore_ascii_case(query)
                || basename.to_lowercase() == query_lower
        })
        .collect();
    exact.sort_by_key(|r| r.id);
    if exact.len() == 1 {
        return Ok(exact[0]);
    }
    if exact.len() > 1 {
        let candidates: Vec<String> = exact
            .iter()
            .map(|r| format!("#{} {} ({})", r.id, r.name, r.path))
            .collect();
        return Err(CollabError::invalid(format!(
            "匹配到多个同名仓库「{query}」，请指定 repositoryId：{}",
            candidates.join("；")
        )));
    }

    let mut fuzzy: Vec<&RepoInfo> = repos
        .values()
        .filter(|r| {
            let basename = Path::new(&r.path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            r.name.to_lowercase().contains(&query_lower)
                || basename.to_lowercase().contains(&query_lower)
        })
        .collect();
    fuzzy.sort_by_key(|r| r.id);
    match fuzzy.len() {
        1 => Ok(fuzzy[0]),
        0 => Err(CollabError::not_found(
            "仓库",
            &format!("{query}（可先调用 wise-collab repository list 查看已登记仓库，或用 repository add 登记本地路径）"),
        )),
        _ => {
            let candidates: Vec<String> = fuzzy
                .iter()
                .map(|r| format!("#{} {} ({})", r.id, r.name, r.path))
                .collect();
            Err(CollabError::invalid(format!(
                "仓库名称「{query}」命中多个候选，请明确指定 repositoryId：{}",
                candidates.join("；")
            )))
        }
    }
}

/// Ensures the given repository belongs to a Wise project, reusing an existing project when available
/// or creating and attaching a dedicated project named after the repository.
pub fn ensure_repository_project(
    conn: &Connection,
    repo: &RepoInfo,
    explicit_project_id: Option<&str>,
) -> CResult<String> {
    let now = now_ms();
    if let Some(pid) = explicit_project_id.map(str::trim).filter(|s| !s.is_empty()) {
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
                params![pid],
                |r| r.get(0),
            )?;
        if !exists {
            return Err(CollabError::not_found("项目", pid));
        }
        if !agents::repository_in_project(conn, pid, repo.id)? {
            conn.execute(
                "INSERT OR IGNORE INTO project_repositories (project_id, repository_id, created_at, display_order)
                 SELECT ?1, ?2, ?3,
                        COALESCE((SELECT MAX(pr.display_order) FROM project_repositories pr WHERE pr.project_id = ?1), -1) + 1",
                params![pid, repo.id, now],
            )?;
            conn.execute(
                "UPDATE projects SET updated_at = ?1 WHERE id = ?2",
                params![now, pid],
            )?;
        }
        return Ok(pid.to_string());
    }

    if let Some(existing_pid) = conn
        .query_row(
            "SELECT pr.project_id
             FROM project_repositories pr
             JOIN projects p ON p.id = pr.project_id
             WHERE pr.repository_id = ?1
             ORDER BY p.updated_at DESC, pr.project_id ASC
             LIMIT 1",
            params![repo.id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(existing_pid);
    }

    let pid = new_id("proj");
    let project_name = if repo.name.trim().is_empty() {
        format!("repo-{}", repo.id)
    } else {
        repo.name.trim().to_string()
    };
    conn.execute(
        "INSERT INTO projects (id, name, created_at, updated_at, icon_display_name, icon_color)
         VALUES (?1, ?2, ?3, ?3, NULL, NULL)",
        params![pid, project_name, now],
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO project_repositories (project_id, repository_id, created_at, display_order)
         VALUES (?1, ?2, ?3, 0)",
        params![pid, repo.id, now],
    )?;
    Ok(pid)
}

fn read_text_excerpt(path: &Path, limit: usize) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(truncate_chars(trimmed, limit))
}

fn inspect_git(repo_path: &Path) -> Value {
    if !repo_path.join(".git").exists() {
        return json!({ "isGitRepo": false });
    }
    let run_git = |args: &[&str]| -> Option<String> {
        let output = Command::new("git")
            .arg("-C")
            .arg(repo_path)
            .args(args)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    };
    let branch = run_git(&["rev-parse", "--abbrev-ref", "HEAD"]);
    let recent_commits: Vec<String> = run_git(&["log", "-n", "5", "--pretty=format:%h %s"])
        .map(|s| s.lines().map(str::to_string).collect())
        .unwrap_or_default();
    json!({
        "isGitRepo": true,
        "branch": branch,
        "recentCommits": recent_commits,
    })
}

/// Deeply inspects a local Wise repository so an agent (or auto-provisioner) can craft a high-quality,
/// repo-specific `SOUL.md`, `AGENTS.md`, skills, and verification commands.
pub fn inspect_repository(
    conn: &Connection,
    repos: &RepoDirectory,
    body: &Value,
) -> CResult<Value> {
    let repo = resolve_repository(repos, body)?;
    let root = Path::new(&repo.path);
    if !root.is_dir() {
        return Err(CollabError::state(format!(
            "仓库目录不存在或不可访问：{}",
            repo.path
        )));
    }

    let skip_dirs = [
        ".git",
        "node_modules",
        "target",
        "dist",
        "build",
        ".next",
        ".nuxt",
        "__pycache__",
        ".venv",
        ".idea",
        ".DS_Store",
    ];
    let mut entries = Vec::new();
    if let Ok(rd) = std::fs::read_dir(root) {
        let mut items: Vec<(bool, String)> = rd
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_str()?.to_string();
                if skip_dirs.contains(&name.as_str()) {
                    return None;
                }
                let is_dir = e.file_type().ok().map(|t| t.is_dir()).unwrap_or(false);
                Some((is_dir, name))
            })
            .collect();
        items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        for (is_dir, name) in items.into_iter().take(MAX_TOP_ENTRIES) {
            entries.push(if is_dir { format!("{name}/") } else { name });
        }
    }

    let mut tech_stack: BTreeSet<String> = BTreeSet::new();
    let mut recommended_commands: Vec<String> = Vec::new();
    let mut manifests = serde_json::Map::new();

    // Node / JS / TS
    let pkg_path = root.join("package.json");
    if let Ok(raw) = std::fs::read_to_string(&pkg_path) {
        if let Ok(pkg) = serde_json::from_str::<Value>(&raw) {
            let pm = if root.join("bun.lock").is_file() || root.join("bun.lockb").is_file() {
                tech_stack.insert("Bun".into());
                "bun"
            } else if root.join("pnpm-lock.yaml").is_file() {
                tech_stack.insert("pnpm".into());
                "pnpm"
            } else if root.join("yarn.lock").is_file() {
                tech_stack.insert("Yarn".into());
                "yarn"
            } else {
                tech_stack.insert("Node.js".into());
                "npm"
            };
            let mut dep_names: BTreeSet<String> = BTreeSet::new();
            for key in ["dependencies", "devDependencies"] {
                if let Some(obj) = pkg.get(key).and_then(Value::as_object) {
                    for dep in obj.keys() {
                        dep_names.insert(dep.clone());
                    }
                }
            }
            for (needle, label) in [
                ("typescript", "TypeScript"),
                ("react", "React"),
                ("next", "Next.js"),
                ("vue", "Vue"),
                ("nuxt", "Nuxt"),
                ("vite", "Vite"),
                ("svelte", "Svelte"),
                ("tailwindcss", "Tailwind CSS"),
                ("antd", "Ant Design"),
                ("express", "Express"),
                ("@nestjs/core", "NestJS"),
                ("electron", "Electron"),
                ("@tauri-apps/api", "Tauri"),
                ("vitest", "Vitest"),
                ("jest", "Jest"),
                ("playwright", "Playwright"),
            ] {
                if dep_names.contains(needle) {
                    tech_stack.insert(label.into());
                }
            }
            if let Some(scripts) = pkg.get("scripts").and_then(Value::as_object) {
                for script_name in ["test", "typecheck", "lint", "check", "build"] {
                    if scripts.contains_key(script_name) {
                        let cmd = if pm == "bun" && script_name == "test" {
                            "bun test".to_string()
                        } else if pm == "npm" {
                            format!("npm run {script_name}")
                        } else {
                            format!("{pm} run {script_name}")
                        };
                        recommended_commands.push(cmd);
                    }
                }
            }
            manifests.insert(
                "packageJson".into(),
                json!({
                    "name": pkg.get("name"),
                    "description": pkg.get("description"),
                    "scripts": pkg.get("scripts"),
                    "dependencies": pkg.get("dependencies").and_then(Value::as_object).map(|m| m.keys().take(30).cloned().collect::<Vec<_>>()),
                    "devDependencies": pkg.get("devDependencies").and_then(Value::as_object).map(|m| m.keys().take(30).cloned().collect::<Vec<_>>()),
                }),
            );
        }
    }

    // Rust / Cargo / Tauri
    for (rel, label) in [("Cargo.toml", "Cargo.toml"), ("src-tauri/Cargo.toml", "src-tauri/Cargo.toml")] {
        let p = root.join(rel);
        if p.is_file() {
            tech_stack.insert("Rust".into());
            if rel.starts_with("src-tauri") {
                tech_stack.insert("Tauri".into());
                recommended_commands.push("cargo test --manifest-path src-tauri/Cargo.toml".into());
            } else {
                recommended_commands.push("cargo test".into());
            }
            if let Some(excerpt) = read_text_excerpt(&p, 1_500) {
                manifests.insert(label.into(), json!(excerpt));
            }
        }
    }

    // Python
    if root.join("pyproject.toml").is_file() || root.join("requirements.txt").is_file() {
        tech_stack.insert("Python".into());
        if root.join("uv.lock").is_file() {
            tech_stack.insert("uv".into());
            recommended_commands.push("uv run pytest".into());
        } else {
            recommended_commands.push("pytest".into());
        }
        if let Some(excerpt) = read_text_excerpt(&root.join("pyproject.toml"), 1_500) {
            manifests.insert("pyprojectToml".into(), json!(excerpt));
        }
    }

    // Go
    if root.join("go.mod").is_file() {
        tech_stack.insert("Go".into());
        recommended_commands.push("go test ./...".into());
        if let Some(excerpt) = read_text_excerpt(&root.join("go.mod"), 1_000) {
            manifests.insert("goMod".into(), json!(excerpt));
        }
    }

    // Java / Kotlin / Maven / Gradle
    if root.join("pom.xml").is_file() {
        tech_stack.insert("Java / Maven".into());
        recommended_commands.push("mvn test".into());
    }
    if root.join("build.gradle").is_file() || root.join("build.gradle.kts").is_file() {
        tech_stack.insert("Gradle".into());
        recommended_commands.push("./gradlew test".into());
    }

    // Swift / Apple
    if root.join("Package.swift").is_file() {
        tech_stack.insert("Swift".into());
        recommended_commands.push("swift test".into());
    }

    // Docker
    if root.join("Dockerfile").is_file() || root.join("docker-compose.yml").is_file() || root.join("compose.yml").is_file() {
        tech_stack.insert("Docker".into());
    }

    // Native rule files and README
    let mut native_docs = serde_json::Map::new();
    for rel in [
        "README.md",
        "readme.md",
        "CLAUDE.md",
        "AGENTS.md",
        ".claude/CLAUDE.md",
        ".cursorrules",
    ] {
        let p = root.join(rel);
        if p.is_file() {
            if let Some(excerpt) = read_text_excerpt(&p, MAX_DOC_CHARS) {
                native_docs.insert(rel.into(), json!(excerpt));
            }
        }
    }

    // Existing Wise projects containing this repository
    let mut proj_stmt = conn.prepare(
        "SELECT p.id, p.name
         FROM project_repositories pr
         JOIN projects p ON p.id = pr.project_id
         WHERE pr.repository_id = ?1
         ORDER BY p.updated_at DESC, p.id ASC",
    )?;
    let projects: Vec<Value> = proj_stmt
        .query_map(params![repo.id], |r| {
            Ok(json!({ "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)? }))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // Existing agents bound to this repository
    let existing_agents: Vec<Value> = agents::list_bindings_for_repository(conn, repo.id)?
        .into_iter()
        .filter_map(|b| {
            let p = agents::get_agent(conn, &b.agent_id).ok()?;
            if p.status == "archived" {
                return None;
            }
            Some(json!({
                "agentId": p.id,
                "name": p.name,
                "status": p.status,
                "scope": p.draft.scope,
                "engineId": p.draft.engine_id,
                "model": p.draft.model,
                "bindingId": b.id,
                "projectId": b.project_id,
                "isDefault": b.is_default,
                "responsibility": b.responsibility,
                "roleTags": b.role_tags,
            }))
        })
        .collect();

    let matrix = runtime::load_matrix(conn)?;
    let (rec_engine, rec_model) = preferred_collab_engine(conn, &matrix);
    let enabled_mcps: Vec<Value> = crate::mcp::storage::list(conn)
        .unwrap_or_default()
        .into_iter()
        .filter(|s| s.enabled)
        .map(|s| json!({ "serverId": s.id, "name": s.name }))
        .collect();

    Ok(json!({
        "repository": {
            "id": repo.id,
            "name": repo.name,
            "path": repo.path,
            "roleTags": repo.role_tags,
        },
        "topLevelEntries": entries,
        "techStack": tech_stack.into_iter().collect::<Vec<_>>(),
        "recommendedCommands": recommended_commands,
        "manifests": manifests,
        "nativeDocs": native_docs,
        "git": inspect_git(root),
        "projects": projects,
        "existingAgents": existing_agents,
        "recommendedEngine": {
            "engineId": rec_engine,
            "model": rec_model,
            "strictIsolationVerified": engine_supports_strict_isolation(&matrix, &rec_engine),
        },
        "enabledMcps": enabled_mcps,
    }))
}

fn build_default_repo_profile_texts(repo: &RepoInfo, inspection: &Value) -> (String, String, String) {
    let stack: Vec<&str> = inspection["techStack"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let stack_str = if stack.is_empty() {
        "通用软件工程".to_string()
    } else {
        stack.join(" / ")
    };
    let entries: Vec<&str> = inspection["topLevelEntries"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).take(16).collect())
        .unwrap_or_default();
    let cmds: Vec<&str> = inspection["recommendedCommands"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let native_rule_keys: Vec<&str> = inspection["nativeDocs"]
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();

    let description = format!(
        "负责「{}」仓库（{}）的代码理解、架构演进、功能实现、测试验证与团队协作交付。",
        repo.name, stack_str
    );

    let soul_md = format!(
        "# 身份\n\
你是「{name}」仓库的专属仓库智能体（Repository Agent），熟悉该仓库的目录结构、技术栈（{stack}）、工程规范与核心业务。\n\n\
# 核心职责\n\
- 深入理解「{name}」仓库现有代码与架构设计，在动手修改前先阅读相关模块与原生规范文件。\n\
- 承接需求分析、代码实现、Bug 修复、重构优化、单测补齐与构建验证，保证改动最小、清晰、可验证。\n\
- 在团队协作中作为「{name}」仓库的权威代码负责人，及时同步接口契约、影响面与验证结果给其他搭档。\n\n\
# 判断原则\n\
- 仓库原生规则（如 CLAUDE.md / AGENTS.md）与工程约定优先级高于通用习惯。\n\
- 不猜测未读过的代码或配置，先查证再给结论与改动方案。\n\
- 每次改动必须给出可复现的验证命令与真实执行结果。",
        name = repo.name,
        stack = stack_str,
    );

    let mut agents_md = format!(
        "# 「{name}」仓库工作规范\n\n\
- **仓库路径**：`{path}`\n\
- **识别技术栈**：{stack}\n",
        name = repo.name,
        path = repo.path,
        stack = stack_str,
    );
    if !entries.is_empty() {
        agents_md.push_str(&format!("- **顶层结构**：{}\n", entries.join("、")));
    }
    if !native_rule_keys.is_empty() {
        agents_md.push_str(&format!(
            "- **原生文档/规范**：修改前先阅读仓库内 `{}`。\n",
            native_rule_keys.join("`、`")
        ));
    }
    if !cmds.is_empty() {
        agents_md.push_str(&format!(
            "- **推荐验证命令**：`{}`（涉及代码修改后务必运行对应检查与测试）。\n",
            cmds.join("` / `")
        ));
    }
    agents_md.push_str(
        "\n## 协作与安全边界\n\
- 仅在「本仓库」内执行代码修改；涉及其他仓库或跨角色工作时，通过团队消息 `@成员` 或 A2A 协作交接。\n\
- 严禁未经人工确认强推主干分支、删除重要数据或泄露密钥凭证。\n\
- 输出结论时明确列出涉及的文件路径、核心改动、验证命令与结果摘要。\n",
    );

    (description, soul_md, agents_md)
}

fn resolve_target_group_id(conn: &Connection, body: &Value) -> CResult<Option<String>> {
    if let Some(gid) = str_field(body, &["groupId", "teamId"]) {
        let _ = groups::get(conn, gid)?;
        return Ok(Some(gid.to_string()));
    }
    let Some(name) = str_field(body, &["groupName", "teamName"]) else {
        return Ok(None);
    };
    let all = groups::list(conn)?;
    let query_lower = name.to_lowercase();
    let exact: Vec<&Value> = all
        .iter()
        .filter(|g| {
            g["name"]
                .as_str()
                .map(|n| n.eq_ignore_ascii_case(name) || n.to_lowercase() == query_lower)
                .unwrap_or(false)
        })
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0]["id"].as_str().map(str::to_string));
    }
    let fuzzy: Vec<&Value> = all
        .iter()
        .filter(|g| {
            g["name"]
                .as_str()
                .map(|n| n.to_lowercase().contains(&query_lower))
                .unwrap_or(false)
        })
        .collect();
    match fuzzy.len() {
        1 => Ok(fuzzy[0]["id"].as_str().map(str::to_string)),
        0 => Err(CollabError::not_found("团队/群组", name)),
        _ => {
            let names: Vec<String> = fuzzy
                .iter()
                .filter_map(|g| {
                    Some(format!(
                        "{} ({})",
                        g["name"].as_str()?,
                        g["id"].as_str()?
                    ))
                })
                .collect();
            Err(CollabError::invalid(format!(
                "匹配到多个团队「{name}」，请指定 groupId：{}",
                names.join("；")
            )))
        }
    }
}

/// One-shot, idempotent repository agent provisioning:
/// resolve repository → inspect tech stack → ensure project → create/update repository agent →
/// bind repository → update roster prefs → publish & materialize → check & enable → optionally join team.
pub fn provision_repo_agent(
    conn: &Connection,
    repos: &RepoDirectory,
    body: &Value,
) -> CResult<Value> {
    let repo = resolve_repository(repos, body)?;
    let inspection = inspect_repository(conn, repos, &json!({ "repositoryId": repo.id }))?;
    let project_id = ensure_repository_project(
        conn,
        repo,
        str_field(body, &["projectId"]),
    )?;

    let (default_desc, default_soul, default_agents_md) =
        build_default_repo_profile_texts(repo, &inspection);

    let explicit_name = str_field(body, &["name", "agentName"]).map(str::to_string);
    let target_name = explicit_name
        .clone()
        .unwrap_or_else(|| format!("{} 仓库智能体", repo.name));
    let description = str_field(body, &["description"])
        .map(str::to_string)
        .unwrap_or(default_desc);
    let avatar_color = str_field(body, &["avatarColor"])
        .map(str::to_string)
        .or_else(|| Some("#0ea5e9".to_string()));

    let matrix = runtime::load_matrix(conn)?;
    let (default_engine, default_model) = preferred_collab_engine(conn, &matrix);
    let explicit_engine = str_field(body, &["engineId"]).or_else(|| {
        body.get("config")
            .and_then(|c| c.get("engineId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    });
    let engine_id = explicit_engine
        .map(normalize_engine_id)
        .unwrap_or(default_engine);
    let model = str_field(body, &["model"])
        .map(str::to_string)
        .or_else(|| {
            body.get("config")
                .and_then(|c| c.get("model"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .or_else(|| if explicit_engine.is_none() { default_model } else { None });

    let soul_md = str_field(body, &["soulMd"])
        .or_else(|| body.get("config").and_then(|c| c.get("soulMd")).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_string)
        .unwrap_or(default_soul);
    let agents_md = str_field(body, &["agentsMd"])
        .or_else(|| body.get("config").and_then(|c| c.get("agentsMd")).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_string)
        .unwrap_or(default_agents_md);

    let skill_bindings: Vec<SkillBinding> = body
        .get("skillBindings")
        .or_else(|| body.get("config").and_then(|c| c.get("skillBindings")))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let mcp_bindings: Vec<McpBinding> = body
        .get("mcpBindings")
        .or_else(|| body.get("config").and_then(|c| c.get("mcpBindings")))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let knowledge_refs: Vec<KnowledgeRef> = body
        .get("knowledgeRefs")
        .or_else(|| body.get("config").and_then(|c| c.get("knowledgeRefs")))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let memory_policy: MemoryPolicy = body
        .get("memoryPolicy")
        .or_else(|| body.get("config").and_then(|c| c.get("memoryPolicy")))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let mut run_policy: RunPolicy = body
        .get("runPolicy")
        .or_else(|| body.get("config").and_then(|c| c.get("runPolicy")))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    // Avoid deadlocking activation when user explicitly picks an engine whose strict isolation is unverified.
    let explicit_isolation = body
        .get("runPolicy")
        .and_then(|r| r.get("isolation"))
        .or_else(|| body.get("config").and_then(|c| c.get("runPolicy")).and_then(|r| r.get("isolation")))
        .is_some();
    if !explicit_isolation && !engine_supports_strict_isolation(&matrix, &engine_id) {
        run_policy.isolation = "best_effort".to_string();
    }

    let config = AgentConfig {
        scope: "repository".to_string(),
        soul_md,
        agents_md,
        knowledge_refs,
        memory_policy,
        skill_bindings,
        mcp_bindings,
        engine_id,
        model,
        run_policy,
        ..Default::default()
    }
    .normalized();

    let update_existing = body
        .get("updateExisting")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let existing_agent = if let Some(aid) = str_field(body, &["agentId"]) {
        Some(agents::get_agent(conn, aid)?)
    } else if update_existing {
        let all = agents::list_agents(conn, false)?;
        let by_name = all.iter().find(|p| p.draft.scope != "global" && p.name == target_name).cloned();
        if by_name.is_some() {
            by_name
        } else if explicit_name.is_none() {
            // Reuse existing default repository agent for this repo when caller uses default naming.
            agents::list_bindings_for_repository(conn, repo.id)?
                .into_iter()
                .filter_map(|b| agents::get_agent(conn, &b.agent_id).ok())
                .find(|p| p.status != "archived" && p.draft.scope != "global")
        } else {
            None
        }
    } else {
        None
    };

    let (action, profile) = if let Some(prev) = existing_agent {
        let updated = agents::update_agent(
            conn,
            UpdateAgentInput {
                agent_id: prev.id.clone(),
                expected_row_version: prev.row_version,
                name: Some(target_name),
                description: Some(description),
                avatar_color,
                default_owner_project_id: Some(project_id.clone()),
                draft: Some(config),
            },
        )?;
        ("updated", updated)
    } else {
        let created = agents::create_agent(
            conn,
            CreateAgentInput {
                name: target_name,
                description,
                avatar_color,
                assistant_id: None,
                default_owner_project_id: Some(project_id.clone()),
                config: Some(config),
            },
        )?;
        ("created", created)
    };

    let responsibility = str_field(body, &["responsibility"])
        .map(str::to_string)
        .unwrap_or_else(|| format!("负责「{}」仓库的代码理解、功能实现、测试验证与协作交付", repo.name));
    let mut role_tags: Vec<String> = body
        .get("roleTags")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    if role_tags.is_empty() {
        role_tags = repo.role_tags.clone();
    }
    let access_scope = str_field(body, &["accessScope"]).unwrap_or("read_write");
    let is_default = body
        .get("isDefault")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let binding = agents::bind_agent(
        conn,
        BindAgentInput {
            agent_id: profile.id.clone(),
            project_id: project_id.clone(),
            repository_id: repo.id,
            responsibility,
            role_tags,
            access_scope: Some(access_scope.to_string()),
            override_cfg: None,
            is_default,
        },
    )?;

    let role_badge = str_field(body, &["roleBadge"])
        .map(str::to_string)
        .unwrap_or_else(|| format!("{} 仓库", repo.name));
    let avatar_style = str_field(body, &["avatarStyle"])
        .map(str::to_string)
        .unwrap_or_else(|| "pixel".to_string());
    let _ = bot_workbench::update_bot_roster_prefs(
        conn,
        &UpdateBotRosterPrefsInput {
            agent_id: profile.id.clone(),
            pinned: None,
            pin_order: None,
            avatar_style: Some(avatar_style),
            role_badge: Some(role_badge),
            bound_repository_id: Some(Some(repo.id)),
        },
    );

    let refreshed = agents::get_agent(conn, &profile.id)?;
    let note = str_field(body, &["note"]).unwrap_or("对话一键配置仓库智能体");
    let revision = agents::publish_agent(conn, &refreshed.id, refreshed.row_version, note)?;
    runtime::materialize_revision_files(&revision.agent_id, revision.revision, &revision.config)
        .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;

    let mcps = known_mcps(conn)?;
    let (report, passed) = runtime::check_agent(conn, &refreshed.id, repos, Some(&mcps), &matrix)?;
    let checked = agents::record_check(conn, &refreshed.id, &report, passed)?;
    if !passed {
        let disabled = agents::set_agent_status(conn, &refreshed.id, "disable", checked.row_version)?;
        return Err(
            CollabError::new(codes::INVALID_STATE, "仓库智能体配置检查未通过，已暂存为停用状态")
                .with_details(json!({
                    "action": action,
                    "agentId": disabled.id,
                    "agentName": disabled.name,
                    "repository": { "id": repo.id, "name": repo.name, "path": repo.path },
                    "projectId": project_id,
                    "binding": binding,
                    "revision": revision.revision,
                    "status": disabled.status,
                    "passed": false,
                    "report": report,
                    "next": "请根据 report 修复阻塞项后重试 agent.provision-repo 或执行 agent.check + agent.enable",
                }))
                .suggest("fix_check_report"),
        );
    }

    let enabled = agents::set_agent_status(conn, &refreshed.id, "enable", checked.row_version)?;

    let joined_group = if let Some(target_group_id) = resolve_target_group_id(conn, body)? {
        Some(groups::set_member(conn, &target_group_id, &enabled.id, true)?)
    } else {
        None
    };

    Ok(json!({
        "action": action,
        "agent": enabled,
        "repository": {
            "id": repo.id,
            "name": repo.name,
            "path": repo.path,
            "roleTags": repo.role_tags,
        },
        "projectId": project_id,
        "binding": binding,
        "revision": revision.revision,
        "passed": true,
        "report": report,
        "group": joined_group,
    }))
}
