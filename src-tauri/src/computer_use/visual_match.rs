//! Read-only visual suggestions. A match here never authorizes a click.
//! Build the index once per observation, not once per candidate or target.
use super::executor::{extract_region_center, normalize_ocr_label};
use serde_json::Value;
use std::cmp::Reverse;
use std::collections::HashMap;

#[cfg(target_os = "macos")]
mod fields;

fn unquote(s: &str) -> &str {
    for (left, right) in [
        ('“', '”'),
        ('「', '」'),
        ('‘', '’'),
        ('"', '"'),
        ('\'', '\''),
    ] {
        if let Some(inner) = s.strip_prefix(left).and_then(|s| s.strip_suffix(right)) {
            if !inner.trim().is_empty() && !inner.contains(right) {
                return inner.trim();
            }
        }
    }
    s
}

/// Extract a literal control name from common instructions without treating
/// extra context, negations or a second quoted target as part of the name.
pub(super) fn label_hint(text: &str) -> &str {
    let mut s = text.trim().trim_end_matches(['.', '。', '!', '！']).trim();
    for prefix in [
        "please ",
        "请",
        "click on ",
        "click ",
        "select ",
        "choose ",
        "open ",
        "press ",
        "tap ",
        "find ",
        "show ",
        "view ",
        "go to ",
        "switch to ",
        "the ",
        "点击",
        "选择",
        "打开",
        "找到",
    ] {
        if s.len() > prefix.len()
            && s.get(..prefix.len())
                .is_some_and(|p| p.eq_ignore_ascii_case(prefix))
        {
            s = s[prefix.len()..].trim();
        }
    }
    for suffix in [
        " button",
        " icon",
        " menu item",
        " tab",
        " checkbox",
        " link",
        "按钮",
        "图标",
        "选项卡",
        "复选框",
    ] {
        if s.len() > suffix.len()
            && s.get(s.len() - suffix.len()..)
                .is_some_and(|p| p.eq_ignore_ascii_case(suffix))
        {
            s = s[..s.len() - suffix.len()].trim();
            break;
        }
    }
    unquote(s)
}

fn words(s: &str) -> Vec<String> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| {
            let w = if w.is_ascii() {
                w.to_ascii_lowercase()
            } else {
                w.to_lowercase()
            };
            match w.as_str() {
                "favourite" | "favourites" | "favorites" => "favorite".into(),
                "colour" | "colours" | "colors" => "color".into(),
                "centre" => "center".into(),
                _ if w.len() > 4
                    && w.is_ascii()
                    && w.ends_with('s')
                    && !w.ends_with("ss")
                    && !w.ends_with("us")
                    && !w.ends_with("is") =>
                {
                    w[..w.len() - 1].to_owned()
                }
                _ => w,
            }
        })
        .filter(|w| {
            !matches!(
                w.as_str(),
                "the"
                    | "a"
                    | "an"
                    | "and"
                    | "or"
                    | "of"
                    | "this"
                    | "to"
                    | "in"
                    | "on"
                    | "for"
                    | "my"
                    | "your"
                    | "with"
                    | "button"
                    | "icon"
            )
        })
        .collect()
}

// Keep polarity in the comparison even when OCR drops punctuation. A
// forbidden action must never win by being a substring of its negation.
// Exact raw and quoted names are handled before these suggestion rules.
fn negative_action(label: &str) -> Option<&str> {
    let label = label.strip_prefix('请').unwrap_or(label);
    [
        "don’t", "don't", "dont", "donot", "d0n’t", "d0n't", "d0nt", "d0not", "never", "不要",
        "禁止", "勿", "别", "不",
    ]
    .into_iter()
    .find_map(|prefix| label.strip_prefix(prefix))
}

