//! Associate OCR labels with controls in the same immutable screenshot.
//! All distances scale with the observed label height. No screen position,
//! display scale, theme, or application-specific layout is assumed.
use super::{normalize_ocr_label, unquote, words, Index, Proposals, Row, Value};
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Toggle,
    Field,
    Adjust,
    Input,
    Search,
    Joined,
}

fn intent(query: &str) -> Option<(Kind, &str)> {
    let q = query.trim().trim_end_matches(['.', '。']).trim();
    let hint = super::label_hint(q);
    if matches!(
        hint,
        "search box" | "search bar" | "search field" | "搜索框" | "搜索栏"
    ) || super::super::symbols::scoped_search(q)
    {
        return Some((Kind::Search, hint));
    }
    let (kind, name) = [
        (
            Kind::Toggle,
            &[
                "turn on ",
                "turn off ",
                "switch on ",
                "switch off ",
                "toggle ",
                "enable ",
                "disable ",
                "启用",
                "禁用",
                "开启",
                "关闭",
            ][..],
        ),
        (
            Kind::Input,
            &["enter ", "input ", "fill in ", "输入", "填写"][..],
        ),
        (Kind::Field, &["select ", "choose ", "选择", "选取"][..]),
        (Kind::Adjust, &["adjust ", "调整", "调节"][..]),
    ]
    .into_iter()
    .find_map(|(kind, prefixes)| {
        prefixes
            .iter()
            .find_map(|p| q.strip_prefix(p).map(|v| (kind, v.trim())))
    })?;
    if kind == Kind::Input
        && [" and ", " or ", " then ", "然后", "并且", "或者"]
            .iter()
            .any(|sep| name.contains(sep))
    {
        return None;
    }
    let name = name.strip_prefix("the ").unwrap_or(name);
    let name = match kind {
        Kind::Input => name
            .strip_prefix("my ")
            .or_else(|| name.strip_prefix("我的")),
        Kind::Toggle => name
            .strip_suffix(" setting")
            .or_else(|| name.strip_suffix("开关")),
        _ => [
            " in the bar",
            " dropdown",
            " drop-down",
            " combo box",
            " selector",
            "下拉框",
            "下拉菜单",
        ]
        .iter()
        .find_map(|suffix| name.strip_suffix(suffix)),
    }
    .unwrap_or(name);
    let name = unquote(name);
    (!name.is_empty() && !name.contains(['\n', ';', '；', '，', ','])).then_some((kind, name))
}

#[derive(Clone, Copy, Debug)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}
impl Rect {
    fn read(row: &Row<'_>, width: i32, height: i32) -> Option<Self> {
        let get = |key: &str| i32::try_from(row.bounds[key].as_u64()?).ok();
        let r = Self {
            x: get("x")?,
            y: get("y")?,
            w: get("width")?,
            h: get("height")?,
        };
        ((8..=96).contains(&r.h) && r.w > 0 && r.w <= width - r.x && r.h <= height - r.y)
            .then_some(r)
    }
    fn cy(self) -> i32 {
        self.y + self.h / 2
    }
    fn right(self) -> i32 {
        self.x + self.w
    }
}

struct Plan {
    target: usize,
    label: String,
    anchor: Rect,
    kind: Kind,
    values: Vec<Rect>,
    right_limit: i32,
    left_limit: i32,
}

/// A placeholder is only a hypothesis. It must also sit inside a field
/// with continuous, symmetric edges (see Gray::field).
fn search_prompt(text: &str) -> bool {
    let t = text
        .trim_start_matches(|c: char| !c.is_alphanumeric())
        .to_ascii_lowercase();
    // Vision can include the magnifier as a separate Q. Only admit it
    // before an entire placeholder, never as a general label rewrite.
    if matches!(t.as_str(), "q search" | "q find" | "q 搜索" | "q 查找") {
        return true;
    }
    if matches!(
        t.as_str(),
        "search" | "find" | "type here to search" | "搜索" | "查找"
    ) {
        return true;
    }
    [
        "search ",
        "search…",
        "search...",
        "find a ",
        "find an ",
        "在此搜索",
        "输入关键词",
        "搜索…",
        "搜索...",
    ]
    .iter()
    .any(|p| t.starts_with(p))
        && !["search results", "search history", "search options"]
            .iter()
            .any(|p| t.starts_with(p))
}

