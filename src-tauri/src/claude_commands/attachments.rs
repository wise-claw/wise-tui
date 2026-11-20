use crate::wise_dir;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use reqwest::Client;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use uuid::Uuid;

#[cfg(target_os = "macos")]
static SCREENSHOT_CAPTURE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static SCREENSHOT_OCR_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
const SCREENSHOT_CANCELLED: &str = "截屏已取消";

#[cfg(target_os = "macos")]
struct CaptureGuard;
#[cfg(target_os = "macos")]
impl Drop for CaptureGuard {
    fn drop(&mut self) {
        SCREENSHOT_CAPTURE_IN_PROGRESS.store(false, Ordering::Release);
    }
}

/// Launches macOS `screencapture -i` for interactive area selection.
/// Returns base64-encoded image data and original filename.
///
/// Note: We intentionally do **not** fall back to `screencapture -w`. On recent macOS,
/// `-w` often fails with stderr like "could not create image from window" (permissions /
/// compositor), and `-i` failing (e.g. user pressed Esc) would incorrectly trigger that path.
fn capture_screenshot_blocking() -> Result<ScreenshotResult, String> {
    #[cfg(not(target_os = "macos"))]
    {
        return Err("截屏仅支持 macOS".into());
    }

    #[cfg(target_os = "macos")]
    {
        if SCREENSHOT_CAPTURE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err("已有截屏正在进行，请先完成或取消当前选区。".into());
        }
        let _capture_guard = CaptureGuard;
        let tmp_dir = std::env::temp_dir();
        // UUID：避免同一秒内并发/双监听两次截屏时争用同一临时文件名
        let filename = format!("screenshot_{}.png", Uuid::new_v4());
        let tmp_path = tmp_dir.join(&filename);
        let tmp_str = tmp_path.to_str().ok_or("invalid temp path")?;

        let out = Command::new("screencapture")
            .args(["-i", "-x", tmp_str])
            .output()
            .map_err(|e| format!("无法启动 screencapture: {e}"))?;

        if !out.status.success() {
            let _ = fs::remove_file(&tmp_path);
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let sys = if !stderr.is_empty() {
                stderr
            } else if !stdout.is_empty() {
                stdout
            } else {
                String::new()
            };
            if sys.is_empty() && screen_capture_access_granted() {
                return Err(SCREENSHOT_CANCELLED.into());
            }
            let sys_lower = sys.to_lowercase();
            // `screencapture -i` 框选失败时常见：未授权、跨屏选区、受保护内容（CG 无法从 rect 出图）
            let rect_hint = if sys_lower.contains("rect")
                || sys_lower.contains("could not create image")
            {
                " 若已授权仍失败：请只在主显示器上框选（勿跨多块屏幕），并避开视频/DRM 等受保护窗口。"
            } else {
                ""
            };
            let base = "截屏未完成（可能已按 Esc 取消），或未授予屏幕录制权限。";
            let perm = "请在「系统设置 → 隐私与安全性 → 屏幕录制」中为 Wise 开启；使用 `bun run tauri:dev` 时请同时为承载该命令的终端（如 Cursor 内置终端对应的 App）开启屏幕录制。";
            if sys.is_empty() {
                return Err(format!("{base}{rect_hint} {perm}"));
            }
            return Err(format!("{base}{rect_hint} {perm} 系统输出：{sys}"));
        }

        if !tmp_path.is_file() {
            if out.stderr.is_empty() && out.stdout.is_empty() && screen_capture_access_granted() {
                return Err(SCREENSHOT_CANCELLED.into());
            }
            return Err(format!(
                "截屏命令已成功结束，但未生成图片文件（{tmp_str}）。请确认「屏幕录制」中已允许 Wise；若使用 tauri:dev，也请允许启动它的终端应用。框选时请避免跨显示器。"
            ));
        }

        let bytes = fs::read(&tmp_path).map_err(|e| format!("读取截屏文件失败: {e}"));
        let _ = fs::remove_file(&tmp_path);
        let bytes = bytes?;

        Ok(ScreenshotResult {
            filename,
            mime: "image/png".to_string(),
            base64_data: B64.encode(&bytes),
        })
    }
}

