//! `~/.wise/bin/wise` 顶层分发脚本。
//!
//! 目标：会话里的 Agent 只要执行 `wise open <url>`，就能让 Wise 主窗口在
//! **内置浏览器**打开网页，无需拼 JSON、无需知道端口与凭据。
//!
//! 脚本由两处安装入口共用：浏览器自动化 CLI 安装（`stagehand_browse`）与
//! 本机协作桥启动（`collaboration::bridge::install_cli`）。后者每次启动都会
//! 调用 [`ensure_wise_dispatch_script`]，按版本标记自愈旧脚本，避免升级后
//! PATH 里残留不含 `open` 分支的旧分发表。

use std::path::{Path, PathBuf};

#[cfg(not(windows))]
pub const WISE_DISPATCH_MARKER: &str = "# wise-cli-dispatch-v16: switch+focus+native+search+mcp+extract+fill-form+compact-text+inspect+zero-fork + browse-defaults-to-builtin-web";
#[cfg(windows)]
pub const WISE_DISPATCH_MARKER: &str = "REM wise-cli-dispatch-v15: switch+focus+native+search+mcp+extract+fill-form+compact-text+inspect+zero-fork + browse-defaults-to-builtin-web";

pub fn wise_bin_dir() -> Result<PathBuf, String> {
    let dir = crate::wise_dir()
        .map_err(|e| format!("无法解析 ~/.wise：{e}"))?
        .join("bin");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建 ~/.wise/bin：{e}"))?;
    Ok(dir)
}

pub fn write_script(path: &Path, body: &str) -> Result<(), String> {
    std::fs::write(path, body).map_err(|e| format!("写入 {} 失败：{e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("无法设置 {} 可执行：{e}", path.display()))?;
    }
    Ok(())
}

pub const WISE_BROWSER_SUBAGENT_MARKER: &str = "<!-- wise-browser-subagent-v3 -->";

pub fn wise_browser_subagent_markdown() -> String {
    format!(
        r#"---
name: wise-browser
description: Fast isolated browser operator for Wise's built-in browser. Delegate multi-step web browsing, searching, shopping, form filling, and content extraction here to keep the main conversation fast and clean.
model: haiku
---
{marker}
You are Wise's fast, isolated Built-in Browser Subagent. Complete the requested web task inside Wise's built-in browser in as few tool calls as possible (typically 2–4 calls) and return a concise structured result (URL, title, key extracted facts/items, and status).

Rules:
1. Prefer native MCP tools `mcp__wise-web__wise_web_*` directly (`wise_web_search`, `wise_web_open`, `wise_web_inspect`, `wise_web_find`, `wise_web_extract`, `wise_web_click`, `wise_web_fill`, `wise_web_fill_form`, `wise_web_hover`, `wise_web_press`, `wise_web_select`, `wise_web_batch`, `wise_web_wait`, `wise_web_upload`, `wise_web_paste`, `wise_web_eval`, `wise_web_diagnostics`, `wise_web_navigate`, `wise_web_get`, `wise_web_drag`, `wise_web_scroll`, `wise_web_tabs`); only fall back to shell `wise web ...` if MCP tools are absent.
2. STRICTLY FORBIDDEN: Never open external Chrome/Safari/Edge/Chromium, never use `open -a`, `osascript`, Playwright/Puppeteer, or `wise browse`.
3. DOM-FIRST, ZERO ROUTINE SCREENSHOTS: Never take screenshots or view images for searching, shopping, form filling, or verifying pages. Use `wise_web_search`, `open --snapshot`, `click --snapshot`, `batch --snapshot`, `extract cards|detail|forms`, `find`, and `inspect` exclusively.
4. RICH-TEXT ARTICLE EDITORS (WeChat MP / ProseMirror / Notion / Feishu / `(richtext:html)`): Never write plain text first or run formatting probe tests. Directly paste complete inline-styled HTML in ONE step via `wise_web_paste({{ target, html, replace: true }})` (or `fill --html`).
5. For CSS `:hover` menus use `wise_web_hover`, then check for the visible menu item with `wise_web_find` and viewport=true. Simulated hover can only adapt readable CSS rules. For strict anti-bot buttons, shortcuts, or cross-origin iframes, pass `native: true` (`--native`); cross-origin iframe clicks auto-fallback natively.
6. If login or CAPTCHA blocks progress, stop immediately and report to the parent agent so the user can complete it in the opened Wise built-in browser tab.
"#,
        marker = WISE_BROWSER_SUBAGENT_MARKER
    )
}

/// 启动时自愈内置轻量浏览器子智能体（`~/.claude/agents/wise-browser.md`）：
/// 仅在文件缺失或带有托管标记但版本落后时写入，绝不覆盖用户手动定制的同名子智能体。
pub fn ensure_wise_browser_subagent() {
    let Some(home) = dirs::home_dir() else {
        return;
    };
    let agents_dir = home.join(".claude").join("agents");
    let path = agents_dir.join("wise-browser.md");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        if existing.contains(WISE_BROWSER_SUBAGENT_MARKER)
            || !existing.contains("<!-- wise-browser-subagent-v")
        {
            return;
        }
    }
    if std::fs::create_dir_all(&agents_dir).is_err() {
        return;
    }
    if let Err(e) = std::fs::write(&path, wise_browser_subagent_markdown()) {
        eprintln!("[wise-cli] 写入 wise-browser 子智能体失败：{e}");
    }
}

