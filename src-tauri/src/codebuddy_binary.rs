//! Resolve the Tencent CodeBuddy (`codebuddy`) CLI binary for GUI apps with a minimal inherited PATH.

use std::path::Path;
use std::sync::OnceLock;

static CACHED_CODEBUDDY_BIN: OnceLock<String> = OnceLock::new();

pub(crate) fn codebuddy_binary_candidates() -> Vec<String> {
    let out: Vec<String> = crate::claude_commands::claude_path_search_prefixes()
        .into_iter()
        .map(|dir| {
            #[cfg(windows)]
            {
                dir.join("codebuddy.cmd").to_string_lossy().to_string()
            }
            #[cfg(not(windows))]
            {
                dir.join("codebuddy").to_string_lossy().to_string()
            }
        })
        .collect();

    #[cfg(windows)]
    {
        let mut out = out;
        out.extend(
            crate::claude_commands::claude_path_search_prefixes()
                .into_iter()
                .map(|dir| dir.join("codebuddy.exe").to_string_lossy().to_string()),
        );
        out
    }

    #[cfg(not(windows))]
    {
        out
    }
}

#[cfg(unix)]
fn try_codebuddy_from_login_shell() -> Option<String> {
    crate::login_shell_probe::find_in_login_shell("command -v codebuddy")
}

pub(crate) fn find_codebuddy_binary() -> Result<String, String> {
    if let Ok(from_env) = std::env::var("CODEBUDDY_BIN") {
        let trimmed = from_env.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return Ok(trimmed.to_string());
        }
    }

    if let Some(cached) = CACHED_CODEBUDDY_BIN.get() {
        if Path::new(cached).is_file() {
            return Ok(cached.clone());
        }
    }

    let resolved = find_codebuddy_binary_uncached()?;
    let _ = CACHED_CODEBUDDY_BIN.set(resolved.clone());
    Ok(resolved)
}

fn find_codebuddy_binary_uncached() -> Result<String, String> {
    for candidate in codebuddy_binary_candidates() {
        if Path::new(&candidate).is_file() {
            return Ok(candidate);
        }
    }

    #[cfg(windows)]
    {
        let path_merged = crate::claude_commands::merge_path_env(
            &crate::claude_commands::claude_path_search_prefixes(),
        );
        if let Ok(output) = std::process::Command::new("where")
            .arg("codebuddy")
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
        let path_merged = crate::claude_commands::merge_path_env(
            &crate::claude_commands::claude_path_search_prefixes(),
        );
        if let Ok(output) = std::process::Command::new("which")
            .arg("codebuddy")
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
        if let Some(p) = try_codebuddy_from_login_shell() {
            return Ok(p);
        }
    }

    Err(
        "未找到 codebuddy（CodeBuddy CLI）可执行文件。请先安装 CodeBuddy CLI（npm install -g @tencent-ai/codebuddy-code），\
并确保 codebuddy 位于 PATH，或通过 CODEBUDDY_BIN 指定绝对路径。"
            .to_string(),
    )
}

pub(crate) fn codebuddy_merged_path_env() -> String {
    crate::claude_commands::merge_path_env(&crate::claude_commands::claude_path_search_prefixes())
}

pub(crate) fn apply_codebuddy_child_env(cmd: &mut tokio::process::Command, path_env: &str) {
    cmd.env("PATH", path_env);
    // 与 claude_commands / dsh_binary 对齐：无条件设置 HOME，确保子进程有确定的家目录以读取 ~/.codebuddy 登录态。
    if let Some(home) = dirs::home_dir() {
        let home_s = home.to_string_lossy().to_string();
        cmd.env("HOME", &home_s);
        if std::env::var("NVM_DIR")
            .map(|v| v.trim().is_empty())
            .unwrap_or(true)
        {
            let nvm = home.join(".nvm");
            if nvm.is_dir() {
                cmd.env("NVM_DIR", nvm);
            }
        }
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
