//! Tauri IPC commands for Wise Hybrid Computer Use.

use crate::computer_use::gateway::ComputerUseGatewayState;
use crate::computer_use::mcp_client::warm_cua_mcp_persistent;
use crate::computer_use::skydive::{
    self, SkydiveRuntimeSnapshot, COMPUTER_USE_CONFIG_CHANGED_EVENT,
};
use crate::computer_use::skydive_overlay::{self, SkydiveVisualStyle};
use crate::computer_use::skydive_window;
use crate::computer_use::store::{
    delete_skill, distill_trajectory_to_skill, list_distillation_candidates, list_skills,
    list_trajectories, load_config, save_config, set_skill_status, sync_router_skill_with_config,
};
use crate::computer_use::{
    ComputerUseConfig, ComputerUseGatewayStatus, ComputerUseSkillRecord,
    ComputerUseTrajectoryRecord, DistillationCandidate,
};
use crate::cua_driver::{ensure_cua_daemon_running, resolve_cua_driver_executable_cached};
use crate::wise_db::WiseDb;
use tauri::{AppHandle, Emitter, State};

#[tauri::command]
pub fn computer_use_get_config(db: State<'_, WiseDb>) -> Result<ComputerUseConfig, String> {
    load_config(&db)
}

#[tauri::command]
pub fn computer_use_save_config(
    app: AppHandle,
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
    config: ComputerUseConfig,
) -> Result<ComputerUseConfig, String> {
    let saved = save_config(&db, config)?;
    let _ = sync_router_skill_with_config(&saved);
    if !saved.skydive_enabled {
        skydive_overlay::hide_overlay();
    }
    let _ = app.emit(COMPUTER_USE_CONFIG_CHANGED_EVENT, &saved);
    gateway.skydive.emit_state(&app, &saved, gateway.is_paused());
    Ok(saved)
}

/// A connection test must never capture or send the user's live desktop.
#[tauri::command]
pub async fn computer_use_test_grounding(
    config: crate::computer_use::VisualGroundingConfig,
) -> Result<u64, String> {
    use base64::Engine;
    let started = std::time::Instant::now();
    let sample = base64::engine::general_purpose::STANDARD
        .encode(include_bytes!("../../icons/128x128.png"));
    crate::computer_use::grounding::locate_element_visual(
        &config, &sample, "The center of the application icon", 128, 128,
    )
    .await?;
    Ok(started.elapsed().as_millis() as u64)
}

#[tauri::command]
pub fn computer_use_gateway_status(
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
) -> Result<ComputerUseGatewayStatus, String> {
    Ok(gateway.snapshot(&db))
}

#[tauri::command]
pub async fn computer_use_gateway_start(
    app: AppHandle,
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
) -> Result<ComputerUseGatewayStatus, String> {
    let config = load_config(&db).unwrap_or_default();
    let _ = sync_router_skill_with_config(&config);
    // Pre-warm CuaDriver background daemon & persistent MCP stdio pipe so first desktop tool call has zero cold-start latency.
    if let Some(bin) = resolve_cua_driver_executable_cached().await {
        let _ = ensure_cua_daemon_running(&bin).await;
        tauri::async_runtime::spawn(async {
            let _ = warm_cua_mcp_persistent().await;
        });
    }
    gateway.ensure_started(&app).await?;
    Ok(gateway.snapshot(&db))
}

#[tauri::command]
pub fn computer_use_gateway_stop(
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
) -> Result<ComputerUseGatewayStatus, String> {
    gateway.stop();
    Ok(gateway.snapshot(&db))
}

#[tauri::command]
pub fn computer_use_set_paused(
    app: AppHandle,
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
    paused: bool,
) -> Result<ComputerUseGatewayStatus, String> {
    let was_paused = gateway.is_paused();
    gateway.set_paused(paused);
    let cfg = load_config(&db).unwrap_or_default();
    if was_paused && !paused && cfg.skydive_enabled {
        skydive_overlay::show_banner(
            "Skydive 已恢复",
            "桌面操控已重新就绪",
            SkydiveVisualStyle::Success,
            1200,
        );
    }
    gateway.skydive.emit_state(&app, &cfg, paused);
    Ok(gateway.snapshot(&db))
}

