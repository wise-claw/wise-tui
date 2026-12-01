//! 桌面小人窗口 + 未读广播骨架。

use serde::Deserialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::wise_db::{WiseDb, WiseMessageListItem};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestInboundPayload {
    pub conversation_id: String,
    pub body: String,
    pub server_msg_id: Option<String>,
    /// 来源自报（`claude` / `dingtalk` / `code-review` / `permission` / `unknown`），仅用于气泡 UI，不入库。
    #[serde(default)]
    pub source: Option<String>,
    /// 真实标题（会话名 / 仓库名 / 权限项），透传到 toast 渲染；缺省时按 source 兜底。
    #[serde(default)]
    pub title: Option<String>,
}

/// 短防抖：短时间多次 ingest 只弹出最后一次预览的气泡（尾沿合并）。
pub struct WiseToastMerge {
    toast_ticket: AtomicU64,
    pending_preview: Mutex<String>,
    pending_source: Mutex<String>,
    pending_title: Mutex<Option<String>>,
}

impl Default for WiseToastMerge {
    fn default() -> Self {
        Self {
            toast_ticket: AtomicU64::new(0),
            pending_preview: Mutex::new(String::new()),
            pending_source: Mutex::new("unknown".to_string()),
            pending_title: Mutex::new(None),
        }
    }
}

impl WiseToastMerge {
    pub fn schedule_toast(&self, app: AppHandle, merge_ms: u64, preview: String, source: String, title: Option<String>) {
        let title_for_emit = title.clone().unwrap_or_else(|| default_title_for_source(&source));
        let payload = serde_json::json!({
            "title": title_for_emit,
            "body": preview,
            "source": source,
        });
        if merge_ms == 0 {
            let _ = app.emit("wise-toast", &payload);
            return;
        }
        {
            let mut p = self.pending_preview.lock().unwrap_or_else(|e| e.into_inner());
            *p = preview;
        }
        {
            let mut s = self.pending_source.lock().unwrap_or_else(|e| e.into_inner());
            *s = source;
        }
        {
            let mut t_guard = self.pending_title.lock().unwrap_or_else(|e| e.into_inner());
            *t_guard = title;
        }
        let ms = merge_ms.max(40);
        let my = self.toast_ticket.fetch_add(1, Ordering::SeqCst) + 1;
        let app2 = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            let Some(merge) = app2.try_state::<WiseToastMerge>() else {
                return;
            };
            if merge.toast_ticket.load(Ordering::SeqCst) != my {
                return;
            }
            let body = merge.pending_preview.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let src = merge.pending_source.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let title = merge.pending_title.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let payload = serde_json::json!({
                "title": title.unwrap_or_else(|| default_title_for_source(&src)),
                "body": body,
                "source": src,
            });
            let _ = app2.emit("wise-toast", &payload);
        });
    }
}

/// 按来源给标题一个本地化兜底；真正的会话标题由调用方提供，缺省时不要硬编码「新消息」。
fn default_title_for_source(source: &str) -> String {
    match source {
        "claude" => "Claude".to_string(),
        "dingtalk" => "钉钉".to_string(),
        "code-review" => "代码审查".to_string(),
        "permission" => "权限请求".to_string(),
        _ => "消息".to_string(),
    }
}

fn emit_unread(app: &AppHandle, db: &WiseDb) -> Result<(), String> {
    let total = db.unread_total()?;
    let _ = app.emit(
        "wise-unread-changed",
        &serde_json::json!({ "total": total }),
    );
    Ok(())
}

/// 入站 body 为 JSON 且 `wiseAutomation: "dingtalk:v1"` 时，向主窗派发自动化载荷（与前端 `listen` 约定一致）。
/// 返回是否已派发。与 `ingest_inbound` 是否插入新行无关：网关若固定 `server_msg_id` 导致重复入库被忽略时，仍应能触发自动化。
fn emit_dingtalk_wise_automation_v1_if_applicable(app: &AppHandle, body: &str) -> bool {
    let trimmed = body.trim();
    if !trimmed.starts_with('{') {
        return false;
    }
    let v: serde_json::Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let marker = v.get("wiseAutomation").and_then(|x| x.as_str());
    if marker != Some("dingtalk:v1") {
        return false;
    }
    let user = v
        .get("dingTalkUserId")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    if user.is_empty() {
        return false;
    }
    let prompt = v
        .get("prompt")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    let image_data_urls: Option<Vec<String>> = v
        .get("imageDataUrls")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|u| u.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .filter(|arr| !arr.is_empty());
    if prompt.is_empty() && image_data_urls.as_ref().map_or(true, |a| a.is_empty()) {
        return false;
    }
    let repository_name = v
        .get("repositoryName")
        .and_then(|x| x.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());

    let mut json_payload = serde_json::json!({
        "dingTalkUserId": user,
        "repositoryName": repository_name,
        "prompt": prompt,
    });
    if let Some(urls) = image_data_urls {
        json_payload["imageDataUrls"] = serde_json::json!(urls);
    }
    if let Err(e) = app.emit("wise-dingtalk-automation-v1", &json_payload) {
        eprintln!("wise_mascot: emit wise-dingtalk-automation-v1 失败: {}", e);
        return false;
    }
    true
}

