//! 原生 CLI 会话索引：让 Codex / DeepSeek Harness / Cursor ACP 在 Wise 之外的会话进入 Wise。
//!
//! 三类会话都落在各自 CLI 的用户目录里，与 Wise 自己的 `~/.wise/*-runs` 转录彼此独立：
//!
//! - Codex：`~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl`（含 app-server 线程）
//! - DeepSeek Harness：`~/.dsh/sessions/<encoded-cwd>/<session-id>/session*.jsonl.zstd`
//! - Cursor：ACP meta 索引及编辑器 `~/.cursor/projects/<repo>/agent-transcripts` 转录
//!
//! 这里只负责「发现 + 读回 Wise 流式行」；列表合并、引擎绑定和续接判定在前端完成，
//! 与既有 `list_claude_disk_sessions` 路径保持一致。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::codex_rollout_adapter::{
    map_codex_rollout_line, parse_codex_rollout_meta, parse_codex_rollout_model,
    parse_codex_rollout_user_preview,
};
use crate::cursor_disk::{find_cursor_tab_id_for_agent, load_cursor_session_jsonl};
use crate::dsh_session_adapter::{
    map_dsh_session_line, parse_dsh_session_title, parse_dsh_user_preview,
};

/// 单次列表最多扫多少个 rollout 文件，避免用户目录巨大时拖慢刷新。
const CODEX_MAX_SCANNED_FILES: usize = 4000;
/// 命中足够多的会话后即可停止继续向前扫（列表只需最近若干条）。
const CODEX_SCAN_TARGET_MATCHES: usize = 80;
/// 列表最多返回多少条（前端还有统一条数上限）。
const NATIVE_MAX_RESULTS: usize = 60;
/// 预览扫描最多读多少行（`UserMessage` 通常在前 10 行内）。
const PREVIEW_MAX_LINES: usize = 120;
/// 预览阶段最多解码多少字节（dsh 是 zstd，避免为标题解压整份会话）。
const PREVIEW_MAX_BYTES: usize = 1024 * 1024;
/// 转录回读上限，防止超长会话撑爆 IPC。
const TRANSCRIPT_MAX_BYTES: usize = 64 * 1024 * 1024;
const TRANSCRIPT_MAX_LINES: usize = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NativeEngine {
    Codex,
    DeepSeek,
    Cursor,
}

impl NativeEngine {
    fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "codex" => Ok(NativeEngine::Codex),
            "deepseek" => Ok(NativeEngine::DeepSeek),
            "cursor" => Ok(NativeEngine::Cursor),
            other => Err(format!("不支持的原生会话引擎: {other}")),
        }
    }

    fn kind(self) -> &'static str {
        match self {
            NativeEngine::Codex => "codex",
            NativeEngine::DeepSeek => "deepseek",
            NativeEngine::Cursor => "cursor",
        }
    }
}

/// 一条原生 CLI 会话索引行。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeCliDiskSessionItem {
    /// `codex` / `deepseek` / `cursor`。
    engine: String,
    session_id: String,
    /// 会话最后活跃时间（ms）。Codex 取 rollout 文件 mtime，dsh 取会话文件 mtime。
    updated_at_ms: i64,
    preview: String,
    model_hint: Option<String>,
    /// 会话标题（dsh 有 `session/title`；Codex rollout 无标题）。
    title: Option<String>,
}

fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

fn codex_sessions_root() -> Option<PathBuf> {
    let root = home_dir()?.join(".codex").join("sessions");
    root.is_dir().then_some(root)
}

fn dsh_sessions_root() -> Option<PathBuf> {
    let root = home_dir()?.join(".dsh").join("sessions");
    root.is_dir().then_some(root)
}

fn cursor_acp_sessions_root() -> Option<PathBuf> {
    let root = home_dir()?.join(".cursor").join("acp-sessions");
    root.is_dir().then_some(root)
}

fn file_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_millis() as i64)
        .unwrap_or(0)
}

fn normalize_path_key(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string()
}

/// `candidate` 是否等于 `project_path` 或位于其下。
fn path_matches_project(candidate: &str, project_path: &str) -> bool {
    let candidate = normalize_path_key(candidate);
    let project = normalize_path_key(project_path);
    if candidate.is_empty() || project.is_empty() {
        return false;
    }
    candidate == project || candidate.starts_with(&(project + "/"))
}

/// dsh 的 cwd 目录名编码：`/Users/me/repo` → `--Users-me-repo--`。
fn encoded_dsh_project_dir(project_path: &str) -> String {
    let normalized = if cfg!(windows) {
        let mut text = project_path.trim().replace('\\', "/");
        if let Some(rest) = text.strip_prefix("//?/") {
            text = rest.to_string();
        }
        text.replace(':', "")
            .trim_start_matches('/')
            .replace('/', "-")
    } else {
        project_path
            .trim()
            .trim_start_matches('/')
            .replace('/', "-")
    };
    format!("--{normalized}--")
}

/// 原生会话 id 形态校验（同时用于防目录穿越）。Codex 是 UUID，dsh 是 UUID 或 `session-<uuid>`。
fn is_safe_native_session_id(id: &str) -> bool {
    let len = id.len();
    if !(8..=128).contains(&len) {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// 收集 rollout 文件（新 → 旧），只看 `*.jsonl`。
fn collect_codex_rollout_files(root: &Path) -> Vec<(PathBuf, i64)> {
    let mut files: Vec<(PathBuf, i64)> = Vec::new();
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        if files.len() >= CODEX_MAX_SCANNED_FILES {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let is_rollout = path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.starts_with("rollout-") && name.ends_with(".jsonl"))
            .unwrap_or(false);
        if !is_rollout {
            continue;
        }
        let path = path.to_path_buf();
        let mtime = file_mtime_ms(&path);
        files.push((path, mtime));
    }
    files.sort_by(|a, b| b.1.cmp(&a.1));
    files
}

fn read_first_line(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    Some(line)
}

struct CodexHit {
    session_id: String,
    updated_at_ms: i64,
    path: PathBuf,
}

/// Codex：按 cwd 归属缩小到目标仓库，并排除 `codex exec` 一次性运行。
fn collect_codex_hits(project_path: &str) -> Vec<CodexHit> {
    let Some(root) = codex_sessions_root() else {
        return Vec::new();
    };
    let mut hits: HashMap<String, CodexHit> = HashMap::new();
    for (path, mtime) in collect_codex_rollout_files(&root) {
        let Some(first_line) = read_first_line(&path) else {
            continue;
        };
        let Some(meta) = parse_codex_rollout_meta(&first_line) else {
            continue;
        };
        if !path_matches_project(&meta.cwd, project_path) {
            continue;
        }
        // `codex exec` 是自动化/工具型一次性运行，不是可续接的交互会话。
        if meta.source.as_deref() == Some("exec") {
            continue;
        }
        // Wise 自己通过 app-server 跑的 Codex 会话也落在 `~/.codex/sessions`，
        // 但它们已有 `~/.wise/n/<repo>/<tabId>.jsonl` 转录；再收进原生索引会
        // 把 Wise 已裁剪的历史重新灌回侧栏，且与既有转录来源重复。
        if meta
            .originator
            .as_deref()
            .map(|originator| originator.to_ascii_lowercase().starts_with("wise"))
            .unwrap_or(false)
        {
            continue;
        }
        let replace = hits
            .get(&meta.session_id)
            .map(|prev| mtime > prev.updated_at_ms)
            .unwrap_or(true);
        if replace {
            hits.insert(
                meta.session_id.clone(),
                CodexHit {
                    session_id: meta.session_id,
                    updated_at_ms: mtime,
                    path,
                },
            );
        }
        if hits.len() >= CODEX_SCAN_TARGET_MATCHES {
            break;
        }
    }
    let mut out: Vec<CodexHit> = hits.into_values().collect();
    out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
    out
}

/// 扫 rollout 头部补齐预览与模型提示。
fn scan_codex_head(path: &Path) -> (String, Option<String>) {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(_) => return (String::new(), None),
    };
    let reader = BufReader::new(file);
    let mut preview = String::new();
    let mut model: Option<String> = None;
    for (index, line) in reader.lines().enumerate() {
        if index >= PREVIEW_MAX_LINES {
            break;
        }
        let Ok(line) = line else {
            break;
        };
        if model.is_none() {
            model = parse_codex_rollout_model(&line);
        }
        if preview.is_empty() {
            if let Some(text) = parse_codex_rollout_user_preview(&line) {
                preview = text;
            }
        }
        if !preview.is_empty() && model.is_some() {
            break;
        }
    }
    (preview, model)
}