#[tauri::command]
pub fn computer_use_sync_router_skill(db: State<'_, WiseDb>) -> Result<String, String> {
    let config = load_config(&db).unwrap_or_default();
    let path = sync_router_skill_with_config(&config)?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn computer_use_list_skills(
    db: State<'_, WiseDb>,
    app_bundle_id: Option<String>,
) -> Result<Vec<ComputerUseSkillRecord>, String> {
    list_skills(&db, app_bundle_id.as_deref())
}

#[tauri::command]
pub fn computer_use_set_skill_status(
    db: State<'_, WiseDb>,
    skill_id: String,
    status: String,
) -> Result<ComputerUseSkillRecord, String> {
    set_skill_status(&db, &skill_id, &status)
}

#[tauri::command]
pub fn computer_use_delete_skill(db: State<'_, WiseDb>, skill_id: String) -> Result<(), String> {
    delete_skill(&db, &skill_id)
}

#[tauri::command]
pub fn computer_use_list_trajectories(
    db: State<'_, WiseDb>,
    limit: Option<i64>,
) -> Result<Vec<ComputerUseTrajectoryRecord>, String> {
    list_trajectories(&db, limit.unwrap_or(50))
}

#[tauri::command]
pub fn computer_use_list_distillation_candidates(
    db: State<'_, WiseDb>,
    limit: Option<i64>,
) -> Result<Vec<DistillationCandidate>, String> {
    list_distillation_candidates(&db, limit.unwrap_or(20))
}

#[tauri::command]
pub fn computer_use_distill_trajectory(
    db: State<'_, WiseDb>,
    trajectory_id: String,
    skill_name: Option<String>,
) -> Result<ComputerUseSkillRecord, String> {
    distill_trajectory_to_skill(&db, &trajectory_id, skill_name.as_deref())
}

#[tauri::command]
pub fn computer_use_skydive_snapshot(
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
) -> Result<SkydiveRuntimeSnapshot, String> {
    let cfg = load_config(&db).unwrap_or_default();
    Ok(gateway.skydive.snapshot(&cfg, gateway.is_paused()))
}

#[tauri::command]
pub fn computer_use_skydive_show_companion(
    app: AppHandle,
    focus: Option<bool>,
) -> Result<(), String> {
    skydive_window::ensure_and_show_companion(&app, focus.unwrap_or(false))
}

#[tauri::command]
pub fn computer_use_skydive_hide_companion(app: AppHandle) -> Result<(), String> {
    skydive_overlay::hide_overlay();
    skydive_window::hide_companion(&app)
}

#[tauri::command]
pub fn computer_use_skydive_set_companion_height(
    app: AppHandle,
    height: f64,
) -> Result<(), String> {
    skydive_window::set_companion_height(&app, height)
}

#[tauri::command]
pub fn computer_use_skydive_save_companion_position(
    app: AppHandle,
    db: State<'_, WiseDb>,
    x: i32,
    y: i32,
) -> Result<(), String> {
    skydive_window::save_companion_position(&app, &db, x, y)
}

#[tauri::command]
pub fn computer_use_skydive_reset_position(
    app: AppHandle,
    db: State<'_, WiseDb>,
) -> Result<(), String> {
    skydive_window::reset_companion_position(&app, &db)
}

#[tauri::command]
pub fn computer_use_skydive_ping_point(x: f64, y: f64, label: Option<String>) -> Result<(), String> {
    skydive::ping_screen_point(x, y, label.as_deref().unwrap_or(""));
    Ok(())
}

#[tauri::command]
pub fn computer_use_skydive_resolve_confirmation(
    app: AppHandle,
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
    confirmation_id: String,
    approved: bool,
) -> Result<bool, String> {
    let resolved = gateway.skydive.resolve_confirmation(&confirmation_id, approved);
    let cfg = load_config(&db).unwrap_or_default();
    gateway.skydive.emit_state(&app, &cfg, gateway.is_paused());
    Ok(resolved)
}

#[tauri::command]
pub fn computer_use_skydive_emergency_stop(
    app: AppHandle,
    gateway: State<'_, ComputerUseGatewayState>,
    reason: Option<String>,
) -> Result<(), String> {
    let msg = reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("已从 Skydive 面板手动急停");
    gateway.trigger_emergency_stop(&app, msg);
    Ok(())
}

#[tauri::command]
pub fn computer_use_skydive_clear_events(
    app: AppHandle,
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
) -> Result<(), String> {
    gateway.skydive.clear_events();
    let cfg = load_config(&db).unwrap_or_default();
    gateway.skydive.emit_state(&app, &cfg, gateway.is_paused());
    Ok(())
}

#[tauri::command]
pub fn computer_use_skydive_clear_annotations() -> Result<(), String> {
    skydive_overlay::clear_annotations();
    Ok(())
}

#[tauri::command]
pub async fn computer_use_skydive_run_demo(
    app: AppHandle,
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
) -> Result<(), String> {
    gateway.ensure_global_guards_installed(&app);
    if gateway.is_paused() {
        gateway.set_paused(false);
    }
    let cfg = load_config(&db).unwrap_or_default();
    skydive::run_visual_demo(&app, &gateway.skydive, &cfg, || gateway.is_paused()).await
}

#[tauri::command]
pub fn computer_use_skydive_list_running_apps() -> Vec<skydive_overlay::RunningDesktopApp> {
    skydive_overlay::list_running_desktop_apps()
}
