//! macOS Computer Use：解析 / 安装 [cua-driver](https://github.com/trycua/cua)（官方 install.sh）。

use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const INSTALL_SCRIPT_URL: &str =
    "https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh";
const BUNDLE_APP: &str = "/Applications/CuaDriver.app";
const BUNDLE_BINARY: &str = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver";

static CACHED_CUA_BINARY: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CuaDriverStatus {
    pub platform_macos: bool,
    /// 已找到可执行的 `cua-driver`（PATH 或常见路径）。
    pub installed: bool,
    pub resolved_path: Option<String>,
    /// `cua-driver --version` 首行，失败则为 null。
    pub version_line: Option<String>,
    pub hint: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CuaPermissionStatus {
    pub accessibility: Option<bool>,
    pub screen_recording: Option<bool>,
    pub screen_recording_capturable: Option<bool>,
    pub direct_capture_status: Option<String>,
    pub attribution: Option<String>,
    pub bundle_id: Option<String>,
    pub hint: String,
}

fn parse_permission_status(value: &Value) -> Result<CuaPermissionStatus, String> {
    if !value.is_object() {
        return Err("驱动返回的权限状态不是 JSON 对象".into());
    }
    let accessibility = value.get("accessibility").and_then(Value::as_bool);
    let screen_recording = value.get("screen_recording").and_then(Value::as_bool);
    let capturable = value
        .get("screen_recording_capturable")
        .and_then(Value::as_bool);
    let direct_capture_status = value.get("direct_capture_status").and_then(Value::as_str);
    let hint = if accessibility == Some(false) || screen_recording == Some(false) {
        "权限尚未齐备。请在系统设置中为 CuaDriver 开启辅助功能和屏幕录制，再重新自检。"
    } else if capturable == Some(false) || direct_capture_status == Some("failed") {
        "系统权限已读取，但屏幕捕获不可用。请检查 CuaDriver 的屏幕录制授权并重新启动相关 Agent 会话。"
    } else if accessibility == Some(true) && screen_recording == Some(true) {
        "辅助功能和屏幕录制已授权。此自检只读取权限；实际操作仍需用目标窗口快照验证。"
    } else {
        "权限状态未知。请先连接桌面控制 MCP；若驱动尚未运行，可在终端执行 cua-driver permissions grant 完成官方授权流程，再重新自检。"
    };
    Ok(CuaPermissionStatus {
        accessibility,
        screen_recording,
        screen_recording_capturable: capturable,
        direct_capture_status: direct_capture_status.map(str::to_string),
        attribution: value
            .pointer("/source/attribution")
            .and_then(Value::as_str)
            .map(str::to_string),
        bundle_id: value
            .pointer("/source/bundle_id")
            .and_then(Value::as_str)
            .map(str::to_string),
        hint: hint.to_string(),
    })
}

/// Read the driver's own TCC identity. Never prompt or substitute Wise's grants.
#[tauri::command]
pub async fn check_cua_driver_permissions() -> Result<CuaPermissionStatus, String> {
    if !is_macos() {
        return Err("当前桌面控制驱动仅在 macOS 提供权限自检".into());
    }
    let bin = resolve_cua_driver_executable_cached()
        .await
        .ok_or_else(|| "请先安装桌面控制驱动".to_string())?;
    // Ensure background daemon is alive so `permissions status --json` reads CuaDriver.app's real TCC grants instead of `unknown`.
    let _ = ensure_cua_daemon_running(&bin).await;
    let out = tokio::time::timeout(
        Duration::from_secs(6),
        tokio::process::Command::new(&bin)
            .kill_on_drop(true)
            .args(["permissions", "status", "--json"])
            .output(),
    )
    .await
    .map_err(|_| "权限自检超时，请检查驱动后重试".to_string())?
    .map_err(|e| format!("无法执行权限自检：{e}"))?;
    if !out.status.success() {
        return Err(format!(
            "权限自检失败，请确认驱动支持 permissions status --json，或更新驱动：{}",
            String::from_utf8_lossy(&out.stderr)
                .chars()
                .take(2000)
                .collect::<String>()
        ));
    }
    let value: Value =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("无法读取驱动权限结果：{e}"))?;
    parse_permission_status(&value)
}

fn is_macos() -> bool {
    cfg!(target_os = "macos")
}

fn file_executable(p: &Path) -> bool {
    p.is_file() && {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::metadata(p)
                .map(|m| m.permissions().mode() & 0o111 != 0)
                .unwrap_or(false)
        }
        #[cfg(not(unix))]
        {
            true
        }
    }
}

fn try_which_cua_driver() -> Option<PathBuf> {
    let out = Command::new("/usr/bin/which")
        .arg("cua-driver")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        return None;
    }
    let p = PathBuf::from(s);
    if file_executable(&p) {
        Some(p)
    } else {
        None
    }
}