fn neighbours(
    mut p: Plan,
    row: &Row<'_>,
    index: &Index<'_>,
    width: i32,
    height: i32,
) -> Option<Plan> {
    let a = p.anchor;
    let kind = p.kind;
    if matches!(kind, Kind::Search | Kind::Joined) {
        p.values.push(a);
        return Some(p);
    }
    for other in &index.rows {
        if std::ptr::eq(row, other) {
            continue;
        }
        let Some(v) = Rect::read(other, width, height) else {
            continue;
        };
        let same_row = (v.cy() - a.cy()).abs() <= a.h / 2;
        let state = matches!(other.norm.as_str(), "on" | "off" | "开" | "关");
        if kind == Kind::Toggle && same_row && state && other.confidence >= 500 {
            p.values.push(v);
        }
        if same_row && !state {
            if v.x >= a.right() {
                p.right_limit = p.right_limit.min(v.x);
            }
            if v.right() <= a.x {
                p.left_limit = p.left_limit.max(v.right());
            }
        }
        // Side-by-side toolbar buttons also have borders. Require
        // form punctuation for inline fields and vertical alignment
        // under a heading for stacked fields.
        // OCR may round the heading bottom and value top
        // independently. Allow one pixel beyond the rounded gap.
        let stacked_gap = (a.h * 3 + 1) / 2 + 1;
        if kind != Kind::Toggle
            && other.confidence >= 500
            && ((same_row
                && row.text.ends_with([':', '：'])
                && (0..=4 * a.h).contains(&(v.x - a.right())))
                || ((0..=a.h).contains(&(v.x - a.x))
                    && (0..=stacked_gap).contains(&(v.y - a.y - a.h))))
        {
            p.values.push(v);
        }
    }
    (p.values.len() <= 4 && (!matches!(kind, Kind::Field | Kind::Input) || !p.values.is_empty()))
        .then_some(p)
}

// Keep OCR passes independent. A label from one pass must never borrow a
// neighbouring value, column boundary or switch state from another pass.
fn plans(source: &Proposals<'_>, width: i32, height: i32, queries: &[&str]) -> [Vec<Plan>; 2] {
    let mut requests = [vec![], vec![]];
    let preview = source
        .preview
        .as_ref()
        .filter(|(_, engine)| **engine == "apple_vision_preview")
        .map(|(index, _)| index);
    let indices = [Some(&source.primary), preview];
    for (target, query) in queries.iter().enumerate() {
        let lower = query.to_ascii_lowercase();
        let Some((kind, name)) = intent(&lower) else {
            continue;
        };
        let norm = normalize_ocr_label(name);
        let literal = normalize_ocr_label(&lower);
        if norm.chars().count() < 2
            || indices.iter().flatten().any(|idx| {
                idx.rows
                    .iter()
                    .any(|r| r.norm == literal || (kind == Kind::Search && r.norm == norm))
            })
        {
            continue;
        }
        let terms = words(name);
        let starts = requests.each_ref().map(Vec::len);
        for (index, out) in indices.iter().zip(&mut requests) {
            let Some(index) = index else { continue };
            let exact = kind != Kind::Search && index.rows.iter().any(|r| r.norm == norm);
            let mut dense = false;
            let mut anchors = 0;
            for row in &index.rows {
                // OCR can collapse a form label, icon and displayed value
                // into one line. The prefix must match exactly and the
                // suffix must be confirmed inside a separate closed field.
                let joined = matches!(kind, Kind::Field | Kind::Input | Kind::Adjust)
                    .then(|| row.text.split_once([':', '：']))
                    .flatten()
                    .filter(|(label, value)| {
                        !value.contains([':', '：'])
                            && value.chars().any(char::is_alphanumeric)
                            && normalize_ocr_label(label) == norm
                    });
                let (kind, label) = if let Some((label, _)) = joined {
                    (Kind::Joined, label.trim())
                } else {
                    (kind, row.text)
                };
                if kind == Kind::Search {
                    if !search_prompt(row.text) {
                        continue;
                    }
                } else if kind != Kind::Joined && row.norm != norm {
                    if exact {
                        continue;
                    }
                    match kind {
                        Kind::Toggle if norm.strip_suffix("mode") == Some(row.norm.as_str()) => (),
                        Kind::Input
                            if !terms.is_empty()
                                && words(row.text) == terms
                                && super::negative_action(&row.norm).is_none() =>
                        {
                            ()
                        }
                        Kind::Field if (2..=5).contains(&terms.len()) => {
                            let tokens = words(row.text);
                            if super::negative_action(&row.norm).is_some()
                                || tokens.len() > terms.len() + 1
                                || !terms.iter().all(|t| tokens.contains(t))
                            {
                                continue;
                            }
                        }
                        _ => continue,
                    }
                }
                let Some(a) = Rect::read(row, width, height) else {
                    continue;
                };
                if row.confidence < 500 {
                    continue;
                }
                // Cap neighbour scans even when every repeated label has no
                // usable field. A dense list needs a more specific query.
                anchors += 1;
                if anchors > 4 {
                    dense = true;
                    break;
                }
                let p = Plan {
                    target,
                    label: label.to_owned(),
                    anchor: a,
                    kind,
                    values: vec![],
                    right_limit: width,
                    left_limit: 0,
                };
                if let Some(p) = neighbours(p, row, index, width, height) {
                    out.push(p);
                }
            }
            if dense {
                for (batch, start) in requests.iter_mut().zip(starts) {
                    batch.truncate(start);
                }
                break;
            }
        }
    }
    requests
}

