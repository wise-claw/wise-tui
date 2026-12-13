//! 扩展 Token / 代码编辑量统计：在 Claude Code JSONL 之外，合并
//! Codex（`~/.codex/sessions`）、OpenCode（`~/.local/share/opencode`）、
//! Cursor Composer（`state.vscdb` composerHeaders）。
//! Cursor IDE 本地暂无可靠 token 用量落盘，故 Cursor 仅计入代码编辑量。

use chrono::{Local, NaiveDate, TimeZone, Utc};
use rusqlite::Connection;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

const MAX_JSONL_FILES: usize = 5000;
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const READ_BUF_CAP: usize = 256 * 1024;

#[derive(Default, Clone)]
pub struct TokenDayAcc {
    pub input: u64,
    pub output: u64,
    pub cache_create: u64,
    pub cache_read: u64,
    pub cost_sum: f64,
    pub cost_entries: u64,
}

impl TokenDayAcc {
    pub fn merge(&mut self, o: &TokenDayAcc) {
        self.input += o.input;
        self.output += o.output;
        self.cache_create += o.cache_create;
        self.cache_read += o.cache_read;
        self.cost_sum += o.cost_sum;
        self.cost_entries += o.cost_entries;
    }
}

#[derive(Default, Clone)]
pub struct EditDayAcc {
    pub lines_added: u64,
    pub lines_removed: u64,
    pub diffs: u64,
}

impl EditDayAcc {
    pub fn merge(&mut self, o: &EditDayAcc) {
        self.lines_added += o.lines_added;
        self.lines_removed += o.lines_removed;
        self.diffs += o.diffs;
    }

    pub fn lines_edited(&self) -> u64 {
        self.lines_added + self.lines_removed
    }
}

#[derive(Default)]
pub struct SourceScanMeta {
    pub scanned_files: u32,
    pub events: u64,
    pub data_roots: Vec<String>,
}

impl SourceScanMeta {
    fn push_root(&mut self, path: &Path) {
        let s = path.to_string_lossy().into_owned();
        if !self.data_roots.iter().any(|x| x == &s) {
            self.data_roots.push(s);
        }
    }
}

fn day_key(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn ms_to_local_day(ms: i64) -> Option<NaiveDate> {
    if ms <= 0 {
        return None;
    }
    let secs = ms / 1000;
    Utc.timestamp_opt(secs, 0)
        .single()
        .map(|dt| dt.with_timezone(&Local).date_naive())
}

fn parse_rfc3339_day(ts: &str) -> Option<NaiveDate> {
    chrono::DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|d| d.with_timezone(&Local).date_naive())
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(ts, "%Y-%m-%dT%H:%M:%S%.3fZ")
                .ok()
                .map(|naive| Utc.from_utc_datetime(&naive).with_timezone(&Local).date_naive())
        })
}

fn normalize_path_key(raw: &str) -> String {
    let t = raw.trim().replace('\\', "/");
    t.trim_end_matches('/').to_string()
}

/// `project_path` 为空时全部计入；否则要求 `candidate` 等于或位于该仓库路径之下。
fn path_matches_project_normalized(candidate: &str, normalized_project: Option<&str>) -> bool {
    let Some(p) = normalized_project.filter(|s| !s.is_empty()) else {
        return true;
    };
    let c = normalize_path_key(candidate);
    if c.is_empty() {
        return false;
    }
    c == p || (c.len() > p.len() && c.starts_with(p) && c.as_bytes()[p.len()] == b'/')
}

/// `project_path` 为空时全部计入；否则要求 `candidate` 等于或位于该仓库路径之下。
fn path_matches_project(candidate: &str, project_path: Option<&str>) -> bool {
    let Some(proj) = project_path.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let p = normalize_path_key(proj);
    path_matches_project_normalized(candidate, Some(&p))
}

fn json_u64(v: &Value, key: &str) -> Option<u64> {
    let n = v.get(key)?;
    if let Some(u) = n.as_u64() {
        return Some(u);
    }
    if let Some(i) = n.as_i64() {
        return Some(i.max(0) as u64);
    }
    let f = n.as_f64()?;
    if f.is_finite() && f >= 0.0 {
        return Some(f as u64);
    }
    None
}

fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

