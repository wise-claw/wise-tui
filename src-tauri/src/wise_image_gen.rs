use std::fs;

/// Install the bundled image-generation MCP adapter in Wise's data directory.
#[tauri::command]
pub(crate) fn prepare_wise_image_gen_mcp() -> Result<String, String> {
    let dir = crate::wise_paths::wise_dir()?.join("mcp");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建图片生成适配器目录：{e}"))?;
    let path = dir.join("wise_image_gen_mcp.py");
    fs::write(&path, include_str!("../resources/wise_image_gen_mcp.py"))
        .map_err(|e| format!("无法安装图片生成适配器：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Refresh an already installed adapter when Wise starts after an update.
pub(crate) fn refresh_existing_wise_image_gen_mcp() -> Result<(), String> {
    let path = crate::wise_paths::wise_dir()?.join("mcp").join("wise_image_gen_mcp.py");
    if path.is_file() {
        fs::write(path, include_str!("../resources/wise_image_gen_mcp.py"))
            .map_err(|e| format!("无法更新图片生成适配器：{e}"))?;
    }
    Ok(())
}