struct Gray<'a> {
    bytes: &'a [u8],
    w: i32,
    h: i32,
}
impl Gray<'_> {
    // Callers clip their complete sampling stencil before reading.
    fn at(&self, x: i32, y: i32) -> i32 {
        i32::from(self.bytes[(y * self.w + x) as usize])
    }
    fn field(&self, v: Rect, kind: Kind) -> Option<Control> {
        let y = v.cy();
        let x = v.x + v.w / 2;
        // Toolbar buttons can also say “Search”. Require a text-entry
        // sized span, including blank space after a short placeholder.
        let min_width = if kind == Kind::Search {
            6 * v.h
        } else {
            2 * v.h
        };
        let (left, span) = if kind == Kind::Joined {
            if v.w < 4 * v.h {
                return None;
            }
            (v.right() - 2 * v.h, 2 * v.h)
        } else {
            let span = (v.w * 3 / 4).clamp(min_width, v.h * 8);
            ((x - span / 2).max(v.x), span)
        };
        if left + span >= self.w {
            return None;
        }
        // Both long edges must span the value, with a matching vertical
        // border to its left. A text baseline or a row separator alone fails.
        // Text inputs often show only a small placeholder above the
        // baseline. Keep the same symmetry and three-edge tests.
        let reach = if kind == Kind::Input {
            v.h * 7 / 4
        } else {
            v.h * 3 / 2
        };
        let edge = |sign: i32| {
            (v.h * 2 / 5..=reach).find_map(|dy| {
                let j = y + dy * sign;
                if j < 1 || j >= self.h {
                    return None;
                }
                let support = (left..left + span)
                    .filter(|&i| (self.at(i, j) - self.at(i, j - 1)).abs() >= 10)
                    .count();
                (support as i32 * 5 >= span * 4).then_some(j)
            })
        };
        let (top, bottom) = (edge(-1)?, edge(1)?);
        if bottom - top < v.h || (bottom + top - 2 * y).abs() > v.h / 2 {
            return None;
        }
        let mid = (top + bottom) / 2;
        let half = (bottom - top) / 4;
        let vertical = |i| self.vertical_edge(i, mid - half, mid + half + 1);
        if kind == Kind::Joined {
            // Follow the horizontal borders outwards from the value, then
            // require matching side walls. A full-width table row or a
            // button surrounding the entire label is not a separate field.
            let border = |i| self.field_edges(i, top, bottom);
            let cx = left + span / 2;
            let lo = (v.x..=cx).rev().find(|&i| !border(i))?;
            let hi = (cx..self.w.min(v.right() + 24 * v.h)).find(|&i| !border(i))?;
            if lo < v.x + v.h || hi < v.right() - v.h / 2 || hi - lo < 2 * v.h {
                return None;
            }
            let wall = |edge: i32| {
                ((edge - v.h / 2).max(1)..=(edge + v.h / 2).min(self.w - 1)).any(vertical)
            };
            if !wall(lo) || !wall(hi) {
                return None;
            }
            return Some(Control::Enclosure(Rect {
                x: lo,
                w: hi - lo,
                y: top,
                h: bottom - top,
            }));
        }
        ((v.x - 4 * v.h).max(1)..=v.x)
            .rev()
            .any(vertical)
            .then_some(Control::Field(Rect {
                y: top,
                h: bottom - top,
                ..v
            }))
    }

    fn vertical_edge(&self, x: i32, start: i32, end: i32) -> bool {
        let n = (start..end)
            .filter(|&y| (self.at(x, y) - self.at(x - 1, y)).abs() >= 10)
            .count();
        n as i32 * 5 >= (end - start) * 4
    }

    fn field_edges(&self, x: i32, top: i32, bottom: i32) -> bool {
        [top, bottom]
            .iter()
            .all(|&y| (self.at(x, y) - self.at(x, y - 1)).abs() >= 10)
    }

    // Two passes may stop at different words of an inline value. Only
    // accept nested spans with the same start (allow one icon), identical
    // row edges, uninterrupted borders and no intervening vertical divider.
    fn continuous_value(&self, a: Control, b: Control) -> bool {
        let (Control::Field(a), Control::Field(b)) = (a, b) else {
            return false;
        };
        let (short, long) = if a.w < b.w { (a, b) } else { (b, a) };
        if short.y != long.y
            || short.h != long.h
            || !(0..=long.h).contains(&(short.x - long.x))
            || short.right() > long.right()
        {
            return false;
        }
        let top = long.y;
        let bottom = top + long.h;
        (long.x..long.right()).all(|x| self.field_edges(x, top, bottom))
            && !(long.x + 1..long.right()).any(|x| self.vertical_edge(x, top, bottom))
    }

    /// A split track must flank one thumb. A single continuous separator,
    /// a progress bar without a thumb, or adjacent text cannot suffice.
    fn slider(&self, p: &Plan) -> Option<(i32, i32)> {
        let a = p.anchor;
        let h = a.h;
        let end = p.right_limit.min(a.right() + 32 * h);
        let mut result: Option<(i32, i32)> = None;
        for y in a.cy() - h / 3..=a.cy() + h / 3 {
            if y < h || y + h >= self.h {
                continue;
            }
            let track = |x| {
                let bg = self.at(x, y - h / 3);
                (bg - self.at(x, y + h / 3)).abs() < 10 && (bg - self.at(x, y)).abs() >= 20
            };
            let mut x = a.right();
            let mut prev = None;
            while x < end {
                if !track(x) {
                    x += 1;
                    continue;
                }
                let start = x;
                while x < end && track(x) {
                    x += 1;
                }
                if x - start < 2 * h {
                    continue;
                }
                if let Some((left, right)) = prev {
                    let gap: i32 = start - right;
                    let mid = (right + start) / 2;
                    if left - a.right() <= 4 * h
                        && (h / 2..=h * 2).contains(&gap)
                        && (self.at(left + h, y) - self.at(start + h, y)).abs() >= 20
                        && [-1, 1].into_iter().all(|sign| {
                            (h / 4..=h).any(|dy| {
                                (self.at(mid, y + sign * dy) - self.at(mid, y)).abs() >= 18
                            })
                        })
                    {
                        if result
                            .is_some_and(|(i, j)| (i - mid).abs() > h / 3 || (j - y).abs() > h / 2)
                        {
                            return None;
                        }
                        result = Some((mid, y));
                    }
                }
                prev = Some((start, x));
            }
        }
        result
    }

    fn toggle(&self, p: &Plan) -> Vec<(i32, i32)> {
        let a = p.anchor;
        let h = a.h;
        let y = a.cy();
        let mut found = vec![];
        // Use contrasting end caps to propose a track, then check for a
        // solid, round thumb on either end. Contrast is polarity independent.
        for (lo, hi) in [
            (p.left_limit.max(a.x - 6 * h), a.x),
            (a.right(), p.right_limit.min(a.right() + 24 * h)),
        ] {
            let lo = lo.max(3);
            let hi = hi.min(self.w - 4);
            let edges: Vec<_> = (lo..hi)
                .filter(|&i| (self.at(i, y) - self.at(i - 1, y)).abs() >= 12)
                .collect();
            if edges.len() > 96 {
                continue;
            }
            for (k, &l) in edges.iter().enumerate() {
                for &r in &edges[k + 1..] {
                    let w = r - l;
                    if w < 2 * h {
                        continue;
                    }
                    if w > h * 5 {
                        break;
                    }
                    let x = (r + l) / 2;
                    let b = self.at(l - 3, y);
                    if (b - self.at(r + 2, y)).abs() > 14 {
                        continue;
                    }
                    // Text inside a wide switch takes up track space. Derive
                    // its cap radius from text height instead of track length.
                    let state = p.values.iter().find(|v| v.x >= l && v.right() <= r);
                    let radius = state.map_or(w / 4, |v| v.h.min(w / 4));
                    let margin = if state.is_some() {
                        radius * 3 / 2
                    } else {
                        radius * 2
                    };
                    if y - margin < 0 || y + margin >= self.h {
                        continue;
                    }
                    for direction in [-1, 1] {
                        let thumb = if direction > 0 {
                            r - radius
                        } else {
                            l + radius
                        };
                        let track = if direction > 0 {
                            l + radius
                        } else {
                            r - radius
                        };
                        if state.is_some_and(|v| thumb >= v.x && thumb < v.right()) {
                            continue;
                        }
                        let ink = self.at(thumb, y);
                        let base = self.at(track, y);
                        if (ink - base).abs() < 32 || (b - base).abs() < 13 {
                            continue;
                        }
                        let flat = |i, j| (self.at(i, j) - ink).abs() < 14;
                        let d = radius / 2;
                        if ![
                            flat(thumb - d, y),
                            flat(thumb + d, y),
                            flat(thumb, y - d),
                            flat(thumb, y + d),
                        ]
                        .into_iter()
                        .all(|v| v)
                        {
                            continue;
                        }
                        if [-1, 1]
                            .into_iter()
                            .any(|s| (self.at(x, y + s * margin) - b).abs() > 16)
                        {
                            continue;
                        }
                        // The outer contour recedes near the top and bottom.
                        let corner = if direction > 0 { r - 2 } else { l + 1 };
                        if [-1, 1]
                            .into_iter()
                            .all(|s| (self.at(corner, y + s * radius) - b).abs() > 14)
                        {
                            continue;
                        }
                        if !found
                            .iter()
                            .any(|&(cx, _): &(i32, i32)| (cx - x).abs() < h / 2)
                        {
                            found.push((x, y));
                        }
                    }
                }
            }
        }
        found
    }
}