#[cfg(target_os = "macos")]
fn screen_capture_access_granted() -> bool {
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    unsafe { CGPreflightScreenCaptureAccess() }
}

#[tauri::command]
pub(crate) async fn capture_screenshot() -> Result<ScreenshotResult, String> {
    tokio::task::spawn_blocking(capture_screenshot_blocking)
        .await
        .map_err(|e| format!("capture_screenshot 任务异常: {e}"))?
}

#[derive(Serialize)]
pub(crate) struct ScreenshotResult {
    filename: String,
    mime: String,
    base64_data: String,
}

fn decode_screenshot_png(base64_data: &str) -> Result<Vec<u8>, String> {
    if base64_data.len() > 90_000_000 {
        return Err("截图文件过大，请缩短滚动截屏。".into());
    }
    let bytes = B64
        .decode(base64_data)
        .map_err(|_| "截图数据无效".to_string())?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("截图必须为 PNG 图片".into());
    }
    Ok(bytes)
}

#[cfg(target_os = "macos")]
fn analyze_screenshot_blocking(
    base64_data: &str,
    detect_regions: bool,
) -> Result<serde_json::Value, String> {
    use std::ffi::{c_char, CStr};
    static ANALYSIS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = ANALYSIS_LOCK
        .try_lock()
        .map_err(|_| "正在识别另一张截图，请稍后重试".to_string())?;
    let bytes = decode_screenshot_png(base64_data)?;
    extern "C" {
        fn wise_analyze_screenshot(
            bytes: *const u8,
            length: usize,
            detect_regions: i32,
        ) -> *mut c_char;
        fn wise_free_screenshot_analysis(result: *mut c_char);
    }
    let result =
        unsafe { wise_analyze_screenshot(bytes.as_ptr(), bytes.len(), detect_regions as i32) };
    if result.is_null() {
        return Err("系统文字识别未返回结果".into());
    }
    let parsed =
        unsafe { serde_json::from_slice::<serde_json::Value>(CStr::from_ptr(result).to_bytes()) };
    unsafe { wise_free_screenshot_analysis(result) };
    let parsed = parsed.map_err(|e| format!("无法解析文字识别结果：{e}"))?;
    if let Some(error) = parsed.get("error").and_then(|value| value.as_str()) {
        return Err(format!("文字识别失败：{error}"));
    }
    Ok(parsed)
}

#[tauri::command]
pub(crate) async fn analyze_screenshot(base64_data: String) -> Result<serde_json::Value, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = base64_data;
        Err("智能框选与本地文字识别目前仅支持 macOS".into())
    }
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(move || analyze_screenshot_blocking(&base64_data, true))
            .await
            .map_err(|e| format!("截图分析任务异常：{e}"))?
    }
}

#[cfg(target_os = "macos")]
fn recognize_selected_screenshot() -> Result<Option<String>, String> {
    let screenshot = match capture_screenshot_blocking() {
        Ok(screenshot) => screenshot,
        Err(error) if error == SCREENSHOT_CANCELLED => return Ok(None),
        Err(error) => return Err(error),
    };
    let analysis = analyze_screenshot_blocking(&screenshot.base64_data, false)?;
    let lines = analysis
        .get("lines")
        .and_then(|value| value.as_array())
        .ok_or("系统文字识别结果无效")?;
    let lines = lines
        .iter()
        .filter_map(|line| {
            Some(crate::screenshot_ocr_text::OcrLine {
                text: line.get("text")?.as_str()?.to_string(),
                x: line.get("x")?.as_f64()?,
                y: line.get("y")?.as_f64()?,
                height: line.get("height")?.as_f64()?,
            })
        })
        .collect();
    Ok(Some(crate::screenshot_ocr_text::format_ocr_text(lines)))
}