fn list_codex_disk_sessions_blocking(project_path: &str) -> Vec<NativeCliDiskSessionItem> {
    collect_codex_hits(project_path)
        .into_iter()
        .take(NATIVE_MAX_RESULTS)
        .map(|hit| {
            let (preview, model_hint) = scan_codex_head(&hit.path);
            NativeCliDiskSessionItem {
                engine: NativeEngine::Codex.kind().to_string(),
                session_id: hit.session_id,
                updated_at_ms: hit.updated_at_ms,
                preview,
                model_hint,
                title: None,
            }
        })
        .collect()
}

/// 逐行解压，不为预览或尾页保留整份日志。半写入帧仍处理已解出的最后一段。
fn visit_dsh_lines(path: &Path, max_bytes: usize, mut visit: impl FnMut(&str) -> bool) {
    let Ok(file) = fs::File::open(path) else { return };
    let Ok(decoder) = zstd::stream::read::Decoder::new(file) else { return };
    let mut reader = BufReader::with_capacity(64 * 1024, decoder.take(max_bytes as u64));
    let mut line = Vec::new();
    loop {
        line.clear();
        let result = reader.read_until(b'\n', &mut line);
        if line.is_empty() {
            break;
        }
        if line.last() == Some(&b'\n') {
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
        }
        if !visit(&String::from_utf8_lossy(&line)) || result.is_err() {
            break;
        }
    }
}

fn dsh_session_jsonl_path(session_dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(session_dir).ok()?;
    let mut candidates: Vec<PathBuf> = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.starts_with("session") && name.ends_with(".jsonl.zstd") {
            candidates.push(path);
        }
    }
    // 新版 `session.v3.jsonl.zstd` 优先，其余按名称稳定排序。
    candidates.sort_by(|a, b| {
        let rank = |p: &PathBuf| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.contains(".v3.") {
                0
            } else {
                1
            }
        };
        rank(a).cmp(&rank(b)).then_with(|| a.cmp(b))
    });
    candidates.into_iter().next()
}

/// 只用解出的前若干行补齐预览/标题/模型。
fn scan_dsh_head(path: &Path) -> (String, Option<String>, Option<String>) {
    let mut preview = String::new();
    let mut title = None;
    let mut scanned = 0;
    visit_dsh_lines(path, PREVIEW_MAX_BYTES, |line| {
        scanned += 1;
        if title.is_none() {
            title = parse_dsh_session_title(line);
        }
        if preview.is_empty() {
            if let Some(text) = parse_dsh_user_preview(line) {
                preview = text;
            }
        }
        scanned < PREVIEW_MAX_LINES && (preview.is_empty() || title.is_none())
    });
    (preview, title, None)
}

fn list_dsh_disk_sessions_blocking(project_path: &str) -> Vec<NativeCliDiskSessionItem> {
    let Some(root) = dsh_sessions_root() else {
        return Vec::new();
    };
    let dir = root.join(encoded_dsh_project_dir(project_path));
    if !dir.is_dir() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out: Vec<NativeCliDiskSessionItem> = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        if out.len() >= NATIVE_MAX_RESULTS {
            break;
        }
        let session_dir = entry.path();
        if !session_dir.is_dir() {
            continue;
        }
        let session_id = entry.file_name().to_string_lossy().to_string();
        if !is_safe_native_session_id(&session_id) {
            continue;
        }
        let Some(jsonl) = dsh_session_jsonl_path(&session_dir) else {
            continue;
        };
        let (preview, title, model_hint) = scan_dsh_head(&jsonl);
        out.push(NativeCliDiskSessionItem {
            engine: NativeEngine::DeepSeek.kind().to_string(),
            session_id,
            updated_at_ms: file_mtime_ms(&jsonl),
            preview,
            model_hint,
            title,
        });
    }
    out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
    out
}

/// Cursor editor exports live transcripts separately from ACP / Wise runs.
fn cursor_project_transcripts_root(project_path: &str) -> Option<PathBuf> {
    let project = fs::canonicalize(project_path).ok()?;
    let encoded = project
        .to_string_lossy()
        .trim_start_matches('/')
        .replace(['/', '\\', ':'], "-");
    Some(
        home_dir()?
            .join(".cursor/projects")
            .join(encoded)
            .join("agent-transcripts"),
    )
}

fn cursor_project_transcript_path(root: &Path, id: &str) -> Option<PathBuf> {
    if !is_safe_native_session_id(id) {
        return None;
    }
    // Current nested layout and older flat JSONL exports. Never import subagents.
    [
        root.join(id).join(format!("{id}.jsonl")),
        root.join(format!("{id}.jsonl")),
    ]
    .into_iter()
    .find(|path| path.is_file())
}

fn cursor_editor_preview(path: &Path) -> String {
    let Ok(file) = fs::File::open(path) else {
        return String::new();
    };
    for line in BufReader::new(file.take(PREVIEW_MAX_BYTES as u64))
        .lines()
        .take(PREVIEW_MAX_LINES)
        .map_while(Result::ok)
    {
        let Ok(row) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if row.get("role").and_then(|v| v.as_str()) != Some("user") {
            continue;
        }
        let Some(content) = row.pointer("/message/content") else {
            continue;
        };
        let text = if let Some(text) = content.as_str() {
            text.to_string()
        } else {
            content
                .as_array()
                .map(|blocks| {
                    blocks
                        .iter()
                        .filter_map(|b| b.get("text").and_then(|v| v.as_str()))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default()
        };
        let preview = text
            .split_once("<user_query>")
            .and_then(|(_, rest)| rest.split_once("</user_query>"))
            .map(|(query, _)| query)
            .unwrap_or(&text)
            .trim();
        if !preview.is_empty() {
            return preview.to_string();
        }
    }
    String::new()
}

fn list_cursor_editor_sessions_in_root(root: &Path) -> Vec<NativeCliDiskSessionItem> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    // 先按 mtime 排序去重，再逐个读盘抽 preview，满 NATIVE_MAX_RESULTS 立即停止，
    // 避免目录里有数百个历史会话文件时全部打开解析。
    let mut candidates: Vec<(String, PathBuf, i64)> = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let id = if path.is_dir() {
            path.file_name()
        } else if path.extension().and_then(|v| v.to_str()) == Some("jsonl") {
            path.file_stem()
        } else {
            None
        };
        let Some(id) = id.and_then(|v| v.to_str()) else {
            continue;
        };
        let Some(transcript_path) = cursor_project_transcript_path(root, id) else {
            continue;
        };
        let mtime = file_mtime_ms(&transcript_path);
        candidates.push((id.to_string(), transcript_path, mtime));
    }
    candidates.sort_by(|a, b| b.2.cmp(&a.2));
    let mut seen_ids = std::collections::HashSet::with_capacity(candidates.len());
    let mut out = Vec::with_capacity(NATIVE_MAX_RESULTS.min(candidates.len()));
    for (id, path, updated_at_ms) in candidates {
        if !seen_ids.insert(id.clone()) {
            continue;
        }
        let preview = cursor_editor_preview(&path);
        // Failed startup exports can contain only turn_ended; they have no conversation to show.
        if preview.is_empty() {
            continue;
        }
        out.push(NativeCliDiskSessionItem {
            engine: "cursor".to_string(),
            session_id: id,
            updated_at_ms,
            preview,
            model_hint: None,
            title: None,
        });
        if out.len() >= NATIVE_MAX_RESULTS {
            break;
        }
    }
    out
}