// Accept an omitted demonstrative object (“don't print this document”).
// Do not shorten compound commands or drop qualifiers such as “as PDF”.
fn negative_button(hint: &str) -> Option<String> {
    let mut words = hint.split_whitespace().rev();
    let object = words.next()?;
    let qualifier = words.next()?;
    if !object.chars().all(char::is_alphabetic)
        || !["this", "these"]
            .iter()
            .any(|word| qualifier.eq_ignore_ascii_case(word))
    {
        return None;
    }
    let prefix = hint
        .strip_suffix(object)?
        .trim_end()
        .strip_suffix(qualifier)?;
    let normalized = normalize_ocr_label(prefix);
    negative_action(&normalized)
        .filter(|verb| !verb.is_empty())
        .map(str::to_owned)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SpatialDir {
    Any,
    Right,
    Left,
    Below,
    Above,
}

fn parse_spatial_relation(hint: &str) -> Option<(&str, &str, SpatialDir)> {
    for (sep, dir) in [
        ("右侧的", SpatialDir::Right),
        ("右边的", SpatialDir::Right),
        ("左侧的", SpatialDir::Left),
        ("左边的", SpatialDir::Left),
        ("下方的", SpatialDir::Below),
        ("下面的", SpatialDir::Below),
        ("上方的", SpatialDir::Above),
        ("上面的", SpatialDir::Above),
        ("旁边的", SpatialDir::Any),
        ("旁的", SpatialDir::Any),
    ] {
        if let Some((context, name)) = hint.split_once(sep) {
            return Some((name, context, dir));
        }
    }
    let lower = hint.to_ascii_lowercase();
    for (sep, dir) in [
        (" to the right of ", SpatialDir::Right),
        (" right of ", SpatialDir::Right),
        (" to the left of ", SpatialDir::Left),
        (" left of ", SpatialDir::Left),
        (" below ", SpatialDir::Below),
        (" under ", SpatialDir::Below),
        (" above ", SpatialDir::Above),
        (" next to ", SpatialDir::Any),
        (" beside ", SpatialDir::Any),
        (" near ", SpatialDir::Any),
    ] {
        if let Some(pos) = lower.find(sep) {
            let name = &hint[..pos];
            let context = &hint[pos + sep.len()..];
            return Some((name, context, dir));
        }
    }
    None
}

/// Maps classic single-glyph ASCII OCR confusables (`1`/`l`/`|` -> `i`, `0` -> `o`)
/// so read-only candidate search recovers labels like `"F1le"`, `"Sett1ngs"`, `"0pen"`.
fn ocr_confusable_skeleton(norm: &str) -> Option<String> {
    if norm.len() < 4 || !norm.is_ascii() {
        return None;
    }
    if norm.bytes().filter(u8::is_ascii_alphabetic).count() < 2 {
        return None;
    }
    let mut out = String::with_capacity(norm.len());
    for b in norm.bytes() {
        out.push(match b {
            b'1' | b'l' | b'|' => 'i',
            b'0' => 'o',
            other => other as char,
        });
    }
    Some(out)
}

fn opposite_command(query: &str, label: &str) -> bool {
    [
        ("start", "stop"),
        ("run", "stop"),
        ("enable", "disable"),
        ("turnon", "turnoff"),
        ("switchon", "switchoff"),
        ("signin", "signup"),
        ("signin", "signout"),
        ("login", "logout"),
        ("开启", "关闭"),
        ("启用", "禁用"),
        ("登录", "退出登录"),
    ]
    .into_iter()
    .any(|(a, b)| {
        (query.starts_with(a) && label.starts_with(b))
            || (query.starts_with(b) && label.starts_with(a))
    })
}

// Build the query bigrams once. Each row gets an independent allowance
// for each repeated pair, without allocating or clearing a map per row.
#[derive(Default)]
struct PairCount {
    count: usize,
    row: usize,
    used: usize,
}

struct Bigrams {
    len: usize,
    pairs: HashMap<(char, char), PairCount>,
}

impl Bigrams {
    fn new(query: &str) -> Self {
        let mut pairs = HashMap::<_, PairCount>::new();
        for pair in query.chars().zip(query.chars().skip(1)) {
            pairs.entry(pair).or_default().count += 1;
        }
        Self {
            len: query.chars().count(),
            pairs,
        }
    }

    fn matches(&mut self, row: usize, label: &str, n: usize) -> bool {
        if n < 3 || self.len < 3 || 20 * (n.min(self.len) - 1) < 7 * (n + self.len - 2) {
            return false;
        }
        let needed = (7 * (n + self.len - 2)).div_ceil(20);
        let mut hits = 0;
        for (i, pair) in label.chars().zip(label.chars().skip(1)).enumerate() {
            if hits + n - i - 1 < needed {
                return false;
            }
            if let Some(entry) = self.pairs.get_mut(&pair) {
                if entry.row != row {
                    entry.row = row;
                    entry.used = 0;
                }
                if entry.used < entry.count {
                    entry.used += 1;
                    hits += 1;
                    if hits >= needed {
                        return true;
                    }
                }
            }
        }
        false
    }
}

struct Row<'a> {
    #[cfg(target_os = "macos")]
    bounds: &'a Value,
    text: &'a str,
    norm: String,
    len: usize,
    center: (i64, i64),
    confidence: i32,
}

pub(super) struct Index<'a> {
    rows: Vec<Row<'a>>,
    vocabulary: std::sync::OnceLock<Vocabulary>,
}

struct Vocabulary {
    rows: Vec<Vec<String>>,
    frequency: HashMap<String, usize>,
}

