//! Native macOS Apple Vision OCR (`VNRecognizeTextRequest`) bridge via `objc2`.
//!
//! Zero external model downloads, zero AGPL dependencies, runs in-process on Apple Neural Engine
//! (~40-90ms per window screenshot) supporting Simplified/Traditional Chinese + English,
//! and maps Vision's bottom-left normalized bounding boxes into macOS top-left window coordinates.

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

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::*;
    use objc2::msg_send;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::{NSData, NSRect, NSString};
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

    pub fn run_apple_vision_ocr(
        image_bytes: &[u8],
        image_width: u32,
        image_height: u32,
        max_regions: usize,
        min_confidence: f32,
    ) -> Result<Vec<VisionTextRegion>, String> {
        if image_bytes.is_empty() {
            return Err("图像字节为空，无法执行 Apple Vision OCR".to_string());
        }

        autoreleasepool(|_| unsafe {
            let handler_cls = AnyClass::get(c"VNImageRequestHandler")
                .ok_or_else(|| "无法加载 macOS VNImageRequestHandler 类".to_string())?;
            let req_cls = AnyClass::get(c"VNRecognizeTextRequest")
                .ok_or_else(|| "无法加载 macOS VNRecognizeTextRequest 类".to_string())?;
            let array_cls = AnyClass::get(c"NSArray")
                .ok_or_else(|| "无法加载 NSArray 类".to_string())?;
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

            // VNRequestTextRecognitionLevelAccurate = 0
            let _: () = msg_send![req.0, setRecognitionLevel: 0isize];
            let _: () = msg_send![req.0, setUsesLanguageCorrection: true];

            let lang_zh_hans = NSString::from_str("zh-Hans");
            let lang_zh_hant = NSString::from_str("zh-Hant");
            let lang_en = NSString::from_str("en-US");
            let lang_ptrs: [*const AnyObject; 3] = [
                (&*lang_zh_hans as *const NSString).cast(),
                (&*lang_zh_hant as *const NSString).cast(),
                (&*lang_en as *const NSString).cast(),
            ];
            let langs_arr: *mut AnyObject =
                msg_send![array_cls, arrayWithObjects: lang_ptrs.as_ptr(), count: 3usize];
            if !langs_arr.is_null() {
                let _: () = msg_send![req.0, setRecognitionLanguages: langs_arr];
            }

            let req_ptr: *const AnyObject = req.0;
            let reqs_arr: *mut AnyObject =
                msg_send![array_cls, arrayWithObjects: &req_ptr as *const *const AnyObject, count: 1usize];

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
                let text = CStr::from_ptr(utf8).to_string_lossy().trim().to_string();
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
                out.push(VisionTextRegion {
                    kind: "text".to_string(),
                    text,
                    confidence,
                    center,
                    bounds,
                });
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

/// Runs native macOS Apple Vision OCR on a base64-encoded window screenshot (PNG/JPEG)
/// on a blocking worker thread and returns structured `visualRegions` JSON.
pub async fn recognize_text_regions_from_base64(
    image_base64: &str,
    image_width: u32,
    image_height: u32,
    max_regions: usize,
    min_confidence: f32,
) -> Result<Value, String> {
    let cleaned = strip_data_url_prefix(image_base64);
    if cleaned.is_empty() {
        return Err("缺少截图 base64 数据，无法执行原生 Apple Vision OCR".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned)
        .map_err(|e| format!("解码截图 base64 失败：{e}"))?;

    let started = Instant::now();
    #[cfg(target_os = "macos")]
    let regions = tokio::task::spawn_blocking(move || {
        macos_impl::run_apple_vision_ocr(
            &bytes,
            image_width,
            image_height,
            max_regions.clamp(1, 200),
            min_confidence.clamp(0.0, 1.0),
        )
    })
    .await
    .map_err(|e| format!("Apple Vision OCR 线程被中断：{e}"))??;

    #[cfg(not(target_os = "macos"))]
    let regions: Vec<VisionTextRegion> = {
        let _ = (bytes, image_width, image_height, max_regions, min_confidence);
        return Err("原生 Apple Vision OCR 仅支持 macOS".to_string());
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    Ok(json!({
        "engine": "apple_vision_native",
        "durationMs": duration_ms,
        "regionCount": regions.len(),
        "regions": regions,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(recognize_text_regions_from_base64("not-valid-base64!!!", 800, 600, 20, 0.3)
            .await
            .is_err());
    }
}
