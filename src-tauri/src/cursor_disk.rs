use serde::Serialize;
use serde_json::json;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

fn wise_cursor_runs_root() -> Result<PathBuf, String> {
    Ok(crate::wise_paths::wise_dir()?.join("cursor-runs"))
}

fn encoded_cursor_repo_dir(project_path: &Path) -> Result<String, String> {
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

fn is_safe_cursor_tab_session_id(id: &str) -> bool {
    let len = id.len();
    if len < 8 || len > 128 {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn cursor_session_jsonl_path(project_path: &str, tab_session_id: &str) -> Result<PathBuf, String> {
    let tab = tab_session_id.trim();
    if tab.is_empty() {
        return Err("tabSessionId 不能为空".to_string());
    }
    if !is_safe_cursor_tab_session_id(tab) {
        return Err("tabSessionId 含非法字符".to_string());
    }
    let encoded = encoded_cursor_repo_dir(Path::new(project_path.trim()))?;
    Ok(wise_cursor_runs_root()?
        .join(encoded)
        .join(format!("{tab}.jsonl")))
}

pub fn build_cursor_user_turn_line(
    prompt: &str,
    attachments: Option<&[(String, String)]>,
) -> String {
    let mut content = vec![json!({ "type": "text", "text": prompt })];
    if let Some(items) = attachments {
        for (path, mime) in items {
            content.push(json!({
                "type": "cursor_attachment",
                "path": path,
                "mimeType": mime,
            }));
        }
    }
    json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": content,
        },
        "timestamp": chrono::Utc::now().timestamp_millis(),
    })
    .to_string()
}

/// 单回合持久追加写入器（对齐 `CodexRpcTranscriptWriter`）：整个 ACP 流式回合复用同一文件句柄，
/// 消除每个增量 token 的 `canonicalize + create_dir_all + open + 2×write + close` 系统调用风暴。
pub struct CursorTranscriptWriter {
    file: fs::File,
}

impl CursorTranscriptWriter {
    pub fn open(project_path: &str, tab_session_id: &str) -> Result<Self, String> {
        let path = cursor_session_jsonl_path(project_path, tab_session_id)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建 cursor-runs 目录失败: {e}"))?;
        }
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| format!("打开 cursor 会话落盘失败: {e}"))?;
        Ok(Self { file })
    }

    pub fn append_line(&mut self, line: &str) -> Result<(), String> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let mut buf = Vec::with_capacity(trimmed.len() + 1);
        buf.extend_from_slice(trimmed.as_bytes());
        buf.push(b'\n');
        self.file
            .write_all(&buf)
            .map_err(|e| format!("写入 cursor 会话落盘失败: {e}"))
    }

    pub fn append_lines(&mut self, lines: &[String]) -> Result<(), String> {
        let mut total = 0usize;
        for line in lines {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                total += trimmed.len() + 1;
            }
        }
        if total == 0 {
            return Ok(());
        }
        let mut buf = Vec::with_capacity(total);
        for line in lines {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                buf.extend_from_slice(trimmed.as_bytes());
                buf.push(b'\n');
            }
        }
        self.file
            .write_all(&buf)
            .map_err(|e| format!("写入 cursor 会话落盘失败: {e}"))
    }
}

pub fn append_cursor_session_line(
    project_path: &str,
    tab_session_id: &str,
    line: &str,
) -> Result<(), String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let mut writer = CursorTranscriptWriter::open(project_path, tab_session_id)?;
    writer.append_line(trimmed)
}

pub fn load_cursor_session_jsonl(
    project_path: &str,
    tab_session_id: &str,
    tail_lines: Option<usize>,
) -> Result<Vec<String>, String> {
    let path = cursor_session_jsonl_path(project_path, tab_session_id)?;
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let file = fs::File::open(&path).map_err(|e| format!("读取 cursor 会话落盘失败: {e}"))?;
    if let Some(tail) = tail_lines.filter(|&n| n > 0) {
        return crate::codex_rpc_disk::read_filtered_tail(file, tail)
            .map_err(|e| format!("读取 cursor 会话落盘失败: {e}"));
    }
    let reader = std::io::BufReader::new(file);
    let lines: Vec<String> = reader
        .lines()
        .filter_map(|line| line.ok().map(|value| value.trim().to_string()))
        .filter(|line| !line.is_empty())
        .collect();
    Ok(lines)
}

const PREVIEW_MAX_LINES: usize = 400;
const CURSOR_LIST_MAX: usize = 64;

