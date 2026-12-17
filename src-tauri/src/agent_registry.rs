use crate::wise_db;
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Command;
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

const CACHE_TTL: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

type ProbeFuture<'a> = Pin<Box<dyn Future<Output = ProbeResult> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntheticAgent {
    pub id: String,
    pub name: String,
    pub available: bool,
    pub backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    pub detected_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAgent {
    pub id: String,
    pub name: String,
    pub available: bool,
    pub backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    pub detected_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DetectedAgent {
    Claude(SyntheticAgent),
    Codex(SyntheticAgent),
    DeepSeek(SyntheticAgent),
    CodeBuddy(SyntheticAgent),
    OpenCode(SyntheticAgent),
    Qoder(SyntheticAgent),
    Antigravity(SyntheticAgent),
    Cursor(SyntheticAgent),
    Custom(CustomAgent),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAgentInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    /// 探测成功时跑 `<binary> --version` 取到的首行版本号(可选,失败为 None)。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

pub trait Probe: Send + Sync {
    fn probe<'a>(&'a self, command: &'a str, env: &'a HashMap<String, String>) -> ProbeFuture<'a>;

    fn fallback_binary<'a>(
        &'a self,
        command: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move {
            let resolve = match command {
                "codex" => crate::codex_binary::find_codex_binary,
                "dsh" => crate::dsh_binary::find_dsh_binary,
                "agy" => crate::antigravity_binary::find_antigravity_binary,
                "agent" => crate::cursor_binary::find_cursor_agent_binary,
                _ => return Err(format!("no fallback for {command}")),
            };
            tokio::task::spawn_blocking(resolve).await.map_err(|e| e.to_string())?
        })
    }
}

#[derive(Debug, Default)]
pub struct OsProbe;

#[derive(Debug, Clone)]
pub(crate) struct CustomAgentRecord {
    id: String,
    name: String,
    command: String,
    args: Vec<String>,
    env: HashMap<String, String>,
}

#[derive(Debug, Clone)]
struct RegistryState {
    agents: Vec<DetectedAgent>,
    last_probed_at: Option<Instant>,
}

pub struct AgentRegistry {
    state: RwLock<RegistryState>,
    refresh_lock: tokio::sync::Mutex<()>,
}

impl AgentRegistry {
    pub fn new() -> Self {
        Self {
            state: RwLock::new(RegistryState {
                agents: Vec::new(),
                last_probed_at: None,
            }),
            refresh_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn snapshot(&self) -> Result<Vec<DetectedAgent>, String> {
        let guard = self
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner());
        Ok(guard.agents.clone())
    }

    pub fn get(&self, id: &str) -> Result<Option<DetectedAgent>, String> {
        let guard = self
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner());
        Ok(guard
            .agents
            .iter()
            .find(|agent| agent.id() == id)
            .cloned())
    }

    pub fn is_empty(&self) -> Result<bool, String> {
        let guard = self
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner());
        Ok(guard.agents.is_empty())
    }

    pub async fn refresh_all(
        &self,
        force: bool,
        db: &Mutex<Connection>,
        probe: &dyn Probe,
    ) -> Result<Vec<DetectedAgent>, String> {
        if let Some(cached) = self.cached_snapshot(force)? {
            return Ok(cached);
        }
        let _refresh = self.refresh_lock.lock().await;
        if let Some(cached) = self.cached_snapshot(force)? {
            return Ok(cached);
        }

        let custom_records = load_custom_agents(db)?;
        let mut agents = detect_builtin_agents(probe, db).await;
        agents.extend(detect_custom_agents(custom_records, probe).await);
        let agents = deduplicate_agents(agents);
        self.replace_agents(agents)
    }

    #[allow(dead_code)]
    pub async fn refresh_builtin(
        &self,
        force: bool,
        db: &Mutex<Connection>,
        probe: &dyn Probe,
    ) -> Result<Vec<DetectedAgent>, String> {
        if let Some(cached) = self.cached_snapshot(force)? {
            return Ok(cached);
        }
        let _refresh = self.refresh_lock.lock().await;
        if let Some(cached) = self.cached_snapshot(force)? {
            return Ok(cached);
        }

        let mut agents = detect_builtin_agents(probe, db).await;
        agents.extend(
            self.snapshot()?
                .into_iter()
                .filter(|agent| matches!(agent, DetectedAgent::Custom(_))),
        );
        let agents = deduplicate_agents(agents);
        self.replace_agents(agents)
    }

    pub async fn refresh_custom(
        &self,
        force: bool,
        db: &Mutex<Connection>,
        probe: &dyn Probe,
    ) -> Result<Vec<DetectedAgent>, String> {
        if let Some(cached) = self.cached_snapshot(force)? {
            return Ok(cached);
        }
        let _refresh = self.refresh_lock.lock().await;
        if let Some(cached) = self.cached_snapshot(force)? {
            return Ok(cached);
        }

        let custom_records = load_custom_agents(db)?;
        let mut agents: Vec<DetectedAgent> = self
            .snapshot()?
            .into_iter()
            .filter(|agent| !matches!(agent, DetectedAgent::Custom(_)))
            .collect();
        if agents.is_empty() {
            agents = detect_builtin_agents(probe, db).await;
        }
        agents.extend(detect_custom_agents(custom_records, probe).await);
        let agents = deduplicate_agents(agents);
        self.replace_agents(agents)
    }

    fn cached_snapshot(&self, force: bool) -> Result<Option<Vec<DetectedAgent>>, String> {
        if force {
            return Ok(None);
        }
        let guard = self
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let fresh = guard
            .last_probed_at
            .map(|last| last.elapsed() < CACHE_TTL)
            .unwrap_or(false);
        if fresh && !guard.agents.is_empty() {
            return Ok(Some(guard.agents.clone()));
        }
        Ok(None)
    }

    fn replace_agents(&self, agents: Vec<DetectedAgent>) -> Result<Vec<DetectedAgent>, String> {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(|e| e.into_inner());
        guard.agents = agents;
        guard.last_probed_at = Some(Instant::now());
        Ok(guard.agents.clone())
    }
}

impl Default for AgentRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl Probe for OsProbe {
    fn probe<'a>(&'a self, command: &'a str, env: &'a HashMap<String, String>) -> ProbeFuture<'a> {
        // Probes run in the Rust process via tokio::process, so renderer plugin-shell capabilities do not gate them.
        Box::pin(async move { resolve_command(command, env).await })
    }
}

impl DetectedAgent {
    fn id(&self) -> &str {
        match self {
            DetectedAgent::Claude(agent)
            | DetectedAgent::Codex(agent)
            | DetectedAgent::DeepSeek(agent)
            | DetectedAgent::CodeBuddy(agent)
            | DetectedAgent::OpenCode(agent)
            | DetectedAgent::Qoder(agent)
            | DetectedAgent::Antigravity(agent)
            | DetectedAgent::Cursor(agent) => &agent.id,
            DetectedAgent::Custom(agent) => &agent.id,
        }
    }

    fn name(&self) -> &str {
        match self {
            DetectedAgent::Claude(agent)
            | DetectedAgent::Codex(agent)
            | DetectedAgent::DeepSeek(agent)
            | DetectedAgent::CodeBuddy(agent)
            | DetectedAgent::OpenCode(agent)
            | DetectedAgent::Qoder(agent)
            | DetectedAgent::Antigravity(agent)
            | DetectedAgent::Cursor(agent) => &agent.name,
            DetectedAgent::Custom(agent) => &agent.name,
        }
    }

    fn is_available(&self) -> bool {
        match self {
            DetectedAgent::Claude(agent)
            | DetectedAgent::Codex(agent)
            | DetectedAgent::DeepSeek(agent)
            | DetectedAgent::CodeBuddy(agent)
            | DetectedAgent::OpenCode(agent)
            | DetectedAgent::Qoder(agent)
            | DetectedAgent::Antigravity(agent)
            | DetectedAgent::Cursor(agent) => agent.available,
            DetectedAgent::Custom(agent) => agent.available,
        }
    }

    fn backend(&self) -> &str {
        match self {
            DetectedAgent::Claude(agent)
            | DetectedAgent::Codex(agent)
            | DetectedAgent::DeepSeek(agent)
            | DetectedAgent::CodeBuddy(agent)
            | DetectedAgent::OpenCode(agent)
            | DetectedAgent::Qoder(agent)
            | DetectedAgent::Antigravity(agent)
            | DetectedAgent::Cursor(agent) => &agent.backend,
            DetectedAgent::Custom(agent) => &agent.backend,
        }
    }

    fn dedupe_key(&self) -> String {
        match self {
            DetectedAgent::Custom(_) => self.id().to_string(),
            _ => self.backend().to_string(),
        }
    }
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn deduplicate_agents(agents: Vec<DetectedAgent>) -> Vec<DetectedAgent> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for agent in agents {
        if seen.insert(agent.dedupe_key()) {
            out.push(agent);
        }
    }
    out
}

async fn detect_builtin_agents(probe: &dyn Probe, db: &Mutex<Connection>) -> Vec<DetectedAgent> {
    let empty_env = HashMap::new();
    let (claude, codex, deepseek, codebuddy, opencode, qoder, antigravity, cursor) = tokio::join!(
        probe_builtin("claude", probe, &empty_env),
        probe_builtin("codex", probe, &empty_env),
        probe_builtin("dsh", probe, &empty_env),
        probe_builtin("codebuddy", probe, &empty_env),
        probe_builtin("opencode", probe, &empty_env),
        probe_builtin("qodercli", probe, &empty_env),
        probe_builtin("agy", probe, &empty_env),
        crate::cursor_agent::probe_cursor_registry(db, probe),
    );
    vec![
        DetectedAgent::Claude(synthetic_agent("claude", "Claude Code", "claude", claude)),
        DetectedAgent::Codex(synthetic_agent("codex", "Codex CLI", "codex", codex)),
        DetectedAgent::DeepSeek(synthetic_agent(
            "deepseek",
            "DeepSeek Harness",
            "dsh",
            deepseek,
        )),
        DetectedAgent::CodeBuddy(synthetic_agent(
            "codebuddy",
            "CodeBuddy CLI",
            "codebuddy",
            codebuddy,
        )),
        DetectedAgent::OpenCode(synthetic_agent(
            "opencode",
            "OpenCode",
            "opencode",
            opencode,
        )),
        DetectedAgent::Qoder(synthetic_agent("qoder", "Qoder CLI", "qodercli", qoder)),
        DetectedAgent::Antigravity(synthetic_agent(
            "antigravity",
            "Antigravity CLI",
            "agy",
            antigravity,
        )),
        DetectedAgent::Cursor(synthetic_agent(
            "cursor",
            "Cursor CLI",
            "agent",
            cursor,
        )),
    ]
}

