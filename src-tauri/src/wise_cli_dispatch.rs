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
pub const WISE_DISPATCH_MARKER: &str = "# wise-cli-dispatch-v9: open/reload/web-auto-pro+upload+paste + a2a + collab";
#[cfg(windows)]
pub const WISE_DISPATCH_MARKER: &str = "REM wise-cli-dispatch-v9: open/reload/web-auto-pro+upload+paste + a2a + collab";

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

/// 启动时自愈：旧版顶层脚本（或缺失）时按当前版本重写。
pub fn ensure_wise_dispatch_script() {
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

/// `browse` 走浏览器自动化 sidecar；`open` / `web` 走本机管理桥，在 Wise
/// 内置浏览器打开 URL；其余管理命令原样转发 `wise-collab`。
#[cfg(not(windows))]
pub fn wise_dispatch_script() -> String {
    format!(
        r#"#!/bin/sh
{marker}
DIR="$(cd "$(dirname "$0")" && pwd)"
sub="${{1-}}"
if [ $# -gt 0 ]; then shift; fi
COLLAB="$HOME/.wise/collab/bin/wise-collab"
require_collab() {{
  [ -x "$COLLAB" ] || {{ echo "未找到 wise-collab：启动一次 Wise 后会自动安装" >&2; exit 1; }}
}}
case "$sub" in
  browse|browser)
    exec "$DIR/wise-browse" "$@"
    ;;
  reload|refresh)
    require_collab
    exec "$COLLAB" --reload "$@"
    ;;
  open)
    [ "${{1-}}" = "open" ] && shift
    [ $# -gt 0 ] || {{ echo "用法：wise open <url> [--reload] [--interval <秒>] [--no-focus]" >&2; exit 2; }}
    require_collab
    exec "$COLLAB" --open "$@"
    ;;
  web)
    # 兼容 `wise web reload|refresh [url]`、`wise web open <url>`、`wise web <url>`，
    # 并原生支持内置浏览器高速自动化子命令（snapshot/click/fill/type/select/press/hover/scroll/wait/get/eval/assert/screenshot/batch/tabs/back/forward/close）。
    case "${{1-}}" in
      reload|refresh)
        shift
        require_collab
        exec "$COLLAB" --reload "$@"
        ;;
      tabs|status|snapshot|find|locate|click|fill|type|select|press|key|hover|scroll|drag|highlight|upload|paste|wait|get|eval|assert|screenshot|console|network|diagnostics|cookies|storage|dialog|cancel|takeover|batch|back|forward|close)
        require_collab
        exec "$COLLAB" --web "$@"
        ;;
      open)
        shift
        [ $# -gt 0 ] || {{ echo "用法：wise web open <url> [--wait] [--no-wait] [--reload] [--interval <秒>] [--no-focus]" >&2; exit 2; }}
        require_collab
        exec "$COLLAB" --web open "$@"
        ;;
      ""|help|--help|-h)
        echo "Usage: wise web open <url> [--wait|--no-wait]        打开网页并等待就绪"
        echo "       wise web tabs                                 列出内置浏览器标签页"
        echo "       wise web snapshot [-i] [--diff] [--filter q]  提取 @e1/@e2 交互快照"
        echo "       wise web find <query> [--role button]         语义查找元素并返回 @eN"
        echo "       wise web click|fill|type|select|press|hover   拟真交互操作（带 AI 视觉反馈）"
        echo "       wise web scroll|drag|highlight|upload|paste 滚动/拖拽/聚光灯/文件上传/剪贴板粘贴"
        echo "       wise web diagnostics|console|network          页面报错与网络请求诊断"
        echo "       wise web cookies|storage                      查看或管理 Cookie 与本地存储"
        echo "       wise web get <title|url|text|markdown|html>   提取页面内容"
        echo "       wise web eval <js>                            执行页面 JS"
        echo "       wise web assert <kind> [op] <expected>        确定性断言"
        echo "       wise web screenshot [--som] [--selector @e1]  原生高速截图（支持元素裁剪）"
        echo "       wise web batch '[...]'                        单次请求批量执行多步"
        exit 0
        ;;
      *)
        require_collab
        exec "$COLLAB" --open "$@"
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
    echo "       wise browse <command>      浏览器自动化（独立 Chromium）"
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
        assert!(script.contains("--open"));
        assert!(script.contains("--reload"));
        assert!(script.contains("--web"));
        assert!(script.contains("reload|refresh"));
        assert!(script.contains("snapshot|find|locate|click|fill"));
        assert!(script.contains("highlight|upload|paste|wait"));
        assert!(script.contains("diagnostics|cookies|storage|dialog|cancel|takeover"));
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
