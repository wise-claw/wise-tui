//! One-click OCR installation and repository-specific API model binding.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

const OCR_PACKAGE: &str = "@alibaba-group/open-code-review@1.13.3";
static SETUP_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OcrModelSource {
    id: String,
    label: String,
    model: String,
    protocol: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OcrManualModel {
    protocol: String,
    base_url: String,
    model: String,
    api_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OcrSetupArgs {
    repository_path: String,
    source_id: Option<String>,
    manual: Option<OcrManualModel>,
}

fn string(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn expand_key(raw: &str) -> String {
    if let Some(name) = raw.strip_prefix("{env:").and_then(|s| s.strip_suffix('}')) {
        return std::env::var(name).unwrap_or_default();
    }
    raw.to_string()
}

fn validate_model(protocol: &str, url: &str, model: &str, token: &str) -> Result<Value, String> {
    if !matches!(protocol, "anthropic" | "openai" | "openai-responses") {
        return Err("请选择支持的接口协议".into());
    }
    let url = reqwest::Url::parse(url.trim()).map_err(|_| "接口地址不是有效 URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("接口地址必须是 HTTP(S) 地址，且不能包含凭据、查询参数或片段".into());
    }
    if model.trim().is_empty() || token.trim().is_empty() {
        return Err("请填写模型名称和 API Key，或选择已有 API 模型配置".into());
    }
    if token.contains(['\n', '\r']) {
        return Err("API Key 不能包含换行".into());
    }
    Ok(
        json!({ "url": url.as_str().trim_end_matches('/'), "protocol": protocol, "model": model.trim(),
        "api_key": token.trim(), "auth_header": if protocol == "anthropic" { "x-api-key" } else { "authorization" } }),
    )
}

/// Convert supported API-key profiles. OAuth login credentials never become API keys.
fn profile_model(engine: &str, raw: &str, fallback_model: &str) -> Result<Value, String> {
    let value: Value = serde_json::from_str(raw).map_err(|_| "模型配置不是合法 JSON")?;
    match engine {
        "claude" => {
            let env = &value["env"];
            let token = string(env, "ANTHROPIC_AUTH_TOKEN");
            let (token, bearer) = if token.is_empty() {
                (string(env, "ANTHROPIC_API_KEY"), false)
            } else {
                (token, true)
            };
            let url = string(env, "ANTHROPIC_BASE_URL");
            let model = crate::claude_model_profiles::read_effective_model(&value)
                .unwrap_or_else(|| fallback_model.into());
            let mut entry = validate_model(
                "anthropic",
                if url.is_empty() {
                    "https://api.anthropic.com"
                } else {
                    &url
                },
                &model,
                &token,
            )?;
            if bearer {
                entry["auth_header"] = json!("authorization");
            }
            Ok(entry)
        }
        "codex" => {
            let config = string(&value, "config")
                .parse::<toml_edit::DocumentMut>()
                .map_err(|_| "Codex 模型配置不是合法 TOML")?;
            let provider = config
                .get("model_provider")
                .and_then(|v| v.as_str())
                .unwrap_or("openai");
            let selected = config.get("model_providers").and_then(|v| v.get(provider));
            let field = |key: &str| selected.and_then(|v| v.get(key)).and_then(|v| v.as_str());
            let token = field("env_key")
                .and_then(|key| std::env::var(key).ok())
                .or_else(|| field("experimental_bearer_token").map(str::to_string))
                .unwrap_or_else(|| string(&value["auth"], "OPENAI_API_KEY"));
            let model = config
                .get("model")
                .and_then(|v| v.as_str())
                .unwrap_or(fallback_model);
            let protocol = match field("wire_api").unwrap_or("responses") {
                "responses" => "openai-responses",
                "chat" => "openai",
                _ => return Err("暂不支持此 Codex 接口协议".into()),
            };
            validate_model(
                protocol,
                field("base_url").unwrap_or("https://api.openai.com/v1"),
                model,
                &token,
            )
        }
        "opencode" => {
            let model_id = string(&value, "model");
            let model_id = if model_id.is_empty() {
                fallback_model
            } else {
                &model_id
            };
            let (provider, model) = model_id
                .split_once('/')
                .ok_or("OpenCode 模型缺少 provider/model")?;
            let selected = &value["provider"][provider];
            let options = &selected["options"];
            let protocol =
                if string(selected, "npm").contains("anthropic") || provider == "anthropic" {
                    "anthropic"
                } else {
                    "openai"
                };
            let url = string(options, "baseURL");
            let default_url = if protocol == "anthropic" {
                "https://api.anthropic.com"
            } else {
                "https://api.openai.com/v1"
            };
            validate_model(
                protocol,
                if url.is_empty() { default_url } else { &url },
                model,
                &expand_key(&string(options, "apiKey")),
            )
        }
        _ => Err("此模型配置暂不支持导入 OCR".into()),
    }
}

fn sources(app: &tauri::AppHandle) -> Vec<(OcrModelSource, Value)> {
    let mut out = Vec::new();
    for (id, label, engine, raw) in [
        (
            "current:claude",
            "当前 Claude API 配置",
            "claude",
            crate::claude_model_profiles::get_claude_user_settings_json(),
        ),
        (
            "current:codex",
            "当前 Codex API 配置",
            "codex",
            crate::claude_model_profiles::get_codex_user_settings_json(),
        ),
        (
            "current:opencode",
            "当前 OpenCode API 配置",
            "opencode",
            crate::claude_model_profiles::get_opencode_user_settings_json(),
        ),
    ] {
        if let Ok(entry) = raw.and_then(|raw| profile_model(engine, &raw, "")) {
            out.push((
                OcrModelSource {
                    id: id.into(),
                    label: label.into(),
                    model: string(&entry, "model"),
                    protocol: string(&entry, "protocol"),
                },
                entry,
            ));
        }
    }
    let db = app.state::<crate::wise_db::WiseDb>();
    for profile in crate::claude_model_profiles::load_store(&db).profiles {
        if let Ok(entry) = profile_model(&profile.engine, &profile.settings_json, &profile.model_id)
        {
            out.push((
                OcrModelSource {
                    id: profile.id,
                    label: profile.name,
                    model: string(&entry, "model"),
                    protocol: string(&entry, "protocol"),
                },
                entry,
            ));
        }
    }
    out
}

#[tauri::command]
pub(crate) async fn open_code_review_setup_sources(
    app: tauri::AppHandle,
) -> Result<Vec<OcrModelSource>, String> {
    tokio::task::spawn_blocking(move || {
        sources(&app)
            .into_iter()
            .map(|(source, _)| source)
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

fn config_path() -> Result<PathBuf, String> {
    Ok(dirs::home_dir()
        .ok_or("无法定位 OCR 配置目录")?
        .join(".opencodereview/config.json"))
}

fn load_config(path: &Path) -> Result<Value, String> {
    match std::fs::read_to_string(path) {
        Ok(raw) => {
            let value: Value = serde_json::from_str(&raw)
                .map_err(|_| "现有 OCR 配置不是合法 JSON，请先修复后重试")?;
            if !value.is_object() {
                return Err("现有 OCR 配置必须是 JSON 对象".into());
            }
            Ok(value)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(_) => Err("无法读取现有 OCR 配置".into()),
    }
}

fn provider_name(repository_path: &str) -> Result<String, String> {
    let repo = git2::Repository::open(repository_path).map_err(|_| "请选择有效的 Git 仓库")?;
    let path = repo
        .workdir()
        .ok_or("不支持裸仓库")?
        .canonicalize()
        .map_err(|_| "无法解析仓库路径")?;
    let hash = Sha256::digest(path.to_string_lossy().as_bytes());
    Ok(format!("wise-repo-{}", &format!("{hash:x}")[..32]))
}

pub(crate) fn configured_provider(
    repository_path: &str,
) -> Result<Option<(String, String)>, String> {
    let name = provider_name(repository_path)?;
    let config = load_config(&config_path()?)?;
    let entry = &config["custom_providers"][&name];
    if string(entry, "model").is_empty() || string(entry, "api_key").is_empty() {
        return Ok(None);
    }
    Ok(Some((name, string(entry, "model"))))
}

pub(crate) fn managed_binary_path() -> Result<PathBuf, String> {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    Ok(crate::wise_paths::wise_dir()?
        .join("tools/open-code-review/node_modules/@alibaba-group")
        .join(format!("ocr-{platform}-{arch}"))
        .join("bin")
        .join(if cfg!(windows) {
            "opencodereview.exe"
        } else {
            "opencodereview"
        }))
}

async fn ensure_cli() -> Result<(), String> {
    if let Ok(binary) = tokio::task::spawn_blocking(crate::open_code_review::find_binary)
        .await
        .map_err(|e| e.to_string())?
    {
        if cli_ready(&binary).await {
            return Ok(());
        }
    }
    let dir = crate::wise_paths::wise_dir()?.join("tools/open-code-review");
    std::fs::create_dir_all(&dir).map_err(|_| "无法创建 OCR 安装目录")?;
    let mut dirs = crate::claude_commands::claude_path_search_prefixes();
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    let npm_name = if cfg!(windows) { "npm.cmd" } else { "npm" };
    let npm = dirs.iter().map(|p| p.join(npm_name)).find(|p| p.is_file());
    let bun = dirs
        .iter()
        .map(|p| p.join(if cfg!(windows) { "bun.exe" } else { "bun" }))
        .find(|p| p.is_file());
    let mut cmd = if let Some(npm) = npm {
        let mut cmd = crate::open_code_review::command(&npm);
        cmd.args(["install", "--prefix"]).arg(&dir).args([
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            OCR_PACKAGE,
        ]);
        cmd
    } else if let Some(bun) = bun {
        let mut cmd = crate::open_code_review::command(&bun);
        cmd.args(["add", "--cwd"])
            .arg(&dir)
            .args(["--exact", "--ignore-scripts", OCR_PACKAGE]);
        cmd
    } else {
        return Err("未找到 npm 或 Bun，请先安装 Node.js 或 Bun 后重试一键添加".into());
    };
    let output =
        crate::cli_probe::output_with_timeout(cmd.current_dir(&dir), Duration::from_secs(180))
            .await
            .map_err(|_| "OCR 安装超时，请检查网络后重试")?
            .map_err(|_| "无法启动 OCR 安装程序")?;
    if !output.status.success() || !cli_ready(&managed_binary_path()?).await {
        return Err("OCR 安装未完成，请检查网络和 npm/Bun 环境后重试".into());
    }
    Ok(())
}

async fn cli_ready(path: &Path) -> bool {
    matches!(crate::cli_probe::output_with_timeout(
        crate::open_code_review::command(path).arg("--version"), Duration::from_secs(8),
    ).await, Ok(Ok(output)) if output.status.success())
}

fn merge_config(config: &mut Value, name: &str, entry: Value) -> Result<(), String> {
    let object = config.as_object_mut().ok_or("OCR 配置必须是对象")?;
    let providers = object
        .entry("custom_providers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("OCR custom_providers 配置格式异常")?;
    providers.insert(name.to_string(), entry);
    Ok(())
}

fn write_private_config(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path.parent().ok_or("OCR 配置路径无效")?;
    std::fs::create_dir_all(parent).map_err(|_| "无法创建 OCR 配置目录")?;
    let temp = parent.join(format!(".wise-ocr-{}.tmp", uuid::Uuid::new_v4()));
    let result: Result<(), String> = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp).map_err(|_| "无法写入 OCR 配置")?;
        file.write_all(&serde_json::to_vec_pretty(value).map_err(|_| "OCR 配置序列化失败")?)
            .map_err(|_| "写入 OCR 配置失败")?;
        file.sync_all().map_err(|_| "保存 OCR 配置失败")?;
        drop(file);
        std::fs::rename(&temp, path).map_err(|_| "无法保存 OCR 配置".to_string())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

#[tauri::command]
pub(crate) async fn open_code_review_setup(
    app: tauri::AppHandle,
    args: OcrSetupArgs,
) -> Result<(), String> {
    let _guard = SETUP_LOCK.lock().await;
    let (name, entry) = tokio::task::spawn_blocking(move || {
        let name = provider_name(&args.repository_path)?;
        let entry = if let Some(manual) = args.manual {
            validate_model(
                &manual.protocol,
                &manual.base_url,
                &manual.model,
                &manual.api_key,
            )?
        } else {
            sources(&app)
                .into_iter()
                .find(|(source, _)| Some(source.id.as_str()) == args.source_id.as_deref())
                .map(|(_, entry)| entry)
                .ok_or("未找到可复用的 API 模型配置，请重新选择或手动填写")?
        };
        // Validate existing config before installation or any write.
        let mut config = load_config(&config_path()?)?;
        merge_config(&mut config, &name, entry.clone())?;
        Ok::<_, String>((name, entry))
    })
    .await
    .map_err(|e| e.to_string())??;
    ensure_cli().await?;
    tokio::task::spawn_blocking(move || {
        let path = config_path()?;
        let mut config = load_config(&path)?;
        merge_config(&mut config, &name, entry)?;
        write_private_config(&path, &config)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn imports_api_profiles_without_treating_oauth_tokens_as_api_keys() {
        let claude = profile_model("claude", r#"{"env":{"ANTHROPIC_BASE_URL":"https://gateway.test","ANTHROPIC_AUTH_TOKEN":"secret","ANTHROPIC_MODEL":"model-a"}}"#, "").unwrap();
        assert_eq!(claude["auth_header"], "authorization");
        let codex = profile_model("codex", r#"{"auth":{"OPENAI_API_KEY":"secret"},"config":"model = 'gpt-test'\nmodel_provider = 'proxy'\n[model_providers.proxy]\nbase_url = 'https://gateway.test/v1'\nwire_api = 'responses'"}"#, "").unwrap();
        assert_eq!(codex["protocol"], "openai-responses");
        assert!(profile_model(
            "codex",
            r#"{"auth":{"tokens":{"access_token":"oauth"}},"config":"model = 'gpt-test'"}"#,
            ""
        )
        .is_err());
        let open = profile_model("opencode", r#"{"model":"custom/model-b","provider":{"custom":{"options":{"baseURL":"https://gateway.test/v1","apiKey":"secret"}}}}"#, "").unwrap();
        assert_eq!(open["model"], "model-b");
    }
    #[test]
    fn preserves_other_providers_and_global_defaults_and_writes_private_files() {
        let mut config = json!({"provider":"existing", "model":"old-model", "custom_providers":{"existing":{"api_key":"untouched"}}, "extra":{"retained":true}});
        let entry =
            validate_model("openai", "https://api.test/v1", "review-model", "secret").unwrap();
        merge_config(&mut config, "wise-repo-test", entry.clone()).unwrap();
        merge_config(&mut config, "wise-repo-test", entry).unwrap();
        assert_eq!(config["provider"], "existing");
        assert_eq!(config["model"], "old-model");
        assert_eq!(
            config["custom_providers"]["existing"]["api_key"],
            "untouched"
        );
        assert_eq!(config["custom_providers"].as_object().unwrap().len(), 2);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        write_private_config(&path, &config).unwrap();
        assert_eq!(load_config(&path).unwrap(), config);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::write(&path, "not-json").unwrap();
        assert!(load_config(&path).is_err());
    }
    #[test]
    fn rejects_invalid_input_without_echoing_credentials() {
        for (protocol, url, model, key) in [
            ("other", "https://api.test", "m", "secret"),
            ("openai", "file:///tmp/key", "m", "secret"),
            ("openai", "https://user:secret@api.test", "m", "secret"),
            ("openai", "https://api.test", "", "secret"),
        ] {
            let error = validate_model(protocol, url, model, key).unwrap_err();
            assert!(!error.contains("secret"));
        }
    }

    #[test]
    fn repository_provider_names_are_stable_isolated_and_source_metadata_contains_no_keys() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        git2::Repository::init(a.path()).unwrap();
        git2::Repository::init(b.path()).unwrap();
        let name = provider_name(a.path().to_str().unwrap()).unwrap();
        assert_eq!(
            name,
            provider_name(&format!("{}/", a.path().display())).unwrap()
        );
        assert_ne!(name, provider_name(b.path().to_str().unwrap()).unwrap());
        let entry =
            validate_model("openai", "https://api.test/v1", "model", "private-test-key").unwrap();
        let source = OcrModelSource {
            id: "id".into(),
            label: "model".into(),
            model: string(&entry, "model"),
            protocol: string(&entry, "protocol"),
        };
        let visible = serde_json::to_string(&source).unwrap();
        assert!(!visible.contains("private-test-key"));
        assert!(!visible.contains("api_key"));
    }
}
