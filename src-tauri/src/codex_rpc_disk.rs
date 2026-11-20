//! Disk persistence for Codex RPC session transcripts (JSONL).
//!
//! Mirrors [`cursor_disk`] but writes to `~/.wise/codex-runs/<encoded-repo>/<tabId>.jsonl`.

use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

fn wise_codex_runs_root() -> Result<PathBuf, String> {
    Ok(crate::wise_paths::wise_dir()?.join("codex-runs"))
}

fn encoded_codex_repo_dir(project_path: &Path) -> Result<String, String> {
    let canon = fs::canonicalize(project_path)
        .map_err(|e| format!("cannot canonicalize project path: {e}"))?;
    let s = canon.to_string_lossy().to_string();
    let normalized = if cfg!(windows) {
        let mut t = s.replace('\\', "/");
        if let Some(rest) = t.strip_prefix("//?/") {
            t = rest.to_string();
        }
        t.trim_start_matches('/').replace('/', "-").replace(':', "")
    } else {
        s.trim_start_matches('/').replace('/', "-")
    };
    Ok(format!("-{normalized}"))
}

/// Codex tab IDs have the form `session_<timestamp>_<random>`, which contains
/// underscores and is longer than Cursor IDs. Allow alphanumeric, `-`, and `_`.
fn is_safe_codex_tab_session_id(id: &str) -> bool {
    let len = id.len();
    if len < 8 || len > 128 {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn codex_rpc_session_jsonl_path(
    project_path: &str,
    tab_session_id: &str,
) -> Result<PathBuf, String> {
    let tab = tab_session_id.trim();
    if tab.is_empty() {
        return Err("tabSessionId 不能为空".to_string());
    }
    if !is_safe_codex_tab_session_id(tab) {
        return Err("tabSessionId 含非法字符".to_string());
    }
    let encoded = encoded_codex_repo_dir(Path::new(project_path.trim()))?;
    Ok(wise_codex_runs_root()?
        .join(encoded)
        .join(format!("{tab}.jsonl")))
}

/// Append a single JSONL line to the Codex RPC session transcript on disk.
pub fn append_codex_rpc_session_line(
    project_path: &str,
    tab_session_id: &str,
    line: &str,
) -> Result<(), String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let path = codex_rpc_session_jsonl_path(project_path, tab_session_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 codex-runs 目录失败: {e}"))?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("写入 codex rpc 会话落盘失败: {e}"))?;
    file.write_all(trimmed.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .map_err(|e| format!("写入 codex rpc 会话落盘失败: {e}"))?;
    Ok(())
}

/// One append handle per running turn. Each event's durable lines are written
/// together, with no userspace buffer left pending when completion is emitted.
pub(crate) struct CodexRpcTranscriptWriter {
    file: fs::File,
}

impl CodexRpcTranscriptWriter {
    pub(crate) fn open(project_path: &str, tab_session_id: &str) -> Result<Self, String> {
        let path = codex_rpc_session_jsonl_path(project_path, tab_session_id)?;
        Self::open_path(&path)
    }

    fn open_path(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let file = OpenOptions::new().create(true).append(true).open(path)
            .map_err(|e| format!("打开 Codex 会话记录失败: {e}"))?;
        Ok(Self { file })
    }

    pub(crate) fn append_lines(&mut self, lines: &[String]) -> Result<(), String> {
        let mut batch = String::new();
        for line in lines {
            let line = line.trim();
            if !line.is_empty() {
                batch.push_str(line);
                batch.push('\n');
            }
        }
        if batch.is_empty() { return Ok(()); }
        self.file.write_all(batch.as_bytes())
            .map_err(|e| format!("写入 Codex 会话记录失败: {e}"))
    }
}

/// Load JSONL lines from a Codex RPC session transcript on disk.
pub(crate) fn read_filtered_tail<R: Read + Seek>(mut reader: R, max: usize) -> io::Result<Vec<String>> {
    read_mapped_tail(&mut reader, max, |line| vec![line.to_owned()])
}

/// Read from the end until `max` mapped output records have been collected.
pub(crate) fn read_mapped_tail<R: Read + Seek>(mut reader: R, max: usize, mut map: impl FnMut(&str) -> Vec<String>) -> io::Result<Vec<String>> {
    let end = reader.seek(SeekFrom::End(0))?;
    let mut position = end;
    let mut buffer = [0_u8; 8192];
    let mut reversed_line = Vec::new();
    let mut lines = Vec::new();
    let mut push_line = |bytes: &mut Vec<u8>, lines: &mut Vec<String>| {
        bytes.reverse();
        if let Ok(line) = std::str::from_utf8(bytes) {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                for item in map(trimmed).into_iter().rev() {
                    lines.push(item);
                    if lines.len() == max { break; }
                }
            }
        }
        bytes.clear();
    };
    'scan: while position > 0 {
        let size = position.min(buffer.len() as u64) as usize;
        position -= size as u64;
        reader.seek(SeekFrom::Start(position))?;
        reader.read_exact(&mut buffer[..size])?;
        for index in (0..size).rev() {
            if buffer[index] == b'\n' {
                if position + index as u64 + 1 == end { continue; }
                push_line(&mut reversed_line, &mut lines);
                if lines.len() == max { break 'scan; }
            } else {
                reversed_line.push(buffer[index]);
            }
        }
    }
    if lines.len() < max { push_line(&mut reversed_line, &mut lines); }
    lines.reverse();
    Ok(lines)
}

pub fn load_codex_rpc_session_jsonl(
    project_path: &str,
    tab_session_id: &str,
    tail_lines: Option<usize>,
) -> Result<Vec<String>, String> {
    let path = codex_rpc_session_jsonl_path(project_path, tab_session_id)?;
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let file =
        fs::File::open(&path).map_err(|e| format!("读取 codex rpc 会话落盘失败: {e}"))?;
    if let Some(tail) = tail_lines.filter(|&n| n > 0) {
        return read_filtered_tail(file, tail).map_err(|e| format!("读取 codex rpc 会话落盘失败: {e}"));
    }
    let reader = std::io::BufReader::new(file);
    let lines: Vec<String> = reader
        .lines()
        .filter_map(|line| line.ok().map(|value| value.trim().to_string()))
        .filter(|line| !line.is_empty())
        .collect();
    Ok(lines)
}

/// Tauri command wrapper for loading Codex RPC session JSONL.
#[tauri::command]
pub async fn load_codex_rpc_session_jsonl_command(
    project_path: String,
    tab_session_id: String,
    tail_lines: Option<usize>,
    include_trace: Option<bool>,
) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut lines = load_codex_rpc_session_jsonl(&project_path, &tab_session_id, tail_lines)?;
        if include_trace.unwrap_or(false) {
            lines.extend(load_codex_rpc_trace(&project_path, &tab_session_id)?);
        }
        Ok(lines)
    })
        .await.map_err(|e| format!("读取 Codex 会话任务异常: {e}"))?
}


