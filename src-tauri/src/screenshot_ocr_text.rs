//! Ordering and clipboard decisions for the standalone screenshot OCR shortcut.

#[derive(Clone, Debug)]
pub(crate) struct OcrLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub height: f64,
}

pub(crate) fn format_ocr_text(mut lines: Vec<OcrLine>) -> String {
    lines.retain(|line| {
        !line.text.trim().is_empty()
            && line.x.is_finite()
            && line.y.is_finite()
            && line.height.is_finite()
            && line.height > 0.0
    });
    lines.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    let mut rows: Vec<(f64, f64, Vec<OcrLine>)> = Vec::new();
    for line in lines {
        if let Some((y, height, items)) = rows.last_mut() {
            if (line.y - *y).abs() <= height.min(line.height) * 0.45 {
                items.push(line);
                continue;
            }
        }
        rows.push((line.y, line.height, vec![line]));
    }
    rows.into_iter()
        .map(|(_, _, mut items)| {
            items.sort_by(|a, b| a.x.total_cmp(&b.x));
            items
                .into_iter()
                .map(|line| line.text.trim().to_string())
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Empty/cancelled recognition must leave the user's existing clipboard intact.
pub(crate) fn copy_if_recognized<F>(text: &str, copy: F) -> Result<bool, String>
where
    F: FnOnce(&str) -> Result<(), String>,
{
    let text = text.trim();
    if text.is_empty() {
        return Ok(false);
    }
    copy(text)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn line(text: &str, x: f64, y: f64) -> OcrLine {
        OcrLine {
            text: text.into(),
            x,
            y,
            height: 20.0,
        }
    }
    #[test]
    fn orders_rows_and_words_from_top_to_bottom_and_left_to_right() {
        let lines = vec![
            line("World", 90.0, 22.0),
            line("第二行", 2.0, 60.0),
            line("Hello", 2.0, 20.0),
        ];
        assert_eq!(format_ocr_text(lines), "Hello World\n第二行");
    }
    #[test]
    fn filters_invalid_or_empty_lines() {
        let lines = vec![
            line("  ", 0.0, 0.0),
            line("valid", 0.0, 1.0),
            line("bad", f64::NAN, 2.0),
        ];
        assert_eq!(format_ocr_text(lines), "valid");
    }
    #[test]
    fn clipboard_is_only_written_for_nonempty_text_and_errors_propagate() {
        let mut calls = Vec::new();
        assert_eq!(
            copy_if_recognized(" \n ", |s| {
                calls.push(s.to_string());
                Ok(())
            }),
            Ok(false)
        );
        assert!(calls.is_empty());
        assert_eq!(
            copy_if_recognized(" 文本\n", |s| {
                calls.push(s.to_string());
                Ok(())
            }),
            Ok(true)
        );
        assert_eq!(calls, vec!["文本"]);
        assert_eq!(
            copy_if_recognized("文字", |_| Err("clipboard unavailable".into())),
            Err("clipboard unavailable".into())
        );
    }
}