impl<'a> Index<'a> {
    pub(super) fn new(payload: &'a Value) -> Self {
        let rows = payload
            .get("regions")
            .or_else(|| payload.pointer("/structuredContent/regions"))
            .unwrap_or(payload)
            .as_array()
            .into_iter()
            .flatten();
        let rows = rows
            .filter_map(|region| {
                let text = region
                    .get("text")
                    .or_else(|| region.get("label"))?
                    .as_str()?
                    .trim();
                let norm = normalize_ocr_label(text);
                if norm.is_empty() {
                    return None;
                }
                let center = extract_region_center(region)?;
                Some(Row {
                    #[cfg(target_os = "macos")]
                    bounds: &region["bounds"],
                    text,
                    len: norm.chars().count(),
                    norm,
                    center,
                    confidence: (region["confidence"].as_f64().unwrap_or(0.5) * 1000.0).round()
                        as i32,
                })
            })
            .collect();
        Self {
            rows,
            vocabulary: Default::default(),
        }
    }

    pub(super) fn find(&self, target: &str, nth: usize) -> Option<(i64, i64, String)> {
        self.ranked(target, nth)
            .map(|(row, _)| (row.center.0, row.center.1, row.text.to_owned()))
    }

    // When several controls share the same name, a unique neighbouring
    // qualifier can disambiguate them. Never synthesize a point in the gap.
    fn contextual_label(&self, vocabulary: &Vocabulary, terms: &[String]) -> Option<usize> {
        if !(2..=8).contains(&terms.len()) {
            return None;
        }
        (1..terms.len()).rev().find_map(|split| {
            let (name, context) = terms.split_at(split);
            self.nearest_named(vocabulary, name, context, true, SpatialDir::Any)
        })
    }

    fn nearest_named(
        &self,
        vocabulary: &Vocabulary,
        name: &[String],
        context: &[String],
        repeated: bool,
        direction: SpatialDir,
    ) -> Option<usize> {
        if (repeated && *vocabulary.frequency.get(name.first()?)? < 2)
            || name.is_empty()
            || !vocabulary.frequency.contains_key(context.first()?)
        {
            return None;
        }
        let rows = &vocabulary.rows;
        let mut anchors = rows
            .iter()
            .enumerate()
            .filter(|(_, words)| words.as_slice() == context);
        let (anchor, _) = anchors.next()?;
        if anchors.next().is_some() || self.rows[anchor].confidence < 500 {
            return None;
        }
        let (x, y) = self.rows[anchor].center;
        let mut best = None;
        let mut second = f64::INFINITY;
        for (i, words) in rows.iter().enumerate() {
            if i == anchor || words.as_slice() != name {
                continue;
            }
            let (cx, cy) = self.rows[i].center;
            let dx = (cx - x) as f64;
            let dy = (cy - y) as f64;
            let dir_ok = match direction {
                SpatialDir::Any => true,
                SpatialDir::Right => dx > 0.0 && dx >= dy.abs() * 0.5,
                SpatialDir::Left => dx < 0.0 && -dx >= dy.abs() * 0.5,
                SpatialDir::Below => dy > 0.0 && dy >= dx.abs() * 0.5,
                SpatialDir::Above => dy < 0.0 && -dy >= dx.abs() * 0.5,
            };
            if !dir_ok {
                continue;
            }
            let distance = dx.hypot(dy);
            if best.is_none_or(|(d, _)| distance < d) {
                second = best.map_or(second, |(d, _)| d);
                best = Some((distance, i));
            } else {
                second = second.min(distance);
            }
        }
        let (distance, i) = best?;
        ((!repeated || second.is_finite())
            && distance * 1.5 < second
            && self.rows[i].confidence >= 500)
            .then_some(i)
    }