fn count_edit_lines_split(old_str: &str, new_str: &str) -> (u64, u64) {
    if old_str.is_empty() && !new_str.is_empty() {
        return (split_lines(new_str).len() as u64, 0);
    }
    let a = split_lines(old_str);
    let b = split_lines(new_str);
    let n = a.len();
    let m = b.len();
    if n == 0 && m == 0 {
        return (0, 0);
    }
    let mut prefix = 0usize;
    let min_len = n.min(m);
    while prefix < min_len && a[prefix] == b[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < (min_len - prefix) && a[n - 1 - suffix] == b[m - 1 - suffix] {
        suffix += 1;
    }
    let a_mid = &a[prefix..n - suffix];
    let b_mid = &b[prefix..m - suffix];
    if a_mid.is_empty() || b_mid.is_empty() {
        return (b_mid.len() as u64, a_mid.len() as u64);
    }
    // 大片段降级为粗估，避免 O(nm) 拖垮扫描。
    if a_mid.len() > 400 || b_mid.len() > 400 {
        let an = a_mid.len();
        let bm = b_mid.len();
        let added = bm.saturating_sub(an) as u64;
        let removed = an.saturating_sub(bm) as u64;
        let changed = an.min(bm) as u64;
        return (added + changed, removed + changed);
    }
    let (short, long) = if a_mid.len() <= b_mid.len() {
        (a_mid, b_mid)
    } else {
        (b_mid, a_mid)
    };
    let s_len = short.len();
    let mut prev = vec![0u32; s_len + 1];
    let mut curr = vec![0u32; s_len + 1];
    for &l_line in long {
        curr[0] = 0;
        for (j, &s_line) in short.iter().enumerate() {
            curr[j + 1] = if l_line == s_line {
                prev[j] + 1
            } else {
                prev[j + 1].max(curr[j])
            };
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    let lcs = prev[s_len] as usize;
    ((b_mid.len() - lcs) as u64, (a_mid.len() - lcs) as u64)
}

fn count_apply_patch_lines(patch: &str) -> (u64, u64) {
    let mut added = 0u64;
    let mut removed = 0u64;
    for line in patch.lines() {
        if line.starts_with("+++")
            || line.starts_with("---")
            || line.starts_with("***")
            || line.starts_with("@@")
            || line.starts_with("diff ")
            || line.starts_with("index ")
        {
            continue;
        }
        if line.starts_with('+') {
            added += 1;
        } else if line.starts_with('-') {
            removed += 1;
        }
    }
    (added, removed)
}

fn open_sqlite_readonly(path: &Path) -> Option<Connection> {
    if !path.is_file() {
        return None;
    }
    let uri = format!("file:{}?mode=ro", path.display());
    Connection::open_with_flags(
        &uri,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_URI,
    )
    .ok()
}

fn codex_sessions_root() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let p = home.join(".codex").join("sessions");
    if p.is_dir() {
        Some(p)
    } else {
        None
    }
}

fn opencode_db_path() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let candidates = [
        home.join(".local")
            .join("share")
            .join("opencode")
            .join("opencode.db"),
        home.join("Library")
            .join("Application Support")
            .join("opencode")
            .join("opencode.db"),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

fn cursor_state_vscdb_path() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let candidates = [
        home.join("Library")
            .join("Application Support")
            .join("Cursor")
            .join("User")
            .join("globalStorage")
            .join("state.vscdb"),
        home.join(".config")
            .join("Cursor")
            .join("User")
            .join("globalStorage")
            .join("state.vscdb"),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

fn collect_jsonl_under(root: &Path, cap: usize, sink: &mut Vec<PathBuf>) {
    if !root.is_dir() {
        return;
    }
    for entry in walkdir::WalkDir::new(root)
        .into_iter()
        .filter_map(Result::ok)
    {
        if sink.len() >= cap {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) == Some("jsonl") {
            sink.push(p.to_path_buf());
        }
    }
}

fn extract_codex_cwd(v: &Value) -> Option<String> {
    let payload = v.get("payload")?;
    payload
        .get("cwd")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn extract_codex_last_token_usage(v: &Value) -> Option<TokenDayAcc> {
    let payload = v.get("payload")?;
    if payload.get("type").and_then(|t| t.as_str()) != Some("token_count") {
        return None;
    }
    let info = payload.get("info")?;
    let usage = info.get("last_token_usage")?;
    let input = json_u64(usage, "input_tokens").unwrap_or(0);
    let output = json_u64(usage, "output_tokens").unwrap_or(0);
    let cache_read = json_u64(usage, "cached_input_tokens").unwrap_or(0);
    if input == 0 && output == 0 && cache_read == 0 {
        return None;
    }
    Some(TokenDayAcc {
        input,
        output,
        cache_create: 0,
        cache_read,
        cost_sum: 0.0,
        cost_entries: 0,
    })
}

fn extract_codex_apply_patch(v: &Value) -> Option<(u64, u64)> {
    let payload = v.get("payload")?;
    if payload.get("type").and_then(|t| t.as_str()) != Some("function_call") {
        return None;
    }
    let name = payload.get("name").and_then(|n| n.as_str()).unwrap_or("");
    if name != "apply_patch" {
        return None;
    }
    let args_raw = payload.get("arguments")?;
    let patch = if let Some(s) = args_raw.as_str() {
        let parsed: Value = serde_json::from_str(s).unwrap_or(Value::Null);
        parsed
            .get("command")
            .and_then(|c| c.as_str())
            .or_else(|| parsed.get("patch").and_then(|c| c.as_str()))
            .unwrap_or(s)
            .to_string()
    } else if let Some(obj) = args_raw.as_object() {
        obj.get("command")
            .and_then(|c| c.as_str())
            .or_else(|| obj.get("patch").and_then(|c| c.as_str()))
            .unwrap_or("")
            .to_string()
    } else {
        return None;
    };
    let (added, removed) = count_apply_patch_lines(&patch);
    if added == 0 && removed == 0 {
        None
    } else {
        Some((added, removed))
    }
}

fn scan_one_codex_jsonl(
    fp: &Path,
    min_day: NaiveDate,
    normalized_project: Option<&str>,
    scan_tokens: bool,
    scan_edits: bool,
) -> (HashMap<NaiveDate, TokenDayAcc>, HashMap<NaiveDate, EditDayAcc>, u64, u64) {
    let mut tokens: HashMap<NaiveDate, TokenDayAcc> = HashMap::new();
    let mut edits: HashMap<NaiveDate, EditDayAcc> = HashMap::new();
    let mut token_events = 0u64;
    let mut edit_events = 0u64;
    let f = match File::open(fp) {
        Ok(x) => x,
        Err(_) => return (tokens, edits, 0, 0),
    };
    let mut reader = BufReader::with_capacity(READ_BUF_CAP, f);
    let mut cwd_checked = false;
    let mut include = normalized_project.is_none();
    let mut line = String::with_capacity(4096);

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let trimmed = line.trim_end_matches(&['\n', '\r'][..]);
        if trimmed.len() > MAX_LINE_BYTES {
            continue;
        }
        if normalized_project.is_some()
            && !cwd_checked
            && trimmed.contains("session_meta")
            && trimmed.contains("cwd")
        {
            if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                if v.get("type").and_then(|t| t.as_str()) == Some("session_meta") {
                    if let Some(c) = extract_codex_cwd(&v) {
                        include = path_matches_project_normalized(&c, normalized_project);
                        cwd_checked = true;
                        if !include {
                            return (HashMap::new(), HashMap::new(), 0, 0);
                        }
                    }
                }
            }
        }
        if normalized_project.is_some() && !cwd_checked {
            // 尚无 cwd 时暂缓过滤：多数 rollout 首行即为 session_meta。
            continue;
        }
        if !include {
            break;
        }

        // 先按目标字段做零分配子串过滤，命中后再单次解析 JSON（消除原先全量行解析 + 2~3 次重复解析
        // 以及 `&line[..80]` 可能切碎多字节 UTF-8 字符的 panic 风险）。
        let want_token = scan_tokens && trimmed.contains("token_count");
        let want_edit = scan_edits && trimmed.contains("apply_patch");
        if !want_token && !want_edit {
            continue;
        }
        if !trimmed.contains("timestamp") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(day) = v
            .get("timestamp")
            .and_then(|t| t.as_str())
            .and_then(parse_rfc3339_day)
        else {
            continue;
        };
        if day < min_day {
            continue;
        }

        if want_token {
            if let Some(acc) = extract_codex_last_token_usage(&v) {
                tokens.entry(day).or_default().merge(&acc);
                token_events += 1;
            }
        }
        if want_edit {
            if let Some((added, removed)) = extract_codex_apply_patch(&v) {
                edits.entry(day).or_default().merge(&EditDayAcc {
                    lines_added: added,
                    lines_removed: removed,
                    diffs: 1,
                });
                edit_events += 1;
            }
        }
    }
    (tokens, edits, token_events, edit_events)
}

fn merge_token_maps(dst: &mut HashMap<String, TokenDayAcc>, src: HashMap<String, TokenDayAcc>) {
    for (k, v) in src {
        dst.entry(k).or_default().merge(&v);
    }
}

fn merge_edit_maps(dst: &mut HashMap<String, EditDayAcc>, src: HashMap<String, EditDayAcc>) {
    for (k, v) in src {
        dst.entry(k).or_default().merge(&v);
    }
}

fn scan_codex_sources(
    min_day: NaiveDate,
    project_path: Option<&str>,
    scan_tokens: bool,
    scan_edits: bool,
) -> (
    HashMap<String, TokenDayAcc>,
    HashMap<String, EditDayAcc>,
    SourceScanMeta,
) {
    use rayon::prelude::*;

    let mut meta = SourceScanMeta::default();
    let Some(root) = codex_sessions_root() else {
        return (HashMap::new(), HashMap::new(), meta);
    };
    meta.push_root(&root);
    let mut files = Vec::new();
    collect_jsonl_under(&root, MAX_JSONL_FILES, &mut files);
    meta.scanned_files = files.len() as u32;

    let normalized_proj = project_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_path_key);

    let (tokens_by_day, edits_by_day, total_events) = files
        .par_iter()
        .map(|fp| {
            let (t, e, te, ee) = scan_one_codex_jsonl(
                fp,
                min_day,
                normalized_proj.as_deref(),
                scan_tokens,
                scan_edits,
            );
            (t, e, te + ee)
        })
        .reduce(
            || (HashMap::new(), HashMap::new(), 0u64),
            |(mut t_dst, mut e_dst, ev_dst), (t_src, e_src, ev_src)| {
                for (k, v) in t_src {
                    t_dst.entry(k).or_default().merge(&v);
                }
                for (k, v) in e_src {
                    e_dst.entry(k).or_default().merge(&v);
                }
                (t_dst, e_dst, ev_dst + ev_src)
            },
        );

    meta.events += total_events;
    let tokens = tokens_by_day
        .into_iter()
        .map(|(day, acc)| (day_key(day), acc))
        .collect();
    let edits = edits_by_day
        .into_iter()
        .map(|(day, acc)| (day_key(day), acc))
        .collect();
    (tokens, edits, meta)
}

fn scan_opencode_tokens(
    min_day: NaiveDate,
    project_path: Option<&str>,
    meta: &mut SourceScanMeta,
) -> HashMap<String, TokenDayAcc> {
    let mut out = HashMap::new();
    let Some(db_path) = opencode_db_path() else {
        return out;
    };
    meta.push_root(db_path.parent().unwrap_or(&db_path));
    let Some(conn) = open_sqlite_readonly(&db_path) else {
        return out;
    };
    meta.scanned_files = meta.scanned_files.saturating_add(1);
    let min_ms = min_day
        .and_hms_opt(0, 0, 0)
        .map(|ndt| Local.from_local_datetime(&ndt).single())
        .flatten()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0);

    let sql = "SELECT p.data, p.time_created, s.directory
         FROM part p
         INNER JOIN session s ON s.id = p.session_id
         WHERE p.time_created >= ?1
           AND p.data LIKE '%\"type\":\"step-finish\"%'";

    let mut stmt = match conn.prepare(sql) {
        Ok(s) => s,
        Err(_) => return out,
    };

    let rows = stmt.query_map(rusqlite::params![min_ms], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
        ))
    });

    let Ok(iter) = rows else {
        return out;
    };
    for row in iter.flatten() {
        let (data, time_created, directory) = row;
        if !path_matches_project(&directory, project_path) {
            continue;
        }
        let Some(day) = ms_to_local_day(time_created) else {
            continue;
        };
        if day < min_day {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("step-finish") {
            continue;
        }
        let Some(tokens) = v.get("tokens") else {
            continue;
        };
        let input = json_u64(tokens, "input").unwrap_or(0);
        let output = json_u64(tokens, "output").unwrap_or(0);
        let cache = tokens.get("cache").cloned().unwrap_or(Value::Null);
        let cache_read = json_u64(&cache, "read").unwrap_or(0);
        let cache_write = json_u64(&cache, "write").unwrap_or(0);
        let cost = v.get("cost").and_then(|c| c.as_f64()).unwrap_or(0.0);
        if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
            continue;
        }
        let (cost_sum, cost_entries) = if cost.is_finite() && cost > 0.0 {
            (cost, 1u64)
        } else {
            (0.0, 0)
        };
        out.entry(day_key(day)).or_default().merge(&TokenDayAcc {
            input,
            output,
            cache_create: cache_write,
            cache_read,
            cost_sum,
            cost_entries,
        });
        meta.events += 1;
    }
    out
}

