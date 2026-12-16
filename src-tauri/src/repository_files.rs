use crate::project_workspace_paths::expand_tilde_in_path;
use serde::Serialize;
use std::collections::{BTreeMap, BinaryHeap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};
use walkdir::WalkDir;

mod search_state;
pub(crate) use search_state::invalidate as invalidate_search_index;
use search_state::{PathIndex, SearchRequest};

/// Skip heavy / generated directories when walking a project tree.
fn should_skip_walk_dir(name: &str) -> bool {
    matches!(
        name,
        "node_modules"
            | ".git"
            | "dist"
            | "build"
            | "target"
            | ".next"
            | "__pycache__"
            | ".venv"
            | "venv"
            | ".idea"
            | ".vscode"
            | "coverage"
            | ".turbo"
            | ".nuxt"
            | ".output"
            | "out"
            | ".codegraph"
            | "vendor"
            | ".gradle"
            | ".cargo"
            | "Pods"
            | "DerivedData"
            | ".pnpm-store"
            | ".yarn"
            | ".cache"
            | ".tox"
            | ".mypy_cache"
            | ".pytest_cache"
            | ".ruff_cache"
            | ".parcel-cache"
            | ".sass-cache"
    )
}

/// Directories omitted from the lazy file-tree listing.
///
/// Recursive search / full walks still skip `dist` (it is generated and often huge),
/// but the explorer must surface the folder so users can browse build output.
fn should_hide_explorer_dir(name: &str) -> bool {
    name != "dist" && should_skip_walk_dir(name)
}

fn project_file_rel_path(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    if rel.as_os_str().is_empty() {
        return None;
    }
    Some(rel.to_string_lossy().replace('\\', "/"))
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepositoryExplorerEntry {
    path: String,
    is_dir: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompactDirListing {
    dir: String,
    entries: Vec<RepositoryExplorerEntry>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepositoryExplorerCompactChildren {
    entries: Vec<RepositoryExplorerEntry>,
    compact_dirs: Vec<CompactDirListing>,
}

fn searchable_walk_entry(
    entry: &walkdir::DirEntry,
    root_path: &Path,
) -> Option<(String, bool)> {
    if entry.depth() == 0 {
        return None;
    }
    let file_type = entry.file_type();
    let is_dir = file_type.is_dir();
    let is_file = file_type.is_file();
    if !is_dir && !is_file {
        return None;
    }
    let rel = project_file_rel_path(root_path, entry.path())?;
    Some((rel, is_dir))
}

/// Pre-parsed query representation so we avoid re-allocating per walked entry.
struct ParsedFileSearchQuery {
    raw: String,
    /// Java package style: dots turned into slashes when query has `.` and no `/`.
    dot_as_slash: Option<String>,
    /// Multi-segment slash query (e.g. `order/OrderService` skipping middle dirs).
    slash_segments: Vec<String>,
    /// Multi-token whitespace query (e.g. `order service`).
    space_tokens: Vec<String>,
    /// Lowercase chars for subsequence / CamelCase matching on filename.
    chars: Vec<char>,
}

impl ParsedFileSearchQuery {
    fn new(q: &str) -> Self {
        let dot_as_slash = if q.contains('.') && !q.contains('/') {
            let converted = q.replace('.', "/");
            if converted.contains('/') {
                Some(converted)
            } else {
                None
            }
        } else {
            None
        };
        let segment_query = dot_as_slash.as_deref().unwrap_or(q);
        let slash_segments: Vec<String> = if segment_query.contains('/') {
            segment_query
                .split('/')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect()
        } else {
            Vec::new()
        };
        let space_tokens: Vec<String> = if q.contains(char::is_whitespace) {
            q.split_whitespace().map(|s| s.to_string()).collect()
        } else {
            Vec::new()
        };
        let chars = if !q.contains('/') && space_tokens.is_empty() {
            q.chars().collect()
        } else {
            Vec::new()
        };
        Self {
            raw: q.to_string(),
            dot_as_slash,
            slash_segments,
            space_tokens,
            chars,
        }
    }
}

/// Ordered cross-level path segment match: each segment must appear in `rel_l` in order,
/// allowing arbitrary intermediate directories (e.g. `src/main/java/com/...`) in between.
fn matches_ordered_segments(rel_l: &str, segments: &[String]) -> bool {
    let mut cursor = 0usize;
    for seg in segments {
        let Some(pos) = rel_l[cursor..].find(seg.as_str()) else {
            return false;
        };
        cursor += pos + seg.len();
    }
    true
}

/// Subsequence match on filename (e.g. `osi` -> `orderserviceimpl.java`),
/// returning true if all query chars appear in order in `base_l`.
fn matches_filename_subsequence(base_l: &str, q_chars: &[char]) -> bool {
    if q_chars.len() < 2 || q_chars.len() > base_l.len() {
        return false;
    }
    let mut qi = 0usize;
    for ch in base_l.chars() {
        if ch == q_chars[qi] {
            qi += 1;
            if qi == q_chars.len() {
                return true;
            }
        }
    }
    false
}

/// Check if query matches CamelCase / word-boundary initials of the original filename
/// (e.g. `osi` -> `OrderServiceImpl.java` or `order_service_impl.rs`).
fn matches_filename_initials(base_orig: &str, q_chars: &[char]) -> bool {
    if q_chars.len() < 2 {
        return false;
    }
    let mut qi = 0usize;
    let mut prev_sep = true;
    let mut prev_lower = false;
    for ch in base_orig.chars() {
        if ch == '_' || ch == '-' || ch == '.' || ch == ' ' {
            prev_sep = true;
            prev_lower = false;
            continue;
        }
        let is_boundary = prev_sep || (prev_lower && ch.is_uppercase());
        if is_boundary {
            if let Some(lc) = ch.to_lowercase().next() {
                if lc == q_chars[qi] {
                    qi += 1;
                    if qi == q_chars.len() {
                        return true;
                    }
                }
            }
        }
        prev_sep = false;
        prev_lower = ch.is_lowercase();
    }
    false
}

fn score_repository_search_match(
    base_orig: &str,
    base_l: &str,
    rel_l: &str,
    parsed: &ParsedFileSearchQuery,
) -> Option<u8> {
    let q = parsed.raw.as_str();
    if base_l == q {
        return Some(0);
    }
    if base_l.starts_with(q) {
        return Some(1);
    }
    if base_l.contains(q) {
        return Some(2);
    }
    if rel_l.contains(q) {
        return Some(3);
    }
    // Java package dot notation: e.g. `com.acme.order.OrderService` -> `com/acme/order/orderservice`
    if let Some(ref dot_q) = parsed.dot_as_slash {
        if rel_l.contains(dot_q.as_str()) {
            return Some(3);
        }
    }
    // Multi-segment cross-level path: e.g. `order/OrderService` skipping `src/main/java/com/...`
    if parsed.slash_segments.len() >= 2 && matches_ordered_segments(rel_l, &parsed.slash_segments) {
        let last_in_base = parsed
            .slash_segments
            .last()
            .is_some_and(|last| base_l.contains(last.as_str()));
        return Some(if last_in_base { 4 } else { 5 });
    }
    // Multi-token whitespace query: e.g. `order service`
    if parsed.space_tokens.len() >= 2
        && parsed
            .space_tokens
            .iter()
            .all(|tok| rel_l.contains(tok.as_str()))
    {
        let last_in_base = parsed
            .space_tokens
            .last()
            .is_some_and(|last| base_l.contains(last.as_str()));
        return Some(if last_in_base { 4 } else { 5 });
    }
    // ASCII initials are necessarily a subsequence. Rule out misses before the
    // more expensive word-boundary scan. Unicode lowercasing may expand characters.
    let subsequence = matches_filename_subsequence(base_l, &parsed.chars);
    if (subsequence || !base_orig.is_ascii()) && matches_filename_initials(base_orig, &parsed.chars)
    {
        return Some(6);
    }
    (parsed.chars.len() >= 3 && subsequence).then_some(7)
}

fn sort_repository_search_results(entries: &mut [RepositoryExplorerEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.path.cmp(&b.path))
    });
}

/// Ranking key for the bounded top-K heap in `search_paths`.
/// Lower rank = better match: smaller score, then shorter path, then files/dirs tie-break.
#[derive(Clone, Eq, PartialEq)]
struct SearchCandidate {
    score: u8,
    path: String,
    is_dir: bool,
}

impl SearchCandidate {
    fn key(&self) -> (u8, usize, bool, &str) {
        (self.score, self.path.len(), !self.is_dir, &self.path)
    }
}

impl Ord for SearchCandidate {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.key().cmp(&other.key())
    }
}

