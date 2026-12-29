//! Native macOS Apple Vision OCR (`VNRecognizeTextRequest`) bridge via `objc2`.
//!
//! In-process recognition of Simplified/Traditional Chinese and English with
//! a specialized English path for read-only Latin label proposals. The bridge
//! maps Vision's bottom-left normalized bounding boxes into macOS top-left window coordinates.

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Instant;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisionTextRegion {
    pub kind: String,
    pub text: String,
    pub confidence: f32,
    pub center: VisionPoint,
    pub bounds: VisionBounds,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisionPoint {
    pub x: i64,
    pub y: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisionBounds {
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
}

fn strip_data_url_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(idx) = trimmed.find("base64,") {
        trimmed[idx + "base64,".len()..].trim()
    } else {
        trimmed
    }
}

/// Decoded screenshot frame shared across Vision OCR, SF Symbols matching,
/// control-geometry refinement, and perceptual visual diff (`dhash64`) so
/// base64 decoding, SHA-256 hashing, and grayscale conversion each happen at most once.
pub(super) struct FrameBuffer {
    pub(super) bytes: std::sync::Arc<Vec<u8>>,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) sha256: [u8; 32],
    #[cfg(target_os = "macos")]
    gray: std::sync::OnceLock<Option<std::sync::Arc<Vec<u8>>>>,
    #[cfg(target_os = "macos")]
    dhash: std::sync::OnceLock<Option<u64>>,
}