/// Raw app-server traffic is separate from the chat transcript so token deltas
/// remain inspectable without changing hydration or slowing stdout on disk I/O.
#[derive(Clone)]
pub(crate) struct CodexRpcWireTrace {
    sender: std::sync::mpsc::SyncSender<WireTraceFrame>,
    budget: std::sync::Arc<tokio::sync::Semaphore>,
    lost: std::sync::Arc<std::sync::atomic::AtomicU64>,
    connection_id: String,
}

struct WireTraceFrame {
    wire: String,
    direction: &'static str,
    timestamp: i64,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

pub(crate) fn codex_rpc_trace_path(project_path: &str, tab: &str) -> Result<PathBuf, String> {
    let transcript = codex_rpc_session_jsonl_path(project_path, tab)?;
    Ok(transcript.parent().ok_or("missing transcript directory")?.join("traces").join(format!("{tab}.jsonl")))
}

fn write_wire_trace_frame(writer: &mut impl Write, connection: &str, frame: &WireTraceFrame) -> io::Result<()> {
    let message = serde_json::from_str::<serde_json::Value>(&frame.wire)
        .unwrap_or_else(|_| serde_json::Value::String(frame.wire.clone()));
    let row = serde_json::json!({
        "type": "wise_rpc", "timestamp": frame.timestamp, "direction": frame.direction,
        "connectionId": connection, "message": message,
        "capturePoint": if frame.direction == "client_to_agent" { "stdin_write_attempt" } else { "stdout_frame" },
    });
    let mut line = serde_json::to_vec(&row)?;
    line.push(b'\n');
    writer.write_all(&line)
}

fn write_trace_gap(writer: &mut impl Write, lost: u64, connection: &str) -> io::Result<()> {
    if lost == 0 { return Ok(()); }
    let row = serde_json::json!({ "type": "wise_trace_gap", "timestamp": chrono::Utc::now().timestamp_millis(),
        "connectionId": connection, "droppedFrames": lost, "reason": "trace backlog exceeded; raw traffic incomplete" });
    let mut line = serde_json::to_vec(&row)?;
    line.push(b'\n');
    writer.write_all(&line)
}

impl CodexRpcWireTrace {
    pub(crate) fn open(project_path: &str, tab: &str) -> Result<Self, String> {
        Self::open_path(&codex_rpc_trace_path(project_path, tab)?)
    }

