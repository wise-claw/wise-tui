//! Resolve `gemini` (`@google/gemini-cli`) binary paths for GUI apps with a minimal inherited PATH.

use std::path::Path;
use std::sync::OnceLock;

static CACHED_GEMINI_BIN: OnceLock<String> = OnceLock::new();

pub(crate) fn gemini_binary_candidates() -> Vec<String> {
    let out: Vec<String> = crate::claude_commands::claude_path_search_prefixes()
        .into_iter()
        .map(|dir| {
            #[cfg(windows)]
            {
                dir.join("gemini.cmd").to_string_lossy().to_string()
            }
            #[cfg(not(windows))]
            {
                dir.join("gemini").to_string_lossy().to_string()
            }
        })
        .collect();

    #[cfg(windows)]
    {
        let mut out = out;
        out.extend(
            crate::claude_commands::claude_path_search_prefixes()
                .into_iter()
                .map(|dir| dir.join("gemini.exe").to_string_lossy().to_string()),
        );
        out
    }

    #[cfg(not(windows))]
    {
        out
    }
}

#[cfg(unix)]
fn try_gemini_from_login_shell() -> Option<String> {
    crate::login_shell_probe::find_in_login_shell("command -v gemini")
}

pub(crate) fn find_gemini_binary() -> Result<String, String> {
    if let Ok(from_env) = std::env::var("GEMINI_BIN") {
        let trimmed = from_env.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return Ok(trimmed.to_string());
        }
    }

    if let Some(cached) = CACHED_GEMINI_BIN.get() {
        if Path::new(cached).is_file() {
            return Ok(cached.clone());
        }
    }

    let resolved = find_gemini_binary_uncached()?;
    let _ = CACHED_GEMINI_BIN.set(resolved.clone());
    Ok(resolved)
}

fn find_gemini_binary_uncached() -> Result<String, String> {
    for candidate in gemini_binary_candidates() {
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
            .arg("gemini")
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
            .arg("gemini")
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
        if let Some(p) = try_gemini_from_login_shell() {
            return Ok(p);
        }
    }

    Err(
        "未找到 gemini 可执行文件。请确认已安装 Gemini CLI（npm install -g @google/gemini-cli），\
并确保其位于 PATH。"
            .to_string(),
    )
}

pub(crate) fn gemini_merged_path_env() -> String {
    crate::claude_commands::merge_path_env(&crate::claude_commands::claude_path_search_prefixes())
}

pub(crate) fn apply_gemini_child_env(cmd: &mut tokio::process::Command, path_env: &str) {
    cmd.env("PATH", path_env);
    // 非交互无头模式跳过首次目录信任弹窗，避免子进程阻塞。
    cmd.env("GEMINI_CLI_TRUST_WORKSPACE", "true");
    cmd.env("NO_COLOR", "1");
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_list_is_non_empty() {
        let candidates = gemini_binary_candidates();
        assert!(!candidates.is_empty());
        assert!(candidates.iter().any(|p| p.ends_with("gemini") || p.ends_with("gemini.cmd")));
    }
}