fn focus_main_window_for_automation(app: &AppHandle) {
    let Some(w) = app.get_window("main") else {
        return;
    };
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}

/// 入库 + 未读广播 +（可选）气泡；供 `wise_notification_ingest` 与推送循环共用。
pub(crate) fn process_inbound_ingest(
    app: &AppHandle,
    db: &WiseDb,
    merge: &WiseToastMerge,
    payload: IngestInboundPayload,
) -> Result<i64, String> {
    let preview_src = payload.body.clone();
    let inserted = db.ingest_inbound(
        &payload.conversation_id,
        &payload.body,
        payload.server_msg_id.as_deref(),
    )?;
    let automation_emitted = emit_dingtalk_wise_automation_v1_if_applicable(app, &payload.body);
    if automation_emitted {
        focus_main_window_for_automation(app);
    }
    let total = db.unread_total()?;
    let _ = app.emit(
        "wise-unread-changed",
        &serde_json::json!({ "total": total }),
    );
    if inserted && !automation_emitted && !db.mascot_dnd_active()? {
        let merge_ms = db.mascot_toast_merge_ms()?;
        let preview: String = preview_src.chars().take(120).collect();
        let source = payload.source.clone().unwrap_or_else(|| "unknown".to_string());
        let title = payload.title.clone();
        merge.schedule_toast(app.clone(), merge_ms, preview, source, title);
    }
    Ok(total)
}

const MASCOT_DEFAULT_WIDTH: f64 = 196.0;
const MASCOT_DEFAULT_HEIGHT: f64 = 144.0;

/// 按需创建 mascot 窗口，避免未开启桌面宠物时启动期常驻独立 WKWebView 进程。
fn ensure_mascot_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window("mascot") {
        return Ok(existing);
    }
    let builder = WebviewWindowBuilder::new(app, "mascot", WebviewUrl::App("mascot.html".into()))
        .title("Wise Pet")
        .inner_size(MASCOT_DEFAULT_WIDTH, MASCOT_DEFAULT_HEIGHT)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .visible(false)
        .skip_taskbar(true)
        .always_on_top(true);
    builder
        .build()
        .map_err(|e| format!("创建 mascot 窗口失败: {e}"))
}

/// 显示 mascot 窗口并刷新未读（供 invoke 与快捷键共用）。
pub fn mascot_show_window(app: &AppHandle, db: &WiseDb) -> Result<(), String> {
    let created = app.get_webview_window("mascot").is_none();
    let w = ensure_mascot_window(app)?;
    if created {
        let _ = apply_mascot_position_from_db(app, db);
    }
    #[cfg(target_os = "macos")]
    {
        let _ = w.set_always_on_top(true);
        let _ = w.set_shadow(false);
    }
    let _ = w.unminimize();
    w.show().map_err(|e| e.to_string())?;
    let _ = w.set_focus();
    db.set_mascot_visible_pref(true)?;
    emit_unread(app, db)?;
    crate::main_window::emit_to_primary_main_workspace_window(
        app,
        "wise-mascot-visibility",
        serde_json::json!({ "visible": true }),
    );
    Ok(())
}

/// 启动时仅在上次为显示状态时创建并恢复 mascot 窗口，避免空闲常驻 WKWebView。
pub fn restore_mascot_on_launch(app: &AppHandle, db: &WiseDb) -> Result<(), String> {
    if db.mascot_visible_pref()? {
        mascot_show_window(app, db)?;
    }
    Ok(())
}

#[tauri::command]
pub fn wise_mascot_show(app: AppHandle, db: State<WiseDb>) -> Result<(), String> {
    mascot_show_window(&app, &db)
}