impl PartialOrd for SearchCandidate {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

const FIRST_PREVIEW_DELAY: Duration = Duration::from_millis(75);

#[tauri::command]
pub(crate) fn cancel_repository_search(request_id: String) {
    search_state::cancel(&request_id);
}

#[tauri::command]
pub(crate) async fn search_repository_files(
    webview: tauri::Webview,
    root: String,
    query: String,
    relative_dir: Option<String>,
    request_id: Option<String>,
    on_progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<Vec<RepositoryExplorerEntry>, String> {
    let request = SearchRequest::register(request_id);
    let interactive = request.interactive();
    let progress = on_progress.map(|id| id.channel_on(webview));
    let result = tokio::task::spawn_blocking(move || {
        search_paths(
            root,
            query,
            relative_dir.unwrap_or_default(),
            &request,
            progress.map(|channel| {
                move |entries| {
                    let _ = channel.send(entries);
                }
            }),
        )
    })
    .await
    .map_err(|e| format!("仓库文件搜索任务异常: {e}"))?;
    if interactive {
        tokio::spawn(search_state::expire_idle_index());
    }
    result
}

#[cfg(test)]
fn search_repository_files_blocking(
    root: String,
    query: String,
    relative_dir: String,
) -> Result<Vec<RepositoryExplorerEntry>, String> {
    search_paths(
        root,
        query,
        relative_dir,
        &SearchRequest::default(),
        None::<fn(Vec<RepositoryExplorerEntry>)>,
    )
}

fn ranked_entries(heap: BinaryHeap<SearchCandidate>, limit: usize) -> Vec<RepositoryExplorerEntry> {
    heap.into_sorted_vec()
        .into_iter()
        .take(limit)
        .map(|c| RepositoryExplorerEntry {
            path: c.path,
            is_dir: c.is_dir,
        })
        .collect()
}

fn search_paths(
    root: String,
    query: String,
    relative_dir: String,
    request: &SearchRequest,
    mut preview: Option<impl FnOnce(Vec<RepositoryExplorerEntry>)>,
) -> Result<Vec<RepositoryExplorerEntry>, String> {
    const MAX_RESULTS: usize = 200;
    let root_path = expand_tilde_in_path(&root);
    let search_root = explorer_join_dir(&root_path, &relative_dir)?;
    if !search_root.is_dir() {
        return Err(format!("搜索目录不存在或不是目录：{relative_dir}"));
    }
    let q = query
        .trim()
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_lowercase();
    let mut index = PathIndex::acquire(
        &root_path,
        &search_root,
        request.interactive() && !q.is_empty(),
    );
    if q.is_empty() {
        let mut out = Vec::new();
        while out.len() < 50 {
            let Some((path, is_dir)) = index.next_path(request) else {
                break;
            };
            out.push(RepositoryExplorerEntry { path, is_dir });
        }
        sort_repository_search_results(&mut out);
        return Ok(out);
    }

    let parsed = ParsedFileSearchQuery::new(&q);
    let start = Instant::now();
    let mut heap: BinaryHeap<SearchCandidate> = BinaryHeap::with_capacity(MAX_RESULTS);
    let mut score = |path: &str, rel_l: &str, is_dir: bool| {
        let base = path.rsplit('/').next().unwrap();
        let base_l = rel_l.rsplit('/').next().unwrap();
        if let Some(score) = score_repository_search_match(base, base_l, rel_l, &parsed) {
            // Compare borrowed paths before allocating, especially for very broad queries.
            let key = (score, path.len(), !is_dir, path);
            if heap.len() < MAX_RESULTS || key < heap.peek().unwrap().key() {
                let candidate = SearchCandidate {
                    score,
                    path: path.to_owned(),
                    is_dir,
                };
                if heap.len() < MAX_RESULTS {
                    heap.push(candidate);
                } else {
                    *heap.peek_mut().unwrap() = candidate;
                }
            }
        }
        if preview.is_some() && !heap.is_empty() && start.elapsed() >= FIRST_PREVIEW_DELAY {
            preview.take().unwrap()(ranked_entries(heap.clone(), 20));
        }
    };

    // A cancelled walk resumes at its next entry. Always re-score the entire cached prefix
    // because a more specific query can promote a path outside the previous top 200.
    for (path, lower, is_dir) in index.paths() {
        if request.cancelled() {
            break;
        }
        score(path, lower, is_dir);
    }
    while let Some((path, is_dir)) = index.next_path(request) {
        let lower = path.to_lowercase();
        score(&path, &lower, is_dir);
        index.remember(&path, &lower, is_dir);
    }
    index.save();
    if request.cancelled() {
        return Ok(Vec::new());
    }
    Ok(ranked_entries(heap, MAX_RESULTS))
}

/// Extensions that are unlikely to contain searchable plain text.
fn should_skip_content_search_file(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "ico"
            | "bmp"
            | "svg"
            | "pdf"
            | "zip"
            | "gz"
            | "tar"
            | "rar"
            | "7z"
            | "jar"
            | "war"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "eot"
            | "mp3"
            | "mp4"
            | "mov"
            | "avi"
            | "wasm"
            | "exe"
            | "dll"
            | "so"
            | "dylib"
            | "bin"
            | "class"
            | "pyc"
            | "o"
            | "a"
            | "sqlite"
            | "db"
            | "lock"
    )
}

fn contains_case_insensitive_prelower(
    haystack: &str,
    needle_lower: &str,
    needle_is_ascii: bool,
) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if needle_is_ascii {
        let nb = needle_lower.as_bytes();
        let hb = haystack.as_bytes();
        if nb.len() > hb.len() {
            return false;
        }
        let first_lo = nb[0];
        let first_hi = first_lo.to_ascii_uppercase();
        let mut idx = 0usize;
        let last_start = hb.len() - nb.len();
        while idx <= last_start {
            let found = if first_lo == first_hi {
                memchr::memchr(first_lo, &hb[idx..=last_start])
            } else {
                memchr::memchr2(first_lo, first_hi, &hb[idx..=last_start])
            };
            let Some(offset) = found else {
                return false;
            };
            let pos = idx + offset;
            if hb[pos..pos + nb.len()].eq_ignore_ascii_case(nb) {
                return true;
            }
            idx = pos + 1;
        }
        false
    } else {
        !haystack.is_ascii() && haystack.to_lowercase().contains(needle_lower)
    }
}