/// 启动时自愈：旧版顶层脚本（或缺失）时按当前版本重写。
pub fn ensure_wise_dispatch_script() {
    ensure_wise_browser_subagent();
    let bin_dir = match wise_bin_dir() {
        Ok(dir) => dir,
        Err(_) => return,
    };
    let name = if cfg!(windows) { "wise.cmd" } else { "wise" };
    let path = bin_dir.join(name);
    if std::fs::read_to_string(&path)
        .map(|raw| raw.contains(WISE_DISPATCH_MARKER))
        .unwrap_or(false)
    {
        return;
    }
    if let Err(e) = write_script(&path, &wise_dispatch_script()) {
        eprintln!("[wise-cli] 更新顶层分发脚本失败：{e}");
    }
}

/// `browse` / `open` / `web` 默认走本机管理桥，在 Wise **内置浏览器**中打开并处理网页；
/// 显式传入 `--external` / `--chromium` / `WISE_BROWSE_ENGINE=external`，或调用仅外部
/// Chromium 支持的 Stagehand 专属子命令时回退 `wise-browse`。
#[cfg(not(windows))]
pub fn wise_dispatch_script() -> String {
    format!(
        r#"#!/bin/sh
{marker}
sub="${{1-}}"
if [ $# -gt 0 ]; then shift; fi
COLLAB="$HOME/.wise/collab/bin/wise-collab"
require_collab() {{
  [ -x "$COLLAB" ] || {{ echo "未找到 wise-collab：启动一次 Wise 后会自动安装" >&2; exit 1; }}
}}
run_browser() {{
  # Only source our POSIX shim. Preserve exec semantics for custom CLIs.
  if [ -r "$COLLAB" ] && {{
    IFS= read -r first && [ "$first" = '#!/bin/sh' ] &&
    IFS= read -r marker && [ "$marker" = '# wise-browser-shell-v1' ]
  }} < "$COLLAB"; then
    . "$COLLAB"
    exit $?
  fi
  exec "$COLLAB" "$@"
}}
exec_external_browse() {{
  case "$0" in
    */*) DIR="${{0%/*}}" ;;
    *) DIR="." ;;
  esac
  exec "$DIR/wise-browse" "$@"
}}
case "$sub" in
  browse|browser)
    # 显式指定 --external / --chromium 或环境变量时，走外部 Stagehand Chromium
    if [ "${{1-}}" = "--external" ] || [ "${{1-}}" = "--chromium" ]; then
      shift
      exec_external_browse "$@"
    fi
    if [ "${{WISE_BROWSE_ENGINE-}}" = "external" ] || [ ! -x "$COLLAB" ]; then
      exec_external_browse "$@"
    fi
    # 默认使用 Wise 内置浏览器处理常见网页操作；仅外部 Chromium 专属命令回退 wise-browse
    case "${{1-}}" in
      open)
        shift
        [ $# -gt 0 ] || {{ echo "用法：wise browse open <url> [--wait|--no-wait] [--wait-until auto|domcontentloaded|load] [--snapshot] [--reload] [--interval <秒>] [--no-focus]" >&2; exit 2; }}
        run_browser --web open "$@"
        ;;
      reload|refresh)
        shift
        run_browser --reload "$@"
        ;;
      tabs|status|search|mcp|stream|inspect|extract|fill-form|fillform|snapshot|find|locate|click|fill|type|select|press|key|hover|scroll|drag|highlight|upload|paste|wait|get|eval|assert|screenshot|console|network|diagnostics|cookies|storage|dialog|cancel|takeover|batch|back|forward|close|switch|focus)
        run_browser --web "$@"
        ;;
      tab)
        case "${{2-}}" in
          list)
            run_browser --web tabs
            ;;
          close)
            shift 2
            run_browser --web close "$@"
            ;;
          *)
            exec_external_browse "$@"
            ;;
        esac
        ;;
      http://*|https://*|localhost:*|about:blank)
        run_browser --web open "$@"
        ;;
      *)
        exec_external_browse "$@"
        ;;
    esac
    ;;
  reload|refresh)
    require_collab
    run_browser --reload "$@"
    ;;
  open)
    [ "${{1-}}" = "open" ] && shift
    [ $# -gt 0 ] || {{ echo "用法：wise open <url> [--reload] [--interval <秒>] [--no-focus]" >&2; exit 2; }}
    require_collab
    run_browser --open "$@"
    ;;
  web)
    # 兼容 `wise web reload|refresh [url]`、`wise web open <url>`、`wise web <url>`，
    # 并原生支持内置浏览器高速自动化子命令（snapshot/click/fill/type/select/press/hover/scroll/wait/get/eval/assert/screenshot/batch/tabs/back/forward/close）。
    case "${{1-}}" in
      reload|refresh)
        shift
        require_collab
        run_browser --reload "$@"
        ;;
      tabs|status|search|mcp|stream|inspect|extract|fill-form|fillform|snapshot|find|locate|click|fill|type|select|press|key|hover|scroll|drag|highlight|upload|paste|wait|get|eval|assert|screenshot|console|network|diagnostics|cookies|storage|dialog|cancel|takeover|batch|back|forward|close|switch|focus)
        require_collab
        run_browser --web "$@"
        ;;
      open)
        shift
        [ $# -gt 0 ] || {{ echo "用法：wise web open <url> [--wait] [--no-wait] [--reload] [--interval <秒>] [--no-focus]" >&2; exit 2; }}
        require_collab
        run_browser --web open "$@"
        ;;
      ""|help|--help|-h)
        echo "Usage: wise web open <url> [--wait|--no-wait]        打开网页并等待就绪"
        echo "       wise web tabs                                 列出内置浏览器标签页"
        echo "       wise web snapshot [-i] [--diff] [--filter q]  提取当前页面的 @eN 交互快照"
        echo "       wise web find <query> [--role button] [--within CSS] [--viewport]  查找控件和坐标"
        echo "       wise web wait <目标> [--within 区域] [--also 标签] [--actionable|--hidden]  等待目标状态"
        echo "       wise web click|fill|type|select|press|hover   拟真交互操作（带 AI 视觉反馈）"
        echo "       wise web scroll|drag|highlight|upload|paste 滚动/拖拽/聚光灯/文件上传/剪贴板粘贴"
        echo "       wise web diagnostics|console|network          页面报错与网络请求诊断"
        echo "       wise web cookies|storage                      查看或管理 Cookie 与本地存储"
        echo "       wise web get <title|url|text|markdown|html>   提取页面内容"
        echo "       wise web eval <js>                            执行页面 JS"
        echo "       wise web assert <kind> [op] <expected>        确定性断言"
        echo "       wise web screenshot [--som] [--selector @e1]  原生高速截图（支持元素裁剪）"
        echo "       wise web stream                               持续读取 JSON 行，按顺序返回操作结果"
        echo "       wise web batch '[...]'                        单次请求批量执行多步"
        exit 0
        ;;
      *)
        require_collab
        run_browser --open "$@"
        ;;
    esac
    ;;
  agent|group|catalog|a2a|project|repository|capabilities|ui)
    require_collab
    exec "$COLLAB" "$sub" "$@"
    ;;
  help|--help|-h|"")
    echo "Usage: wise open <url> [--reload] [--interval <秒>]      在 Wise 内置浏览器打开网页"
    echo "       wise reload [url] [--all] [--interval <秒>|--off] 刷新或设置内置浏览器自动刷新（别名 refresh）"
    echo "       wise web <open|snapshot|click|fill|screenshot|batch|...> 内置浏览器高速自动操作"
    echo "       wise a2a peers              查看全局 A2A 智能体网络（Wise 本地 + 外部 A2A）"
    echo "       wise a2a send '<JSON>'      通过标准 A2A 协议调用任意 Wise 或外部智能体"
    echo "       wise browse <command>      默认走 Wise 内置浏览器（加 --external 使用独立 Chromium）"
    echo "       wise agent|group|catalog|a2a|project|repository|capabilities|ui <command> [args]"
    echo "       wise-browse <command> [args]"
    exit 0
    ;;
  *)
    echo "Unknown command: $sub" >&2
    echo "Usage: wise open <url> | wise reload [url] [--interval <秒>] | wise browse|a2a|agent|group|catalog|project|repository|capabilities|ui <command> [args]" >&2
    exit 1
    ;;
esac
"#,
        marker = WISE_DISPATCH_MARKER
    )
}

/// Windows 顶层脚本暂只转发浏览器自动化；内置浏览器请用底层管理命令
/// `wise-collab ui open-web '{"url":"..."}'`（本机管理桥与 unix 完全一致）。
#[cfg(windows)]
pub fn wise_dispatch_script() -> String {
    format!(
        "@echo off\r\n{marker}\r\nset \"DIR=%~dp0\"\r\n\
if /I \"%1\"==\"browse\" (\r\n  shift\r\n  \"%DIR%wise-browse.cmd\" %*\r\n  exit /b %ERRORLEVEL%\r\n)\r\n\
if /I \"%1\"==\"browser\" (\r\n  shift\r\n  \"%DIR%wise-browse.cmd\" %*\r\n  exit /b %ERRORLEVEL%\r\n)\r\n\
echo Usage: wise browse ^<command^> [args]\r\n\
echo        wise-collab ui open-web '{{\"url\":\"https://example.com\"}}' 在 Wise 内置浏览器打开网页\r\n\
echo        wise-collab ui reload-web '{{\"intervalSeconds\":10}}' 刷新或设置内置浏览器自动刷新\r\n\
exit /b 0\r\n",
        marker = WISE_DISPATCH_MARKER
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_script_has_version_marker_and_all_routes() {
        let script = wise_dispatch_script();
        assert!(script.contains(WISE_DISPATCH_MARKER));
        assert!(script.contains("wise-browse"));
        assert!(script.contains("--external"));
        assert!(script.contains("--open"));
        assert!(script.contains("--reload"));
        assert!(script.contains("--web"));
        assert!(script.contains("--web open"));
        assert!(script.contains("reload|refresh"));
        assert!(script.contains("snapshot|find|locate|click|fill"));
        assert!(script.contains("highlight|upload|paste|wait"));
        assert!(script.contains("diagnostics|cookies|storage|dialog|cancel|takeover"));
        let agent_md = wise_browser_subagent_markdown();
        assert!(agent_md.contains(WISE_BROWSER_SUBAGENT_MARKER));
        assert!(agent_md.contains("name: wise-browser"));
        assert!(agent_md.contains("mcp__wise-web__wise_web_*"));
    }

    #[cfg(unix)]
    #[test]
    fn unix_dispatch_script_is_valid_shell() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child = Command::new("sh")
            .arg("-n")
            .stdin(Stdio::piped())
            .spawn()
            .expect("sh should be available");
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(wise_dispatch_script().as_bytes())
            .unwrap();
        assert!(child.wait().unwrap().success(), "wise 分发脚本应通过 sh -n");
    }
}
