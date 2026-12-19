//! Project a uniquely named accessibility control into pixels of the very
//! same observation. This is a candidate for inspection, never a blind click.
use serde_json::{json, Value};

pub(super) const LIMIT: usize = 512;

pub(super) struct Controls<'a> {
    bounds: &'a Value,
    capture_error: Option<&'static str>,
    incomplete: bool,
    labels: std::collections::HashMap<String, Option<&'a Value>>,
    normalized: std::collections::HashMap<String, Option<&'a Value>>,
    buttons: std::collections::HashMap<&'a str, Option<&'a Value>>,
    width: u32,
    height: u32,
}

impl<'a> Controls<'a> {
    pub(super) fn new(snapshot: &'a Value, width: u32, height: u32) -> Self {
        let root = snapshot.get("structuredContent").unwrap_or(snapshot);
        let rows = root["elements"].as_array().map_or(&[][..], Vec::as_slice);
        // Some drivers mark elements_complete=false even for an unfiltered
        // full tree. Explicit truncation and returned counts are stronger.
        let incomplete = rows.len() >= LIMIT
            || root["truncated"] == true
            || root["has_more"] == true
            || root["total_element_count"]
                .as_u64()
                .is_some_and(|n| n > rows.len() as u64);
        let mut capture_error = (root["screenshot_frame_valid"] == false)
            .then_some("截图与窗口几何信息不一致，请重新检查窗口。");
        let mut labels = std::collections::HashMap::with_capacity(rows.len().min(LIMIT));
        let mut normalized = std::collections::HashMap::with_capacity(rows.len().min(LIMIT));
        let mut buttons = std::collections::HashMap::new();
        for row in rows.iter().take(LIMIT) {
            if row["role"] == "AXSheet" || row["modal"] == true {
                capture_error = Some("当前窗口存在模态对话框，请先检查对话框。");
            }
            if row["role"] == "AXButton" {
                if let Some(
                    role @ ("AXCloseButton" | "AXMinimizeButton" | "AXZoomButton"
                    | "AXFullScreenButton"),
                ) = row["subrole"].as_str()
                {
                    buttons
                        .entry(role)
                        .and_modify(|hit| *hit = None)
                        .or_insert(Some(row));
                }
            }
            if let Some(label) = row
                .get("label")
                .or_else(|| row.get("title"))
                .or_else(|| row.get("name"))
                .or_else(|| row.get("description"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                // Keep ambiguous names as tombstones. A disabled or duplicate
                // literal name must not fall through to a different AX target.
                labels
                    .entry(label.to_ascii_lowercase())
                    .and_modify(|hit| *hit = None)
                    .or_insert(Some(row));
                let norm = super::executor::normalize_ocr_label(label);
                if !norm.is_empty() {
                    normalized
                        .entry(norm)
                        .and_modify(|hit| *hit = None)
                        .or_insert(Some(row));
                }
            }
        }
        Self {
            capture_error,
            incomplete,
            bounds: &root["window_bounds"],
            labels,
            normalized,
            buttons,
            width,
            height,
        }
    }

    // Only Ok(None) permits the next recognizer to try. Never let OCR or
    // a model silently override a known ambiguity, disabled control or drift.
    pub(super) fn resolve(&self, target: &str) -> Result<Option<Value>, &'static str> {
        self.lookup(target, true)
    }

