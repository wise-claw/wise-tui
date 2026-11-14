use std::fs;

/// Install the bundled MCP adapter in Wise's data directory for CLI agents.
#[tauri::command]
pub(crate) fn prepare_qwen_tts_mcp() -> Result<String, String> {
    let dir = crate::wise_paths::wise_dir()?.join("mcp");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建语音适配器目录：{e}"))?;
    let path = dir.join("qwen3_tts_mcp.py");
    fs::write(&path, include_str!("../resources/qwen3_tts_mcp.py"))
        .map_err(|e| format!("无法安装语音适配器：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Refresh an already installed adapter when Wise starts after an update.
pub(crate) fn refresh_existing_qwen_tts_mcp() -> Result<(), String> {
    let path = crate::wise_paths::wise_dir()?.join("mcp").join("qwen3_tts_mcp.py");
    if path.is_file() {
        fs::write(path, include_str!("../resources/qwen3_tts_mcp.py"))
            .map_err(|e| format!("无法更新语音适配器：{e}"))?;
    }
    Ok(())
}

/// Register a recommended stdio MCP server with the user's Codex configuration.
#[tauri::command]
pub(crate) async fn add_codex_stdio_mcp(
    name: String,
    command: String,
    command_args: Vec<String>,
    env_pairs: Vec<String>,
) -> Result<(), String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("MCP 名称只能包含字母、数字、下划线和连字符".into());
    }
    if command.trim().is_empty() || env_pairs.iter().any(|e| e.split_once('=').map_or(true, |(k, _)| k.is_empty())) {
        return Err("无效的启动命令或环境变量".into());
    }
    let binary = crate::codex_binary::find_codex_binary()?;
    let mut process = tokio::process::Command::new(binary);
    crate::codex_binary::apply_codex_child_env(&mut process, &crate::codex_binary::codex_merged_path_env());
    process.args(["mcp", "add"]);
    for pair in &env_pairs { process.arg("--env").arg(pair); }
    process.arg(&name).arg("--").arg(&command).args(&command_args);
    let output = process.output().await.map_err(|e| format!("无法启动 Codex：{e}"))?;
    if !output.status.success() {
        return Err(format!("Codex MCP 配置失败：{}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    if name == "wise-qwen3-tts" || name == "wise-image-gen" || name == "wise-video-gen" {
        let path = crate::codex_config_dir::user_codex_dir().join("config.toml");
        let original = fs::read_to_string(&path).map_err(|e| format!("已添加 MCP，但无法读取 Codex 配置以设置超时：{e}"))?;
        let updated = configure_wise_mcp_timeouts(&original, &name)?;
        if updated != original {
            fs::write(&path, updated).map_err(|e| format!("已添加 MCP，但无法设置 Codex 超时：{e}"))?;
        }
    }
    Ok(())
}

fn configure_wise_mcp_timeouts(contents: &str, server: &str) -> Result<String, String> {
    let mut config = contents.parse::<toml_edit::DocumentMut>()
        .map_err(|e| format!("无法解析 Codex 配置：{e}"))?;
    let table = config.get_mut("mcp_servers")
        .and_then(|v| v.get_mut(server))
        .and_then(toml_edit::Item::as_table_mut)
        .ok_or("已添加 MCP，但找不到 Wise MCP 配置项")?;
    if !table.contains_key("startup_timeout_sec") && !table.contains_key("startup_timeout_ms") {
        table.insert("startup_timeout_sec", toml_edit::value(180));
    }
    if !table.contains_key("tool_timeout_sec") {
        table.insert("tool_timeout_sec", toml_edit::value(1800));
    }
    Ok(config.to_string())
}

#[cfg(test)]
mod timeout_tests {
    use super::configure_wise_mcp_timeouts;
    #[test]
    fn adds_timeouts_without_overwriting_existing_settings() {
        let input = "# preserved\n[mcp_servers.wise-qwen3-tts]\ncommand = \"uv\"\ntool_timeout_sec = 900\n";
        let output = configure_wise_mcp_timeouts(input, "wise-qwen3-tts").unwrap();
        assert!(output.contains("# preserved"));
        assert!(output.contains("startup_timeout_sec = 180"));
        assert!(output.contains("tool_timeout_sec = 900"));
        assert!(!output.contains("tool_timeout_sec = 1800"));
    }
    #[test]
    fn configures_image_gen_timeouts() {
        let input = "[mcp_servers.wise-image-gen]\ncommand = \"uv\"\n";
        let output = configure_wise_mcp_timeouts(input, "wise-image-gen").unwrap();
        assert!(output.contains("startup_timeout_sec = 180"));
        assert!(output.contains("tool_timeout_sec = 1800"));
    }
}

/// Codex MCP 条目。环境变量只暴露键名，命令参数里的疑似密钥会被打码。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexMcpSummary {
    name: String,
    enabled: bool,
    transport: String,
    command: Option<String>,
    args: Vec<String>,
    env_keys: Vec<String>,
    cwd: Option<String>,
    url: Option<String>,
    startup_timeout_sec: Option<f64>,
    tool_timeout_sec: Option<f64>,
    auth_status: Option<String>,
    disabled_reason: Option<String>,
}

/// 形如 `--api-key=xxx`、`sk-xxx` 的参数不应出现在界面上。
fn mask_secret_arg(arg: &str) -> String {
    let lowered = arg.to_ascii_lowercase();
    if let Some((key, value)) = arg.split_once('=') {
        let key_lowered = key.to_ascii_lowercase();
        let looks_secret = ["key", "token", "secret", "password", "credential"]
            .iter()
            .any(|hint| key_lowered.contains(hint));
        if looks_secret && !value.is_empty() {
            return format!("{key}=****");
        }
    }
    if ["sk-", "ghp_", "gho_", "xoxb-", "aiza", "bearer "]
        .iter()
        .any(|prefix| lowered.starts_with(prefix))
    {
        return "****".to_string();
    }
    arg.to_string()
}

fn json_string(value: Option<&serde_json::Value>) -> Option<String> {
    value.and_then(|v| v.as_str()).map(str::to_owned)
}

fn parse_codex_mcp_entry(entry: &serde_json::Value) -> Option<CodexMcpSummary> {
    let name = entry.get("name")?.as_str()?.to_owned();
    let transport = entry.get("transport");
    let transport_type = transport
        .and_then(|t| t.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("stdio")
        .to_owned();
    let args = transport
        .and_then(|t| t.get("args"))
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str())
                .map(mask_secret_arg)
                .collect()
        })
        .unwrap_or_default();
    let env_keys = transport
        .and_then(|t| t.get("env"))
        .and_then(|v| v.as_object())
        .map(|map| map.keys().cloned().collect::<Vec<_>>())
        .unwrap_or_default();

    Some(CodexMcpSummary {
        name,
        enabled: entry.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        transport: transport_type,
        command: transport
            .and_then(|t| t.get("command"))
            .and_then(|v| v.as_str())
            .map(mask_secret_arg),
        args,
        env_keys,
        cwd: json_string(transport.and_then(|t| t.get("cwd"))),
        url: json_string(transport.and_then(|t| t.get("url"))),
        startup_timeout_sec: entry.get("startup_timeout_sec").and_then(|v| v.as_f64()),
        tool_timeout_sec: entry.get("tool_timeout_sec").and_then(|v| v.as_f64()),
        auth_status: json_string(entry.get("auth_status")),
        disabled_reason: json_string(entry.get("disabled_reason")),
    })
}