/// 构造行预览，并返回匹配区间在最终 preview 中的 char 偏移 `(start, end)`。
///
/// 偏移在最终 preview（含可能的前后省略号、截断）上重新按 `chars()` 计数定位，
/// 与前端 `Array.from(preview)` 的 code point 切分保持一致；找不到匹配返回 `None`。
fn build_content_preview(
    line: &str,
    query: &str,
    max_len: usize,
) -> (String, Option<(usize, usize)>) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return (String::new(), None);
    }
    let lower = trimmed.to_lowercase();
    let q = query.to_lowercase();
    let Some(byte_idx) = lower.find(&q) else {
        return (truncate_utf8_chars(trimmed, max_len), None);
    };
    // Unicode lowercase may expand a character (e.g. İ). Map back to source offsets
    // before slicing so a long run of expanded characters cannot overrun the line.
    let chars: Vec<char> = trimmed.chars().collect();
    let (match_char, match_end) = if trimmed.is_ascii() {
        (byte_idx, byte_idx + q.len())
    } else {
        let mut source_offsets = chars
            .iter()
            .enumerate()
            .flat_map(|(i, ch)| ch.to_lowercase().map(move |_| i));
        let start = source_offsets
            .nth(lower[..byte_idx].chars().count())
            .unwrap_or(chars.len());
        let last = source_offsets
            .take(q.chars().count().saturating_sub(1))
            .last()
            .unwrap_or(start);
        (start, (last + 1).min(chars.len()))
    };
    let context = 24usize;
    let start = match_char.saturating_sub(context);
    let end = (match_end + context).min(chars.len());
    let mut slice: String = chars[start..end].iter().collect();
    if start > 0 {
        slice.insert(0, '…');
    }
    if end < chars.len() {
        slice.push('…');
    }
    let preview = truncate_utf8_chars(&slice, max_len);
    let offset = usize::from(start > 0);
    let range = (match_end - start + offset <= max_len)
        .then_some((match_char - start + offset, match_end - start + offset));
    (preview, range)
}

fn truncate_utf8_chars(s: &str, max_len: usize) -> String {
    if s.chars().count() <= max_len {
        return s.to_string();
    }
    s.chars().take(max_len).collect::<String>() + "…"
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepositoryFileContentMatch {
    path: String,
    line: u32,
    preview: String,
    /// 匹配区间在 `preview` 中的起始 char 偏移（与前端 code point 切分一致）。
    #[serde(skip_serializing_if = "Option::is_none")]
    match_start: Option<u32>,
    /// 匹配区间在 `preview` 中的结束 char 偏移（exclusive）。
    #[serde(skip_serializing_if = "Option::is_none")]
    match_end: Option<u32>,
}

#[cfg(test)]
fn search_repository_file_contents_blocking(
    root: String,
    query: String,
    relative_dir: String,
) -> Result<Vec<RepositoryFileContentMatch>, String> {
    search_contents(
        root,
        query,
        relative_dir,
        &SearchRequest::default(),
        None::<fn(Vec<RepositoryFileContentMatch>)>,
    )
}

fn search_contents(
    root: String,
    query: String,
    relative_dir: String,
    request: &SearchRequest,
    mut preview: Option<impl FnOnce(Vec<RepositoryFileContentMatch>)>,
) -> Result<Vec<RepositoryFileContentMatch>, String> {
    const MAX_RESULTS: usize = 80;
    const MAX_FILE_BYTES: u64 = 512 * 1024;
    const MAX_LINE_BYTES: usize = 8192;
    let start = Instant::now();

    let root_path = expand_tilde_in_path(&root);
    if !root_path.is_dir() {
        return Err("Not a directory".to_string());
    }

    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }

    // 搜索起始目录：仓库根 + relative_dir（空=整个仓库）。
    // explorer_join_dir 内部经 safe_join_repository_root 校验拒绝 `..`/绝对路径，并保证拼接结果在仓库根下。
    let search_root = explorer_join_dir(&root_path, &relative_dir)?;
    if !search_root.is_dir() {
        return Err(format!("搜索目录不存在或不是目录：{relative_dir}"));
    }

    let walker = WalkDir::new(&search_root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() && should_skip_walk_dir(&e.file_name().to_string_lossy()) {
                return false;
            }
            true
        });

    let mut out: Vec<RepositoryFileContentMatch> = Vec::new();
    let q_lower = q.to_lowercase();
    let q_is_ascii = q_lower.is_ascii();
    let mut line_buf = String::with_capacity(512);

    for entry in walker.filter_map(|e| e.ok()) {
        if request.cancelled() || out.len() >= MAX_RESULTS {
            break;
        }
        if preview.is_some() && !out.is_empty() && start.elapsed() >= FIRST_PREVIEW_DELAY {
            preview.take().unwrap()(out.clone());
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if should_skip_content_search_file(path) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() == 0 || meta.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(file) = fs::File::open(path) else {
            continue;
        };
        // 单次打开：用 BufReader 首个 8KB 缓冲区做 NUL 二进制嗅探，省去二次 open + 二次 stat + 8KB Vec 分配。
        let mut reader = BufReader::with_capacity(8192, file);
        let Ok(peek) = reader.fill_buf() else {
            continue;
        };
        if memchr::memchr(0, peek).is_some() {
            continue;
        }
        let Some(rel) = project_file_rel_path(&root_path, path) else {
            continue;
        };

        let mut line_no: u32 = 0;
        loop {
            if request.cancelled() || out.len() >= MAX_RESULTS {
                break;
            }
            line_buf.clear();
            match reader.read_line(&mut line_buf) {
                Ok(0) => break,
                Ok(_) => {}
                Err(_) => break,
            }
            line_no = line_no.saturating_add(1);
            let line = line_buf.trim_end_matches(&['\n', '\r'][..]);
            if line.len() > MAX_LINE_BYTES {
                continue;
            }
            if !contains_case_insensitive_prelower(line, &q_lower, q_is_ascii) {
                continue;
            }
            let (preview, match_range) = build_content_preview(line, q, 160);
            out.push(RepositoryFileContentMatch {
                path: rel.clone(),
                line: line_no,
                preview,
                match_start: match_range.map(|(s, _)| s as u32),
                match_end: match_range.map(|(_, e)| e as u32),
            });
        }
    }

    if request.cancelled() {
        return Ok(Vec::new());
    }
    Ok(out)
}