#[derive(Clone, Copy)]
enum Control {
    // Horizontal extent of the OCR value, vertical extent of its field.
    Field(Rect),
    // All four edges of a field detected inside a merged OCR row.
    Enclosure(Rect),
    Thumb((i32, i32)),
}

impl Control {
    fn center(self) -> (i32, i32) {
        match self {
            Self::Field(v) | Self::Enclosure(v) => (v.x + v.w / 2, v.cy()),
            Self::Thumb(point) => point,
        }
    }

    fn agrees(self, other: Self, tolerance: i32) -> bool {
        match (self, other) {
            // Engines may include different leading glyphs or truncate a
            // long value. Require both centres within the shared horizontal
            // span and matching top and bottom edges in the same image.
            (Self::Field(a), Self::Field(b)) | (Self::Enclosure(a), Self::Enclosure(b)) => {
                let shared = a.x.max(b.x)..a.right().min(b.right());
                shared.contains(&self.center().0)
                    && shared.contains(&other.center().0)
                    && (a.y - b.y).abs() <= 2
                    && (a.y + a.h - b.y - b.h).abs() <= 2
            }
            // A short value may occupy only the start of a wide field.
            // It must fit inside the outline and agree on both row edges.
            (Self::Field(a), Self::Enclosure(b)) | (Self::Enclosure(b), Self::Field(a)) => {
                a.x >= b.x - 2
                    && a.right() <= b.right() + 2
                    && (a.y - b.y).abs() <= 2
                    && (a.y + a.h - b.y - b.h).abs() <= 2
            }
            (Self::Thumb((x, y)), Self::Thumb((i, j))) => {
                (x - i).abs().max((y - j).abs()) <= tolerance
            }
            _ => false,
        }
    }
}

