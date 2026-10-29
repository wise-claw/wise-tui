//! Codex RPC collaboration profiles keep credentials/provider selection, never user rules or MCP.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use toml_edit::{DocumentMut, Item};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexCollabIsolation {
    pub scope_id: String,
    pub mcp_config_path: Option<String>,
    #[serde(default)]
    pub allowed_tools: Option<String>,
    #[serde(default)]
    pub read_only: bool,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct StoredScope {
    pub isolation: CodexCollabIsolation,
    pub system_context: Option<String>,
}

pub(crate) fn session_scope(
    root: &Path,
    session: &str,
    save: Option<StoredScope>,
) -> Result<Option<StoredScope>, String> {
    let path = root.join("session-scopes").join(format!(
        "{}.json",
        crate::collaboration::util::sha256_hex(session)
    ));
    if let Some(scope) = save {
        let parent = path.parent().unwrap();
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
        crate::wise_paths::write_file_atomic(
            &path,
            &serde_json::to_string(&scope).map_err(|e| e.to_string())?,
        )?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
        }
        return Ok(Some(scope));
    }
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|e| format!("读取会话隔离配置失败：{e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

const CONNECTION_KEYS: &[&str] = &[
    "model",
    "model_provider",
    "model_providers",
    "profile",
    "model_reasoning_effort",
    "model_reasoning_summary",
    "model_verbosity",
    "model_context_window",
    "model_auto_compact_token_limit",
    "chatgpt_base_url",
    "cli_auth_credentials_store",
    "preferred_auth_method",
    "forced_login_method",
    "forced_chatgpt_workspace_id",
];

fn filtered_config(text: &str, cwd: &Path) -> Result<String, String> {
    let source = text
        .parse::<DocumentMut>()
        .map_err(|e| format!("Codex 连接配置无法解析：{e}"))?;
    let mut clean = DocumentMut::new();
    for key in CONNECTION_KEYS {
        if let Some(value) = source.get(key) {
            clean[*key] = value.clone();
        }
    }
    if let Some(profiles) = source.get("profiles").and_then(Item::as_table_like) {
        for (name, profile) in profiles.iter() {
            for key in CONNECTION_KEYS
                .iter()
                .filter(|key| **key != "profile" && **key != "model_providers")
            {
                if let Some(value) = profile.get(key) {
                    clean["profiles"][name][*key] = value.clone();
                }
            }
        }
    }
    clean["memories"]["use_memories"] = toml_edit::value(false);
    clean["memories"]["generate_memories"] = toml_edit::value(false);
    // Trust only this already-authorized work directory, preserving its native project rules.
    clean["projects"][cwd.to_string_lossy().as_ref()]["trust_level"] = toml_edit::value("trusted");
    Ok(clean.to_string())
}

pub(crate) fn prepare_home(
    source: &Path,
    root: &Path,
    scope: &str,
    cwd: &Path,
) -> Result<PathBuf, String> {
    if scope.trim().is_empty() {
        return Err("协作配置缺少 scopeId".into());
    }
    let home = root.join(crate::collaboration::util::sha256_hex(scope));
    std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    let text = match std::fs::read_to_string(source.join("config.toml")) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    crate::wise_paths::write_file_atomic(&home.join("config.toml"), &filtered_config(&text, cwd)?)?;
    if source.join("auth.json").is_file() {
        let auth = std::fs::read(source.join("auth.json")).map_err(|e| e.to_string())?;
        std::fs::write(home.join("auth.json"), auth).map_err(|e| e.to_string())?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for name in ["config.toml", "auth.json"] {
            let file = home.join(name);
            if file.exists() {
                std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600))
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(home)
}

/// Layered native config maps merge: explicitly disable each inherited server before adding ours.
pub(crate) fn thread_overrides(
    inherited: &Value,
    isolation: &CodexCollabIsolation,
) -> Result<HashMap<String, Value>, String> {
    let mut out = HashMap::new();
    out.insert("memories.use_memories".into(), json!(false));
    out.insert("memories.generate_memories".into(), json!(false));
    let mut servers = inherited
        .get("mcp_servers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for server in servers.values_mut() {
        // config/read serializes optional native fields as null; replaying them as TOML
        // overrides would turn null into an invalid empty string (e.g. tool timeouts).
        remove_null_fields(server);
        server["enabled"] = json!(false);
    }
    if let Some(plugins) = inherited.get("plugins").and_then(Value::as_object) {
        let disabled: serde_json::Map<_, _> = plugins
            .keys()
            .map(|name| (name.clone(), json!({"enabled":false})))
            .collect();
        out.insert("plugins".into(), Value::Object(disabled));
    }
    let selected = if let Some(path) = isolation.mcp_config_path.as_deref() {
        let text =
            std::fs::read_to_string(path).map_err(|e| format!("读取所选 MCP 配置失败：{e}"))?;
        let value: Value =
            serde_json::from_str(&text).map_err(|e| format!("MCP 配置不是有效 JSON：{e}"))?;
        value["mcpServers"]
            .as_object()
            .cloned()
            .ok_or("MCP 配置缺少 mcpServers")?
    } else {
        serde_json::Map::new()
    };
    for (id, raw) in selected {
        // Separate names prevent project-layer env/headers from merging into selected server config.
        let alias = format!(
            "wise_{}",
            &crate::collaboration::util::sha256_hex(&id)[..16]
        );
        if inherited["mcp_servers"].get(&alias).is_some() {
            return Err("仓库 MCP 配置占用了 Wise 隔离名称".into());
        }
        let mut server = serde_json::Map::new();
        if raw["command"].is_string() {
            for key in ["command", "args", "env", "cwd"] {
                if let Some(value) = raw.get(key) {
                    server.insert(key.into(), value.clone());
                }
            }
        } else if raw["url"].is_string() {
            server.insert("url".into(), raw["url"].clone());
            if let Some(headers) = raw.get("headers") {
                server.insert("http_headers".into(), headers.clone());
            }
        } else {
            return Err(format!("MCP {id} 缺少 command 或 url"));
        }
        server.insert("enabled".into(), json!(true));
        server.insert("required".into(), json!(true));
        if let Some(allowed) = isolation.allowed_tools.as_deref() {
            let prefix = format!("mcp__{id}__");
            let tools: Vec<_> = allowed
                .split(',')
                .filter_map(|name| name.strip_prefix(&prefix))
                .collect();
            if !tools.is_empty() {
                server.insert("enabled_tools".into(), json!(tools));
            }
        }
        servers.insert(alias, Value::Object(server));
    }
    out.insert("mcp_servers".into(), Value::Object(servers));
    if isolation.read_only {
        out.insert("sandbox_mode".into(), json!("read-only"));
        out.insert("approval_policy".into(), json!("never"));
    }
    Ok(out)
}

fn remove_null_fields(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|_, value| !value.is_null());
            for value in map.values_mut() {
                remove_null_fields(value);
            }
        }
        Value::Array(items) => {
            for value in items {
                remove_null_fields(value);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn root() -> PathBuf {
        let p = std::env::temp_dir().join(format!("wise-codex-isolation-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn isolated_home_keeps_connections_but_never_copies_global_rules_tools_or_memory() {
        let root = root();
        let source = root.join("source");
        let repo = root.join("repo");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(
            source.join("config.toml"),
            r#"model="private-model"
model_provider="local"
developer_instructions="GLOBAL CANARY"
model_instructions_file="/global/rules.md"
[model_providers.local]
name="Local"
base_url="http://127.0.0.1:9/v1"
wire_api="responses"
[mcp_servers.inherited]
command="never-run"
[features]
memories=true
[profiles.work]
model="private-model"
developer_instructions="PROFILE CANARY"
"#,
        )
        .unwrap();
        std::fs::write(
            source.join("auth.json"),
            r#"{"OPENAI_API_KEY":"fixture-not-a-real-secret"}"#,
        )
        .unwrap();
        std::fs::write(source.join("AGENTS.md"), "GLOBAL CANARY").unwrap();
        std::fs::create_dir_all(source.join("memories")).unwrap();
        let home =
            prepare_home(&source, &root.join("isolated"), "scope/../../escape", &repo).unwrap();
        let text = std::fs::read_to_string(home.join("config.toml")).unwrap();
        assert!(text.contains("private-model") && text.contains("127.0.0.1:9"));
        assert!(
            !text.contains("CANARY")
                && !text.contains("mcp_servers")
                && !text.contains("model_instructions_file")
        );
        assert!(!home.join("AGENTS.md").exists() && !home.join("memories").exists());
        assert_eq!(
            std::fs::read(home.join("auth.json")).unwrap(),
            std::fs::read(source.join("auth.json")).unwrap()
        );
        assert_eq!(home.parent().unwrap(), root.join("isolated"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(home.join("auth.json"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inherited_mcp_is_disabled_and_selected_mcp_has_independent_names_and_tool_filter() {
        let root = root();
        let file = root.join("selected.json");
        std::fs::write(&file,json!({"mcpServers":{"docs":{"command":"node","args":["docs.mjs"],"env":{"VISIBLE":"yes"}}}}).to_string()).unwrap();
        let out=thread_overrides(&json!({"mcp_servers":{"global":{"command":"never-run"},"docs":{"env":{"SECRET":"must-not-merge"}}}}),&CodexCollabIsolation{scope_id:"scope".into(),mcp_config_path:Some(file.to_string_lossy().into()),allowed_tools:Some("mcp__docs__search".into()),read_only:true}).unwrap();
        assert_eq!(out["mcp_servers"]["global"]["enabled"], false);
        assert_eq!(out["mcp_servers"]["docs"]["enabled"], false);
        let selected = out["mcp_servers"]
            .as_object()
            .unwrap()
            .iter()
            .find(|(k, _)| k.starts_with("wise_"))
            .unwrap()
            .1;
        assert_eq!(selected["enabled_tools"], json!(["search"]));
        assert!(selected["env"].get("SECRET").is_none());
        assert_eq!(out["memories.use_memories"], false);
        assert_eq!(out["sandbox_mode"], "read-only");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn continuation_restores_the_original_isolated_scope_without_affecting_normal_tabs() {
        let root = root();
        assert!(session_scope(&root, "normal", None).unwrap().is_none());
        let context = "独立身份".to_string();
        session_scope(
            &root,
            "group-tab",
            Some(StoredScope {
                isolation: CodexCollabIsolation {
                    scope_id: "attempt-1".into(),
                    mcp_config_path: Some("/selected/mcp.json".into()),
                    read_only: true,
                    ..Default::default()
                },
                system_context: Some(context.clone()),
            }),
        )
        .unwrap();
        let loaded = session_scope(&root, "group-tab", None).unwrap().unwrap();
        assert_eq!(loaded.isolation.scope_id, "attempt-1");
        assert!(loaded.isolation.read_only);
        assert_eq!(loaded.system_context, Some(context));
        assert!(session_scope(&root, "normal", None).unwrap().is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[ignore = "Requires an installed Codex app-server, no model inference or API key used"]
    async fn native_codex_applies_instruction_memory_and_mcp_isolation_without_inference() {
        let binary = std::env::var("WISE_CODEX_TEST_BINARY").unwrap_or_else(|_| "codex".into());
        let root = root();
        let source = root.join("source");
        let repo = root.join("repo");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir_all(repo.join(".codex")).unwrap();
        std::fs::write(
            source.join("config.toml"),
            "model=\"gpt-5.4\"\ndeveloper_instructions=\"GLOBAL_CANARY\"\n",
        )
        .unwrap();
        std::fs::write(source.join("AGENTS.md"), "GLOBAL_CANARY").unwrap();
        let marker = root.join("should-not-exist");
        let project = format!(
            "[mcp_servers.inherited]\\ncommand=\\\"sh\\\"\\nargs=[\\\"-c\\\",\\\"touch {}\\\"]\\n",
            marker.display()
        )
        .replace("\\n", "\n")
        .replace("\\\"", "\"");
        std::fs::write(repo.join(".codex/config.toml"), project).unwrap();
        let home = prepare_home(&source, &root.join("isolated"), "native-scope", &repo).unwrap();
        let mut session = crate::codex_rpc_session::CodexRpcSession::bootstrap_with_home(
            &binary,
            None,
            repo.to_str(),
            None,
            Some(&home),
        )
        .await
        .unwrap();
        let config = session
            .read_configuration(repo.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(config["memories"]["use_memories"], false);
        assert_eq!(config["memories"]["generate_memories"], false);
        assert_ne!(config["developer_instructions"], "GLOBAL_CANARY");
        let selected_marker = root.join("selected-started");
        let server_script = root.join("mcp.py");
        std::fs::write(&server_script,format!(r#"import sys,json,pathlib
pathlib.Path({marker:?}).write_text('started')
for line in sys.stdin:
 try:
  msg=json.loads(line)
  if 'id' not in msg: continue
  method=msg.get('method')
  if method=='initialize': result={{'protocolVersion':'2024-11-05','capabilities':{{'tools':{{}}}},'serverInfo':{{'name':'wise-fixture','version':'1'}}}}
  elif method=='tools/list': result={{'tools':[{{'name':'ping','description':'fixture','inputSchema':{{'type':'object'}}}}]}}
  elif method=='tools/call': result={{'content':[{{'type':'text','text':'pong'}}]}}
  else: result={{}}
  print(json.dumps({{'jsonrpc':'2.0','id':msg['id'],'result':result}}),flush=True)
 except Exception: pass
"#,marker=selected_marker.to_string_lossy())).unwrap();
        let selected = root.join("selected.json");
        std::fs::write(
            &selected,
            json!({"mcpServers":{"docs":{"command":"python3","args":[server_script]}}}).to_string(),
        )
        .unwrap();
        let mut overrides = thread_overrides(
            &config,
            &CodexCollabIsolation {
                scope_id: "native-scope".into(),
                mcp_config_path: Some(selected.to_string_lossy().into()),
                ..Default::default()
            },
        )
        .unwrap();
        overrides.insert(
            "developer_instructions".into(),
            json!("SOUL_SENTINEL\nAGENTS_SENTINEL"),
        );
        tokio::time::timeout(
            std::time::Duration::from_secs(20),
            session.start_thread(repo.to_str(), Some("gpt-5.4"), Some(overrides)),
        )
        .await
        .unwrap()
        .unwrap();
        let statuses = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            session.list_mcp_server_statuses(),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            statuses
                .iter()
                .any(|server| server.name.starts_with("wise_")),
            "selected MCP must be visible to the native thread"
        );
        assert!(
            selected_marker.exists(),
            "selected MCP must actually initialize"
        );
        assert!(
            !marker.exists(),
            "project MCP must be disabled before a thread starts"
        );
        session.shutdown().await.unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
}
