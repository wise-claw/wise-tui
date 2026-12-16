//! Tauri IPC commands for Wise Hybrid Computer Use.

use crate::computer_use::gateway::ComputerUseGatewayState;
use crate::computer_use::mcp_client::warm_cua_mcp_persistent;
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
use tauri::{AppHandle, State};

#[tauri::command]
pub fn computer_use_get_config(db: State<'_, WiseDb>) -> Result<ComputerUseConfig, String> {
    load_config(&db)
}

#[tauri::command]
pub fn computer_use_save_config(
    db: State<'_, WiseDb>,
    config: ComputerUseConfig,
) -> Result<ComputerUseConfig, String> {
    let saved = save_config(&db, config)?;
    let _ = sync_router_skill_with_config(&saved);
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
    db: State<'_, WiseDb>,
    gateway: State<'_, ComputerUseGatewayState>,
    paused: bool,
) -> Result<ComputerUseGatewayStatus, String> {
    gateway.set_paused(paused);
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