fn scan_opencode_edits(
    min_day: NaiveDate,
    project_path: Option<&str>,
    meta: &mut SourceScanMeta,
) -> HashMap<String, EditDayAcc> {
    let mut out = HashMap::new();
    let Some(db_path) = opencode_db_path() else {
        return out;
    };
    meta.push_root(db_path.parent().unwrap_or(&db_path));
    let Some(conn) = open_sqlite_readonly(&db_path) else {
        return out;
    };
    meta.scanned_files = meta.scanned_files.saturating_add(1);
    let min_ms = min_day
        .and_hms_opt(0, 0, 0)
        .map(|ndt| Local.from_local_datetime(&ndt).single())
        .flatten()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0);

    let sql = "SELECT p.data, p.time_created, s.directory
         FROM part p
         INNER JOIN session s ON s.id = p.session_id
         WHERE p.time_created >= ?1
           AND (p.data LIKE '%\"tool\":\"edit\"%' OR p.data LIKE '%\"tool\":\"write\"%')";

    let mut stmt = match conn.prepare(sql) {
        Ok(s) => s,
        Err(_) => return out,
    };
    let rows = stmt.query_map(rusqlite::params![min_ms], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
        ))
    });
    let Ok(iter) = rows else {
        return out;
    };
    for row in iter.flatten() {
        let (data, time_created, directory) = row;
        if !path_matches_project(&directory, project_path) {
            continue;
        }
        let Some(day) = ms_to_local_day(time_created) else {
            continue;
        };
        if day < min_day {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("tool") {
            continue;
        }
        let tool = v.get("tool").and_then(|t| t.as_str()).unwrap_or("");
        let state = v.get("state").cloned().unwrap_or(Value::Null);
        if state.get("status").and_then(|s| s.as_str()) == Some("error") {
            continue;
        }
        let input = state.get("input").cloned().unwrap_or(Value::Null);
        let (added, removed) = match tool {
            "write" => {
                let content = input
                    .get("content")
                    .or_else(|| input.get("contents"))
                    .or_else(|| input.get("text"))
                    .and_then(|c| c.as_str())
                    .unwrap_or("");
                if content.is_empty() {
                    continue;
                }
                (split_lines(content).len() as u64, 0)
            }
            "edit" => {
                let old = input
                    .get("oldString")
                    .or_else(|| input.get("old_string"))
                    .and_then(|c| c.as_str())
                    .unwrap_or("");
                let new = input
                    .get("newString")
                    .or_else(|| input.get("new_string"))
                    .and_then(|c| c.as_str())
                    .unwrap_or("");
                if old.is_empty() && new.is_empty() {
                    continue;
                }
                count_edit_lines_split(old, new)
            }
            _ => continue,
        };
        if added == 0 && removed == 0 {
            continue;
        }
        out.entry(day_key(day)).or_default().merge(&EditDayAcc {
            lines_added: added,
            lines_removed: removed,
            diffs: 1,
        });
        meta.events += 1;
    }
    out
}