/// One Wise-owned Cursor transcript under `~/.wise/cursor-runs`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CursorDiskSessionItem {
    /// Wise tab id（jsonl 文件名 stem）。
    session_id: String,
    updated_at_ms: i64,
    preview: String,
    model_hint: Option<String>,
    /// Cursor ACP agent id（来自 `cursor_agent` 绑定行），用于续接。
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

/// 扫 jsonl 头部：取首条用户预览 + Cursor agent id + 模型提示。
fn scan_cursor_run_head(path: &Path) -> (String, Option<String>, Option<String>) {
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return (String::new(), None, None),
    };
    let reader = std::io::BufReader::new(file);
    let mut preview = String::new();
    let mut resume_session_id: Option<String> = None;
    let mut model_hint: Option<String> = None;

    for (index, line) in reader.lines().enumerate() {
        if index >= PREVIEW_MAX_LINES {
            break;
        }
        let Ok(line) = line else {
            break;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let row_type = v.get("type").and_then(|t| t.as_str()).unwrap_or("");

        if resume_session_id.is_none() && row_type == "cursor_agent" {
            if let Some(sid) = v
                .get("agentId")
                .or_else(|| v.get("agent_id"))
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

        if !preview.is_empty() && resume_session_id.is_some() {
            break;
        }
    }

    (preview, resume_session_id, model_hint)
}

fn list_cursor_disk_sessions_blocking(
    project_path: String,
) -> Result<Vec<CursorDiskSessionItem>, String> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let encoded = encoded_cursor_repo_dir(Path::new(trimmed))?;
    let dir = wise_cursor_runs_root()?.join(encoded);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }

    Ok(list_cursor_disk_sessions_in_dir(&dir, scan_cursor_run_head))
}

fn list_cursor_disk_sessions_in_dir(
    dir: &Path,
    mut scan_head: impl FnMut(&Path) -> (String, Option<String>, Option<String>),
) -> Vec<CursorDiskSessionItem> {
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
        if !is_safe_cursor_tab_session_id(stem) {
            continue;
        }
        if stem.contains("roundtrip") {
            continue;
        }
        let updated_at_ms = file_mtime_ms(&path);
        candidates.push((stem.to_string(), path, updated_at_ms));
    }

    // Stable sort retains read_dir order for equal mtimes, including at the limit.
    candidates.sort_by(|a, b| b.2.cmp(&a.2));
    candidates.truncate(CURSOR_LIST_MAX);
    candidates
        .into_iter()
        .map(|(session_id, path, updated_at_ms)| {
            let (preview, resume_session_id, model_hint) = scan_head(&path);
            CursorDiskSessionItem {
                session_id,
                updated_at_ms,
                preview,
                model_hint,
                resume_session_id,
            }
        })
        .collect()
}

/// 列出 Wise 在本仓库通过 Cursor 落盘的会话（`~/.wise/cursor-runs`）。
#[tauri::command]
pub async fn list_cursor_disk_sessions(
    project_path: String,
) -> Result<Vec<CursorDiskSessionItem>, String> {
    tokio::task::spawn_blocking(move || list_cursor_disk_sessions_blocking(project_path))
        .await
        .map_err(|e| format!("list_cursor_disk_sessions 任务异常: {e}"))?
}

