//! Optional offline fallback for a stalled Vision request. Never look up
//! executables on PATH or send the window to a network service.
use super::vision_ocr::{VisionBounds, VisionPoint, VisionTextRegion};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, sync::Semaphore, time::timeout};

fn installation() -> Option<std::path::PathBuf> {
    for prefix in ["/opt/homebrew", "/usr/local"] {
        let root = Path::new(prefix);
        let Ok(binary) = root.join("bin/tesseract").canonicalize() else {
            continue;
        };
        if binary.starts_with(root.join("Cellar/tesseract"))
            && binary.file_name()?.to_str()? == "tesseract"
            && root.join("share/tessdata/chi_sim.traineddata").is_file()
            && root.join("share/tessdata/eng.traineddata").is_file()
        {
            return Some(binary);
        }
    }
    None
}

pub(super) fn available() -> bool {
    installation().is_some()
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Language {
    Bilingual,
    English,
    // Only a read-only Latin proposal while the native detector is loading.
    StartupEnglish,
    ChineseLabel,
}

pub(super) async fn recognize(
    bytes: &[u8],
    width: u32,
    height: u32,
    language: Language,
) -> Option<Vec<VisionTextRegion>> {
    static JOBS: Semaphore = Semaphore::const_new(1);
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") && !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return None;
    }
    let binary = installation()?;
    timeout(Duration::from_millis(1250), async {
        let _slot = JOBS.acquire().await.ok()?;
        let startup = language == Language::StartupEnglish;
        if startup && height >= 640 && (900_000..=8_000_000).contains(&width.saturating_mul(height))
        {
            // Bound parallelism even for high-resolution captures.
            let count = if height >= 1000 { 3 } else { 2 };
            if let Some(rows) = recognize_bands(&binary, bytes, width, height, count).await {
                return Some(rows);
            }
        }
        let rows = run(&binary, bytes, width, height, language, Input::Encoded).await?;
        if !rows.is_empty() {
            return Some(rows);
        }
        if !startup {
            return None;
        }
        // Low-contrast screens can have no words in the color pass.
        // A single grayscale retry shares the same overall deadline.
        recognize_bands(&binary, bytes, width, height, 1).await
    })
    .await
    .ok()
    .flatten()
}

// Thin separators contribute little to the horizontal transition count.
// Keep equal bands for dense text. On wider screens the mean density alone
// misses expensive low-contrast content and large, unevenly populated panes.
#[derive(Debug, PartialEq)]
enum Layout {
    Color,
    Equal,
    Balanced,
}

fn layout(gray: &[u8], width: usize) -> Layout {
    let mut strong = 0;
    let mut visible = 0;
    let mut rows = 0;
    for line in gray.chunks_exact(width).step_by(8) {
        rows += 1;
        for pair in line.windows(2) {
            let contrast = pair[0].abs_diff(pair[1]);
            strong += usize::from(contrast >= 32);
            visible += usize::from(contrast >= 12);
        }
    }
    if strong >= rows * 64 || (strong >= rows * 32 && strong * 32 >= rows * width) {
        Layout::Equal
    } else if (visible * 8 >= 72_000 || (gray.len() >= 3_000_000 && visible >= rows * 4))
        && !flat_panels(gray)
    {
        Layout::Balanced
    } else {
        Layout::Color
    }
}

// Large flat forms compress well and may lose entire groups of labels
// when each strip estimates its own foreground. Keep their color pass.
fn flat_panels(gray: &[u8]) -> bool {
    // An odd stride avoids repeatedly sampling the same column of
    // common power-of-two rasters. Count only the two dominant shades.
    const STRIDE: usize = 31;
    let mut histogram = [0usize; 256];
    for &px in gray.iter().step_by(STRIDE) {
        histogram[px as usize] += 1;
    }
    let (_, top, rest) = histogram.select_nth_unstable(254);
    (*top + rest[0]) * 20 >= gray.len().div_ceil(STRIDE) * 19
}