fn read_cursor_editor_transcript(path: &Path, tail: Option<usize>) -> Vec<String> {
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    let timestamp = file_mtime_ms(path);
    let mapped = BufReader::new(file.take(TRANSCRIPT_MAX_BYTES as u64))
        .lines()
        .take(TRANSCRIPT_MAX_LINES)
        .map_while(Result::ok)
        .enumerate()
        .filter_map(|(index, line)| {
            let mut row: serde_json::Value = serde_json::from_str(&line).ok()?;
            row.get("message")?.as_object()?;
            let role = row.get("role")?.as_str()?.to_string();
            if role != "user" && role != "assistant" {
                return None;
            }
            row["type"] = serde_json::json!(role);
            row["message"]["role"] = serde_json::json!(role);
            // Exports omit message timestamps; use disk activity, never hydration time.
            if row.get("timestamp").is_none() {
                row["timestamp"] = serde_json::json!(timestamp);
            }
            if let Some(blocks) = row["message"]["content"].as_array_mut() {
                for (block_index, block) in blocks.iter_mut().enumerate() {
                    if block.get("type").and_then(|v| v.as_str()) == Some("tool_use")
                        && block.get("id").is_none()
                    {
                        block["id"] = serde_json::json!(format!("cursor-{index}-{block_index}"));
                    }
                }
            }
            Some(row.to_string())
        });
    let mut rows = VecDeque::new();
    for row in mapped {
        push_transcript_line(&mut rows, row, tail);
    }
    rows.into()
}

/// Cursor ACP：扫 `~/.cursor/acp-sessions/*/meta.json`，按 cwd 匹配仓库。
fn list_cursor_acp_disk_sessions_blocking(project_path: &str) -> Vec<NativeCliDiskSessionItem> {
    let mut sessions = cursor_acp_sessions_root()
        .map(|root| list_cursor_acp_disk_sessions_in_root(&root, project_path))
        .unwrap_or_default();
    if let Some(root) = cursor_project_transcripts_root(project_path) {
        for row in list_cursor_editor_sessions_in_root(&root) {
            if let Some(existing) = sessions.iter_mut().find(|s| s.session_id == row.session_id) {
                *existing = row;
            } else {
                sessions.push(row);
            }
        }
    }
    sessions.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
    sessions.truncate(NATIVE_MAX_RESULTS);
    sessions
}

fn list_cursor_acp_disk_sessions_in_root(
    root: &Path,
    project_path: &str,
) -> Vec<NativeCliDiskSessionItem> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out: Vec<NativeCliDiskSessionItem> = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let session_dir = entry.path();
        if !session_dir.is_dir() {
            continue;
        }
        let session_id = entry.file_name().to_string_lossy().to_string();
        if !is_safe_native_session_id(&session_id) {
            continue;
        }
        let meta_path = session_dir.join("meta.json");
        if !meta_path.is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&meta_path) else {
            continue;
        };
        let Ok(meta) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let cwd = meta
            .get("cwd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if !path_matches_project(cwd, project_path) {
            continue;
        }
        let title = meta
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let preview = title.clone().unwrap_or_default();
        out.push(NativeCliDiskSessionItem {
            engine: NativeEngine::Cursor.kind().to_string(),
            session_id,
            updated_at_ms: file_mtime_ms(&meta_path),
            preview,
            model_hint: None,
            title,
        });
    }
    out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
    out.truncate(NATIVE_MAX_RESULTS);
    out
}

fn list_blocking(
    engine: NativeEngine,
    project_path: String,
) -> Result<Vec<NativeCliDiskSessionItem>, String> {
    let project = project_path.trim();
    if project.is_empty() {
        return Err("projectPath 不能为空".to_string());
    }
    Ok(match engine {
        NativeEngine::Codex => list_codex_disk_sessions_blocking(project),
        NativeEngine::DeepSeek => list_dsh_disk_sessions_blocking(project),
        NativeEngine::Cursor => list_cursor_acp_disk_sessions_blocking(project),
    })
}

/// 找出某个 Codex 会话的全部 rollout 文件（续写会产生多个文件），按时间升序。
fn codex_rollout_files_for_session(session_id: &str) -> Vec<PathBuf> {
    let Some(root) = codex_sessions_root() else {
        return Vec::new();
    };
    collect_codex_session_rollouts(&root, session_id, false, |path| {
        let mtime = file_mtime_ms(path);
        let first_line = read_first_line(path).ok_or(())?;
        Ok((first_line, mtime, path.to_path_buf()))
    })
    .unwrap_or_default()
}

/// Share selection with the loader: traversal order, eight header-validated matches,
/// then stable timestamp/mtime ordering. Only the probe treats I/O errors as uncertain.
fn collect_codex_session_rollouts<T>(
    root: &Path,
    session_id: &str,
    strict: bool,
    mut inspect: impl FnMut(&Path) -> Result<(String, i64, T), ()>,
) -> Result<Vec<T>, ()> {
    let mut found = Vec::new();
    for entry in walkdir::WalkDir::new(root).follow_links(false) {
        if found.len() >= 8 {
            break;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) if strict => return Err(()),
            Err(_) => continue,
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if !(name.starts_with("rollout-") && name.ends_with(".jsonl")) {
            continue;
        }
        if !name.contains(session_id) {
            continue;
        }
        let (first_line, mtime, value) = match inspect(path) {
            Ok(value) => value,
            Err(()) if strict => return Err(()),
            Err(()) => continue,
        };
        // 二次校验：文件名带 id 但 session_meta 可能指向别的会话（fork/续写后缀）。
        let Some(meta) = parse_codex_rollout_meta(&first_line) else {
            continue;
        };
        if meta.session_id != session_id {
            continue;
        }
        found.push((meta.timestamp.unwrap_or_default(), mtime, value));
    }
    found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    Ok(found.into_iter().map(|(_, _, value)| value).collect())
}

fn read_codex_transcript(session_id: &str, tail: Option<usize>) -> Vec<String> {
    read_codex_transcript_files(codex_rollout_files_for_session(session_id), tail)
}

fn read_codex_transcript_files(paths: Vec<PathBuf>, tail: Option<usize>) -> Vec<String> {
    let limit = tail.filter(|count| *count > 0);
    if let Some(limit) = limit {
        let mut out = VecDeque::new();
        for path in paths.iter().rev() {
            let Ok(file) = fs::File::open(path) else { continue };
            let before = file.metadata().ok().map(|meta| (meta.len(), meta.modified().ok()));
            // The existing forward reader stops at the first invalid UTF-8 line.
            // Validate first and fall back to that reader for damaged files.
            let mut reader = BufReader::new(file);
            let mut buffer = Vec::new();
            loop {
                buffer.clear();
                match reader.read_until(b'\n', &mut buffer) {
                    Ok(0) => break,
                    Ok(_) if std::str::from_utf8(&buffer).is_ok() => {},
                    _ => return read_codex_transcript_files_forward(&paths, Some(limit)),
                }
            }
            let mut file = reader.into_inner();
            let lines = match crate::codex_rpc_disk::read_mapped_tail(&mut file, limit - out.len(), map_codex_rollout_line) {
                Ok(lines) => lines,
                Err(_) => return read_codex_transcript_files_forward(&paths, Some(limit)),
            };
            let after = file.metadata().ok().map(|meta| (meta.len(), meta.modified().ok()));
            if before.is_none() || before != after {
                return read_codex_transcript_files_forward(&paths, Some(limit));
            }
            for line in lines.into_iter().rev() { out.push_front(line); }
            if out.len() == limit { break; }
        }
        return out.into_iter().collect();
    }
    read_codex_transcript_files_forward(&paths, None)
}

