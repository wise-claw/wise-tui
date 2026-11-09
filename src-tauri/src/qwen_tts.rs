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

#[derive(serde::Serialize)]
pub(crate) struct CodexMcpSummary {
    name: String,
    enabled: bool,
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
    Ok(entries.into_iter().filter_map(|entry| {
        Some(CodexMcpSummary {
            name: entry.get("name")?.as_str()?.to_owned(),
            enabled: entry.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        })
    }).collect())
}