    fn open_path(path: &Path) -> Result<Self, String> {
        fs::create_dir_all(path.parent().ok_or("missing trace directory")?).map_err(|e| e.to_string())?;
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)] {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(path).map_err(|e| e.to_string())?;
        let (sender, receiver) = std::sync::mpsc::sync_channel::<WireTraceFrame>(512);
        let lost = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let worker_lost = lost.clone();
        let connection_id = uuid::Uuid::new_v4().to_string();
        let worker_connection = connection_id.clone();
        std::thread::Builder::new().name("codex-wire-trace".into()).spawn(move || {
            while let Ok(frame) = receiver.recv() {
                let gaps = worker_lost.swap(0, std::sync::atomic::Ordering::Relaxed);
                if let Err(error) = write_trace_gap(&mut file, gaps, &worker_connection)
                    .and_then(|_| write_wire_trace_frame(&mut file, &worker_connection, &frame)) {
                    eprintln!("[codex_rpc] raw trace write failed: {error}");
                    return;
                }
            }
            let _ = write_trace_gap(&mut file, worker_lost.swap(0, std::sync::atomic::Ordering::Relaxed), &worker_connection);
        }).map_err(|e| e.to_string())?;
        Ok(Self { sender, lost, connection_id, budget: std::sync::Arc::new(tokio::sync::Semaphore::new(32 * 1024 * 1024)) })
    }

    pub(crate) fn record(&self, direction: &'static str, wire: &str) {
        let permit = u32::try_from(wire.len().max(1)).ok()
            .and_then(|bytes| self.budget.clone().try_acquire_many_owned(bytes).ok());
        let Some(permit) = permit else {
            self.lost.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            eprintln!("[codex_rpc] raw trace backlog exceeded (connection={})", self.connection_id);
            return;
        };
        let frame = WireTraceFrame { wire: wire.to_owned(), direction,
            timestamp: chrono::Utc::now().timestamp_millis(), _permit: permit };
        if self.sender.try_send(frame).is_err() {
            self.lost.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }
}

pub(crate) fn load_codex_rpc_trace(project_path: &str, tab: &str) -> Result<Vec<String>, String> {
    let path = codex_rpc_trace_path(project_path, tab)?;
    if !path.is_file() { return Ok(Vec::new()); }
    let reader = io::BufReader::new(fs::File::open(path).map_err(|e| e.to_string())?);
    reader.lines().collect::<io::Result<Vec<_>>>().map_err(|e| e.to_string())
}

const PREVIEW_MAX_LINES: usize = 400;
const CODEX_RPC_LIST_MAX: usize = 64;

/// One Wise-owned Codex RPC transcript under `~/.wise/codex-runs`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CodexRpcDiskSessionItem {
    /// Wise tab id（jsonl 文件名 stem，形如 `session_<ts>_<rand>`）。
    session_id: String,
    updated_at_ms: i64,
    preview: String,
    model_hint: Option<String>,
    /// Codex thread id（来自 `codex_session` 绑定行），用于续接。
    resume_session_id: Option<String>,
}

fn file_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as i64)
        .unwrap_or(0)
}

fn content_block_text(block: &serde_json::Value) -> Option<&str> {
    let text = block.get("text").and_then(|v| v.as_str())?.trim();
    if text.is_empty() {
        return None;
    }
    // Codex RPC 落盘常写 `{text}`；Claude 形态是 `{type:"text", text}`。两种都收。
    match block.get("type").and_then(|t| t.as_str()) {
        None | Some("text") => Some(text),
        _ => None,
    }
}