#[tauri::command]
pub fn wise_mascot_hide(app: AppHandle, db: State<WiseDb>) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("mascot") {
        // 销毁窗口以立即回收独立 WKWebView 进程；下次显示时按需重建并恢复位置。
        if w.destroy().is_err() {
            let _ = w.hide();
        }
    }
    db.set_mascot_visible_pref(false)?;
    crate::main_window::emit_to_primary_main_workspace_window(
        &app,
        "wise-mascot-visibility",
        serde_json::json!({ "visible": false }),
    );
    Ok(())
}

#[tauri::command]
pub fn wise_mascot_is_visible(app: AppHandle) -> bool {
    app.get_webview_window("mascot")
        .is_some_and(|w| w.is_visible().unwrap_or(false))
}

#[tauri::command]
pub fn wise_mascot_save_position(db: State<WiseDb>, x: i32, y: i32) -> Result<(), String> {
    db.save_mascot_position(x, y)
}

#[tauri::command]
pub fn wise_notification_unread_total(db: State<WiseDb>) -> Result<i64, String> {
    db.unread_total()
}

#[tauri::command]
pub fn wise_notification_ingest(
    app: AppHandle,
    db: State<WiseDb>,
    merge: State<WiseToastMerge>,
    payload: IngestInboundPayload,
) -> Result<i64, String> {
    process_inbound_ingest(&app, &db, &merge, payload)
}

#[tauri::command]
pub fn wise_notification_mark_all_read(app: AppHandle, db: State<WiseDb>) -> Result<(), String> {
    db.mark_all_read()?;
    emit_unread(&app, &db)?;
    Ok(())
}

#[tauri::command]
pub fn wise_notification_mark_read(
    app: AppHandle,
    db: State<WiseDb>,
    message_id: String,
) -> Result<(), String> {
    db.mark_inbound_read_by_id(&message_id)?;
    emit_unread(&app, &db)?;
    Ok(())
}

#[tauri::command]
pub fn wise_notification_mark_omc_direct_batch_read_for_batch(
    app: AppHandle,
    db: State<WiseDb>,
    conversation_ids: Vec<String>,
    batch_epoch: i64,
) -> Result<(), String> {
    db.mark_inbound_read_omc_direct_batch_for_conversations_epoch(&conversation_ids, batch_epoch)?;
    emit_unread(&app, &db)?;
    Ok(())
}

#[tauri::command]
pub fn wise_notification_list_recent(
    db: State<WiseDb>,
    limit: Option<i64>,
) -> Result<Vec<WiseMessageListItem>, String> {
    db.list_inbound_recent(limit.unwrap_or(50))
}

#[tauri::command]
pub fn wise_main_window_focus(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    app.show().map_err(|e| e.to_string())?;
    crate::main_window::focus_main_workspace_window(&app)
}

/// 聚焦主工作区窗口并直接切换到指定会话（供萌宠联动跳转使用）。
#[tauri::command]
pub fn wise_mascot_open_session(app: AppHandle, session_id: String) -> Result<(), String> {
    let id = session_id.trim();
    if id.is_empty() {
        return wise_main_window_focus(app);
    }
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = crate::main_window::focus_main_workspace_window(&app);
    crate::main_window::emit_to_primary_main_workspace_window(
        &app,
        "wise-mascot-select-session",
        serde_json::json!({ "sessionId": id }),
    );
    Ok(())
}

/// 聚焦主工作区窗口并打开通知面板（供萌宠未读徽章点击使用）。
#[tauri::command]
pub fn wise_mascot_open_notifications(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = crate::main_window::focus_main_workspace_window(&app);
    crate::main_window::emit_to_primary_main_workspace_window(
        &app,
        "wise-mascot-open-notifications",
        serde_json::json!({}),
    );
    Ok(())
}

/// 聚焦主工作区窗口并在当前仓库发起新建会话（供萌宠联动卡片快捷新建使用）。
#[tauri::command]
pub fn wise_mascot_new_session(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = crate::main_window::focus_main_workspace_window(&app);
    crate::main_window::emit_to_primary_main_workspace_window(
        &app,
        "wise-mascot-new-session",
        serde_json::json!({}),
    );
    Ok(())
}