#[cfg(target_os = "macos")]
pub(crate) fn start_screenshot_ocr(app: tauri::AppHandle) {
    if SCREENSHOT_OCR_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    tauri::async_runtime::spawn(async move {
        struct OcrGuard;
        impl Drop for OcrGuard {
            fn drop(&mut self) {
                SCREENSHOT_OCR_IN_PROGRESS.store(false, Ordering::Release);
            }
        }
        let _guard = OcrGuard;
        let result = tokio::task::spawn_blocking(recognize_selected_screenshot)
            .await
            .map_err(|error| format!("文字识别任务异常：{error}"))
            .and_then(|result| result);
        let status = match result {
            Ok(None) => return,
            Ok(Some(text)) => {
                let (send, receive) = tokio::sync::oneshot::channel();
                let dispatched = app.run_on_main_thread(move || {
                    let result = crate::screenshot_ocr_text::copy_if_recognized(&text, |text| {
                        copy_screenshot_text(text.to_string())
                    });
                    let _ = send.send(result);
                });
                match dispatched {
                    Err(error) => Err(format!("无法写入剪贴板：{error}")),
                    Ok(()) => receive
                        .await
                        .unwrap_or_else(|_| Err("无法写入剪贴板".into())),
                }
            }
            Err(error) => Err(error),
        };
        let payload = match status {
            Ok(true) => {
                serde_json::json!({ "kind": "success", "message": "识别文字已复制到剪贴板" })
            }
            Ok(false) => {
                serde_json::json!({ "kind": "warning", "message": "选区内未识别到文字，剪贴板未改变" })
            }
            Err(error) => serde_json::json!({ "kind": "error", "message": error }),
        };
        crate::wise_hud::emit_to_active_composer_surface(&app, "global-ocr-status", payload);
    });
}

#[tauri::command]
pub(crate) fn copy_screenshot_text(text: String) -> Result<(), String> {
    if text.len() > 2_000_000 {
        return Err("识别文字过长，无法复制".into());
    }
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        use objc2_foundation::NSString;
        let pb = NSPasteboard::generalPasteboard();
        pb.clearContents();
        if !unsafe { pb.setString_forType(&NSString::from_str(&text), NSPasteboardTypeString) } {
            return Err("无法将识别文字写入系统剪贴板".into());
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        Err("系统文字剪贴板目前仅支持 macOS".into())
    }
}

#[tauri::command]
pub(crate) fn screenshot_ocr_shortcut_available(app: tauri::AppHandle) -> Option<bool> {
    #[cfg(target_os = "macos")]
    {
        use keyboard_types::Code;
        use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
        Some(
            app.global_shortcut()
                .is_registered(Shortcut::new(None, Code::F4)),
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        None
    }
}

#[tauri::command]
pub(crate) async fn save_screenshot_png(path: String, base64_data: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let bytes = decode_screenshot_png(&base64_data)?;
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            return Err("请选择绝对路径保存截图".into());
        }
        fs::write(path, bytes).map_err(|e| format!("保存截图失败：{e}"))
    })
    .await
    .map_err(|e| format!("保存截图任务异常：{e}"))?
}

#[tauri::command]
pub(crate) fn copy_screenshot_png(base64_data: String) -> Result<(), String> {
    let bytes = decode_screenshot_png(&base64_data)?;
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
        use objc2_foundation::NSData;
        let data = NSData::with_bytes(&bytes);
        let pb = NSPasteboard::generalPasteboard();
        pb.clearContents();
        if !unsafe { pb.setData_forType(Some(&data), NSPasteboardTypePNG) } {
            return Err("无法将截图写入系统剪贴板".into());
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = bytes;
        Err("系统图片剪贴板目前仅支持 macOS".into())
    }
}

// ── Composer attachments (images → ~/.wise for @ mention) ──

