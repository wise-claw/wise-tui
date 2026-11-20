use crate::project_workspace_paths::expand_tilde_in_path;
use serde::Serialize;
use std::fs;
use std::io::{self, BufRead, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

fn claude_projects_root() -> Result<PathBuf, String> {
    Ok(crate::claude_config_dir::user_claude_dir().join("projects"))
}

/// Resolve the path string Claude Code uses when encoding `~/.claude/projects/<dir>/`.
///
/// Prefer `canonicalize` for existing directories (symlinks, relative segments). When the
/// directory is missing — e.g. a tab still references a removed repository — fall back to
/// tilde-expanded absolute form so listing returns empty instead of surfacing os error 2.
fn resolve_path_for_claude_project_encoding(project_path: &Path) -> PathBuf {
    let expanded = expand_tilde_in_path(project_path.to_string_lossy().trim());
    fs::canonicalize(&expanded).unwrap_or(expanded)
}

/// Encodes an absolute project path into Claude Code's directory name under `~/.claude/projects/`.
pub(crate) fn encoded_claude_project_dir(project_path: &Path) -> Result<String, String> {
    let canon = resolve_path_for_claude_project_encoding(project_path);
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
    Ok(format!("-{}", normalized))
}

pub(super) fn is_safe_claude_session_filename(name: &str) -> bool {
    let len = name.len();
    if !(32..=48).contains(&len) {
        return false;
    }
    name.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// 从一条 user 消息的 content 数组里，尝试用 `Task` 工具调用的 input 生成列表预览（无正文文本时）。
fn preview_from_task_tool_use_in_user_content(content: &serde_json::Value) -> Option<String> {
    let arr = content.as_array()?;
    for b in arr {
        if b.get("type").and_then(|t| t.as_str()) != Some("tool_use") {
            continue;
        }
        let name = b.get("name").and_then(|n| n.as_str()).unwrap_or("");
        if !name.eq_ignore_ascii_case("task") {
            continue;
        }
        let Some(input) = b.get("input") else {
            continue;
        };
        let sub = input
            .get("subagent_type")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        let desc = input
            .get("description")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                input
                    .get("prompt")
                    .and_then(|x| x.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("");
        let mut out = String::new();
        if !sub.is_empty() {
            out.push('[');
            let take = sub.chars().take(36).collect::<String>();
            out.push_str(&take);
            if sub.chars().nth(36).is_some() {
                out.push('…');
            }
            out.push_str("] ");
        }
        if !desc.is_empty() {
            let take = desc.chars().take(72).collect::<String>();
            out.push_str(&take);
            if desc.chars().nth(72).is_some() {
                out.push('…');
            }
        }
        let t = out.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    None
}

fn scan_jsonl_preview(path: &Path) -> (String, Option<String>) {
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return (String::new(), None),
    };
    let mut reader = std::io::BufReader::new(file);
    let mut model_hint: Option<String> = None;
    let mut preview = String::new();
    let mut line = String::with_capacity(4096);

    for _ in 0..=600 {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let trimmed = line.trim_end_matches(&['\n', '\r'][..]);
        // 跳过不含 "user"（且不需要再查 "model"）的超大 tool_result / 图片行，避免无意义 JSON DOM 解析。
        let maybe_user = trimmed.contains("\"user\"");
        let maybe_model = model_hint.is_none() && trimmed.contains("\"model\"");
        if !maybe_user && !maybe_model {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        if model_hint.is_none() {
            if let Some(m) = v
                .get("message")
                .and_then(|m| m.get("model"))
                .and_then(|x| x.as_str())
            {
                model_hint = Some(m.to_string());
            }
        }
        if v.get("type").and_then(|t| t.as_str()) != Some("user") {
            continue;
        }
        if v.get("isMeta").and_then(|x| x.as_bool()) == Some(true) {
            continue;
        }
        let content = match v.get("message").and_then(|m| m.get("content")) {
            Some(c) => c,
            None => continue,
        };
        // Content can be a string or an array of content blocks（合并全部非空 text，与前端 JSONL 解析一致）
        let text = match content.as_str() {
            Some(s) => s.to_string(),
            None => {
                let joined = content
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("text"))
                            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                            .map(str::trim)
                            .filter(|t| !t.is_empty())
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                if !joined.is_empty() {
                    joined
                } else {
                    preview_from_task_tool_use_in_user_content(content).unwrap_or_default()
                }
            }
        };
        if text.is_empty() {
            continue;
        }
        if text.contains("<local-command-caveat>")
            || text.trim_start().starts_with("<command-name>")
        {
            continue;
        }
        // Keep the sent message intact; list surfaces truncate with CSS.
        preview = text;
        break;
    }

    (preview, model_hint)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClaudeDiskSessionItem {
    session_id: String,
    updated_at_ms: i64,
    preview: String,
    model_hint: Option<String>,
}

fn list_claude_disk_sessions_blocking(
    project_path: String,
) -> Result<Vec<ClaudeDiskSessionItem>, String> {
    let root = claude_projects_root()?;
    let dir_name = encoded_claude_project_dir(Path::new(&project_path))?;
    let dir = root.join(dir_name);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut out: Vec<ClaudeDiskSessionItem> = Vec::new();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(_) => return Ok(Vec::new()),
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
        if !is_safe_claude_session_filename(stem) {
            continue;
        }
        let meta = fs::metadata(&path).ok();
        let updated_at_ms = meta
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let (preview, model_hint) = scan_jsonl_preview(&path);
        out.push(ClaudeDiskSessionItem {
            session_id: stem.to_string(),
            updated_at_ms,
            preview,
            model_hint,
        });
    }

    out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
    Ok(out)
}

#[tauri::command]
pub(crate) async fn list_claude_disk_sessions(
    project_path: String,
) -> Result<Vec<ClaudeDiskSessionItem>, String> {
    tokio::task::spawn_blocking(move || list_claude_disk_sessions_blocking(project_path))
        .await
        .map_err(|e| format!("list_claude_disk_sessions 任务异常: {e}"))?
}

/// 解析 `~/.claude/projects/<encoded>/<session_id>.jsonl` 的绝对路径，并强制限定在项目目录沙箱内。
///
/// 用于 `load_claude_session_jsonl` / `delete_claude_disk_session` 共享路径校验：
/// 1. `session_id` 必须满足 `is_safe_claude_session_filename`（32~48 个 ASCII 十六进制或 `-`）；
/// 2. 解析 `project_path` 编码后的目录并 `canonicalize`，避免被符号链接跳出；
/// 3. 目标 jsonl 必须存在且 `canonicalize` 后仍在项目目录内，防止越界删/读。
fn resolve_session_jsonl_path(
    project_path: &str,
    session_id: &str,
) -> Result<(PathBuf, PathBuf), String> {
    if !is_safe_claude_session_filename(session_id) {
        return Err("invalid session id".into());
    }
    let root = claude_projects_root()?;
    let dir_name = encoded_claude_project_dir(Path::new(project_path))?;
    let dir = root.join(&dir_name);
    let dir_canon =
        fs::canonicalize(&dir).map_err(|e| format!("bad project sessions dir: {}", e))?;
    let path = dir_canon.join(format!("{}.jsonl", session_id));
    if !path.exists() || !path.is_file() {
        return Err("session file not found".into());
    }
    let path_canon = fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if !path_canon.starts_with(&dir_canon) {
        return Err("session path outside project dir".into());
    }
    Ok((dir_canon, path_canon))
}

/// 仅用于 resume 前快速探测：该项目作用域下是否存在目标会话 jsonl。
pub(crate) fn claude_session_jsonl_exists(project_path: &str, session_id: &str) -> bool {
    resolve_session_jsonl_path(project_path, session_id).is_ok()
}

/// Locate the requested tail by scanning backwards, without reading the older transcript.
pub(super) fn read_tail_lines<R: Read + Seek>(mut reader: R, max: usize) -> io::Result<Vec<String>> {
    let end = reader.seek(SeekFrom::End(0))?;
    let mut position = end;
    let mut remaining = max;
    let mut start = 0;
    let mut buffer = [0_u8; 8192];
    'scan: while position > 0 {
        let size = position.min(buffer.len() as u64) as usize;
        position -= size as u64;
        reader.seek(SeekFrom::Start(position))?;
        reader.read_exact(&mut buffer[..size])?;
        for index in (0..size).rev() {
            let offset = position + index as u64;
            // BufRead::lines does not yield an extra line for a final newline.
            if buffer[index] == b'\n' && offset + 1 != end {
                remaining -= 1;
                if remaining == 0 {
                    start = offset + 1;
                    break 'scan;
                }
            }
        }
    }
    reader.seek(SeekFrom::Start(start))?;
    io::BufReader::new(reader).lines().collect()
}

fn load_claude_session_jsonl_blocking(
    project_path: String,
    session_id: String,
    tail_lines: Option<usize>,
) -> Result<Vec<String>, String> {
    let (_dir_canon, path_canon) = resolve_session_jsonl_path(&project_path, &session_id)?;
    let file = fs::File::open(&path_canon).map_err(|e| e.to_string())?;
    match tail_lines.filter(|&n| n > 0) {
        None => {
            let reader = std::io::BufReader::new(file);
            let mut out: Vec<String> = Vec::new();
            for line in reader.lines() {
                out.push(line.map_err(|e| e.to_string())?);
            }
            Ok(out)
        }
        Some(max) => read_tail_lines(file, max).map_err(|e| e.to_string()),
    }
}

#[tauri::command]
pub(crate) async fn load_claude_session_jsonl(
    project_path: String,
    session_id: String,
    tail_lines: Option<usize>,
) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || {
        load_claude_session_jsonl_blocking(project_path, session_id, tail_lines)
    })
    .await
    .map_err(|e| format!("load_claude_session_jsonl 任务异常: {e}"))?
}

