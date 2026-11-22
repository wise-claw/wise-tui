//! Resolve `agy` (Google Antigravity CLI) binary paths for GUI apps with a minimal inherited PATH.

use std::path::Path;
use std::sync::OnceLock;

static CACHED_ANTIGRAVITY_BIN: OnceLock<String> = OnceLock::new();

pub(crate) fn antigravity_binary_candidates() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();

    #[cfg(not(windows))]
    if let Some(home) = dirs::home_dir() {
        out.push(
            home.join(".local")
                .join("bin")
                .join("agy")
                .to_string_lossy()
                .to_string(),
        );
    }

    #[cfg(windows)]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            out.push(
                Path::new(trimmed)
                    .join("agy")
                    .join("bin")
                    .join("agy.exe")
                    .to_string_lossy()
                    .to_string(),
            );
            out.push(
                Path::new(trimmed)
                    .join("Antigravity")
                    .join("agy.exe")
                    .to_string_lossy()
                    .to_string(),
            );
        }
    }

    out.extend(
        crate::claude_commands::claude_path_search_prefixes()
            .into_iter()
            .map(|dir| {
                #[cfg(windows)]
                {
                    dir.join("agy.exe").to_string_lossy().to_string()
                }
                #[cfg(not(windows))]
                {
                    dir.join("agy").to_string_lossy().to_string()
                }
            }),
    );

    #[cfg(windows)]
    out.extend(
        crate::claude_commands::claude_path_search_prefixes()
            .into_iter()
            .map(|dir| dir.join("agy.cmd").to_string_lossy().to_string()),
    );

    out
}

#[cfg(unix)]
fn try_antigravity_from_login_shell() -> Option<String> {
    crate::login_shell_probe::find_in_login_shell("command -v agy")
}

pub(crate) fn find_antigravity_binary() -> Result<String, String> {
    for env_key in ["ANTIGRAVITY_BIN", "AGY_BIN"] {
        if let Ok(from_env) = std::env::var(env_key) {
            let trimmed = from_env.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                return Ok(trimmed.to_string());
            }
        }
    }

    if let Some(cached) = CACHED_ANTIGRAVITY_BIN.get() {
        if Path::new(cached).is_file() {
            return Ok(cached.clone());
        }
    }

    let resolved = find_antigravity_binary_uncached()?;
    let _ = CACHED_ANTIGRAVITY_BIN.set(resolved.clone());
    Ok(resolved)
}

fn find_antigravity_binary_uncached() -> Result<String, String> {
    for candidate in antigravity_binary_candidates() {
        if Path::new(&candidate).is_file() {
            return Ok(candidate);
        }
    }

    #[cfg(windows)]
    {
        let path_merged = antigravity_merged_path_env();
        if let Ok(output) = std::process::Command::new("where")
            .arg("agy")
            .env("PATH", &path_merged)
            .output()
        {
            if output.status.success() {
                let line = String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !line.is_empty() && Path::new(&line).exists() {
                    return Ok(line);
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        let path_merged = antigravity_merged_path_env();
        if let Ok(output) = std::process::Command::new("which")
            .arg("agy")
            .env("PATH", &path_merged)
            .output()
        {
            if output.status.success() {
                let p = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !p.is_empty() && Path::new(&p).is_file() {
                    return Ok(p);
                }
            }
        }
        if let Some(p) = try_antigravity_from_login_shell() {
            return Ok(p);
        }
    }

    Err(
        "未找到 agy 可执行文件。请确认已安装 Google Antigravity CLI（curl -fsSL \
https://antigravity.google/cli/install.sh | bash），并确保其位于 PATH。"
            .to_string(),
    )
}

pub(crate) fn antigravity_merged_path_env() -> String {
    let mut prefixes = crate::claude_commands::claude_path_search_prefixes();
    #[cfg(not(windows))]
    if let Some(home) = dirs::home_dir() {
        let local_bin = home.join(".local").join("bin");
        if !prefixes.contains(&local_bin) {
            prefixes.insert(0, local_bin);
        }
    }
    crate::claude_commands::merge_path_env(&prefixes)
}

pub(crate) fn apply_antigravity_child_env(cmd: &mut tokio::process::Command, path_env: &str) {
    cmd.env("PATH", path_env);
    if let Some(home) = dirs::home_dir() {
        let home_s = home.to_string_lossy().to_string();
        cmd.env("HOME", &home_s);
        if std::env::var("USER")
            .map(|v| v.trim().is_empty())
            .unwrap_or(true)
        {
            if let Some(user) = home.file_name().and_then(|s| s.to_str()) {
                cmd.env("USER", user);
            }
        }
    }
}