impl FrameBuffer {
    pub(super) fn from_base64(
        image_base64: &str,
        width: u32,
        height: u32,
    ) -> Result<std::sync::Arc<Self>, String> {
        use sha2::{Digest, Sha256};
        let cleaned = strip_data_url_prefix(image_base64);
        if cleaned.is_empty() || width == 0 || height == 0 {
            return Err("缺少有效截图或像素尺寸，无法执行原生 Apple Vision OCR".to_string());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(cleaned)
            .map_err(|e| format!("解码截图 base64 失败：{e}"))?;
        let sha256 = Sha256::new()
            .chain_update(width.to_be_bytes())
            .chain_update(height.to_be_bytes())
            .chain_update(&bytes)
            .finalize()
            .into();
        Ok(std::sync::Arc::new(Self {
            bytes: std::sync::Arc::new(bytes),
            width,
            height,
            sha256,
            #[cfg(target_os = "macos")]
            gray: std::sync::OnceLock::new(),
            #[cfg(target_os = "macos")]
            dhash: std::sync::OnceLock::new(),
        }))
    }

    #[cfg(target_os = "macos")]
    pub(super) fn gray_pixels_cached(&self) -> Option<std::sync::Arc<Vec<u8>>> {
        if let Some(cached) = self.gray.get() {
            if cached.is_some() {
                super::metrics()
                    .frame_decodes_saved
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            return cached.clone();
        }
        let decoded = gray_pixels(&self.bytes, self.width, self.height).map(std::sync::Arc::new);
        let _ = self.gray.set(decoded);
        self.gray.get().cloned().flatten()
    }

    #[cfg(target_os = "macos")]
    pub(super) fn dhash64_cached(&self) -> Option<u64> {
        if let Some(cached) = self.dhash.get() {
            return *cached;
        }
        let hash = self
            .gray_pixels_cached()
            .and_then(|g| compute_dhash64(&g, self.width, self.height));
        let _ = self.dhash.set(hash);
        hash
    }
}

/// Computes a 64-bit difference hash (`dhash64`) over a grayscale frame on a 9×8 grid.
/// Pure Rust, <0.15ms on typical desktop screenshots.
pub(super) fn compute_dhash64(gray: &[u8], width: u32, height: u32) -> Option<u64> {
    if width < 9 || height < 8 {
        return None;
    }
    let w = width as usize;
    let h = height as usize;
    let needed = w.checked_mul(h)?;
    if gray.len() < needed {
        return None;
    }
    let mut cells = [[0u8; 9]; 8];
    for r in 0..8 {
        let y0 = r * h / 8;
        let y1 = ((r + 1) * h / 8).max(y0 + 1).min(h);
        for c in 0..9 {
            let x0 = c * w / 9;
            let x1 = ((c + 1) * w / 9).max(x0 + 1).min(w);
            let mut sum = 0u64;
            let mut count = 0u64;
            let y_step = ((y1 - y0) / 8).max(1);
            let x_step = ((x1 - x0) / 8).max(1);
            let mut y = y0;
            while y < y1 {
                let row = &gray[y * w..(y + 1) * w];
                let mut x = x0;
                while x < x1 {
                    sum += u64::from(row[x]);
                    count += 1;
                    x += x_step;
                }
                y += y_step;
            }
            cells[r][c] = if count > 0 { (sum / count) as u8 } else { 0 };
        }
    }
    let mut hash = 0u64;
    let mut bit = 0u32;
    for row in &cells {
        for c in 0..8 {
            if row[c] > row[c + 1] {
                hash |= 1u64 << bit;
            }
            bit += 1;
        }
    }
    Some(hash)
}

pub(super) fn dhash_hamming(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Decode in the same coordinate system as system-symbol matching. No
/// screenshot is retained after the current lookup. Call off the async worker.
#[cfg(target_os = "macos")]
pub(super) fn gray_pixels(bytes: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
    if width == 0
        || height == 0
        || width > 16384
        || height > 16384
        || width.saturating_mul(height) > 16_000_000
        || bytes.len() > 24 * 1024 * 1024
    {
        return None;
    }
    let (w, h) = (width as i32, height as i32);
    extern "C" {
        fn wise_gray_pixels(
            bytes: *const u8,
            len: usize,
            w: i32,
            h: i32,
            out: *mut u8,
            capacity: usize,
        ) -> bool;
    }
    let mut pixels = vec![0u8; (w * h) as usize];
    // SAFETY: buffers remain alive during this synchronous call. The
    // decoder checks capacity and verifies both dimensions before drawing.
    if !unsafe {
        wise_gray_pixels(
            bytes.as_ptr(),
            bytes.len(),
            w,
            h,
            pixels.as_mut_ptr(),
            pixels.len(),
        )
    } {
        return None;
    }
    Some(pixels)
}

/// Converts Apple Vision normalized bounding box (origin at bottom-left, range `0.0..=1.0`)
/// into macOS window-local pixel coordinates (origin at top-left).
pub fn vision_norm_bbox_to_window_rect(
    vx: f64,
    vy: f64,
    vw: f64,
    vh: f64,
    image_width: u32,
    image_height: u32,
) -> (VisionBounds, VisionPoint) {
    let iw = image_width.max(1) as f64;
    let ih = image_height.max(1) as f64;

    let x = (vx * iw).clamp(0.0, iw);
    let y = ((1.0 - vy - vh) * ih).clamp(0.0, ih);
    let w = (vw * iw).clamp(0.0, iw - x);
    let h = (vh * ih).clamp(0.0, ih - y);

    let cx = (x + w * 0.5).round().clamp(0.0, (iw - 1.0).max(0.0)) as i64;
    let cy = (y + h * 0.5).round().clamp(0.0, (ih - 1.0).max(0.0)) as i64;

    (
        VisionBounds {
            x: x.round() as i64,
            y: y.round() as i64,
            width: w.round().max(1.0) as i64,
            height: h.round().max(1.0) as i64,
        },
        VisionPoint { x: cx, y: cy },
    )
}

/// Splits whitespace-delimited word boxes from a single OCR line when consecutive words
/// are separated by a wide horizontal control gap (e.g. side-by-side toolbar buttons,
/// menu bar items, or dialog footer buttons like `"Cancel     Save"`), while keeping
/// normal multi-word labels (`"Save As"`, `"System Settings"`) intact.
pub(super) fn split_spaced_word_spans(
    spans: &[(String, [f64; 4])],
    image_width: u32,
    image_height: u32,
) -> Option<Vec<(String, VisionBounds, VisionPoint)>> {
    if spans.len() < 2 || image_width == 0 || image_height == 0 {
        return None;
    }
    let iw = f64::from(image_width);
    let ih = f64::from(image_height);
    let mut rects: Vec<(&str, f64, f64, f64, f64)> = Vec::with_capacity(spans.len());
    for (word, [vx, vy, vw, vh]) in spans {
        if !vx.is_finite()
            || !vy.is_finite()
            || !vw.is_finite()
            || !vh.is_finite()
            || *vw <= 0.0
            || *vh <= 0.0
        {
            return None;
        }
        let x = (vx * iw).clamp(0.0, iw);
        let y = ((1.0 - vy - vh) * ih).clamp(0.0, ih);
        let w = (vw * iw).clamp(0.0, iw - x);
        let h = (vh * ih).clamp(0.0, ih - y);
        if w < 1.0 || h < 1.0 {
            return None;
        }
        rects.push((word.as_str(), x, y, w, h));
    }

    let mut groups: Vec<(String, f64, f64, f64, f64)> = Vec::new();
    let (first_text, fx, fy, fw, fh) = rects[0];
    groups.push((first_text.to_owned(), fx, fy, fx + fw, fy + fh));

    let mut prev = rects[0];
    for &(text, x, y, w, h) in &rects[1..] {
        let prev_right = prev.1 + prev.3;
        let gap = x - prev_right;
        let line_h = prev.4.max(h).max(1.0);
        let prev_cy = prev.2 + prev.4 * 0.5;
        let curr_cy = y + h * 0.5;
        let same_row = (prev_cy - curr_cy).abs() <= line_h * 0.85;
        if same_row && gap >= (line_h * 1.45).max(14.0) {
            groups.push((text.to_owned(), x, y, x + w, y + h));
        } else {
            let last = groups.last_mut().unwrap();
            last.0.push(' ');
            last.0.push_str(text);
            last.1 = last.1.min(x);
            last.2 = last.2.min(y);
            last.3 = last.3.max(x + w);
            last.4 = last.4.max(y + h);
        }
        prev = (text, x, y, w, h);
    }

    if groups.len() < 2 {
        return None;
    }
    let out = groups
        .into_iter()
        .map(|(text, x0, y0, x1, y1)| {
            let w = (x1 - x0).max(1.0);
            let h = (y1 - y0).max(1.0);
            let cx = (x0 + w * 0.5).round().clamp(0.0, (iw - 1.0).max(0.0)) as i64;
            let cy = (y0 + h * 0.5).round().clamp(0.0, (ih - 1.0).max(0.0)) as i64;
            (
                text,
                VisionBounds {
                    x: x0.round() as i64,
                    y: y0.round() as i64,
                    width: w.round().max(1.0) as i64,
                    height: h.round().max(1.0) as i64,
                },
                VisionPoint { x: cx, y: cy },
            )
        })
        .collect();
    Some(out)
}

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::*;
    use objc2::msg_send;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::{NSData, NSRange, NSRect, NSString};
    use std::ffi::CStr;
    use std::os::raw::c_char;

    #[link(name = "Vision", kind = "framework")]
    extern "C" {}

    struct OwnedObj(*mut AnyObject);

    impl Drop for OwnedObj {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _: () = msg_send![self.0, release];
                }
            }
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq)]
    pub(super) enum Mode {
        Bilingual,
        English,
        EnglishV2,
        Fast,
    }

    pub(super) fn run_apple_vision_ocr(
        image_bytes: &[u8],
        image_width: u32,
        image_height: u32,
        max_regions: usize,
        min_confidence: f32,
        mode: Mode,
    ) -> Result<Vec<VisionTextRegion>, String> {
        if image_bytes.is_empty() {
            return Err("图像字节为空，无法执行 Apple Vision OCR".to_string());
        }

        autoreleasepool(|_| unsafe {
            let handler_cls = AnyClass::get(c"VNImageRequestHandler")
                .ok_or_else(|| "无法加载 macOS VNImageRequestHandler 类".to_string())?;
            let req_cls = AnyClass::get(c"VNRecognizeTextRequest")
                .ok_or_else(|| "无法加载 macOS VNRecognizeTextRequest 类".to_string())?;
            let array_cls =
                AnyClass::get(c"NSArray").ok_or_else(|| "无法加载 NSArray 类".to_string())?;
            let dict_cls = AnyClass::get(c"NSDictionary")
                .ok_or_else(|| "无法加载 NSDictionary 类".to_string())?;

            let ns_data = NSData::with_bytes(image_bytes);
            let empty_dict: *mut AnyObject = msg_send![dict_cls, dictionary];

            let handler_alloc: *mut AnyObject = msg_send![handler_cls, alloc];
            let handler_raw: *mut AnyObject =
                msg_send![handler_alloc, initWithData: &*ns_data, options: empty_dict];
            if handler_raw.is_null() {
                return Err("VNImageRequestHandler 初始化失败（可能不是有效图像数据）".to_string());
            }
            let handler = OwnedObj(handler_raw);

            let req_alloc: *mut AnyObject = msg_send![req_cls, alloc];
            let req_raw: *mut AnyObject = msg_send![req_alloc, init];
            if req_raw.is_null() {
                return Err("VNRecognizeTextRequest 初始化失败".to_string());
            }
            let req = OwnedObj(req_raw);

            // VNRequestTextRecognitionLevel: accurate = 0, fast = 1.
            let level = if mode == Mode::Fast { 1isize } else { 0isize };
            let _: () = msg_send![req.0, setRecognitionLevel: level];
            // Skip dictionary beam-search language correction on fast preview passes for lower latency.
            let _: () = msg_send![req.0, setUsesLanguageCorrection: mode != Mode::Fast];

            let lang_zh_hans = NSString::from_str("zh-Hans");
            let lang_zh_hant = NSString::from_str("zh-Hant");
            let lang_en = NSString::from_str("en-US");
            let lang_ptrs: [*const AnyObject; 3] = [
                (&*lang_zh_hans as *const NSString).cast(),
                (&*lang_zh_hant as *const NSString).cast(),
                (&*lang_en as *const NSString).cast(),
            ];
            // Keep the original language order for full reads, mixed input,
            // and verification. Only read-only English proposals specialize.
            if mode == Mode::EnglishV2 {
                // VNRecognizeTextRequestRevision2 is optional. Older and
                // future systems may not expose it in supportedRevisions.
                let revisions: *mut AnyObject = msg_send![req_cls, supportedRevisions];
                if revisions.is_null() {
                    return Err("无法读取 Vision 识别版本".into());
                }
                let supported: bool = msg_send![revisions, containsIndex: 2usize];
                if !supported {
                    return Err("当前系统不支持 Vision 第二版文字识别".into());
                }
                let _: () = msg_send![req.0, setRevision: 2usize];
            }
            let languages = if matches!(mode, Mode::English | Mode::EnglishV2) {
                &lang_ptrs[2..]
            } else {
                &lang_ptrs[..]
            };
            let langs_arr: *mut AnyObject =
                msg_send![array_cls, arrayWithObjects: languages.as_ptr(), count: languages.len()];
            if !langs_arr.is_null() {
                let _: () = msg_send![req.0, setRecognitionLanguages: langs_arr];
            }

            let req_ptr: *const AnyObject = req.0;
            let reqs_arr: *mut AnyObject = msg_send![array_cls, arrayWithObjects: &req_ptr as *const *const AnyObject, count: 1usize];

            let mut err_ptr: *mut AnyObject = std::ptr::null_mut();
            let ok: bool = msg_send![handler.0, performRequests: reqs_arr, error: &mut err_ptr];
            if !ok {
                let desc = if !err_ptr.is_null() {
                    let ns_desc: *const AnyObject = msg_send![err_ptr, localizedDescription];
                    if !ns_desc.is_null() {
                        let utf8: *const c_char = msg_send![ns_desc, UTF8String];
                        if !utf8.is_null() {
                            CStr::from_ptr(utf8).to_string_lossy().into_owned()
                        } else {
                            "未知 Vision 错误".to_string()
                        }
                    } else {
                        "未知 Vision 错误".to_string()
                    }
                } else {
                    "performRequests 返回 false".to_string()
                };
                return Err(format!("Apple Vision OCR 执行失败：{desc}"));
            }

            let results: *mut AnyObject = msg_send![req.0, results];
            if results.is_null() {
                return Ok(Vec::new());
            }
            let count: usize = msg_send![results, count];
            let mut out = Vec::with_capacity(count.min(max_regions));

            for i in 0..count {
                let obs: *mut AnyObject = msg_send![results, objectAtIndex: i];
                if obs.is_null() {
                    continue;
                }
                let confidence: f32 = msg_send![obs, confidence];
                if confidence < min_confidence {
                    continue;
                }
                let candidates: *mut AnyObject = msg_send![obs, topCandidates: 1usize];
                if candidates.is_null() {
                    continue;
                }
                let cand_count: usize = msg_send![candidates, count];
                if cand_count == 0 {
                    continue;
                }
                let cand: *mut AnyObject = msg_send![candidates, objectAtIndex: 0usize];
                if cand.is_null() {
                    continue;
                }
                let ns_text: *const AnyObject = msg_send![cand, string];
                if ns_text.is_null() {
                    continue;
                }
                let utf8: *const c_char = msg_send![ns_text, UTF8String];
                if utf8.is_null() {
                    continue;
                }
                let raw_text = CStr::from_ptr(utf8).to_string_lossy();
                let text = raw_text.trim().to_string();
                if text.is_empty() {
                    continue;
                }

                let bbox: NSRect = msg_send![obs, boundingBox];
                let (bounds, center) = vision_norm_bbox_to_window_rect(
                    bbox.origin.x,
                    bbox.origin.y,
                    bbox.size.width,
                    bbox.size.height,
                    image_width,
                    image_height,
                );

                // Split wide multi-token lines when Apple Vision merges distinct horizontal
                // controls (e.g. menu bar items, tab strips, or "Cancel    Save" footers)
                // into a single line observation.
                let mut split_emitted = false;
                if (bounds.width as f64) >= (bounds.height.max(1) as f64) * 3.2
                    && text.chars().any(char::is_whitespace)
                {
                    let mut utf16_tokens: Vec<(String, usize, usize)> = Vec::new();
                    let mut utf16_pos = 0usize;
                    let mut cur_start = None;
                    let mut cur_word = String::new();
                    for ch in raw_text.chars() {
                        let ch_len = ch.len_utf16();
                        if ch.is_whitespace() {
                            if let Some(start) = cur_start.take() {
                                utf16_tokens.push((
                                    std::mem::take(&mut cur_word),
                                    start,
                                    utf16_pos - start,
                                ));
                            }
                        } else {
                            if cur_start.is_none() {
                                cur_start = Some(utf16_pos);
                            }
                            cur_word.push(ch);
                        }
                        utf16_pos += ch_len;
                    }
                    if let Some(start) = cur_start {
                        utf16_tokens.push((cur_word, start, utf16_pos - start));
                    }

                    if (2..=24).contains(&utf16_tokens.len()) {
                        let mut spans = Vec::with_capacity(utf16_tokens.len());
                        let mut all_valid = true;
                        for (word, loc, len) in utf16_tokens {
                            let range = NSRange {
                                location: loc,
                                length: len,
                            };
                            let mut range_err: *mut AnyObject = std::ptr::null_mut();
                            let rect_obs: *mut AnyObject = msg_send![
                                cand,
                                boundingBoxForRange: range,
                                error: &mut range_err
                            ];
                            if rect_obs.is_null() {
                                all_valid = false;
                                break;
                            }
                            let sub_bbox: NSRect = msg_send![rect_obs, boundingBox];
                            spans.push((
                                word,
                                [
                                    sub_bbox.origin.x,
                                    sub_bbox.origin.y,
                                    sub_bbox.size.width,
                                    sub_bbox.size.height,
                                ],
                            ));
                        }
                        if all_valid {
                            if let Some(parts) =
                                split_spaced_word_spans(&spans, image_width, image_height)
                            {
                                for (part_text, part_bounds, part_center) in parts {
                                    out.push(VisionTextRegion {
                                        kind: "text".to_string(),
                                        text: part_text,
                                        confidence,
                                        center: part_center,
                                        bounds: part_bounds,
                                    });
                                }
                                split_emitted = true;
                            }
                        }
                    }
                }

                if !split_emitted {
                    out.push(VisionTextRegion {
                        kind: "text".to_string(),
                        text,
                        confidence,
                        center,
                        bounds,
                    });
                }
            }

            // Reading order: top-to-bottom (bucketed by 12px row bands), then left-to-right.
            out.sort_by(|a, b| {
                (a.bounds.y / 12)
                    .cmp(&(b.bounds.y / 12))
                    .then_with(|| a.bounds.x.cmp(&b.bounds.x))
            });
            out.truncate(max_regions);
            Ok(out)
        })
    }
}

