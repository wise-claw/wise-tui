//! Only interactive searches opt into cancellation and a short-lived, resumable path index.
//! Never hold either global lock during disk access, scoring or destruction of a large index.
use super::{searchable_walk_entry, should_skip_walk_dir};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use walkdir::WalkDir;

static REQUESTS: Mutex<BTreeMap<String, Arc<AtomicBool>>> = Mutex::new(BTreeMap::new());

#[derive(Default)]
pub(super) struct SearchRequest {
    id: Option<String>,
    cancelled: Arc<AtomicBool>,
}

impl SearchRequest {
    pub fn register(id: Option<String>) -> Self {
        let request = Self {
            id,
            cancelled: Arc::default(),
        };
        if let Some(id) = &request.id {
            REQUESTS
                .lock()
                .unwrap()
                .insert(id.clone(), request.cancelled.clone());
        }
        request
    }

    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    pub fn interactive(&self) -> bool {
        self.id.is_some()
    }
}

impl Drop for SearchRequest {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            REQUESTS.lock().unwrap().remove(id);
        }
    }
}

pub(super) fn cancel(id: &str) {
    if let Some(flag) = REQUESTS.lock().unwrap().get(id) {
        flag.store(true, Ordering::Relaxed);
    }
}

const TTL: Duration = Duration::from_secs(15);
const INDEX_BUDGET: usize = 24 * 1024 * 1024;
static GENERATION: AtomicU64 = AtomicU64::new(0);
static INDEX: Mutex<Option<PathIndex>> = Mutex::new(None);

pub(crate) fn invalidate() {
    GENERATION.fetch_add(1, Ordering::Relaxed);
    // Drop off-lock so callers never stall on freeing a large path buffer.
    let old = INDEX.lock().ok().and_then(|mut guard| guard.take());
    drop(old);
}

// Keep paths in contiguous blocks so a very large index doesn't require millions
// of tiny allocations. Offsets are local to a block, in UTF-8 bytes.
const BLOCK_BYTES: usize = 128 * 1024;
const BLOCK_ENTRIES: usize = 2048;
type Offsets = (u32, u32, bool);

struct PathBlock {
    text: String,
    ends: Vec<Offsets>,
}

impl PathBlock {
    fn paths(&self) -> impl Iterator<Item = (&str, &str, bool)> {
        let mut start = 0;
        self.ends.iter().map(move |&(mid, end, is_dir)| {
            let path = &self.text[start..mid as usize];
            let lower = if mid == end {
                path
            } else {
                &self.text[mid as usize..end as usize]
            };
            start = end as usize;
            (path, lower, is_dir)
        })
    }
}

pub(super) struct PathIndex {
    root: PathBuf,
    scope: PathBuf,
    generation: u64,
    created: Instant,
    remaining: usize,
    blocks: Vec<PathBlock>,
    walker: walkdir::IntoIter,
}

impl PathIndex {
    pub fn acquire(root: &Path, scope: &Path, interactive: bool) -> Self {
        let generation = GENERATION.load(Ordering::Relaxed);
        if interactive {
            let cached = INDEX.lock().unwrap().take();
            if let Some(index) = cached {
                if index.generation == generation
                    && index.created.elapsed() < TTL
                    && index.root == root
                    && index.scope == scope
                {
                    return index;
                }
            }
        }
        Self {
            root: root.into(),
            scope: scope.into(),
            generation,
            created: Instant::now(),
            remaining: if interactive { INDEX_BUDGET } else { 0 },
            blocks: Vec::new(),
            walker: WalkDir::new(scope).follow_links(false).into_iter(),
        }
    }

    pub fn paths(&self) -> impl Iterator<Item = (&str, &str, bool)> {
        self.blocks.iter().flat_map(PathBlock::paths)
    }

    pub fn next_path(&mut self, request: &SearchRequest) -> Option<(String, bool)> {
        while !request.cancelled() {
            let Ok(entry) = self.walker.next()? else {
                continue;
            };
            if entry.depth() > 0
                && entry.file_type().is_dir()
                && should_skip_walk_dir(&entry.file_name().to_string_lossy())
            {
                self.walker.skip_current_dir();
                continue;
            }
            if let Some(entry) = searchable_walk_entry(&entry, &self.root) {
                return Some(entry);
            }
        }
        None
    }