fn composer_workspace_path(composer: &Value) -> Option<String> {
    let wi = composer.get("workspaceIdentifier")?;
    wi.get("uri")
        .and_then(|u| u.get("fsPath").or_else(|| u.get("path")))
        .and_then(|p| p.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            wi.get("uri")
                .and_then(|u| u.get("external"))
                .and_then(|p| p.as_str())
                .and_then(|ext| ext.strip_prefix("file://"))
                .map(|s| {
                    // percent-decode is best-effort; ASCII paths dominate.
                    percent_decode_path(s)
                })
                .filter(|s| !s.is_empty())
        })
}

fn percent_decode_path(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h = |c: u8| -> Option<u8> {
                match c {
                    b'0'..=b'9' => Some(c - b'0'),
                    b'a'..=b'f' => Some(c - b'a' + 10),
                    b'A'..=b'F' => Some(c - b'A' + 10),
                    _ => None,
                }
            };
            if let (Some(a), Some(b)) = (h(bytes[i + 1]), h(bytes[i + 2])) {
                out.push(char::from(a * 16 + b));
                i += 3;
                continue;
            }
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}

fn scan_cursor_composer_edits(
    min_day: NaiveDate,
    project_path: Option<&str>,
    meta: &mut SourceScanMeta,
) -> HashMap<String, EditDayAcc> {
    let mut out = HashMap::new();
    let Some(db_path) = cursor_state_vscdb_path() else {
        return out;
    };
    meta.push_root(&db_path);
    let Some(conn) = open_sqlite_readonly(&db_path) else {
        return out;
    };
    meta.scanned_files = meta.scanned_files.saturating_add(1);
    let raw: String = match conn.query_row(
        "SELECT value FROM ItemTable WHERE key = 'composer.composerHeaders'",
        [],
        |row| row.get(0),
    ) {
        Ok(v) => v,
        Err(_) => return out,
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return out;
    };
    let Some(composers) = root.get("allComposers").and_then(|v| v.as_array()) else {
        return out;
    };
    let mut seen_ids: HashSet<String> = HashSet::new();
    for composer in composers {
        let id = composer
            .get("composerId")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        if !id.is_empty() && !seen_ids.insert(id) {
            continue;
        }
        if let Some(ws) = composer_workspace_path(composer) {
            if !path_matches_project(&ws, project_path) {
                continue;
            }
        } else if project_path.is_some() {
            // 无工作区路径时无法归属到当前仓库，跳过以免污染仓库口径。
            continue;
        }
        let created = composer
            .get("createdAt")
            .and_then(|x| x.as_i64())
            .or_else(|| composer.get("createdAt").and_then(|x| x.as_f64()).map(|f| f as i64))
            .unwrap_or(0);
        let Some(day) = ms_to_local_day(created) else {
            continue;
        };
        if day < min_day {
            continue;
        }
        let added = json_u64(composer, "totalLinesAdded").unwrap_or(0);
        let removed = json_u64(composer, "totalLinesRemoved").unwrap_or(0);
        if added == 0 && removed == 0 {
            continue;
        }
        out.entry(day_key(day)).or_default().merge(&EditDayAcc {
            lines_added: added,
            lines_removed: removed,
            diffs: 1,
        });
        meta.events += 1;
    }
    out
}

/// 通用文件编辑工具行数统计：兼容 Antigravity、CodeBuddy、DeepSeek Harness 等各执行环境。
fn extract_generic_edit_tool(name: &str, args: &Value) -> Option<(u64, u64)> {
    fn pick_str<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
        keys.iter()
            .find_map(|k| obj.get(*k).and_then(|v| v.as_str()))
    }
    let lower = name.trim().to_ascii_lowercase();
    match lower.as_str() {
        "write" | "write_file" | "write_to_file" | "create_file" => {
            let content = pick_str(args, &["content", "Content", "CodeContent", "text"])?;
            let added = split_lines(content).len() as u64;
            (added > 0).then_some((added, 0))
        }
        "edit" | "edit_file" | "replace_file_content" | "replace_in_file"
        | "str_replace_editor" | "str_replace" => {
            if let Some(edits) = args
                .get("Edits")
                .or_else(|| args.get("edits"))
                .and_then(|v| v.as_array())
            {
                let mut added = 0u64;
                let mut removed = 0u64;
                for item in edits {
                    let old_s = pick_str(
                        item,
                        &["Target", "TargetContent", "old_string", "old_str", "oldString"],
                    )
                    .unwrap_or("");
                    let new_s = pick_str(
                        item,
                        &[
                            "Replacement",
                            "ReplacementContent",
                            "new_string",
                            "new_str",
                            "newString",
                        ],
                    )
                    .unwrap_or("");
                    let (a, r) = count_edit_lines_split(old_s, new_s);
                    added += a;
                    removed += r;
                }
                return (added > 0 || removed > 0).then_some((added, removed));
            }
            let old_s = pick_str(
                args,
                &["Target", "TargetContent", "old_string", "old_str", "oldString"],
            )
            .unwrap_or("");
            let new_s = pick_str(
                args,
                &[
                    "Replacement",
                    "ReplacementContent",
                    "new_string",
                    "new_str",
                    "newString",
                ],
            )
            .unwrap_or("");
            let (a, r) = count_edit_lines_split(old_s, new_s);
            (a > 0 || r > 0).then_some((a, r))
        }
        "multiedit" | "multi_edit" | "multi_replace_file_content" => {
            let chunks = args
                .get("ReplacementChunks")
                .or_else(|| args.get("edits"))
                .or_else(|| args.get("Edits"))
                .and_then(|v| v.as_array())?;
            let mut added = 0u64;
            let mut removed = 0u64;
            for item in chunks {
                let old_s = pick_str(
                    item,
                    &["TargetContent", "Target", "old_string", "old_str", "oldString"],
                )
                .unwrap_or("");
                let new_s = pick_str(
                    item,
                    &[
                        "ReplacementContent",
                        "Replacement",
                        "new_string",
                        "new_str",
                        "newString",
                    ],
                )
                .unwrap_or("");
                let (a, r) = count_edit_lines_split(old_s, new_s);
                added += a;
                removed += r;
            }
            (added > 0 || removed > 0).then_some((added, removed))
        }
        "apply_patch" => {
            let patch = pick_str(args, &["patch", "input", "patchText"])
                .or_else(|| args.as_str())?;
            let (a, r) = count_apply_patch_lines(patch);
            (a > 0 || r > 0).then_some((a, r))
        }
        _ => None,
    }
}

fn parse_tool_args_value(raw: Option<&Value>) -> Option<Value> {
    match raw? {
        Value::Object(_) => raw.cloned(),
        Value::String(s) => serde_json::from_str::<Value>(s.trim()).ok(),
        _ => None,
    }
}

fn file_modified_before(path: &Path, min_day: NaiveDate) -> bool {
    let Ok(md) = std::fs::metadata(path) else {
        return false;
    };
    let Ok(mtime) = md.modified() else {
        return false;
    };
    let Ok(dur) = mtime.duration_since(std::time::UNIX_EPOCH) else {
        return false;
    };
    let Some(file_day) = ms_to_local_day((dur.as_secs() as i64) * 1000) else {
        return false;
    };
    file_day < min_day.pred_opt().unwrap_or(min_day)
}