fn probe_custom_agent(
    record: CustomAgentRecord,
    probe: &dyn Probe,
) -> Pin<Box<dyn Future<Output = DetectedAgent> + Send + '_>> {
    Box::pin(async move {
        let result = probe.probe(&record.command, &record.env).await;
        DetectedAgent::Custom(custom_agent(record, result))
    })
}

async fn detect_custom_agents(
    records: Vec<CustomAgentRecord>,
    probe: &dyn Probe,
) -> Vec<DetectedAgent> {
    const PROBE_CHUNK: usize = 4;
    let mut out = Vec::with_capacity(records.len());
    for chunk in records.chunks(PROBE_CHUNK) {
        let batch = futures_util::future::join_all(
            chunk
                .iter()
                .cloned()
                .map(|record| probe_custom_agent(record, probe)),
        )
        .await;
        out.extend(batch);
    }
    out
}

async fn probe_builtin(
    command: &str,
    probe: &dyn Probe,
    env: &HashMap<String, String>,
) -> ProbeResult {
    if command == "codex" || command == "agy" {
        return probe_selected_builtin(command, probe, env).await;
    }

    let first = probe.probe(command, env).await;
    if first.ok {
        return first;
    }
    if command == "dsh" {
        return match probe.fallback_binary(command).await {
            Ok(path) => probe.probe(&path, env).await,
            Err(fallback_error) => ProbeResult {
                ok: false,
                error: Some(format!(
                    "{}; {}",
                    first
                        .error
                        .unwrap_or_else(|| "binary not found on PATH".to_string()),
                    fallback_error
                )),
                resolved_path: first.resolved_path,
                version: None,
            },
        };
    }
    if command != "claude" {
        return first;
    }

    let fallback = dirs::home_dir().map(|home| home.join(".claude/local/claude"));
    match fallback {
        Some(path) if path.is_file() => {
            let fallback_command = path.to_string_lossy().to_string();
            let fallback_result = probe.probe(&fallback_command, env).await;
            if fallback_result.ok {
                fallback_result
            } else {
                ProbeResult {
                    ok: false,
                    error: Some(format!(
                        "{}; fallback {} failed",
                        first
                            .error
                            .unwrap_or_else(|| "binary not found on PATH".to_string()),
                        fallback_command
                    )),
                    resolved_path: None,
                    version: None,
                }
            }
        }
        _ => ProbeResult {
            ok: false,
            error: Some(format!(
                "{}; fallback ~/.claude/local/claude not found",
                first
                    .error
                    .unwrap_or_else(|| "binary not found on PATH".to_string())
            )),
            resolved_path: None,
            version: None,
        },
    }
}

async fn probe_selected_builtin(
    command: &str,
    probe: &dyn Probe,
    env: &HashMap<String, String>,
) -> ProbeResult {
    // Match session startup's resolver: a different PATH copy may have another version.
    let selected = probe.fallback_binary(command).await;
    if let Ok(path) = &selected {
        let result = probe.probe(path, env).await;
        if result.ok {
            return result;
        }
    }
    let first = probe.probe(command, env).await;
    if first.ok {
        return first;
    }
    match selected {
        Ok(_) => first,
        Err(fallback_error) => ProbeResult {
            ok: false,
            error: Some(format!(
                "{}; {}",
                first.error.unwrap_or_else(|| "binary not found on PATH".to_string()),
                fallback_error
            )),
            resolved_path: first.resolved_path,
            version: None,
        },
    }
}

fn synthetic_agent(kind: &str, name: &str, command: &str, result: ProbeResult) -> SyntheticAgent {
    SyntheticAgent {
        id: kind.to_string(),
        name: name.to_string(),
        available: result.ok,
        backend: kind.to_string(),
        binary_path: result.resolved_path,
        detected_at: now_iso(),
        failure_reason: if result.ok {
            None
        } else {
            Some(
                result
                    .error
                    .unwrap_or_else(|| "binary not found on PATH".to_string()),
            )
        },
        installed_version: result.version,
        command: command.to_string(),
    }
}

fn custom_agent(record: CustomAgentRecord, result: ProbeResult) -> CustomAgent {
    CustomAgent {
        id: format!("custom:{}", record.id),
        name: record.name,
        available: result.ok,
        backend: "custom".to_string(),
        binary_path: result.resolved_path,
        detected_at: now_iso(),
        failure_reason: if result.ok {
            None
        } else {
            Some(
                result
                    .error
                    .unwrap_or_else(|| "binary not found on PATH".to_string()),
            )
        },
        installed_version: result.version,
        command: record.command,
        args: record.args,
        env: record.env,
    }
}

async fn resolve_command(command: &str, env: &HashMap<String, String>) -> ProbeResult {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return ProbeResult {
            ok: false,
            error: Some("command is required".to_string()),
            resolved_path: None,
            version: None,
        };
    }

    if looks_like_path(trimmed) {
        let path = Path::new(trimmed);
        if is_runnable_binary(path) {
            return ProbeResult {
                ok: true,
                error: None,
                resolved_path: Some(path.to_string_lossy().to_string()),
                version: probe_binary_version(Path::new(trimmed), env).await,
            };
        }
        return ProbeResult {
            ok: false,
            error: Some("binary path does not exist".to_string()),
            resolved_path: None,
            version: None,
        };
    }

    let resolver = if cfg!(windows) { "where" } else { "which" };
    let mut cmd = tokio::process::Command::new(resolver);
    cmd.kill_on_drop(true);
    cmd.arg(trimmed);
    cmd.env("PATH", merge_path_env(env));
    for (key, value) in env {
        cmd.env(key, value);
    }

    match tokio::time::timeout(PROBE_TIMEOUT, cmd.output()).await {
        Ok(Ok(output)) if output.status.success() => {
            let path = String::from_utf8_lossy(&output.stdout)
                .lines()
                .next()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_string);
            match path {
                Some(path) => {
                    if is_runnable_binary(Path::new(&path)) {
                        let version = probe_binary_version(Path::new(&path), env).await;
                        ProbeResult {
                            ok: true,
                            error: None,
                            resolved_path: Some(path),
                            version,
                        }
                    } else if Path::new(&path).is_symlink() {
                        ProbeResult {
                            ok: false,
                            error: Some(format!(
                                "binary symlink is broken: {path}（请删除后重新安装）"
                            )),
                            resolved_path: Some(path),
                            version: None,
                        }
                    } else {
                        ProbeResult {
                            ok: false,
                            error: Some(format!("binary not executable or missing: {path}")),
                            resolved_path: Some(path),
                            version: None,
                        }
                    }
                }
                None => ProbeResult {
                    ok: false,
                    error: Some("resolver returned no path".to_string()),
                    resolved_path: None,
                    version: None,
                },
            }
        }
        Ok(Ok(output)) => {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            ProbeResult {
                ok: false,
                error: Some(if stderr.is_empty() {
                    "binary not found on PATH".to_string()
                } else {
                    stderr
                }),
                resolved_path: None,
                version: None,
            }
        }
        Ok(Err(error)) => ProbeResult {
            ok: false,
            error: Some(error.to_string()),
            resolved_path: None,
            version: None,
        },
        Err(_) => ProbeResult {
            ok: false,
            error: Some("probe timed out after 2s".to_string()),
            resolved_path: None,
            version: None,
        },
    }
}

/// 探测成功后跑 `<binary> --version` 取首行作为版本号;失败/超时(5s)回 None。
/// 注意:对路径形式的 binary 直接执行;对命令名形式通过 `which/where` 解析过的绝对路径执行。
async fn probe_binary_version(bin: &Path, env: &HashMap<String, String>) -> Option<String> {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.kill_on_drop(true);
    cmd.arg("--version");
    cmd.envs(env);
    // npm launchers use /usr/bin/env node; GUI PATH may not contain Node.
    cmd.env("PATH", merge_path_env(env));
    match tokio::time::timeout(Duration::from_secs(5), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        _ => None,
    }
}

fn looks_like_path(command: &str) -> bool {
    let path = Path::new(command);
    path.is_absolute() || command.contains('/') || command.contains('\\')
}

fn is_runnable_binary(path: &Path) -> bool {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                meta.permissions().mode() & 0o111 != 0
            }
            #[cfg(not(unix))]
            {
                true
            }
        }
        _ => false,
    }
}

fn builtin_command_name(kind: &str) -> Option<&'static str> {
    match kind.trim().to_lowercase().as_str() {
        "claude" => Some("claude"),
        "codex" => Some("codex"),
        "deepseek" => Some("dsh"),
        "codebuddy" => Some("codebuddy"),
        "opencode" => Some("opencode"),
        "qoder" => Some("qodercli"),
        "antigravity" => Some("agy"),
        _ => None,
    }
}

/// Remove broken symlinks on PATH that block `npm install -g` from linking the CLI bin.
fn clear_blocking_broken_bins(command: &str, path_env: &str) -> Result<Vec<String>, String> {
    let mut removed = Vec::new();
    let separator = path_env_separator();
    for dir in path_env.split(separator) {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(trimmed).join(command);
        if !candidate.is_symlink() {
            continue;
        }
        if std::fs::symlink_metadata(&candidate).is_ok() && std::fs::metadata(&candidate).is_err() {
            std::fs::remove_file(&candidate).map_err(|e| {
                format!(
                    "无法移除损坏的符号链接 {}: {e}",
                    candidate.to_string_lossy()
                )
            })?;
            removed.push(candidate.to_string_lossy().to_string());
        }
    }
    Ok(removed)
}