// Vision serializes accurate model compilation and quick reads within one
// process, including across request revisions. Prime the system model cache
// in an isolated copy of Wise before the first in-process accurate request.
// The child receives no screenshot, user arguments, file path or credentials.
#[cfg(target_os = "macos")]
pub(crate) const WARMUP_ARG: &str = "--wise-internal-prepare-vision";

#[cfg(target_os = "macos")]
fn prime_icon(mode: macos_impl::Mode) -> bool {
    macos_impl::run_apple_vision_ocr(
        include_bytes!("../../icons/128x128.png"),
        128,
        128,
        1,
        0.5,
        mode,
    )
    .is_ok()
}

#[cfg(target_os = "macos")]
pub(crate) fn warmup_worker() {
    let mode = if std::env::var_os("WISE_INTERNAL_VISION_V2").is_some() {
        macos_impl::Mode::EnglishV2
    } else {
        macos_impl::Mode::English
    };
    if prime_icon(mode) {
        println!("wise-vision-ready");
    } else {
        println!("wise-vision-unavailable");
    }
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Warmup {
    Default,
    Revision2,
    Failed,
}

#[cfg(target_os = "macos")]
type Readiness = tokio::sync::watch::Receiver<Option<Warmup>>;

#[cfg(target_os = "macos")]
static PREPARED: std::sync::OnceLock<Readiness> = std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
async fn warmup_attempt(compatibility: bool) -> Option<bool> {
    use std::process::Stdio;
    let exe = std::env::current_exe().ok()?;
    let mut worker = tokio::process::Command::new(exe);
    worker
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if compatibility {
        worker.env("WISE_INTERNAL_VISION_V2", "1");
    }
    #[cfg(not(test))]
    worker.arg(WARMUP_ARG);
    #[cfg(test)]
    worker.args([
        "--ignored",
        "--exact",
        "--nocapture",
        "computer_use::vision_ocr::tests::warmup_child",
    ]);
    let out = worker.output().await.ok()?;
    if !out.status.success() {
        return None;
    }
    out.stdout
        .split(|&c| c == b'\n')
        .find_map(|line| match line {
            b"wise-vision-ready" => Some(true),
            b"wise-vision-unavailable" => Some(false),
            _ => None,
        })
}

// A failed Vision initialization can poison later requests in the same
// process. Retry once in a fresh helper, only on an explicit model failure.
// Both attempts share the original timeout and never receive user pixels.
#[cfg(target_os = "macos")]
async fn isolated_warmup<F: std::future::Future<Output = Option<bool>>>(
    mut attempt: impl FnMut(bool) -> F,
) -> Warmup {
    tokio::time::timeout(std::time::Duration::from_secs(55), async {
        match attempt(false).await {
            Some(true) => Warmup::Default,
            Some(false) if attempt(true).await == Some(true) => Warmup::Revision2,
            _ => Warmup::Failed,
        }
    })
    .await
    .unwrap_or(Warmup::Failed)
}

pub fn warm_local_vision() {
    #[cfg(target_os = "macos")]
    PREPARED.get_or_init(|| {
        let (tx, rx) = tokio::sync::watch::channel(None);
        tokio::spawn(async move {
            tx.send_replace(Some(isolated_warmup(warmup_attempt).await));
        });
        rx
    });
}

#[cfg(target_os = "macos")]
fn is_pending(state: &Readiness) -> bool {
    state.borrow().is_none() && state.has_changed().is_ok()
}

// Only shorten the read-only wait after preview_quality has required a
// unique, high-confidence label for every target. Commands that adjust
// controls or specify a relationship need the full geometry and ranking.
#[cfg(any(target_os = "macos", test))]
fn preview_budget(
    targets: &[&str],
    pending: bool,
    quality: super::visual_match::Preview,
    fallback_available: impl FnOnce() -> bool,
) -> Option<std::time::Duration> {
    use super::visual_match::Preview;
    use std::time::Duration;
    match quality {
        Preview::Complete => return Some(Duration::ZERO),
        // Without the optional engine, a still-pending primary can only
        // wait for preparation and then repeat the same fast recognition.
        // Leave a short opportunity for it to become ready. This result is
        // always tagged as a read-only preview, even on exact OCR matches.
        Preview::Insufficient if pending && !fallback_available() => {
            return Some(Duration::from_millis(350));
        }
        Preview::Insufficient => return None,
        Preview::Qualified => {}
    }
    let navigation = pending
        && !targets.is_empty()
        && targets.iter().all(|target| {
            let q = target.trim().to_ascii_lowercase();
            [
                "open ",
                "view ",
                "show ",
                "check ",
                "find ",
                "go to ",
                "switch to ",
            ]
            .iter()
            .any(|p| q.starts_with(p))
                && ![" next to ", " beside ", " near ", " and ", " or ", " then "]
                    .iter()
                    .any(|s| q.contains(s))
                && !q.contains([',', ';', '\n'])
        });
    Some(Duration::from_millis(if navigation { 100 } else { 350 }))
}

// Re-entering a failed model in the application can also block the
// fast Vision queue. Preserve native recognition for full verification
// and installations without a secondary engine.
#[cfg(target_os = "macos")]
fn use_secondary_after_failure(
    pass: Pass,
    warmup: Option<&Readiness>,
    installed: impl FnOnce() -> bool,
) -> bool {
    pass == Pass::LatinLookup
        && warmup.is_some_and(|rx| *rx.borrow() == Some(Warmup::Failed))
        && installed()
}

#[cfg(target_os = "macos")]
async fn prepared_profile(
    pass: Pass,
    readiness: Option<&Readiness>,
) -> (macos_impl::Mode, &'static str) {
    let Some(state) = readiness else {
        return accurate_profile(pass, Warmup::Failed);
    };
    let mut state = state.clone();
    let ready = state
        .wait_for(Option::is_some)
        .await
        .ok()
        .and_then(|value| *value)
        .unwrap_or(Warmup::Failed);
    accurate_profile(pass, ready)
}

#[cfg(all(target_os = "macos", test))]
pub(super) fn hold_vision_warmup() -> tokio::sync::watch::Sender<Option<Warmup>> {
    let (tx, rx) = tokio::sync::watch::channel(None);
    assert!(PREPARED.set(rx).is_ok(), "run startup profiles separately");
    tx
}

#[cfg(all(target_os = "macos", test))]
pub(super) fn warmup_status() -> Option<Warmup> {
    PREPARED.get().and_then(|state| *state.borrow())
}

#[cfg(all(target_os = "macos", test))]
pub(super) async fn wait_for_vision_warmup(bilingual: bool) {
    if bilingual {
        assert!(PREPARED.get().is_none(), "run each OCR profile separately");
        assert!(
            tokio::task::spawn_blocking(|| prime_icon(macos_impl::Mode::Bilingual))
                .await
                .unwrap()
        );
        return;
    }
    warm_local_vision();
    let mut state = PREPARED.get().unwrap().clone();
    let ready = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        state.wait_for(Option::is_some),
    )
    .await
    .expect("Vision warmup timed out")
    .expect("Vision warmup worker stopped");
    assert!(
        matches!(*ready, Some(Warmup::Default | Warmup::Revision2)),
        "Vision warmup failed"
    );
}