fn read_codex_transcript_files_forward(paths: &[PathBuf], limit: Option<usize>) -> Vec<String> {
    let mut out: VecDeque<String> = VecDeque::new();
    for path in paths {
        let Ok(file) = fs::File::open(&path) else {
            continue;
        };
        for line in BufReader::new(file).lines() {
            let Ok(line) = line else { break };
            // 完整历史不能在前 20,000 行提前停止，否则长线程尾部与历史分页都会缺失。
            for mapped in map_codex_rollout_line(&line) {
                push_transcript_line(&mut out, mapped, limit);
            }
        }
    }
    out.into_iter().collect()
}

fn read_dsh_transcript(project_path: &str, session_id: &str, tail: Option<usize>) -> Vec<String> {
    if !is_safe_native_session_id(session_id) {
        return Vec::new();
    }
    let Some(root) = dsh_sessions_root() else {
        return Vec::new();
    };
    let dir = root
        .join(encoded_dsh_project_dir(project_path))
        .join(session_id);
    let Some(jsonl) = dsh_session_jsonl_path(&dir) else {
        // 编码目录可能因符号链接差异不匹配：在 sessions 根下按会话目录名兜底查找。
        let Ok(entries) = fs::read_dir(&root) else {
            return Vec::new();
        };
        let mut fallback: Option<PathBuf> = None;
        for entry in entries.filter_map(Result::ok) {
            let candidate = entry.path().join(session_id);
            if candidate.is_dir() {
                if let Some(jsonl) = dsh_session_jsonl_path(&candidate) {
                    fallback = Some(jsonl);
                    break;
                }
            }
        }
        let Some(jsonl) = fallback else {
            return Vec::new();
        };
        return map_dsh_lines(&jsonl, tail);
    };
    map_dsh_lines(&jsonl, tail)
}

/// Cursor 转录：先读编辑器导出，再回读 Wise `cursor-runs` 中绑定该 agent id 的 jsonl；
/// 否则只返回 `cursor_agent` 绑定行，保证续接可用（ACP store.db 不直接可读）。
fn read_cursor_acp_transcript(project_path: &str, agent_id: &str, tail: Option<usize>) -> Vec<String> {
    if !is_safe_native_session_id(agent_id) {
        return Vec::new();
    }
    if let Some(path) = cursor_project_transcripts_root(project_path)
        .and_then(|root| cursor_project_transcript_path(&root, agent_id))
    {
        let lines = read_cursor_editor_transcript(&path, tail);
        if !lines.is_empty() {
            return lines;
        }
    }
    if let Some(tab_id) = find_cursor_tab_id_for_agent(project_path, agent_id) {
        if let Ok(lines) = load_cursor_session_jsonl(project_path, &tab_id, tail) {
            if !lines.is_empty() {
                return lines;
            }
        }
    }
    vec![serde_json::json!({
        "type": "cursor_agent",
        "agentId": agent_id,
    })
    .to_string()]
}

fn map_dsh_lines(path: &Path, tail: Option<usize>) -> Vec<String> {
    let mut rows = VecDeque::new();
    // 上限按已映射的总行数计算，不能使用尾页队列长度。
    let mut mapped = 0;
    visit_dsh_lines(path, TRANSCRIPT_MAX_BYTES, |line| {
        for row in map_dsh_session_line(line) {
            mapped += 1;
            push_transcript_line(&mut rows, row, tail);
        }
        mapped < TRANSCRIPT_MAX_LINES
    });
    rows.into()
}

fn push_transcript_line(rows: &mut VecDeque<String>, row: String, tail: Option<usize>) {
    if tail.is_some_and(|limit| limit > 0 && rows.len() == limit) {
        rows.pop_front();
    }
    rows.push_back(row);
}

/// Ordered fallback candidates; a revision is only a hint, never transcript data.
#[derive(Debug, Deserialize)]
pub(crate) struct DiskTranscriptRevisionCandidate {
    source: String,
    key: String,
}

fn validate_revision_request(
    project: &str,
    candidates: &mut [DiskTranscriptRevisionCandidate],
) -> Result<(), String> {
    if project.is_empty() || project.contains('\0') || !Path::new(project).is_absolute() {
        return Err("projectPath 必须是有效的绝对路径".to_string());
    }
    for candidate in candidates {
        let key = candidate.key.trim();
        let valid = match candidate.source.as_str() {
            "native_codex" => is_safe_native_session_id(key),
            "codex_rpc" | "cursor" => {
                (8..=128).contains(&key.len())
                    && key
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            }
            // Unsupported sources are never used to build a filesystem path.
            _ => continue,
        };
        if !valid {
            return Err("转录候选 key 含非法字符".to_string());
        }
        candidate.key = key.to_string();
    }
    Ok(())
}

/// Hash only length-delimited metadata, never transcript contents. Raw OS path
/// bytes avoid collisions between distinct non-UTF-8 rollout paths.
fn revision_token(parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    format!("disk-v1:{:x}", hash.finalize())
}

fn time_nanos(time: std::time::SystemTime) -> i128 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_nanos() as i128,
        Err(error) => -(error.duration().as_nanos() as i128),
    }
}

fn file_metadata_revision(path: &Path, metadata: &fs::Metadata) -> Option<String> {
    if !metadata.is_file() {
        return None;
    }
    let modified = time_nanos(metadata.modified().ok()?);
    let created = match metadata.created() {
        Ok(time) => Some(time_nanos(time)),
        // Unix inode/device/ctime still identify replacements without birth time.
        Err(error) if cfg!(unix) && error.kind() == std::io::ErrorKind::Unsupported => None,
        Err(_) => return None,
    };
    let common = format!("{}:{modified}:{created:?}", metadata.len());
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{}:{}:{}:{}:{}",
            metadata.ctime(),
            metadata.ctime_nsec(),
            metadata.dev(),
            metadata.ino(),
            metadata.mode()
        )
    };
    #[cfg(not(unix))]
    let identity = format!("{}", metadata.permissions().readonly());
    Some(revision_token(&[
        b"file",
        path.as_os_str().as_encoded_bytes(),
        common.as_bytes(),
        identity.as_bytes(),
    ]))
}