static PATH_SEARCH_PREFIXES: OnceLock<Vec<PathBuf>> = OnceLock::new();

fn path_search_prefixes() -> &'static [PathBuf] {
    PATH_SEARCH_PREFIXES.get_or_init(|| {
        let mut prefixes = Vec::new();
        #[cfg(not(windows))]
        {
            prefixes.extend([
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
                PathBuf::from("/usr/bin"),
                PathBuf::from("/bin"),
            ]);
        }
        #[cfg(windows)]
        {
            if let Some(home) = dirs::home_dir() {
                prefixes.push(home.join("AppData/Roaming/npm"));
                prefixes.push(home.join("AppData/Local/npm"));
            }
            prefixes.push(PathBuf::from(r"C:\Program Files\nodejs"));
            prefixes.push(PathBuf::from(r"C:\Program Files (x86)\nodejs"));
        }
        if let Some(home) = dirs::home_dir() {
            prefixes.push(home.join("bin"));
            prefixes.push(home.join(".local/bin"));
            prefixes.push(home.join(".opencode/bin"));
            prefixes.push(home.join(".volta/bin"));
            prefixes.push(home.join(".bun/bin"));
            prefixes.push(home.join(".npm-global/bin"));
            collect_node_version_bins(home.join(".nvm/versions/node"), &mut prefixes);
            if let Ok(nvm_dir) = std::env::var("NVM_DIR") {
                collect_node_version_bins(PathBuf::from(nvm_dir).join("versions/node"), &mut prefixes);
            }
            for base in [
                home.join(".local/share/fnm/node-versions"),
                home.join(".fnm/node-versions"),
            ] {
                if let Ok(entries) = std::fs::read_dir(base) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        prefixes.push(path.join("installation/bin"));
                        prefixes.push(path.join("bin"));
                    }
                }
            }
        }
        prefixes
    })
}

fn collect_node_version_bins(base: PathBuf, prefixes: &mut Vec<PathBuf>) {
    if let Ok(entries) = std::fs::read_dir(base) {
        let mut nodes: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        nodes.sort_by(|a, b| b.cmp(a));
        for node_dir in nodes {
            prefixes.push(node_dir.join("bin"));
        }
    }
}

fn merge_path_env(extra_env: &HashMap<String, String>) -> String {
    let mut seen = HashSet::new();
    let mut parts = Vec::new();
    let separator = if cfg!(windows) { ';' } else { ':' };

    for path in path_search_prefixes() {
        let value = path.to_string_lossy().to_string();
        if path.is_dir() && seen.insert(value.clone()) {
            parts.push(value);
        }
    }

    if let Some(path_value) = extra_env.get("PATH") {
        push_path_parts(path_value, separator, &mut seen, &mut parts);
    }
    if let Ok(path_value) = std::env::var("PATH") {
        push_path_parts(&path_value, separator, &mut seen, &mut parts);
    }

    parts.join(if cfg!(windows) { ";" } else { ":" })
}

fn push_path_parts(
    path_value: &str,
    separator: char,
    seen: &mut HashSet<String>,
    parts: &mut Vec<String>,
) {
    for part in path_value.split(separator) {
        let trimmed = part.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            parts.push(trimmed.to_string());
        }
    }
}

fn normalize_custom_input(input: CustomAgentInput) -> Result<CustomAgentRecord, String> {
    let id = input
        .id
        .as_deref()
        .map(strip_custom_prefix)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("agent name is required".to_string());
    }
    let command = input.command.trim().to_string();
    if command.is_empty() {
        return Err("command is required".to_string());
    }
    let args = input
        .args
        .into_iter()
        .map(|arg| arg.trim().to_string())
        .filter(|arg| !arg.is_empty())
        .collect();
    let env = input
        .env
        .into_iter()
        .filter_map(|(key, value)| {
            let key = key.trim().to_string();
            if key.is_empty() {
                None
            } else {
                Some((key, value))
            }
        })
        .collect();

    Ok(CustomAgentRecord {
        id,
        name,
        command,
        args,
        env,
    })
}

fn strip_custom_prefix(id: &str) -> &str {
    id.strip_prefix("custom:").unwrap_or(id)
}