/// 优先 PATH，其次常见安装位置（安装脚本默认 `~/.local/bin` + `/Applications/...`）。
pub fn resolve_cua_driver_executable() -> Option<PathBuf> {
    if !is_macos() {
        return None;
    }
    if let Some(p) = try_which_cua_driver() {
        return Some(p);
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(h) = dirs::home_dir() {
        candidates.push(h.join(".local/bin/cua-driver"));
    }
    candidates.push(PathBuf::from("/usr/local/bin/cua-driver"));
    candidates.push(PathBuf::from(BUNDLE_BINARY));
    for p in candidates {
        if file_executable(&p) {
            return Some(p);
        }
    }
    None
}

pub fn invalidate_cua_driver_executable_cache() {
    if let Some(lock) = CACHED_CUA_BINARY.get() {
        if let Ok(mut guard) = lock.lock() {
            *guard = None;
        }
    }
}

/// Fast cached resolver that avoids spawning `/usr/bin/which` on every single tool invocation.
pub async fn resolve_cua_driver_executable_cached() -> Option<PathBuf> {
    if !is_macos() {
        return None;
    }
    let cell = CACHED_CUA_BINARY.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cell.lock() {
        if let Some(cached) = guard.as_ref() {
            if file_executable(cached) {
                return Some(cached.clone());
            }
        }
    }
    let resolved = tokio::task::spawn_blocking(resolve_cua_driver_executable)
        .await
        .ok()
        .flatten();
    if let Some(ref path) = resolved {
        if let Ok(mut guard) = cell.lock() {
            *guard = Some(path.clone());
        }
    }
    resolved
}

pub fn default_cua_socket_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join("Library/Caches/cua-driver/cua-driver.sock"))
}

async fn is_cua_daemon_responsive(bin: &Path) -> bool {
    if let Some(sock) = default_cua_socket_path() {
        if !sock.exists() {
            return false;
        }
    }
    matches!(
        tokio::time::timeout(
            Duration::from_millis(1200),
            tokio::process::Command::new(bin)
                .kill_on_drop(true)
                .arg("status")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status(),
        )
        .await,
        Ok(Ok(st)) if st.success()
    )
}