/// 按 Cursor ACP agent id 反查 Wise `cursor-runs` 标签 id（用于原生 ACP 会话读回转录）。
pub fn find_cursor_tab_id_for_agent(project_path: &str, agent_id: &str) -> Option<String> {
    let agent = agent_id.trim();
    if agent.is_empty() || !is_safe_cursor_tab_session_id(agent) {
        return None;
    }
    let encoded = encoded_cursor_repo_dir(Path::new(project_path.trim())).ok()?;
    let dir = wise_cursor_runs_root().ok()?.join(encoded);
    if !dir.is_dir() {
        return None;
    }
    let entries = fs::read_dir(&dir).ok()?;
    let mut best: Option<(i64, String)> = None;
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if !is_safe_cursor_tab_session_id(stem) {
            continue;
        }
        let (_, resume, _) = scan_cursor_run_head(&path);
        if resume.as_deref() != Some(agent) {
            continue;
        }
        let mtime = file_mtime_ms(&path);
        if best.as_ref().map(|(t, _)| mtime >= *t).unwrap_or(true) {
            best = Some((mtime, stem.to_string()));
        }
    }
    best.map(|(_, id)| id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_many_cursor_sessions_matches_full_scan_and_only_scans_selected() {
        let dir = tempfile::tempdir().unwrap();
        for index in (0..96).rev() {
            let path = dir.path().join(format!("session_{index:08}_listme.jsonl"));
            let rows = [
                json!({"type":"system","message":{"model":if index % 2 == 0 { Some(" first-model ") } else { None }}}),
                json!({"type":"user","isMeta":true,"message":{"content":"skip meta"}}),
                json!({"type":"user","message":{"content":"<local-command-caveat>skip"}}),
                json!({"type":"user","message":{"content":" <command-name>skip"}}),
                json!({"type":"cursor_agent","agent_id":format!(" agent-{index} ")}),
                json!({"type":"cursor_agent","agentId":"ignored-agent"}),
                json!({"type":"user","message":{"content":[
                    {"type":"image","text":"skip image"},
                    {"type":"text","text":format!(" 请求 {index} {} ", "内容".repeat(100))},
                    {"text":" 补充 "}
                ]}}),
                json!({"type":"assistant","message":{"model":" late-model "}}),
                json!({"type":"user","message":{"content":"not the first preview"}}),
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
                    || !is_safe_cursor_tab_session_id(stem)
                    || stem.contains("roundtrip")
                {
                    continue;
                }
                let updated_at_ms = file_mtime_ms(&path);
                let (preview, resume_session_id, model_hint) = scan_cursor_run_head(&path);
                expected.push(CursorDiskSessionItem {
                    session_id: stem.to_string(),
                    updated_at_ms,
                    preview,
                    model_hint,
                    resume_session_id,
                });
            }
            assert_eq!(expected.len(), 96);
            expected.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
            expected.truncate(CURSOR_LIST_MAX);

            let mut scanned = Vec::new();
            let actual = list_cursor_disk_sessions_in_dir(dir.path(), |path| {
                scanned.push(path.to_path_buf());
                scan_cursor_run_head(path)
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
                    assert_eq!(item.resume_session_id, Some(format!("agent-{index}")));
                    // Cursor stops at preview + resume, unlike Codex's model scan.
                    assert_eq!(item.model_hint.as_deref(), if index % 2 == 0 {
                        Some("first-model")
                    } else {
                        None
                    });
                }
            }
        }

        let missing = dir.path().join("missing.jsonl");
        assert_eq!(file_mtime_ms(&missing), 0);
        assert_eq!(scan_cursor_run_head(&missing), (String::new(), None, None));
        assert!(list_cursor_disk_sessions_in_dir(&missing, |_| {
            panic!("missing directory must not scan")
        }).is_empty());
    }

    #[test]
    fn cursor_tab_session_id_validation() {
        assert!(is_safe_cursor_tab_session_id("abc12345-uuid"));
        assert!(is_safe_cursor_tab_session_id("session_1790087873060_okbqpw"));
        assert!(!is_safe_cursor_tab_session_id("../evil"));
    }

    #[test]
    fn list_cursor_disk_sessions_returns_preview_and_agent_id() {
        let tmp = std::env::temp_dir().join(format!(
            "wise-cursor-disk-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let project_path = tmp.to_string_lossy().to_string();
        let tab = "session_1719000000_listme";
        let path = cursor_session_jsonl_path(&project_path, tab).unwrap();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(
            &path,
            format!(
                "{}\n{}\n{}\n",
                json!({"type":"system","subtype":"init"}),
                json!({"type":"cursor_agent","agentId":"74ef5e36-b25b-4838-8276-b4c9e619df20"}),
                json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":"帮我看看这个仓库"}]}}),
            ),
        )
        .unwrap();

        let listed = list_cursor_disk_sessions_blocking(project_path.clone()).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].session_id, tab);
        assert_eq!(
            listed[0].resume_session_id.as_deref(),
            Some("74ef5e36-b25b-4838-8276-b4c9e619df20")
        );
        assert!(listed[0].preview.contains("帮我看看"));
        assert_eq!(
            find_cursor_tab_id_for_agent(&project_path, "74ef5e36-b25b-4838-8276-b4c9e619df20")
                .as_deref(),
            Some(tab)
        );
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"\n\xffinvalid\n  last  \n\n").unwrap();
        drop(file);
        let full = load_cursor_session_jsonl(&project_path, tab, None).unwrap();
        let tail = load_cursor_session_jsonl(&project_path, tab, Some(2)).unwrap();
        assert_eq!(tail, full[full.len() - 2..]);
        assert_eq!(tail.last().map(String::as_str), Some("last"));
        let _ = fs::remove_file(&path);
        let _ = fs::remove_dir_all(&tmp);
    }
}
