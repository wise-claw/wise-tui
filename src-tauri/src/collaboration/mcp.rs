//! 将 neutral MCP Hub 与既有引擎配置统一为本次尝试的显式 MCP 清单。
//! 只取选定服务；额外配置中的无关服务不随文件整体继承。
use super::error::{codes, CResult, CollabError};
use super::runtime::EffectiveConfigManifest;
use rusqlite::Connection;
use serde_json::{json, Map, Value};

fn missing(label: &str, reason: &str) -> CollabError {
    CollabError::new(
        codes::REQUIRED_CAPABILITY_MISSING,
        format!("MCP「{label}」{reason}"),
    )
}

pub(super) fn select_from_file(value: &Value, id: &str) -> CResult<Value> {
    let servers = value
        .get("mcpServers")
        .or_else(|| value.get("mcp_servers"))
        .and_then(Value::as_object)
        .or_else(|| {
            value
                .as_object()
                .filter(|m| !m.contains_key("command") && !m.contains_key("url"))
        });
    if let Some(servers) = servers {
        return servers
            .get(id)
            .cloned()
            .ok_or_else(|| missing(id, "未在所选配置文件中声明"));
    }
    if value.get("command").is_some() || value.get("url").is_some() {
        return Ok(value.clone());
    }
    Err(missing(id, "配置格式无效"))
}

pub fn resolve(
    c: &Connection,
    manifest: &EffectiveConfigManifest,
    repository_path: &str,
) -> CResult<Map<String, Value>> {
    let registry =
        crate::mcp::storage::list(c).map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?;
    let mut servers = Map::new();
    for binding in manifest.mcps.iter().filter(|m| m.status == "active") {
        let config = if let Some(path) = binding.source_path.as_deref() {
            let text = std::fs::read_to_string(path)
                .map_err(|_| missing(&binding.label, "配置文件不存在或不可读"))?;
            let value: Value = serde_json::from_str(&text)
                .map_err(|_| missing(&binding.label, "配置文件不是有效 JSON"))?;
            select_from_file(&value, &binding.server_id)?
        } else {
            let found: Vec<_> = registry
                .iter()
                .filter(|m| m.id == binding.server_id || m.name == binding.server_id)
                .collect();
            if found.len() > 1 {
                return Err(missing(
                    &binding.label,
                    "名称不唯一，请按 MCP Hub 服务 ID 重新选择",
                ));
            }
            if let Some(server) = found.first() {
                if !server.enabled {
                    return Err(missing(&binding.label, "已在 MCP Hub 停用"));
                }
                let mut config = serde_json::to_value(&server.transport)?;
                if config["type"] == "streamable_http" {
                    config["type"] = json!("http");
                }
                config
            } else {
                let path = crate::claude_commands::mcp::materialize_claude_spawn_mcp_config_impl(
                    Some(repository_path.into()),
                    vec![binding.server_id.clone()],
                    vec![],
                )
                .map_err(|_| missing(&binding.label, "无法读取引擎配置"))?
                .ok_or_else(|| missing(&binding.label, "未在 MCP Hub 或当前引擎配置中找到"))?;
                let text = std::fs::read_to_string(&path)
                    .map_err(|_| missing(&binding.label, "临时配置不可读"))?;
                let _ = std::fs::remove_file(path);
                let value: Value = serde_json::from_str(&text)
                    .map_err(|_| missing(&binding.label, "配置格式无效"))?;
                // Legacy keys may include a source prefix; the existing adapter resolves them to one actual name.
                let entries = value["mcpServers"]
                    .as_object()
                    .ok_or_else(|| missing(&binding.label, "配置缺少服务声明"))?;
                if entries.len() != 1 {
                    return Err(missing(&binding.label, "匹配多个配置，请指定独立的服务"));
                }
                entries.values().next().unwrap().clone()
            }
        };
        if config.get("command").and_then(Value::as_str).is_none()
            && config.get("url").and_then(Value::as_str).is_none()
        {
            return Err(missing(&binding.label, "缺少 command 或 url"));
        }
        servers.insert(binding.server_id.clone(), config);
    }
    Ok(servers)
}

pub fn materialize(
    c: &Connection,
    manifest: &EffectiveConfigManifest,
    repository_path: &str,
) -> CResult<Option<String>> {
    let servers = resolve(c, manifest, repository_path)?;
    if servers.is_empty() {
        return Ok(None);
    }
    let dir = crate::wise_paths::wise_dir()
        .map_err(|e| CollabError::new(codes::IO_ERROR, e))?
        .join("spawn-mcp");
    let path = dir.join(format!("collab-{}.json", super::util::new_id("mcp")));
    crate::wise_paths::write_file_atomic(
        &path,
        &serde_json::to_string(&json!({"mcpServers":servers}))?,
    )
    .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| CollabError::new(codes::IO_ERROR, e.to_string()))?;
    }
    Ok(Some(path.to_string_lossy().into_owned()))
}