#[cfg(target_os = "macos")]
unsafe fn mascot_apply_window_size_macos(
    w: &WebviewWindow,
    clamped_w: f64,
    clamped_h: f64,
) -> Result<(), String> {
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let Ok(ptr) = w.ns_window() else {
        return w
            .set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                clamped_w, clamped_h,
            )))
            .map_err(|e| e.to_string());
    };
    if ptr.is_null() {
        return w
            .set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                clamped_w, clamped_h,
            )))
            .map_err(|e| e.to_string());
    }

    let obj = ptr as *const AnyObject;
    let frame: NSRect = objc2::msg_send![obj, frame];
    if (frame.size.width - clamped_w).abs() < 0.5 && (frame.size.height - clamped_h).abs() < 0.5 {
        return Ok(());
    }

    // 保持顶部水平中心锚定（云鸮本体位置不跳动），向下/两侧平滑延展，并约束在屏幕可见区内。
    let center_x = frame.origin.x + frame.size.width * 0.5;
    let top_y = frame.origin.y + frame.size.height;
    let mut new_x = center_x - clamped_w * 0.5;
    let mut new_y = top_y - clamped_h;

    let screen: *const AnyObject = objc2::msg_send![obj, screen];
    if !screen.is_null() {
        let visible: NSRect = objc2::msg_send![screen, visibleFrame];
        let min_x = visible.origin.x + 8.0;
        let max_x = (visible.origin.x + visible.size.width - clamped_w - 8.0).max(min_x);
        let min_y = visible.origin.y + 8.0;
        let max_y = (visible.origin.y + visible.size.height - clamped_h - 8.0).max(min_y);
        new_x = new_x.clamp(min_x, max_x);
        new_y = new_y.clamp(min_y, max_y);
    }

    let new_frame = NSRect {
        origin: NSPoint { x: new_x, y: new_y },
        size: NSSize {
            width: clamped_w,
            height: clamped_h,
        },
    };
    let _: () = objc2::msg_send![obj, setFrame: new_frame, display: true, animate: false];
    Ok(())
}

/// 按需调整萌宠窗口逻辑尺寸（展开/收起交互卡片与菜单时保持顶部中心锚点不跳动）。
#[tauri::command]
pub fn wise_mascot_set_window_size(
    app: AppHandle,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let Some(w) = app.get_webview_window("mascot") else {
        return Ok(());
    };
    let clamped_w = width.clamp(120.0, 320.0);
    let clamped_h = height.clamp(120.0, 520.0);

    #[cfg(target_os = "macos")]
    {
        if objc2::MainThreadMarker::new().is_some() {
            return unsafe { mascot_apply_window_size_macos(&w, clamped_w, clamped_h) };
        }
        let w_clone = w.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        w.clone()
            .run_on_main_thread(move || {
                let res = unsafe { mascot_apply_window_size_macos(&w_clone, clamped_w, clamped_h) };
                let _ = tx.send(res);
            })
            .map_err(|e| e.to_string())?;
        return rx
            .recv()
            .unwrap_or_else(|_| Err("mascot 主线程未响应".to_string()));
    }

    #[cfg(not(target_os = "macos"))]
    {
        w.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
            clamped_w, clamped_h,
        )))
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

pub fn apply_mascot_position_from_db(app: &AppHandle, db: &WiseDb) -> Result<(), String> {
    let Some((x, y)) = db.mascot_position_opt()? else {
        return Ok(());
    };
    let Some(w) = app.get_webview_window("mascot") else {
        return Ok(());
    };
    let size = w.outer_size().map_err(|e| e.to_string())?;
    let win_w = size.width as i32;
    let win_h = size.height as i32;
    let cx = x as f64 + (win_w.max(1) as f64) * 0.5;
    let cy = y as f64 + (win_h.max(1) as f64) * 0.5;
    let mon = w
        .monitor_from_point(cx, cy)
        .ok()
        .flatten()
        .or_else(|| w.primary_monitor().ok().flatten());

    let (mut nx, mut ny) = (x, y);
    if let Some(m) = mon {
        let wa = m.work_area();
        let px = wa.position.x;
        let py = wa.position.y;
        let pw = wa.size.width as i32;
        let ph = wa.size.height as i32;
        nx = nx.max(px);
        ny = ny.max(py);
        if pw >= win_w {
            nx = nx.min(px + pw - win_w);
        } else {
            nx = px;
        }
        if ph >= win_h {
            ny = ny.min(py + ph - win_h);
        } else {
            ny = py;
        }
    }
    w.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
        nx, ny,
    )))
    .map_err(|e| e.to_string())?;
    Ok(())
}