fn extract_user_preview_text(content: &serde_json::Value) -> String {
    if let Some(s) = content.as_str() {
        return s.trim().to_string();
    }
    content
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(content_block_text)
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

/// 扫 jsonl 头部：取首条用户预览 + Codex thread id + 模型提示。
fn scan_codex_rpc_head(path: &Path) -> (String, Option<String>, Option<String>) {
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return (String::new(), None, None),
    };
    let mut reader = std::io::BufReader::new(file);
    let mut preview = String::new();
    let mut resume_session_id: Option<String> = None;
    let mut model_hint: Option<String> = None;
    let mut line = String::with_capacity(4096);

    for _ in 0..PREVIEW_MAX_LINES {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let trimmed = line.trim_end_matches(&['\n', '\r'][..]);
        let need_sid = resume_session_id.is_none() && trimmed.contains("codex_session");
        let need_model = model_hint.is_none() && trimmed.contains("\"model\"");
        let need_user = preview.is_empty() && trimmed.contains("\"user\"");
        if !need_sid && !need_model && !need_user {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        let row_type = v.get("type").and_then(|t| t.as_str()).unwrap_or("");

        if resume_session_id.is_none() && row_type == "codex_session" {
            if let Some(sid) = v
                .get("sessionId")
                .or_else(|| v.get("session_id"))
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                resume_session_id = Some(sid.to_string());
            }
        }

        if model_hint.is_none() {
            if let Some(m) = v
                .get("message")
                .and_then(|m| m.get("model"))
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                model_hint = Some(m.to_string());
            }
        }

        if preview.is_empty() && row_type == "user" {
            if v.get("isMeta").and_then(|x| x.as_bool()) == Some(true) {
                continue;
            }
            let Some(content) = v.get("message").and_then(|m| m.get("content")) else {
                continue;
            };
            let text = extract_user_preview_text(content);
            if text.is_empty()
                || text.contains("<local-command-caveat>")
                || text.trim_start().starts_with("<command-name>")
            {
                continue;
            }
            // Keep the sent message intact; list surfaces truncate with CSS.
            preview = text;
        }

        if !preview.is_empty() && resume_session_id.is_some() && model_hint.is_some() {
            break;
        }
    }

    (preview, resume_session_id, model_hint)
}

fn list_codex_rpc_disk_sessions_blocking(
    project_path: String,
) -> Result<Vec<CodexRpcDiskSessionItem>, String> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let encoded = encoded_codex_repo_dir(Path::new(trimmed))?;
    let dir = wise_codex_runs_root()?.join(encoded);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }

    Ok(list_codex_rpc_disk_sessions_in_dir(&dir, scan_codex_rpc_head))
}

fn list_codex_rpc_disk_sessions_in_dir(
    dir: &Path,
    mut scan_head: impl FnMut(&Path) -> (String, Option<String>, Option<String>),
) -> Vec<CodexRpcDiskSessionItem> {
    let mut candidates = Vec::new();
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if !is_safe_codex_tab_session_id(stem) {
            continue;
        }
        // 单测 / 临时 roundtrip 文件不进侧栏。
        if stem.contains("roundtrip") {
            continue;
        }
        let updated_at_ms = file_mtime_ms(&path);
        candidates.push((stem.to_string(), path, updated_at_ms));
    }

    // Stable sort retains read_dir order for equal mtimes, including at the limit.
    candidates.sort_by(|a, b| b.2.cmp(&a.2));
    candidates.truncate(CODEX_RPC_LIST_MAX);
    candidates
        .into_iter()
        .map(|(session_id, path, updated_at_ms)| {
            let (preview, resume_session_id, model_hint) = scan_head(&path);
            CodexRpcDiskSessionItem {
                session_id,
                updated_at_ms,
                preview,
                model_hint,
                resume_session_id,
            }
        })
        .collect()
}

/// 列出 Wise 在本仓库通过 Codex RPC 落盘的会话（`~/.wise/codex-runs`）。
///
/// 与外部 `~/.codex/sessions` 原生索引互补：originator=wise 的会话不会进原生索引，
/// 必须靠这里把侧栏补回来，否则刷新后只剩「新会话」空壳。
#[tauri::command]
pub async fn list_codex_rpc_disk_sessions(
    project_path: String,
) -> Result<Vec<CodexRpcDiskSessionItem>, String> {
    tokio::task::spawn_blocking(move || list_codex_rpc_disk_sessions_blocking(project_path))
        .await
        .map_err(|e| format!("list_codex_rpc_disk_sessions 任务异常: {e}"))?
}