    fn ranked(&self, target: &str, nth: usize) -> Option<(&Row<'a>, i32)> {
        if nth >= self.rows.len() {
            return None;
        }
        let raw = normalize_ocr_label(target);
        let hint = label_hint(target);
        let needle = normalize_ocr_label(hint);
        if needle.is_empty() || raw.is_empty() {
            return None;
        }
        // An exact normalized label outranks every fuzzy score. For the
        // common first-hit lookup preserve the original confidence/index tie break.
        if nth == 0 {
            let best = self
                .rows
                .iter()
                .enumerate()
                .filter(|(_, row)| row.norm == raw || row.norm == needle)
                .max_by_key(|(i, row)| (row.norm == raw, row.confidence, Reverse(*i)));
            if let Some((_, hit)) = best {
                return Some((hit, if hit.norm == raw { 10000 } else { 9900 }));
            }
        }
        let vocabulary = self.vocabulary.get_or_init(|| {
            let mut frequency = HashMap::new();
            let rows = self
                .rows
                .iter()
                .map(|row| {
                    let terms = words(row.text);
                    for term in &terms {
                        *frequency.entry(term.clone()).or_insert(0) += 1;
                    }
                    terms
                })
                .collect();
            Vocabulary { rows, frequency }
        });
        let mut bigrams = Bigrams::new(&needle);
        let terms = words(hint);
        let weight = |word: &String| {
            let count = vocabulary.frequency.get(word).copied().unwrap_or(0);
            1.0 + ((self.rows.len() + 1) as f64 / (count + 1) as f64)
                .max(1.0)
                .ln()
        };
        let mut distinct: Vec<_> = terms.iter().collect();
        distinct.sort_unstable();
        distinct.dedup();
        let total: f64 = distinct.iter().map(|word| weight(word)).sum();
        let negative = negative_action(&needle);
        let short_negative = negative.and_then(|_| negative_button(hint));
        let needle_skeleton = ocr_confusable_skeleton(&needle);
        // An explicit spatial constraint must not fall back to the anchor
        // itself or to the first OCR row when two controls are equidistant.
        let relation = parse_spatial_relation(hint);
        let contextual = if let Some((name, context, dir)) = relation {
            self.nearest_named(vocabulary, &words(name), &words(context), false, dir)
        } else {
            self.contextual_label(vocabulary, &terms)
        };
        let command = target.trim();
        let scoped_search = ["search for ", "search in "].iter().any(|prefix| {
            hint.get(..prefix.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
        });
        let mut candidates = Vec::new();
        let mut best = None;
        for (idx, row) in self.rows.iter().enumerate() {
            let len = row.len;
            let row_words = &vocabulary.rows[idx];
            let quality = if row.norm == raw {
                10000
            } else if row.norm == needle {
                9900
            } else if relation.is_some() && Some(idx) != contextual {
                continue;
            } else if let Some(request) = negative {
                if !negative_action(&row.norm).is_some_and(|action| {
                    !action.is_empty()
                        && (request == action || short_negative.as_deref() == Some(action))
                }) {
                    continue;
                }
                9600
            } else if Some(idx) == contextual {
                9500
            } else if !terms.is_empty() && &terms == row_words {
                9700
            } else {
                let mut common = 0.0;
                let mut shared = 0;
                for term in &distinct {
                    if row_words.contains(term) {
                        common += weight(term);
                        shared += 1;
                    }
                }
                let overlap = if common > 0.0 {
                    let denom = total + row_words.iter().map(weight).sum::<f64>();
                    (2000.0 * common / denom).min(1000.0) as i32
                } else {
                    0
                };
                if shared != 0
                    && row_words.len() >= 2
                    && command.as_bytes().get(row.text.len()) == Some(&b' ')
                    && command
                        .get(..row.text.len())
                        .is_some_and(|s| s.eq_ignore_ascii_case(row.text))
                {
                    9300
                } else if shared >= 2 && overlap >= 500 && shared * 2 > row_words.len() {
                    // Two distinct, informative terms are stronger than a
                    // generic verb or a short substring elsewhere on screen.
                    8000 + overlap
                } else if row.norm.contains(&needle) {
                    7000 + overlap
                } else if len >= 2
                    && needle.contains(&row.norm)
                    && (!row_words.is_empty() || terms.is_empty())
                {
                    // Two letters inside a longer word (or across a word
                    // boundary) are only bigram evidence. Keep real tokens
                    // like "OK", literal labels and Han names at full rank.
                    if shared == 0 && len == 2 && row.norm.is_ascii() && terms.len() >= 2 {
                        3000
                    } else {
                        6000 + overlap
                    }
                } else if (scoped_search && row_words.iter().take(2).any(|w| w == "search"))
                    || (overlap >= 380
                        && row_words
                            .iter()
                            .any(|w| w.chars().count() >= 3 && terms.contains(w)))
                {
                    4000 + overlap
                } else if needle_skeleton.as_deref().is_some_and(|sk| {
                    row.norm.len() == needle.len()
                        && ocr_confusable_skeleton(&row.norm).as_deref() == Some(sk)
                }) {
                    8500
                } else if bigrams.matches(idx, &row.norm, len) {
                    3000
                } else {
                    continue;
                }
            };
            if quality < 9900
                && negative.is_none()
                && ((negative_action(&row.norm).is_some() && !needle.contains(&row.norm))
                    || opposite_command(&needle, &row.norm))
            {
                continue;
            }
            let candidate = (
                Reverse(quality),
                len.abs_diff(bigrams.len),
                Reverse(row.confidence),
                idx,
            );
            if nth == 0 {
                if best.is_none_or(|previous| candidate < previous) {
                    best = Some(candidate);
                }
            } else {
                candidates.push(candidate);
            }
        }
        if let Some(entry) = best {
            return Some((&self.rows[entry.3], entry.0 .0));
        }
        if nth >= candidates.len() {
            return None;
        }
        let (_, entry, _) = candidates.select_nth_unstable(nth);
        let hit = &self.rows[entry.3];
        Some((hit, entry.0 .0))
    }
}

// Keep alternative OCR boxes separate. In particular, two observations
// of the same label must never be interpreted as two clickable controls.
pub(super) struct Proposals<'a> {
    primary: Index<'a>,
    engine: &'a Value,
    preview: Option<(Index<'a>, &'a Value)>,
}