/// Search plain-text file contents under a repository root (for global search).
///
/// `relative_dir` 为仓库相对目录，限定搜索范围；`None`/空串表示整个仓库。
#[tauri::command]
pub(crate) async fn search_repository_file_contents(
    webview: tauri::Webview,
    root: String,
    query: String,
    relative_dir: Option<String>,
    request_id: Option<String>,
    on_progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<Vec<RepositoryFileContentMatch>, String> {
    let request = SearchRequest::register(request_id);
    let progress = on_progress.map(|id| id.channel_on(webview));
    tokio::task::spawn_blocking(move || {
        search_contents(
            root,
            query,
            relative_dir.unwrap_or_default(),
            &request,
            progress.map(|channel| {
                move |entries| {
                    let _ = channel.send(entries);
                }
            }),
        )
    })
    .await
    .map_err(|e| format!("文件内容搜索任务异常: {e}"))?
}

/// Join `relative_path` under repository root; rejects `..` and absolute paths.
fn safe_join_repository_root(repo_root: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let rel = relative_path.trim();
    if rel.is_empty() {
        return Err("相对路径不能为空".into());
    }
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err("必须使用仓库相对路径".into());
    }
    let mut out = repo_root.to_path_buf();
    for c in rel_path.components() {
        match c {
            Component::ParentDir => return Err("路径不允许包含 ..".into()),
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::RootDir | Component::Prefix(_) => return Err("路径非法".into()),
        }
    }
    Ok(out)
}

fn assert_resolved_path_under_repo(repo_canon: &Path, path: &Path) -> Result<(), String> {
    let canon = path
        .canonicalize()
        .map_err(|e| format!("解析路径失败: {e}"))?;
    if !canon.starts_with(repo_canon) {
        return Err("路径越界".into());
    }
    Ok(())
}

/// Paths joined via `safe_join_repository_root` / `explorer_join_dir` only — no per-expand canonicalize.
fn assert_joined_path_under_repo(repo_root: &Path, joined: &Path) -> Result<(), String> {
    if !joined.starts_with(repo_root) {
        return Err("路径越界".into());
    }
    Ok(())
}

/// Whether `path` exists on this machine and is a directory (used before opening file tree).
#[tauri::command]
pub(crate) fn path_is_accessible_directory(path: String) -> bool {
    let trimmed = path.trim();
    !trimmed.is_empty() && expand_tilde_in_path(trimmed).is_dir()
}

fn explorer_root_error_message(root: &str, root_path: &Path) -> String {
    let display = root.trim();
    if display.is_empty() {
        return "仓库路径为空".to_string();
    }
    if !root_path.exists() {
        return format!(
            "仓库路径在本机不存在：{display}。若刚换电脑或复制了 ~/.wise，请在本机重新选择该仓库文件夹（侧栏添加/关联仓库）。"
        );
    }
    if !root_path.is_dir() {
        return format!("路径不是目录：{display}");
    }
    format!("无法打开仓库目录：{display}")
}

fn explorer_join_dir(repo_root: &Path, relative_dir: &str) -> Result<PathBuf, String> {
    let rel = relative_dir.trim().trim_start_matches('/').trim_end_matches('/');
    if rel.is_empty() {
        Ok(repo_root.to_path_buf())
    } else {
        safe_join_repository_root(repo_root, rel)
    }
}

/// List immediate children of one directory for lazy explorer tree expansion.
#[tauri::command]
pub(crate) async fn list_repository_explorer_children(
    root: String,
    relative_dir: String,
    directories_only: Option<bool>,
) -> Result<Vec<RepositoryExplorerEntry>, String> {
    crate::blocking_ipc::run_blocking("list_repository_explorer_children", move || {
        list_children(root, relative_dir, directories_only.unwrap_or(false))
    })
    .await
}

fn list_repository_explorer_children_blocking(
    root: String,
    relative_dir: String,
) -> Result<Vec<RepositoryExplorerEntry>, String> {
    list_children(root, relative_dir, false)
}

fn list_children(
    root: String,
    relative_dir: String,
    directories_only: bool,
) -> Result<Vec<RepositoryExplorerEntry>, String> {
    const MAX_CHILDREN: usize = 4_000;

    let root_path = expand_tilde_in_path(&root);
    if !root_path.is_dir() {
        return Err(explorer_root_error_message(&root, &root_path));
    }
    // Do not canonicalize here — it can block on `.cursor`, symlinks, or network roots and freeze the UI.
    let dir_path = explorer_join_dir(&root_path, &relative_dir)?;
    if !dir_path.is_dir() {
        return Err("目录不存在".into());
    }
    assert_joined_path_under_repo(&root_path, &dir_path)?;

    let mut out: Vec<RepositoryExplorerEntry> = Vec::new();
    let read_dir = fs::read_dir(&dir_path).map_err(|e| format!("读取目录失败: {e}"))?;
    for entry in read_dir {
        if out.len() >= MAX_CHILDREN {
            break;
        }
        let entry = entry.map_err(|e| format!("读取目录项失败: {e}"))?;
        let file_type = entry.file_type().map_err(|e| format!("读取类型失败: {e}"))?;
        if directories_only && !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        if file_type.is_dir() && should_hide_explorer_dir(&name) {
            continue;
        }
        let rel = if relative_dir.trim().trim_matches('/').is_empty() {
            name.clone()
        } else {
            format!(
                "{}/{}",
                relative_dir.trim().trim_matches('/'),
                name
            )
        };
        out.push(RepositoryExplorerEntry {
            path: rel,
            is_dir: file_type.is_dir(),
        });
    }

    out.sort_by(|a, b| match a.path.cmp(&b.path) {
        std::cmp::Ordering::Equal => a.is_dir.cmp(&b.is_dir),
        o => o,
    });
    Ok(out)
}

/// Fast single-child directory probe: reads at most 2 visible entries from `dir_path`.
/// Returns `Some(only_child_entry)` iff the directory contains exactly one visible entry and it is a directory.
fn peek_single_child_dir(dir_path: &Path, dir_rel: &str) -> Option<RepositoryExplorerEntry> {
    let read_dir = fs::read_dir(dir_path).ok()?;
    let mut only_dir: Option<String> = None;
    for entry in read_dir {
        let entry = entry.ok()?;
        let file_type = entry.file_type().ok()?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let is_dir = file_type.is_dir();
        if is_dir && should_hide_explorer_dir(&name) {
            continue;
        }
        if !is_dir {
            return None;
        }
        if only_dir.is_some() {
            return None;
        }
        only_dir = Some(name);
    }
    let child_name = only_dir?;
    let child_rel = if dir_rel.is_empty() {
        child_name
    } else {
        format!("{dir_rel}/{child_name}")
    };
    Some(RepositoryExplorerEntry {
        path: child_rel,
        is_dir: true,
    })
}

/// List immediate children of one directory AND pre-peek single-child directory chains
/// (e.g. `src/main/java/com/example/app`) so Java-style deep packages collapse in one IPC round-trip.
#[tauri::command]
pub(crate) async fn list_repository_explorer_children_compact(
    root: String,
    relative_dir: String,
) -> Result<RepositoryExplorerCompactChildren, String> {
    crate::blocking_ipc::run_blocking("list_repository_explorer_children_compact", move || {
        list_repository_explorer_children_compact_blocking(root, relative_dir)
    })
    .await
}

