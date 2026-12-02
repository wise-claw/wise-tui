//! 仓库智能体运行态解析：锁定配置 + 仓库覆盖 + 撤销优先 → 生效清单（manifest）。
//!
//! 引擎能力矩阵记录每项隔离能力是否经过实测（W0）；未验证的能力在 strict
//! 隔离策略下阻塞执行，不以提示词“请不要使用”冒充隔离。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::agents::{self, AgentConfig, KnowledgeRef, McpBinding, SkillBinding};
use super::error::CResult;
use super::util::{now_ms, sha256_hex};

pub const CAPABILITY_MATRIX_KEY: &str = "wise.collaboration.capabilityMatrix.v1";

pub const VERIFIED: &str = "verified";
pub const UNVERIFIED: &str = "unverified";
pub const UNSUPPORTED: &str = "unsupported";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EngineCapability {
    pub engine_id: String,
    pub independent_instructions: String,
    pub native_repo_rules: String,
    pub skill_mount: String,
    pub mcp_restriction: String,
    pub memory_isolation: String,
    pub tool_allowlist: String,
    pub resume: String,
    pub query_by_dispatch_key: String,
    pub cancel: String,
    pub evidence: Vec<String>,
    pub probed_at: Option<i64>,
}

impl Default for EngineCapability {
    fn default() -> Self {
        Self {
            engine_id: String::new(),
            independent_instructions: UNVERIFIED.into(),
            native_repo_rules: UNVERIFIED.into(),
            skill_mount: UNVERIFIED.into(),
            mcp_restriction: UNVERIFIED.into(),
            memory_isolation: UNVERIFIED.into(),
            tool_allowlist: UNVERIFIED.into(),
            resume: UNVERIFIED.into(),
            // Wise records attempt ↔ session itself, independent of engine.
            query_by_dispatch_key: VERIFIED.into(),
            cancel: VERIFIED.into(),
            evidence: Vec::new(),
            probed_at: None,
        }
    }
}

pub type CapabilityMatrix = BTreeMap<String, EngineCapability>;

pub const CODEX_RPC_ISOLATION_EVIDENCE: &str = "wise-codex-rpc-isolated-profile-v1";

fn codex_rpc_capability() -> EngineCapability {
    EngineCapability {
        engine_id:"codex-rpc".into(), independent_instructions:VERIFIED.into(), memory_isolation:VERIFIED.into(),
        mcp_restriction:VERIFIED.into(), skill_mount:VERIFIED.into(), tool_allowlist:VERIFIED.into(),
        native_repo_rules:VERIFIED.into(), resume:VERIFIED.into(),
        evidence:vec![CODEX_RPC_ISOLATION_EVIDENCE.into(),
            "原生 developerInstructions；独立 CODEX_HOME；关闭 memories.use_memories/generate_memories；MCP 显式清单与工具过滤；原生 App Server 回归验证".into()],
        ..Default::default()
    }
}

/// Other adapters remain unverified until their native probe supplies evidence.
pub fn default_matrix() -> CapabilityMatrix {
    let mut m = CapabilityMatrix::new();
    for engine in ["claude", "codex-rpc", "cursor", "opencode", "qoder", "antigravity", "deepseek", "codebuddy"] {
        let mut cap = EngineCapability {
            engine_id: engine.into(),
            ..Default::default()
        };
        if engine != "claude" {
            cap.memory_isolation = UNSUPPORTED.into();
            cap.mcp_restriction = UNSUPPORTED.into();
            cap.skill_mount = UNSUPPORTED.into();
            cap.evidence.push("该引擎适配器未提供独立指令/MCP/记忆隔离通道，首期标记为不支持".into());
        }
        if engine=="codex-rpc" { cap=codex_rpc_capability(); }
        m.insert(engine.into(), cap);
    }
    m
}

pub fn load_matrix(conn: &Connection) -> CResult<CapabilityMatrix> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            params![CAPABILITY_MATRIX_KEY],
            |r| r.get(0),
        )
        .optional()?;
    let mut base = default_matrix();
    if let Some(raw) = raw {
        if let Ok(stored) = serde_json::from_str::<CapabilityMatrix>(&raw) {
            for (k, v) in stored {
                if k == "codex" { continue; } // CLI probe evidence is not RPC evidence.
                if k=="codex-rpc" && !v.evidence.iter().any(|e|e==CODEX_RPC_ISOLATION_EVIDENCE) { continue; }
                base.insert(k, v);
            }
        }
    }
    Ok(base)
}

pub fn save_matrix(conn: &Connection, matrix: &CapabilityMatrix) -> CResult<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![CAPABILITY_MATRIX_KEY, serde_json::to_string(matrix)?],
    )?;
    Ok(())
}