fn antigravity_base_dirs() -> Vec<PathBuf> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    [".gemini/antigravity-cli", ".gemini/antigravity"]
        .into_iter()
        .map(|rel| home.join(rel))
        .filter(|p| p.is_dir())
        .collect()
}

fn load_antigravity_workspace_map(base_dir: &Path) -> HashMap<String, Vec<String>> {
    let mut map = HashMap::new();
    let db_path = base_dir.join("conversation_summaries.db");
    let Some(conn) = open_sqlite_readonly(&db_path) else {
        return map;
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, workspace_uris FROM conversation_summaries WHERE workspace_uris != ''",
    ) else {
        return map;
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) else {
        return map;
    };
    for row in rows.flatten() {
        let (conv_id, raw_uris) = row;
        let Ok(arr) = serde_json::from_str::<Vec<String>>(&raw_uris) else {
            continue;
        };
        let paths: Vec<String> = arr
            .into_iter()
            .filter_map(|uri| {
                let raw = uri.strip_prefix("file://").unwrap_or(&uri);
                let decoded = percent_decode_path(raw);
                (!decoded.trim().is_empty()).then_some(decoded)
            })
            .collect();
        if !paths.is_empty() {
            map.insert(conv_id, paths);
        }
    }
    map
}

fn parse_antigravity_transcript_line(
    line: &str,
    min_day: NaiveDate,
    need_tokens: bool,
    need_edits: bool,
) -> Option<(NaiveDate, Option<TokenDayAcc>, Option<EditDayAcc>)> {
    if !line.starts_with('{') {
        return None;
    }
    let has_tok = need_tokens
        && (line.contains("\"input_tokens\"") || line.contains("\"output_tokens\""));
    let has_tc = need_edits && line.contains("\"tool_calls\"");
    if !has_tok && !has_tc {
        return None;
    }
    let v: Value = serde_json::from_str(line).ok()?;
    let day = v
        .get("created_at")
        .and_then(|x| x.as_str())
        .and_then(parse_rfc3339_day)?;
    if day < min_day {
        return None;
    }

    let tok = if has_tok {
        let input = json_u64(&v, "input_tokens").unwrap_or(0);
        let output = json_u64(&v, "output_tokens").unwrap_or(0);
        let cache_read = json_u64(&v, "cache_read_tokens").unwrap_or(0);
        let cache_create = json_u64(&v, "cache_creation_tokens").unwrap_or(0);
        if input + output + cache_read + cache_create > 0 {
            Some(TokenDayAcc {
                input,
                output,
                cache_create,
                cache_read,
                cost_sum: 0.0,
                cost_entries: 0,
            })
        } else {
            None
        }
    } else {
        None
    };

    let edit = if has_tc {
        let mut acc = EditDayAcc::default();
        if let Some(calls) = v.get("tool_calls").and_then(|x| x.as_array()) {
            for tc in calls {
                let Some(name) = tc.get("name").and_then(|x| x.as_str()) else {
                    continue;
                };
                let Some(args) = parse_tool_args_value(
                    tc.get("arguments")
                        .or_else(|| tc.get("args"))
                        .or_else(|| tc.get("input")),
                ) else {
                    continue;
                };
                if let Some((a, r)) = extract_generic_edit_tool(name, &args) {
                    acc.lines_added += a;
                    acc.lines_removed += r;
                    acc.diffs += 1;
                }
            }
        }
        (acc.diffs > 0).then_some(acc)
    } else {
        None
    };

    if tok.is_none() && edit.is_none() {
        return None;
    }
    Some((day, tok, edit))
}