fn list_repository_explorer_children_compact_blocking(
    root: String,
    relative_dir: String,
) -> Result<RepositoryExplorerCompactChildren, String> {
    const MAX_COMPACT_CHAIN_DEPTH: usize = 32;
    const MAX_DIRS_TO_PEEK: usize = 64;

    let entries = list_repository_explorer_children_blocking(root.clone(), relative_dir.clone())?;
    let root_path = expand_tilde_in_path(&root);
    let mut compact_dirs: Vec<CompactDirListing> = Vec::new();

    let dir_entries: Vec<&RepositoryExplorerEntry> = entries.iter().filter(|e| e.is_dir).collect();
    if dir_entries.len() <= MAX_DIRS_TO_PEEK {
        for dir_entry in dir_entries {
            let mut current_rel = dir_entry.path.clone();
            for _ in 0..MAX_COMPACT_CHAIN_DEPTH {
                let Ok(current_path) = explorer_join_dir(&root_path, &current_rel) else {
                    break;
                };
                let Some(only_child) = peek_single_child_dir(&current_path, &current_rel) else {
                    break;
                };
                let next_rel = only_child.path.clone();
                compact_dirs.push(CompactDirListing {
                    dir: current_rel,
                    entries: vec![only_child],
                });
                current_rel = next_rel;
            }
        }
    }

    Ok(RepositoryExplorerCompactChildren {
        entries,
        compact_dirs,
    })
}

/// List a bounded subtree of directories under `relative_dir` in BFS order for recursive expand.
#[tauri::command]
pub(crate) async fn list_repository_explorer_subtree(
    root: String,
    relative_dir: String,
) -> Result<Vec<CompactDirListing>, String> {
    crate::blocking_ipc::run_blocking("list_repository_explorer_subtree", move || {
        list_repository_explorer_subtree_blocking(root, relative_dir)
    })
    .await
}

fn list_repository_explorer_subtree_blocking(
    root: String,
    relative_dir: String,
) -> Result<Vec<CompactDirListing>, String> {
    const MAX_SUBTREE_DIRS: usize = 200;
    const MAX_SUBTREE_DEPTH: usize = 32;

    let normalized_start = relative_dir.trim().trim_matches('/').to_string();
    let mut queue: VecDeque<(String, usize)> = VecDeque::new();
    queue.push_back((normalized_start, 0));
    let mut listings: Vec<CompactDirListing> = Vec::new();

    while let Some((dir, depth)) = queue.pop_front() {
        if listings.len() >= MAX_SUBTREE_DIRS {
            break;
        }
        let entries = list_repository_explorer_children_blocking(root.clone(), dir.clone())?;
        if depth < MAX_SUBTREE_DEPTH {
            for entry in &entries {
                if entry.is_dir && listings.len() + queue.len() < MAX_SUBTREE_DIRS {
                    queue.push_back((entry.path.clone(), depth + 1));
                }
            }
        }
        listings.push(CompactDirListing { dir, entries });
    }

    Ok(listings)
}

/// List files and directories (including empty folders) for explorer tree UI.
#[tauri::command]
pub(crate) async fn list_repository_explorer_entries(
    root: String,
) -> Result<Vec<RepositoryExplorerEntry>, String> {
    tokio::task::spawn_blocking(move || list_repository_explorer_entries_blocking(root))
        .await
        .map_err(|e| format!("仓库条目枚举任务异常: {e}"))?
}

/// `list_repository_explorer_entries` 的同步实现：大仓库（上限 40 万条目）的 WalkDir
/// 遍历是纯同步 IO，放在 `spawn_blocking` 中执行以免阻塞 tokio 运行时。
fn list_repository_explorer_entries_blocking(
    root: String,
) -> Result<Vec<RepositoryExplorerEntry>, String> {
    const MAX_SCAN_ENTRIES: usize = 400_000;
    const MAX_RESULTS: usize = 30_000;

    let root_path = expand_tilde_in_path(&root);
    if !root_path.is_dir() {
        return Err(explorer_root_error_message(&root, &root_path));
    }
    let root_path = root_path
        .canonicalize()
        .map_err(|e| explorer_root_error_message(&root, &root_path) + &format!(" ({e})"))?;

    let walker = WalkDir::new(&root_path)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() && should_skip_walk_dir(&e.file_name().to_string_lossy()) {
                return false;
            }
            true
        });

    let mut scanned: usize = 0;
    let mut seen: BTreeMap<String, bool> = BTreeMap::new();

    for entry in walker.filter_map(|e| e.ok()) {
        scanned += 1;
        if scanned > MAX_SCAN_ENTRIES || seen.len() >= MAX_RESULTS {
            break;
        }
        let Some(rel) = project_file_rel_path(&root_path, entry.path()) else {
            continue;
        };
        if entry.file_type().is_dir() {
            seen.insert(rel, true);
        } else if entry.file_type().is_file() {
            seen.insert(rel, false);
        }
    }

    // BTreeMap 已按唯一 path 严格升序排列，直接收集即可，省去冗余二次排序。
    let out: Vec<RepositoryExplorerEntry> = seen
        .into_iter()
        .map(|(path, is_dir)| RepositoryExplorerEntry { path, is_dir })
        .collect();
    Ok(out)
}