// Vision's accurate recognizer can stall for seconds during initialization.
// Keep outstanding native jobs bounded even after a timeout. The fast
// recognizer has a separate recognition path and uses the same immutable frame.
#[cfg(target_os = "macos")]
struct Recognition {
    rows: Vec<VisionTextRegion>,
    engine: &'static str,
}

// A composited frame may contain only the title or one recognized input,
// even when buttons are visible. Do not penalize small, single-label crops.
#[cfg(any(target_os = "macos", test))]
fn body_labels(rows: &[VisionTextRegion], height: u32) -> usize {
    rows.iter()
        .filter(|row| row.confidence >= 0.35 && row.center.y >= i64::from(height) / 6)
        .count()
}

#[cfg(any(target_os = "macos", test))]
fn sparse_window(rows: &[VisionTextRegion], width: u32, height: u32) -> bool {
    height >= 200 && (rows.iter().all(|r| r.center.y < i64::from(height) / 6)
        || (width >= 320 && body_labels(rows, height) <= 1))
}

#[cfg(any(target_os = "macos", test))]
fn better_coverage(primary: &[VisionTextRegion], other: &[VisionTextRegion], height: u32) -> bool {
    // Never union two recognizers' boxes. An overlap can create a fake
    // duplicate target, or make an ambiguous click appear unique.
    let before = body_labels(primary, height);
    let after = body_labels(other, height);
    after > before || (before == 0 && after == 0 && other.len() > primary.len())
}