fn scan_antigravity_sources(
    min_day: NaiveDate,
    project_path: Option<&str>,
    need_tokens: bool,
    need_edits: bool,
    meta: &mut SourceScanMeta,
) -> (HashMap<String, TokenDayAcc>, HashMap<String, EditDayAcc>) {
    let mut tokens: HashMap<String, TokenDayAcc> = HashMap::new();
    let mut edits: HashMap<String, EditDayAcc> = HashMap::new();
    let normalized_proj = project_path
        .map(normalize_path_key)
        .filter(|s| !s.is_empty());
    let mut seen_conv_ids: HashSet<String> = HashSet::new();

    for base_dir in antigravity_base_dirs() {
        let brain_dir = base_dir.join("brain");
        if !brain_dir.is_dir() {
            continue;
        }
        meta.push_root(&base_dir);
        let ws_map = if normalized_proj.is_some() {
            load_antigravity_workspace_map(&base_dir)
        } else {
            HashMap::new()
        };
        let Ok(entries) = std::fs::read_dir(&brain_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let conv_dir = entry.path();
            if !conv_dir.is_dir() {
                continue;
            }
            let Some(conv_id) = conv_dir.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !seen_conv_ids.insert(conv_id.to_string()) {
                continue;
            }
            if let Some(proj) = normalized_proj.as_deref() {
                let Some(workspaces) = ws_map.get(conv_id) else {
                    continue;
                };
                if !workspaces
                    .iter()
                    .any(|ws| path_matches_project_normalized(ws, Some(proj)))
                {
                    continue;
                }
            }
            let tr_path = conv_dir
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            if !tr_path.is_file() || file_modified_before(&tr_path, min_day) {
                continue;
            }
            let Ok(file) = File::open(&tr_path) else {
                continue;
            };
            meta.scanned_files = meta.scanned_files.saturating_add(1);
            let mut reader = BufReader::with_capacity(READ_BUF_CAP, file);
            let mut buf = Vec::with_capacity(4096);
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) => break,
                    Ok(_) => {
                        if buf.len() > MAX_LINE_BYTES {
                            continue;
                        }
                        let Ok(line) = std::str::from_utf8(&buf) else {
                            continue;
                        };
                        let trimmed = line.trim();
                        if let Some((day, tok, edit)) =
                            parse_antigravity_transcript_line(trimmed, min_day, need_tokens, need_edits)
                        {
                            let key = day_key(day);
                            if let Some(t) = tok {
                                tokens.entry(key.clone()).or_default().merge(&t);
                                meta.events += 1;
                            }
                            if let Some(e) = edit {
                                edits.entry(key).or_default().merge(&e);
                                meta.events += 1;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        }
    }

    (tokens, edits)
}

fn codebuddy_projects_root() -> Option<PathBuf> {
    let p = dirs::home_dir()?.join(".codebuddy").join("projects");
    p.is_dir().then_some(p)
}

fn parse_any_timestamp_day(v: &Value) -> Option<NaiveDate> {
    let ts = v.get("timestamp").or_else(|| v.get("createdAt"))?;
    if let Some(ms) = ts.as_i64() {
        return ms_to_local_day(ms);
    }
    if let Some(f) = ts.as_f64() {
        return ms_to_local_day(f as i64);
    }
    ts.as_str().and_then(parse_rfc3339_day)
}

fn extract_codebuddy_token_usage(v: &Value) -> Option<TokenDayAcc> {
    let msg_u = v.get("message").and_then(|m| m.get("usage"));
    let pd = v.get("providerData");
    let raw_u = pd.and_then(|p| p.get("rawUsage"));
    let pd_u = pd.and_then(|p| p.get("usage"));
    if msg_u.is_none() && raw_u.is_none() && pd_u.is_none() {
        return None;
    }

    let cache_read = raw_u
        .and_then(|u| {
            json_u64(u, "cache_read_input_tokens")
                .or_else(|| json_u64(u, "prompt_cache_hit_tokens"))
                .or_else(|| json_u64(u, "cached_tokens"))
        })
        .or_else(|| {
            pd_u.and_then(|u| u.get("inputTokensDetails"))
                .and_then(|a| a.as_array())
                .and_then(|a| a.first())
                .and_then(|d| json_u64(d, "cached_tokens"))
        })
        .unwrap_or(0);
    let cache_create = raw_u
        .and_then(|u| {
            json_u64(u, "cache_creation_input_tokens")
                .or_else(|| json_u64(u, "prompt_cache_write_tokens"))
        })
        .unwrap_or(0);
    let raw_input = msg_u
        .and_then(|u| json_u64(u, "input_tokens"))
        .or_else(|| raw_u.and_then(|u| json_u64(u, "prompt_tokens")))
        .or_else(|| pd_u.and_then(|u| json_u64(u, "inputTokens")))
        .unwrap_or(0);
    let input = raw_u
        .and_then(|u| json_u64(u, "prompt_cache_miss_tokens"))
        .unwrap_or_else(|| raw_input.saturating_sub(cache_read).saturating_sub(cache_create));
    let output = msg_u
        .and_then(|u| json_u64(u, "output_tokens"))
        .or_else(|| raw_u.and_then(|u| json_u64(u, "completion_tokens")))
        .or_else(|| pd_u.and_then(|u| json_u64(u, "outputTokens")))
        .unwrap_or(0);

    if input + output + cache_read + cache_create == 0 {
        return None;
    }
    Some(TokenDayAcc {
        input,
        output,
        cache_create,
        cache_read,
        cost_sum: 0.0,
        cost_entries: 0,
    })
}

fn scan_codebuddy_sources(
    min_day: NaiveDate,
    project_path: Option<&str>,
    need_tokens: bool,
    need_edits: bool,
    meta: &mut SourceScanMeta,
) -> (HashMap<String, TokenDayAcc>, HashMap<String, EditDayAcc>) {
    let mut tokens: HashMap<String, TokenDayAcc> = HashMap::new();
    let mut edits: HashMap<String, EditDayAcc> = HashMap::new();
    let Some(root) = codebuddy_projects_root() else {
        return (tokens, edits);
    };
    meta.push_root(&root);
    let normalized_proj = project_path
        .map(normalize_path_key)
        .filter(|s| !s.is_empty());

    let mut files = Vec::new();
    collect_jsonl_under(&root, MAX_JSONL_FILES, &mut files);
    for fp in files {
        if file_modified_before(&fp, min_day) {
            continue;
        }
        let Ok(file) = File::open(&fp) else {
            continue;
        };
        meta.scanned_files = meta.scanned_files.saturating_add(1);
        let mut reader = BufReader::with_capacity(READ_BUF_CAP, file);
        let mut buf = Vec::with_capacity(4096);
        let mut file_tokens: HashMap<String, TokenDayAcc> = HashMap::new();
        let mut file_edits: HashMap<String, EditDayAcc> = HashMap::new();
        let mut file_events: u64 = 0;
        let mut seen_msg_ids: HashSet<String> = HashSet::new();
        let mut cwd_matched: Option<bool> = None;

        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) => break,
                Ok(_) => {
                    if buf.len() > MAX_LINE_BYTES {
                        continue;
                    }
                    let Ok(line) = std::str::from_utf8(&buf) else {
                        continue;
                    };
                    let trimmed = line.trim();
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let has_cwd = normalized_proj.is_some() && cwd_matched.is_none() && trimmed.contains("\"cwd\"");
                    let maybe_tok = need_tokens && (trimmed.contains("\"usage\"") || trimmed.contains("\"rawUsage\""));
                    let maybe_edit = need_edits && trimmed.contains("\"function_call\"");
                    if !has_cwd && !maybe_tok && !maybe_edit {
                        continue;
                    }
                    let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if has_cwd {
                        if let Some(cwd) = v.get("cwd").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                            let ok = path_matches_project_normalized(cwd, normalized_proj.as_deref());
                            cwd_matched = Some(ok);
                            if !ok {
                                break;
                            }
                        }
                    }
                    let Some(day) = parse_any_timestamp_day(&v) else {
                        continue;
                    };
                    if day < min_day {
                        continue;
                    }
                    let key = day_key(day);

                    if maybe_tok {
                        let msg_id = v
                            .get("providerData")
                            .and_then(|p| {
                                p.get("messageId")
                                    .or_else(|| p.get("conversationRequestId"))
                            })
                            .and_then(|x| x.as_str())
                            .unwrap_or("");
                        let fresh = msg_id.is_empty() || seen_msg_ids.insert(msg_id.to_string());
                        if fresh {
                            if let Some(acc) = extract_codebuddy_token_usage(&v) {
                                file_tokens.entry(key.clone()).or_default().merge(&acc);
                                file_events += 1;
                            }
                        }
                    }

                    if maybe_edit && v.get("type").and_then(|x| x.as_str()) == Some("function_call") {
                        if let (Some(name), Some(args)) = (
                            v.get("name").and_then(|x| x.as_str()),
                            parse_tool_args_value(v.get("arguments")),
                        ) {
                            if let Some((a, r)) = extract_generic_edit_tool(name, &args) {
                                file_edits.entry(key).or_default().merge(&EditDayAcc {
                                    lines_added: a,
                                    lines_removed: r,
                                    diffs: 1,
                                });
                                file_events += 1;
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }

        if normalized_proj.is_some() && cwd_matched != Some(true) {
            continue;
        }
        merge_token_maps(&mut tokens, file_tokens);
        merge_edit_maps(&mut edits, file_edits);
        meta.events += file_events;
    }

    (tokens, edits)
}

fn dsh_sessions_root() -> Option<PathBuf> {
    let p = dirs::home_dir()?.join(".dsh").join("sessions");
    p.is_dir().then_some(p)
}

fn collect_dsh_zstd_under(root: &Path, cap: usize, sink: &mut Vec<PathBuf>) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if sink.len() >= cap {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with("session") && n.ends_with(".jsonl.zstd"))
            {
                sink.push(p);
                if sink.len() >= cap {
                    break;
                }
            }
        }
    }
}

