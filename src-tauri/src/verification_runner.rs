//! 共享受控命令验证执行器：供 `collaboration::verification` 与 `harness_evolution::verifier` 复用。
//! 通过登录 shell 独立进程组执行命令，提供硬超时强杀、环形输出尾缓冲与 Git HEAD/脏状态采集。

use std::collections::VecDeque;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const DEFAULT_TIMEOUT_MS: u64 = 10 * 60 * 1000;
const OUTPUT_TAIL_CHARS: usize = 8_000;
const MAX_PIPE_CAPTURE_BYTES: usize = 256 * 1024;
const PIPE_JOIN_GRACE: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRunOutcome {
    pub exit_code: Option<i64>,
    pub output_tail: String,
    pub head_commit: Option<String>,
    pub dirty: bool,
    pub timed_out: bool,
    pub started_at: i64,
    pub finished_at: i64,
}

fn git_output(cwd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub fn git_head(cwd: &str) -> Option<String> {
    git_output(cwd, &["rev-parse", "HEAD"]).filter(|s| !s.is_empty())
}

pub fn git_dirty(cwd: &str) -> bool {
    git_output(cwd, &["status", "--porcelain", "--untracked-files=no"])
        .is_some_and(|s| !s.is_empty())
}

fn drain_pipe_tail(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut ring = VecDeque::new();
        if let Some(mut s) = pipe {
            let mut chunk = [0u8; 8192];
            loop {
                match s.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        let slice = &chunk[..n];
                        if slice.len() >= MAX_PIPE_CAPTURE_BYTES {
                            ring.clear();
                            ring.extend(&slice[slice.len() - MAX_PIPE_CAPTURE_BYTES..]);
                        } else {
                            let overflow = (ring.len() + slice.len())
                                .saturating_sub(MAX_PIPE_CAPTURE_BYTES);
                            if overflow > 0 {
                                ring.drain(..overflow);
                            }
                            ring.extend(slice);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        }
        let _ = tx.send(ring.into_iter().collect());
    });
    rx
}

/// 在阻塞线程中通过登录 shell 独立进程组执行验证命令，带硬超时与输出尾截断。
pub fn execute_command_blocking(
    cwd: &str,
    command: &str,
    timeout_ms: u64,
) -> Result<CommandRunOutcome, String> {
    if !Path::new(cwd).is_dir() {
        return Err(format!("验证目录不存在：{cwd}"));
    }
    let trimmed_cmd = command.trim();
    if trimmed_cmd.is_empty() {
        return Err("验证命令不能为空".to_string());
    }
    let safe_timeout = timeout_ms.clamp(1_000, 60 * 60 * 1000);
    let started_at = crate::wise_db::unix_now_ms();
    let head_before = git_head(cwd);
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/zsh".into());
    let mut cmd = Command::new(shell);
    cmd.arg("-lc")
        .arg(trimmed_cmd)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("CI", "1");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动验证命令：{e}"))?;
    #[cfg(unix)]
    let pgid = child.id() as i32;
    let out_rx = drain_pipe_tail(child.stdout.take());
    let err_rx = drain_pipe_tail(child.stderr.take());
    let deadline = Instant::now() + Duration::from_millis(safe_timeout);
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    #[cfg(unix)]
                    unsafe {
                        libc::killpg(pgid, libc::SIGKILL);
                    }
                    let _ = child.kill();
                    break child.wait().ok();
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(_) => break None,
        }
    };
    let out = out_rx.recv_timeout(PIPE_JOIN_GRACE).unwrap_or_default();
    let err = err_rx.recv_timeout(PIPE_JOIN_GRACE).unwrap_or_default();
    let mut text = String::from_utf8_lossy(&out).into_owned();
    if !err.is_empty() {
        text.push_str("\n--- stderr ---\n");
        text.push_str(&String::from_utf8_lossy(&err));
    }
    if timed_out {
        text.push_str(&format!("\n[Wise] 验证超时（{safe_timeout} ms）已终止"));
    }
    let chars: Vec<char> = text.chars().collect();
    let tail: String = if chars.len() > OUTPUT_TAIL_CHARS {
        chars[chars.len() - OUTPUT_TAIL_CHARS..].iter().collect()
    } else {
        text
    };
    let head_after = git_head(cwd);
    let dirty = git_dirty(cwd);
    Ok(CommandRunOutcome {
        exit_code: if timed_out {
            None
        } else {
            status.and_then(|s| s.code()).map(i64::from)
        },
        output_tail: tail,
        head_commit: if head_before == head_after {
            head_after
        } else {
            None
        },
        dirty,
        timed_out,
        started_at,
        finished_at: crate::wise_db::unix_now_ms(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn execute_command_captures_exit_code_and_output() {
        let dir = std::env::temp_dir().join(format!(
            "wise-vr-runner-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let out = execute_command_blocking(
            &dir.to_string_lossy(),
            "echo runner_ok && exit 2",
            15_000,
        )
        .unwrap();
        assert_eq!(out.exit_code, Some(2));
        assert!(!out.timed_out);
        assert!(out.output_tail.contains("runner_ok"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn execute_command_enforces_timeout() {
        let dir = std::env::temp_dir().join(format!(
            "wise-vr-timeout-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let out = execute_command_blocking(&dir.to_string_lossy(), "sleep 5", 1_000).unwrap();
        assert!(out.timed_out);
        assert_eq!(out.exit_code, None);
        assert!(out.output_tail.contains("验证超时"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
