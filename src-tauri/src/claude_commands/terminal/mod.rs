mod frame;

use portable_pty::{ChildKiller, CommandBuilder, NativePtySystem, PtySize, PtySystem};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

use super::{claude_path_search_prefixes, merge_path_env};
use frame::{empty_frame, set_palette_is_dark, TerminalFrameDto};

/// PTY reader 线程上限：触发 emit 的字节阈值（保留每次 emit 较小，防止单条 IPC payload 巨大）。
const TERMINAL_EMIT_FLUSH_BYTES: usize = 16 * 1024;
/// 空闲 flush 间隔：阻塞 read 本身不会“过一会儿再醒”，必须用超时等待才能在交互提示符后及时刷出画面。
const TERMINAL_EMIT_FLUSH_INTERVAL: Duration = Duration::from_millis(16);
/// pending 文本硬上限：防止前端阻塞时 reader 端无限增长 (~1 MiB 已经远超单帧渲染需要)。
const TERMINAL_PENDING_HARD_CAP: usize = 1024 * 1024;
/// 会话输出环形缓冲上限（借鉴 OpenCode Pty buffer，用于 attach 重放）。
const TERMINAL_BUFFER_MAX: usize = 1024 * 1024;
/// 缓冲裁剪块大小。
const TERMINAL_BUFFER_TRIM_CHUNK: usize = 64 * 1024;
/// PTY 行/列合法范围：防止 0 或异常大值传入 OS。
const TERMINAL_DIM_MIN: u16 = 1;
const TERMINAL_DIM_MAX: u16 = 1024;
/// 写入端遇到 Interrupted/WouldBlock 时的最大重试次数。
const TERMINAL_WRITE_RETRIES: u32 = 5;

