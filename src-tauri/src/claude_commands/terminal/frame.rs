//! Lightweight terminal frame DTO retained for IPC wire compatibility.
//!
//! 内置终端已全面改用前端 xterm.js 直接消费原始 PTY replay 字节流，
//! 后端不再维护重复的 alacritty_terminal 网格与滚动历史。

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};

/// One styled run within a screen row.
#[derive(Clone, Debug, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalCellRun {
    pub text: String,
    /// `#rrggbb`
    pub fg: String,
    /// `#rrggbb`
    pub bg: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub bold: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub italic: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub underline: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub dim: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub strike: bool,
}

#[derive(Clone, Debug, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalCursorDto {
    pub col: u16,
    pub row: u16,
    pub visible: bool,
}

#[derive(Clone, Debug, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalFrameDto {
    pub cols: u16,
    pub rows: u16,
    pub cursor: TerminalCursorDto,
    pub lines: Vec<Vec<TerminalCellRun>>,
}

static PALETTE_IS_DARK: AtomicBool = AtomicBool::new(true);

pub(crate) fn set_palette_is_dark(dark: bool) -> bool {
    PALETTE_IS_DARK.swap(dark, Ordering::Relaxed) != dark
}

pub(crate) fn empty_frame(cols: u16, rows: u16) -> TerminalFrameDto {
    TerminalFrameDto {
        cols,
        rows,
        cursor: TerminalCursorDto {
            col: 0,
            row: 0,
            visible: true,
        },
        lines: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_frame_preserves_dimensions_without_grid_allocation() {
        let frame = empty_frame(80, 24);
        assert_eq!(frame.cols, 80);
        assert_eq!(frame.rows, 24);
        assert!(frame.lines.is_empty());
        assert!(frame.cursor.visible);
    }

    #[test]
    fn palette_toggle_reports_changes_only() {
        set_palette_is_dark(true);
        assert!(set_palette_is_dark(false));
        assert!(!set_palette_is_dark(false));
        assert!(set_palette_is_dark(true));
    }
}