/// Writes base64 image bytes under `~/.wise/composer-images/<repository-key>/`.
/// Returns absolute POSIX path for Claude Code `@` mentions.
#[tauri::command]
pub(crate) async fn save_composer_image(
    project_path: String,
    filename: String,
    base64_data: String,
) -> Result<String, String> {
    crate::blocking_ipc::run_blocking("save_composer_image", move || {
        let project = PathBuf::from(&project_path);
        if !project.is_dir() {
            return Err("project_path is not a directory".into());
        }
        let safe_name: String = filename
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
            .collect();
        if safe_name.is_empty() {
            return Err("invalid filename".into());
        }

        let bucket = repository_bucket_key(&project_path);
        let base_dir = wise_dir()?.join("composer-images").join(bucket);
        fs::create_dir_all(&base_dir).map_err(|e| e.to_string())?;

        let id = Uuid::new_v4();
        let final_name = format!("{id}-{safe_name}");
        let dest = base_dir.join(final_name);

        let cleaned = base64_data
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>();
        let bytes = B64.decode(cleaned).map_err(|e| format!("base64: {e}"))?;
        fs::write(&dest, bytes).map_err(|e| e.to_string())?;

        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

/// 保存系统拖入的普通附件；与图片分目录，避免图片清理误删文件。
#[tauri::command]
pub(crate) async fn save_composer_file(
    project_path: String,
    filename: String,
    base64_data: String,
) -> Result<String, String> {
    crate::blocking_ipc::run_blocking("save_composer_file", move || {
        if !Path::new(&project_path).is_dir() {
            return Err("仓库路径无效".into());
        }
        let safe_name = filename.replace(['/', '\\', '\0'], "_");
        if safe_name.trim().is_empty() || safe_name == "." || safe_name == ".." {
            return Err("文件名无效".into());
        }
        let bytes = B64.decode(&base64_data).map_err(|e| format!("解码附件失败：{e}"))?;
        let directory = wise_dir()?.join("composer-files")
            .join(repository_bucket_key(&project_path)).join(Uuid::new_v4().to_string());
        fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
        let destination = directory.join(safe_name);
        fs::write(&destination, bytes).map_err(|e| format!("保存附件失败：{e}"))?;
        Ok(destination.to_string_lossy().into_owned())
    }).await
}

/// 读取 `~/.wise/composer-images/` 下已落盘图片，返回 `data:*;base64,...` 供 Composer 缩略图恢复。
#[tauri::command]
pub(crate) async fn read_composer_image(abs_path: String) -> Result<String, String> {
    crate::blocking_ipc::run_blocking("read_composer_image", move || {
        read_composer_image_blocking(abs_path)
    })
    .await
}

pub(crate) fn read_composer_image_blocking(abs_path: String) -> Result<String, String> {
    let path = PathBuf::from(abs_path.trim());
    if !path.is_absolute() {
        return Err("abs_path must be absolute".into());
    }
    let wise_root = wise_dir()?;
    let composer_root = wise_root.join("composer-images");
    if !path.starts_with(&composer_root) {
        return Err("path outside ~/.wise/composer-images".into());
    }
    if !path.is_file() {
        return Err("composer image not found".into());
    }
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let mime = composer_image_mime_from_path(&path);
    let b64 = B64.encode(bytes);
    Ok(format!("data:{mime};base64,{b64}"))
}

fn composer_image_mime_from_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("heic") | Some("heif") => "image/heic",
        _ => "application/octet-stream",
    }
}

const MAX_PASTED_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const PASTED_IMAGE_FETCH_TIMEOUT_SECS: u64 = 20;

#[derive(Serialize)]
pub(crate) struct FetchedImageData {
    mime: String,
    base64: String,
}

fn is_image_path(path: &str) -> bool {
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    matches!(
        ext.as_deref(),
        Some("png")
            | Some("jpg")
            | Some("jpeg")
            | Some("gif")
            | Some("webp")
            | Some("svg")
            | Some("bmp")
            | Some("ico")
            | Some("avif")
            | Some("heic")
            | Some("heif")
    )
}

/// 粘贴「网页复制图片」兜底：剪贴板只有远端 `<img src>` 时，经后端下载（绕过 CORS）转 base64。
#[tauri::command]
pub(crate) async fn wise_fetch_remote_image(url: String) -> Result<FetchedImageData, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("仅支持 http/https 图片地址".into());
    }
    let client = Client::builder()
        .timeout(Duration::from_secs(PASTED_IMAGE_FETCH_TIMEOUT_SECS))
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15")
        .build()
        .map_err(|e| format!("创建网络客户端失败: {e}"))?;
    let response = client
        .get(trimmed)
        .send()
        .await
        .map_err(|e| format!("图片下载失败: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("图片下载失败（HTTP {}）", response.status().as_u16()));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = if content_type.starts_with("image/") {
        content_type
    } else if is_image_path(trimmed) {
        composer_image_mime_from_path(Path::new(trimmed)).to_string()
    } else {
        return Err("响应不是图片".into());
    };

    let mut body: Vec<u8> = Vec::new();
    let mut stream = response;
    loop {
        match stream.chunk().await {
            Ok(Some(chunk)) => {
                body.extend_from_slice(&chunk);
                if body.len() > MAX_PASTED_IMAGE_BYTES {
                    return Err(format!(
                        "图片超过 {}MB，未粘贴",
                        MAX_PASTED_IMAGE_BYTES / 1024 / 1024
                    ));
                }
            }
            Ok(None) => break,
            Err(e) => return Err(format!("图片下载失败: {e}")),
        }
    }
    Ok(FetchedImageData {
        mime,
        base64: B64.encode(&body),
    })
}