// When both native workers are busy (including timed-out blocking
// requests), start the independent fallback without another head start.
// Keep waiting for a native result too, even if Tesseract is unavailable.
#[cfg(any(target_os = "macos", test))]
fn fallback_delay(native_capacity: usize, cold_lookup: bool) -> std::time::Duration {
    std::time::Duration::from_millis(if native_capacity == 0 || cold_lookup {
        0
    } else {
        280
    })
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, PartialEq)]
enum Pass {
    Full,
    LatinLookup,
    Preview,
    ChineseLabel,
}

#[cfg(target_os = "macos")]
fn accurate_profile(pass: Pass, ready: Warmup) -> (macos_impl::Mode, &'static str) {
    use macos_impl::Mode;
    match (pass, ready) {
        (Pass::LatinLookup, Warmup::Default) => (Mode::English, "apple_vision_latin"),
        (Pass::LatinLookup, Warmup::Revision2) => (Mode::EnglishV2, "apple_vision_latin"),
        _ => (Mode::Bilingual, "apple_vision_native"),
    }
}

#[cfg(target_os = "macos")]
async fn run_bounded_vision(
    bytes: std::sync::Arc<Vec<u8>>,
    width: u32,
    height: u32,
    pass: Pass,
) -> Result<Recognition, String> {
    use macos_impl::Mode;
    use tokio::sync::Semaphore;
    use tokio::time::{timeout, Duration};
    static ACCELERATED: Semaphore = Semaphore::const_new(2);
    static FAST: Semaphore = Semaphore::const_new(1);
    let run = |lane: &'static Semaphore, mode: Mode| {
        let bytes = bytes.clone();
        async move {
            let permit = lane.acquire().await.map_err(|_| "Vision OCR 已关闭")?;
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                macos_impl::run_apple_vision_ocr(&bytes, width, height, 1025, 0.0, mode)
            })
            .await
            .map_err(|e| format!("Apple Vision OCR 线程被中断：{e}"))?
        }
    };
    use super::ocr_fallback::Language;
    if pass == Pass::ChineseLabel {
        return super::ocr_fallback::recognize(&bytes, width, height, Language::ChineseLabel)
            .await
            .map(|rows| Recognition {
                rows,
                engine: "tesseract_han",
            })
            .ok_or_else(|| "没有找到中文标签".to_owned());
    }
    if pass == Pass::Preview {
        // A preview may never queue behind another preview, hold the
        // full recognizer hostage, or displace the last-resort fast lane.
        static PREVIEW: Semaphore = Semaphore::const_new(1);
        let permit = PREVIEW.try_acquire().map_err(|_| "快速识别繁忙")?;
        return tokio::task::spawn_blocking(move || {
            let _permit = permit;
            macos_impl::run_apple_vision_ocr(&bytes, width, height, 1025, 0.0, Mode::Fast).map(
                |rows| Recognition {
                    rows,
                    engine: "apple_vision_preview",
                },
            )
        })
        .await
        .map_err(|e| format!("快速识别线程被中断：{e}"))?;
    }
    // Give Vision a head start. Only launch an installed local fallback if
    // Vision is slow or fails. Dropping the fallback kills the child process.
    // Sample before polling the first future: the current request must
    // not count its own permit as evidence of a backlog.
    let warmup = PREPARED.get();
    let pending = warmup.is_some_and(is_pending);
    let cold_lookup = pass == Pass::LatinLookup
        && (pending || warmup.is_some_and(|rx| *rx.borrow() == Some(Warmup::Failed)));
    let head_start = fallback_delay(ACCELERATED.available_permits(), pending);
    // Never enter the accurate queue before warmup completes. The readiness
    // wait is part of the existing deadline, with no semaphore held. Both
    // preview and local fallback remain free to finish in the meantime.
    let accurate = timeout(Duration::from_millis(1200), async {
        let (mode, engine) = prepared_profile(pass, warmup).await;
        if use_secondary_after_failure(pass, warmup, super::ocr_fallback::available) {
            return Err("本地 Vision 初始化失败，使用备用识别".to_owned());
        }
        run(&ACCELERATED, mode)
            .await
            .map(|rows| Recognition { rows, engine })
    });
    let accelerate = tokio::sync::Notify::new();
    let alternate = async {
        if !head_start.is_zero() {
            tokio::select! {
                _ = tokio::time::sleep(head_start) => (),
                _ = accelerate.notified() => (),
            }
        }
        let language = if cold_lookup {
            Language::StartupEnglish
        } else if pass == Pass::LatinLookup {
            Language::English
        } else {
            Language::Bilingual
        };
        super::ocr_fallback::recognize(&bytes, width, height, language).await
    };
    tokio::pin!(accurate, alternate);
    tokio::select! {
        biased;
        result = &mut accurate => {
            // Start the same bounded fallback immediately on error or
            // incomplete recognition. A healthy first result needs no child.
            if let Ok(Ok(recognition)) = result {
                if sparse_window(&recognition.rows, width, height) {
                    accelerate.notify_one();
                    if let Some(extra) = alternate.await {
                        if better_coverage(&recognition.rows, &extra, height) {
                            return Ok(Recognition { rows: extra, engine: "tesseract_local" });
                        }
                    }
                }
                return Ok(recognition);
            }
            accelerate.notify_one();
            if let Some(rows) = alternate.await {
                return Ok(Recognition {rows, engine: "tesseract_local"});
            }
        }
        result = &mut alternate => {
            if let Some(rows) = result {
                return Ok(Recognition { rows, engine: "tesseract_local" });
            }
            if let Ok(Ok(recognition)) = accurate.await {
                return Ok(recognition);
            }
        }
    }
    timeout(Duration::from_millis(900), run(&FAST, Mode::Fast))
        .await
        .map_err(|_| "Apple Vision OCR 超时，请重新检查窗口".to_string())?
        .map(|rows| Recognition {
            rows,
            engine: "apple_vision_fast",
        })
}

// Keep a small bounded LRU set of recognized labels, never the screenshots.
// A new capture must still be obtained for each click. Its bytes and exact
// dimensions must match before an OCR result can be shared, even across calls
// with different confidence thresholds and output limits.
#[cfg(target_os = "macos")]
const MAX_OCR_CACHE_ENTRIES: usize = 8;
#[cfg(target_os = "macos")]
const OCR_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(15);