pub(crate) fn load_custom_agents(db: &Mutex<Connection>) -> Result<Vec<CustomAgentRecord>, String> {
    let conn = crate::wise_db::lock_conn(db);
    let mut stmt = conn
        .prepare(
            "SELECT id, name, command, args_json, env_json
             FROM agent_custom
             ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let args_json: String = row.get(3)?;
            let env_json: String = row.get(4)?;
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                args_json,
                env_json,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for row in rows {
        let (id, name, command, args_json, env_json) = row.map_err(|e| e.to_string())?;
        let args: Vec<String> = serde_json::from_str(&args_json)
            .map_err(|e| format!("invalid custom agent args JSON for {id}: {e}"))?;
        let env: HashMap<String, String> = serde_json::from_str(&env_json)
            .map_err(|e| format!("invalid custom agent env JSON for {id}: {e}"))?;
        out.push(CustomAgentRecord {
            id,
            name,
            command,
            args,
            env,
        });
    }
    Ok(out)
}

pub(crate) fn insert_custom_agent(
    db: &Mutex<Connection>,
    input: CustomAgentInput,
) -> Result<CustomAgentRecord, String> {
    let record = normalize_custom_input(input)?;
    let args_json = serde_json::to_string(&record.args).map_err(|e| e.to_string())?;
    let env_json = serde_json::to_string(&record.env).map_err(|e| e.to_string())?;
    let now = now_iso();
    let conn = crate::wise_db::lock_conn(db);
    conn.execute(
        "INSERT INTO agent_custom (id, name, command, args_json, env_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT(id)
         DO UPDATE SET
           name = excluded.name,
           command = excluded.command,
           args_json = excluded.args_json,
           env_json = excluded.env_json,
           updated_at = excluded.updated_at",
        params![
            record.id,
            record.name,
            record.command,
            args_json,
            env_json,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(record)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BuiltinInstallSpec {
    npm_package: &'static str,
}

const ANTIGRAVITY_INSTALL_SH_CMD: &str = "curl -fsSL https://antigravity.google/cli/install.sh | bash";
#[cfg(windows)]
const ANTIGRAVITY_INSTALL_PS1_CMD: &str = "irm https://antigravity.google/cli/install.ps1 | iex";
const ANTIGRAVITY_UPDATER_MANIFEST_BASE_URL: &str =
    "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const ANTIGRAVITY_GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest";

fn parse_builtin_install_kind(kind: &str) -> Result<BuiltinInstallSpec, String> {
    match kind.trim().to_lowercase().as_str() {
        "claude" => Ok(BuiltinInstallSpec {
            npm_package: "@anthropic-ai/claude-code",
        }),
        "codex" => Ok(BuiltinInstallSpec {
            npm_package: "@openai/codex",
        }),
        "deepseek" => Ok(BuiltinInstallSpec {
            npm_package: "@deepseek-ai/dsh",
        }),
        "codebuddy" => Ok(BuiltinInstallSpec {
            npm_package: "@tencent-ai/codebuddy-code",
        }),
        "opencode" => Ok(BuiltinInstallSpec {
            npm_package: "opencode-ai",
        }),
        "qoder" => Ok(BuiltinInstallSpec {
            npm_package: "@qoder-ai/qodercli",
        }),
        "antigravity" => Ok(BuiltinInstallSpec {
            // Antigravity CLI 走官方安装脚本，不通过 npm 分发。
            npm_package: "antigravity-cli",
        }),
        "" => Err("kind is required".to_string()),
        other => Err(format!("不支持一键安装的运行入口：{other}")),
    }
}

fn path_env_separator() -> char {
    if cfg!(windows) {
        ';'
    } else {
        ':'
    }
}

fn resolve_npm_binary(path_env: &str) -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    for dir in path_env.split(path_env_separator()) {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            continue;
        }
        candidates.push(PathBuf::from(trimmed).join(if cfg!(windows) {
            "npm.cmd"
        } else {
            "npm"
        }));
    }
    candidates.push(PathBuf::from(if cfg!(windows) { "npm.cmd" } else { "npm" }));

    for candidate in candidates {
        if candidate == PathBuf::from("npm") || candidate == PathBuf::from("npm.cmd") {
            if Command::new(&candidate)
                .arg("--version")
                .output()
                .map(|output| output.status.success())
                .unwrap_or(false)
            {
                return Ok(candidate);
            }
            continue;
        }
        if candidate.is_file() {
            return Ok(candidate);
        }
    }

    Err(
        "未找到 npm。请先安装 Node.js（https://nodejs.org），并确保 npm 在 PATH 中。"
            .to_string(),
    )
}

fn run_npm_global_install(
    npm_bin: &Path,
    home: &str,
    path_env: &str,
    package: &str,
) -> Result<std::process::Output, String> {
    Command::new(npm_bin)
        .args(["install", "-g", package])
        .env("HOME", home)
        .env("PATH", path_env)
        .output()
        .map_err(|e| format!("执行 npm install -g {package} 失败: {e}"))
}

fn run_npm_global_uninstall(
    npm_bin: &Path,
    home: &str,
    path_env: &str,
    package: &str,
) -> Result<std::process::Output, String> {
    Command::new(npm_bin)
        .args(["uninstall", "-g", package])
        .env("HOME", home)
        .env("PATH", path_env)
        .output()
        .map_err(|e| format!("执行 npm uninstall -g {package} 失败: {e}"))
}

pub(crate) fn delete_custom_agent(db: &Mutex<Connection>, id: &str) -> Result<(), String> {
    let row_id = strip_custom_prefix(id.trim()).trim();
    if row_id.is_empty() {
        return Err("custom agent id is required".to_string());
    }
    let conn = crate::wise_db::lock_conn(db);
    conn.execute("DELETE FROM agent_custom WHERE id = ?1", params![row_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn resolve_builtin_npm_package(kind: &str, update: bool) -> Result<String, String> {
    let normalized_kind = kind.trim().to_lowercase();
    let spec = parse_builtin_install_kind(&normalized_kind)?;
    Ok(if update && normalized_kind == "opencode" {
        "opencode-ai@latest".to_string()
    } else {
        spec.npm_package.to_string()
    })
}

async fn run_agent_registry_npm_global_install(
    normalized_kind: String,
    package: String,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<DetectedAgent>, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let home_s = home.to_string_lossy().to_string();
    let path_env =
        crate::claude_commands::merge_path_env(&crate::claude_commands::claude_path_search_prefixes());
    let command_name = builtin_command_name(&normalized_kind)
        .ok_or_else(|| format!("无法解析 {} 对应的 CLI 命令名", normalized_kind))?;
    let package_for_error = package.clone();

    let install_output = tokio::task::spawn_blocking(move || {
        let npm = resolve_npm_binary(&path_env)?;
        let removed = clear_blocking_broken_bins(command_name, &path_env)?;
        let output = run_npm_global_install(&npm, &home_s, &path_env, &package)?;
        Ok::<_, String>((output, removed))
    })
    .await
    .map_err(|e| format!("安装任务被中断: {e}"))??;

    let (install_output, removed_bins) = install_output;
    let stdout = String::from_utf8_lossy(&install_output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&install_output.stderr).to_string();
    if !install_output.status.success() {
        let removed_hint = if removed_bins.is_empty() {
            String::new()
        } else {
            format!(
                "\n已自动移除损坏的符号链接：{}",
                removed_bins.join("、")
            )
        };
        let eexist_hint = if stderr.contains("EEXIST") {
            format!(
                "\n提示：PATH 上已有同名文件占用安装位置（常见于 Homebrew Cask 残留）。\
                 可手动执行 `rm <路径>` 删除旧链接后重试，或使用 `npm install -g {package_for_error} --force`。{removed_hint}"
            )
        } else {
            removed_hint
        };
        return Err(format!(
            "安装 {} 失败（退出码 {:?}）\n{stdout}\n{stderr}{eexist_hint}",
            package_for_error,
            install_output.status.code()
        ));
    }

    let probe = OsProbe;
    let agents = registry.refresh_all(true, &db.0, &probe).await?;
    verify_builtin_install(&agents, &normalized_kind)?;
    Ok(agents)
}

fn verify_builtin_install(agents: &[DetectedAgent], kind: &str) -> Result<(), String> {
    let available = agents.iter().any(|agent| agent.id() == kind && agent.is_available());
    if !available || installed_version_from_snapshot(agents, kind).is_none() {
        if kind == "antigravity" {
            return Err(
                "Antigravity CLI 操作已完成，但 antigravity 的运行校验失败：未检测到可运行的 CLI 版本。请检查安装目录权限及 PATH，修复后点击刷新检测。"
                    .to_string(),
            );
        }
        return Err(format!(
            "npm 已完成，但 {kind} 的运行校验失败：未检测到可运行的 CLI 版本。请检查 Node.js、安装目录权限及 PATH，修复后点击刷新检测。"
        ));
    }
    Ok(())
}

fn format_cli_output_lines(stdout: &str, stderr: &str) -> String {
    let mut lines = Vec::new();
    for raw in [stdout, stderr] {
        for chunk in raw.split(|c| c == '\n' || c == '\r') {
            let trimmed = chunk.trim();
            if !trimmed.is_empty() {
                lines.push(trimmed);
            }
        }
    }
    lines.join("\n")
}

/// Official `install.sh` / `install.ps1` exit 0 without upgrading when `agy` already exists;
/// updates must invoke the installed CLI's native `<agy> update` command instead.
fn run_antigravity_update_command(
    binary: &Path,
    home: &Path,
    path_env: &str,
) -> Result<std::process::Output, String> {
    let mut cmd = Command::new(binary);
    cmd.arg("update")
        .env("PATH", path_env)
        .env_remove("AGY_CLI_DISABLE_AUTO_UPDATE")
        .stdin(std::process::Stdio::null());
    #[cfg(not(windows))]
    cmd.env("HOME", home);
    #[cfg(windows)]
    cmd.env("USERPROFILE", home);
    cmd.output().map_err(|e| {
        format!(
            "执行 Antigravity CLI 原生更新（{} update）失败：{e}",
            binary.display()
        )
    })
}

async fn run_antigravity_native_update(
    detected_path: Option<String>,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<(Vec<DetectedAgent>, String), String> {
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let path_env = crate::antigravity_binary::antigravity_merged_path_env();

    let output = tokio::task::spawn_blocking(move || {
        let binary = crate::antigravity_binary::find_antigravity_binary().or_else(|err| {
            detected_path
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty() && Path::new(p).is_file())
                .ok_or(err)
        })?;
        run_antigravity_update_command(Path::new(&binary), &home, &path_env)
    })
    .await
    .map_err(|e| format!("更新任务被中断: {e}"))??;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let detail = format_cli_output_lines(&stdout, &stderr);
    if !output.status.success() {
        let lock_hint = if detail.contains("update.lock") {
            "\n提示：若存在残留的更新锁文件，可清理 ~/.gemini/antigravity-cli/updater/update.lock 后重试。"
        } else {
            ""
        };
        return Err(if detail.is_empty() {
            format!(
                "Antigravity CLI 更新失败（退出码 {:?}）{lock_hint}",
                output.status.code()
            )
        } else {
            format!(
                "Antigravity CLI 更新失败（退出码 {:?}）\n{detail}{lock_hint}",
                output.status.code()
            )
        });
    }

    let probe = OsProbe;
    let agents = registry.refresh_all(true, &db.0, &probe).await?;
    verify_builtin_install(&agents, "antigravity")?;
    Ok((agents, detail))
}

async fn run_antigravity_script_install(
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<DetectedAgent>, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let home_s = home.to_string_lossy().to_string();
    let path_env = crate::antigravity_binary::antigravity_merged_path_env();

    let (output, removed_bins) = tokio::task::spawn_blocking(move || {
        let removed = clear_blocking_broken_bins("agy", &path_env)?;
        #[cfg(not(windows))]
        let output = Command::new("bash")
            .args(["-c", ANTIGRAVITY_INSTALL_SH_CMD])
            .env("HOME", &home_s)
            .env("PATH", &path_env)
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|e| format!("执行 Antigravity CLI 安装脚本失败: {e}"))?;
        #[cfg(windows)]
        let output = Command::new("powershell")
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                ANTIGRAVITY_INSTALL_PS1_CMD,
            ])
            .env("USERPROFILE", &home_s)
            .env("PATH", &path_env)
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|e| format!("执行 Antigravity CLI 安装脚本失败: {e}"))?;
        Ok::<_, String>((output, removed))
    })
    .await
    .map_err(|e| format!("安装任务被中断: {e}"))??;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if !output.status.success() {
        let removed_hint = if removed_bins.is_empty() {
            String::new()
        } else {
            format!("\n已自动移除损坏的符号链接：{}", removed_bins.join("、"))
        };
        return Err(format!(
            "安装 Antigravity CLI 失败（退出码 {:?}）\n{stdout}\n{stderr}{removed_hint}",
            output.status.code()
        ));
    }

    let probe = OsProbe;
    let agents = registry.refresh_all(true, &db.0, &probe).await?;
    verify_builtin_install(&agents, "antigravity")?;
    Ok(agents)
}

fn is_antigravity_binary_name(path: &Path) -> bool {
    matches!(
        path.file_name().and_then(|n| n.to_str()),
        Some("agy" | "agy.exe" | "agy.cmd")
    )
}

fn uninstall_antigravity_binaries(detected_path: Option<String>) -> Result<Vec<String>, String> {
    let mut targets: Vec<PathBuf> = Vec::new();
    if let Some(path) = detected_path {
        let p = PathBuf::from(path.trim());
        if is_antigravity_binary_name(&p) {
            targets.push(p);
        }
    }
    #[cfg(not(windows))]
    if let Some(home) = dirs::home_dir() {
        targets.push(home.join(".local/bin/agy"));
    }
    #[cfg(windows)]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            targets.push(PathBuf::from(trimmed).join("agy/bin/agy.exe"));
            targets.push(PathBuf::from(trimmed).join("Antigravity/agy.exe"));
        }
    }

    let mut seen = HashSet::new();
    let mut removed = Vec::new();
    for target in targets {
        let key = target.to_string_lossy().to_string();
        if !seen.insert(key.clone()) {
            continue;
        }
        if std::fs::symlink_metadata(&target).is_ok() {
            std::fs::remove_file(&target)
                .map_err(|e| format!("无法删除 Antigravity CLI 可执行文件 {key}: {e}"))?;
            removed.push(key);
        }
    }

    if removed.is_empty() {
        return Err(
            "未找到可移除的 Antigravity CLI 可执行文件（agy）。若通过其他路径或包管理器安装，请手动卸载。"
                .to_string(),
        );
    }
    Ok(removed)
}