/// 粘贴「Finder 复制图片文件」兜底：剪贴板只有 `file://` 路径时，读盘转 base64。
#[tauri::command]
pub(crate) async fn wise_read_local_image(abs_path: String) -> Result<FetchedImageData, String> {
    crate::blocking_ipc::run_blocking("wise_read_local_image", move || {
        wise_read_local_image_blocking(abs_path)
    })
    .await
}

pub(crate) fn wise_read_local_image_blocking(abs_path: String) -> Result<FetchedImageData, String> {
    let trimmed = abs_path.trim();
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("必须是绝对路径".into());
    }
    if !is_image_path(trimmed) {
        return Err("仅支持常见图片文件".into());
    }
    if !path.is_file() {
        return Err("图片文件不存在".into());
    }
    let meta = fs::metadata(&path).map_err(|e| format!("读取图片失败: {e}"))?;
    if meta.len() > MAX_PASTED_IMAGE_BYTES as u64 {
        return Err(format!(
            "图片超过 {}MB，未粘贴",
            MAX_PASTED_IMAGE_BYTES / 1024 / 1024
        ));
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取图片失败: {e}"))?;
    Ok(FetchedImageData {
        mime: composer_image_mime_from_path(&path).to_string(),
        base64: B64.encode(&bytes),
    })
}