    pub(super) fn literal(&self, target: &str) -> Result<Option<Value>, &'static str> {
        self.lookup(target, false)
    }

    fn lookup(&self, target: &str, use_subrole: bool) -> Result<Option<Value>, &'static str> {
        if let Some(reason) = self.capture_error {
            return Err(reason);
        }
        let literal = target.trim();
        let Some(hit) = self.labels.get(&literal.to_ascii_lowercase()).or_else(|| {
            let hint = super::visual_match::label_hint(literal);
            if hint != literal {
                if let Some(hit) = self.labels.get(&hint.to_ascii_lowercase()) {
                    return Some(hit);
                }
            }
            if use_subrole {
                let norm = super::executor::normalize_ocr_label(hint);
                if !norm.is_empty() {
                    if let Some(hit) = self.normalized.get(&norm) {
                        return Some(hit);
                    }
                }
                if !self.buttons.is_empty() {
                    return self
                        .buttons
                        .get(super::symbols::window_subrole(&hint.to_ascii_lowercase())?);
                }
            }
            None
        }) else {
            return Ok(None);
        };
        let hit = hit.ok_or("窗口中有多个同名目标，请检查控件或指定序号。")?;
        if hit["enabled"] == false
            || hit["hidden"] == true
            || hit["visible"] == false
            || hit["secure"] == true
            || hit["subrole"] == "AXSecureTextField"
        {
            return Err("目标不可见、已禁用或受保护。");
        }
        let role_ok = match hit["role"].as_str() {
            Some(
                "AXButton"
                | "AXLink"
                | "AXCheckBox"
                | "AXRadioButton"
                | "AXPopUpButton"
                | "AXMenuButton"
                | "AXSwitch"
                | "AXMenuItem"
                | "AXTab"
                | "AXComboBox"
                | "AXDisclosureTriangle"
                | "AXSlider"
                | "AXIncrementor",
            ) => true,
            Some("AXTextField" | "AXTextArea") if use_subrole => true,
            _ => false,
        };
        if !role_ok {
            return Ok(None);
        }
        if self.incomplete {
            return Err("控件列表不完整，无法确认目标唯一。");
        }
        self.project(hit)
            .map(Some)
            .ok_or("控件位置无效或与截图不一致，请重新检查窗口。")
    }

    fn project(&self, hit: &Value) -> Option<Value> {
        let (width, height) = (self.width, self.height);
        let frame = &hit["frame"];
        let bounds = self.bounds;
        let w = bounds["width"].as_f64()?;
        let h = bounds["height"].as_f64()?;
        // Window origins can be negative, especially on secondary displays.
        // screenshot_scale describes the native display, not the returned JPEG.
        if w <= 0.0
            || h <= 0.0
            || width == 0
            || height == 0
            || (w * f64::from(height) - h * f64::from(width)).abs() > w + h
        {
            return None;
        }
        let project = |key: &str, span: &str, points: f64, pixels: u32| -> Option<i64> {
            let start = frame[key].as_f64()? - bounds[key].as_f64()?;
            let length = frame[span].as_f64()?;
            if start < 0.0 || length <= 0.0 || start + length > points {
                return None;
            }
            let scale = f64::from(pixels) / points;
            let pixel = ((start + length * 0.5) * scale).floor();
            // A scaled screenshot may round the two edges independently.
            // Confirm both edges and require the projected point to lie
            // inside the driver's rectangle, even on secondary displays.
            if let Some(rect) = hit.get("screenshot_frame") {
                let origin = rect[key].as_f64()?;
                let extent = rect[span].as_f64()?;
                if extent < 2.0
                    || origin < 0.0
                    || origin + extent > f64::from(pixels) + 1.0
                    || (start * scale - origin).abs() > 1.5
                    || ((start + length) * scale - (origin + extent)).abs() > 1.5
                    || !(origin..origin + extent).contains(&pixel)
                {
                    return None;
                }
            }
            // Reject tiny targets that have no usable interior after resampling.
            if length * scale < 2.0 || !(0.0..f64::from(pixels)).contains(&pixel) {
                return None;
            }
            Some(pixel as i64)
        };
        let x = project("x", "w", w, width)?;
        let y = project("y", "h", h, height)?;
        let matched_label = hit
            .get("label")
            .or_else(|| hit.get("title"))
            .or_else(|| hit.get("name"))
            .or_else(|| hit.get("description"))
            .cloned()
            .unwrap_or(Value::Null);
        let mut result = json!({"x":x,"y":y,"imageWidth":width,"imageHeight":height,
        "role":hit["role"],"matchedText":matched_label,"engine":"ax_frame",
        "requiresVerification":true});
        if let Some(token) = hit["element_token"].as_str().filter(|t| !t.is_empty()) {
            result["elementToken"] = json!(token);
        }
        Some(result)
    }
}

