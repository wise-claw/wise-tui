//! 本机 CLI → Wise 主工作区的 UI 动作：在内置浏览器（网页标签页）打开 URL。
//!
//! 与协作数据命令不同，这条通道不写数据库，也不进 `management::command` 的
//! SQLite 事务；它只向主工作区窗口派发一个事件，由前端复用
//! `openRepositoryFile(url)` 的既有分流打开网页 tab。属于「Agent / 脚本 →
//! 本机 App」的 Channel 能力，持有本机管理凭据即可调用，不依赖正在执行的任务。

use serde_json::{json, Value};
use tauri::AppHandle;

use super::error::{codes, CResult, CollabError};
use crate::main_window;

/// 主窗监听的事件名；与 `src/constants/wiseOpenWebEvents.ts` 保持一致。
pub const OPEN_WEB_EVENT: &str = "wise-open-web-preview";

const MAX_URL_CHARS: usize = 2048;

/// 前端 `normalizeWebPreviewInput` 同样会拒绝这些协议；这里做纵深防御，
/// 避免事件被其它来源 emit 时把危险地址直接送进原生子 webview。
const BLOCKED_SCHEMES: &[&str] = &["javascript", "data", "file", "vbscript", "blob"];

/// 从管理请求体中解析出待打开的 URL 与是否聚焦窗口。
///
/// 裸域名、中文搜索词、`about:blank` 等输入原样透传，交由前端统一的
/// `normalizeWebPreviewInput` 归一化（补协议 / 转搜索 / 生成新标签页地址）。
pub fn open_web_payload(body: &Value) -> CResult<(String, bool)> {
    let raw = body
        .get("url")
        .and_then(Value::as_str)
        .ok_or_else(|| CollabError::new(codes::INVALID_PAYLOAD, "缺少 url：wise open <url>"))?;
    let url = raw.trim();
    if url.is_empty() {
        return Err(CollabError::new(codes::INVALID_PAYLOAD, "url 不能为空"));
    }
    if url.chars().count() > MAX_URL_CHARS {
        return Err(CollabError::new(
            codes::INVALID_PAYLOAD,
            format!("url 超过 {MAX_URL_CHARS} 字符"),
        ));
    }
    if url.chars().any(char::is_control) {
        return Err(CollabError::new(
            codes::INVALID_PAYLOAD,
            "url 不能包含控制字符",
        ));
    }
    let lower = url.to_ascii_lowercase();
    if BLOCKED_SCHEMES
        .iter()
        .any(|scheme| lower.starts_with(&format!("{scheme}:")))
    {
        return Err(CollabError::new(
            codes::INVALID_PAYLOAD,
            "不支持该协议，只允许 http / https / about:blank 或网址/搜索词",
        ));
    }
    let focus = body.get("focus").and_then(Value::as_bool).unwrap_or(true);
    Ok((url.to_string(), focus))
}

/// 派发「打开网页」事件。聚焦窗口失败只降级（事件已送达），不返回错误。
pub fn dispatch(app: &AppHandle, body: &Value) -> CResult<Value> {
    let (url, focus) = open_web_payload(body)?;
    main_window::emit_to_focused_main_workspace_window(
        app,
        OPEN_WEB_EVENT,
        json!({ "url": url, "focus": focus, "source": "wise-cli" }),
    );
    let focused = if focus {
        // macOS 上 App 可能整体隐藏（Dock / ⌘H），仅 show 单个窗口不够。
        #[cfg(target_os = "macos")]
        let _ = app.show();
        match main_window::focus_main_workspace_window(app) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("[open_web] 聚焦主窗口失败：{e}");
                false
            }
        }
    } else {
        false
    };
    Ok(json!({ "opened": true, "url": url, "focused": focused }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_http_urls_trims_and_defaults_to_focus() {
        let (url, focus) =
            open_web_payload(&json!({ "url": "  https://example.com/a?b=1  " })).unwrap();
        assert_eq!(url, "https://example.com/a?b=1");
        assert!(focus);
    }

    #[test]
    fn accepts_blank_new_tab_bare_host_and_search_text() {
        for input in ["about:blank", "example.com", "谷歌官网", "localhost:5173"] {
            assert_eq!(open_web_payload(&json!({ "url": input })).unwrap().0, input);
        }
        let (_, focus) = open_web_payload(&json!({ "url": "https://example.com", "focus": false })).unwrap();
        assert!(!focus);
    }

    #[test]
    fn rejects_dangerous_schemes_control_chars_and_bad_payloads() {
        for body in [
            json!({ "url": "javascript:alert(1)" }),
            json!({ "url": "DATA:text/html,x" }),
            json!({ "url": "file:///etc/passwd" }),
            json!({ "url": "https://example.com\nX" }),
            json!({ "url": "   " }),
            json!({ "url": "x".repeat(MAX_URL_CHARS + 1) }),
            json!({}),
            json!({ "url": 42 }),
        ] {
            assert!(
                open_web_payload(&body).is_err(),
                "should reject: {body}"
            );
        }
    }
}