    pub fn remember(&mut self, path: &str, lower: &str, is_dir: bool) {
        if self.remaining == 0 {
            return;
        }
        let lower = if lower == path { "" } else { lower };
        let len = path.len() + lower.len();
        if self.blocks.last().is_none_or(|block| {
            block.text.len() + len > BLOCK_BYTES || block.ends.len() == BLOCK_ENTRIES
        }) {
            let cost = BLOCK_BYTES + BLOCK_ENTRIES * std::mem::size_of::<Offsets>();
            // Keep streaming when the budget is exhausted. Never reuse an incomplete index.
            if self.remaining < cost || len > BLOCK_BYTES {
                self.remaining = 0;
                self.blocks.clear();
                return;
            }
            self.remaining -= cost;
            self.blocks.push(PathBlock {
                text: String::with_capacity(BLOCK_BYTES),
                ends: Vec::with_capacity(BLOCK_ENTRIES),
            });
        }
        let block = self.blocks.last_mut().unwrap();
        block.text.push_str(path);
        let mid = block.text.len() as u32;
        block.text.push_str(lower);
        block.ends.push((mid, block.text.len() as u32, is_dir));
    }

    pub fn save(self) {
        if self.remaining == 0
            || self.created.elapsed() >= TTL
            || self.generation != GENERATION.load(Ordering::Relaxed)
        {
            return;
        }
        let old = INDEX.lock().unwrap().replace(self);
        drop(old);
    }
}

// Release both memory and any paused directory handles even if the palette never reopens.
pub(super) async fn expire_idle_index() {
    tokio::time::sleep(TTL).await;
    let expired = INDEX
        .lock()
        .unwrap()
        .take_if(|index| index.created.elapsed() >= TTL);
    if let Some(index) = expired {
        let _ = tokio::task::spawn_blocking(move || drop(index)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_walk_can_resume_without_skipping_or_repeating_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in ["a", "测试", "Widget.ts"] {
            std::fs::write(root.join(name), "").unwrap();
        }
        std::fs::create_dir(root.join("node_modules")).unwrap();
        std::fs::write(root.join("node_modules/skipped"), "").unwrap();
        let first = SearchRequest::register(Some("cancel-test".into()));
        let second = SearchRequest::register(Some("resume-test".into()));
        let mut index = PathIndex::acquire(root, root, true);
        let (path, is_dir) = index.next_path(&first).unwrap();
        index.remember(&path, &path.to_lowercase(), is_dir);
        cancel("cancel-test");
        assert!(index.next_path(&first).is_none());
        while let Some((path, is_dir)) = index.next_path(&second) {
            index.remember(&path, &path.to_lowercase(), is_dir);
        }
        let mut paths: Vec<_> = index.paths().collect();
        paths.sort();
        assert_eq!(
            paths,
            [
                ("Widget.ts", "widget.ts", false),
                ("a", "a", false),
                ("测试", "测试", false)
            ]
        );
    }

    #[test]
    fn index_handles_block_boundaries_and_discards_over_budget_prefix() {
        let mut index = PathIndex::acquire(Path::new("."), Path::new("."), false);
        index.remaining = INDEX_BUDGET;
        for _ in 0..BLOCK_ENTRIES {
            index.remember("目录", "目录", true);
        }
        index.remember("İ", "i\u{307}", false);
        assert_eq!(index.paths().count(), BLOCK_ENTRIES + 1);
        assert_eq!(index.paths().last(), Some(("İ", "i\u{307}", false)));
        index.remaining = 1;
        index.remember(&"a".repeat(BLOCK_BYTES), "", false);
        assert_eq!(index.paths().count(), 0);
        assert_eq!(index.remaining, 0);
    }

    #[test]
    fn invalidate_immediately_drops_cached_index() {
        let mut index = PathIndex::acquire(Path::new("."), Path::new("."), false);
        index.remaining = INDEX_BUDGET;
        index.remember("src/main.rs", "src/main.rs", false);
        index.save();
        assert!(INDEX.lock().unwrap().is_some());
        invalidate();
        assert!(INDEX.lock().unwrap().is_none());
    }
}