#[cfg(test)]
mod tests {
    #[test]
    fn wire_trace_preserves_complete_request_response_and_marks_gaps() {
        let wire = serde_json::json!({"id": 4, "method": "turn/start", "params": {"input": "中文".repeat(10000)}}).to_string();
        let budget = std::sync::Arc::new(tokio::sync::Semaphore::new(wire.len()));
        let frame = WireTraceFrame { wire: wire.clone(), direction: "client_to_agent", timestamp: 123,
            _permit: budget.clone().try_acquire_many_owned(wire.len() as u32).unwrap() };
        let mut output = Vec::new();
        write_wire_trace_frame(&mut output, "connection-a", &frame).unwrap();
        write_trace_gap(&mut output, 3, "connection-a").unwrap();
        let rows: Vec<serde_json::Value> = String::from_utf8(output).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(rows[0]["message"], serde_json::from_str::<serde_json::Value>(&wire).unwrap());
        assert_eq!(rows[0]["timestamp"], 123);
        assert_eq!(rows[0]["connectionId"], "connection-a");
        assert_eq!(rows[1]["droppedFrames"], 3);
    }

    #[test]
    fn wire_trace_background_writer_drains_after_sender_drop() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("traces/session.jsonl");
        let trace = CodexRpcWireTrace::open_path(&path).unwrap();
        trace.record("client_to_agent", r#"{"id":1,"method":"initialize"}"#);
        trace.record("agent_to_client", r#"{"id":1,"result":{"ok":true}}"#);
        drop(trace);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let content = fs::read_to_string(&path).unwrap();
            let lines: Vec<_> = content.lines().collect();
            if lines.len() == 2 && lines.iter().all(|line| serde_json::from_str::<serde_json::Value>(line).is_ok()) {
                assert!(content.contains("client_to_agent"));
                assert!(content.contains("agent_to_client"));
                break;
            }
            assert!(std::time::Instant::now() < deadline, "trace writer did not drain");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    use super::*;

    #[test]
    fn mapped_tail_preserves_output_order_across_multi_output_records() {
        let input = io::Cursor::new(b"one\nskip\ntwo\n");
        let lines = read_mapped_tail(input, 3, |line| match line {
            "skip" => Vec::new(),
            other => vec![format!("{other}-a"), format!("{other}-b")],
        }).unwrap();
        assert_eq!(lines, vec!["one-b", "two-a", "two-b"]);
    }

    #[test]
    fn filtered_tail_matches_full_scan_with_blank_invalid_and_long_lines() {
        let mut data = format!(" first \r\n{}\n \n", "中".repeat(7000)).into_bytes();
        data.extend_from_slice(b"\xffbroken\n  last  \n\n");
        for sample in [Vec::new(), b"one".to_vec(), b"one\n\n".to_vec(), data] {
            let expected: Vec<String> = io::Cursor::new(&sample).lines()
                .filter_map(|line| line.ok().map(|s| s.trim().to_owned()))
                .filter(|line| !line.is_empty()).collect();
            for limit in 1..=expected.len() + 2 {
                assert_eq!(read_filtered_tail(io::Cursor::new(&sample), limit).unwrap(),
                    expected[expected.len().saturating_sub(limit)..]);
            }
        }
    }

    #[test]
    fn filtered_tail_does_not_read_old_history() {
        use std::cell::Cell;
        use std::rc::Rc;
        struct CountingReader { inner: io::Cursor<Vec<u8>>, bytes: Rc<Cell<usize>> }
        impl Read for CountingReader {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                let n = self.inner.read(buf)?;
                self.bytes.set(self.bytes.get() + n);
                Ok(n)
            }
        }
        impl Seek for CountingReader {
            fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> { self.inner.seek(pos) }
        }
        let bytes = Rc::new(Cell::new(0));
        let reader = CountingReader {
            inner: io::Cursor::new(format!("{}last\n\n", "old record\n".repeat(100_000)).into_bytes()),
            bytes: bytes.clone(),
        };
        assert_eq!(read_filtered_tail(reader, 1).unwrap(), vec!["last"]);
        assert!(bytes.get() <= 8192, "read {} bytes", bytes.get());
    }

    #[test]
    fn turn_writer_batches_lines_and_preserves_history_on_reopen() {
        let dir = std::env::temp_dir().join(format!("wise-transcript-{}", uuid::Uuid::new_v4()));
        let path = dir.join("transcript.jsonl");
        {
            let mut writer = CodexRpcTranscriptWriter::open_path(&path).unwrap();
            writer.append_lines(&["  first  ".into(), " ".into(), "second".into()]).unwrap();
            writer.append_lines(&["third".into()]).unwrap();
            // Visible before drop: completion doesn't leave a buffered tail behind.
            assert_eq!(fs::read_to_string(&path).unwrap(), "first\nsecond\nthird\n");
        }
        let mut writer = CodexRpcTranscriptWriter::open_path(&path).unwrap();
        writer.append_lines(&["fourth".into()]).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "first\nsecond\nthird\nfourth\n");
        drop(writer);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn list_many_codex_sessions_matches_full_scan_and_only_scans_selected() {
        let dir = tempfile::tempdir().unwrap();
        for index in (0..96).rev() {
            let path = dir.path().join(format!("session_{index:08}_listme.jsonl"));
            let rows = [
                serde_json::json!({"type":"system","message":{"model":if index % 2 == 0 { Some(" first-model ") } else { None }}}),
                serde_json::json!({"type":"user","isMeta":true,"message":{"content":"skip meta"}}),
                serde_json::json!({"type":"user","message":{"content":"<local-command-caveat>skip"}}),
                serde_json::json!({"type":"user","message":{"content":" <command-name>skip"}}),
                serde_json::json!({"type":"codex_session","session_id":format!(" thread-{index} ")}),
                serde_json::json!({"type":"codex_session","sessionId":"ignored-thread"}),
                serde_json::json!({"type":"user","message":{"content":[
                    {"type":"image","text":"skip image"},
                    {"type":"text","text":format!(" 请求 {index} {} ", "内容".repeat(100))},
                    {"text":" 补充 "}
                ]}}),
                serde_json::json!({"type":"assistant","message":{"model":" late-model "}}),
                serde_json::json!({"type":"user","message":{"content":"not the first preview"}}),
            ];
            let transcript = format!("not-json\n{}\n", rows.map(|row| row.to_string()).join("\n"));
            let bytes = match index {
                93 => format!("{}{transcript}", "not-json\n".repeat(PREVIEW_MAX_LINES)).into_bytes(),
                94 => b"\xffinvalid utf8\n".to_vec(),
                95 => Vec::new(),
                _ => transcript.into_bytes(),
            };
            fs::write(path, bytes).unwrap();
        }
        for name in [
            "short.jsonl".to_string(),
            "session_invalid!.jsonl".to_string(),
            "session_roundtrip_test.jsonl".to_string(),
            "session_wrong_ext.JSONL".to_string(),
            format!("{}.jsonl", "x".repeat(129)),
        ] {
            fs::write(dir.path().join(name), "excluded").unwrap();
        }

        // Unique mtimes, ties spanning the cutoff, and all-equal mtimes.
        for group_size in [1, 10, 96] {
            for index in 0..96 {
                let path = dir.path().join(format!("session_{index:08}_listme.jsonl"));
                let modified = UNIX_EPOCH
                    + std::time::Duration::from_secs(1_700_000_000 + index / group_size);
                fs::File::open(path).unwrap().set_modified(modified).unwrap();
            }

            // The old scan-all / stable-sort / truncate algorithm is the oracle.
            let mut expected = Vec::new();
            for entry in fs::read_dir(dir.path()).unwrap() {
                let path = entry.unwrap().path();
                let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                if path.extension().and_then(|e| e.to_str()) != Some("jsonl")
                    || !is_safe_codex_tab_session_id(stem)
                    || stem.contains("roundtrip")
                {
                    continue;
                }
                let updated_at_ms = file_mtime_ms(&path);
                let (preview, resume_session_id, model_hint) = scan_codex_rpc_head(&path);
                expected.push(CodexRpcDiskSessionItem {
                    session_id: stem.to_string(),
                    updated_at_ms,
                    preview,
                    model_hint,
                    resume_session_id,
                });
            }
            assert_eq!(expected.len(), 96);
            expected.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
            expected.truncate(CODEX_RPC_LIST_MAX);

            let mut scanned = Vec::new();
            let actual = list_codex_rpc_disk_sessions_in_dir(dir.path(), |path| {
                scanned.push(path.to_path_buf());
                scan_codex_rpc_head(path)
            });
            assert_eq!(actual, expected);
            assert_eq!(actual.len(), 64);
            assert_eq!(scanned, expected.iter().map(|item| {
                dir.path().join(format!("{}.jsonl", item.session_id))
            }).collect::<Vec<_>>());
            for item in &actual {
                let index: usize = item.session_id.split('_').nth(1).unwrap().parse().unwrap();
                if index >= 93 {
                    assert_eq!((&item.preview, &item.resume_session_id, &item.model_hint),
                        (&String::new(), &None, &None));
                } else {
                    assert_eq!(item.preview, format!("请求 {index} {}\n补充", "内容".repeat(100)));
                    assert_eq!(item.resume_session_id, Some(format!("thread-{index}")));
                    assert_eq!(item.model_hint.as_deref(), Some(if index % 2 == 0 {
                        "first-model"
                    } else {
                        "late-model"
                    }));
                }
            }
        }

        let missing = dir.path().join("missing.jsonl");
        assert_eq!(file_mtime_ms(&missing), 0);
        assert_eq!(scan_codex_rpc_head(&missing), (String::new(), None, None));
        assert!(list_codex_rpc_disk_sessions_in_dir(&missing, |_| {
            panic!("missing directory must not scan")
        }).is_empty());
    }

    #[test]
    fn codex_tab_session_id_validation() {
        // Codex format: session_<timestamp>_<random>
        assert!(is_safe_codex_tab_session_id(
            "session_1719000000_abc123def456"
        ));
        assert!(is_safe_codex_tab_session_id("codex-rpc-abc12345-uuid"));
        assert!(!is_safe_codex_tab_session_id("../evil"));
        assert!(!is_safe_codex_tab_session_id("short"));
    }

    #[test]
    fn append_and_load_roundtrip() {
        let project = std::env::temp_dir().join(format!(
            "wise-codex-rpc-disk-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&project);
        fs::create_dir_all(&project).expect("temp project dir");
        let project_path = project.to_string_lossy().to_string();
        let tab = "session_1719000000_roundtrip";
        append_codex_rpc_session_line(&project_path, tab, r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}"#)
            .expect("append");
        let lines = load_codex_rpc_session_jsonl(&project_path, tab, None).expect("load");
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains("hi"));
        let _ = fs::remove_dir_all(&project);
        // Also remove the encoded repo dir under ~/.wise/codex-runs created by this test.
        if let Ok(path) = codex_rpc_session_jsonl_path(&project_path, tab) {
            let _ = fs::remove_file(&path);
            if let Some(parent) = path.parent() {
                let _ = fs::remove_dir(parent);
            }
        }
    }

    #[test]
    fn list_codex_rpc_disk_sessions_returns_preview_and_resume_id() {
        let project = std::env::temp_dir().join(format!(
            "wise-codex-rpc-list-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&project);
        fs::create_dir_all(&project).expect("temp project dir");
        let project_path = project.to_string_lossy().to_string();
        let tab = "session_1719000001_listme";
        append_codex_rpc_session_line(
            &project_path,
            tab,
            r#"{"type":"system","subtype":"init"}"#,
        )
        .expect("append system");
        append_codex_rpc_session_line(
            &project_path,
            tab,
            r#"{"type":"user","message":{"role":"user","content":[{"text":"帮我看看这个仓库"}]}}"#,
        )
        .expect("append user");
        append_codex_rpc_session_line(
            &project_path,
            tab,
            r#"{"type":"codex_session","sessionId":"01a0abc-thread-id"}"#,
        )
        .expect("append bind");

        let listed = list_codex_rpc_disk_sessions_blocking(project_path.clone()).expect("list");
        let hit = listed.iter().find(|item| item.session_id == tab);
        assert!(hit.is_some(), "expected listed tab");
        let hit = hit.unwrap();
        assert!(hit.preview.contains("帮我看看这个仓库"));
        assert_eq!(hit.resume_session_id.as_deref(), Some("01a0abc-thread-id"));

        let _ = fs::remove_dir_all(&project);
        if let Ok(path) = codex_rpc_session_jsonl_path(&project_path, tab) {
            let _ = fs::remove_file(&path);
            if let Some(parent) = path.parent() {
                let _ = fs::remove_dir(parent);
            }
        }
    }
}
