//! Finder Quick Action and durable requests, also delivered when Wise starts later.
use serde::Serialize;
use std::path::PathBuf;

fn queue_dir() -> Result<PathBuf, String> {
    Ok(dirs::home_dir().ok_or("无法读取用户目录")?.join(".wise/finder-imports"))
}

#[cfg(target_os = "macos")]
pub fn install_quick_action() -> Result<(), String> {
    let root = dirs::home_dir().ok_or("无法读取用户目录")?
        .join("Library/Services/添加到 Wise.workflow/Contents");
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let path = root.join("document.wflow");
    let content = include_bytes!("../resources/finder/document.wflow");
    let info = include_bytes!("../resources/finder/Info.plist");
    let changed = std::fs::read(&path).ok().as_deref() != Some(content.as_slice())
        || std::fs::read(root.join("Info.plist")).ok().as_deref() != Some(info.as_slice());
    if changed {
        std::fs::write(path, content).map_err(|e| e.to_string())?;
        std::fs::write(root.join("Info.plist"), info).map_err(|e| e.to_string())?;
        // Register new/updated bundles promptly; preserve the user's extension switch.
        // Reap the detached child so it never lingers as a zombie process in the process table.
        if let Ok(mut child) = std::process::Command::new("/System/Library/CoreServices/pbs")
            .arg("-read_bundle")
            .arg(root.parent().ok_or("无效快速操作目录")?)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            let _ = std::thread::Builder::new()
                .name("finder-pbs-reap".into())
                .spawn(move || {
                    let _ = child.wait();
                });
        }
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinderImportRequest { id: String, paths: Vec<String> }

fn request_path(id: &str) -> Result<PathBuf, String> {
    let uuid = id.strip_suffix(".request").ok_or("无效请求")?;
    uuid::Uuid::parse_str(uuid).map_err(|_| "无效请求")?;
    Ok(queue_dir()?.join(id))
}

#[tauri::command]
pub fn list_finder_import_requests() -> Result<Vec<FinderImportRequest>, String> {
    let dir = queue_dir()?;
    if !dir.exists() { return Ok(vec![]); }
    let mut requests = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let id = entry.file_name().to_string_lossy().to_string();
        if request_path(&id).is_err() || !entry.file_type().map_err(|e| e.to_string())?.is_file() { continue; }
        let bytes = std::fs::read(entry.path()).map_err(|e| e.to_string())?;
        let paths = bytes.split(|b| *b == 0).filter(|v| !v.is_empty())
            .filter_map(|v| String::from_utf8(v.to_vec()).ok()).collect();
        requests.push(FinderImportRequest { id, paths });
    }
    requests.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(requests)
}

#[tauri::command]
pub fn acknowledge_finder_import_request(id: String) -> Result<(), String> {
    match std::fs::remove_file(request_path(&id)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_paths_outside_request_queue() {
        assert!(request_path("../../bad.request").is_err());
        assert!(request_path("/tmp/test.request").is_err());
        assert!(request_path("B128DBF5-BE10-4B58-BA82-BCC343408F4D.request").is_ok());
    }
}