fn extract_dsh_token_usage(data: &Value) -> Option<TokenDayAcc> {
    let u = data
        .get("message")
        .and_then(|m| m.get("usage"))
        .or_else(|| data.get("usage"))?;
    let cache_read = json_u64(u, "cache_read_input_tokens")
        .or_else(|| json_u64(u, "cached_input_tokens"))
        .or_else(|| json_u64(u, "cachedInputTokens"))
        .or_else(|| json_u64(u, "prompt_cache_hit_tokens"))
        .unwrap_or(0);
    let cache_create = json_u64(u, "cache_creation_input_tokens")
        .or_else(|| json_u64(u, "cacheCreationInputTokens"))
        .unwrap_or(0);
    let raw_input = json_u64(u, "input_tokens")
        .or_else(|| json_u64(u, "inputTokens"))
        .or_else(|| json_u64(u, "prompt_tokens"))
        .unwrap_or(0);
    let input = json_u64(u, "prompt_cache_miss_tokens")
        .unwrap_or_else(|| raw_input.saturating_sub(cache_read).saturating_sub(cache_create));
    let output = json_u64(u, "output_tokens")
        .or_else(|| json_u64(u, "outputTokens"))
        .or_else(|| json_u64(u, "completion_tokens"))
        .unwrap_or(0);
    if input + output + cache_read + cache_create == 0 {
        return None;
    }
    Some(TokenDayAcc {
        input,
        output,
        cache_create,
        cache_read,
        cost_sum: 0.0,
        cost_entries: 0,
    })
}