fn resolve(
    frame: &Gray<'_>,
    requests: [Vec<Plan>; 2],
    count: usize,
) -> Vec<Option<(i32, i32, String)>> {
    let mut hits: Vec<Option<(Control, String)>> = vec![None; count];
    let mut ambiguous = vec![false; count];
    for batch in requests {
        let mut seen = vec![false; count];
        for p in batch {
            let points = if p.kind == Kind::Toggle {
                frame.toggle(&p).into_iter().map(Control::Thumb).collect()
            } else {
                let mut values: Vec<_> = p
                    .values
                    .iter()
                    .filter_map(|&v| frame.field(v, p.kind))
                    .collect();
                if p.kind == Kind::Adjust {
                    values.extend(frame.slider(&p).map(Control::Thumb));
                }
                values
            };
            for control in points {
                // Repeated controls in either pass are ambiguous. Across passes,
                // allow small OCR rounding differences and keep the primary point.
                let n = p.target;
                if seen[n] {
                    ambiguous[n] = true;
                } else if let Some((prior, label)) = &hits[n] {
                    ambiguous[n] |= !(prior.agrees(control, p.anchor.h / 2)
                        || (p.kind == Kind::Field
                            && label == &p.label
                            && label.ends_with([':', '：'])
                            && frame.continuous_value(*prior, control)));
                } else {
                    hits[n] = Some((control, p.label.clone()));
                }
                seen[n] = true;
            }
        }
    }
    hits.into_iter()
        .zip(ambiguous)
        .map(|(hit, dup)| {
            let (control, label) = hit?;
            let (x, y) = control.center();
            (!dup).then_some((x, y, label))
        })
        .collect()
}

pub(super) async fn refine_frame<'a>(
    index: &Proposals<'_>,
    frame: std::sync::Arc<super::super::vision_ocr::FrameBuffer>,
    targets: &[&str],
    points: &mut [Option<(i64, i64, String, &'a Value)>],
) {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    static ENGINE: LazyLock<Value> = LazyLock::new(|| Value::from("control_geometry"));
    let width = frame.width;
    let height = frame.height;
    if width == 0
        || height == 0
        || width > 16384
        || height > 16384
        || width.saturating_mul(height) > 16_000_000
        || frame.bytes.len() > 24 * 1024 * 1024
        || targets.len() > 32
    {
        return;
    }
    let (w, h) = (width as i32, height as i32);
    let requests = plans(index, w, h, targets);
    if requests.iter().all(Vec::is_empty) {
        return;
    }
    let Ok(permit) = SLOTS.acquire().await else {
        return;
    };
    let count = targets.len();
    let task = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let gray = frame.gray_pixels_cached()?;
        Some(resolve(&Gray { bytes: &gray, w, h }, requests, count))
    });
    if let Ok(Some(hits)) = task.await {
        for (slot, hit) in points.iter_mut().zip(hits) {
            if let Some((x, y, text)) = hit {
                *slot = Some((x.into(), y.into(), text, &ENGINE));
            }
        }
    }
}