#[cfg(test)]
fn locate(snapshot: &Value, target: &str, width: u32, height: u32) -> Option<Value> {
    Controls::new(snapshot, width, height)
        .resolve(target)
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Value {
        json!({"window_bounds":{"x":-1500,"y":-80,"width":1600,"height":900},
            "screenshot_scale":2,"elements":[{"role":"AXButton","label":"定位","enabled":true,
            "element_token":"a:1","frame":{"x":-720,"y":350,"w":40,"h":40}}]})
    }

    #[test]
    fn window_subroles_do_not_require_localized_button_labels() {
        let mut snap = sample();
        snap["elements"][0]["subrole"] = json!("AXCloseButton");
        snap["elements"][0]["label"] = json!("");
        let controls = Controls::new(&snap, 1280, 720);
        assert!(controls.literal("关闭窗口").unwrap().is_none());
        assert!(controls.resolve("close").unwrap().is_none());
        assert!(controls.resolve("close tab").unwrap().is_none());
        assert_eq!(
            controls.resolve("点击关闭窗口按钮").unwrap().unwrap()["elementToken"],
            "a:1"
        );
        snap["elements"][0]["enabled"] = json!(false);
        assert!(Controls::new(&snap, 1280, 720)
            .resolve("close this window")
            .is_err());
        let mut second = snap["elements"][0].clone();
        second["enabled"] = json!(true);
        snap["elements"].as_array_mut().unwrap().push(second);
        assert!(Controls::new(&snap, 1280, 720).resolve("关闭窗口").is_err());
        snap["elements"][1]["label"] = json!("关闭窗口");
        assert!(Controls::new(&snap, 1280, 720)
            .resolve("关闭窗口")
            .unwrap()
            .is_some());
    }

    #[test]
    fn scales_the_current_capture_instead_of_native_display_pixels() {
        for (w, h) in [(1280, 720), (3200, 1800), (853, 480)] {
            let point = locate(&sample(), "定位", w, h).unwrap();
            assert_eq!(point["x"], w / 2);
            assert_eq!(point["y"], h / 2);
            assert_eq!(point["elementToken"], "a:1");
            assert_eq!(point["requiresVerification"], true);
        }
    }

    #[test]
    fn bounds_and_image_rect_must_agree_after_rounding() {
        let mut snap = sample();
        snap["elements"][0]["screenshot_frame"] = json!({"x":624,"y":344,"w":32,"h":32});
        assert!(Controls::new(&snap, 1280, 720)
            .resolve("定位")
            .unwrap()
            .is_some());
        snap["elements"][0]["screenshot_frame"]["x"] = json!(625);
        assert!(Controls::new(&snap, 1280, 720)
            .resolve("定位")
            .unwrap()
            .is_some());
        for (field, value) in [("x", 630), ("y", -1), ("w", 16), ("h", 0)] {
            let mut changed = snap.clone();
            changed["elements"][0]["screenshot_frame"][field] = json!(value);
            assert!(Controls::new(&changed, 1280, 720).resolve("定位").is_err());
        }
        snap["total_element_count"] = json!(2);
        let controls = Controls::new(&snap, 1280, 720);
        assert!(controls.resolve("定位").is_err());
        assert!(controls.resolve("查找").unwrap().is_none());
        snap["screenshot_frame_valid"] = json!(false);
        assert!(Controls::new(&snap, 1280, 720).resolve("查找").is_err());
    }

    #[test]
    fn ambiguous_or_disabled_literal_blocks_shorter_instruction_hint() {
        let mut snap = sample();
        let literal = json!({"label":"点击定位按钮","enabled":false,"role":"AXButton"});
        snap["elements"]
            .as_array_mut()
            .unwrap()
            .push(literal.clone());
        assert!(locate(&snap, "点击定位按钮", 1280, 720).is_none());
        snap["elements"].as_array_mut().unwrap().push(literal);
        let controls = Controls::new(&snap, 1280, 720);
        assert!(controls.resolve("点击定位按钮").is_err());
        assert!(controls.resolve("请点击「定位」").unwrap().is_some());
    }

    #[test]
    fn rejects_ambiguous_incomplete_clipped_and_disabled_candidates() {
        let check = |snap: &Value| assert!(locate(snap, "定位", 1280, 720).is_none());
        for key in ["truncated", "has_more"] {
            let mut snap = sample();
            snap[key] = json!(true);
            check(&snap);
        }
        for (key, value) in [
            ("enabled", json!(false)),
            ("role", json!("AXStaticText")),
            ("label", json!("取消定位")),
            ("hidden", json!(true)),
            ("secure", json!(true)),
        ] {
            let mut snap = sample();
            snap["elements"][0][key] = value;
            check(&snap);
        }
        let mut snap = sample();
        snap["elements"][0]["frame"]["x"] = json!(-1501);
        check(&snap);
        let mut snap = sample();
        snap["elements"]
            .as_array_mut()
            .unwrap()
            .push(sample()["elements"][0].clone());
        check(&snap);
        assert!(locate(&sample(), "定位", 1000, 1000).is_none());
    }

    #[test]
    fn resolves_normalized_punctuation_and_extended_interactive_roles() {
        let snap = json!({
            "window_bounds": {"x": 0, "y": 0, "width": 1000, "height": 500},
            "elements": [
                {"role": "AXMenuItem", "title": "Save As…", "enabled": true, "element_token": "s:1", "frame": {"x": 20, "y": 20, "w": 80, "h": 24}},
                {"role": "AXTab", "name": "常规", "enabled": true, "element_token": "s:2", "frame": {"x": 120, "y": 20, "w": 60, "h": 24}},
                {"role": "AXTextField", "label": "搜索：", "enabled": true, "element_token": "s:3", "frame": {"x": 220, "y": 20, "w": 160, "h": 24}}
            ]
        });
        let controls = Controls::new(&snap, 1000, 500);
        assert_eq!(controls.resolve("Save As").unwrap().unwrap()["elementToken"], "s:1");
        assert!(controls.literal("Save As").unwrap().is_none());
        assert_eq!(controls.resolve("常规").unwrap().unwrap()["elementToken"], "s:2");
        assert_eq!(controls.resolve("搜索").unwrap().unwrap()["elementToken"], "s:3");
        assert!(controls.literal("搜索：").unwrap().is_none());
    }
}