// Balance estimated recognition work, then move each seam to a nearby
// low-ink strip. Charge a base pixel cost and cap texture-heavy rows.
// Called only for dimension-checked frames >= 640 rows with 2 or 3 lanes.
fn balanced_bands(gray: &[u8], width: usize, height: u32, count: u32) -> Vec<Band> {
    const STEP: u32 = 4;
    // The quiet-strip search gives 72 pixels of shared context. Fixed
    // seams in dense text keep their wider 96-pixel overlap.
    const MARGIN: u32 = 36;
    debug_assert!(height >= 640 && (2..=3).contains(&count));
    let mut cost = vec![0usize];
    let mut total = 0;
    for line in gray.chunks_exact(width).step_by(STEP as usize) {
        let strokes = line
            .windows(2)
            .filter(|p| p[0].abs_diff(p[1]) >= 24)
            .count();
        total += width / 64 + strokes.min(width / 8);
        cost.push(total);
    }
    let min_height = height / (2 * count);
    let radius = height / (10 * count);
    let mut bands = Vec::with_capacity(count as usize);
    let mut start = 0;
    for i in 1..count {
        let target = total * i as usize / count as usize;
        let at = STEP * cost.partition_point(|&c| c < target) as u32;
        let ideal = height * i / count;
        let lo = (ideal - min_height).max(start + min_height);
        let hi = ideal + min_height;
        let at = at.clamp(lo, hi);
        let end = ((at - radius).max(lo)..=(at + radius).min(hi))
            .step_by(STEP as usize)
            .min_by_key(|&y| {
                let j = (y / STEP) as usize;
                cost[j + 2] - cost[j - 1] + at.abs_diff(y) as usize
            })
            .unwrap_or(at);
        bands.push(Band::new(start, end, height, MARGIN));
        start = end;
    }
    bands.push(Band::new(start, height, height, MARGIN));
    bands
}

async fn recognize_bands(
    binary: &Path,
    bytes: &[u8],
    width: u32,
    height: u32,
    pieces: u32,
) -> Option<Vec<VisionTextRegion>> {
    if bytes.len() > 24 * 1024 * 1024 || width.saturating_mul(height) > 16_000_000 {
        return None;
    }
    let data = bytes.to_owned();
    let (pixels, bands) = tokio::task::spawn_blocking(move || {
        let pixels = super::vision_ocr::gray_pixels(&data, width, height)?;
        let bands = if pieces == 1 {
            vec![Band::new(0, height, height, 0)]
        } else {
            match layout(&pixels, width as usize) {
                Layout::Color => return None,
                Layout::Equal => Band::equal(height, pieces),
                Layout::Balanced => balanced_bands(&pixels, width as usize, height, pieces),
            }
        };
        Some((pixels, bands))
    })
    .await
    .ok()
    .flatten()?;
    let stride = width as usize;
    let jobs = bands.into_iter().enumerate().map(|(i, band)| {
        let data = &pixels[band.top as usize * stride..band.bottom as usize * stride];

        async move {
            let rows = run(
                binary,
                data,
                width,
                band.bottom - band.top,
                Language::StartupEnglish,
                Input::Gray(i),
            )
            .await?;
            Some(band.project(rows))
        }
    });
    // At most three single-threaded workers for one frame.
    // Reject incomplete frames. A timeout drops every outstanding child.
    let mut rows = Vec::new();
    for band in futures_util::future::join_all(jobs).await {
        rows.extend(band?);
    }
    rows.sort_by_key(|row| (row.bounds.y / 12, row.bounds.x));
    rows.truncate(1025);
    (!rows.is_empty()).then_some(rows)
}

struct Band {
    top: u32,
    bottom: u32,
    start: u32,
    end: u32,
}
impl Band {
    fn equal(height: u32, count: u32) -> Vec<Self> {
        (0..count)
            .map(|i| Self::new(i * height / count, (i + 1) * height / count, height, 48))
            .collect()
    }

    fn new(start: u32, end: u32, height: u32, overlap: u32) -> Self {
        Self {
            top: start.saturating_sub(overlap),
            bottom: (end + overlap).min(height),
            start,
            end,
        }
    }

    fn project(&self, mut rows: Vec<VisionTextRegion>) -> Vec<VisionTextRegion> {
        // Read across seams but give each center exactly one owning band.
        rows.retain_mut(|r| {
            r.bounds.y += i64::from(self.top);
            r.center.y += i64::from(self.top);
            (i64::from(self.start)..i64::from(self.end)).contains(&r.center.y)
        });
        rows
    }
}