/// W0 probe for Claude Code: derives capabilities from the flags the installed CLI actually accepts.
pub fn claude_capability_from_help(help: &str, version: &str) -> EngineCapability {
    let has = |flag: &str| help.contains(flag);
    let mut cap = EngineCapability {
        engine_id: "claude".into(),
        probed_at: Some(now_ms()),
        ..Default::default()
    };
    let mut ev = vec![format!("claude --version: {}", version.trim())];
    let mark = |ok: bool| if ok { VERIFIED.to_string() } else { UNSUPPORTED.to_string() };
    cap.independent_instructions = mark(has("--append-system-prompt"));
    ev.push(format!("--append-system-prompt: {}", has("--append-system-prompt")));
    cap.mcp_restriction = mark(has("--strict-mcp-config") && has("--mcp-config"));
    ev.push(format!(
        "--mcp-config + --strict-mcp-config: {}",
        has("--strict-mcp-config") && has("--mcp-config")
    ));
    // Excluding the `user` setting source drops user-level settings, CLAUDE.md memory and skills.
    cap.memory_isolation = mark(has("--setting-sources"));
    ev.push(format!("--setting-sources: {}", has("--setting-sources")));
    cap.skill_mount = mark(has("--setting-sources") && has("--add-dir"));
    ev.push(format!("--add-dir: {}", has("--add-dir")));
    cap.tool_allowlist = if has("--disallowedTools") || has("--disallowed-tools") {
        VERIFIED.into()
    } else {
        UNSUPPORTED.into()
    };
    cap.native_repo_rules = VERIFIED.into();
    ev.push("仓库 CLAUDE.md 属于 project 设置源，隔离模式下仍加载".into());
    cap.resume = mark(has("--resume"));
    cap.evidence = ev;
    cap
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RuleFileRef {
    pub path: String,
    pub hash: String,
    pub bytes: u64,
    pub scope: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ManifestSkill {
    pub id: String,
    pub label: String,
    pub version: Option<String>,
    pub source_path: Option<String>,
    pub required: bool,
    pub source: String,
    pub status: String,
    pub reason: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ManifestMcp {
    pub server_id: String,
    pub label: String,
    pub tools: Vec<String>,
    pub credential_ref: Option<String>,
    pub source_path: Option<String>,
    pub required: bool,
    pub source: String,
    pub status: String,
    pub reason: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ManifestKnowledge {
    pub resource_id: String,
    pub pinned_version: Option<i64>,
    pub label: String,
    pub source: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct EffectiveConfigManifest {
    pub group_id: Option<String>,
    pub group_scope_version: Option<i64>,
    pub agent_id: String,
    pub agent_name: String,
    pub agent_status: String,
    pub profile_revision: i64,
    pub active_revision: i64,
    pub config_hash: String,
    pub auth_version: i64,
    pub engine_id: String,
    pub model: Option<String>,
    pub isolation: String,
    pub project_id: Option<String>,
    pub repository_id: Option<i64>,
    pub binding_id: Option<String>,
    pub access_scope: Option<String>,
    pub responsibility: Option<String>,
    pub soul_hash: String,
    pub soul_path: Option<String>,
    pub agents_md_hash: String,
    pub agents_md_path: Option<String>,
    pub repository_override_applied: bool,
    pub repository_agents_md_hash: Option<String>,
    pub repo_rules: Vec<RuleFileRef>,
    pub knowledge: Vec<ManifestKnowledge>,
    pub memory_policy: Value,
    pub memory_refs: Vec<Value>,
    pub skills: Vec<ManifestSkill>,
    pub mcps: Vec<ManifestMcp>,
    pub capabilities: EngineCapability,
    pub blocked: bool,
    pub block_reasons: Vec<String>,
    pub degradations: Vec<String>,
    pub resolved_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct ResolveInput<'a> {
    pub agent_id: &'a str,
    pub group_id: Option<&'a str>,
    pub revision: Option<i64>,
    pub project_id: Option<&'a str>,
    pub repository_id: Option<i64>,
    pub repository_path: Option<&'a str>,
    pub known_mcp_server_ids: Option<&'a [String]>,
    /// For viewing effective config; execution paths also require an enabled agent.
    pub require_enabled: bool,
}

pub fn agent_config_root() -> Option<PathBuf> {
    crate::wise_dir().ok().map(|d| d.join("repository-agents"))
}

/// Repository-independent, stable workspace. Hash the identity so imported ids cannot escape it.
pub fn global_workspace(agent_id: &str) -> CResult<String> {
    let root = agent_config_root().ok_or_else(|| super::error::CollabError::state("无法定位智能体工作目录"))?;
    let path = root.join("workspaces").join(sha256_hex(agent_id));
    std::fs::create_dir_all(&path).map_err(|e| super::error::CollabError::state(format!("无法创建智能体工作目录：{e}")))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Agent-owned files may be authored through the conversation's normal file tools.
fn apply_workspace_configuration(agent_id: &str, config: &mut AgentConfig) -> CResult<()> {
    if config.scope != "global" { return Ok(()); }
    let directory = PathBuf::from(global_workspace(agent_id)?);
    for (name, target) in [("AGENTS.md", &mut config.agents_md), ("SOUL.md", &mut config.soul_md)] {
        let path = directory.join(name);
        if path.is_file() {
            *target = std::fs::read_to_string(&path).map_err(|e| super::error::CollabError::state(format!("无法读取 {}：{e}", path.display())))?;
        }
    }
    for root in ["skills", ".agents/skills", ".claude/skills"] {
        let base = directory.join(root);
        if !base.is_dir() { continue; }
        let entries = std::fs::read_dir(&base).map_err(|e| super::error::CollabError::state(e.to_string()))?;
        let mut paths: Vec<PathBuf> = entries.filter_map(Result::ok).map(|entry| entry.path().join("SKILL.md")).filter(|path| path.is_file()).collect();
        paths.sort();
        for path in paths {
            let source = path.to_string_lossy().into_owned();
            if config.skill_bindings.iter().any(|skill| skill.source_path.as_deref() == Some(source.as_str())) { continue; }
            let name = path.parent().and_then(Path::file_name).and_then(|name| name.to_str()).unwrap_or("skill");
            config.skill_bindings.push(SkillBinding {
                id: format!("workspace:{}", sha256_hex(&source)), label: name.into(),
                source_path: Some(source), ..Default::default()
            });
        }
    }
    Ok(())
}

pub fn revision_dir(agent_id: &str, revision: i64) -> Option<PathBuf> {
    agent_config_root().map(|root| root.join(agent_id).join(format!("r{revision}")))
}

/// Writes SOUL.md / AGENTS.md for a revision into the Wise-managed directory (never into repos).
pub fn materialize_revision_files(agent_id: &str, revision: i64, config: &AgentConfig) -> Result<(PathBuf, PathBuf), String> {
    let dir = revision_dir(agent_id, revision).ok_or("无法解析 ~/.wise 目录")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let soul = dir.join("SOUL.md");
    let agents = dir.join("AGENTS.md");
    crate::wise_paths::write_file_atomic(&soul, &config.soul_md)?;
    crate::wise_paths::write_file_atomic(&agents, &config.agents_md)?;
    Ok((soul, agents))
}

fn scan_repo_rules(repo_path: &str) -> Vec<RuleFileRef> {
    let mut out = Vec::new();
    for rel in ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"] {
        let p = Path::new(repo_path).join(rel);
        if let Ok(content) = std::fs::read_to_string(&p) {
            out.push(RuleFileRef {
                path: p.to_string_lossy().into_owned(),
                hash: sha256_hex(&content),
                bytes: content.len() as u64,
                scope: "repository".into(),
            });
        }
    }
    out
}

fn skill_to_manifest(s: &SkillBinding, source: &str) -> ManifestSkill {
    ManifestSkill {
        id: s.id.trim().to_string(),
        label: if s.label.trim().is_empty() { s.id.clone() } else { s.label.clone() },
        version: s.version.clone(),
        source_path: s.source_path.clone().filter(|p| !p.trim().is_empty()),
        required: s.required,
        source: source.into(),
        status: "active".into(),
        reason: None,
    }
}

fn mcp_to_manifest(m: &McpBinding, source: &str) -> ManifestMcp {
    ManifestMcp {
        server_id: m.server_id.trim().to_string(),
        label: if m.label.trim().is_empty() { m.server_id.clone() } else { m.label.clone() },
        tools: m.tools.clone(),
        credential_ref: m.credential_ref.clone(),
        source_path: m.source_path.clone().filter(|p| !p.trim().is_empty()),
        required: m.required,
        source: source.into(),
        status: "active".into(),
        reason: None,
    }
}

fn apply_requirement(
    required: bool,
    reason: String,
    status_on_block: &str,
    item_status: &mut String,
    item_reason: &mut Option<String>,
    blocked: &mut Vec<String>,
    degraded: &mut Vec<String>,
) {
    *item_reason = Some(reason.clone());
    if required {
        *item_status = status_on_block.into();
        blocked.push(reason);
    } else {
        *item_status = "degraded".into();
        degraded.push(reason);
    }
}

pub fn resolve(conn: &Connection, input: &ResolveInput<'_>, matrix: &CapabilityMatrix) -> CResult<EffectiveConfigManifest> {
    resolve_with_engine(conn, input, matrix, None)
}

pub fn resolve_with_engine(conn: &Connection, input: &ResolveInput<'_>, matrix: &CapabilityMatrix, engine_override: Option<&str>) -> CResult<EffectiveConfigManifest> {
    let profile = agents::get_agent(conn, input.agent_id)?;
    let mut blocked: Vec<String> = Vec::new();
    let mut degraded: Vec<String> = Vec::new();
    if input.require_enabled && profile.status != "enabled" {
        blocked.push(format!("智能体「{}」当前状态为 {}，不接受新执行", profile.name, profile.status));
    }
    let revision = input.revision.unwrap_or(profile.active_revision);
    if revision <= 0 {
        blocked.push("智能体尚未发布配置版本".into());
        return Ok(EffectiveConfigManifest {
            agent_id: profile.id.clone(),
            agent_name: profile.name.clone(),
            agent_status: profile.status.clone(),
            blocked: true,
            block_reasons: blocked,
            resolved_at: now_ms(),
            ..Default::default()
        });
    }
    let locked = agents::get_revision(conn, input.agent_id, revision)?;
    let active_config = if profile.active_revision > 0 && profile.active_revision != revision {
        Some(agents::get_revision(conn, input.agent_id, profile.active_revision)?.config)
    } else {
        None
    };
    let mut normalized_config = locked.config.clone().normalized();
    apply_workspace_configuration(input.agent_id, &mut normalized_config)?;
    if let Some(engine) = engine_override { normalized_config.engine_id = engine.to_string(); }
    let config = &normalized_config;

    let binding = match input.repository_id {
        Some(repo) => {
            let b = if let Some(group) = input.group_id {
                let b = super::groups::inspection_binding(conn, group, input.agent_id)?;
                if b.repository_id != repo || input.project_id != Some(b.project_id.as_str()) {
                    return Err(super::error::CollabError::invalid("群组工作范围不匹配"));
                }
                if !agents::repository_in_project(conn,&b.project_id,b.repository_id)? {blocked.push("群组工作范围已撤销".into());}
                Some(b)
            } else { agents::find_binding(conn, input.agent_id, input.project_id, repo)? };
            if b.is_none() {
                blocked.push(format!("仓库 #{repo} 未绑定到该智能体或已解绑"));
            }
            b
        }
        None => {
            if let Some(group) = input.group_id {
                let b = super::groups::inspection_binding(conn, group, input.agent_id)?;
                if b.repository_id != 0 {
                    return Err(super::error::CollabError::invalid("群组工作范围不匹配"));
                }
                Some(b)
            } else {
                None
            }
        }
    };
    if input.repository_id.is_none() && (input.require_enabled || input.group_id.is_some())
        && (config.scope != "global" || active_config.as_ref().is_some_and(|c| c.scope != "global")) {
        blocked.push("该智能体未发布全局工作范围".into());
    }
    let ov = binding.as_ref().map(|b| b.override_cfg.clone()).unwrap_or_default();

    // Knowledge: base refs + repository-specific refs (repository pin wins).
    let mut knowledge: Vec<ManifestKnowledge> = Vec::new();
    let mut push_k = |k: &KnowledgeRef, source: &str| {
        if let Some(existing) = knowledge.iter_mut().find(|e| e.resource_id == k.resource_id) {
            existing.pinned_version = k.pinned_version.or(existing.pinned_version);
            existing.source = source.into();
        } else {
            knowledge.push(ManifestKnowledge {
                resource_id: k.resource_id.clone(),
                pinned_version: k.pinned_version,
                label: k.label.clone(),
                source: source.into(),
            });
        }
    };
    for k in &config.knowledge_refs {
        push_k(k, "base");
    }
    for k in &ov.knowledge_refs {
        push_k(k, "repository");
    }

    // Skills: base (filtered by applicable repositories) + repository enable − disable (disable wins).
    let mut skills: Vec<ManifestSkill> = Vec::new();
    for s in &config.skill_bindings {
        let applies = s.repository_ids.is_empty()
            || input.repository_id.map_or(true, |r| s.repository_ids.contains(&r));
        if applies {
            skills.push(skill_to_manifest(s, "base"));
        }
    }
    for s in &ov.skills_enable {
        if let Some(existing) = skills.iter_mut().find(|e| e.id == s.id.trim()) {
            *existing = skill_to_manifest(s, "repository");
        } else {
            skills.push(skill_to_manifest(s, "repository"));
        }
    }
    for s in skills.iter_mut() {
        if ov.skills_disable.iter().any(|d| d.trim() == s.id) {
            s.status = "disabled".into();
            s.source = "repository".into();
            s.reason = Some("仓库专用配置已禁用".into());
        }
    }

    let mut mcps: Vec<ManifestMcp> = Vec::new();
    for m in &config.mcp_bindings {
        mcps.push(mcp_to_manifest(m, "base"));
    }
    for m in &ov.mcps_enable {
        if let Some(existing) = mcps.iter_mut().find(|e| e.server_id == m.server_id.trim()) {
            *existing = mcp_to_manifest(m, "repository");
        } else {
            mcps.push(mcp_to_manifest(m, "repository"));
        }
    }
    for m in mcps.iter_mut() {
        if ov.mcps_disable.iter().any(|d| d.trim() == m.server_id) {
            m.status = "disabled".into();
            m.source = "repository".into();
            m.reason = Some("仓库专用配置已禁用".into());
        }
    }

    // Revocation beats the locked snapshot: anything removed from the current revision is gone now.
    if let Some(active) = active_config.as_ref() {
        for s in skills.iter_mut().filter(|s| s.status == "active") {
            if s.source == "base" && !active.skill_bindings.iter().any(|a| a.id.trim() == s.id) {
                s.status = "revoked".into();
                s.reason = Some("当前配置已移除该技能，撤销即时生效".into());
            }
        }
        for m in mcps.iter_mut().filter(|m| m.status == "active" && m.source == "base") {
            match active.mcp_bindings.iter().find(|a| a.server_id.trim() == m.server_id) {
                None => {
                    m.status = "revoked".into();
                    m.reason = Some("当前配置已移除该 MCP，撤销即时生效".into());
                }
                Some(a) if !a.tools.is_empty() => {
                    let narrowed: Vec<String> = if m.tools.is_empty() {
                        a.tools.clone()
                    } else {
                        m.tools.iter().filter(|t| a.tools.contains(t)).cloned().collect()
                    };
                    if narrowed != m.tools {
                        m.tools = narrowed;
                        m.reason = Some("工具授权已按当前配置收窄".into());
                    }
                }
                _ => {}
            }
        }
    }

    // Only adapters with explicit native MCP bundle transport may accept selected MCPs.
    // best_effort may relax isolation, but must not silently discard a capability the user selected.
    if input.group_id.is_some() && !matches!(config.engine_id.as_str(),"claude"|"codex-rpc"|"codex") && mcps.iter().any(|m|m.status=="active") {
        let reason=format!("当前群组适配器不能向引擎 {} 挂载所选 MCP；请切换到 Claude Code，或移除这些 MCP 后运行",config.engine_id);
        blocked.push(reason.clone());
        for m in mcps.iter_mut().filter(|m|m.status=="active") {m.status="blocked".into();m.reason=Some(reason.clone());}
    }

    let cap = matrix
        .get(&config.engine_id)
        .cloned()
        .unwrap_or_else(|| EngineCapability {
            engine_id: config.engine_id.clone(),
            independent_instructions: UNSUPPORTED.into(),
            memory_isolation: UNSUPPORTED.into(),
            mcp_restriction: UNSUPPORTED.into(),
            skill_mount: UNSUPPORTED.into(),
            evidence: vec!["未知执行引擎".into()],
            ..Default::default()
        });
    let strict_capable = cap.independent_instructions == VERIFIED
        && cap.memory_isolation == VERIFIED
        && cap.mcp_restriction == VERIFIED;
    let auto_degraded = config.run_policy.isolation != "best_effort" && !strict_capable;
    let effective_isolation = if auto_degraded {
        "best_effort"
    } else {
        config.run_policy.isolation.as_str()
    };
    if auto_degraded {
        degraded.push(format!(
            "引擎 {} 未提供严格隔离通道，已自动降级为尽力隔离（best_effort）继续执行",
            cap.engine_id
        ));
    }
    let strict = effective_isolation != "best_effort";

    for s in skills.iter_mut().filter(|s| s.status == "active") {
        if let Some(p) = s.source_path.as_deref() {
            if !Path::new(p).exists() {
                let reason = format!("技能「{}」的来源文件不存在：{p}", s.label);
                let (mut st, mut rs) = (s.status.clone(), s.reason.clone());
                apply_requirement(s.required, reason, "blocked", &mut st, &mut rs, &mut blocked, &mut degraded);
                s.status = st;
                s.reason = rs;
                continue;
            }
        }
        if cap.skill_mount != VERIFIED && !strict && s.source_path.as_deref().is_some_and(|p| Path::new(p).is_file()) {
            degraded.push(format!("技能「{}」通过 SKILL.md 路径加载", s.label));
            continue;
        }
        if cap.skill_mount != VERIFIED {
            let reason = format!("引擎 {} 无法独立挂载技能「{}」（{}）", cap.engine_id, s.label, cap.skill_mount);
            let (mut st, mut rs) = (s.status.clone(), s.reason.clone());
            apply_requirement(s.required || strict, reason, "blocked", &mut st, &mut rs, &mut blocked, &mut degraded);
            s.status = st;
            s.reason = rs;
        }
    }
    for m in mcps.iter_mut().filter(|m| m.status == "active") {
        if let Some(known) = input.known_mcp_server_ids {
            if m.source_path.is_none() && !known.iter().any(|k| k == &m.server_id) {
                let reason = format!("MCP「{}」在 MCP Hub 中不存在或未连接", m.label);
                let (mut st, mut rs) = (m.status.clone(), m.reason.clone());
                apply_requirement(m.required, reason, "blocked", &mut st, &mut rs, &mut blocked, &mut degraded);
                m.status = st;
                m.reason = rs;
                continue;
            }
        }
        if !m.tools.is_empty() && cap.tool_allowlist != VERIFIED {
            degraded.push(format!("MCP「{}」的工具白名单仅作权限层记录（引擎未验证工具级隔离）", m.label));
        }
    }

    if cap.independent_instructions != VERIFIED {
        let reason = format!(
            "引擎 {} 无法通过独立指令通道挂载 SOUL/AGENTS.md（{}）",
            cap.engine_id, cap.independent_instructions
        );
        if strict { blocked.push(reason) } else { degraded.push(reason) }
    }
    if cap.memory_isolation != VERIFIED {
        let reason = format!(
            "引擎 {} 会隐式读取用户级记忆/规则，无法落实记忆隔离（{}）",
            cap.engine_id, cap.memory_isolation
        );
        if strict { blocked.push(reason) } else { degraded.push(reason) }
    }
    if cap.mcp_restriction != VERIFIED {
        let reason = format!(
            "引擎 {} 无法关闭隐式 MCP 继承（{}）",
            cap.engine_id, cap.mcp_restriction
        );
        let any_mcp = mcps.iter().any(|m| m.status == "active");
        if strict || (any_mcp && mcps.iter().any(|m| m.required)) {
            blocked.push(reason)
        } else {
            degraded.push(reason)
        }
    }

    let repo_rules = input.repository_path.map(scan_repo_rules).unwrap_or_default();
    let dir = revision_dir(&profile.id, revision);
    let repo_agents_md = ov.agents_md.as_deref().map(str::trim).filter(|s| !s.is_empty());

    Ok(EffectiveConfigManifest {
        group_id: input.group_id.map(str::to_string),
        group_scope_version: input.group_id.map(|g| super::groups::get(conn,g).map(|v|v["scopeVersion"].as_i64().unwrap_or(1))).transpose()?,
        agent_id: profile.id.clone(),
        agent_name: profile.name.clone(),
        agent_status: profile.status.clone(),
        profile_revision: revision,
        active_revision: profile.active_revision,
        config_hash: locked.config_hash.clone(),
        auth_version: profile.auth_version,
        engine_id: config.engine_id.clone(),
        model: config.model.clone(),
        isolation: effective_isolation.to_string(),
        project_id: binding.as_ref().map(|b| b.project_id.clone()).or(input.project_id.map(str::to_string)),
        repository_id: input.repository_id,
        binding_id: binding.as_ref().map(|b| b.id.clone()),
        access_scope: binding.as_ref().map(|b| b.access_scope.clone()),
        responsibility: binding.as_ref().map(|b| b.responsibility.clone()),
        soul_hash: sha256_hex(&config.soul_md),
        soul_path: dir.as_ref().map(|d| d.join("SOUL.md").to_string_lossy().into_owned()),
        agents_md_hash: sha256_hex(&config.agents_md),
        agents_md_path: dir.as_ref().map(|d| d.join("AGENTS.md").to_string_lossy().into_owned()),
        repository_override_applied: !ov.is_empty(),
        repository_agents_md_hash: repo_agents_md.map(sha256_hex),
        repo_rules,
        knowledge,
        memory_policy: serde_json::to_value(&config.memory_policy)?,
        memory_refs: Vec::new(),
        skills,
        mcps,
        capabilities: cap,
        blocked: !blocked.is_empty(),
        block_reasons: blocked,
        degradations: degraded,
        resolved_at: now_ms(),
    })
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SpawnConfig {
    pub engine_id: String,
    pub model: Option<String>,
    pub append_system_prompt: String,
    pub mcp_server_keys: Vec<String>,
    pub mcp_extra_config_paths: Vec<String>,
    pub strict_mcp_config: bool,
    pub setting_sources: Option<String>,
    pub allowed_tools: Option<String>,
    pub disallowed_tools: Option<String>,
    pub add_dirs: Vec<String>,
    pub read_only: bool,
}

pub const READ_ONLY_DISALLOWED_TOOLS: &str = "Edit,Write,MultiEdit,NotebookEdit";

/// Builds the engine launch config; the system prompt carries SOUL/AGENTS.md, never the repo files.
pub fn spawn_config(conn: &Connection, manifest: &EffectiveConfigManifest, read_only: bool, add_dirs: Vec<String>) -> CResult<SpawnConfig> {
    let mut config = if manifest.profile_revision > 0 {
        agents::get_revision(conn, &manifest.agent_id, manifest.profile_revision)?.config
    } else {
        AgentConfig::default()
    };
    apply_workspace_configuration(&manifest.agent_id, &mut config)?;
    let override_md = if let Some(group) = manifest.group_id.as_deref() {
        super::groups::binding(conn, group, &manifest.agent_id)?.override_cfg.agents_md.unwrap_or_default()
    } else { match manifest.binding_id.as_deref() {
        Some(b) => agents::get_binding(conn, b)?.override_cfg.agents_md.unwrap_or_default(),
        None => String::new(),
    }};
    let mut prompt = String::new();
    prompt.push_str(&format!("# 智能体身份：{}\n\n", manifest.agent_name));
    if !config.soul_md.trim().is_empty() {
        prompt.push_str("## 灵魂设定（SOUL.md）\n\n");
        prompt.push_str(config.soul_md.trim());
        prompt.push_str("\n\n");
    }
    let is_global_only = config.scope == "global" && manifest.repository_id.is_none();
    if !config.agents_md.trim().is_empty() {
        if is_global_only {
            prompt.push_str("## 智能体工作规则（AGENTS.md）\n\n以下规则是你持续遵循的工作规范。\n\n");
        } else {
            prompt.push_str("## 智能体工作规则（AGENTS.md）\n\n以下规则补充目标仓库原生规则；与仓库强制工程约束冲突时以仓库规则为准，并提交决策。\n\n");
        }
        prompt.push_str(config.agents_md.trim());
        prompt.push_str("\n\n");
    }
    if !override_md.trim().is_empty() {
        if manifest.group_id.is_some() && manifest.repository_id.is_none() {
            prompt.push_str("## 团队共享规则\n\n");
        } else {
            prompt.push_str("## 本仓库专用规则\n\n");
        }
        prompt.push_str(override_md.trim());
        prompt.push_str("\n\n");
    }
    if is_global_only {
        prompt.push_str(
            "## 全局执行约定\n\n\
- **工作区与产物**：在当前独立工作目录完成任务，无需仓库或协作计划。优先参考上下文中列出的已有工作区文件、历史简报或用户上传资料，避免从零重复。生成日报、报告、草稿等长成果时，直接写入有语义的相对路径（如 `briefings/`、`drafts/`、`reports/`、`outputs/`），并在回复中标注实际文件路径。\n\
- **直接回应**：对问候或简单问题直接给出最终回答，不要先发“我会帮你处理”之类的铺垫，也不要无故调用工具。\n\
- **技能与自我演化**：用户要求创建或安装技能时，直接写入当前目录 `skills/<slug>/SKILL.md`（含 YAML frontmatter `name` 与 `description`），配套脚本与资料放在同目录，后续会话自动生效。用户要求调整你的角色或规则时，可直接更新 `SOUL.md` / `AGENTS.md`。\n\
- **长期记忆**：每当用户明确要求“记住…”、纠正输出格式、指定偏好或提供值得跨会话保留的关键事实时，**务必**调用 `wise-collab --attempt <尝试ID> memory '{\"content\":\"简明规则或事实\",\"scope\":\"agent\"}'` 记录（任务成功后自动生效），并在回复末尾简短确认已记住的内容。\n\
- **完成方式**：普通对话直接输出完整清晰的最终回答即可自动完成；若任务失败、阻塞等待外部条件，或需附带结构化摘要，再调用 `wise-collab result`。\n\n",
        );
        let ap = &config.approval_policy;
        if ap.mode != "autonomous" || !ap.require_approval_categories.is_empty() || !ap.custom_guardrails.is_empty() {
            let mode_label = match ap.mode.as_str() {
                "strict" => "严格审批模式",
                "autonomous" => "自主执行模式（仅遵守自定义红线）",
                _ => "平衡审批模式",
            };
            prompt.push_str(&format!("## 安全边界与人工审批策略（{mode_label}）\n\n"));
            if !ap.require_approval_categories.is_empty() {
                let labels: Vec<&str> = ap
                    .require_approval_categories
                    .iter()
                    .map(|c| match c.as_str() {
                        "external_message" => "对外发送消息/邮件/通知",
                        "file_destructive" => "删除或覆盖重要文件",
                        "payment_or_sensitive" => "资金/支付/账号权限变更",
                        "browser_submit" => "网页表单提交/对外发布",
                        "shell_system" => "系统级终端命令",
                        "code_deploy" => "生产发布/部署操作",
                        other => other,
                    })
                    .collect();
                prompt.push_str(&format!(
                    "执行以下敏感动作前，**必须先**调用 `wise-collab --attempt <尝试ID> approval-request` 提交人工审批单并暂停执行该动作，等待用户批准后再继续：{}\n\n",
                    labels.join("、")
                ));
            }
            if !ap.custom_guardrails.is_empty() {
                prompt.push_str(&format!("附加安全红线：\n{}\n\n", ap.custom_guardrails));
            }
        }
    }
    if manifest.group_id.is_some() {
        prompt.push_str("## 群组任务的交付约定\n\n本轮由共享工作范围中的群消息唤醒。若任务未声明交付包（outputs 为空），通过 wise-collab result 提交本轮结果即可，在 summary 中写明实际产物路径、变更和验证结果。模板中“任务结束前必须发布交付包”的约定仅适用于声明了输出的需求任务；不要在群消息任务中发布计划或空交付包。需要其他成员继续时先发群消息交接，再结束本轮。\n\n");
    }
    let active_skills: Vec<&ManifestSkill> = manifest
        .skills
        .iter()
        .filter(|s| s.status == "active")
        .collect();
    let mut dirs = add_dirs;
    if !active_skills.is_empty() {
        prompt.push_str("## 已启用技能\n\n当任务命中下列技能的适用场景时，先阅读对应 `SKILL.md` 再严格按步骤执行：\n\n");
        for s in &active_skills {
            match s.source_path.as_deref() {
                Some(p) => {
                    let (fm_name, fm_desc) = super::bot_workbench::read_skill_frontmatter_summary(Path::new(p), &s.label);
                    let display_name = if fm_name.trim().is_empty() { s.label.as_str() } else { fm_name.as_str() };
                    if fm_desc.trim().is_empty() {
                        prompt.push_str(&format!("- **{display_name}**（{}）：`{p}`\n", s.id));
                    } else {
                        prompt.push_str(&format!("- **{display_name}**：{}（路径：`{p}`）\n", fm_desc.trim()));
                    }
                    if let Some(parent) = Path::new(p).parent() {
                        let parent = parent.to_string_lossy().into_owned();
                        if !dirs.contains(&parent) {
                            dirs.push(parent);
                        }
                    }
                }
                None => prompt.push_str(&format!("- **{}**（{}）\n", s.label, s.id)),
            }
        }
        prompt.push('\n');
    }
    let active_mcps: Vec<&ManifestMcp> = manifest.mcps.iter().filter(|m| m.status == "active").collect();
    let allowed_tools: Vec<String> = active_mcps
        .iter()
        .flat_map(|m| m.tools.iter().map(move |t| format!("mcp__{}__{}", m.server_id, t)))
        .collect();
    if !active_mcps.is_empty() {
        prompt.push_str("## 已启用 MCP\n\n");
        for m in &active_mcps {prompt.push_str(&format!("- {}：服务标识 {}，工具范围 {}\n",m.label,m.server_id,if m.tools.is_empty() {"全部".into()} else {m.tools.join(", ")}));}
        prompt.push('\n');
    }
    let caps = &manifest.capabilities;
    Ok(SpawnConfig {
        engine_id: if manifest.engine_id == "codex" { "codex-rpc".into() } else { manifest.engine_id.clone() },
        model: manifest.model.clone(),
        append_system_prompt: prompt.trim().to_string(),
        mcp_server_keys: active_mcps.iter().filter(|m| m.source_path.is_none()).map(|m| m.server_id.clone()).collect(),
        mcp_extra_config_paths: active_mcps.iter().filter_map(|m| m.source_path.clone()).collect(),
        strict_mcp_config: caps.mcp_restriction == VERIFIED,
        setting_sources: if caps.memory_isolation == VERIFIED {
            Some("project,local".into())
        } else {
            None
        },
        allowed_tools: if allowed_tools.is_empty() { None } else { Some(allowed_tools.join(",")) },
        disallowed_tools: if read_only { Some(READ_ONLY_DISALLOWED_TOOLS.into()) } else { None },
        add_dirs: dirs,
        read_only,
    })
}

/// "检查配置": readable/writable bindings, rules, capability isolation. Never touches business files.
pub fn check_agent(
    conn: &Connection,
    agent_id: &str,
    repos: &super::RepoDirectory,
    known_mcp_server_ids: Option<&[String]>,
    matrix: &CapabilityMatrix,
) -> CResult<(Value, bool)> {
    let profile = agents::get_agent(conn, agent_id)?;
    let mut items: Vec<Value> = Vec::new();
    let mut blocking = 0;
    let mut add = |level: &str, label: String, detail: String| {
        items.push(json!({ "level": level, "label": label, "detail": detail }));
    };
    if profile.active_revision == 0 {
        add("blocking", "配置版本".into(), "尚未发布配置版本，请先发布".into());
        blocking += 1;
    } else if profile.has_unpublished_changes {
        add("warning", "配置版本".into(), "存在未发布的草稿修改；检查针对当前生效版本".into());
    }
    let mut scopes:Vec<(agents::AgentBinding,Option<String>)> = agents::list_bindings(conn,agent_id,false)?.into_iter().map(|b|(b,None)).collect();
    for scope in super::groups::scopes_for_agent(conn,agent_id)? {
        scopes.push((serde_json::from_value(scope["binding"].clone())?,scope["groupId"].as_str().map(str::to_string)));
    }
    let global = profile.active_revision > 0 && agents::get_revision(conn, agent_id, profile.active_revision)?.config.scope == "global";
    if global {
        match global_workspace(agent_id) {
            Ok(path) => add("ok", "全局工作目录".into(), path),
            Err(e) => { add("blocking", "全局工作目录".into(), e.message); blocking += 1; }
        }
        let manifest = resolve(conn, &ResolveInput {
            group_id: None, agent_id, revision: None, project_id: None, repository_id: None,
            repository_path: None, known_mcp_server_ids, require_enabled: false,
        }, matrix)?;
        for reason in manifest.block_reasons { add("blocking", "全局能力".into(), reason); blocking += 1; }
        for reason in manifest.degradations { add("warning", "全局能力".into(), reason); }
    }
    if scopes.is_empty() && !global {
        add("blocking", "工作范围".into(), "请绑定仓库或加入一个群组工作范围".into());
        blocking += 1;
    }
    for (b,group_id) in &scopes {
        if b.repository_id == 0 {
            continue;
        }
        let Some(repo) = repos.get(&b.repository_id) else {
            add("blocking", format!("仓库 #{}", b.repository_id), "仓库已不在 Wise 仓库列表中".into());
            blocking += 1;
            continue;
        };
        let path = Path::new(&repo.path);
        let meta = std::fs::metadata(path);
        match meta {
            Err(_) => {
                add("blocking", repo.name.clone(), format!("目录不可访问：{}", repo.path));
                blocking += 1;
                continue;
            }
            Ok(m) => {
                if b.access_scope == "read_write" && m.permissions().readonly() {
                    add("blocking", repo.name.clone(), "目录只读，但绑定要求读写".into());
                    blocking += 1;
                } else {
                    add("ok", repo.name.clone(), format!("可访问（{}）", if b.access_scope == "read" { "只读" } else { "读写" }));
                }
            }
        }
        if !agents::repository_in_project(conn, &b.project_id, b.repository_id)? {
            add("blocking", repo.name.clone(), "仓库已不属于绑定的责任项目".into());
            blocking += 1;
        }
        if profile.active_revision > 0 {
            let manifest = resolve(
                conn,
                &ResolveInput {
                    group_id: group_id.as_deref(),
                    agent_id,
                    revision: None,
                    project_id: Some(&b.project_id),
                    repository_id: Some(b.repository_id),
                    repository_path: Some(&repo.path),
                    known_mcp_server_ids,
                    require_enabled: false,
                },
                matrix,
            )?;
            let rules: Vec<String> = manifest.repo_rules.iter().map(|r| r.path.clone()).collect();
            add(
                "ok",
                format!("{} 适用规则", repo.name),
                if rules.is_empty() { "未发现仓库原生规则文件".into() } else { rules.join("、") },
            );
            for reason in &manifest.block_reasons {
                add("blocking", format!("{} 能力", repo.name), reason.clone());
                blocking += 1;
            }
            for reason in &manifest.degradations {
                add("warning", format!("{} 降级", repo.name), reason.clone());
            }
        }
    }
    let passed = blocking == 0;
    let report = json!({
        "passed": passed,
        "revision": profile.active_revision,
        "checkedAt": now_ms(),
        "items": items,
    });
    Ok((report, passed))
}