#[tauri::command]
pub async fn agent_registry_install_builtin(
    kind: String,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<DetectedAgent>, String> {
    let normalized_kind = kind.trim().to_lowercase();
    let _spec = parse_builtin_install_kind(&normalized_kind)?;

    let snapshot = registry.snapshot()?;
    if let Some(agent) = snapshot.iter().find(|agent| agent.id() == normalized_kind) {
        if agent.is_available() {
            return Err(format!("{} 已就绪，无需重复安装", agent.name()));
        }
    }

    if normalized_kind == "antigravity" {
        return run_antigravity_script_install(registry, db).await;
    }

    let package = resolve_builtin_npm_package(&normalized_kind, false)?;
    run_agent_registry_npm_global_install(normalized_kind, package, registry, db).await
}

/// Native Codex installs must update the executable actually selected by the runtime.
fn is_standalone_codex(binary: &Path, home: &Path) -> bool {
    let root = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"))
        .join("packages/standalone");
    match (std::fs::canonicalize(binary), std::fs::canonicalize(root)) {
        (Ok(binary), Ok(root)) => binary.starts_with(root),
        _ => false,
    }
}

fn verify_builtin_update(agents: &[DetectedAgent], kind: &str, previous: Option<&str>) -> Result<(), String> {
    verify_builtin_install(agents, kind)?;
    let installed = installed_version_from_snapshot(agents, kind).unwrap_or_default();
    if previous == Some(installed.as_str()) {
        return Err(format!(
            "更新命令已结束，但实际使用的 {kind} 版本仍为 {installed}，更新未生效。请检查是否存在多份安装，以及当前执行文件的安装来源。"
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_registry_update_builtin(
    kind: String,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<DetectedAgent>, String> {
    let normalized_kind = kind.trim().to_lowercase();
    parse_builtin_install_kind(&normalized_kind)?;

    let snapshot = registry.snapshot()?;
    let agent = snapshot
        .iter()
        .find(|agent| agent.id() == normalized_kind)
        .ok_or_else(|| format!("未找到运行入口：{normalized_kind}"))?;
    if !agent.is_available() {
        return Err(format!("{} 尚未就绪，请先一键安装", agent.name()));
    }

    let previous = installed_version_from_snapshot(&snapshot, &normalized_kind);
    if normalized_kind == "antigravity" {
        let detected_path = match agent {
            DetectedAgent::Antigravity(a) => a.binary_path.clone(),
            _ => None,
        };
        let (agents, update_detail) =
            run_antigravity_native_update(detected_path, registry, db).await?;
        if let Err(err) = verify_builtin_update(&agents, &normalized_kind, previous.as_deref()) {
            return Err(if update_detail.is_empty() {
                err
            } else {
                format!("{err}\n命令输出：\n{update_detail}")
            });
        }
        return Ok(agents);
    }
    if normalized_kind == "codex" {
        let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
        let binary = tokio::task::spawn_blocking(crate::codex_binary::find_codex_binary)
            .await.map_err(|e| e.to_string())??;
        if is_standalone_codex(Path::new(&binary), &home) {
            let path_env = crate::codex_binary::codex_merged_path_env();
            let output = tokio::task::spawn_blocking(move || {
                Command::new(&binary).arg("update")
                    .env("PATH", path_env).env("HOME", home)
                    .stdin(std::process::Stdio::null())
                    .output().map_err(|e| format!("执行 Codex 原生更新失败：{e}"))
            }).await.map_err(|e| format!("更新任务被中断：{e}"))??;
            if !output.status.success() {
                return Err(format!("Codex 原生更新失败：\n{}\n{}",
                    String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr)));
            }
            let agents = registry.refresh_all(true, &db.0, &OsProbe).await?;
            verify_builtin_update(&agents, &normalized_kind, previous.as_deref())?;
            return Ok(agents);
        }
    }
    let package = resolve_builtin_npm_package(&normalized_kind, true)?;
    let agents = run_agent_registry_npm_global_install(normalized_kind.clone(), package, registry, db).await?;
    verify_builtin_update(&agents, &normalized_kind, previous.as_deref())?;
    Ok(agents)
}

fn parse_builtin_uninstall_kind(kind: &str) -> Result<BuiltinInstallSpec, String> {
    match kind.trim().to_lowercase().as_str() {
        "claude" | "codex" | "deepseek" | "codebuddy" | "opencode" | "qoder" | "antigravity" => {
            parse_builtin_install_kind(kind)
        }
        "cursor" => Ok(BuiltinInstallSpec {
            // Cursor CLI 非 npm；卸载仅清除 Wise 侧 API Key。
            npm_package: "cursor-agent-cli",
        }),
        "" => Err("kind is required".to_string()),
        other => Err(format!("不支持一键卸载的运行入口：{other}")),
    }
}

#[tauri::command]
pub async fn agent_registry_uninstall_builtin(
    kind: String,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<DetectedAgent>, String> {
    let normalized_kind = kind.trim().to_lowercase();
    let spec = parse_builtin_uninstall_kind(&normalized_kind)?;

    if normalized_kind == "cursor" {
        crate::cursor_agent::clear_cursor_api_key(&db.0)?;
        let probe = OsProbe;
        return registry.refresh_all(true, &db.0, &probe).await;
    }

    if normalized_kind == "antigravity" {
        let detected_path = registry
            .snapshot()?
            .into_iter()
            .find_map(|agent| match agent {
                DetectedAgent::Antigravity(a) => a.binary_path,
                _ => None,
            });
        tokio::task::spawn_blocking(move || uninstall_antigravity_binaries(detected_path))
            .await
            .map_err(|e| format!("卸载任务被中断: {e}"))??;
        let probe = OsProbe;
        return registry.refresh_all(true, &db.0, &probe).await;
    }

    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let home_s = home.to_string_lossy().to_string();
    let path_env =
        crate::claude_commands::merge_path_env(&crate::claude_commands::claude_path_search_prefixes());
    let package = spec.npm_package.to_string();

    let uninstall_output = tokio::task::spawn_blocking(move || {
        let npm = resolve_npm_binary(&path_env)?;
        run_npm_global_uninstall(&npm, &home_s, &path_env, &package)
    })
    .await
    .map_err(|e| format!("卸载任务被中断: {e}"))??;

    let stdout = String::from_utf8_lossy(&uninstall_output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&uninstall_output.stderr).to_string();
    if !uninstall_output.status.success() {
        return Err(format!(
            "卸载 {} 失败（退出码 {:?}）\n{stdout}\n{stderr}",
            spec.npm_package,
            uninstall_output.status.code()
        ));
    }

    let probe = OsProbe;
    registry.refresh_all(true, &db.0, &probe).await
}

#[tauri::command]
pub async fn agent_registry_list(
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<DetectedAgent>, String> {
    let snapshot = registry.snapshot()?;
    if snapshot.is_empty() {
        let probe = OsProbe;
        return registry.refresh_all(false, &db.0, &probe).await;
    }
    Ok(snapshot)
}

#[tauri::command]
pub async fn agent_registry_refresh(
    force: bool,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Vec<DetectedAgent>, String> {
    let probe = OsProbe;
    registry.refresh_all(force, &db.0, &probe).await
}

#[tauri::command]
pub async fn agent_registry_get(
    id: String,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<Option<DetectedAgent>, String> {
    let probe = OsProbe;
    if registry.is_empty()? {
        registry.refresh_all(false, &db.0, &probe).await?;
    }
    registry.get(&id)
}

#[tauri::command]
pub async fn agent_registry_test_custom(
    id: Option<String>,
    name: String,
    command: String,
    args: Vec<String>,
    env: HashMap<String, String>,
) -> Result<ProbeResult, String> {
    let input = CustomAgentInput {
        id,
        name,
        command,
        args,
        env,
    };
    let record = normalize_custom_input(input)?;
    let probe = OsProbe;
    Ok(probe.probe(&record.command, &record.env).await)
}

#[tauri::command]
pub async fn agent_registry_save_custom(
    id: Option<String>,
    name: String,
    command: String,
    args: Vec<String>,
    env: HashMap<String, String>,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<DetectedAgent, String> {
    let input = CustomAgentInput {
        id,
        name,
        command,
        args,
        env,
    };
    let record = insert_custom_agent(&db.0, input)?;
    let id = format!("custom:{}", record.id);
    let probe = OsProbe;
    let agents = registry.refresh_custom(true, &db.0, &probe).await?;
    agents
        .into_iter()
        .find(|agent| agent.id() == id)
        .ok_or_else(|| "saved custom agent was not found after refresh".to_string())
}

#[tauri::command]
pub async fn agent_registry_delete_custom(
    id: String,
    registry: tauri::State<'_, AgentRegistry>,
    db: tauri::State<'_, wise_db::WiseDb>,
) -> Result<(), String> {
    delete_custom_agent(&db.0, &id)?;
    let probe = OsProbe;
    registry.refresh_custom(true, &db.0, &probe).await?;
    Ok(())
}

// ──────────────────── npm latest 版本查询 + 缓存 ────────────────────
//
// 设计要点:
// - cursor 走 SDK bridge 不查 npm,直接返回 `manual = true` + `latest = None`。
// - custom agents 同理标 `manual = true`。
// - 内置 npm kind(claude/codex/deepseek/codebuddy/opencode/qoder)命中 npm registry `dist-tags.latest`。
// - 缓存 5min TTL,模块级 `OnceLock<RwLock<HashMap<kind, (checked_at, info)>>>`,
//   不依赖 `app.manage(...)`,无新增状态注入。
// - `installed` 实时从 registry snapshot 取(避免用户刚装/更新完还显示旧值)。

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestVersionInfo {
    /// "claude" | "codex" | "deepseek" | "codebuddy" | "opencode" | "qoder" | "antigravity" | "cursor" | "custom:<id>"
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest: Option<String>,
    pub upgradable: bool,
    /// cursor / custom 走非 npm 渠道,UI 提示「手动更新」且不调 update_builtin。
    pub manual: bool,
    /// 查询 unix 秒;前端可用于「N 分钟前查询」之类的提示。
    pub checked_at: i64,
}

const LATEST_TTL_SECS: i64 = 300;

static LATEST_CACHE: OnceLock<RwLock<HashMap<String, (i64, LatestVersionInfo)>>> =
    OnceLock::new();

fn latest_cache() -> &'static RwLock<HashMap<String, (i64, LatestVersionInfo)>> {
    LATEST_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

/// 从 snapshot 取对应 kind 的已安装版本号。custom 用 id 去掉 `custom:` 前缀后比较。
fn installed_version_from_snapshot(
    snapshot: &[DetectedAgent],
    kind: &str,
) -> Option<String> {
    if let Some(stripped) = kind.strip_prefix("custom:") {
        for agent in snapshot {
            if let DetectedAgent::Custom(c) = agent {
                if c.id == format!("custom:{stripped}") {
                    return c.installed_version.clone();
                }
            }
        }
        return None;
    }
    for agent in snapshot {
        match (agent, kind) {
            (DetectedAgent::Claude(a), "claude")
            | (DetectedAgent::Codex(a), "codex")
            | (DetectedAgent::DeepSeek(a), "deepseek")
            | (DetectedAgent::CodeBuddy(a), "codebuddy")
            | (DetectedAgent::OpenCode(a), "opencode")
            | (DetectedAgent::Qoder(a), "qoder")
            | (DetectedAgent::Antigravity(a), "antigravity")
            | (DetectedAgent::Cursor(a), "cursor") => return a.installed_version.clone(),
            _ => {}
        }
    }
    None
}

fn npm_registry_url(package: &str) -> String {
    format!("https://registry.npmjs.org/{package}/latest")
}

fn npm_http_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::LazyLock<reqwest::Client> = std::sync::LazyLock::new(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .user_agent("wise-tui")
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    });
    &CLIENT
}

/// 查 npm dist-tags.latest;返回 `Some(version)` 或 `None`(网络失败 / 解析失败)。
async fn fetch_npm_latest(package: &str) -> Option<String> {
    let resp = npm_http_client().get(npm_registry_url(package)).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: serde_json::Value = resp.json().await.ok()?;
    body.get("version")
        .and_then(|v| v.as_str())
        .map(str::to_string)
}

fn antigravity_manifest_platform() -> Option<&'static str> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some("darwin_arm64")
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some("darwin_amd64")
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some("windows_amd64")
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        Some("windows_arm64")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        if cfg!(target_env = "musl") || Path::new("/lib/libc.musl-x86_64.so.1").is_file() {
            Some("linux_amd64_musl")
        } else {
            Some("linux_amd64")
        }
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        if cfg!(target_env = "musl") || Path::new("/lib/libc.musl-aarch64.so.1").is_file() {
            Some("linux_arm64_musl")
        } else {
            Some("linux_arm64")
        }
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
    )))]
    {
        None
    }
}

fn parse_version_field(body: &serde_json::Value, key: &str) -> Option<String> {
    body.get(key)
        .and_then(|v| v.as_str())
        .map(|raw| raw.trim().trim_start_matches('v').to_string())
        .filter(|v| !v.is_empty())
}

async fn fetch_antigravity_manifest_latest(platform: &str) -> Option<String> {
    let url = format!("{ANTIGRAVITY_UPDATER_MANIFEST_BASE_URL}/{platform}.json");
    let resp = npm_http_client().get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: serde_json::Value = resp.json().await.ok()?;
    parse_version_field(&body, "version")
}

async fn fetch_antigravity_github_latest() -> Option<String> {
    let resp = npm_http_client()
        .get(ANTIGRAVITY_GITHUB_LATEST_RELEASE_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: serde_json::Value = resp.json().await.ok()?;
    parse_version_field(&body, "tag_name")
}

/// 优先查 Antigravity CLI 官方更新器同源平台 manifest（与 `agy update` 严格一致），
/// 失败时再回退到 GitHub Releases 最新 tag。
async fn fetch_antigravity_latest() -> Option<String> {
    if let Some(platform) = antigravity_manifest_platform() {
        if let Some(version) = fetch_antigravity_manifest_latest(platform).await {
            return Some(version);
        }
    }
    fetch_antigravity_github_latest().await
}

fn normalize_version_token(raw: &str) -> &str {
    let trimmed = raw.trim();
    for token in trimmed.split_whitespace() {
        let clean = token.trim_start_matches('v');
        let mut parts = clean.split('.');
        if let (Some(a), Some(b)) = (parts.next(), parts.next()) {
            if !a.is_empty()
                && a.chars().all(|c| c.is_ascii_digit())
                && !b.is_empty()
                && b.chars().all(|c| c.is_ascii_digit())
            {
                return clean;
            }
        }
    }
    trimmed.trim_start_matches('v')
}

fn versions_differ(installed: &str, latest: &str) -> bool {
    let installed_tok = normalize_version_token(installed);
    let latest_tok = normalize_version_token(latest);
    if installed_tok == latest_tok {
        return false;
    }
    match (
        semver::Version::parse(installed_tok),
        semver::Version::parse(latest_tok),
    ) {
        (Ok(cur), Ok(target)) => target > cur,
        _ => true,
    }
}

/// 内部分发:cursor/custom 走 manual 分支,内置 kind 走 npm / GitHub Release 查询并写缓存。
async fn check_latest_inner(
    kind: &str,
    installed: Option<String>,
    force: bool,
) -> LatestVersionInfo {
    let now = chrono::Utc::now().timestamp();

    if kind == "cursor" || kind.starts_with("custom:") {
        return LatestVersionInfo {
            kind: kind.to_string(),
            installed,
            latest: None,
            upgradable: false,
            manual: true,
            checked_at: now,
        };
    }

    // 缓存命中且未过期 → 直接复用,但 installed 字段用最新的(避免 update 后旧值)
    if !force {
        if let Ok(guard) = latest_cache().read() {
            if let Some((checked_at, cached)) = guard.get(kind).cloned() {
                if now - checked_at < LATEST_TTL_SECS {
                    let mut info = cached;
                    info.installed = installed;
                    info.upgradable = matches!((&info.installed, &info.latest), (Some(i), Some(l)) if versions_differ(i, l));
                    info.checked_at = now;
                    return info;
                }
            }
        }
    }

    let spec = match parse_builtin_install_kind(kind) {
        Ok(s) => s,
        Err(_) => {
            return LatestVersionInfo {
                kind: kind.to_string(),
                installed,
                latest: None,
                upgradable: false,
                manual: true,
                checked_at: now,
            };
        }
    };

    let latest = if kind == "antigravity" {
        fetch_antigravity_latest().await
    } else {
        fetch_npm_latest(spec.npm_package).await
    };
    let upgradable = match (&installed, &latest) {
        (Some(i), Some(l)) => versions_differ(i, l),
        _ => false,
    };
    let info = LatestVersionInfo {
        kind: kind.to_string(),
        installed,
        latest,
        upgradable,
        manual: false,
        checked_at: now,
    };

    if let Ok(mut guard) = latest_cache().write() {
        guard.insert(kind.to_string(), (now, info.clone()));
    }
    info
}

#[tauri::command]
pub async fn agent_registry_check_latest(
    kind: String,
    registry: tauri::State<'_, AgentRegistry>,
) -> Result<LatestVersionInfo, String> {
    let snapshot = registry.snapshot()?;
    let installed = installed_version_from_snapshot(&snapshot, &kind);
    Ok(check_latest_inner(&kind, installed, false).await)
}

#[tauri::command]
pub async fn agent_registry_check_updates(
    force: bool,
    registry: tauri::State<'_, AgentRegistry>,
) -> Result<Vec<LatestVersionInfo>, String> {
    let snapshot = registry.snapshot()?;
    let mut kinds: Vec<String> = vec![
        "claude".to_string(),
        "codex".to_string(),
        "deepseek".to_string(),
        "codebuddy".to_string(),
        "opencode".to_string(),
        "qoder".to_string(),
        "antigravity".to_string(),
        "cursor".to_string(),
    ];
    for agent in &snapshot {
        if let DetectedAgent::Custom(_) = agent {
            // CustomAgent.id 形如 "custom:<rowid>"
            let id = agent.id();
            if !kinds.iter().any(|k| k == &id) {
                kinds.push(id.to_string());
            }
        }
    }
    // 并发检查所有内置/自定义 Agent 的 npm 最新版本，共用 LazyLock HTTP 客户端复用连接池，
    // 将原本 6 路串行网络等待收敛到单次最长请求耗时。
    let futures = kinds.into_iter().map(|kind| {
        let installed = installed_version_from_snapshot(&snapshot, &kind);
        async move { check_latest_inner(&kind, installed, force).await }
    });
    Ok(futures_util::future::join_all(futures).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[derive(Clone)]
    struct MockProbe {
        calls: Arc<AtomicUsize>,
        default_ok: bool,
        failures: Arc<Mutex<HashSet<String>>>,
    }

    impl MockProbe {
        fn ok() -> Self {
            Self {
                calls: Arc::new(AtomicUsize::new(0)),
                default_ok: true,
                failures: Arc::new(Mutex::new(HashSet::new())),
            }
        }

        fn fail() -> Self {
            Self {
                calls: Arc::new(AtomicUsize::new(0)),
                default_ok: false,
                failures: Arc::new(Mutex::new(HashSet::new())),
            }
        }

        fn fail_command(&self, command: &str) {
            self.failures
                .lock()
                .expect("mock failures lock")
                .insert(command.to_string());
        }

        fn call_count(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl Probe for MockProbe {
        fn fallback_binary<'a>(
            &'a self,
            command: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
            // Unit tests must not discover the developer's installed binaries.
            Box::pin(async move {
                if self.default_ok && !self.failures.lock().unwrap().contains(command) {
                    Ok(format!("/mock/{command}"))
                } else {
                    Err(format!("{command} fallback unavailable"))
                }
            })
        }

        fn probe<'a>(
            &'a self,
            command: &'a str,
            _env: &'a HashMap<String, String>,
        ) -> ProbeFuture<'a> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
                let forced_failure = self
                    .failures
                    .lock()
                    .expect("mock failures lock")
                    .contains(command);
                let ok = self.default_ok && !forced_failure;
                if ok {
                    ProbeResult {
                        ok: true,
                        error: None,
                        resolved_path: Some(format!("/mock/{command}")),
                        version: None,
                    }
                } else {
                    ProbeResult {
                        ok: false,
                        error: Some(format!("{command} unavailable")),
                        resolved_path: None,
                        version: None,
                    }
                }
            })
        }
    }

    fn test_db() -> Mutex<Connection> {
        let conn = Connection::open_in_memory().expect("in-memory sqlite opens");
        conn.execute_batch(include_str!("../migrations/023_agent_custom.sql"))
            .expect("agent custom table is created");
        Mutex::new(conn)
    }

    fn sample_synthetic(id: &str, backend: &str, command: &str) -> SyntheticAgent {
        SyntheticAgent {
            id: id.to_string(),
            name: id.to_string(),
            available: true,
            backend: backend.to_string(),
            binary_path: Some(format!("/mock/{command}")),
            detected_at: "2026-05-17T00:00:00.000Z".to_string(),
            failure_reason: None,
            installed_version: None,
            command: command.to_string(),
        }
    }

    fn sample_custom(id: &str) -> CustomAgent {
        CustomAgent {
            id: id.to_string(),
            name: id.to_string(),
            available: true,
            backend: "custom".to_string(),
            binary_path: Some("/mock/custom".to_string()),
            detected_at: "2026-05-17T00:00:00.000Z".to_string(),
            failure_reason: None,
            installed_version: None,
            command: "custom".to_string(),
            args: Vec::new(),
            env: HashMap::new(),
        }
    }

    #[test]
    fn parse_builtin_install_kind_accepts_builtin_kinds() {
        assert_eq!(
            parse_builtin_install_kind("claude").expect("claude"),
            BuiltinInstallSpec {
                npm_package: "@anthropic-ai/claude-code",
            }
        );
        assert_eq!(
            parse_builtin_install_kind("codex").expect("codex"),
            BuiltinInstallSpec {
                npm_package: "@openai/codex",
            }
        );
        assert_eq!(
            parse_builtin_install_kind("deepseek").expect("deepseek"),
            BuiltinInstallSpec {
                npm_package: "@deepseek-ai/dsh",
            }
        );
        assert_eq!(
            parse_builtin_install_kind("codebuddy").expect("codebuddy"),
            BuiltinInstallSpec {
                npm_package: "@tencent-ai/codebuddy-code",
            }
        );
        assert_eq!(
            parse_builtin_install_kind("opencode").expect("opencode"),
            BuiltinInstallSpec {
                npm_package: "opencode-ai",
            }
        );
        assert_eq!(
            parse_builtin_install_kind("qoder").expect("qoder"),
            BuiltinInstallSpec {
                npm_package: "@qoder-ai/qodercli",
            }
        );
        assert_eq!(
            parse_builtin_install_kind("antigravity").expect("antigravity"),
            BuiltinInstallSpec {
                npm_package: "antigravity-cli",
            }
        );
    }

    #[test]
    fn parse_builtin_install_kind_rejects_custom_and_empty() {
        assert!(parse_builtin_install_kind("custom").is_err());
        assert!(parse_builtin_install_kind("cursor").is_err());
        assert!(parse_builtin_install_kind("").is_err());
    }

    #[test]
    fn parse_builtin_uninstall_kind_accepts_cursor_and_builtin_cli() {
        assert_eq!(
            parse_builtin_uninstall_kind("cursor").expect("cursor"),
            BuiltinInstallSpec {
                npm_package: "cursor-agent-cli",
            }
        );
        assert_eq!(
            parse_builtin_uninstall_kind("codex").expect("codex"),
            BuiltinInstallSpec {
                npm_package: "@openai/codex",
            }
        );
        assert_eq!(
            parse_builtin_uninstall_kind("antigravity").expect("antigravity"),
            BuiltinInstallSpec {
                npm_package: "antigravity-cli",
            }
        );
        assert!(parse_builtin_uninstall_kind("custom").is_err());
    }

    #[test]
    fn clear_blocking_broken_bins_removes_only_broken_symlinks() {
        let temp = tempfile::tempdir().expect("tempdir");
        let bin_dir = temp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir");
        let broken = bin_dir.join("codex");
        std::os::unix::fs::symlink("/no/such/codex-target", &broken).expect("symlink");
        let regular = bin_dir.join("claude");
        std::fs::write(&regular, b"#!/bin/sh\n").expect("write");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&regular).expect("meta").permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&regular, perms).expect("chmod");
        }

        let path_env = bin_dir.to_string_lossy().to_string();
        let removed = clear_blocking_broken_bins("codex", &path_env).expect("remove broken");
        assert_eq!(removed, vec![broken.to_string_lossy().to_string()]);
        assert!(!broken.exists());
        assert!(regular.exists());
    }

    #[test]
    fn agent_registry_deduplicates_by_backend_and_custom_id() {
        let agents = deduplicate_agents(vec![
            DetectedAgent::Claude(sample_synthetic("claude", "claude", "claude")),
            DetectedAgent::Codex(sample_synthetic("codex-a", "codex", "codex")),
            DetectedAgent::Codex(sample_synthetic("codex-b", "codex", "codex")),
            DetectedAgent::Custom(sample_custom("custom:one")),
            DetectedAgent::Custom(sample_custom("custom:one")),
            DetectedAgent::Custom(sample_custom("custom:two")),
        ]);

        let ids: Vec<String> = agents.iter().map(|agent| agent.id().to_string()).collect();
        assert_eq!(ids, vec!["claude", "codex-a", "custom:one", "custom:two"]);
    }

    #[tokio::test]
    async fn agent_registry_cache_hit_skips_probe_within_ttl() {
        let db = test_db();
        let registry = AgentRegistry::new();
        let probe = MockProbe::ok();

        registry
            .refresh_all(false, &db, &probe)
            .await
            .expect("first refresh succeeds");
        assert_eq!(probe.call_count(), 7);

        registry
            .refresh_all(false, &db, &probe)
            .await
            .expect("cached refresh succeeds");
        assert_eq!(probe.call_count(), 7);
    }

    #[tokio::test]
    async fn agent_registry_concurrent_cache_misses_share_one_refresh() {
        let db = test_db();
        let registry = AgentRegistry::new();
        let probe = MockProbe::ok();
        let requests = (0..32).map(|_| registry.refresh_all(false, &db, &probe));
        let results = futures_util::future::join_all(requests).await;
        assert!(results.iter().all(|result| result.as_ref().unwrap().len() == 8));
        assert_eq!(probe.call_count(), 7);
    }

    #[tokio::test]
    async fn fresh_snapshot_stays_responsive_during_refresh_and_cancellation() {
        struct PendingProbe;
        impl Probe for PendingProbe {
            fn probe<'a>(&'a self, _: &'a str, _: &'a HashMap<String, String>) -> ProbeFuture<'a> {
                Box::pin(std::future::pending())
            }
        }
        let db = test_db();
        let registry = AgentRegistry::new();
        let probe = MockProbe::ok();
        registry.refresh_all(false, &db, &probe).await.unwrap();
        let (cancelled, cached) = tokio::join!(
            tokio::time::timeout(Duration::from_millis(100), registry.refresh_all(true, &db, &PendingProbe)),
            tokio::time::timeout(Duration::from_millis(20), registry.refresh_all(false, &db, &probe)),
        );
        assert!(cancelled.is_err());
        assert_eq!(cached.unwrap().unwrap().len(), 8);
        registry.refresh_all(true, &db, &probe).await.unwrap();
        assert_eq!(probe.call_count(), 14);
    }

    #[tokio::test]
    async fn builtin_path_fallback_is_preserved_when_path_probe_fails() {
        struct FallbackProbe;
        impl Probe for FallbackProbe {
            fn probe<'a>(&'a self, command: &'a str, _: &'a HashMap<String, String>) -> ProbeFuture<'a> {
                Box::pin(async move { ProbeResult {
                    ok: command.starts_with("/fallback/"), error: Some("missing from PATH".into()),
                    resolved_path: Some(command.to_string()), version: Some("codex-cli 0.159.3".into()),
                } })
            }
            fn fallback_binary<'a>(&'a self, command: &'a str) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
                Box::pin(async move { Ok(format!("/fallback/{command}")) })
            }
        }
        for command in ["codex", "dsh", "agy"] {
            let result = probe_builtin(command, &FallbackProbe, &HashMap::new()).await;
            assert!(result.ok);
            assert_eq!(result.resolved_path, Some(format!("/fallback/{command}")));
            if command == "codex" {
                assert_eq!(result.version.as_deref(), Some("codex-cli 0.159.3"));
            }
        }
        let cursor = crate::cursor_agent::probe_cursor_registry(&test_db(), &FallbackProbe).await;
        assert!(cursor.ok);
        assert_eq!(cursor.resolved_path.as_deref(), Some("/fallback/agent"));
    }

    #[tokio::test]
    async fn codex_detection_matches_session_binary_when_path_has_another_copy() {
        struct MultipleInstalls;
        impl Probe for MultipleInstalls {
            fn probe<'a>(&'a self, command: &'a str, _: &'a HashMap<String, String>) -> ProbeFuture<'a> {
                Box::pin(async move { ProbeResult {
                    ok: true, error: None, resolved_path: Some(command.into()),
                    version: Some(if command == "codex" || command == "agy" { "path-version" } else { "session-version" }.into()),
                } })
            }
            fn fallback_binary<'a>(&'a self, command: &'a str) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
                let path = format!("/selected/{command}");
                Box::pin(async move { Ok(path) })
            }
        }
        let codex = probe_builtin("codex", &MultipleInstalls, &HashMap::new()).await;
        assert_eq!(codex.resolved_path.as_deref(), Some("/selected/codex"));
        assert_eq!(codex.version.as_deref(), Some("session-version"));

        let agy = probe_builtin("agy", &MultipleInstalls, &HashMap::new()).await;
        assert_eq!(agy.resolved_path.as_deref(), Some("/selected/agy"));
        assert_eq!(agy.version.as_deref(), Some("session-version"));
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_native_update_invokes_update_subcommand_and_clears_disable_env() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let fake_agy = dir.path().join("agy");
        std::fs::write(
            &fake_agy,
            "#!/bin/sh\necho \"arg1=$1 disable=${AGY_CLI_DISABLE_AUTO_UPDATE:-unset}\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o755)).unwrap();

        let output =
            run_antigravity_update_command(&fake_agy, dir.path(), "/usr/bin:/bin").unwrap();
        assert!(output.status.success());
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert_eq!(stdout.trim(), "arg1=update disable=unset");
    }

    #[test]
    fn antigravity_version_helpers_parse_manifest_and_compare_semver() {
        let manifest = serde_json::json!({ "version": "1.5.32" });
        assert_eq!(parse_version_field(&manifest, "version").as_deref(), Some("1.5.32"));
        let release = serde_json::json!({ "tag_name": "v1.5.32" });
        assert_eq!(parse_version_field(&release, "tag_name").as_deref(), Some("1.5.32"));

        assert!(versions_differ("1.5.30", "1.5.32"));
        assert!(!versions_differ("1.5.32", "1.5.32"));
        assert!(!versions_differ("1.5.32", "1.5.30"));
        assert!(versions_differ("0.2.2-rc.5", "0.3.0-rc.3"));
        assert!(!versions_differ("codex-cli 0.178.0", "0.178.0"));
        assert_eq!(
            format_cli_output_lines("⟳ Checking...\r\n✓ Updated\r", ""),
            "⟳ Checking...\n✓ Updated"
        );
        #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
        assert!(antigravity_manifest_platform().is_some());
    }

    #[tokio::test]
    async fn cached_latest_uses_current_detection_even_after_removal() {
        let kind = "test-cache-refresh";
        let now = chrono::Utc::now().timestamp();
        latest_cache().write().unwrap().insert(kind.into(), (now, LatestVersionInfo {
            kind: kind.into(), installed: Some("1.0.0".into()), latest: Some("2.0.0".into()),
            upgradable: true, manual: false, checked_at: now,
        }));
        let updated = check_latest_inner(kind, Some("2.0.0".into()), false).await;
        assert!(!updated.upgradable);
        let removed = check_latest_inner(kind, None, false).await;
        assert!(removed.installed.is_none());
        assert!(!removed.upgradable);
        latest_cache().write().unwrap().remove(kind);
    }

    #[test]
    fn npm_success_requires_a_detected_runnable_version() {
        let mut agent = sample_synthetic("codex", "Codex", "codex");
        agent.available = true;
        let snapshot = vec![DetectedAgent::Codex(agent.clone())];
        assert!(verify_builtin_install(&snapshot, "codex").unwrap_err().contains("运行校验失败"));
        agent.installed_version = Some("codex-cli 0.159.3".into());
        assert!(verify_builtin_install(&[DetectedAgent::Codex(agent.clone())], "codex").is_ok());
        agent.available = false;
        assert!(verify_builtin_install(&[DetectedAgent::Codex(agent)], "codex").is_err());
    }

    #[test]
    fn update_must_change_the_effective_runtime_version() {
        let mut agent = sample_synthetic("codex", "Codex", "codex");
        agent.available = true;
        agent.installed_version = Some("codex-cli 0.159.3".into());
        assert!(verify_builtin_update(&[DetectedAgent::Codex(agent.clone())], "codex", Some("codex-cli 0.159.3"))
            .unwrap_err().contains("更新未生效"));
        agent.installed_version = Some("codex-cli 0.165.0".into());
        assert!(verify_builtin_update(&[DetectedAgent::Codex(agent)], "codex", Some("codex-cli 0.159.3")).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn standalone_update_route_follows_the_selected_symlink() {
        use std::os::unix::fs::symlink;
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join(".codex/packages/standalone/releases/test/bin");
        std::fs::create_dir_all(&root).unwrap();
        let binary = root.join("codex");
        std::fs::write(&binary, "fixture").unwrap();
        let link = home.path().join("codex");
        symlink(&binary, &link).unwrap();
        assert!(is_standalone_codex(&link, home.path()));
        let npm = home.path().join("npm-codex");
        std::fs::write(&npm, "fixture").unwrap();
        assert!(!is_standalone_codex(&npm, home.path()));
    }

    #[tokio::test]
    #[ignore = "requires a locally installed Codex CLI"]
    async fn local_codex_detection_reports_real_version() {
        let result = probe_builtin("codex", &OsProbe, &HashMap::new()).await;
        eprintln!("Codex probe: {result:?}");
        assert_eq!(result.resolved_path, Some(crate::codex_binary::find_codex_binary().unwrap()));
        assert!(result.ok);
        assert!(result.version.as_deref().is_some_and(|version| version.contains("codex")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn version_probe_passes_dependency_path_to_npm_launchers() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let dependency = dir.path().join("wise-test-node");
        std::fs::write(&dependency, "#!/bin/sh\necho codex-cli 0.159.3\n").unwrap();
        std::fs::set_permissions(&dependency, std::fs::Permissions::from_mode(0o755)).unwrap();
        let launcher = dir.path().join("codex");
        std::fs::write(&launcher, "#!/usr/bin/env wise-test-node\n").unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let env = HashMap::from([("PATH".into(), dir.path().to_string_lossy().to_string())]);
        assert_eq!(probe_binary_version(&launcher, &env).await.as_deref(), Some("codex-cli 0.159.3"));
    }

    #[tokio::test]
    async fn agent_registry_force_refresh_bypasses_cache() {
        let db = test_db();
        let registry = AgentRegistry::new();
        let probe = MockProbe::ok();

        registry
            .refresh_all(false, &db, &probe)
            .await
            .expect("first refresh succeeds");
        registry
            .refresh_all(true, &db, &probe)
            .await
            .expect("forced refresh succeeds");

        assert_eq!(probe.call_count(), 14);
    }

    #[tokio::test]
    async fn agent_registry_probe_failure_marks_agent_unavailable() {
        let db = test_db();
        let registry = AgentRegistry::new();
        let probe = MockProbe::ok();
        probe.fail_command("codex");

        let agents = registry
            .refresh_all(true, &db, &probe)
            .await
            .expect("refresh succeeds");
        let codex = agents
            .into_iter()
            .find(|agent| agent.id() == "codex")
            .expect("codex is synthesized");

        match codex {
            DetectedAgent::Codex(agent) => {
                assert!(!agent.available);
                assert_eq!(agent.binary_path, None);
                assert_eq!(agent.failure_reason.as_deref(), Some("codex unavailable; codex fallback unavailable"));
            }
            _ => panic!("codex variant expected"),
        }
    }

    #[tokio::test]
    async fn agent_registry_custom_agent_crud_round_trips_sqlite() {
        let db = test_db();
        let registry = AgentRegistry::new();
        let probe = MockProbe::ok();

        let record = insert_custom_agent(
            &db,
            CustomAgentInput {
                id: Some("local".to_string()),
                name: "Local Agent".to_string(),
                command: "local-agent".to_string(),
                args: vec!["--stdio".to_string()],
                env: HashMap::from([("WISE_TEST".to_string(), "1".to_string())]),
            },
        )
        .expect("custom agent inserts");
        assert_eq!(record.id, "local");

        let agents = registry
            .refresh_all(true, &db, &probe)
            .await
            .expect("refresh after insert succeeds");
        assert!(agents.iter().any(|agent| agent.id() == "custom:local"));

        delete_custom_agent(&db, "custom:local").expect("custom agent deletes");
        let agents = registry
            .refresh_all(true, &db, &probe)
            .await
            .expect("refresh after delete succeeds");
        assert!(!agents.iter().any(|agent| agent.id() == "custom:local"));
    }

    #[tokio::test]
    async fn agent_registry_failure_probe_can_synthesize_all_builtin_agents() {
        let db = test_db();
        let registry = AgentRegistry::new();
        let probe = MockProbe::fail();

        let agents = registry
            .refresh_all(true, &db, &probe)
            .await
            .expect("refresh succeeds");

        assert_eq!(agents.len(), 8);
        for agent in agents {
            match agent {
                DetectedAgent::Claude(agent)
                | DetectedAgent::Codex(agent)
                | DetectedAgent::DeepSeek(agent)
                | DetectedAgent::CodeBuddy(agent)
                | DetectedAgent::OpenCode(agent)
                | DetectedAgent::Qoder(agent)
                | DetectedAgent::Antigravity(agent)
                | DetectedAgent::Cursor(agent) => {
                    assert!(
                        !agent.available,
                        "{} unexpectedly available (path={:?})",
                        agent.id,
                        agent.binary_path
                    );
                    assert!(agent.failure_reason.is_some());
                }
                DetectedAgent::Custom(_) => panic!("no custom rows expected"),
            }
        }
    }

    #[test]
    fn latest_info_serializes_camel_case() {
        let info = LatestVersionInfo {
            kind: "claude".to_string(),
            installed: Some("1.0.0".to_string()),
            latest: Some("1.2.0".to_string()),
            upgradable: true,
            manual: false,
            checked_at: 1_700_000_000,
        };
        let json = serde_json::to_string(&info).expect("serialize");
        assert!(json.contains("\"checkedAt\":1700000000"), "json was {json}");
        assert!(json.contains("\"upgradable\":true"), "json was {json}");
        assert!(json.contains("\"latest\":\"1.2.0\""), "json was {json}");
        assert!(!json.contains("\"checked_at\""), "json was {json}");
    }

    #[tokio::test]
    async fn cursor_check_latest_inner_returns_manual() {
        let info = check_latest_inner("cursor", Some("0.5.0".to_string()), false).await;
        assert_eq!(info.kind, "cursor");
        assert!(info.manual, "cursor must be marked manual");
        assert!(info.latest.is_none(), "cursor should not query npm");
        assert!(!info.upgradable);
    }

    #[tokio::test]
    async fn custom_check_latest_inner_returns_manual() {
        let info = check_latest_inner("custom:abc", Some("0.1.0".to_string()), false).await;
        assert_eq!(info.kind, "custom:abc");
        assert!(info.manual);
        assert!(info.latest.is_none());
    }

    #[test]
    fn installed_version_picks_claude_from_snapshot() {
        let snapshot = vec![DetectedAgent::Claude(sample_synthetic(
            "claude", "claude", "claude",
        ))];
        let mut agent = match &snapshot[0] {
            DetectedAgent::Claude(a) => a.clone(),
            _ => unreachable!(),
        };
        agent.installed_version = Some("2.1.3".to_string());
        let snapshot = vec![DetectedAgent::Claude(agent)];
        let v = installed_version_from_snapshot(&snapshot, "claude");
        assert_eq!(v.as_deref(), Some("2.1.3"));
        let v = installed_version_from_snapshot(&snapshot, "codex");
        assert!(v.is_none(), "codex not in snapshot, must return None");
    }
}