/// Every child handles exactly one image. On a burst, overlap language
/// loading with the previous recognition. A standby has never received
/// pixels. The task owns it so runtime shutdown also closes the pipes.
mod standby {
    use super::*;
    use std::{path::PathBuf, sync::Mutex, time::Instant};
    use tokio::{
        process::Child,
        runtime::{Handle, Id},
        sync::oneshot,
    };

    const IDLE: Duration = Duration::from_millis(1500);
    type Request = oneshot::Sender<oneshot::Sender<Child>>;

    struct Lane {
        binary: PathBuf,
        languages: &'static str,
        runtime: Id,
        last: Instant,
        waiting: Option<Request>,
    }

    impl Lane {
        fn matches(&self, binary: &Path, languages: &str) -> bool {
            self.binary == binary
                && self.languages == languages
                && self.runtime == Handle::current().id()
                && self.last.elapsed() < IDLE
        }
    }

    static LANES: [Mutex<Option<Lane>>; 3] = [const { Mutex::new(None) }; 3];

    fn spawn(binary: &Path, languages: &str) -> Option<Child> {
        Command::new(binary)
            .env_clear()
            .env("OMP_THREAD_LIMIT", "1")
            .args(["stdin", "stdout", "-l", languages, "--psm", "11", "tsv"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()
    }

    fn prepare(binary: PathBuf, languages: &'static str) -> Request {
        let (ask, ready) = oneshot::channel::<oneshot::Sender<Child>>();
        tokio::spawn(async move {
            let Some(child) = spawn(&binary, languages) else {
                return;
            };
            offer(child, ready, IDLE).await;
        });
        ask
    }

    async fn offer(
        mut child: Child,
        ready: oneshot::Receiver<oneshot::Sender<Child>>,
        idle: Duration,
    ) {
        if let Ok(Ok(reply)) = timeout(idle, ready).await {
            let _ = reply.send(child);
        } else {
            // Reap an unused child even if no further command is issued.
            let _ = child.kill().await;
        }
    }

    async fn claim(request: Request) -> Option<Child> {
        let (tx, rx) = oneshot::channel();
        request.send(tx).ok()?;
        // A delayed background task must not consume the request budget.
        let mut child = timeout(Duration::from_millis(12), rx).await.ok()?.ok()?;
        child.try_wait().ok()?.is_none().then_some(child)
    }

    pub(super) async fn take(
        binary: &Path,
        languages: &'static str,
        index: usize,
    ) -> Option<(Child, bool)> {
        // JOBS serializes frames. Each band has its own lane. Disconnect
        // previous workers if Homebrew changed versions or the language
        // changed. Never hold this lock across a spawn or an await.
        let prior = LANES
            .get(index)?
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
            .filter(|p| p.matches(binary, languages));
        let repeat = prior.is_some();
        let child = match prior.and_then(|p| p.waiting) {
            Some(request) => claim(request).await,
            None => None,
        }
        .or_else(|| spawn(binary, languages))?;
        Some((child, repeat))
    }

    pub(super) fn discard_extra_bands() {
        for slot in &LANES[1..] {
            slot.lock().unwrap_or_else(|p| p.into_inner()).take();
        }
    }

    pub(super) fn remember(binary: &Path, languages: &'static str, index: usize, repeat: bool) {
        let waiting = repeat.then(|| prepare(binary.to_owned(), languages));
        *LANES[index].lock().unwrap_or_else(|p| p.into_inner()) = Some(Lane {
            binary: binary.to_owned(),
            languages,
            runtime: Handle::current().id(),
            last: Instant::now(),
            waiting,
        });
    }
    #[cfg(test)]
    mod tests {
        use super::*;

        fn empty_child() -> Child {
            Command::new("/bin/cat")
                .env_clear()
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap()
        }

        #[test]
        fn standby_requires_the_same_binary_language_runtime_and_freshness() {
            let runtime = || {
                tokio::runtime::Builder::new_current_thread()
                    .build()
                    .unwrap()
            };
            let first = runtime();
            let second = runtime();
            let _guard = first.enter();
            let path = Path::new("/absolute/installation");
            let mut slot = Lane {
                binary: path.to_owned(),
                languages: "eng",
                runtime: Handle::current().id(),
                last: Instant::now(),
                waiting: None,
            };
            assert!(slot.matches(path, "eng"));
            assert!(!slot.matches(path, "chi_sim+eng"));
            assert!(!slot.matches(Path::new("/different/installation"), "eng"));
            {
                let _other = second.enter();
                assert!(!slot.matches(path, "eng"));
            }
            slot.last -= IDLE;
            assert!(!slot.matches(path, "eng"));
        }

        #[tokio::test]
        async fn handoff_preserves_empty_input_and_does_not_reuse_a_claimed_child() {
            let (ask, ready) = oneshot::channel();
            let child = empty_child();
            let pid = child.id();
            let task = tokio::spawn(offer(child, ready, IDLE));
            tokio::task::yield_now().await;
            let mut claimed = claim(ask).await.expect("live child");
            assert_eq!(claimed.id(), pid);
            task.await.unwrap();
            let mut stdin = claimed.stdin.take().unwrap();
            stdin.write_all(b"one frame").await.unwrap();
            drop(stdin);
            let result = claimed.wait_with_output().await.unwrap();
            assert!(result.status.success());
            assert_eq!(result.stdout, b"one frame");
        }

        #[tokio::test]
        async fn expired_or_disconnected_standby_releases_its_process() {
            let (ask, ready) = oneshot::channel();
            let task = tokio::spawn(offer(empty_child(), ready, Duration::from_millis(5)));
            timeout(Duration::from_secs(2), task)
                .await
                .unwrap()
                .unwrap();
            assert!(claim(ask).await.is_none());
            let (ask, ready) = oneshot::channel();
            drop(ask);
            timeout(
                Duration::from_secs(2),
                offer(empty_child(), ready, Duration::from_secs(60)),
            )
            .await
            .unwrap();
        }

        #[tokio::test]
        async fn exited_child_is_not_given_an_image() {
            let mut child = empty_child();
            drop(child.stdin.take());
            child.wait().await.unwrap();
            let (ask, ready) = oneshot::channel();
            let task = tokio::spawn(offer(child, ready, IDLE));
            assert!(claim(ask).await.is_none());
            task.await.unwrap();
        }
    }
}

enum Input {
    Encoded,
    Gray(usize),
}

async fn run(
    binary: &Path,
    bytes: &[u8],
    width: u32,
    height: u32,
    language: Language,
    input: Input,
) -> Option<Vec<VisionTextRegion>> {
    let languages = match language {
        Language::English | Language::StartupEnglish => "eng",
        Language::ChineseLabel => "chi_sim",
        Language::Bilingual => "chi_sim+eng",
    };
    let lane = match input {
        Input::Encoded => {
            standby::discard_extra_bands();
            0
        }
        Input::Gray(index) => index,
    };
    let (mut child, repeat) = standby::take(binary, languages, lane).await?;
    let mut stdin = child.stdin.take()?;
    if matches!(input, Input::Gray(_)) {
        // A PGM header and a borrowed band avoid re-encoding PNG.
        let header = format!("P5\n{width} {height}\n255\n");
        stdin.write_all(header.as_bytes()).await.ok()?;
    }
    stdin.write_all(bytes).await.ok()?;
    drop(stdin);
    // Single images can pipeline a spare while this job is running.
    // For concurrent bands wait for each slot to finish before refilling.
    if matches!(input, Input::Encoded) {
        standby::remember(binary, languages, lane, repeat);
    }
    let output = child.wait_with_output().await.ok()?;
    if !output.status.success() {
        return None;
    }
    if matches!(input, Input::Gray(_)) {
        standby::remember(binary, languages, lane, repeat);
    }
    let rows = parse(
        std::str::from_utf8(&output.stdout).ok()?,
        width,
        height,
        language,
    );
    Some(rows)
}

// Tesseract can split one Chinese label into multiple words with overlapping
// boxes. Full recognition always keeps the weakest word confidence.
// Only the exact Chinese label retry uses the geometric mean across
// words, so one uncertain glyph need not suppress an otherwise clear line.
fn parse(tsv: &str, width: u32, height: u32, language: Language) -> Vec<VisionTextRegion> {
    let mut rows = Vec::new();
    let mut current: Option<VisionTextRegion> = None;
    for line in tsv.lines() {
        let fields: Vec<_> = line.splitn(12, '\t').collect();
        if fields.len() != 12 {
            continue;
        }
        if fields[0] == "4" {
            if let Some(row) = current.take().filter(|row| !row.text.is_empty()) {
                rows.push(row);
                if rows.len() == 1025 {
                    break;
                }
            }
            let [Ok(x), Ok(y), Ok(w), Ok(h)] = [6, 7, 8, 9].map(|i| fields[i].parse::<u32>())
            else {
                continue;
            };
            if w == 0 || h == 0 || x.saturating_add(w) > width || y.saturating_add(h) > height {
                continue;
            }
            current = Some(VisionTextRegion {
                kind: "text".into(),
                text: String::new(),
                confidence: 1.0,
                bounds: VisionBounds {
                    x: x.into(),
                    y: y.into(),
                    width: w.into(),
                    height: h.into(),
                },
                center: VisionPoint {
                    x: (x + w / 2).into(),
                    y: (y + h / 2).into(),
                },
            });
        } else if fields[0] == "5" {
            let Some(row) = current.as_mut() else {
                continue;
            };
            let word = fields[11].trim();
            if word.is_empty() {
                continue;
            }
            if !row.text.is_empty() {
                row.text.push(' ');
            }
            row.text.push_str(word);
            let confidence = fields[10]
                .parse::<f32>()
                .ok()
                .filter(|n| (0.0..=100.0).contains(n))
                .unwrap_or(0.0);
            let confidence = confidence / 100.0;
            if language == Language::ChineseLabel {
                row.confidence *= confidence;
            } else {
                row.confidence = row.confidence.min(confidence);
            }
        }
    }
    if let Some(row) = current.filter(|row| !row.text.is_empty()) {
        rows.push(row);
    }
    if language == Language::ChineseLabel {
        for row in &mut rows {
            let count = row.text.split_whitespace().count().max(1);
            row.confidence = row.confidence.powf(1.0 / count as f32);
        }
    }
    rows.sort_by_key(|row| (row.bounds.y / 12, row.bounds.x));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn density_ignores_separators_and_detects_repeated_strokes_in_both_themes() {
        let mut gray = vec![235; 1200 * 96];
        for scan in gray.chunks_exact_mut(1200) {
            scan[540..543].fill(20);
        }
        gray[1200 * 22..1200 * 25].fill(20);
        assert_eq!(layout(&gray, 1200), Layout::Color);
        for y in 0..96 {
            if y % 16 < 10 {
                for x in (50..1150).step_by(16) {
                    gray[y * 1200 + x..y * 1200 + x + 3].fill(23);
                }
            }
        }
        assert_eq!(layout(&gray, 1200), Layout::Equal);
        for px in &mut gray {
            *px = 255 - *px;
        }
        assert_eq!(layout(&gray, 1200), Layout::Equal);
    }

    #[test]
    fn low_contrast_work_depends_on_total_strokes_and_frame_size() {
        let mut gray = vec![200u8; 2000 * 1500];
        assert_eq!(layout(&gray, 2000), Layout::Color);
        for line in gray.chunks_exact_mut(2000) {
            line[120..150].fill(175);
            line[250..280].fill(175);
        }
        assert_eq!(layout(&gray, 2000), Layout::Color);
        for line in gray.chunks_exact_mut(2000) {
            line[800..1200].fill(190);
            line[1200..1600].fill(180);
        }
        assert_eq!(layout(&gray, 2000), Layout::Balanced);
        gray.truncate(2000 * 900);
        assert_eq!(layout(&gray, 2000), Layout::Color);
        for line in gray.chunks_exact_mut(2000) {
            for x in (500..1800).step_by(20) {
                line[x] = 175;
            }
        }
        assert_eq!(layout(&gray, 2000), Layout::Balanced);
    }

    #[test]
    fn two_dominant_shades_keep_sparse_labels_together_in_either_theme() {
        let mut gray = vec![0u8; 2048 * 1500];
        for line in gray.chunks_exact_mut(2048) {
            line[128..976].fill(42);
            line[1072..1920].fill(42);
            line[450..475].fill(255);
        }
        for _ in 0..2 {
            assert_eq!(layout(&gray, 2048), Layout::Color);
            for v in &mut gray {
                *v = 255 - *v;
            }
        }
    }

    #[test]
    fn skewed_content_gets_shorter_bands_without_starving_a_lane() {
        for (height, count) in [(640, 2), (999, 2), (1000, 3), (1343, 3)] {
            let mut gray = vec![220u8; 256 * height as usize];
            for line in gray.chunks_exact_mut(256).take(height as usize / 3) {
                for x in (0..256).step_by(4) {
                    line[x] = 30;
                }
            }
            for top_heavy in [true, false] {
                let bands = balanced_bands(&gray, 256, height, count);
                assert_eq!(bands.len(), count as usize);
                assert_eq!(bands[0].end < height / count, top_heavy);
                let mut start = 0;
                for b in bands {
                    assert_eq!(b.start, start);
                    assert!(b.end - b.start >= height / (2 * count));
                    assert!(b.top <= b.start && b.bottom >= b.end && b.bottom <= height);
                    start = b.end;
                }
                assert_eq!(start, height);
                gray.reverse();
            }
        }
    }

    #[test]
    fn balanced_seam_moves_off_a_narrow_text_line() {
        let mut gray = vec![225u8; 512 * 800];
        for line in gray.chunks_exact_mut(512).skip(392).take(16) {
            for x in (0..512).step_by(4) {
                line[x] = 15;
            }
        }
        let bands = balanced_bands(&gray, 512, 800, 2);
        assert!(!(392..408).contains(&bands[0].end));
        assert!(bands[0].bottom >= 408 && bands[1].top <= 392);
    }

    #[test]
    fn bands_restore_global_coordinates_and_own_seams_once() {
        let height = 1343;
        for count in [1, 2, 3] {
            let mut centers = vec![];
            for band in Band::equal(height, count) {
                let rows = (0..band.bottom - band.top)
                    .map(|y| VisionTextRegion {
                        kind: "text".into(),
                        text: "sample".into(),
                        confidence: 1.0,
                        center: VisionPoint { x: 8, y: y.into() },
                        bounds: VisionBounds {
                            x: 4,
                            y: y.into(),
                            width: 8,
                            height: 1,
                        },
                    })
                    .collect();
                for r in band.project(rows) {
                    assert_eq!(r.center.y, r.bounds.y);
                    assert_eq!(r.center.x, 8);
                    centers.push(r.center.y);
                }
            }
            assert_eq!(centers, (0..i64::from(height)).collect::<Vec<_>>());
        }
    }

    #[test]
    fn joins_words_within_a_line_and_discards_invalid_boxes() {
        let rows = parse(
            concat!(
                "4\t1\t1\t1\t1\t0\t20\t30\t80\t40\t-1\t\n",
                "5\t1\t1\t1\t1\t1\t20\t30\t40\t40\t96\t验证\n",
                "5\t1\t1\t1\t1\t2\t60\t30\t40\t40\t85\t点击\n",
                "4\t1\t2\t1\t1\t0\t500\t30\t80\t40\t-1\t\n",
                "5\t1\t2\t1\t1\t1\t20\t30\t40\t40\t96\t错误\n"
            ),
            300,
            200,
            Language::Bilingual,
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].text, "验证 点击");
        assert_eq!(rows[0].confidence, 0.85);
        assert_eq!((rows[0].center.x, rows[0].center.y), (60, 50));
    }

    #[test]
    fn only_exact_han_retries_use_line_confidence() {
        let rows = concat!(
            "4\t1\t1\t1\t1\t0\t10\t30\t80\t40\t-1\t\n",
            "5\t1\t1\t1\t1\t1\t10\t30\t40\t40\t100\t项目\n",
            "5\t1\t1\t1\t1\t2\t50\t30\t40\t40\t36\t管理\n"
        );
        assert_eq!(
            parse(rows, 300, 200, Language::Bilingual)[0].confidence,
            0.36
        );
        assert_eq!(
            parse(rows, 300, 200, Language::ChineseLabel)[0].confidence,
            0.6
        );
    }
}