/// 物理删除 `~/.claude/projects/<encoded>/<session_id>.jsonl`。
///
/// 与 Claude Code CLI 行为对齐：删除即真删，不再可恢复。前端必须做二次确认，
/// 且在会话处于 `running` / `connecting` 时拒绝调用（避免与正在写盘的 Claude 子进程冲突）。
///
/// 安全约束：复用 `resolve_session_jsonl_path` 校验，确保 `session_id` 形态合法、
/// 解析后的 jsonl 真实存在于该项目目录内（canonicalize + `starts_with`）。
/// 删除时若项目目录或 jsonl 已不存在，视为幂等成功（磁盘侧已无记录）。
fn delete_session_jsonl_already_absent(err: &str) -> bool {
    err.contains("session file not found") || err.contains("bad project sessions dir")
}

#[tauri::command]
pub(crate) fn delete_claude_disk_session(
    project_path: String,
    session_id: String,
) -> Result<(), String> {
    let (_dir_canon, path_canon) = match resolve_session_jsonl_path(&project_path, &session_id) {
        Ok(paths) => paths,
        Err(e) if delete_session_jsonl_already_absent(&e) => return Ok(()),
        Err(e) => return Err(e),
    };
    fs::remove_file(&path_canon).map_err(|e| format!("remove session jsonl: {}", e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Cursor;
    use std::cell::Cell;
    use std::rc::Rc;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("{prefix}_{nanos}"))
    }

    #[test]
    fn tail_matches_bufread_lines_for_boundaries_and_long_utf8_records() {
        let samples = vec![
            String::new(), "one".into(), "one\n".into(), "\n\n".into(),
            "one\r\n二\r\nthree\n".into(), format!("first\n{}\nlast", "中".repeat(7000)),
        ];
        for sample in samples {
            let all: Vec<String> = Cursor::new(sample.as_bytes()).lines().collect::<io::Result<_>>().unwrap();
            for max in 1..=all.len() + 2 {
                let expected = all[all.len().saturating_sub(max)..].to_vec();
                assert_eq!(read_tail_lines(Cursor::new(sample.as_bytes()), max).unwrap(), expected);
            }
        }
    }

    #[test]
    fn tail_reads_only_a_small_part_of_a_large_transcript() {
        struct CountedReader { inner: Cursor<Vec<u8>>, bytes: Rc<Cell<usize>> }
        impl Read for CountedReader {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                let n = self.inner.read(buffer)?;
                self.bytes.set(self.bytes.get() + n);
                Ok(n)
            }
        }
        impl Seek for CountedReader {
            fn seek(&mut self, position: SeekFrom) -> io::Result<u64> { self.inner.seek(position) }
        }
        let text = format!("{}last\n", "old record\n".repeat(100_000));
        let bytes = Rc::new(Cell::new(0));
        let reader = CountedReader { inner: Cursor::new(text.into_bytes()), bytes: bytes.clone() };
        assert_eq!(read_tail_lines(reader, 1).unwrap(), vec!["last"]);
        assert!(bytes.get() < 10_000, "read {} bytes", bytes.get());
    }

    #[test]
    fn encoded_claude_project_dir_existing_path() {
        let dir = temp_dir("wise_claude_encode_existing");
        fs::create_dir_all(&dir).unwrap();
        let encoded = encoded_claude_project_dir(&dir).unwrap();
        assert!(encoded.starts_with('-'));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn encoded_claude_project_dir_missing_path_does_not_error() {
        let missing = temp_dir("wise_claude_encode_missing");
        let _ = fs::remove_dir_all(&missing);
        let encoded = encoded_claude_project_dir(&missing).unwrap();
        assert!(encoded.starts_with('-'));
    }
}
