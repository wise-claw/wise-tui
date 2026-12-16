use crate::wise_db;
use tauri::Manager;

#[tauri::command]
pub(crate) fn get_task_template(
    db: tauri::State<'_, wise_db::WiseDb>,
    key: String,
) -> Result<Option<String>, String> {
    let storage_key = match key.as_str() {
        "repositorySplit" => "task_template_repository_split",
        "projectSplit" => "task_template_project_split",
        _ => return Err("不支持的模板 key".to_string()),
    };
    db.get_setting(storage_key)
}

#[tauri::command]
pub(crate) fn set_task_template(
    db: tauri::State<'_, wise_db::WiseDb>,
    key: String,
    value: String,
) -> Result<(), String> {
    let storage_key = match key.as_str() {
        "repositorySplit" => "task_template_repository_split",
        "projectSplit" => "task_template_project_split",
        _ => return Err("不支持的模板 key".to_string()),
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("模板内容不能为空".to_string());
    }
    db.set_setting(storage_key, trimmed)
}

#[tauri::command]
pub(crate) async fn get_app_setting(
    app: tauri::AppHandle,
    key: String,
) -> Result<Option<String>, String> {
    crate::blocking_ipc::run_blocking("get_app_setting", move || {
        app.state::<wise_db::WiseDb>().get_setting(key.trim())
    })
    .await
}

#[tauri::command]
pub(crate) async fn get_app_settings_batch(
    app: tauri::AppHandle,
    keys: Vec<String>,
) -> Result<std::collections::HashMap<String, Option<String>>, String> {
    crate::blocking_ipc::run_blocking("get_app_settings_batch", move || {
        app.state::<wise_db::WiseDb>().get_settings_batch(&keys)
    })
    .await
}

#[tauri::command]
pub(crate) fn set_app_setting(
    db: tauri::State<'_, wise_db::WiseDb>,
    key: String,
    value: String,
) -> Result<(), String> {
    const MAX_APP_SETTING_SIZE: usize = 2 * 1024 * 1024;
    let normalized_key = key.trim();
    if normalized_key.is_empty() {
        return Err("setting key 不能为空".to_string());
    }
    if value.len() > MAX_APP_SETTING_SIZE {
        return Err("setting value 过大（超过 2MB）".to_string());
    }
    db.set_setting(normalized_key, &value)
}

#[tauri::command]
pub(crate) fn delete_app_setting(
    db: tauri::State<'_, wise_db::WiseDb>,
    key: String,
) -> Result<(), String> {
    db.delete_setting(key.trim())
}