/// Starts the CuaDriver background daemon without stealing foreground focus (`open -n -g -a CuaDriver --args serve`)
/// so TCC attributes Accessibility & Screen Recording to `com.trycua.driver`, falling back to detached `<bin> serve`.
pub async fn ensure_cua_daemon_running(bin: &Path) -> Result<(), String> {
    if !is_macos() {
        return Err("cua-driver 守护进程仅支持 macOS".to_string());
    }
    if is_cua_daemon_responsive(bin).await {
        return Ok(());
    }

    let bundle_dir = Path::new(BUNDLE_APP);
    if bundle_dir.exists() {
        let _ = tokio::process::Command::new("/usr/bin/open")
            .args(["-n", "-g", "-a", BUNDLE_APP, "--args", "serve"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    } else {
        let _ = Command::new(bin)
            .arg("serve")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }

    let deadline = Instant::now() + Duration::from_millis(3_000);
    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if is_cua_daemon_responsive(bin).await {
            return Ok(());
        }
    }
    Err("未能启动 CuaDriver 后台守护进程，请执行 `cua-driver status` 或重新检查安装状态。".to_string())
}

fn parse_version_output(out: &std::process::Output) -> Option<String> {
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    line.or_else(|| {
        String::from_utf8_lossy(&out.stderr)
            .lines()
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}

async fn read_version_line_async(bin: &Path) -> Option<String> {
    match tokio::time::timeout(
        Duration::from_secs(4),
        tokio::process::Command::new(bin)
            .kill_on_drop(true)
            .arg("--version")
            .output(),
    )
    .await
    {
        Ok(Ok(out)) => parse_version_output(&out),
        _ => None,
    }
}

/// 安装子进程使用「干净 PATH + 非登录 shell」，避免从 Dock 启动时 `bash -lc` 执行用户 `.zshrc`（nvm/conda 等）导致长时间阻塞或卡死。
fn default_path_for_install_subprocess() -> String {
    let base = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin";
    match std::env::var("PATH") {
        Ok(p) if !p.trim().is_empty() => format!("{}:{}", base, p),
        _ => base.to_string(),
    }
}

#[tauri::command]
pub async fn get_cua_driver_status() -> Result<CuaDriverStatus, String> {
    if !is_macos() {
        return Ok(CuaDriverStatus {
            platform_macos: false,
            installed: false,
            resolved_path: None,
            version_line: None,
            hint: "cua-driver 仅支持 macOS（后台注入事件）。".to_string(),
        });
    }
    let resolved = tokio::task::spawn_blocking(|| resolve_cua_driver_executable())
        .await
        .map_err(|e| format!("检测 cua-driver 时被中断: {}", e))?;
    let installed = resolved.is_some();
    let resolved_path = resolved.as_ref().map(|p| p.to_string_lossy().to_string());
    let version_line = match &resolved {
        Some(p) => read_version_line_async(p).await,
        None => None,
    };
    let hint = if installed {
        "首次使用请为 CuaDriver 开启辅助功能和屏幕录制。点击「权限自检」读取驱动身份的状态，或在终端执行 `cua-driver permissions grant` 完成官方授权流程。"
            .to_string()
    } else {
        "尚未检测到 cua-driver。可点击「安装」自动执行官方 install.sh 并注册 MCP。安装后需授予辅助功能 / 屏幕录制。"
            .to_string()
    };
    Ok(CuaDriverStatus {
        platform_macos: true,
        installed,
        resolved_path,
        version_line,
        hint,
    })
}

/// 拉取并执行官方 install.sh（无 sudo；默认不改 PATH，避免从 GUI 启动时写 shell 配置）。
#[tauri::command]
pub async fn install_cua_driver() -> Result<String, String> {
    if !is_macos() {
        return Err("install_cua_driver 仅支持 macOS".to_string());
    }
    let script = format!(
        "set -euo pipefail; curl -fsSL --connect-timeout 30 --max-time 900 \"{url}\" | bash -s -- --no-modify-path",
        url = INSTALL_SCRIPT_URL
    );
    let home = dirs::home_dir().ok_or_else(|| "无法解析用户主目录".to_string())?;
    let home_s = home.to_string_lossy().to_string();
    let path_env = default_path_for_install_subprocess();

    let out = tokio::task::spawn_blocking(move || {
        Command::new("/bin/bash")
            .arg("-c")
            .arg(&script)
            .env("HOME", &home_s)
            .env("CUA_DRIVER_NO_MODIFY_PATH", "1")
            .env("PATH", &path_env)
            .output()
    })
    .await
    .map_err(|e| format!("安装任务被中断: {}", e))?
    .map_err(|e| format!("无法执行安装脚本: {}", e))?;

    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let combined = format!(
        "{}{}",
        stdout,
        if stderr.is_empty() {
            String::new()
        } else {
            format!("\n--- stderr ---\n{}", stderr)
        }
    );
    if out.status.success() {
        invalidate_cua_driver_executable_cache();
        Ok(combined.trim().to_string())
    } else {
        Err(format!(
            "cua-driver 安装失败（退出码 {:?}）\n{}",
            out.status.code(),
            combined.trim()
        ))
    }
}

/// 打开「系统设置 → 隐私与安全性」子项。使用 `/usr/bin/open`，不经由 opener 插件（`opener:default` 不允许 `x-apple.*` URL）。
#[tauri::command]
pub fn macos_open_privacy_pane(pane: String) -> Result<(), String> {
    if !is_macos() {
        return Err("仅 macOS 支持".to_string());
    }
    let url = match pane.trim() {
        "accessibility" => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        }
        "screenCapture" => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        }
        "microphone" => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
        }
        "speechRecognition" => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"
        }
        other => {
            return Err(format!(
                "未知面板「{}」；仅支持 accessibility、screenCapture、microphone、speechRecognition",
                other
            ));
        }
    };
    let status = Command::new("/usr/bin/open")
        .arg(url)
        .status()
        .map_err(|e| format!("无法执行 /usr/bin/open: {}", e))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("open 未成功（退出码 {:?}）", status.code()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn permission_status_preserves_driver_identity_and_unverified_capture() {
        let status = parse_permission_status(&json!({
            "accessibility": true, "screen_recording": true,
            "screen_recording_capturable": null, "direct_capture_status": "not_checked",
            "source": {"attribution": "driver-daemon", "bundle_id": "com.trycua.driver"}
        }))
        .unwrap();
        assert_eq!(status.accessibility, Some(true));
        assert_eq!(status.screen_recording, Some(true));
        assert_eq!(status.screen_recording_capturable, None);
        assert_eq!(status.bundle_id.as_deref(), Some("com.trycua.driver"));
        assert!(status.hint.contains("只读取权限"));
    }

    #[test]
    fn unknown_permissions_never_become_granted() {
        let status = parse_permission_status(&json!({"accessibility": "unknown"})).unwrap();
        assert_eq!(status.accessibility, None);
        assert_eq!(status.screen_recording, None);
        assert!(status.hint.contains("未知"));
        assert!(parse_permission_status(&json!(null)).is_err());
    }

    #[test]
    fn denied_permissions_and_failed_capture_have_repair_hints() {
        let denied =
            parse_permission_status(&json!({"accessibility": false, "screen_recording": true}))
                .unwrap();
        assert!(denied.hint.contains("权限尚未齐备"));
        let failed = parse_permission_status(&json!({
            "accessibility": true, "screen_recording": true, "screen_recording_capturable": false
        }))
        .unwrap();
        assert!(failed.hint.contains("捕获不可用"));
    }
}