/// Create an empty file under the repository (parent directories are created if missing).
#[tauri::command]
pub(crate) fn create_repository_file(root: String, relative_path: String) -> Result<(), String> {
    let root_pb = PathBuf::from(&root);
    if !root_pb.is_dir() {
        return Err("仓库根目录无效".into());
    }
    let base = root_pb
        .canonicalize()
        .map_err(|e| format!("解析仓库路径失败: {e}"))?;
    let full = safe_join_repository_root(&base, &relative_path)?;
    if full.exists() {
        return Err("目标已存在".into());
    }
    let parent = full.parent().ok_or_else(|| "无效文件路径".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败: {e}"))?;
    let canon_parent = parent
        .canonicalize()
        .map_err(|e| format!("解析父目录失败: {e}"))?;
    if !canon_parent.starts_with(&base) {
        return Err("路径越界".into());
    }
    fs::File::create(&full).map_err(|e| format!("创建文件失败: {e}"))?;
    assert_resolved_path_under_repo(&base, &full)?;
    invalidate_search_index();
    Ok(())
}

/// Create a directory under the repository (`relative_path` is the new folder path).
#[tauri::command]
pub(crate) fn create_repository_directory(
    root: String,
    relative_path: String,
) -> Result<(), String> {
    let root_pb = PathBuf::from(&root);
    if !root_pb.is_dir() {
        return Err("仓库根目录无效".into());
    }
    let base = root_pb
        .canonicalize()
        .map_err(|e| format!("解析仓库路径失败: {e}"))?;
    let full = safe_join_repository_root(&base, &relative_path)?;
    if full.exists() {
        return Err("目标已存在".into());
    }
    fs::create_dir_all(&full).map_err(|e| format!("创建目录失败: {e}"))?;
    assert_resolved_path_under_repo(&base, &full)?;
    invalidate_search_index();
    Ok(())
}

/// Delete a file or directory under the repository (directories are removed recursively).
#[tauri::command]
pub(crate) async fn delete_repository_entry(
    root: String,
    relative_path: String,
) -> Result<(), String> {
    crate::blocking_ipc::run_blocking("delete_repository_entry", move || {
        delete_repository_entry_blocking(root, relative_path)
    })
    .await
}

pub(crate) fn delete_repository_entry_blocking(
    root: String,
    relative_path: String,
) -> Result<(), String> {
    let root_pb = PathBuf::from(&root);
    if !root_pb.is_dir() {
        return Err("仓库根目录无效".into());
    }
    let base = root_pb
        .canonicalize()
        .map_err(|e| format!("解析仓库路径失败: {e}"))?;
    let full = safe_join_repository_root(&base, &relative_path)?;
    if !full.exists() {
        return Err("路径不存在".into());
    }
    assert_resolved_path_under_repo(&base, &full)?;
    let meta = fs::symlink_metadata(&full).map_err(|e| format!("读取路径信息失败: {e}"))?;
    if meta.is_dir() {
        fs::remove_dir_all(&full).map_err(|e| format!("删除目录失败: {e}"))?;
    } else if meta.is_file() || meta.file_type().is_symlink() {
        fs::remove_file(&full).map_err(|e| format!("删除文件失败: {e}"))?;
    } else {
        return Err("不支持的文件类型".into());
    }
    invalidate_search_index();
    Ok(())
}

/// Rename/move a file or directory within the repository root.
///
/// Both source and destination are validated via `safe_join_repository_root`,
/// which rejects absolute paths and `..` traversal. The source must exist; the
/// destination must NOT exist (avoids silent overwrite of unrelated entries).
/// Cross-directory renames are supported (the new parent must already exist).
#[tauri::command]
pub(crate) fn rename_repository_entry(
    root: String,
    old_relative_path: String,
    new_relative_path: String,
) -> Result<(), String> {
    let root_pb = PathBuf::from(&root);
    if !root_pb.is_dir() {
        return Err("仓库根目录无效".into());
    }
    let base = root_pb
        .canonicalize()
        .map_err(|e| format!("解析仓库路径失败: {e}"))?;
    let src = safe_join_repository_root(&base, &old_relative_path)?;
    let dst = safe_join_repository_root(&base, &new_relative_path)?;
    // 同源/同目标（仅大小写等价的同路径）应视作无效，避免静默 no-op。
    if src == dst {
        return Err("新路径与原路径相同".into());
    }
    if !src.exists() {
        return Err("源路径不存在".into());
    }
    if dst.exists() {
        return Err("目标已存在".into());
    }
    // 校验拼接后路径仍位于仓库根下（dst 尚未存在，故不能用 canonicalize 的 assert_resolved_*；
    // safe_join_repository_root 已禁止 `..` 与绝对路径，starts_with 边界检查足够）。
    assert_joined_path_under_repo(&base, &src)?;
    assert_joined_path_under_repo(&base, &dst)?;
    // 目标父目录必须存在：rename 不会自动创建父目录，避免误把空文件散落到拼错的路径下。
    let dst_parent = dst
        .parent()
        .ok_or_else(|| "无效的目标路径".to_string())?;
    if !dst_parent.exists() {
        return Err(format!(
            "目标父目录不存在：{}",
            new_relative_path
                .rsplit_once('/')
                .map(|(p, _)| p)
                .unwrap_or("")
        ));
    }
    fs::rename(&src, &dst).map_err(|e| format!("重命名失败: {e}"))?;
    invalidate_search_index();
    Ok(())
}

#[cfg(test)]
mod repository_search_tests {
    use super::*;
    use std::fs;

    #[test]
    fn search_repository_files_includes_directories() {
        let root = std::env::temp_dir().join("wise-repo-search-dir-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src/components")).unwrap();
        fs::write(root.join("src/components/App.tsx"), "export {}").unwrap();

        let results = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "components".into(),
            String::new(),
        )
        .expect("search");

        assert!(
            results.iter().any(|entry| entry.is_dir && entry.path == "src/components"),
            "expected directory match: {results:?}",
        );
        assert!(
            results.iter().any(|entry| !entry.is_dir && entry.path == "src/components/App.tsx"),
            "expected file match: {results:?}",
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn search_repository_files_strips_leading_slash_for_multi_level_paths() {
        let root = std::env::temp_dir().join("wise-repo-search-leading-slash-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src/core")).unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("src/core/index.ts"), "export const core = true;").unwrap();
        fs::write(root.join("src/core/util.ts"), "export const util = true;").unwrap();
        fs::write(root.join("docs/notes.md"), "core stuff").unwrap();

        // 带前导斜杠的多级路径 `/core/index` 应当与 `core/index` 命中相同结果集。
        let with_slash = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "/core/index".into(),
            String::new(),
        )
        .expect("leading-slash search");
        let without_slash = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "core/index".into(),
            String::new(),
        )
        .expect("plain search");

        let with_paths: Vec<&str> = with_slash.iter().map(|e| e.path.as_str()).collect();
        let without_paths: Vec<&str> = without_slash.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(
            with_paths, without_paths,
            "leading slash must not change results"
        );
        assert!(
            with_slash
                .iter()
                .any(|entry| !entry.is_dir && entry.path == "src/core/index.ts"),
            "expected multi-level match: {with_slash:?}",
        );
        // docs/notes.md 包含 `core` 但不含 `core/index`，不应被命中。
        assert!(
            !with_slash.iter().any(|entry| entry.path == "docs/notes.md"),
            "docs/notes.md must not match /core/index: {with_slash:?}",
        );

        // 多余的前导斜杠也应被全部吃掉。
        let extra_slashes = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "///core".into(),
            String::new(),
        )
        .expect("extra-slashes search");
        assert!(
            extra_slashes
                .iter()
                .any(|entry| entry.path == "src/core"),
            "expected src/core directory match: {extra_slashes:?}",
        );

        // 只有 `/` 的查询应被视作空查询，退化为列目录而非返回空。
        let only_slash = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "/".into(),
            String::new(),
        )
        .expect("only-slash search");
        assert!(
            !only_slash.is_empty(),
            "/ alone must behave as empty query and list root contents"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn search_repository_files_scopes_to_relative_dir() {
        let root = std::env::temp_dir().join("wise-repo-search-scope-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("src/widget.ts"), "export {}").unwrap();
        fs::write(root.join("docs/widget.md"), "# widget").unwrap();

        // 限定到 src/ 搜索 "widget"：只应命中 src/widget.ts，不命中 docs/widget.md。
        let results = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "widget".into(),
            "src".into(),
        )
        .expect("scoped search");

        assert!(
            results.iter().any(|entry| !entry.is_dir && entry.path == "src/widget.ts"),
            "expected scoped file match: {results:?}",
        );
        assert!(
            !results.iter().any(|entry| entry.path == "docs/widget.md"),
            "docs/ must be excluded when scoped to src/: {results:?}",
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn search_repository_files_finds_deep_java_files_despite_many_shallow_matches() {
        let root = std::env::temp_dir().join("wise-repo-search-deep-java-test");
        let _ = fs::remove_dir_all(&root);
        // Create 200+ decoy files under a shallow `order/` dir to ensure we never break early.
        fs::create_dir_all(root.join("aaa-order-decoy")).unwrap();
        for i in 0..220 {
            fs::write(root.join(format!("aaa-order-decoy/item_{i:03}.txt")), "x").unwrap();
        }
        // Deep 11-level Java package path
        let deep_dir = root.join("zzz-module/src/main/java/com/acme/platform/domain/order/service/impl");
        fs::create_dir_all(&deep_dir).unwrap();
        fs::write(deep_dir.join("OrderServiceImpl.java"), "class OrderServiceImpl {}").unwrap();
        fs::write(deep_dir.join("Order.java"), "class Order {}").unwrap();

        // Exact filename match in deep dir must rank ahead of 220 shallow path-substring decoys.
        let results = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "Order.java".into(),
            String::new(),
        )
        .expect("deep exact search");
        assert_eq!(
            results.first().map(|e| e.path.as_str()),
            Some("zzz-module/src/main/java/com/acme/platform/domain/order/service/impl/Order.java"),
            "deep exact file must rank first: {results:?}",
        );

        // Even searching `order` must surface `Order.java` and `OrderServiceImpl.java` ahead of path-only decoys.
        let broad = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "order".into(),
            String::new(),
        )
        .expect("broad order search");
        assert!(
            broad.iter().take(5).any(|e| e.path.ends_with("/Order.java")),
            "deep Order.java must not be drowned out by 220 shallow decoys: {:?}",
            broad.iter().take(10).collect::<Vec<_>>(),
        );

        // Cross-level slash query skipping `src/main/java/com/acme/...`
        let cross_level = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "zzz-module/OrderServiceImpl".into(),
            String::new(),
        )
        .expect("cross-level search");
        assert!(
            cross_level.iter().any(|e| e.path.ends_with("OrderServiceImpl.java")),
            "expected cross-level match: {cross_level:?}",
        );

        // Java package dot query
        let java_pkg = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "com.acme.platform.OrderServiceImpl".into(),
            String::new(),
        )
        .expect("java dot query");
        assert!(
            java_pkg.iter().any(|e| e.path.ends_with("OrderServiceImpl.java")),
            "expected java dot package match: {java_pkg:?}",
        );

        // CamelCase initials query `OSI` -> `OrderServiceImpl.java`
        let camel = search_repository_files_blocking(
            root.to_string_lossy().to_string(),
            "OSI".into(),
            String::new(),
        )
        .expect("camelCase initials query");
        assert!(
            camel.iter().any(|e| e.path.ends_with("OrderServiceImpl.java")),
            "expected CamelCase match for OSI: {camel:?}",
        );

        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod content_search_tests {
    use super::*;
    use std::fs;

    #[test]
    fn search_repository_file_contents_finds_line_and_preview() {
        let root = std::env::temp_dir().join("wise-content-search-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("src/hello.ts"),
            "export const alpha = 1;\nexport const beta = 2;\n",
        )
        .unwrap();

        let matches = search_repository_file_contents_blocking(
            root.to_string_lossy().to_string(),
            "beta".into(),
            String::new(),
        )
        .expect("search");
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].path, "src/hello.ts");
        assert_eq!(matches[0].line, 2);
        assert!(matches[0].preview.contains("beta"));
        // 偏移指向 preview 中的 "beta" 子串（按 char 计数）。
        let preview_chars: Vec<char> = matches[0].preview.chars().collect();
        let ms = matches[0].match_start.expect("match_start") as usize;
        let me = matches[0].match_end.expect("match_end") as usize;
        assert_eq!(&preview_chars[ms..me].iter().collect::<String>(), "beta");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn search_repository_file_contents_scopes_to_relative_dir() {
        let root = std::env::temp_dir().join("wise-content-search-scope-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(
            root.join("src/hello.ts"),
            "export const scoped = 1;\n",
        )
        .unwrap();
        fs::write(
            root.join("docs/hello.md"),
            "export const scoped = 2;\n",
        )
        .unwrap();

        // 限定 src 子目录：只命中 src/hello.ts，不命中 docs/hello.md。
        let matches = search_repository_file_contents_blocking(
            root.to_string_lossy().to_string(),
            "scoped".into(),
            "src".to_string(),
        )
        .expect("scoped search");
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].path, "src/hello.ts");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn build_content_preview_handles_expanding_case_before_match() {
        let line = format!("{}目标", "İ".repeat(100));
        let (preview, range) = build_content_preview(&line, "目标", 160);
        assert!(preview.ends_with("目标"));
        assert_eq!(range, Some((25, 27)));
    }

    #[test]
    fn build_content_preview_truncates_long_lines() {
        let (preview, range) = build_content_preview(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "bbbb",
            20,
        );
        assert!(preview.chars().count() <= 21);
        // 无匹配时不含偏移。
        assert!(range.is_none());
    }

    #[test]
    fn build_content_preview_range_aligns_with_match_after_ellipsis() {
        // 匹配靠后，preview 开头会补省略号；偏移仍应指向最终 preview 中的匹配子串。
        let (preview, range) = build_content_preview(
            "prefix padding padding padding padding padding target suffix",
            "target",
            160,
        );
        let (start, end) = range.expect("range");
        let chars: Vec<char> = preview.chars().collect();
        assert_eq!(&chars[start..end].iter().collect::<String>(), "target");
    }
}