fn scan_dsh_sources(
    min_day: NaiveDate,
    project_path: Option<&str>,
    need_tokens: bool,
    need_edits: bool,
    meta: &mut SourceScanMeta,
) -> (HashMap<String, TokenDayAcc>, HashMap<String, EditDayAcc>) {
    let mut tokens: HashMap<String, TokenDayAcc> = HashMap::new();
    let mut edits: HashMap<String, EditDayAcc> = HashMap::new();
    let Some(root) = dsh_sessions_root() else {
        return (tokens, edits);
    };
    meta.push_root(&root);
    let normalized_proj = project_path
        .map(normalize_path_key)
        .filter(|s| !s.is_empty());

    let mut files = Vec::new();
    collect_dsh_zstd_under(&root, MAX_JSONL_FILES, &mut files);
    for fp in files {
        if file_modified_before(&fp, min_day) {
            continue;
        }
        let Ok(file) = File::open(&fp) else {
            continue;
        };
        let Ok(decoder) = zstd::stream::read::Decoder::new(BufReader::new(file)) else {
            continue;
        };
        meta.scanned_files = meta.scanned_files.saturating_add(1);
        let mut reader = BufReader::with_capacity(READ_BUF_CAP, decoder);
        let mut buf = Vec::with_capacity(4096);
        let mut file_tokens: HashMap<String, TokenDayAcc> = HashMap::new();
        let mut file_edits: HashMap<String, EditDayAcc> = HashMap::new();
        let mut file_events: u64 = 0;
        let mut cwd_matched: Option<bool> = None;

        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) => break,
                Ok(_) => {
                    if buf.len() > MAX_LINE_BYTES {
                        continue;
                    }
                    let Ok(line) = std::str::from_utf8(&buf) else {
                        continue;
                    };
                    let trimmed = line.trim();
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let is_header = normalized_proj.is_some()
                        && cwd_matched.is_none()
                        && trimmed.contains("\"session\"");
                    let is_assistant = trimmed.contains("\"assistant/message\"");
                    if !is_header && !is_assistant {
                        continue;
                    }
                    let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    match v.get("type").and_then(|x| x.as_str()) {
                        Some("session") if is_header => {
                            if let Some(cwd) = v.get("cwd").and_then(|x| x.as_str()) {
                                let ok =
                                    path_matches_project_normalized(cwd, normalized_proj.as_deref());
                                cwd_matched = Some(ok);
                                if !ok {
                                    break;
                                }
                            }
                        }
                        Some("assistant/message") => {
                            let Some(ts_ms) = v.get("time").and_then(|x| x.as_i64()) else {
                                continue;
                            };
                            let Some(day) = ms_to_local_day(ts_ms) else {
                                continue;
                            };
                            if day < min_day {
                                continue;
                            }
                            let Some(data) = v.get("data") else {
                                continue;
                            };
                            let key = day_key(day);
                            if need_tokens {
                                if let Some(acc) = extract_dsh_token_usage(data) {
                                    file_tokens.entry(key.clone()).or_default().merge(&acc);
                                    file_events += 1;
                                }
                            }
                            if need_edits {
                                let content = data
                                    .get("message")
                                    .and_then(|m| m.get("content"))
                                    .or_else(|| data.get("content"))
                                    .and_then(|c| c.as_array());
                                if let Some(blocks) = content {
                                    for block in blocks {
                                        if block.get("type").and_then(|x| x.as_str())
                                            != Some("tool-call")
                                        {
                                            continue;
                                        }
                                        let Some(name) = block
                                            .get("name")
                                            .or_else(|| block.get("toolName"))
                                            .and_then(|x| x.as_str())
                                        else {
                                            continue;
                                        };
                                        let Some(args) = parse_tool_args_value(
                                            block
                                                .get("arguments")
                                                .or_else(|| block.get("input"))
                                                .or_else(|| block.get("args")),
                                        ) else {
                                            continue;
                                        };
                                        if let Some((a, r)) = extract_generic_edit_tool(name, &args) {
                                            file_edits.entry(key.clone()).or_default().merge(
                                                &EditDayAcc {
                                                    lines_added: a,
                                                    lines_removed: r,
                                                    diffs: 1,
                                                },
                                            );
                                            file_events += 1;
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                Err(_) => break,
            }
        }

        if normalized_proj.is_some() && cwd_matched != Some(true) {
            continue;
        }
        merge_token_maps(&mut tokens, file_tokens);
        merge_edit_maps(&mut edits, file_edits);
        meta.events += file_events;
    }

    (tokens, edits)
}

/// Token：Codex + OpenCode + Antigravity + CodeBuddy + DeepSeek Harness
/// （Cursor / Qoder 本地暂无可靠 token 落盘，不计入）。
pub fn scan_extra_token_sources(
    min_day: NaiveDate,
    project_path: Option<&str>,
) -> (HashMap<String, TokenDayAcc>, SourceScanMeta) {
    let mut tokens = HashMap::new();
    let mut meta = SourceScanMeta::default();

    let (codex_tokens, _codex_edits, mut codex_meta) =
        scan_codex_sources(min_day, project_path, true, false);
    merge_token_maps(&mut tokens, codex_tokens);
    meta.scanned_files += codex_meta.scanned_files;
    meta.events += codex_meta.events;
    meta.data_roots.append(&mut codex_meta.data_roots);

    let opencode_tokens = scan_opencode_tokens(min_day, project_path, &mut meta);
    merge_token_maps(&mut tokens, opencode_tokens);

    let (agy_tokens, _) = scan_antigravity_sources(min_day, project_path, true, false, &mut meta);
    merge_token_maps(&mut tokens, agy_tokens);

    let (cb_tokens, _) = scan_codebuddy_sources(min_day, project_path, true, false, &mut meta);
    merge_token_maps(&mut tokens, cb_tokens);

    let (dsh_tokens, _) = scan_dsh_sources(min_day, project_path, true, false, &mut meta);
    merge_token_maps(&mut tokens, dsh_tokens);

    (tokens, meta)
}

/// 代码编辑量：Cursor Composer + OpenCode + Codex + Antigravity + CodeBuddy + DeepSeek Harness。
pub fn scan_extra_edit_sources(
    min_day: NaiveDate,
    project_path: Option<&str>,
) -> (HashMap<String, EditDayAcc>, SourceScanMeta) {
    let mut edits = HashMap::new();
    let mut meta = SourceScanMeta::default();

    let (_codex_tokens, codex_edits, mut codex_meta) =
        scan_codex_sources(min_day, project_path, false, true);
    merge_edit_maps(&mut edits, codex_edits);
    meta.scanned_files += codex_meta.scanned_files;
    meta.events += codex_meta.events;
    meta.data_roots.append(&mut codex_meta.data_roots);

    let opencode_edits = scan_opencode_edits(min_day, project_path, &mut meta);
    merge_edit_maps(&mut edits, opencode_edits);

    let cursor_edits = scan_cursor_composer_edits(min_day, project_path, &mut meta);
    merge_edit_maps(&mut edits, cursor_edits);

    let (_, agy_edits) = scan_antigravity_sources(min_day, project_path, false, true, &mut meta);
    merge_edit_maps(&mut edits, agy_edits);

    let (_, cb_edits) = scan_codebuddy_sources(min_day, project_path, false, true, &mut meta);
    merge_edit_maps(&mut edits, cb_edits);

    let (_, dsh_edits) = scan_dsh_sources(min_day, project_path, false, true, &mut meta);
    merge_edit_maps(&mut edits, dsh_edits);

    (edits, meta)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn path_matches_project_prefix() {
        assert!(path_matches_project(
            "/Users/a/proj/src/a.ts",
            Some("/Users/a/proj")
        ));
        assert!(path_matches_project("/Users/a/proj", Some("/Users/a/proj")));
        assert!(!path_matches_project(
            "/Users/a/proj-other",
            Some("/Users/a/proj")
        ));
        assert!(path_matches_project("/any", None));
    }

    #[test]
    fn count_apply_patch_lines_ignores_headers() {
        let patch = "*** Begin Patch\n*** Update File: a.rs\n@@\n-old\n+new\n+new2\n*** End Patch\n";
        assert_eq!(count_apply_patch_lines(patch), (2, 1));
    }

    #[test]
    fn extract_codex_last_token_usage_reads_last_not_total() {
        let v = json!({
            "type": "event_msg",
            "timestamp": "2026-06-21T15:13:51.111Z",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": {
                        "input_tokens": 99999,
                        "cached_input_tokens": 1,
                        "output_tokens": 1,
                        "total_tokens": 100001
                    },
                    "last_token_usage": {
                        "input_tokens": 100,
                        "cached_input_tokens": 40,
                        "output_tokens": 10,
                        "total_tokens": 110
                    }
                }
            }
        });
        let acc = extract_codex_last_token_usage(&v).unwrap();
        assert_eq!(acc.input, 100);
        assert_eq!(acc.output, 10);
        assert_eq!(acc.cache_read, 40);
    }

    #[test]
    fn composer_workspace_path_from_uri() {
        let c = json!({
            "workspaceIdentifier": {
                "uri": { "fsPath": "/Users/sjl/Documents/github/wise-tui" }
            }
        });
        assert_eq!(
            composer_workspace_path(&c).as_deref(),
            Some("/Users/sjl/Documents/github/wise-tui")
        );
    }

    #[test]
    fn parse_antigravity_transcript_tokens_and_edits() {
        let line = json!({
            "created_at": "2026-12-12T12:39:45Z",
            "input_tokens": 2059,
            "cache_read_tokens": 16713,
            "output_tokens": 360,
            "tool_calls": [
                {
                    "name": "edit_file",
                    "arguments": {
                        "Path": "/repo/a.ts",
                        "Target": "const a = 1;\nconst b = 2;",
                        "Replacement": "const a = 1;\nconst b = 3;\nconst c = 4;"
                    }
                },
                {
                    "name": "write_file",
                    "arguments": {
                        "Path": "/repo/b.ts",
                        "Content": "line1\nline2"
                    }
                }
            ]
        })
        .to_string();
        let min_day = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        let (_day, tok, edit) =
            parse_antigravity_transcript_line(&line, min_day, true, true).unwrap();
        let tok = tok.unwrap();
        assert_eq!(tok.input, 2059);
        assert_eq!(tok.cache_read, 16713);
        assert_eq!(tok.output, 360);
        let edit = edit.unwrap();
        assert_eq!(edit.diffs, 2);
        assert_eq!(edit.lines_added, 4); // 2 added in edit_file + 2 added in write_file
        assert_eq!(edit.lines_removed, 1);
    }

    #[test]
    fn extract_codebuddy_token_usage_splits_cache_and_uncached() {
        let v = json!({
            "message": {
                "usage": {
                    "input_tokens": 24453,
                    "output_tokens": 105
                }
            },
            "providerData": {
                "rawUsage": {
                    "prompt_tokens": 24453,
                    "completion_tokens": 105,
                    "prompt_cache_hit_tokens": 10000,
                    "prompt_cache_miss_tokens": 14453,
                    "cache_creation_input_tokens": 0
                }
            }
        });
        let acc = extract_codebuddy_token_usage(&v).unwrap();
        assert_eq!(acc.input, 14453);
        assert_eq!(acc.cache_read, 10000);
        assert_eq!(acc.output, 105);
    }

    #[test]
    fn extract_dsh_token_usage_supports_camel_and_snake_case() {
        let data = json!({
            "message": {
                "usage": {
                    "inputTokens": 5000,
                    "cachedInputTokens": 2000,
                    "outputTokens": 300
                }
            }
        });
        let acc = extract_dsh_token_usage(&data).unwrap();
        assert_eq!(acc.input, 3000);
        assert_eq!(acc.cache_read, 2000);
        assert_eq!(acc.output, 300);
    }

    #[test]
    fn extract_generic_edit_tool_handles_multi_replace_and_codebuddy_edit() {
        let multi = json!({
            "ReplacementChunks": [
                { "TargetContent": "a", "ReplacementContent": "a1\na2" },
                { "TargetContent": "b\nc", "ReplacementContent": "b" }
            ]
        });
        assert_eq!(
            extract_generic_edit_tool("multi_replace_file_content", &multi),
            Some((2, 2))
        );
        let cb_edit = json!({
            "old_string": "foo",
            "new_string": "bar\nbaz"
        });
        assert_eq!(extract_generic_edit_tool("Edit", &cb_edit), Some((2, 1)));
    }
}