/// Return only non-secret configuration status, not server environment values.
#[tauri::command]
pub(crate) async fn list_codex_mcp_config() -> Result<Vec<CodexMcpSummary>, String> {
    let binary = crate::codex_binary::find_codex_binary()?;
    let mut process = tokio::process::Command::new(binary);
    crate::codex_binary::apply_codex_child_env(&mut process, &crate::codex_binary::codex_merged_path_env());
    let output = process.args(["mcp", "list", "--json"]).output().await
        .map_err(|e| format!("无法读取 Codex MCP 配置：{e}"))?;
    if !output.status.success() {
        return Err(format!("读取 Codex MCP 配置失败：{}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    let entries: Vec<serde_json::Value> = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("Codex MCP 配置格式无效：{e}"))?;
    Ok(entries.iter().filter_map(parse_codex_mcp_entry).collect())
}

/// Remove a Codex MCP server from the user-level `config.toml`.
#[tauri::command]
pub(crate) async fn remove_codex_mcp_server(name: String) -> Result<(), String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("MCP 名称只能包含字母、数字、下划线和连字符".into());
    }
    let binary = crate::codex_binary::find_codex_binary()?;
    let mut process = tokio::process::Command::new(binary);
    crate::codex_binary::apply_codex_child_env(&mut process, &crate::codex_binary::codex_merged_path_env());
    let output = process.args(["mcp", "remove", &name]).output().await
        .map_err(|e| format!("无法启动 Codex：{e}"))?;
    if !output.status.success() {
        return Err(format!(
            "移除 Codex MCP 失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod codex_mcp_summary_tests {
    use super::{mask_secret_arg, parse_codex_mcp_entry};

    #[test]
    fn hides_env_values_and_masks_secret_arguments() {
        let entry = serde_json::json!({
            "name": "searxng",
            "enabled": true,
            "transport": {
                "type": "stdio",
                "command": "npx",
                "args": ["-y", "mcp-searxng", "--api-key=sk-live-123", "sk-abcdef123456"],
                "env": { "SEARXNG_URL": "http://localhost:8888", "MINIMAX_API_KEY": "secret-value" },
                "cwd": "/tmp"
            },
            "startup_timeout_sec": 20.0,
            "tool_timeout_sec": 120.0,
            "auth_status": "unsupported"
        });
        let summary = parse_codex_mcp_entry(&entry).expect("entry should parse");
        let serialized = serde_json::to_string(&summary).unwrap();
        assert!(serialized.contains("SEARXNG_URL"));
        assert!(serialized.contains("MINIMAX_API_KEY"));
        assert!(!serialized.contains("secret-value"));
        assert!(!serialized.contains("sk-live-123"));
        assert!(!serialized.contains("sk-abcdef123456"));
        assert!(serialized.contains("--api-key=****"));
    }

    #[test]
    fn keeps_plain_arguments_and_reports_disabled_state() {
        let entry = serde_json::json!({
            "name": "codex_app",
            "enabled": false,
            "disabled_reason": "plugin disabled",
            "transport": { "type": "stdio", "command": "/bin/sh", "args": ["-c", "exec \"$@\""] }
        });
        let summary = parse_codex_mcp_entry(&entry).expect("entry should parse");
        assert!(!summary.enabled);
        assert_eq!(summary.args, vec!["-c".to_string(), "exec \"$@\"".to_string()]);
        assert_eq!(summary.disabled_reason.as_deref(), Some("plugin disabled"));
        assert!(summary.startup_timeout_sec.is_none());
    }

    #[test]
    fn masks_bare_token_like_arguments() {
        assert_eq!(mask_secret_arg("ghp_1234567890"), "****");
        assert_eq!(mask_secret_arg("mcp-searxng"), "mcp-searxng");
        assert_eq!(mask_secret_arg("--timeout=30"), "--timeout=30");
    }

    #[test]
    fn reads_streamable_http_transport() {
        let entry = serde_json::json!({
            "name": "remote-search",
            "enabled": true,
            "transport": { "type": "streamable_http", "url": "https://example.com/mcp" }
        });
        let summary = parse_codex_mcp_entry(&entry).expect("entry should parse");
        assert_eq!(summary.transport, "streamable_http");
        assert_eq!(summary.url.as_deref(), Some("https://example.com/mcp"));
        assert!(summary.command.is_none());
        assert!(summary.args.is_empty());
        assert!(summary.env_keys.is_empty());
    }
}