#[cfg(target_os = "macos")]
type SharedOcrEntry = std::sync::Arc<[tokio::sync::OnceCell<std::sync::Arc<Recognition>>; 4]>;

#[cfg(target_os = "macos")]
struct RecentOcr {
    key: [u8; 32],
    created: Instant,
    result: SharedOcrEntry,
}

#[cfg(target_os = "macos")]
fn ocr_cache_lookup(
    entries: &mut std::collections::VecDeque<RecentOcr>,
    key: [u8; 32],
    ttl: std::time::Duration,
    max_entries: usize,
) -> (SharedOcrEntry, bool) {
    use std::sync::Arc;
    entries.retain(|e| e.created.elapsed() < ttl);
    if let Some(pos) = entries.iter().position(|e| e.key == key) {
        let entry = entries.remove(pos).unwrap();
        let shared = Arc::clone(&entry.result);
        entries.push_back(entry);
        return (shared, true);
    }
    while entries.len() >= max_entries {
        entries.pop_front();
    }
    let result = SharedOcrEntry::default();
    entries.push_back(RecentOcr {
        key,
        created: Instant::now(),
        result: Arc::clone(&result),
    });
    (result, false)
}

#[cfg(target_os = "macos")]
async fn recognize_cached(
    bytes: std::sync::Arc<Vec<u8>>,
    width: u32,
    height: u32,
    key: [u8; 32],
    pass: Pass,
) -> Result<(std::sync::Arc<Recognition>, bool), String> {
    use std::collections::VecDeque;
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex, OnceLock};

    static CACHE: OnceLock<Mutex<VecDeque<RecentOcr>>> = OnceLock::new();
    let (result, slot_hit) = {
        let mut cache = CACHE
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        ocr_cache_lookup(&mut cache, key, OCR_CACHE_TTL, MAX_OCR_CACHE_ENTRIES)
    };
    if !slot_hit {
        // Drop plaintext even if there is no subsequent OCR request. A timer
        // for an older capture must never evict a newer entry.
        let weak = Arc::downgrade(&result);
        tokio::spawn(async move {
            tokio::time::sleep(OCR_CACHE_TTL).await;
            if let Some(result) = weak.upgrade() {
                if let Some(mutex) = CACHE.get() {
                    let mut cache = mutex.lock().unwrap_or_else(|p| p.into_inner());
                    cache.retain(|e| !Arc::ptr_eq(&e.result, &result));
                }
            }
        });
    }
    // OnceCell coalesces concurrent requests without holding the cache lock
    // across Vision work. Failed or cancelled recognition is not memoized.
    let cell = &result[pass as usize];
    let reused = cell.initialized();
    if reused {
        super::metrics().ocr_cache_hits.fetch_add(1, Ordering::Relaxed);
    } else {
        super::metrics().ocr_cache_misses.fetch_add(1, Ordering::Relaxed);
    }
    let regions = cell
        .get_or_try_init(|| async move {
            run_bounded_vision(bytes, width, height, pass)
                .await
                .map(Arc::new)
        })
        .await?;
    Ok((regions.clone(), reused))
}

#[cfg(test)]
pub async fn recognize_text_regions_from_base64(
    image_base64: &str,
    image_width: u32,
    image_height: u32,
    max_regions: usize,
    min_confidence: f32,
) -> Result<Value, String> {
    let frame = FrameBuffer::from_base64(image_base64, image_width, image_height)?;
    recognize_frame(frame, max_regions, min_confidence).await
}

pub(super) async fn recognize_frame(
    frame: std::sync::Arc<FrameBuffer>,
    max_regions: usize,
    min_confidence: f32,
) -> Result<Value, String> {
    // Keep the recognizer's competing futures out of every enclosing
    // desktop action. Poll in place to preserve cancellation on drop.
    Box::pin(recognize_with_frame(
        frame,
        max_regions,
        min_confidence,
        &[],
    ))
    .await
}

pub(super) async fn locate_text_frame(
    frame: std::sync::Arc<FrameBuffer>,
    targets: &[&str],
) -> Result<Value, String> {
    Box::pin(recognize_with_frame(frame, 1024, 0.25, targets)).await
}

#[allow(dead_code)]
pub(super) async fn locate_text(
    image: &str,
    width: u32,
    height: u32,
    targets: &[&str],
) -> Result<Value, String> {
    let frame = FrameBuffer::from_base64(image, width, height)?;
    locate_text_frame(frame, targets).await
}

#[cfg(any(test, target_os = "macos"))]
fn latin_labels(targets: &[&str]) -> bool {
    !targets.is_empty()
        && targets.iter().all(|target| {
            let label = super::visual_match::label_hint(target);
            label.is_ascii()
                && label
                    .bytes()
                    .filter(u8::is_ascii_alphabetic)
                    .take(3)
                    .count()
                    == 3
        })
}