fn direct_transcript_revision(path: &Path) -> Option<String> {
    // Opening (rather than just stat-ing) verifies the loader can read the file.
    match fs::File::open(path) {
        Ok(file) => file_metadata_revision(path, &file.metadata().ok()?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(revision_token(&[
            b"absent",
            path.as_os_str().as_encoded_bytes(),
        ])),
        Err(_) => None,
    }
}

fn codex_revision_head(path: &Path) -> Result<(String, i64, String), ()> {
    let file = fs::File::open(path).map_err(|_| ())?;
    let metadata = file.metadata().map_err(|_| ())?;
    let revision = file_metadata_revision(path, &metadata).ok_or(())?;
    // Match the loader's millisecond ordering, but fingerprint nanosecond changes.
    let mtime = metadata
        .modified()
        .map_err(|_| ())?
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    let mut first_line = String::new();
    BufReader::new(file.take(PREVIEW_MAX_BYTES as u64 + 1))
        .read_line(&mut first_line)
        .map_err(|_| ())?;
    if first_line.len() > PREVIEW_MAX_BYTES {
        return Err(());
    }
    // Reopen to catch replacement/removal as well as changes during header reading.
    if direct_transcript_revision(path).as_ref() != Some(&revision) {
        return Err(());
    }
    Ok((first_line, mtime, revision))
}

fn native_codex_revision(root: &Path, session_id: &str) -> Option<String> {
    if !fs::metadata(root).ok()?.is_dir() {
        return None;
    }
    // Never cache discovery: an external CLI may create another matching rollout.
    // Do not apply list-only cwd/source/originator filters absent from the loader.
    let revisions =
        collect_codex_session_rollouts(root, session_id, true, codex_revision_head).ok()?;
    Some(revision_token(&[
        b"native_codex",
        root.as_os_str().as_encoded_bytes(),
        session_id.as_bytes(),
        revisions.join(",").as_bytes(),
    ]))
}

fn disk_transcript_revision_blocking(
    project: &str,
    candidate: &DiskTranscriptRevisionCandidate,
) -> Option<String> {
    match candidate.source.as_str() {
        "native_codex" => {
            native_codex_revision(&home_dir()?.join(".codex/sessions"), &candidate.key)
        }
        "codex_rpc" => direct_transcript_revision(
            &crate::codex_rpc_disk::codex_rpc_session_jsonl_path(project, &candidate.key).ok()?,
        ),
        "cursor" => direct_transcript_revision(
            &crate::cursor_disk::cursor_session_jsonl_path(project, &candidate.key).ok()?,
        ),
        _ => None,
    }
}

/// Callers must compare only the prefix through the source actually loaded; any
/// None in that prefix means use the existing loader. No source is removed here.
#[tauri::command]
pub(crate) async fn get_disk_transcript_revisions(
    project_path: String,
    mut candidates: Vec<DiskTranscriptRevisionCandidate>,
) -> Result<Vec<Option<String>>, String> {
    let project = project_path.trim().to_string();
    validate_revision_request(&project, &mut candidates)?;
    tokio::task::spawn_blocking(move || {
        if !fs::metadata(&project)
            .map(|meta| meta.is_dir())
            .unwrap_or(false)
        {
            return vec![None; candidates.len()];
        }
        candidates
            .iter()
            .map(|candidate| disk_transcript_revision_blocking(&project, candidate))
            .collect()
    })
    .await
    .map_err(|e| format!("get_disk_transcript_revisions 任务异常: {e}"))
}

#[tauri::command]
pub(crate) async fn list_native_cli_disk_sessions(
    engine: String,
    project_path: String,
) -> Result<Vec<NativeCliDiskSessionItem>, String> {
    let engine = NativeEngine::parse(&engine)?;
    tokio::task::spawn_blocking(move || list_blocking(engine, project_path))
        .await
        .map_err(|e| format!("list_native_cli_disk_sessions 任务异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn load_native_cli_session_transcript(
    engine: String,
    project_path: String,
    session_id: String,
    tail_lines: Option<usize>,
    raw_for_analysis: Option<bool>,
) -> Result<Vec<String>, String> {
    let engine = NativeEngine::parse(&engine)?;
    let session_id = session_id.trim().to_string();
    if !is_safe_native_session_id(&session_id) {
        return Err("sessionId 含非法字符".to_string());
    }
    let project = project_path.trim().to_string();
    if project.is_empty() {
        return Err("projectPath 不能为空".to_string());
    }
    tokio::task::spawn_blocking(move || {
        let lines = match engine {
            NativeEngine::Codex if raw_for_analysis.unwrap_or(false) => {
                let mut rows = VecDeque::new();
                for path in codex_rollout_files_for_session(&session_id) {
                    let file = fs::File::open(path).map_err(|e| format!("读取原始 Codex 日志失败: {e}"))?;
                    for line in BufReader::new(file).lines() {
                        let row = line.map_err(|e| format!("读取原始 Codex 日志失败: {e}"))?;
                        push_transcript_line(&mut rows, row, tail_lines);
                    }
                }
                rows.into()
            }
            NativeEngine::Codex => read_codex_transcript(&session_id, tail_lines),
            NativeEngine::DeepSeek => read_dsh_transcript(&project, &session_id, tail_lines),
            NativeEngine::Cursor => read_cursor_acp_transcript(&project, &session_id, tail_lines),
        };
        Ok(lines)
    })
    .await
    .map_err(|e| format!("load_native_cli_session_transcript 任务异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn revision_candidate(source: &str, key: &str) -> DiskTranscriptRevisionCandidate {
        DiskTranscriptRevisionCandidate {
            source: source.into(),
            key: key.into(),
        }
    }

    fn set_revision_mtime(path: &Path, nanos: u64) {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(UNIX_EPOCH + std::time::Duration::from_nanos(nanos))
            .unwrap();
    }

    fn write_revision_rollout(path: &Path, session: &str, timestamp: &str) {
        let header = serde_json::json!({"type":"session_meta", "payload": {
            "id": session, "timestamp": timestamp, "cwd": "/other-project",
            "source": "exec", "originator": "wise"
        }});
        // Invalid body UTF-8 must not affect a metadata/first-line-only probe.
        let mut bytes = format!("{header}\n").into_bytes();
        bytes.extend_from_slice(b"\xffbody\n");
        fs::write(path, bytes).unwrap();
    }

    fn revision_loader_paths(root: &Path, session: &str) -> Vec<PathBuf> {
        collect_codex_session_rollouts(root, session, false, |path| {
            let mtime = file_mtime_ms(path);
            Ok((read_first_line(path).ok_or(())?, mtime, path.to_path_buf()))
        })
        .unwrap()
    }

    fn expected_native_revision(root: &Path, session: &str, paths: &[PathBuf]) -> Option<String> {
        let revisions: Option<Vec<_>> = paths
            .iter()
            .map(|path| direct_transcript_revision(path))
            .collect();
        Some(revision_token(&[
            b"native_codex",
            root.as_os_str().as_encoded_bytes(),
            session.as_bytes(),
            revisions?.join(",").as_bytes(),
        ]))
    }

    #[test]
    fn disk_revision_tracks_append_truncate_rewrite_and_replacement() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        fs::write(&path, b"first\n").unwrap();
        let first = direct_transcript_revision(&path).unwrap();
        assert_eq!(direct_transcript_revision(&path).as_ref(), Some(&first));
        fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"second\n")
            .unwrap();
        let appended = direct_transcript_revision(&path).unwrap();
        assert_ne!(first, appended);
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(6)
            .unwrap();
        let truncated = direct_transcript_revision(&path).unwrap();
        assert_ne!(appended, truncated);
        fs::write(&path, b"other\n").unwrap();
        set_revision_mtime(&path, 1_700_000_000_000_000_100);
        let rewritten = direct_transcript_revision(&path).unwrap();
        assert_ne!(truncated, rewritten);
        let mtime_ms = file_mtime_ms(&path);
        set_revision_mtime(&path, 1_700_000_000_000_000_200);
        assert_eq!(file_mtime_ms(&path), mtime_ms);
        let nanos_changed = direct_transcript_revision(&path).unwrap();
        assert_ne!(rewritten, nanos_changed);
        let replacement = dir.path().join("replacement.jsonl");
        fs::write(&replacement, b"again\n").unwrap();
        set_revision_mtime(&replacement, 1_700_000_000_000_000_200);
        fs::rename(&replacement, &path).unwrap();
        let replaced = direct_transcript_revision(&path).unwrap();
        assert_ne!(nanos_changed, replaced);
        assert_eq!(direct_transcript_revision(&path), Some(replaced));
    }

    #[cfg(unix)]
    #[test]
    fn disk_revision_detects_same_size_rewrite_with_restored_mtime_and_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        fs::write(&path, b"before\n").unwrap();
        set_revision_mtime(&path, 1_700_000_000_000_000_100);
        let before = direct_transcript_revision(&path).unwrap();
        fs::write(&path, b"after!\n").unwrap();
        set_revision_mtime(&path, 1_700_000_000_000_000_100);
        let after = direct_transcript_revision(&path).unwrap();
        assert_ne!(
            before, after,
            "ctime must detect a rewrite with unchanged size/mtime"
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
        assert_ne!(direct_transcript_revision(&path), Some(after));
    }

    #[test]
    fn disk_revision_missing_present_missing_and_path_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/session.jsonl");
        let absent = direct_transcript_revision(&path).unwrap();
        assert_eq!(direct_transcript_revision(&path), Some(absent.clone()));
        assert_ne!(
            direct_transcript_revision(&dir.path().join("another.jsonl")),
            Some(absent.clone())
        );
        fs::create_dir(path.parent().unwrap()).unwrap();
        fs::write(&path, b"body\n").unwrap();
        let present = direct_transcript_revision(&path).unwrap();
        assert_ne!(present, absent);
        let alias = dir.path().join("alias.jsonl");
        fs::hard_link(&path, &alias).unwrap();
        assert_ne!(
            direct_transcript_revision(&path),
            direct_transcript_revision(&alias)
        );
        fs::remove_file(&path).unwrap();
        assert_eq!(direct_transcript_revision(&path), Some(absent));
    }

    #[test]
    fn disk_revision_native_discovers_paths_and_preserves_timestamp_mtime_order() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let id = "session-12345678";
        let empty = native_codex_revision(root, id).unwrap();
        assert_eq!(native_codex_revision(root, id), Some(empty.clone()));
        let late = root.join(format!("rollout-late-{id}.jsonl"));
        let early = root.join(format!("new/day/rollout-early-{id}.jsonl"));
        write_revision_rollout(&late, id, "2026-01-02");
        set_revision_mtime(&late, 1_000_000_000);
        let one = native_codex_revision(root, id).unwrap();
        assert_ne!(empty, one);
        fs::create_dir_all(early.parent().unwrap()).unwrap();
        write_revision_rollout(&early, id, "2026-01-01");
        set_revision_mtime(&early, 2_000_000_000);
        let paths = vec![early.clone(), late.clone()];
        assert_eq!(revision_loader_paths(root, id), paths);
        let two = native_codex_revision(root, id).unwrap();
        assert_ne!(one, two);
        assert_eq!(
            Some(two.clone()),
            expected_native_revision(root, id, &paths)
        );
        assert_eq!(native_codex_revision(root, id), Some(two.clone()));

        write_revision_rollout(&early, id, "2026-01-03");
        let reversed = vec![late.clone(), early.clone()];
        assert_eq!(revision_loader_paths(root, id), reversed);
        assert_ne!(native_codex_revision(root, id), Some(two));
        assert_eq!(
            native_codex_revision(root, id),
            expected_native_revision(root, id, &reversed)
        );
        write_revision_rollout(&early, id, "2026-01-02");
        set_revision_mtime(&early, 2_000_000_000);
        assert_eq!(revision_loader_paths(root, id), reversed);
        let before_mtime = native_codex_revision(root, id);
        set_revision_mtime(&early, 500_000_000);
        assert_eq!(revision_loader_paths(root, id), paths);
        assert_ne!(native_codex_revision(root, id), before_mtime);
        assert_eq!(
            native_codex_revision(root, id),
            expected_native_revision(root, id, &paths)
        );

        let before_rename = native_codex_revision(root, id);
        let renamed = root.join(format!("rollout-renamed-{id}.jsonl"));
        fs::rename(&early, &renamed).unwrap();
        assert_ne!(native_codex_revision(root, id), before_rename);
        fs::remove_file(&renamed).unwrap();
        assert_eq!(revision_loader_paths(root, id), vec![late]);
    }

    #[test]
    fn disk_revision_native_validates_headers_and_caps_first_eight_matches() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let id = "session-12345678";
        let wrong = root.join(format!("rollout-wrong-{id}.jsonl"));
        let invalid = root.join(format!("rollout-invalid-{id}.jsonl"));
        write_revision_rollout(&wrong, "other-session", "2025");
        fs::write(&invalid, b"not session_meta\n").unwrap();
        // A correct header alone is insufficient: name and extension must match too.
        write_revision_rollout(&root.join("rollout-other.jsonl"), id, "2025");
        write_revision_rollout(&root.join(format!("rollout-{id}.txt")), id, "2025");
        assert!(revision_loader_paths(root, id).is_empty());
        let mut valid = Vec::new();
        for index in 0..10 {
            let path = root.join(format!("rollout-{index}-{id}.jsonl"));
            write_revision_rollout(&path, id, "2026");
            set_revision_mtime(&path, 1_000_000_000);
            valid.push(path);
        }
        // Equal sort keys retain discovery order, not lexical filename order.
        let discovery: Vec<_> = walkdir::WalkDir::new(root)
            .into_iter()
            .map(Result::unwrap)
            .map(|entry| entry.into_path())
            .filter(|path| valid.contains(path))
            .collect();
        let expected = discovery[..8].to_vec();
        assert_eq!(revision_loader_paths(root, id), expected);
        let before = native_codex_revision(root, id).unwrap();
        assert_eq!(
            Some(before.clone()),
            expected_native_revision(root, id, &expected)
        );
        // The ninth match must remain outside the cap even with an earlier timestamp.
        write_revision_rollout(&discovery[8], id, "2020");
        assert_eq!(native_codex_revision(root, id), Some(before.clone()));
        // A filename hit whose header stops matching must be replaced by the next match.
        write_revision_rollout(&expected[0], "other-session", "2026");
        let selected = revision_loader_paths(root, id);
        assert_eq!(selected.len(), 8);
        assert!(!selected.contains(&expected[0]));
        assert!(selected.contains(&discovery[8]));
        assert_ne!(native_codex_revision(root, id), Some(before));
        assert_eq!(
            native_codex_revision(root, id),
            expected_native_revision(root, id, &selected)
        );
    }

    #[test]
    fn disk_revision_uncertain_io_never_becomes_absence() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(direct_transcript_revision(root), None);
        assert_eq!(
            native_codex_revision(&root.join("missing"), "session-12345678"),
            None
        );
        let path = root.join("rollout-session-12345678.jsonl");
        fs::write(&path, b"\xffinvalid header\n").unwrap();
        assert_eq!(native_codex_revision(root, "session-12345678"), None);
        assert!(revision_loader_paths(root, "session-12345678").is_empty());
        assert_eq!(
            direct_transcript_revision(&path.join("not-a-directory")),
            None
        );
        fs::write(&path, vec![b'x'; PREVIEW_MAX_BYTES + 1]).unwrap();
        assert_eq!(native_codex_revision(root, "session-12345678"), None);
        // Exercise the strict traversal policy without relying on OS permissions.
        assert!(collect_codex_session_rollouts::<()>(
            &root.join("missing"),
            "session-12345678",
            true,
            |_| unreachable!()
        )
        .is_err());
        assert!(collect_codex_session_rollouts::<()>(
            &root.join("missing"),
            "session-12345678",
            false,
            |_| unreachable!()
        )
        .unwrap()
        .is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn disk_revision_unreadable_files_and_traversal_errors_are_uncertain() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let path = root.join("rollout-session-12345678.jsonl");
        write_revision_rollout(&path, "session-12345678", "2026");
        fs::set_permissions(&path, fs::Permissions::from_mode(0)).unwrap();
        // Privileged runners can still open mode-000 files; readability is what matters.
        if fs::File::open(&path).is_err() {
            assert_eq!(direct_transcript_revision(&path), None);
            assert_eq!(native_codex_revision(root, "session-12345678"), None);
        }
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let blocked = root.join("blocked");
        fs::create_dir(&blocked).unwrap();
        fs::set_permissions(&blocked, fs::Permissions::from_mode(0)).unwrap();
        if fs::read_dir(&blocked).is_err() {
            assert_eq!(native_codex_revision(root, "session-12345678"), None);
        }
        fs::set_permissions(&blocked, fs::Permissions::from_mode(0o700)).unwrap();
        let loop_path = root.join("loop.jsonl");
        symlink(&loop_path, &loop_path).unwrap();
        assert_eq!(direct_transcript_revision(&loop_path), None);
    }

    #[tokio::test]
    async fn disk_revision_ipc_validates_and_preserves_candidate_positions() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().to_str().unwrap();
        for invalid_project in ["", "relative/path", "/nul\0path"] {
            assert!(
                get_disk_transcript_revisions(invalid_project.into(), vec![])
                    .await
                    .is_err()
            );
        }
        for source in ["native_codex", "codex_rpc", "cursor"] {
            for key in [
                "",
                "short",
                "../../escape",
                "abcdefgh/../escape",
                "abcdefgh\\escape",
            ] {
                assert!(get_disk_transcript_revisions(
                    project.into(),
                    vec![revision_candidate(source, key)]
                )
                .await
                .is_err());
            }
        }
        let mut native = vec![revision_candidate("native_codex", " session.with.dots ")];
        validate_revision_request(project, &mut native).unwrap();
        assert_eq!(native[0].key, "session.with.dots");
        assert!(validate_revision_request(
            project,
            &mut [revision_candidate("cursor", "session.with.dots")]
        )
        .is_err());
        let unsupported = ["unknown", "claude", "native_deepseek", "native_cursor"];
        let result = get_disk_transcript_revisions(
            project.into(),
            unsupported
                .iter()
                .map(|source| revision_candidate(source, "../../never-resolved"))
                .collect(),
        )
        .await
        .unwrap();
        assert_eq!(result, vec![None; unsupported.len()]);
        let key = uuid::Uuid::new_v4().to_string();
        let batch = || {
            vec![
                revision_candidate("codex_rpc", &key),
                revision_candidate("claude", &key),
                revision_candidate("cursor", &key),
                revision_candidate("codex_rpc", &key),
            ]
        };
        let revisions = get_disk_transcript_revisions(project.into(), batch())
            .await
            .unwrap();
        assert_eq!(revisions.len(), 4);
        assert!(revisions[0].is_some());
        assert!(revisions[1].is_none());
        assert!(revisions[2].is_some());
        assert_eq!(revisions[0], revisions[3]);
        assert_ne!(revisions[0], revisions[2]);
        assert_eq!(
            get_disk_transcript_revisions(project.into(), batch())
                .await
                .unwrap(),
            revisions
        );
        assert_eq!(
            get_disk_transcript_revisions(
                dir.path().join("missing-project").to_str().unwrap().into(),
                batch(),
            )
            .await
            .unwrap(),
            vec![None; 4]
        );
        assert!(get_disk_transcript_revisions(project.into(), vec![])
            .await
            .unwrap()
            .is_empty());
    }

    #[test]
    fn codex_transcript_reads_past_legacy_line_limit_and_bounds_tail() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!("wise-long-rollout-{}.jsonl", uuid::Uuid::new_v4()));
        let mut file = fs::File::create(&path).unwrap();
        for index in 0..20_010 {
            writeln!(file, "{}", serde_json::json!({
                "timestamp": "2026-10-17T10:00:00Z", "type": "event_msg",
                "payload": { "type": "user_message", "message": format!("turn-{index}") }
            })).unwrap();
        }
        drop(file);
        let full = read_codex_transcript_files(vec![path.clone()], None);
        assert_eq!(full.len(), 20_010);
        assert!(full.last().unwrap().contains("turn-20009"));
        let tail = read_codex_transcript_files(vec![path.clone()], Some(10));
        assert_eq!(tail.len(), 10);
        assert_eq!(tail, full[20_000..]);
        fs::remove_file(path).unwrap();
    }

    #[test]
    #[ignore = "manual performance comparison; timings depend on machine and filesystem"]
    fn benchmark_codex_tail_against_forward_scan() {
        use std::io::Write;
        use std::time::Instant;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout.jsonl");
        let mut file = fs::File::create(&path).unwrap();
        for index in 0..50_000 {
            writeln!(file, "{}", serde_json::json!({
                "timestamp": "2026-10-17T10:00:00Z", "type": "event_msg",
                "payload": { "type": "user_message", "message": format!("turn-{index}") }
            })).unwrap();
        }
        drop(file);
        let paths = vec![path];
        let start = Instant::now();
        let forward = read_codex_transcript_files_forward(&paths, Some(200));
        let forward_time = start.elapsed();
        let start = Instant::now();
        let tail = read_codex_transcript_files(paths, Some(200));
        let tail_time = start.elapsed();
        assert_eq!(tail, forward);
        eprintln!("50,000 records, tail 200: forward={:.3} ms, tail={:.3} ms", forward_time.as_secs_f64() * 1000.0, tail_time.as_secs_f64() * 1000.0);
    }

    #[test]
    fn codex_tail_matches_forward_across_files_sparse_rows_and_invalid_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.jsonl");
        let second = dir.path().join("second.jsonl");
        let user = |text: &str| serde_json::json!({
            "type":"event_msg", "timestamp":"2026-10-17T10:00:00Z",
            "payload":{"type":"user_message", "message":text}
        }).to_string();
        fs::write(&first, format!("{}\n{}\n", user("a"), user("b"))).unwrap();
        fs::write(&second, format!("{}\n{}\n{}\n", user("c"), "{}\n".repeat(100), user("d"))).unwrap();
        let paths = vec![first.clone(), second.clone()];
        for limit in 1..=6 {
            assert_eq!(read_codex_transcript_files(paths.clone(), Some(limit)),
                read_codex_transcript_files_forward(&paths, Some(limit)));
        }
        // Forward reading stops at the first corrupt line in each file.
        let mut corrupted = format!("{}\n", user("c")).into_bytes();
        corrupted.extend_from_slice(b"\xffbad\n");
        corrupted.extend_from_slice(format!("{}\n", user("must-not-appear")).as_bytes());
        fs::write(&second, corrupted).unwrap();
        for limit in 1..=5 {
            assert_eq!(read_codex_transcript_files(paths.clone(), Some(limit)),
                read_codex_transcript_files_forward(&paths, Some(limit)));
        }
    }

    #[test]
    fn cursor_editor_nested_and_flat_transcripts_are_listed_and_read() {
        let root =
            std::env::temp_dir().join(format!("wise-cursor-editor-{}", uuid::Uuid::new_v4()));
        let id = "cursor-editor-session";
        fs::create_dir_all(root.join(id).join("subagents")).unwrap();
        let path = root.join(id).join(format!("{id}.jsonl"));
        let user = serde_json::json!({"role":"user","message":{"content":[{"type":"text","text":"<timestamp>today</timestamp><user_query>今天的 Cursor 请求</user_query>"}]}});
        let assistant = serde_json::json!({"role":"assistant","message":{"content":[{"type":"text","text":"已处理"},{"type":"tool_use","name":"Read","input":{"path":"a.rs"}}]}});
        fs::write(
            &path,
            format!("{user}\n{assistant}\n{{\"type\":\"turn_ended\"}}\ninvalid"),
        )
        .unwrap();
        fs::write(root.join("flat-session.jsonl"), user.to_string()).unwrap();
        fs::write(root.join("failed-session.jsonl"), r#"{"type":"turn_ended","status":"error"}"#).unwrap();
        fs::write(
            root.join(id).join("subagents/child-session.jsonl"),
            user.to_string(),
        )
        .unwrap();
        let listed = list_cursor_editor_sessions_in_root(&root);
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().all(|s| s.preview == "今天的 Cursor 请求"));
        let lines = read_cursor_editor_transcript(&path, None);
        assert_eq!(read_cursor_editor_transcript(&path, Some(1)), lines[1..]);
        assert_eq!(read_cursor_editor_transcript(&path, Some(0)), lines);
        assert_eq!(lines.len(), 2);
        let user_row: serde_json::Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(user_row["type"], "user");
        assert_eq!(user_row["timestamp"], file_mtime_ms(&path));
        let assistant_row: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
        assert_eq!(assistant_row["type"], "assistant");
        assert_eq!(assistant_row["message"]["content"][1]["id"], "cursor-1-1");
        assert!(cursor_project_transcript_path(&root, "../../escape").is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn dsh_dir_encoding_matches_harness_layout() {
        assert_eq!(
            encoded_dsh_project_dir("/Users/sjl/Documents/github/wise-tui"),
            "--Users-sjl-Documents-github-wise-tui--"
        );
        assert_eq!(encoded_dsh_project_dir("/Users/sjl"), "--Users-sjl--");
        assert_eq!(
            encoded_dsh_project_dir("/tmp/dsh-probe2"),
            "--tmp-dsh-probe2--"
        );
    }

    #[test]
    fn project_path_matching_is_prefix_safe() {
        assert!(path_matches_project("/repo", "/repo"));
        assert!(path_matches_project("/repo/packages/app", "/repo"));
        assert!(!path_matches_project("/repo-2", "/repo"));
        assert!(!path_matches_project("", "/repo"));
        assert!(!path_matches_project("/repo", ""));
    }

    #[test]
    fn native_session_id_guard_blocks_traversal() {
        assert!(is_safe_native_session_id(
            "01a0daf1-ee64-7910-9a93-feea5e003c94"
        ));
        assert!(is_safe_native_session_id(
            "session-f2056067-976e-46fe-8f3b-36a05e883967"
        ));
        assert!(!is_safe_native_session_id("../../etc/passwd"));
        assert!(!is_safe_native_session_id("short"));
        assert!(!is_safe_native_session_id("has/slash-12345678"));
    }

    #[test]
    fn parses_codex_engine_argument() {
        assert_eq!(NativeEngine::parse("codex").unwrap(), NativeEngine::Codex);
        assert_eq!(
            NativeEngine::parse(" deepseek ").unwrap(),
            NativeEngine::DeepSeek
        );
        assert_eq!(NativeEngine::parse("cursor").unwrap(), NativeEngine::Cursor);
        assert!(NativeEngine::parse("claude").is_err());
    }

    #[test]
    fn zstd_roundtrip_keeps_jsonl_lines() {
        let dir = std::env::temp_dir().join(format!("wise-native-dsh-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("session.v3.jsonl.zstd");
        let payload = "{\"type\":\"session\",\"id\":\"abc\"}\n{\"type\":\"user/message\"}\n";
        {
            let file = fs::File::create(&path).expect("create");
            let mut encoder = zstd::stream::write::Encoder::new(file, 3).expect("encoder");
            use std::io::Write;
            encoder.write_all(payload.as_bytes()).expect("write");
            encoder.finish().expect("finish");
        }
        let mut lines = Vec::new();
        visit_dsh_lines(&path, 64 * 1024, |line| {
            lines.push(line.to_owned());
            true
        });
        assert_eq!(lines, payload.lines().collect::<Vec<_>>());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dsh_stream_preserves_preview_limits_and_mapped_tail() {
        let path = std::env::temp_dir().join(format!("wise-dsh-{}.zstd", uuid::Uuid::new_v4()));
        let user = r#"{"type":"user/message","data":{"source":{"kind":"user"},"content":"你好"}}"#;
        let title = r#"{"type":"session/title","data":{"title":"主题"}}"#;
        let payload = format!("{title}\r\n{user}\n{}\n{user}\ninvalid\n{{\"type\":\"session\",\"id\":\"end\"}}", "x".repeat(70_000));
        fs::write(&path, zstd::encode_all(payload.as_bytes(), 1).unwrap()).unwrap();
        let expected: Vec<_> = payload.lines().flat_map(map_dsh_session_line).collect();
        assert_eq!(expected.len(), 3);
        assert_eq!(scan_dsh_head(&path), ("你好".into(), Some("主题".into()), None));
        for limit in [None, Some(0), Some(1), Some(2), Some(100)] {
            let start = limit.filter(|n| *n > 0).map_or(0, |n| expected.len().saturating_sub(n));
            assert_eq!(map_dsh_lines(&path, limit), expected[start..]);
        }
        let mut truncated = Vec::new();
        visit_dsh_lines(&path, title.len() + 5, |line| {
            truncated.push(line.to_owned());
            true
        });
        assert_eq!(truncated, [title, &user[..3]]);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn codex_head_scan_reports_preview_and_model() {
        let dir =
            std::env::temp_dir().join(format!("wise-native-codex-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir");
        let path =
            dir.join("rollout-2026-09-26T07-41-23-019fb8a4-4a38-77c0-a390-cfd7f1b9edfc.jsonl");
        let body = [
            r#"{"timestamp":"2026-09-26T07:41:23.511Z","ordinal":0,"type":"session_meta","payload":{"session_id":"019fb8a4-4a38-77c0-a390-cfd7f1b9edfc","cwd":"/repo","source":"vscode"}}"#,
            r#"{"timestamp":"2026-09-26T07:41:24.000Z","ordinal":4,"type":"turn_context","payload":{"model":"gpt-6-astra"}}"#,
            r#"{"timestamp":"2026-09-26T07:41:25.000Z","ordinal":6,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"item-1","content":[{"type":"text","text":"帮我修一下构建"}]}}}"#,
        ]
        .join("\n");
        fs::write(&path, body).expect("write");
        let (preview, model) = scan_codex_head(&path);
        assert_eq!(preview, "帮我修一下构建");
        assert_eq!(model.as_deref(), Some("gpt-6-astra"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cursor_acp_meta_matches_cwd_and_uses_title_as_preview() {
        let root = std::env::temp_dir().join(format!(
            "wise-native-cursor-acp-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let agent_id = "9525465f-23a0-4f16-a873-07207ff85bc4";
        let session_dir = root.join(agent_id);
        fs::create_dir_all(&session_dir).expect("session dir");
        fs::write(
            session_dir.join("meta.json"),
            r#"{"schemaVersion":1,"cwd":"/Users/demo/wise-tui","title":"Git Commit Generator"}"#,
        )
        .expect("meta");
        // 其它仓库的会话不应进入当前仓库索引。
        let other_id = "0647d2ed-1c21-40e1-98de-f761c5b5972a";
        let other_dir = root.join(other_id);
        fs::create_dir_all(&other_dir).expect("other dir");
        fs::write(
            other_dir.join("meta.json"),
            r#"{"schemaVersion":1,"cwd":"/Users/demo/other","title":"Other"}"#,
        )
        .expect("other meta");

        let listed = list_cursor_acp_disk_sessions_in_root(&root, "/Users/demo/wise-tui");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].session_id, agent_id);
        assert_eq!(listed[0].preview, "Git Commit Generator");
        assert_eq!(listed[0].title.as_deref(), Some("Git Commit Generator"));
        assert_eq!(listed[0].engine, "cursor");
        let _ = fs::remove_dir_all(&root);
    }
}
