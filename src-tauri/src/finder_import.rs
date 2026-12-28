//! Finder Quick Action and durable requests, also delivered when Wise starts later.
use serde::Serialize;
use std::path::PathBuf;

const FINDER_SYNC_BUNDLE_ID: &str = "com.wise.desktop.finder-sync";

fn queue_dir() -> Result<PathBuf, String> {
    Ok(dirs::home_dir().ok_or("无法读取用户目录")?.join(".wise/finder-imports"))
}

fn write_requests(paths: &[PathBuf]) -> Result<bool, String> {
    let mut bytes = Vec::new();
    for path in paths {
        let Some(value) = path.to_str() else { continue };
        bytes.extend_from_slice(value.as_bytes());
        bytes.push(0);
    }
    if bytes.is_empty() {
        return Ok(false);
    }
    let dir = queue_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let pending = dir.join(format!(".pending.{}", uuid::Uuid::new_v4()));
    std::fs::write(&pending, &bytes).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&pending, std::fs::Permissions::from_mode(0o600));
    }
    let dest = dir.join(format!("{}.request", uuid::Uuid::new_v4()));
    if let Err(error) = std::fs::rename(&pending, &dest) {
        let _ = std::fs::remove_file(&pending);
        return Err(error.to_string());
    }
    Ok(true)
}

fn collect_folder_paths(urls: &[tauri::Url]) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for url in urls {
        match url.scheme() {
            "wise" => {
                let host = url.host_str().unwrap_or_default();
                let command = url.path().trim_matches('/');
                if !host.eq_ignore_ascii_case("finder") || command != "add-folders" {
                    continue;
                }
                for (key, value) in url.query_pairs() {
                    if key != "path" {
                        continue;
                    }
                    let path = PathBuf::from(value.into_owned());
                    if path.is_dir() {
                        paths.push(path);
                    }
                }
            }
            "file" => {
                if let Ok(path) = url.to_file_path() {
                    if path.is_dir() {
                        paths.push(path);
                    }
                }
            }
            _ => {}
        }
    }
    paths
}

/// 接收访达扩展通过深链（`wise://finder/add-folders?path=...`）或回退的文件夹 URL 发来的目录。
/// 写入与访达「快速操作」相同的请求队列，由主窗口轮询并导入。
pub fn handle_opened_urls(urls: &[tauri::Url]) -> bool {
    let paths = collect_folder_paths(urls);
    match write_requests(&paths) {
        Ok(queued) => queued,
        Err(error) => {
            eprintln!("Finder 导入请求写入失败: {error}");
            false
        }
    }
}

#[cfg(target_os = "macos")]
fn pluginkit_registered(id: &str) -> bool {
    std::process::Command::new("/usr/bin/pluginkit")
        .args(["-m", "-i", id])
        .output()
        .map(|output| output.status.success() && !String::from_utf8_lossy(&output.stdout).trim().is_empty())
        .unwrap_or(false)
}

/// 把随应用打包的 Finder Sync 扩展注册到 PlugInKit，首次出现时默认启用。
#[cfg(target_os = "macos")]
fn install_finder_sync_extension() -> Result<(), String> {
    use std::process::Command;

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let Some(contents) = exe.parent().and_then(|macos| macos.parent()) else {
        return Ok(());
    };
    let appex = contents.join("PlugIns").join("WiseFinderSync.appex");
    if !appex.is_dir() {
        return Ok(());
    }
    let is_new = !pluginkit_registered(FINDER_SYNC_BUNDLE_ID);
    let status = Command::new("/usr/bin/pluginkit")
        .arg("-a")
        .arg(&appex)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("pluginkit -a 失败: {status}"));
    }
    // pkd 可能异步刷新数据库；等插件出现后再应用启用选择，否则 -e use 不会命中。
    let mut registered = false;
    for _ in 0..20 {
        if pluginkit_registered(FINDER_SYNC_BUNDLE_ID) {
            registered = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    if !registered {
        return Err("pluginkit 注册后未发现 Finder Sync 扩展".to_string());
    }
    if is_new {
        let status = Command::new("/usr/bin/pluginkit")
            .args(["-e", "use", "-i", FINDER_SYNC_BUNDLE_ID])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(format!("pluginkit -e use 失败: {status}"));
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn install_quick_action() -> Result<(), String> {
    install_automator_service()?;
    if let Err(error) = install_finder_sync_extension() {
        eprintln!("Finder Sync 扩展注册失败: {error}");
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn install_automator_service() -> Result<(), String> {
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

    #[test]
    fn parses_folder_deep_links_and_ignores_non_directories() {
        let root = std::env::temp_dir().join(format!("wise-finder-test-{}", uuid::Uuid::new_v4()));
        let folder = root.join("项目 一");
        std::fs::create_dir_all(&folder).unwrap();
        let file = root.join("file.txt");
        std::fs::write(&file, "x").unwrap();
        let folder_path = folder.to_string_lossy().replace(' ', "%20");
        let urls = vec![
            tauri::Url::parse(&format!("wise://finder/add-folders?path={folder_path}")).unwrap(),
            tauri::Url::parse(&format!("wise://finder/add-folders?path={}", file.display())).unwrap(),
            tauri::Url::parse("wise://finder/unknown?path=/tmp").unwrap(),
            tauri::Url::parse(&format!("file://{}", file.display())).unwrap(),
        ];
        assert_eq!(collect_folder_paths(&urls), vec![folder.clone()]);
        let file_url = tauri::Url::from_file_path(&folder).unwrap();
        assert_eq!(collect_folder_paths(&[file_url]), vec![folder]);
        let _ = std::fs::remove_dir_all(&root);
    }
}