async fn recognize_with_frame(
    frame: std::sync::Arc<FrameBuffer>,
    max_regions: usize,
    min_confidence: f32,
    targets: &[&str],
) -> Result<Value, String> {
    let started = Instant::now();
    #[cfg(target_os = "macos")]
    {
        use std::sync::Arc;
        let key = frame.sha256;
        let image_width = frame.width;
        let image_height = frame.height;
        let bytes = Arc::clone(&frame.bytes);
        let recognize_pass = |pass| {
            let bytes = Arc::clone(&bytes);
            async move {
                let (recognition, reused) =
                    recognize_cached(bytes, image_width, image_height, key, pass).await?;
                Ok::<_, String>(payload(
                    &recognition,
                    reused,
                    started,
                    max_regions,
                    min_confidence,
                ))
            }
        };
        if !latin_labels(targets) {
            let mut full = recognize_pass(Pass::Full).await?;
            // Both Vision and bilingual Tesseract can miss Chinese strokes.
            // Supplement only missing literal labels on read-only calls.
            if super::visual_match::missing_han(&full, targets) {
                let remaining =
                    std::time::Duration::from_millis(650).saturating_sub(started.elapsed());
                if !remaining.is_zero() {
                    if let Ok(Ok(supplement)) =
                        tokio::time::timeout(remaining, recognize_pass(Pass::ChineseLabel)).await
                    {
                        full["preview"] = supplement;
                        full["durationMs"] = json!(started.elapsed().as_millis() as u64);
                    }
                }
            }
            return Ok(full);
        }
        // Race the two reads on the same bytes. A successful full pass is
        // never delayed waiting for a preview. Dropping an unfinished
        // Tesseract request terminates its child process.
        let primary = recognize_pass(Pass::LatinLookup);
        let preview = recognize_pass(Pass::Preview);
        tokio::pin!(primary, preview);
        let quick = tokio::select! {
            biased;
            quick = &mut preview => quick,
            result = &mut primary => return result,
        };
        let Ok(quick) = quick else {
            return primary.await;
        };
        let budget = preview_budget(
            targets,
            PREPARED.get().is_some_and(is_pending),
            super::visual_match::preview_quality(&quick, targets),
            super::ocr_fallback::available,
        );
        let result = match budget {
            None => primary.await,
            Some(limit) if limit <= started.elapsed() => return Ok(quick),
            Some(limit) => {
                let remaining = limit.saturating_sub(started.elapsed());
                match tokio::time::timeout(remaining, primary).await {
                    Ok(result) => result,
                    Err(_) => return Ok(quick),
                }
            }
        };
        match result {
            Ok(mut full) => {
                full["preview"] = quick;
                Ok(full)
            }
            Err(_) => Ok(quick),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (started, frame, max_regions, min_confidence, targets);
        Err("原生 Apple Vision OCR 仅支持 macOS".to_string())
    }
}

#[cfg(target_os = "macos")]
fn payload(
    recognition: &Recognition,
    reused: bool,
    started: Instant,
    max_regions: usize,
    min_confidence: f32,
) -> Value {
    let all = &recognition.rows;
    let limit = max_regions.clamp(1, 1024);
    let mut matching = all
        .iter()
        .filter(|r| r.confidence >= min_confidence.clamp(0.0, 1.0));
    let regions: Vec<_> = matching.by_ref().take(limit).collect();
    json!({
        "engine": recognition.engine,
        "durationMs": started.elapsed().as_millis() as u64,
        "reused": reused,
        "fastFallback": recognition.engine == "apple_vision_fast",
        "truncated": all.len() > 1024 || matching.next().is_some(),
        "regionCount": regions.len(),
        "regions": regions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "isolated worker entry for the test executable"]
    fn warmup_child() {
        warmup_worker();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn failed_warmup_can_only_bypass_read_only_latin_with_local_fallback() {
        let (tx, rx) = tokio::sync::watch::channel(None);
        let check = |pass, installed| use_secondary_after_failure(pass, Some(&rx), || installed);
        for state in [None, Some(Warmup::Default), Some(Warmup::Revision2)] {
            tx.send_replace(state);
            assert!(!check(Pass::LatinLookup, true));
        }
        tx.send_replace(Some(Warmup::Failed));
        assert!(check(Pass::LatinLookup, true));
        assert!(!check(Pass::LatinLookup, false));
        assert!(!check(Pass::Full, true));
        assert!(!check(Pass::Preview, true));
        assert!(!use_secondary_after_failure(
            Pass::LatinLookup,
            None,
            || true
        ));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn only_explicit_model_failure_gets_one_isolated_retry() {
        for (first, second, expected, calls) in [
            (Some(true), None, Warmup::Default, vec![false]),
            (None, Some(true), Warmup::Failed, vec![false]),
            (
                Some(false),
                Some(true),
                Warmup::Revision2,
                vec![false, true],
            ),
            (Some(false), Some(false), Warmup::Failed, vec![false, true]),
            (Some(false), None, Warmup::Failed, vec![false, true]),
        ] {
            let mut seen = vec![];
            let result = isolated_warmup(|compat| {
                seen.push(compat);
                std::future::ready(if compat { second } else { first })
            })
            .await;
            assert_eq!(result, expected);
            assert_eq!(seen, calls);
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn isolated_warmup_gates_only_accurate_work_and_preserves_language() {
        use macos_impl::Mode;
        let (tx, rx) = tokio::sync::watch::channel(None);
        assert!(is_pending(&rx));
        let lookup = prepared_profile(Pass::LatinLookup, Some(&rx));
        tokio::pin!(lookup);
        assert!(futures_util::poll!(&mut lookup).is_pending());
        tx.send_replace(Some(Warmup::Default));
        assert_eq!(lookup.await, (Mode::English, "apple_vision_latin"));
        assert!(!is_pending(&rx));
        assert_eq!(
            prepared_profile(Pass::Full, Some(&rx)).await.0,
            Mode::Bilingual
        );
        tx.send_replace(Some(Warmup::Revision2));
        assert_eq!(
            prepared_profile(Pass::LatinLookup, Some(&rx)).await,
            (Mode::EnglishV2, "apple_vision_latin")
        );
        assert_eq!(
            prepared_profile(Pass::Full, Some(&rx)).await.0,
            Mode::Bilingual
        );
        tx.send_replace(Some(Warmup::Failed));
        assert_eq!(
            prepared_profile(Pass::LatinLookup, Some(&rx)).await.0,
            Mode::Bilingual
        );
        let (closed, state) = tokio::sync::watch::channel(None);
        drop(closed);
        assert!(!is_pending(&state));
        assert_eq!(
            prepared_profile(Pass::LatinLookup, Some(&state)).await.0,
            Mode::Bilingual
        );
    }

    #[test]
    fn short_preview_deadline_is_limited_to_cold_navigation_batches() {
        use super::super::visual_match::Preview;
        let ms = |q: &[&str], pending| {
            preview_budget(q, pending, Preview::Qualified, || {
                panic!("unexpected lookup")
            })
            .unwrap()
            .as_millis()
        };
        assert_eq!(ms(&["Open Preferences", "go to files"], true), 100);
        assert_eq!(ms(&["Open Preferences"], false), 350);
        for q in [
            "adjust volume",
            "toggle sharing",
            "open File and Export",
            "find Save next to Cancel",
            "enable alerts",
            "click OK",
        ] {
            assert_eq!(ms(&["view mail", q], true), 350);
        }
    }

    #[test]
    fn missing_secondary_never_costs_a_second_fast_pass_during_initialization() {
        use super::super::visual_match::Preview;
        let q = &["view account"];
        let wait =
            |pending, installed| preview_budget(q, pending, Preview::Insufficient, || installed);
        assert_eq!(
            wait(true, false),
            Some(std::time::Duration::from_millis(350))
        );
        assert_eq!(wait(true, true), None);
        assert_eq!(wait(false, false), None);
        assert_eq!(
            preview_budget(q, true, Preview::Complete, || unreachable!()),
            Some(std::time::Duration::ZERO)
        );
    }

    #[test]
    fn nested_actions_do_not_embed_the_ocr_state_machine() {
        // A borrowed request and a pinned pointer should be small even
        // in debug builds, independent of the underlying OCR backends.
        let full = recognize_text_regions_from_base64("", 1, 1, 1, 0.0);
        let lookup = locate_text("", 1, 1, &["Preview"]);
        let sizes = [std::mem::size_of_val(&full), std::mem::size_of_val(&lookup)];
        assert!(sizes.iter().all(|&size| size < 1024), "OCR futures: {sizes:?}");
    }

    #[test]
    fn only_latin_label_lookups_can_use_specialized_recognition() {
        assert!(latin_labels(&["Save", "Click the Print button"]));
        assert!(latin_labels(&["点击「Save」按钮"]));
        assert!(!latin_labels(&[]));
        for labels in [
            &["Save", "打印"][..],
            &["123"],
            &["OK"],
            &["Café"],
            &["保存 Save"],
        ] {
            assert!(!latin_labels(labels));
        }
    }

    #[test]
    fn converts_vision_bottom_left_bbox_to_macos_top_left_window_coords() {
        // Vision bbox: left=0.25, bottom=0.70, width=0.50, height=0.10 on 1000x800 image
        // Top-left y = (1.0 - 0.70 - 0.10) * 800 = 160, height = 80 -> center_y = 200
        let (bounds, center) = vision_norm_bbox_to_window_rect(0.25, 0.70, 0.50, 0.10, 1000, 800);
        assert_eq!(bounds.x, 250);
        assert_eq!(bounds.y, 160);
        assert_eq!(bounds.width, 500);
        assert_eq!(bounds.height, 80);
        assert_eq!(center.x, 500);
        assert_eq!(center.y, 200);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_ready_read_only_latin_lookups_change_the_native_language() {
        use macos_impl::Mode;
        assert_eq!(
            accurate_profile(Pass::LatinLookup, Warmup::Default),
            (Mode::English, "apple_vision_latin")
        );
        for (pass, ready) in [
            (Pass::LatinLookup, Warmup::Failed),
            (Pass::Full, Warmup::Default),
            (Pass::Full, Warmup::Failed),
            (Pass::Full, Warmup::Revision2),
        ] {
            assert_eq!(
                accurate_profile(pass, ready),
                (Mode::Bilingual, "apple_vision_native")
            );
        }
    }

    #[test]
    fn busy_native_workers_do_not_delay_local_fallback() {
        assert!(fallback_delay(0, false).is_zero());
        for available in [1, 2] {
            assert!(fallback_delay(available, true).is_zero());
            assert_eq!(fallback_delay(available, false).as_millis(), 280);
        }
    }

    #[test]
    fn sparse_window_fallback_needs_better_body_coverage() {
        let label = |y, confidence| VisionTextRegion {
            kind: "text".into(), text: "验证点击".into(), confidence,
            center: VisionPoint { x: 80, y },
            bounds: VisionBounds { x: 50, y: y - 10, width: 60, height: 20 },
        };
        let partial = [label(237, 0.5), label(330, 0.1)];
        let full = [label(237, 0.9), label(330, 0.9)];
        let title = [label(15, 0.99), label(20, 0.99), label(32, 0.99)];
        assert!(sparse_window(&partial, 840, 524));
        assert!(!sparse_window(&full, 840, 524));
        assert!(!sparse_window(&[label(50, 0.7)], 160, 100));
        assert!(better_coverage(&partial, &full, 524));
        assert!(!better_coverage(&partial, &title, 524));
        assert!(!better_coverage(&full, &full, 524));
    }

    #[test]
    fn splits_wide_spaced_controls_while_preserving_multiword_labels() {
        // 1000x500 image, 20px tall text row (vh = 0.04, vy = 0.46 -> top y = 250).
        // "Save" (x=100..150), "As" (x=158..184 -> 8px word space, stays joined),
        // then wide 66px button gap -> "Cancel" (x=250..320).
        let spans = vec![
            ("Save".to_string(), [0.100, 0.46, 0.050, 0.04]),
            ("As".to_string(), [0.158, 0.46, 0.026, 0.04]),
            ("Cancel".to_string(), [0.250, 0.46, 0.070, 0.04]),
        ];
        let split = split_spaced_word_spans(&spans, 1000, 500).expect("should split wide button gap");
        assert_eq!(split.len(), 2);
        assert_eq!(split[0].0, "Save As");
        assert_eq!(split[0].2, VisionPoint { x: 142, y: 260 });
        assert_eq!(split[1].0, "Cancel");
        assert_eq!(split[1].2, VisionPoint { x: 285, y: 260 });

        // Normal multi-word label with narrow spaces stays unsplit.
        let phrase = vec![
            ("System".to_string(), [0.100, 0.46, 0.060, 0.04]),
            ("Settings".to_string(), [0.168, 0.46, 0.070, 0.04]),
        ];
        assert!(split_spaced_word_spans(&phrase, 1000, 500).is_none());

        // CJK dialog buttons separated by a wide gap split cleanly.
        let cjk = vec![
            ("取消".to_string(), [0.600, 0.10, 0.036, 0.036]),
            ("确定".to_string(), [0.700, 0.10, 0.036, 0.036]),
        ];
        let split_cjk = split_spaced_word_spans(&cjk, 1000, 500).expect("should split CJK buttons");
        assert_eq!(split_cjk.len(), 2);
        assert_eq!(split_cjk[0].0, "取消");
        assert_eq!(split_cjk[1].0, "确定");
    }

    #[test]
    fn strips_data_url_prefix_cleanly() {
        assert_eq!(
            strip_data_url_prefix("data:image/png;base64,iVBORw0KGgo="),
            "iVBORw0KGgo="
        );
        assert_eq!(strip_data_url_prefix("  abc123  "), "abc123");
    }

    #[tokio::test]
    async fn rejects_invalid_base64_and_corrupt_image_bytes_gracefully() {
        assert!(recognize_text_regions_from_base64("", 800, 600, 20, 0.3)
            .await
            .is_err());
        assert!(
            recognize_text_regions_from_base64("not-valid-base64!!!", 800, 600, 20, 0.3)
                .await
                .is_err()
        );
    }

    #[test]
    fn frame_buffer_computes_dhash64_and_distinguishes_frames() {
        let mut grad = vec![0u8; 36 * 24];
        for r in 0..24 {
            for c in 0..36 {
                grad[r * 36 + c] = (c * 7) as u8;
            }
        }
        let h1 = compute_dhash64(&grad, 36, 24).unwrap();
        let h1_same = compute_dhash64(&grad, 36, 24).unwrap();
        assert_eq!(dhash_hamming(h1, h1_same), 0);

        // Reverse horizontal gradient so every pairwise bit flips.
        let mut rev = vec![0u8; 36 * 24];
        for r in 0..24 {
            for c in 0..36 {
                rev[r * 36 + c] = ((35 - c) * 7) as u8;
            }
        }
        let h2 = compute_dhash64(&rev, 36, 24).unwrap();
        assert!(dhash_hamming(h1, h2) >= 40);
        assert!(compute_dhash64(&[0u8; 10], 8, 8).is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn ocr_lru_cache_retains_multiple_frames_and_evicts_oldest() {
        use std::collections::VecDeque;
        let mut cache = VecDeque::new();
        let ttl = std::time::Duration::from_secs(15);
        for i in 0u8..8 {
            let (_, hit) = ocr_cache_lookup(&mut cache, [i; 32], ttl, 8);
            assert!(!hit);
        }
        // Key 0 is still warm at capacity 8 and moves to MRU.
        let (_, hit0) = ocr_cache_lookup(&mut cache, [0; 32], ttl, 8);
        assert!(hit0);
        // Inserting key 8 evicts key 1 (LRU), preserving key 0.
        let (_, hit8) = ocr_cache_lookup(&mut cache, [8; 32], ttl, 8);
        assert!(!hit8);
        assert!(ocr_cache_lookup(&mut cache, [0; 32], ttl, 8).1);
        assert!(!ocr_cache_lookup(&mut cache, [1; 32], ttl, 8).1);
    }

    #[test]
    fn frame_buffer_decodes_once_with_stable_sha256() {
        let b64 = base64::engine::general_purpose::STANDARD.encode(b"fake-png-bytes");
        let f1 = FrameBuffer::from_base64(&b64, 100, 50).unwrap();
        let f2 = FrameBuffer::from_base64(&format!("data:image/png;base64,{b64}"), 100, 50).unwrap();
        assert_eq!(f1.sha256, f2.sha256);
        assert_eq!(&*f1.bytes, b"fake-png-bytes");
    }
}