fn emit_terminal_event<S: serde::Serialize + Clone>(
    app: &tauri::AppHandle,
    owner_window: Option<&str>,
    event: &str,
    payload: S,
) {
    crate::main_window::emit_to_window_or_main_workspaces(app, owner_window, event, payload);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalSessionInfo {
    pub workspace_id: String,
    pub terminal_id: String,
    pub title: String,
    pub source: String,
    pub status: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub cursor: usize,
    /// 后台任务子进程 pid；交互终端（openTerminalSession）始终为 0。
    /// 助手模板「执行脚本」走 PTY 后即可通过此字段向运行面板展示 pid，
    /// 退出事件触发后仍可保留供排障追溯。
    #[serde(default)]
    pub pid: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalAttachResponse {
    pub cursor: usize,
    /// 原始字节文本重放（运行面板 / URL 检测等仍依赖纯文本）。
    pub replay: String,
    /// alacritty_terminal 可视网格快照。内置终端已改用 xterm.js 直接消费 replay，
    /// 该字段与 `terminal_scroll` / `terminal-frame` 一并保留为只读快照能力。
    pub frame: TerminalFrameDto,
}

/// 是否应立刻把 pending 刷到前端。
///
/// `reader_idle` 表示当前没有更多可读字节（recv 超时 / 即将回到阻塞 wait）。
/// 旧逻辑只在下一次 `read()` 成功时检查时间窗，交互 shell 打印完提示符后会一直卡住，
/// 直到用户再按键产生输出——M2 上更容易踩中这个时序。
fn should_flush_terminal_output(
    pending_len: usize,
    last_flush_elapsed: Duration,
    reader_idle: bool,
) -> bool {
    if pending_len == 0 {
        return false;
    }
    if pending_len >= TERMINAL_EMIT_FLUSH_BYTES || pending_len >= TERMINAL_PENDING_HARD_CAP {
        return true;
    }
    if reader_idle {
        return true;
    }
    last_flush_elapsed >= TERMINAL_EMIT_FLUSH_INTERVAL
}

enum PtyReaderEvent {
    Bytes(Vec<u8>),
    Error(String),
    Eof,
}

/// Split PTY byte stream on UTF-8 boundaries directly into `out`, avoiding per-read
/// intermediate `Vec<String>` + `String` allocations on the hot PTY reader thread.
fn drain_valid_utf8_into(carry: &mut Vec<u8>, out: &mut String) {
    loop {
        if carry.is_empty() {
            break;
        }
        match std::str::from_utf8(carry.as_slice()) {
            Ok(text) => {
                out.push_str(text);
                carry.clear();
                break;
            }
            Err(error) => {
                let valid_up_to = error.valid_up_to();
                if valid_up_to > 0 {
                    if let Ok(text) = std::str::from_utf8(&carry[..valid_up_to]) {
                        out.push_str(text);
                    }
                    carry.drain(0..valid_up_to);
                    continue;
                }
                if let Some(invalid_len) = error.error_len() {
                    let skip = invalid_len.min(carry.len());
                    carry.drain(0..skip);
                    continue;
                }
                break;
            }
        }
    }
}

#[cfg(test)]
fn drain_valid_utf8_chunks(carry: &mut Vec<u8>) -> Vec<String> {
    let mut out = String::new();
    drain_valid_utf8_into(carry, &mut out);
    if out.is_empty() {
        Vec::new()
    } else {
        vec![out]
    }
}

/// PTY shells spawned from the GUI often inherit a weak or missing `TERM` and trigger
/// zsh `PROMPT_SP` (inverted `%` on its own line) when themes — especially p10k instant
/// prompt — write startup output without a trailing newline.
fn apply_embedded_terminal_shell_env(cmd: &mut CommandBuilder) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Wise");
    cmd.env("WISE_TERMINAL", "1");
    // 让 macOS `ls`、部分 CLI 默认走彩色输出（GUI 子进程常缺 TTY 色判定）。
    cmd.env("CLICOLOR", "1");
    cmd.env("CLICOLOR_FORCE", "1");
    cmd.env("FORCE_COLOR", "1");
    cmd.env("POWERLEVEL9K_INSTANT_PROMPT", "off");
    cmd.env("PROMPT_EOL_MARK", "");
}

fn normalize_terminal_source(source: Option<String>) -> String {
    match source.as_deref() {
        Some("agent") => "agent".to_string(),
        Some("background-script") => "background-script".to_string(),
        _ => "user".to_string(),
    }
}

fn session_key(workspace_id: &str, terminal_id: &str) -> String {
    format!("{}:{}", workspace_id, terminal_id)
}

/// 后台脚本落盘到 `~/.wise/assistant-scripts/`，用 `zsh -f <file>` 执行，
/// 避免 `zsh -c` 对引号/中文/多行内容的解析问题。
fn background_script_file_path(terminal_id: &str) -> Result<PathBuf, String> {
    let dir = crate::wise_paths::wise_dir()?.join("assistant-scripts");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let safe: String = terminal_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    Ok(dir.join(format!("{safe}.sh")))
}

fn write_background_script_file(terminal_id: &str, command: &str) -> Result<PathBuf, String> {
    let path = background_script_file_path(terminal_id)?;
    fs::write(&path, command.as_bytes())
        .map_err(|e| format!("Failed to write background script file: {e}"))?;
    Ok(path)
}

fn replay_output(
    output_buffer: &str,
    buffer_start_cursor: usize,
    stream_cursor: usize,
    client_cursor: usize,
) -> (usize, String) {
    if client_cursor >= stream_cursor {
        return (stream_cursor, String::new());
    }
    let offset = if client_cursor < buffer_start_cursor {
        0
    } else {
        client_cursor - buffer_start_cursor
    };
    let replay = if offset >= output_buffer.len() {
        String::new()
    } else {
        output_buffer[offset..].to_string()
    };
    (stream_cursor, replay)
}

struct TerminalSession {
    info: TerminalSessionInfo,
    owner_window: Option<String>,
    master: Box<dyn portable_pty::MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    output_buffer: String,
    buffer_start_cursor: usize,
}

impl TerminalSession {
    fn append_output(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.info.cursor += text.len();
        self.output_buffer.push_str(text);
        if self.output_buffer.len() > TERMINAL_BUFFER_MAX {
            // 超过上限时至少一次性裁剪 TERMINAL_BUFFER_TRIM_CHUNK（64KB）做均摊，
            // 避免每 16ms 4~16KB 小写入都对 1MB 缓冲执行一次全量 memmove。
            let mut trim = (self.output_buffer.len() - TERMINAL_BUFFER_MAX)
                .max(TERMINAL_BUFFER_TRIM_CHUNK)
                .min(self.output_buffer.len());
            // 必须对齐 UTF-8 字符边界，否则 drain 会 panic 并毒化 TerminalManager 锁。
            while trim < self.output_buffer.len() && !self.output_buffer.is_char_boundary(trim) {
                trim += 1;
            }
            self.output_buffer.drain(0..trim);
            self.buffer_start_cursor += trim;
        }
    }

}

fn terminate_terminal_session(mut session: TerminalSession) {
    session.info.status = "exited".to_string();
    #[cfg(unix)]
    if let Some(process_group) = session.master.process_group_leader() {
        let wise_process_group = unsafe { libc::getpgrp() };
        if process_group > 1 && process_group != wise_process_group {
            unsafe {
                libc::killpg(process_group, libc::SIGTERM);
            }
        }
    }
    let _ = session.killer.kill();
}

pub(crate) struct TerminalManager {
    pty_system: NativePtySystem,
    sessions: HashMap<String, TerminalSession>,
}

impl TerminalManager {
    pub(crate) fn new() -> Self {
        Self {
            pty_system: NativePtySystem::default(),
            sessions: HashMap::new(),
        }
    }

    /// 追加输出并返回追加后的流位置。reader 线程把它随 chunk 一起发给前端，
    /// 前端据此判断 chunk 是否已被 `terminal_attach` 的 replay 覆盖。
    /// 会话可能已被 `close` 摘掉，此时返回 None。
    fn append_output_for_key(&mut self, key: &str, text: &str) -> Option<usize> {
        let session = self.sessions.get_mut(key)?;
        session.append_output(text);
        Some(session.info.cursor)
    }

    /// 把 reader 线程逻辑（utf-8 切分、flush、emit、wait、清理会话）抽出来，
    /// 让 `open`（交互终端）和 `open_background_script`（后台脚本）共用一份实现。
    fn spawn_pty_reader_thread(
        reader: Box<dyn Read + Send>,
        mut child: Box<dyn portable_pty::Child + Send + Sync>,
        workspace_id: String,
        terminal_id: String,
        session_key: String,
        owner_window: Option<String>,
        app: tauri::AppHandle,
        cleanup_script_path: Option<PathBuf>,
    ) {
        std::thread::spawn(move || {
            // 阻塞 read 与超时 flush 拆成两段：读线程只管灌字节，处理线程用
            // recv_timeout 在 shell 安静后仍能把最后一帧刷出去。
            let (tx, rx) = mpsc::sync_channel::<PtyReaderEvent>(64);
            std::thread::spawn(move || {
                let mut reader = reader;
                let mut buf = [0u8; 4096];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => {
                            let _ = tx.send(PtyReaderEvent::Eof);
                            break;
                        }
                        Ok(n) => {
                            if tx.send(PtyReaderEvent::Bytes(buf[..n].to_vec())).is_err() {
                                break;
                            }
                        }
                        Err(err) => match err.kind() {
                            ErrorKind::Interrupted => continue,
                            ErrorKind::WouldBlock => {
                                std::thread::sleep(Duration::from_millis(1));
                                continue;
                            }
                            _ => {
                                let _ = tx.send(PtyReaderEvent::Error(err.to_string()));
                                break;
                            }
                        },
                    }
                }
            });

            let mut carry = Vec::new();
            let mut pending = String::new();
            let mut last_flush = Instant::now();
            let mut exit_reason: Option<String> = None;

            let flush_pending = |pending: &mut String, last_flush: &mut Instant| {
                if pending.is_empty() {
                    return;
                }
                let chunk = pending.as_str();
                let mut cursor = None;
                if let Some(manager) = app.try_state::<Mutex<TerminalManager>>() {
                    if let Ok(mut guard) = manager.lock() {
                        cursor = guard.append_output_for_key(&session_key, chunk);
                    }
                }
                emit_terminal_event(
                    &app,
                    owner_window.as_deref(),
                    "terminal-output",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "terminalId": terminal_id,
                        "data": chunk,
                        "cursor": cursor,
                    }),
                );
                pending.clear();
                *last_flush = Instant::now();
            };

            loop {
                match rx.recv_timeout(TERMINAL_EMIT_FLUSH_INTERVAL) {
                    Ok(PtyReaderEvent::Bytes(bytes)) => {
                        carry.extend_from_slice(&bytes);
                        drain_valid_utf8_into(&mut carry, &mut pending);
                        if should_flush_terminal_output(pending.len(), last_flush.elapsed(), false)
                        {
                            flush_pending(&mut pending, &mut last_flush);
                        }
                    }
                    Ok(PtyReaderEvent::Error(message)) => {
                        exit_reason = Some(message);
                        break;
                    }
                    Ok(PtyReaderEvent::Eof) => break,
                    Err(RecvTimeoutError::Timeout) => {
                        if should_flush_terminal_output(pending.len(), last_flush.elapsed(), true) {
                            flush_pending(&mut pending, &mut last_flush);
                        }
                    }
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            if !carry.is_empty() {
                pending.push_str(&String::from_utf8_lossy(&carry));
            }
            flush_pending(&mut pending, &mut last_flush);

            // 读错误时 shell 可能还活着；先杀再 wait，避免处理线程永久卡住。
            if exit_reason.is_some() {
                let _ = child.kill();
            }
            let exit_code = child
                .wait()
                .ok()
                .map(|status| status.exit_code())
                .unwrap_or(0);

            emit_terminal_event(
                &app,
                owner_window.as_deref(),
                "terminal-exit",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "terminalId": terminal_id,
                    "exitCode": exit_code,
                    "reason": exit_reason,
                }),
            );

            if let Some(manager) = app.try_state::<Mutex<TerminalManager>>() {
                if let Ok(mut guard) = manager.lock() {
                    if let Some(mut session) = guard.sessions.remove(&session_key) {
                        session.info.status = "exited".to_string();
                        let _ = session.killer.kill();
                    }
                }
            }
            if let Some(path) = cleanup_script_path {
                let _ = fs::remove_file(path);
            }
        });
    }

    fn open(
        &mut self,
        workspace_id: String,
        terminal_id: String,
        cols: u16,
        rows: u16,
        cwd: String,
        title: Option<String>,
        source: Option<String>,
        owner_window: Option<String>,
        app: &tauri::AppHandle,
    ) -> Result<(), String> {
        let key = session_key(&workspace_id, &terminal_id);
        if self.sessions.contains_key(&key) {
            return Ok(());
        }

        let safe_cols = cols.clamp(TERMINAL_DIM_MIN, TERMINAL_DIM_MAX);
        let safe_rows = rows.clamp(TERMINAL_DIM_MIN, TERMINAL_DIM_MAX);
        let source = normalize_terminal_source(source);
        let title = title
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| {
                if source == "agent" {
                    "Agent 终端".to_string()
                } else {
                    "终端".to_string()
                }
            });

        let pair = self
            .pty_system
            .openpty(PtySize {
                rows: safe_rows,
                cols: safe_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let mut cmd = if cfg!(windows) {
            CommandBuilder::new("cmd.exe")
        } else {
            let mut zsh = CommandBuilder::new("zsh");
            zsh.arg("-il");
            apply_embedded_terminal_shell_env(&mut zsh);
            zsh
        };
        cmd.cwd(&cwd);
        let path_merged = merge_path_env(&claude_path_search_prefixes());
        cmd.env("PATH", path_merged);
        // 显式同步 COLUMNS/LINES，避免部分 shell/theme 在 TIOCGWINSZ 就绪前用默认 80 折行导致画面乱。
        cmd.env("COLUMNS", safe_cols.to_string());
        cmd.env("LINES", safe_rows.to_string());

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell: {}", e))?;

        let master = pair.master;
        let reader = master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {}", e))?;

        let writer = Arc::new(Mutex::new(
            master
                .take_writer()
                .map_err(|e| format!("Failed to get PTY writer: {}", e))?,
        ));

        let killer = child.clone_killer();

        let workspace_clone = workspace_id.clone();
        let terminal_clone = terminal_id.clone();
        let session_key_clone = key.clone();
        let app_clone = app.clone();

        Self::spawn_pty_reader_thread(
            reader,
            child,
            workspace_clone,
            terminal_clone,
            session_key_clone,
            owner_window.clone(),
            app_clone,
            None,
        );

        let info = TerminalSessionInfo {
            workspace_id: workspace_id.clone(),
            terminal_id: terminal_id.clone(),
            title: title.clone(),
            source: source.clone(),
            status: "running".to_string(),
            cwd: cwd.clone(),
            cols: safe_cols,
            rows: safe_rows,
            cursor: 0,
            pid: 0,
        };

        emit_terminal_event(
            app,
            owner_window.as_deref(),
            "terminal-created",
            serde_json::json!({
                "workspaceId": workspace_id,
                "terminalId": terminal_id,
                "title": title,
                "source": source,
                "cwd": cwd,
                "cols": safe_cols,
                "rows": safe_rows,
                "cursor": 0,
                "pid": 0u32,
            }),
        );

        self.sessions.insert(
            key,
            TerminalSession {
                info,
                owner_window,
                master,
                writer,
                killer,
                output_buffer: String::new(),
                buffer_start_cursor: 0,
            },
        );

        Ok(())
    }

    /// 在 cwd 下把脚本写入 `~/.wise/assistant-scripts/` 后通过 `zsh -f <file>` 启动后台 PTY。
    fn open_background_script(
        &mut self,
        workspace_id: String,
        terminal_id: String,
        cwd: String,
        command: String,
        title: Option<String>,
        app: &tauri::AppHandle,
    ) -> Result<TerminalSessionInfo, String> {
        let trimmed_cwd = cwd.trim();
        if trimmed_cwd.is_empty() {
            return Err("仓库路径为空".to_string());
        }
        if !std::path::Path::new(trimmed_cwd).is_dir() {
            return Err(format!("仓库路径不存在或不是目录：{trimmed_cwd}"));
        }

        let key = session_key(&workspace_id, &terminal_id);
        if self.sessions.contains_key(&key) {
            return Err(format!("Terminal session already exists: {}", key));
        }

        let safe_cols: u16 = 80;
        let safe_rows: u16 = 24;
        let title = title
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "后台脚本".to_string());
        let source = "background-script".to_string();

        let pair = self
            .pty_system
            .openpty(PtySize {
                rows: safe_rows,
                cols: safe_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let script_path = write_background_script_file(&terminal_id, &command)?;
        let script_path_for_zsh = script_path.to_string_lossy().into_owned();
        let script_cleanup = script_path.clone();

        let mut cmd = if cfg!(windows) {
            return Err("后台脚本当前仅支持 macOS/Linux".to_string());
        } else {
            let mut zsh = CommandBuilder::new("zsh");
            zsh.arg("-f");
            zsh.arg(&script_path_for_zsh);
            apply_embedded_terminal_shell_env(&mut zsh);
            zsh
        };
        cmd.cwd(trimmed_cwd);
        let path_merged = merge_path_env(&claude_path_search_prefixes());
        cmd.env("PATH", path_merged);

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn background script: {}", e))?;
        let pid = child.process_id().unwrap_or(0);

        let master = pair.master;
        let reader = master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {}", e))?;

        let killer = child.clone_killer();
        // 后台脚本不接管 stdin：writer 用 sink，前端不会调用 terminal_write。
        let writer: Arc<Mutex<Box<dyn Write + Send>>> =
            Arc::new(Mutex::new(Box::new(std::io::sink())));

        let info = TerminalSessionInfo {
            workspace_id: workspace_id.clone(),
            terminal_id: terminal_id.clone(),
            title: title.clone(),
            source: source.clone(),
            status: "running".to_string(),
            cwd: trimmed_cwd.to_string(),
            cols: safe_cols,
            rows: safe_rows,
            cursor: 0,
            pid,
        };

        emit_terminal_event(
            app,
            None,
            "terminal-created",
            serde_json::json!({
                "workspaceId": workspace_id,
                "terminalId": terminal_id,
                "title": title,
                "source": source,
                "cwd": trimmed_cwd,
                "cols": safe_cols,
                "rows": safe_rows,
                "cursor": 0,
                "pid": pid,
            }),
        );

        let workspace_clone = workspace_id.clone();
        let terminal_clone = terminal_id.clone();
        let session_key_clone = key.clone();
        let app_clone = app.clone();
        Self::spawn_pty_reader_thread(
            reader,
            child,
            workspace_clone,
            terminal_clone,
            session_key_clone,
            None,
            app_clone,
            Some(script_cleanup),
        );

        self.sessions.insert(
            key.clone(),
            TerminalSession {
                info,
                owner_window: None,
                master,
                writer,
                killer,
                output_buffer: String::new(),
                buffer_start_cursor: 0,
            },
        );

        let info = self
            .sessions
            .get(&key)
            .map(|s| s.info.clone())
            .unwrap_or_else(|| TerminalSessionInfo {
                workspace_id,
                terminal_id,
                title,
                source,
                status: "running".to_string(),
                cwd: trimmed_cwd.to_string(),
                cols: safe_cols,
                rows: safe_rows,
                cursor: 0,
                pid,
            });
        Ok(info)
    }

    /// 提取 attach 所需 replay 与尺寸；前端 xterm.js 直接消费 replay，不再需要后端 VT 网格。
    fn prepare_attach(
        &self,
        workspace_id: &str,
        terminal_id: &str,
        client_cursor: usize,
    ) -> Result<(usize, String, u16, u16), String> {
        let key = session_key(workspace_id, terminal_id);
        let session = self
            .sessions
            .get(&key)
            .ok_or_else(|| format!("Terminal session not found: {}", key))?;
        let (cursor, replay) = replay_output(
            &session.output_buffer,
            session.buffer_start_cursor,
            session.info.cursor,
            client_cursor,
        );
        Ok((cursor, replay, session.info.cols, session.info.rows))
    }

    fn list(&self, workspace_id: &str) -> Vec<TerminalSessionInfo> {
        self.sessions
            .values()
            .filter(|session| session.info.workspace_id == workspace_id)
            .map(|session| session.info.clone())
            .collect()
    }

    fn get(&self, workspace_id: &str, terminal_id: &str) -> Option<TerminalSessionInfo> {
        let key = session_key(workspace_id, terminal_id);
        self.sessions.get(&key).map(|session| session.info.clone())
    }

    fn update_title(
        &mut self,
        workspace_id: &str,
        terminal_id: &str,
        title: String,
    ) -> Result<(), String> {
        let key = session_key(workspace_id, terminal_id);
        let session = self
            .sessions
            .get_mut(&key)
            .ok_or_else(|| format!("Terminal session not found: {}", key))?;
        session.info.title = title;
        Ok(())
    }

    /// 校验会话并取出 writer 句柄：把阻塞 write_all、WouldBlock 退避 sleep 与 flush 移出全局锁。
    fn prepare_write(
        &self,
        workspace_id: &str,
        terminal_id: &str,
    ) -> Result<Arc<Mutex<Box<dyn Write + Send>>>, String> {
        let key = session_key(workspace_id, terminal_id);
        let session = self
            .sessions
            .get(&key)
            .ok_or_else(|| format!("Terminal session not found: {}", key))?;
        if session.info.status == "exited" {
            return Err(format!("Terminal session exited: {}", key));
        }
        if session.info.source == "background-script" {
            return Err(format!(
                "Terminal session {} 是后台脚本，不能写入 stdin",
                key
            ));
        }
        Ok(Arc::clone(&session.writer))
    }

    /// 兼容旧 IPC 签名：滚动由前端 xterm.js 本地处理，后端不再维护重复网格。
    fn scroll(
        &mut self,
        workspace_id: &str,
        terminal_id: &str,
        _delta_lines: i32,
    ) -> Result<TerminalFrameDto, String> {
        let key = session_key(workspace_id, terminal_id);
        let session = self
            .sessions
            .get(&key)
            .ok_or_else(|| format!("Terminal session not found: {}", key))?;
        if session.info.status == "exited" {
            return Err(format!("Terminal session exited: {}", key));
        }
        Ok(empty_frame(session.info.cols, session.info.rows))
    }

    fn resize(
        &mut self,
        workspace_id: &str,
        terminal_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(), String> {
        let key = session_key(workspace_id, terminal_id);
        let session = self
            .sessions
            .get_mut(&key)
            .ok_or_else(|| format!("Terminal session not found: {}", key))?;
        if session.info.status == "exited" {
            return Err(format!("Terminal session exited: {}", key));
        }
        let safe_cols = cols.clamp(TERMINAL_DIM_MIN, TERMINAL_DIM_MAX);
        let safe_rows = rows.clamp(TERMINAL_DIM_MIN, TERMINAL_DIM_MAX);
        session.info.cols = safe_cols;
        session.info.rows = safe_rows;
        session
            .master
            .resize(PtySize {
                rows: safe_rows,
                cols: safe_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to resize PTY: {}", e))
    }

    fn close(&mut self, workspace_id: &str, terminal_id: &str) -> Result<(), String> {
        let key = session_key(workspace_id, terminal_id);
        let session = self
            .sessions
            .remove(&key)
            .ok_or_else(|| format!("Terminal session not found: {}", key))?;
        terminate_terminal_session(session);
        Ok(())
    }

    /// 应用退出时结束全部 PTY 会话；返回结束的会话数。
    pub(crate) fn terminate_all(&mut self) -> usize {
        let sessions: Vec<TerminalSession> = self.sessions.drain().map(|(_, s)| s).collect();
        let count = sessions.len();
        sessions.into_iter().for_each(terminate_terminal_session);
        count
    }

    /// 辅助主窗口销毁时结束归属该窗口的交互/Agent 终端 PTY，避免孤儿 shell 残留，
    /// 不影响其它窗口或后台脚本。
    pub(crate) fn terminate_for_window(&mut self, window_label: &str) -> usize {
        let keys: Vec<String> = self
            .sessions
            .iter()
            .filter(|(_, s)| {
                s.owner_window.as_deref() == Some(window_label)
                    && s.info.source != "background-script"
            })
            .map(|(k, _)| k.clone())
            .collect();
        let mut count = 0;
        for key in keys {
            if let Some(session) = self.sessions.remove(&key) {
                terminate_terminal_session(session);
                count += 1;
            }
        }
        count
    }

    fn close_repository_runner(&mut self, workspace_id: &str, cwd: &str) -> Result<(), String> {
        const RUNNER_TERMINAL_ID: &str = "topbar-runner";
        let exact_key = session_key(workspace_id, RUNNER_TERMINAL_ID);
        let key = if self.sessions.contains_key(&exact_key) {
            exact_key
        } else {
            let normalized_cwd = cwd.trim();
            self.sessions
                .iter()
                .find(|(_, session)| {
                    session.info.terminal_id == RUNNER_TERMINAL_ID
                        && session.info.cwd.trim() == normalized_cwd
                })
                .map(|(key, _)| key.clone())
                .ok_or_else(|| {
                    format!("Terminal session not found: {} ({})", exact_key, normalized_cwd)
                })?
        };
        let session = self
            .sessions
            .remove(&key)
            .ok_or_else(|| format!("Terminal session not found: {}", key))?;
        terminate_terminal_session(session);
        Ok(())
    }
}

pub(crate) fn terminate_terminals_for_window(app: &tauri::AppHandle, window_label: &str) {
    if !window_label.starts_with(crate::main_window::AUX_MAIN_WINDOW_LABEL_PREFIX) {
        return;
    }
    if let Some(manager) = app.try_state::<Mutex<TerminalManager>>() {
        if let Ok(mut guard) = manager.lock() {
            guard.terminate_for_window(window_label);
        }
    }
}

#[tauri::command]
pub(crate) fn terminal_open(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    app: tauri::AppHandle,
    window: tauri::Window,
    workspace_id: String,
    terminal_id: String,
    cols: u16,
    rows: u16,
    cwd: String,
    title: Option<String>,
    source: Option<String>,
) -> Result<(), String> {
    manager.lock().map_err(|e| e.to_string())?.open(
        workspace_id,
        terminal_id,
        cols,
        rows,
        cwd,
        title,
        source,
        Some(window.label().to_string()),
        &app,
    )
}

/// 后台脚本入口：脚本落盘后 `zsh -f <file>` 跑 PTY，返回包含 pid 的 session info。
#[tauri::command]
pub(crate) fn terminal_open_background_script(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    app: tauri::AppHandle,
    workspace_id: String,
    terminal_id: String,
    cwd: String,
    command: String,
    title: Option<String>,
) -> Result<TerminalSessionInfo, String> {
    manager
        .lock()
        .map_err(|e| e.to_string())?
        .open_background_script(workspace_id, terminal_id, cwd, command, title, &app)
}

#[tauri::command]
pub(crate) fn terminal_attach(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
    terminal_id: String,
    cursor: usize,
) -> Result<TerminalAttachResponse, String> {
    let (cursor, replay, cols, rows) = manager
        .lock()
        .map_err(|e| e.to_string())?
        .prepare_attach(&workspace_id, &terminal_id, cursor)?;
    Ok(TerminalAttachResponse {
        cursor,
        replay,
        frame: empty_frame(cols, rows),
    })
}

#[tauri::command]
pub(crate) fn terminal_list(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
) -> Result<Vec<TerminalSessionInfo>, String> {
    Ok(manager
        .lock()
        .map_err(|e| e.to_string())?
        .list(&workspace_id))
}

#[tauri::command]
pub(crate) fn terminal_get(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
    terminal_id: String,
) -> Result<Option<TerminalSessionInfo>, String> {
    Ok(manager
        .lock()
        .map_err(|e| e.to_string())?
        .get(&workspace_id, &terminal_id))
}

#[tauri::command]
pub(crate) fn terminal_update_title(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
    terminal_id: String,
    title: String,
) -> Result<(), String> {
    manager
        .lock()
        .map_err(|e| e.to_string())?
        .update_title(&workspace_id, &terminal_id, title)
}

#[tauri::command]
pub(crate) fn terminal_write(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
    terminal_id: String,
    data: String,
) -> Result<(), String> {
    let writer = manager
        .lock()
        .map_err(|e| e.to_string())?
        .prepare_write(&workspace_id, &terminal_id)?;

    let bytes = data.as_bytes();
    let mut attempt: u32 = 0;
    let mut writer_guard = writer
        .lock()
        .map_err(|e| format!("Failed to lock PTY writer: {}", e))?;
    loop {
        match writer_guard.write_all(bytes) {
            Ok(()) => break,
            Err(err) => {
                let kind = err.kind();
                if (kind == ErrorKind::Interrupted || kind == ErrorKind::WouldBlock)
                    && attempt < TERMINAL_WRITE_RETRIES
                {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(2u64.pow(attempt)));
                    continue;
                }
                return Err(format!("Failed to write to PTY: {}", err));
            }
        }
    }
    writer_guard
        .flush()
        .map_err(|e| format!("Failed to flush PTY: {}", e))
}

#[tauri::command]
pub(crate) fn terminal_scroll(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
    terminal_id: String,
    delta_lines: i32,
) -> Result<TerminalFrameDto, String> {
    manager.lock().map_err(|e| e.to_string())?.scroll(
        &workspace_id,
        &terminal_id,
        delta_lines,
    )
}

#[tauri::command]
pub(crate) fn terminal_resize(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
    terminal_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    manager
        .lock()
        .map_err(|e| e.to_string())?
        .resize(&workspace_id, &terminal_id, cols, rows)
}

/// 内置终端外观跟随应用（浅色 Latte / 深色 Mocha）。
/// 前端 xterm.js 本地切换主题；保留该命令记录状态并兼容既有调用。
#[tauri::command]
pub(crate) fn terminal_set_theme(dark: bool) -> Result<(), String> {
    let _ = set_palette_is_dark(dark);
    Ok(())
}

#[tauri::command]
pub(crate) fn terminal_close(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
    terminal_id: String,
) -> Result<(), String> {
    manager
        .lock()
        .map_err(|e| e.to_string())?
        .close(&workspace_id, &terminal_id)
}

#[tauri::command]
pub(crate) fn terminal_close_repository_runner(
    manager: tauri::State<std::sync::Mutex<TerminalManager>>,
    workspace_id: String,
    cwd: String,
) -> Result<(), String> {
    manager
        .lock()
        .map_err(|e| e.to_string())?
        .close_repository_runner(&workspace_id, &cwd)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn drain_valid_utf8_chunks_waits_for_complete_multibyte() {
        let mut carry = vec![0xE4, 0xB8];
        assert!(drain_valid_utf8_chunks(&mut carry).is_empty());
        assert_eq!(carry, vec![0xE4, 0xB8]);

        carry.push(0xAD);
        let chunks = drain_valid_utf8_chunks(&mut carry);
        assert_eq!(chunks, vec!["中".to_string()]);
        assert!(carry.is_empty());
    }

    #[test]
    fn drain_valid_utf8_chunks_emits_ascii_prefix_before_partial_tail() {
        let mut carry = b"abc\xe4\xb8".to_vec();
        let chunks = drain_valid_utf8_chunks(&mut carry);
        assert_eq!(chunks, vec!["abc".to_string()]);
        assert_eq!(carry, vec![0xE4, 0xB8]);
    }

    #[test]
    fn drain_valid_utf8_chunks_skips_invalid_lead_byte() {
        let mut carry = b"\xc0a".to_vec();
        let chunks = drain_valid_utf8_chunks(&mut carry);
        assert_eq!(chunks, vec!["a".to_string()]);
        assert!(carry.is_empty());
    }

    #[test]
    fn flush_on_reader_idle_even_inside_time_window() {
        // 旧 bug：小段输出落在 16ms 内后阻塞 read，画面卡住直到下一次按键。
        assert!(should_flush_terminal_output(
            32,
            Duration::from_millis(1),
            true,
        ));
    }

    #[test]
    fn flush_batches_while_reader_busy_inside_time_window() {
        assert!(!should_flush_terminal_output(
            32,
            Duration::from_millis(1),
            false,
        ));
        assert!(should_flush_terminal_output(
            TERMINAL_EMIT_FLUSH_BYTES,
            Duration::from_millis(1),
            false,
        ));
        assert!(should_flush_terminal_output(
            32,
            TERMINAL_EMIT_FLUSH_INTERVAL,
            false,
        ));
    }

    #[test]
    fn flush_skips_when_nothing_pending() {
        assert!(!should_flush_terminal_output(
            0,
            TERMINAL_EMIT_FLUSH_INTERVAL,
            true,
        ));
    }

    #[test]
    fn terminal_dim_bounds_are_sane() {
        assert!(TERMINAL_DIM_MIN >= 1);
        assert!(TERMINAL_DIM_MAX >= 80);
        assert!(TERMINAL_DIM_MAX <= 4096);
        assert_eq!(80u16.clamp(TERMINAL_DIM_MIN, TERMINAL_DIM_MAX), 80);
        assert_eq!(0u16.clamp(TERMINAL_DIM_MIN, TERMINAL_DIM_MAX), TERMINAL_DIM_MIN);
        assert_eq!(
            u16::MAX.clamp(TERMINAL_DIM_MIN, TERMINAL_DIM_MAX),
            TERMINAL_DIM_MAX
        );
    }

    #[test]
    fn replay_from_returns_suffix_after_client_cursor() {
        let (cursor, replay) = replay_output("abcdef", 0, 6, 2);
        assert_eq!(cursor, 6);
        assert_eq!(replay, "cdef");
    }

    #[test]
    fn replay_from_honors_buffer_start_cursor() {
        let (_cursor, replay) = replay_output("cdef", 2, 6, 1);
        assert_eq!(replay, "cdef");
    }

    #[test]
    fn append_output_trims_buffer_when_exceeding_cap() {
        let writer: Arc<Mutex<Box<dyn Write + Send>>> =
            Arc::new(Mutex::new(Box::new(std::io::sink())));
        let mut session = TerminalSession {
            info: TerminalSessionInfo {
                workspace_id: "0".to_string(),
                terminal_id: "t1".to_string(),
                title: "终端".to_string(),
                source: "user".to_string(),
                status: "running".to_string(),
                cwd: "/tmp".to_string(),
                cols: 80,
                rows: 24,
                cursor: 0,
                pid: 0,
            },
            owner_window: Some("main".to_string()),
            master: panic_master_placeholder(),
            writer,
            killer: panic_killer_placeholder(),
            output_buffer: String::new(),
            buffer_start_cursor: 0,
        };
        let chunk = "a".repeat(TERMINAL_BUFFER_TRIM_CHUNK);
        for _ in 0..20 {
            session.append_output(&chunk);
        }
        assert!(session.output_buffer.len() <= TERMINAL_BUFFER_MAX);
        assert!(session.buffer_start_cursor > 0);
        assert_eq!(session.info.cursor, chunk.len() * 20);
    }

    fn panic_master_placeholder() -> Box<dyn portable_pty::MasterPty + Send> {
        struct Unreachable;
        impl portable_pty::MasterPty for Unreachable {
            fn resize(&self, _size: portable_pty::PtySize) -> anyhow::Result<()> {
                Ok(())
            }
            fn get_size(&self) -> anyhow::Result<portable_pty::PtySize> {
                Ok(portable_pty::PtySize {
                    rows: 24,
                    cols: 80,
                    pixel_width: 0,
                    pixel_height: 0,
                })
            }
            fn take_writer(&self) -> anyhow::Result<Box<dyn Write + Send>> {
                Err(anyhow::anyhow!("test"))
            }
            fn try_clone_reader(&self) -> anyhow::Result<Box<dyn Read + Send>> {
                Err(anyhow::anyhow!("test"))
            }
            fn process_group_leader(&self) -> Option<i32> {
                None
            }
            fn as_raw_fd(&self) -> Option<i32> {
                None
            }
            fn tty_name(&self) -> Option<std::path::PathBuf> {
                None
            }
        }
        Box::new(Unreachable)
    }

    fn panic_killer_placeholder() -> Box<dyn ChildKiller + Send + Sync> {
        #[derive(Debug)]
        struct Unreachable;
        impl ChildKiller for Unreachable {
            fn kill(&mut self) -> std::io::Result<()> {
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
                Box::new(Unreachable)
            }
        }
        Box::new(Unreachable)
    }
}