#[allow(dead_code)]
pub(super) async fn refine<'a>(
    index: &Proposals<'_>,
    pixels: &str,
    width: u32,
    height: u32,
    targets: &[&str],
    points: &mut [Option<(i64, i64, String, &'a Value)>],
) {
    if pixels.len() > 32 * 1024 * 1024 {
        return;
    }
    if let Ok(frame) = super::super::vision_ocr::FrameBuffer::from_base64(pixels, width, height) {
        refine_frame(index, frame, targets, points).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    const W: i32 = 360;
    const H: i32 = 140;

    fn row(text: &str, x: i32, y: i32, w: i32) -> Value {
        json!({"text":text,"confidence":0.95,"center":{"x":x+w/2,"y":y+6},
            "bounds":{"x":x,"y":y,"width":w,"height":12}})
    }

    fn run(gray: &[u8], rows: &[Value], q: &str) -> Option<(i32, i32)> {
        from_frame(gray, &json!({"regions":rows}), q)
    }

    fn from_frame(gray: &[u8], data: &Value, q: &str) -> Option<(i32, i32)> {
        let reqs = plans(&Proposals::new(data), W, H, &[q]);
        let pixels = Gray {
            bytes: gray,
            w: W,
            h: H,
        };
        resolve(&pixels, reqs, 1)
            .pop()
            .unwrap()
            .map(|(x, y, _)| (x, y))
    }

    fn paint(gray: &mut [u8], x: i32, y: i32, w: i32, h: i32, color: u8) {
        for j in y..y + h {
            let start = (j * W + x) as usize;
            gray[start..start + w as usize].fill(color);
        }
    }

    #[test]
    fn fields_require_borders_and_never_retarget_literal_buttons() {
        let mut gray = vec![234; (W * H) as usize];
        let mut rows = vec![row("显示语言：", 20, 39, 62), row("简体中文", 100, 39, 62)];
        assert_eq!(run(&gray, &rows, "选择显示语言"), None);
        paint(&mut gray, 90, 34, 144, 22, 120);
        paint(&mut gray, 91, 35, 142, 20, 250);
        assert_eq!(run(&gray, &rows, "选择显示语言下拉框"), Some((131, 45)));
        assert_eq!(run(&gray, &rows, "显示语言"), None);
        assert_eq!(run(&gray, &rows, "不要选择显示语言"), None);
        rows[0] = row("Style", 20, 39, 62);
        assert_eq!(run(&gray, &rows, "Adjust the style"), None);
        rows[0] = row("Style:", 20, 39, 62);
        assert_eq!(run(&gray, &rows, "Adjust the style"), Some((131, 45)));
        rows.push(row("Adjust the style", 10, 90, 95));
        assert_eq!(run(&gray, &rows, "Adjust the style"), None);
    }

    #[test]
    fn stacked_dark_mode_field_needs_a_left_edge_and_a_unique_value() {
        let mut gray = vec![26; (W * H) as usize];
        let mut rows = vec![row("Time zone", 22, 20, 65), row("Asia", 32, 43, 42)];
        paint(&mut gray, 22, 38, 160, 1, 100);
        paint(&mut gray, 22, 59, 160, 1, 100);
        assert_eq!(run(&gray, &rows, "Choose time zone"), None);
        paint(&mut gray, 22, 38, 1, 22, 100);
        assert_eq!(run(&gray, &rows, "Choose time zone"), Some((53, 49)));
        rows.push(row("Time zone", 22, 20, 65));
        assert_eq!(run(&gray, &rows, "Choose time zone"), None);
    }

    fn switch(gray: &mut [u8], x: i32, y: i32) {
        for j in -10..=10 {
            for i in -20i32..=20 {
                let dx = i - i.clamp(-10, 10);
                if dx * dx + j * j <= 100 {
                    let color = if (i - 10) * (i - 10) + j * j <= 81 {
                        255
                    } else {
                        70
                    };
                    gray[((y + j) * W + x + i) as usize] = color;
                }
            }
        }
    }

    #[test]
    fn switches_disambiguate_sidebar_labels_and_reject_two_tracks() {
        let mut gray = vec![215; (W * H) as usize];
        let rows = [row("Sync", 18, 24, 28), row("Sync", 160, 59, 28)];
        switch(&mut gray, 130, 65);
        assert_eq!(run(&gray, &rows, "turn on sync"), Some((130, 65)));
        for px in &mut gray {
            *px = 255 - *px
        }
        assert_eq!(
            run(&gray, &rows, "disable \"Sync\" setting"),
            Some((130, 65))
        );
        for px in &mut gray {
            *px = 255 - *px
        }
        switch(&mut gray, 270, 65);
        assert_eq!(run(&gray, &rows, "turn off sync"), None);
        assert_eq!(run(&gray, &rows, "turn off sync and share"), None);
        assert_eq!(run(&gray, &rows, "turn on sync"), None);
    }

    #[test]
    fn labeled_switch_uses_the_thumb_next_to_its_state() {
        let mut gray = vec![230; (W * H) as usize];
        let rows = [row("CloudSync", 20, 38, 60), row("OFF", 119, 40, 21)];
        // A narrow toolbar can have a divider just below the track.
        paint(&mut gray, 0, 68, W, 2, 45);
        paint(&mut gray, 100, 34, 40, 20, 65);
        for y in -10..=10 {
            for x in -10..=10 {
                if x * x + y * y <= 100 {
                    for cx in [100, 139] {
                        gray[((44 + y) * W + cx + x) as usize] = 65;
                    }
                }
            }
        }
        for y in -9..=9 {
            for x in -9..=9 {
                if x * x + y * y <= 81 {
                    gray[((44 + y) * W + 100 + x) as usize] = 250;
                }
            }
        }
        assert_eq!(run(&gray, &rows, "turn on cloud sync"), Some((120, 44)));
        assert_eq!(run(&gray, &rows, "turn on cloud sync and share"), None);
    }

    #[test]
    fn slider_targets_thumb_and_rejects_flat_progress_bars() {
        let mut gray = vec![250; (W * H) as usize];
        let rows = [row("速度", 20, 44, 28)];
        paint(&mut gray, 60, 49, 82, 3, 91);
        paint(&mut gray, 142, 49, 92, 3, 170);
        assert_eq!(run(&gray, &rows, "调节速度"), None);
        paint(&mut gray, 142, 44, 12, 13, 110);
        paint(&mut gray, 143, 45, 10, 11, 250);
        let (x, y) = run(&gray, &rows, "调整速度").unwrap();
        assert!((145..151).contains(&x) && (49..52).contains(&y));
    }

    fn outline(gray: &mut [u8], x: i32, y: i32, w: i32) {
        paint(gray, x, y, w, 22, 120);
        paint(gray, x + 1, y + 1, w - 2, 20, 250);
    }

    #[test]
    fn preview_recovers_missing_switch_without_overriding_a_conflict_or_literal() {
        let mut gray = vec![215; (W * H) as usize];
        switch(&mut gray, 130, 65);
        switch(&mut gray, 130, 105);
        let mut data = json!({"regions":[row("Sync",20,10,32)],
            "preview":{"engine":"apple_vision_preview","regions":[row("Sync",160,59,32)]}});
        let check = |v: &Value| from_frame(&gray, v, "Enable sync");
        assert_eq!(check(&data), Some((130, 65)));
        data["regions"][0] = row("Sync", 160, 60, 32);
        assert_eq!(check(&data), Some((130, 66)));
        data["regions"][0] = row("Sync", 160, 99, 32);
        assert_eq!(check(&data), None);
        data["regions"][0] = row("Enable sync", 30, 10, 80);
        assert_eq!(check(&data), None);
        data["regions"] = json!([]);
        data["preview"]["truncated"] = json!(true);
        assert_eq!(check(&data), None);
        data["preview"]["truncated"] = json!(false);
        data["preview"]["engine"] = json!("tesseract_han");
        assert_eq!(check(&data), None);
    }

    #[test]
    fn independent_passes_cannot_assemble_a_field_or_bypass_a_dense_list() {
        let mut gray = vec![230; (W * H) as usize];
        outline(&mut gray, 90, 34, 144);
        let mut data = json!({"regions":[row("Theme:",20,39,60)],
            "preview":{"engine":"apple_vision_preview","regions":[row("Light",100,39,40)]}});
        let check = |v: &Value| from_frame(&gray, v, "Choose theme");
        assert_eq!(check(&data), None);
        data["preview"]["regions"]
            .as_array_mut()
            .unwrap()
            .push(row("Theme:", 20, 39, 60));
        assert_eq!(check(&data), Some((120, 45)));
        data["regions"] = json!(vec![row("Theme", 20, 90, 60); 5]);
        assert_eq!(check(&data), None);
    }

    #[test]
    fn merged_label_requires_a_separate_closed_field_in_both_themes() {
        let mut gray = vec![230; (W * H) as usize];
        let mut rows = vec![row("Theme: Ocean", 20, 39, 150)];
        assert_eq!(run(&gray, &rows, "Choose theme"), None);
        outline(&mut gray, 10, 34, 254);
        assert_eq!(run(&gray, &rows, "Choose theme"), None);
        gray.fill(230);
        outline(&mut gray, 100, 34, 164);
        let hit = run(&gray, &rows, "Choose theme").unwrap();
        assert!((180..=183).contains(&hit.0) && hit.1 == 45);
        assert_eq!(run(&gray, &rows, "Choose theme and save"), None);
        rows[0] = row("城市：杭州", 20, 39, 150);
        for v in &mut gray {
            *v = 255 - *v;
        }
        assert_eq!(run(&gray, &rows, "输入城市"), Some(hit));
        // Extend the fill to the frame edge so it cannot form a closing wall.
        paint(&mut gray, 262, 34, 2, 22, 25);
        paint(&mut gray, 262, 36, W - 262, 18, 5);
        assert_eq!(run(&gray, &rows, "输入城市"), None);
    }

    #[test]
    fn merged_and_separate_values_agree_only_within_the_same_field() {
        let mut gray = vec![230; (W * H) as usize];
        outline(&mut gray, 100, 34, 164);
        outline(&mut gray, 100, 84, 164);
        let mut data = json!({"regions":[row("City:",42,39,54),row("Lima",108,39,35)],
            "preview":{"engine":"apple_vision_preview","regions":[row("City: Lima",42,39,101)]}});
        let check = |v: &Value| from_frame(&gray, v, "Enter city");
        assert_eq!(check(&data), Some((125, 45)));
        data["preview"]["regions"][0] = row("City: Lima", 42, 89, 101);
        assert_eq!(check(&data), None);
        data["regions"] = json!([row("Enter city", 12, 8, 72)]);
        assert_eq!(check(&data), None);
    }

    #[test]
    fn truncated_inline_values_require_continuous_edges_and_no_divider() {
        let mut gray = vec![230; (W * H) as usize];
        outline(&mut gray, 100, 34, 178);
        let short = json!([row("Theme:", 42, 39, 54), row("Blue", 116, 39, 42)]);
        let long = json!([
            row("Theme:", 42, 39, 54),
            row("Blue sky at night", 108, 39, 152)
        ]);
        let check = |pixels: &[u8], first: &Value, second: &Value| {
            let data = json!({"regions":first,
                "preview":{"engine":"apple_vision_preview","regions":second}});
            from_frame(pixels, &data, "Choose theme")
        };
        assert_eq!(check(&gray, &short, &long), Some((137, 45)));
        assert_eq!(check(&gray, &long, &short), Some((184, 45)));
        // A divider between the centres invalidates both readings even
        // when the top and bottom of the two controls are flush.
        paint(&mut gray, 169, 35, 2, 20, 120);
        assert_eq!(check(&gray, &short, &long), None);
        paint(&mut gray, 169, 34, 2, 22, 250);
        assert_eq!(check(&gray, &short, &long), None);
    }

    #[test]
    fn two_ocr_widths_can_agree_on_one_box_but_never_on_adjacent_boxes() {
        let mut gray = vec![230; (W * H) as usize];
        outline(&mut gray, 10, 34, 156);
        outline(&mut gray, 178, 34, 156);
        outline(&mut gray, 10, 84, 156);
        let mut data = json!({"regions":[row("Search logs",20,39,108)],
            "preview":{"engine":"apple_vision_preview","regions":[row("Search",20,39,76)]}});
        let check = |v: &Value| from_frame(&gray, v, "Click the search field");
        assert_eq!(check(&data), Some((74, 45)));
        data["preview"]["regions"][0] = row("Search", 190, 39, 76);
        assert_eq!(check(&data), None);
        data["preview"]["regions"][0] = row("Search", 20, 89, 76);
        assert_eq!(check(&data), None);
    }

    #[test]
    fn magnifier_as_q_requires_a_complete_placeholder_inside_one_wide_field() {
        let mut gray = vec![230; (W * H) as usize];
        let mut rows = vec![row("SE", 210, 89, 18), row("Q Search", 30, 39, 76)];
        let query = "Search in this folder";
        assert_eq!(run(&gray, &rows, query), None);
        outline(&mut gray, 20, 34, 180);
        assert_eq!(run(&gray, &rows, query), Some((68, 45)));
        for label in [
            "Q Search results",
            "Q Search history",
            "QSearch",
            "Q Find files",
        ] {
            rows[1] = row(label, 30, 39, 76);
            assert_eq!(run(&gray, &rows, query), None);
        }
        rows[1] = row("Q 搜索", 30, 39, 76);
        assert_eq!(run(&gray, &rows, "点击搜索框"), Some((68, 45)));
        rows.push(row("Q 查找", 30, 89, 76));
        outline(&mut gray, 20, 84, 180);
        assert_eq!(run(&gray, &rows, "点击搜索框"), None);
    }

    #[test]
    fn prompts_need_one_wide_field_and_a_single_search_intent() {
        let mut gray = vec![230; (W * H) as usize];
        let mut rows = vec![row("Search", 30, 39, 42)];
        outline(&mut gray, 20, 34, 58);
        assert_eq!(run(&gray, &rows, "Search for contacts"), None);
        outline(&mut gray, 20, 34, 170);
        assert_eq!(run(&gray, &rows, "Search for contacts"), Some((51, 45)));
        assert_eq!(run(&gray, &rows, "Search for contacts and send"), None);
        assert_eq!(run(&gray, &rows, "Do not click the search bar"), None);
        rows[0] = row("Search results", 30, 39, 100);
        assert_eq!(run(&gray, &rows, "Click the search bar"), None);
        rows[0] = row("在此搜索文件", 30, 39, 90);
        assert_eq!(run(&gray, &rows, "点击搜索框"), Some((75, 45)));
        rows.push(row("Type here to search", 30, 89, 120));
        outline(&mut gray, 20, 84, 180);
        assert_eq!(run(&gray, &rows, "点击搜索框"), None);
    }

    #[test]
    fn text_entry_needs_a_named_input_and_tolerates_one_pixel_of_rounding() {
        let mut gray = vec![230; (W * H) as usize];
        let mut rows = vec![row("Your city", 22, 8, 60), row("Oslo", 32, 39, 40)];
        assert_eq!(run(&gray, &rows, "Enter my city"), None);
        outline(&mut gray, 22, 34, 140);
        assert_eq!(run(&gray, &rows, "Enter my city"), Some((52, 45)));
        assert_eq!(run(&gray, &rows, "Enter my city then save"), None);
        rows[0] = row("城市", 22, 8, 60);
        assert_eq!(run(&gray, &rows, "输入城市"), Some((52, 45)));
        rows[0] = row("城市", 22, 7, 60);
        assert_eq!(run(&gray, &rows, "输入城市"), None);
    }

    #[tokio::test]
    async fn malformed_frames_keep_original_ocr_points() {
        let payload = json!({"engine":"primary","regions":[row("Sync",50,43,50)]});
        let index = super::super::Proposals::new(&payload);
        let orig = index.find("toggle Sync");
        assert!(orig.is_some());
        for (data, w, h) in [
            ("bad!", 360, 140),
            ("AAAA", 360, 140),
            ("AAAA", u32::MAX, 140),
            ("AAAA", 0, 0),
        ] {
            assert_eq!(
                index.locate(data, w, h, &["toggle Sync"]).await,
                vec![orig.clone()]
            );
        }
    }
}