impl<'a> Proposals<'a> {
    pub(super) fn new(payload: &'a Value) -> Self {
        Self {
            primary: Index::new(payload),
            engine: &payload["engine"],
            preview: payload
                .get("preview")
                .filter(|p| p["truncated"] != true)
                .map(|p| (Index::new(p), &p["engine"])),
        }
    }

    /// Refine only read-only proposals using a pre-decoded shared `FrameBuffer`.
    /// A fresh click must still go through the independent exact-text or accessibility checks.
    pub(super) async fn locate_frame(
        &self,
        frame: std::sync::Arc<super::vision_ocr::FrameBuffer>,
        targets: &[&str],
    ) -> Vec<Option<(i64, i64, String, &'a Value)>> {
        let mut points: Vec<_> = targets.iter().map(|q| self.find(q)).collect();
        #[cfg(target_os = "macos")]
        fields::refine_frame(self, frame, targets, &mut points).await;
        #[cfg(not(target_os = "macos"))]
        let _ = (frame, &mut points);
        points
    }

    #[allow(dead_code)]
    pub(super) async fn locate(
        &self,
        pixels: &str,
        width: u32,
        height: u32,
        targets: &[&str],
    ) -> Vec<Option<(i64, i64, String, &'a Value)>> {
        match super::vision_ocr::FrameBuffer::from_base64(pixels, width, height) {
            Ok(frame) => self.locate_frame(frame, targets).await,
            Err(_) => targets.iter().map(|q| self.find(q)).collect(),
        }
    }

    pub(super) fn find(&self, target: &str) -> Option<(i64, i64, String, &'a Value)> {
        let main = self.primary.ranked(target, 0);
        if let Some((hit, 9900..)) = main {
            return Some((hit.center.0, hit.center.1, hit.text.to_owned(), self.engine));
        }
        if let Some((preview, engine)) = &self.preview {
            if let Some((hit, quality)) = preview.ranked(target, 0) {
                // Scores include per-frame vocabulary weights. Compare
                // evidence classes, not raw scores across recognizers.
                // A tie or an exact main label keeps the original result.
                let stronger = main.is_none_or(|(_, score)| evidence(quality) > evidence(score));
                let allowed = *engine != "tesseract_han" || (quality >= 9900 && han_label(target));
                if allowed && stronger && preview.unique(hit) {
                    return Some((hit.center.0, hit.center.1, hit.text.to_owned(), *engine));
                }
            }
        }
        main.map(|(hit, _)| (hit.center.0, hit.center.1, hit.text.to_owned(), self.engine))
    }
}

fn han_label(target: &str) -> bool {
    let label = normalize_ocr_label(label_hint(target));
    (2..=24).contains(&label.chars().count())
        && label
            .chars()
            .all(|c| matches!(c,'\u{3400}'..='\u{4dbf}'|'\u{4e00}'..='\u{9fff}'))
}

#[cfg(any(test, target_os = "macos"))]
pub(super) fn missing_han(payload: &Value, targets: &[&str]) -> bool {
    let mut labels = targets.iter().copied().filter(|q| han_label(q)).peekable();
    if labels.peek().is_none() || payload["truncated"] == true {
        return false;
    }
    // Only exact raw/hint matches can skip the Chinese pass. Avoid building
    // the fuzzy vocabulary or scoring every unrelated region on a miss.
    let index = Index::new(payload);
    labels.any(|q| {
        let raw = normalize_ocr_label(q);
        let hint = normalize_ocr_label(label_hint(q));
        !index
            .rows
            .iter()
            .any(|row| row.norm == raw || row.norm == hint)
    })
}

// Keep full literals above token equality, phrase containment, partial
// token matches and bigram similarity. The bands mirror Index::ranked.
fn evidence(score: i32) -> u8 {
    match score {
        9900.. => 5,
        9500.. => 4,
        7000.. => 3,
        6000.. => 2,
        4000.. => 1,
        _ => 0,
    }
}

impl Index<'_> {
    fn unique(&self, hit: &Row<'_>) -> bool {
        hit.confidence >= 500
            && self
                .rows
                .iter()
                .filter(|row| row.norm == hit.norm)
                .take(2)
                .count()
                == 1
    }
}

#[cfg(any(test, target_os = "macos"))]
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Preview {
    Complete,
    Qualified,
    Insufficient,
}