#[cfg(test)]
mod explorer_children_tests {
    use super::*;
    use std::fs;

    #[tokio::test]
    async fn lists_dot_cursor_commands_under_repo_root() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let entries = list_repository_explorer_children(
            root.to_string_lossy().to_string(),
            ".cursor".to_string(),
            None,
        )
        .await
        .expect("list .cursor");
        let commands = entries.iter().find(|e| e.path.ends_with("commands") && e.is_dir);
        assert!(commands.is_some(), "expected .cursor/commands entry: {entries:?}");

        let cmd_entries = list_repository_explorer_children(
            root.to_string_lossy().to_string(),
            ".cursor/commands".to_string(),
            None,
        )
        .await
        .expect("list .cursor/commands");
        assert!(
            cmd_entries.iter().any(|e| e.path.contains("trellis")),
            "expected files under .cursor/commands: {cmd_entries:?}"
        );
    }

    #[test]
    fn explorer_shows_dist_but_still_hides_node_modules() {
        assert!(!should_hide_explorer_dir("dist"));
        assert!(should_hide_explorer_dir("node_modules"));
        assert!(should_hide_explorer_dir(".git"));
        assert!(should_skip_walk_dir("dist"));
    }

    #[tokio::test]
    async fn lists_dist_directory_and_its_children() {
        let root = std::env::temp_dir().join("wise-explorer-dist-visible-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("dist/assets")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("dist/index.html"), "<html></html>").unwrap();
        fs::write(root.join("src.txt"), "ok").unwrap();

        let root_entries = list_repository_explorer_children(
            root.to_string_lossy().to_string(),
            String::new(),
            None,
        )
        .await
        .expect("list root");
        assert!(
            root_entries.iter().any(|e| e.is_dir && e.path == "dist"),
            "expected dist in explorer root: {root_entries:?}",
        );
        assert!(
            !root_entries.iter().any(|e| e.path == "node_modules"),
            "node_modules must stay hidden: {root_entries:?}",
        );

        let dirs = list_repository_explorer_children(
            root.to_string_lossy().to_string(),
            String::new(),
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(dirs.len(), 1);
        assert_eq!(dirs[0].path, "dist");

        let dist_entries = list_repository_explorer_children(
            root.to_string_lossy().to_string(),
            "dist".to_string(),
            None,
        )
        .await
        .expect("list dist");
        assert!(
            dist_entries
                .iter()
                .any(|e| !e.is_dir && e.path == "dist/index.html"),
            "expected dist/index.html: {dist_entries:?}",
        );
        assert!(
            dist_entries.iter().any(|e| e.is_dir && e.path == "dist/assets"),
            "expected dist/assets: {dist_entries:?}",
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn joined_dot_path_stays_under_repo_without_canonicalize() {
        let root = std::env::temp_dir().join("wise-explorer-join-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join(".cursor/commands")).unwrap();
        let joined = explorer_join_dir(&root, ".cursor/commands").unwrap();
        assert!(assert_joined_path_under_repo(&root, &joined).is_ok());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn compact_children_peeks_single_dir_java_package_chain() {
        let root = std::env::temp_dir().join("wise-explorer-compact-chain-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src/main/java/com/acme/order")).unwrap();
        fs::write(root.join("src/main/java/com/acme/order/App.java"), "").unwrap();
        fs::write(root.join("src/main/java/com/acme/order/Order.java"), "").unwrap();
        fs::write(root.join("pom.xml"), "<project/>").unwrap();

        let res = list_repository_explorer_children_compact_blocking(
            root.to_string_lossy().to_string(),
            String::new(),
        )
        .expect("compact root");

        assert_eq!(res.entries.len(), 2);
        let chain_dirs: Vec<&str> = res.compact_dirs.iter().map(|d| d.dir.as_str()).collect();
        assert_eq!(
            chain_dirs,
            vec![
                "src",
                "src/main",
                "src/main/java",
                "src/main/java/com",
                "src/main/java/com/acme",
            ],
            "expected full single-child dir chain pre-peeked: {chain_dirs:?}",
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn subtree_listing_loads_nested_java_dirs_in_one_call() {
        let root = std::env::temp_dir().join("wise-explorer-subtree-test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src/main/java/com/acme/controller")).unwrap();
        fs::create_dir_all(root.join("src/main/java/com/acme/service")).unwrap();
        fs::write(root.join("src/main/java/com/acme/controller/A.java"), "").unwrap();
        fs::write(root.join("src/main/java/com/acme/service/B.java"), "").unwrap();

        let listings = list_repository_explorer_subtree_blocking(
            root.to_string_lossy().to_string(),
            "src".to_string(),
        )
        .expect("subtree");

        let dirs: Vec<&str> = listings.iter().map(|l| l.dir.as_str()).collect();
        assert!(dirs.contains(&"src"));
        assert!(dirs.contains(&"src/main/java/com/acme"));
        assert!(dirs.contains(&"src/main/java/com/acme/controller"));
        assert!(dirs.contains(&"src/main/java/com/acme/service"));

        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod rename_repository_entry_tests {
    use super::*;

    fn unique_root(suffix: &str) -> PathBuf {
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        // macOS 上 `temp_dir()` 经常返回 `/var/folders/...` 等不带 `/tmp` 链接的目录；
        // 命令内部对 root 做 `canonicalize()`（解析 symlink），所以测试也以 canonicalize 后的路径
        // 创建/操作文件，避免 `/tmp -> /private/tmp` 之类导致 `src.canonicalize()` 找不到文件。
        let raw = std::env::temp_dir().join(format!("wise-rename-{suffix}-{pid}-{nanos}"));
        std::fs::create_dir_all(&raw).expect("create unique_root");
        raw.canonicalize().expect("canonicalize unique_root")
    }

    #[test]
    fn renames_file_within_repo() {
        let root = unique_root("file-ok");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("old.txt"), "hi").unwrap();
        rename_repository_entry(
            root.to_string_lossy().to_string(),
            "old.txt".into(),
            "new.txt".into(),
        )
        .expect("rename");
        assert!(root.join("new.txt").exists());
        assert!(!root.join("old.txt").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_into_subdirectory_when_parent_exists() {
        let root = unique_root("file-move");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("a.txt"), "x").unwrap();
        rename_repository_entry(
            root.to_string_lossy().to_string(),
            "a.txt".into(),
            "sub/a.txt".into(),
        )
        .expect("rename into sub");
        assert!(root.join("sub").join("a.txt").exists());
        assert!(!root.join("a.txt").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_rejects_destination_already_exists() {
        let root = unique_root("dst-exists");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), "1").unwrap();
        fs::write(root.join("b.txt"), "2").unwrap();
        let err = rename_repository_entry(
            root.to_string_lossy().to_string(),
            "a.txt".into(),
            "b.txt".into(),
        )
        .unwrap_err();
        assert!(err.contains("目标已存在"), "got: {err}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_rejects_parent_dir_traversal() {
        let root = unique_root("escape");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let err = rename_repository_entry(
            root.to_string_lossy().to_string(),
            "../escape.txt".into(),
            "x.txt".into(),
        )
        .unwrap_err();
        assert!(err.contains(".."), "got: {err}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_rejects_nonexistent_source() {
        let root = unique_root("missing");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let err = rename_repository_entry(
            root.to_string_lossy().to_string(),
            "nope.txt".into(),
            "x.txt".into(),
        )
        .unwrap_err();
        assert!(err.contains("源路径不存在"), "got: {err}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_rejects_same_path() {
        let root = unique_root("same");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("same.txt"), "x").unwrap();
        let err = rename_repository_entry(
            root.to_string_lossy().to_string(),
            "same.txt".into(),
            "same.txt".into(),
        )
        .unwrap_err();
        assert!(err.contains("新路径与原路径相同"), "got: {err}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_rejects_missing_destination_parent() {
        let root = unique_root("missing-parent");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), "x").unwrap();
        let err = rename_repository_entry(
            root.to_string_lossy().to_string(),
            "a.txt".into(),
            "does-not-exist/a.txt".into(),
        )
        .unwrap_err();
        assert!(err.contains("目标父目录不存在"), "got: {err}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_directory_recursively() {
        let root = unique_root("dir");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("old_dir/sub")).unwrap();
        fs::write(root.join("old_dir/file.txt"), "x").unwrap();
        rename_repository_entry(
            root.to_string_lossy().to_string(),
            "old_dir".into(),
            "new_dir".into(),
        )
        .expect("rename dir");
        assert!(root.join("new_dir").join("sub").is_dir());
        assert!(root.join("new_dir").join("file.txt").is_file());
        assert!(!root.join("old_dir").exists());
        let _ = fs::remove_dir_all(&root);
    }
}