/// 粘贴图片最终兜底：macOS WKWebView 的 DOM paste 事件经常拿不到剪贴板图片
/// （`items`/`files` 为空，只剩 URL 文本或什么都没有），这里直接从系统剪贴板读取。
/// 优先命中 PNG/JPEG/GIF/WebP 等原始 UTI；TIFF 转 PNG；仅文件 URL 时读盘。
#[tauri::command]
pub(crate) fn wise_read_clipboard_image() -> Result<FetchedImageData, String> {
    #[cfg(not(target_os = "macos"))]
    {
        return Err("系统剪贴板读取仅支持 macOS".into());
    }

    #[cfg(target_os = "macos")]
    {
        use core::ffi::c_void;
        use objc2_app_kit::{
            NSBitmapImageFileType, NSBitmapImageRep, NSPasteboard, NSPasteboardTypeFileURL,
            NSPasteboardTypePNG, NSPasteboardTypeTIFF,
        };
        use objc2_foundation::{NSData, NSDictionary, NSString};

        fn data_to_bytes(data: &NSData) -> Vec<u8> {
            let len = data.length() as usize;
            if len == 0 {
                return Vec::new();
            }
            let mut buf = vec![0u8; len];
            unsafe {
                data.getBytes_length(
                    core::ptr::NonNull::new(buf.as_mut_ptr().cast::<c_void>()).unwrap(),
                    len,
                );
            }
            buf
        }

        fn encode(mime: &str, bytes: Vec<u8>) -> Result<FetchedImageData, String> {
            if bytes.is_empty() {
                return Err("剪贴板图片数据为空".into());
            }
            if bytes.len() > MAX_PASTED_IMAGE_BYTES {
                return Err(format!(
                    "图片超过 {}MB，未粘贴",
                    MAX_PASTED_IMAGE_BYTES / 1024 / 1024
                ));
            }
            Ok(FetchedImageData {
                mime: mime.to_string(),
                base64: B64.encode(&bytes),
            })
        }

        let pb = NSPasteboard::generalPasteboard();

        // 1) 直接可读的图片 UTI
        if let Some(data) = unsafe { pb.dataForType(NSPasteboardTypePNG) } {
            return encode("image/png", data_to_bytes(&data));
        }
        let direct_utis: &[(&str, &str)] = &[
            ("public.jpeg", "image/jpeg"),
            ("public.gif", "image/gif"),
            ("public.webp", "image/webp"),
            ("public.bmp", "image/bmp"),
            ("public.heic", "image/heic"),
            ("public.heif", "image/heif"),
        ];
        for (uti, mime) in direct_utis {
            let type_ref = NSString::from_str(uti);
            if let Some(data) = pb.dataForType(&type_ref) {
                return encode(mime, data_to_bytes(&data));
            }
        }

        // 2) TIFF → PNG（网页/截图复制图片的常见落点）
        if let Some(tiff) = unsafe { pb.dataForType(NSPasteboardTypeTIFF) } {
            if let Some(rep) = NSBitmapImageRep::imageRepWithData(&tiff) {
                let png = unsafe {
                    rep.representationUsingType_properties(
                        NSBitmapImageFileType::PNG,
                        &NSDictionary::new(),
                    )
                };
                if let Some(png) = png {
                    return encode("image/png", data_to_bytes(&png));
                }
            }
        }

        // 3) Finder 复制的图片文件 → 读盘
        if let Some(url_str) = unsafe { pb.stringForType(NSPasteboardTypeFileURL) } {
            if let Some(path) = decode_file_url(&url_str.to_string()) {
                if is_image_path(&path) {
                    if let Ok(data) = wise_read_local_image_blocking(path) {
                        return Ok(data);
                    }
                }
            }
        }

        Err("系统剪贴板中没有图片".into())
    }
}

/// `file:///a/b.png` → `/a/b.png`（percent-decode）；普通绝对路径原样返回。
fn decode_file_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut path = trimmed.to_string();
    if let Some(rest) = path.strip_prefix("file://") {
        path = if let Some(slash) = rest.find('/') {
            rest[slash..].to_string()
        } else {
            return None;
        };
    }
    if !path.starts_with('/') {
        return None;
    }
    urlencoding::decode(&path).ok().map(|s| s.into_owned())
}

fn repository_bucket_key(repository_path: &str) -> String {
    let repo_name = Path::new(repository_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(repository_path);
    let mut key = String::with_capacity(repo_name.len());
    let mut prev_dash = false;
    for ch in repo_name.chars() {
        let mapped = if ch.is_ascii_alphanumeric() {
            ch.to_ascii_lowercase()
        } else {
            '-'
        };
        if mapped == '-' {
            if prev_dash {
                continue;
            }
            prev_dash = true;
            key.push('-');
        } else {
            prev_dash = false;
            key.push(mapped);
        }
    }
    let trimmed = key.trim_matches('-').to_string();
    if trimmed.is_empty() {
        return "unknown-repository".to_string();
    }
    trimmed
}