#[cfg(any(test, target_os = "macos"))]
pub(super) fn preview_quality(payload: &Value, targets: &[&str]) -> Preview {
    if targets.is_empty() || payload["truncated"] == true {
        return Preview::Insufficient;
    }
    let index = Index::new(payload);
    let mut outcome = Preview::Complete;
    for target in targets {
        let Some((row, quality)) = index.ranked(target, 0) else {
            return Preview::Insufficient;
        };
        if !index.unique(row) || quality < 6000 {
            return Preview::Insufficient;
        }
        if quality < 9900 {
            // Always let the full recognizer verify nonliteral intent.
            if (9500..9700).contains(&quality) {
                return Preview::Insufficient;
            }
            // Only wait less for meaningful contained labels. Competing
            // labels with the same evidence class still need a full pass.
            if row.len < 3
                || index
                    .ranked(target, 1)
                    .is_some_and(|(_, second)| evidence(second) >= evidence(quality))
            {
                return Preview::Insufficient;
            }
            outcome = Preview::Qualified;
        }
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn native_vision_misses_allow_only_unique_chinese_supplements() {
        let mut data = json!({"engine":"apple_vision_native",
            "regions":[{"text":"显示行号","center":{"x":50,"y":12}}],
            "preview":{"engine":"tesseract_han","regions":[
                {"text":"显示行号","confidence":0.98,"center":{"x":4,"y":4}},
                {"text":"打印预览","confidence":0.91,"center":{"x":30,"y":40}}]}});
        assert!(!missing_han(&data, &["点击显示行号按钮"]));
        assert!(missing_han(&data, &["显示行号", "打印预览"]));
        assert_eq!(Proposals::new(&data).find("显示行号").unwrap().0, 50);
        assert_eq!(Proposals::new(&data).find("打印预览").unwrap().0, 30);
        data["preview"]["regions"]
            .as_array_mut()
            .unwrap()
            .push(json!({"text":"打印预览","confidence":0.97,"center":{"x":80,"y":90}}));
        assert!(Proposals::new(&data).find("打印预览").is_none());
        data["truncated"] = json!(true);
        assert!(!missing_han(&data, &["打印预览"]));
    }

    #[test]
    fn chinese_supplement_only_recovers_missing_exact_labels() {
        let mut data = json!({"engine":"main","regions":[{"text":"确定","center":{"x":12,"y":10}}],
            "preview":{"engine":"tesseract_han","regions":[{"text":"打印 预览","confidence":0.82,"center":{"x":50,"y":10}}]}});
        assert!(!missing_han(&data, &[]));
        assert!(!missing_han(&data, &["确定", "Save", "A1", "打印PDF"]));
        assert!(missing_han(&data, &["点击打印预览按钮"]));
        let hits = Proposals::new(&data);
        assert_eq!(hits.find("打印预览").unwrap().0, 50);
        assert!(hits.find("打印").is_none());
        data["preview"]["regions"][0]["confidence"] = json!(0.2);
        assert!(Proposals::new(&data).find("打印预览").is_none());
    }

    #[test]
    fn previews_only_finish_complete_unique_literal_batches() {
        let rows = json!({"engine":"apple_vision_preview", "regions":[
            {"text":"Save", "center":{"x":10,"y":5},"confidence":0.5},
            {"text":"Close","center":{"x":40,"y":5},"confidence":0.8}
        ]});
        assert_eq!(
            preview_quality(&rows, &["Click the Save button", "Close"]),
            Preview::Complete
        );
        assert_eq!(
            preview_quality(&rows, &["Save", "Unknown"]),
            Preview::Insufficient
        );
        assert_eq!(preview_quality(&rows, &["Save a copy"]), Preview::Qualified);
        assert_eq!(
            preview_quality(&rows, &["Save or Close"]),
            Preview::Insufficient
        );
        assert_eq!(preview_quality(&rows, &[]), Preview::Insufficient);
        for (path, value) in [
            ("/truncated", json!(true)),
            ("/regions/0/confidence", json!(0.49)),
            ("/regions/1/text", json!("SAVE")),
        ] {
            let mut bad = rows.clone();
            bad["truncated"] = json!(false);
            *bad.pointer_mut(path).unwrap() = value;
            assert_eq!(preview_quality(&bad, &["Save"]), Preview::Insufficient);
        }
    }

    #[test]
    fn supplemental_regions_preserve_primary_literals_and_report_their_engine() {
        let mut rows = json!({"engine":"main","regions":[
            {"text":"Save As","center":{"x":1,"y":10}},
            {"text":"Open","center":{"x":5,"y":10}}
        ],"preview":{"engine":"preview","regions":[
            {"text":"Save","center":{"x":21,"y":10}},
            {"text":"Open","center":{"x":25,"y":10}},
            {"text":"Lock","center":{"x":28,"y":10}}
        ]}});
        let proposals = Proposals::new(&rows);
        for (name, x, engine) in [
            ("Save", 21, "preview"),
            ("Open", 5, "main"),
            ("Lock", 28, "preview"),
        ] {
            let found = proposals.find(name).unwrap();
            assert_eq!(found.0, x);
            assert_eq!(found.3, engine);
        }
        assert_eq!(Index::new(&rows).find("Save", 0).unwrap().0, 1);
        rows["preview"]["truncated"] = json!(true);
        assert!(Proposals::new(&rows).find("Lock").is_none());
    }

    #[test]
    fn literal_names_outrank_prompts_and_unrelated_substrings() {
        let input = json!({"regions":[
            {"text":"the","center":{"x":1,"y":3}},
            {"text":"设置教学","center":{"x":2,"y":3}},
            {"text":"设置","center":{"x":3,"y":3}},
            {"text":"Save As…","center":{"x":4,"y":3}},
            {"text":"Save","center":{"x":5,"y":3}},
            {"text":"Files and folders","center":{"x":6,"y":3}}
        ]});
        let index = Index::new(&input);
        assert_eq!(index.find("请点击「设置」按钮", 0).unwrap().0, 3);
        assert_eq!(index.find("Click the “Save As” button", 0).unwrap().0, 4);
        assert_eq!(index.find("Open the folder", 0).unwrap().0, 6);
        assert!(index.find("click the cog icon", 0).is_none());
        assert_eq!(label_hint("Do not delete"), "Do not delete");
        assert!(index.find("Save", usize::MAX).is_none());
    }
    #[test]
    fn negative_requests_never_fall_back_to_the_affirmative_control() {
        let input = json!({"regions":[
            {"text":"Print","center":{"x":10,"y":20}},
            {"text":"Don’t Print","center":{"x":20,"y":20}},
            {"text":"Delete","center":{"x":30,"y":20}},
            {"text":"保存","center":{"x":40,"y":20}},
            {"text":"不保存","center":{"x":50,"y":20}},
            {"text":"发布","center":{"x":60,"y":20}}
        ]});
        let index = Index::new(&input);
        assert_eq!(index.find("Do not print this document", 0).unwrap().0, 20);
        assert_eq!(index.find("请勿保存", 0).unwrap().0, 50);
        assert_eq!(index.find("请点击保存", 0).unwrap().0, 40);
        assert!(index.find("Print", 1).is_none());
        assert!(index.find("保存", 1).is_none());
        for q in [
            "do not delete",
            "Don't print as PDF",
            "请不要发布",
            "禁止发布",
        ] {
            assert!(index.find(q, 0).is_none(), "{q}");
        }
        assert_eq!(
            preview_quality(&input, &["Do not print this document"]),
            Preview::Insufficient
        );
    }

    #[test]
    fn contradictory_commands_do_not_match_on_the_shared_object() {
        for (target, label) in [
            ("Start recording", "Stop recording"),
            ("Disable alerts", "Enable alerts"),
            ("Sign up for free", "Sign in"),
            ("打开登录", "退出登录"),
            ("开启通知", "关闭通知"),
        ] {
            let input = json!([{"text":label,"center":{"x":2,"y":3}}]);
            assert!(Index::new(&input).find(target, 0).is_none(), "{target}");
        }
    }

    #[test]
    fn nearby_unique_anchor_resolves_repeated_controls_in_both_languages() {
        let mut input = json!({"regions":[
            {"text":"Resume","center":{"x":50,"y":10},"confidence":1.0},
            {"text":"Resume","center":{"x":50,"y":90}},
            {"text":"Backup","center":{"x":65,"y":85}},
            {"text":"重试","center":{"x":110,"y":10}},
            {"text":"重试","center":{"x":110,"y":90}},
            {"text":"导出","center":{"x":130,"y":90}}
        ]});
        let index = Index::new(&input);
        for target in [
            "Resume Backup",
            "Resume next to Backup",
            "Resume near Backup",
        ] {
            assert_eq!(index.find(target, 0).unwrap().1, 90, "{target}");
        }
        assert_eq!(index.find("请点击导出旁的重试按钮", 0).unwrap().1, 90);
        assert_eq!(index.find("Resume", 0).unwrap().1, 10);
        assert_eq!(index.find("Resume", 1).unwrap().1, 90);
        assert!(index.find("Resume next to Upload", 0).is_none());
        input["regions"][2]["center"]["y"] = json!(50);
        assert!(Index::new(&input).find("Resume beside Backup", 0).is_none());
        input["regions"][2]["center"]["y"] = json!(90);
        input["regions"][2]["confidence"] = json!(0.2);
        assert!(Index::new(&input).find("Resume near Backup", 0).is_none());
        input["regions"][2]["confidence"] = json!(1.0);
        input["regions"][5]["text"] = json!("Backup");
        assert!(Index::new(&input).find("Resume near Backup", 0).is_none());
    }

    #[test]
    fn prefer_specific_multiword_controls_over_partial_commands_and_status_text() {
        let input = json!([
            {"text":"New","center":{"x":10,"y":20}},
            {"text":"Add Profile","center":{"x":20,"y":20}},
            {"text":"Restore","center":{"x":30,"y":20}},
            {"text":"all projects selected projects","center":{"x":40,"y":20}},
            {"text":"Select All","center":{"x":50,"y":20}},
            {"text":"New Project","center":{"x":60,"y":20}},
            {"text":"Search messages and attachments","center":{"x":70,"y":20}}
        ]);
        let index = Index::new(&input);
        assert_eq!(index.find("add a new profile", 0).unwrap().0, 20);
        assert_eq!(index.find("restore all projects", 0).unwrap().0, 30);
        assert_eq!(index.find("select all projects", 0).unwrap().0, 50);
        assert_eq!(index.find("search for invoices", 0).unwrap().0, 70);
    }

    #[test]
    fn incidental_letter_pairs_do_not_outrank_a_decorated_label() {
        let input = json!([
            {"text":"re","center":{"x":10,"y":20}},
            {"text":"@ Share","center":{"x":20,"y":20}},
            {"text":"OK","center":{"x":30,"y":20}},
            {"text":"分享","center":{"x":40,"y":20}}
        ]);
        let index = Index::new(&input);
        assert_eq!(index.find("share the document", 0).unwrap().0, 20);
        assert_eq!(index.find("re", 0).unwrap().0, 10);
        assert_eq!(index.find("confirm with OK", 0).unwrap().0, 30);
        assert_eq!(index.find("分享 this document", 0).unwrap().0, 40);
    }

    #[test]
    fn fast_normalization_preserves_unicode_and_region_fallbacks() {
        for label in [
            "  Save As… ",
            "İD：",
            "İ\u{3000}K. ",
            " 确认\t:",
            "A\x0bB",
            "A\nB：…",
        ] {
            let reference: String = label
                .trim()
                .trim_end_matches(['.', '…', ':', '：', ' ', '\t'])
                .chars()
                .filter(|c| !c.is_whitespace())
                .flat_map(char::to_lowercase)
                .collect();
            assert_eq!(normalize_ocr_label(label), reference);
        }
        let input = json!({"center":{"x":1,"y":null},"frame":{"x":2,"y":5,"width":5,"height":7}});
        assert_eq!(extract_region_center(&input), Some((5, 9)));
    }

    #[test]
    fn fuzzy_multiset_never_reuses_a_single_occurrence() {
        let mut bigrams = Bigrams::new("sett1ngs");
        assert!(bigrams.matches(0, "settings", 8));
        assert!(bigrams.matches(1, "settings", 8));
        let mut repeated = Bigrams::new("aaaaaaaa");
        assert!(!repeated.matches(0, "aabbccdd", 8));
        assert!(!repeated.matches(1, &"a".repeat(50000), 50000));
    }

    #[test]
    fn directional_spatial_relations_select_only_the_requested_side() {
        let input = json!({"regions":[
            {"text":"编辑","center":{"x":40,"y":100},"confidence":0.95},
            {"text":"标题","center":{"x":120,"y":100},"confidence":0.95},
            {"text":"编辑","center":{"x":200,"y":100},"confidence":0.95},
            {"text":"确认","center":{"x":120,"y":40},"confidence":0.95},
            {"text":"确认","center":{"x":120,"y":170},"confidence":0.95}
        ]});
        let index = Index::new(&input);
        assert_eq!(index.find("标题左侧的编辑", 0).unwrap().0, 40);
        assert_eq!(index.find("标题右侧的编辑", 0).unwrap().0, 200);
        assert_eq!(index.find("标题上方的确认", 0).unwrap().1, 40);
        assert_eq!(index.find("标题下方的确认", 0).unwrap().1, 170);
        assert_eq!(index.find("编辑 to the right of 标题", 0).unwrap().0, 200);
        assert_eq!(index.find("编辑 to the left of 标题", 0).unwrap().0, 40);
        assert_eq!(index.find("确认 below 标题", 0).unwrap().1, 170);
        assert_eq!(index.find("确认 above 标题", 0).unwrap().1, 40);
    }

    #[test]
    fn ocr_confusable_skeleton_recovers_classic_glyph_misreads_safely() {
        let input = json!({"regions":[
            {"text":"F1le","center":{"x":20,"y":10},"confidence":0.85},
            {"text":"0pen","center":{"x":80,"y":10},"confidence":0.85},
            {"text":"Log1n","center":{"x":140,"y":10},"confidence":0.85},
            {"text":"D0n't Print","center":{"x":220,"y":10},"confidence":0.85}
        ]});
        let index = Index::new(&input);
        assert_eq!(index.find("File", 0).unwrap().0, 20);
        assert_eq!(index.find("Open", 0).unwrap().0, 80);
        assert_eq!(index.find("Login", 0).unwrap().0, 140);
        // Polarity guard still blocks affirmative query from matching negated OCR text.
        assert!(index.find("Print", 0).is_none());
    }
}
