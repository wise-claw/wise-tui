//! 无状态异步轻模型旁路：单轮 HTTP 请求提炼会话核心标题，不创建任何 CLI 会话或磁盘记录。

use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::Manager;

const TITLE_REQUEST_TIMEOUT_SECS: u64 = 12;
const MAX_USER_INPUT_CHARS: usize = 800;
const MAX_ASSISTANT_INPUT_CHARS: usize = 500;
const MAX_TITLE_CHARS: usize = 36;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GenerateSessionTitleArgs {
    user_text: String,
    #[serde(default)]
    assistant_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TitleModelEndpoint {
    protocol: String,
    base_url: String,
    model: String,
    api_key: String,
    use_bearer: bool,
}

fn json_str(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn expand_env_key(raw: &str) -> String {
    if let Some(name) = raw.strip_prefix("{env:").and_then(|s| s.strip_suffix('}')) {
        return std::env::var(name).unwrap_or_default();
    }
    raw.to_string()
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

fn build_endpoint(
    protocol: &str,
    base_url: &str,
    model: &str,
    api_key: &str,
    use_bearer: bool,
) -> Option<TitleModelEndpoint> {
    if !matches!(protocol, "anthropic" | "openai" | "openai-responses") {
        return None;
    }
    let url = reqwest::Url::parse(base_url.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    let model = model.trim();
    let api_key = api_key.trim();
    if model.is_empty() || api_key.is_empty() || api_key.contains(['\n', '\r']) {
        return None;
    }
    Some(TitleModelEndpoint {
        protocol: protocol.to_string(),
        base_url: url.as_str().trim_end_matches('/').to_string(),
        model: model.to_string(),
        api_key: api_key.to_string(),
        use_bearer,
    })
}

fn read_fast_anthropic_model(value: &Value, fallback_model: &str) -> String {
    if let Some(env) = value.get("env").and_then(Value::as_object) {
        for key in ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"] {
            if let Some(model) = env.get(key).and_then(Value::as_str) {
                let trimmed = model.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
    }
    crate::claude_model_profiles::read_effective_model(value)
        .unwrap_or_else(|| fallback_model.trim().to_string())
}

fn parse_endpoint_from_profile(
    engine: &str,
    raw: &str,
    fallback_model: &str,
) -> Option<TitleModelEndpoint> {
    let value: Value = serde_json::from_str(raw).ok()?;
    match engine {
        "claude" => {
            let env = &value["env"];
            let auth_token = json_str(env, "ANTHROPIC_AUTH_TOKEN");
            let (token, use_bearer) = if auth_token.is_empty() {
                (json_str(env, "ANTHROPIC_API_KEY"), false)
            } else {
                (auth_token, true)
            };
            let url = json_str(env, "ANTHROPIC_BASE_URL");
            let model = read_fast_anthropic_model(&value, fallback_model);
            build_endpoint(
                "anthropic",
                if url.is_empty() {
                    "https://api.anthropic.com"
                } else {
                    &url
                },
                &model,
                &token,
                use_bearer,
            )
        }
        "codex" => {
            let config = json_str(&value, "config")
                .parse::<toml_edit::DocumentMut>()
                .ok()?;
            let provider = config
                .get("model_provider")
                .and_then(|v| v.as_str())
                .unwrap_or("openai");
            let selected = config.get("model_providers").and_then(|v| v.get(provider));
            let field = |key: &str| selected.and_then(|v| v.get(key)).and_then(|v| v.as_str());
            let token = field("env_key")
                .and_then(|key| std::env::var(key).ok())
                .or_else(|| field("experimental_bearer_token").map(str::to_string))
                .unwrap_or_else(|| json_str(&value["auth"], "OPENAI_API_KEY"));
            let model = config
                .get("model")
                .and_then(|v| v.as_str())
                .unwrap_or(fallback_model);
            let protocol = match field("wire_api").unwrap_or("responses") {
                "responses" => "openai-responses",
                "chat" => "openai",
                _ => return None,
            };
            build_endpoint(
                protocol,
                field("base_url").unwrap_or("https://api.openai.com/v1"),
                model,
                &token,
                true,
            )
        }
        "opencode" => {
            let model_id = json_str(&value, "model");
            let model_id = if model_id.is_empty() {
                fallback_model
            } else {
                &model_id
            };
            let (provider, model) = model_id.split_once('/')?;
            let selected = &value["provider"][provider];
            let options = &selected["options"];
            let protocol =
                if json_str(selected, "npm").contains("anthropic") || provider == "anthropic" {
                    "anthropic"
                } else {
                    "openai"
                };
            let url = json_str(options, "baseURL");
            let default_url = if protocol == "anthropic" {
                "https://api.anthropic.com"
            } else {
                "https://api.openai.com/v1"
            };
            build_endpoint(
                protocol,
                if url.is_empty() { default_url } else { &url },
                model,
                &expand_env_key(&json_str(options, "apiKey")),
                protocol != "anthropic",
            )
        }
        _ => None,
    }
}

fn resolve_candidate_endpoints(app: &tauri::AppHandle) -> Vec<TitleModelEndpoint> {
    let mut out = Vec::new();
    let mut push_unique = |ep: TitleModelEndpoint| {
        if !out.iter().any(|existing: &TitleModelEndpoint| {
            existing.protocol == ep.protocol
                && existing.base_url == ep.base_url
                && existing.model == ep.model
        }) {
            out.push(ep);
        }
    };

    for (engine, raw) in [
        ("claude", crate::claude_model_profiles::get_claude_user_settings_json()),
        ("codex", crate::claude_model_profiles::get_codex_user_settings_json()),
        (
            "opencode",
            crate::claude_model_profiles::get_opencode_user_settings_json(),
        ),
    ] {
        if let Ok(raw_json) = raw {
            if let Some(ep) = parse_endpoint_from_profile(engine, &raw_json, "") {
                push_unique(ep);
            }
        }
    }

    if let Some(db) = app.try_state::<crate::wise_db::WiseDb>() {
        for profile in crate::claude_model_profiles::load_store(&db).profiles {
            if let Some(ep) =
                parse_endpoint_from_profile(&profile.engine, &profile.settings_json, &profile.model_id)
            {
                push_unique(ep);
            }
        }
    }
    out
}

fn anthropic_messages_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if trimmed.ends_with("/v1/messages") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/messages")
    } else {
        format!("{trimmed}/v1/messages")
    }
}

fn openai_chat_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

fn openai_responses_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if trimmed.ends_with("/responses") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/responses")
    }
}

fn build_title_prompts(user_text: &str, assistant_text: Option<&str>) -> (String, String) {
    let system = "你是一个会话标题提炼器。根据对话内容提炼一个简洁、准确的核心任务标题。\
规则：\
1. 使用与用户消息相同的语言（中文 6-18 字，英文 3-7 词）。\
2. 只输出标题正文，不要引号、书名号、Markdown、前缀（如“标题：”）或句末标点。\
3. 提炼核心目标/动作，去掉寒暄、粘贴引导语和无关细节。";

    let user_excerpt = truncate_chars(user_text, MAX_USER_INPUT_CHARS);
    let assistant_excerpt = assistant_text
        .map(|text| truncate_chars(text, MAX_ASSISTANT_INPUT_CHARS))
        .filter(|text| !text.is_empty());

    let prompt = match assistant_excerpt {
        Some(reply) => format!("用户消息：\n{user_excerpt}\n\n助手首轮回复摘要：\n{reply}\n\n请输出标题："),
        None => format!("用户消息：\n{user_excerpt}\n\n请输出标题："),
    };
    (system.to_string(), prompt)
}

fn extract_anthropic_text(body: &Value) -> Option<String> {
    let blocks = body.get("content")?.as_array()?;
    let joined = blocks
        .iter()
        .filter_map(|block| {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                block.get("text").and_then(Value::as_str)
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    if joined.trim().is_empty() {
        None
    } else {
        Some(joined)
    }
}

fn extract_openai_chat_text(body: &Value) -> Option<String> {
    let content = body
        .get("choices")?
        .as_array()?
        .first()?
        .get("message")?
        .get("content")?;
    if let Some(text) = content.as_str() {
        return Some(text.to_string());
    }
    if let Some(parts) = content.as_array() {
        let joined = parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        if !joined.trim().is_empty() {
            return Some(joined);
        }
    }
    None
}

fn extract_openai_responses_text(body: &Value) -> Option<String> {
    if let Some(text) = body.get("output_text").and_then(Value::as_str) {
        if !text.trim().is_empty() {
            return Some(text.to_string());
        }
    }
    let output = body.get("output")?.as_array()?;
    let mut chunks = Vec::new();
    for item in output {
        if let Some(content) = item.get("content").and_then(Value::as_array) {
            for part in content {
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        chunks.push(text);
                    }
                }
            }
        }
    }
    if chunks.is_empty() {
        None
    } else {
        Some(chunks.join("\n"))
    }
}

fn sanitize_generated_title(raw: &str) -> Option<String> {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let mut out = first_line.to_string();

    for prefix in [
        "标题：",
        "标题:",
        "会话标题：",
        "会话标题:",
        "Title:",
        "Title：",
        "# ",
        "## ",
        "- ",
        "* ",
    ] {
        if let Some(rest) = out.strip_prefix(prefix) {
            out = rest.trim().to_string();
        }
    }

    let pairs = [
        ('"', '"'),
        ('\'', '\''),
        ('`', '`'),
        ('「', '」'),
        ('『', '』'),
        ('《', '》'),
        ('【', '】'),
        ('“', '”'),
    ];
    for (open, close) in pairs {
        if out.starts_with(open) && out.ends_with(close) && out.chars().count() >= 2 {
            out = out
                .trim_start_matches(open)
                .trim_end_matches(close)
                .trim()
                .to_string();
        }
    }

    out = out
        .replace("**", "")
        .replace("__", "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    out = out
        .trim_end_matches(|c: char| matches!(c, '。' | '！' | '，' | '；' | '：' | '.' | '!' | ',' | ';' | ':'))
        .trim()
        .to_string();

    let count = out.chars().count();
    if count < 2 {
        return None;
    }
    if count > MAX_TITLE_CHARS {
        out = out.chars().take(MAX_TITLE_CHARS).collect::<String>().trim().to_string();
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

async fn request_title_from_endpoint(
    client: &reqwest::Client,
    endpoint: &TitleModelEndpoint,
    system_prompt: &str,
    user_prompt: &str,
) -> Option<String> {
    let response = match endpoint.protocol.as_str() {
        "anthropic" => {
            let mut req = client
                .post(anthropic_messages_url(&endpoint.base_url))
                .header("anthropic-version", "2023-06-01")
                .header("content-type", "application/json")
                .json(&json!({
                    "model": endpoint.model,
                    "max_tokens": 64,
                    "temperature": 0.2,
                    "system": system_prompt,
                    "messages": [{ "role": "user", "content": user_prompt }],
                }));
            req = if endpoint.use_bearer {
                req.bearer_auth(&endpoint.api_key)
            } else {
                req.header("x-api-key", &endpoint.api_key)
            };
            req.send().await.ok()?
        }
        "openai" => client
            .post(openai_chat_url(&endpoint.base_url))
            .bearer_auth(&endpoint.api_key)
            .header("content-type", "application/json")
            .json(&json!({
                "model": endpoint.model,
                "max_tokens": 64,
                "temperature": 0.2,
                "stream": false,
                "messages": [
                    { "role": "system", "content": system_prompt },
                    { "role": "user", "content": user_prompt }
                ],
            }))
            .send()
            .await
            .ok()?,
        "openai-responses" => client
            .post(openai_responses_url(&endpoint.base_url))
            .bearer_auth(&endpoint.api_key)
            .header("content-type", "application/json")
            .json(&json!({
                "model": endpoint.model,
                "max_output_tokens": 64,
                "temperature": 0.2,
                "instructions": system_prompt,
                "input": user_prompt,
            }))
            .send()
            .await
            .ok()?,
        _ => return None,
    };

    if !response.status().is_success() {
        return None;
    }
    let body: Value = response.json().await.ok()?;
    let raw = match endpoint.protocol.as_str() {
        "anthropic" => extract_anthropic_text(&body)?,
        "openai" => extract_openai_chat_text(&body)?,
        "openai-responses" => extract_openai_responses_text(&body)?,
        _ => return None,
    };
    sanitize_generated_title(&raw)
}

#[tauri::command]
pub(crate) async fn generate_session_title(
    app: tauri::AppHandle,
    args: GenerateSessionTitleArgs,
) -> Result<Option<String>, String> {
    let user_text = args.user_text.trim();
    if user_text.is_empty() {
        return Ok(None);
    }

    let endpoints = tokio::task::spawn_blocking(move || resolve_candidate_endpoints(&app))
        .await
        .map_err(|e| e.to_string())?;
    if endpoints.is_empty() {
        return Ok(None);
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(TITLE_REQUEST_TIMEOUT_SECS))
        .build()
        .map_err(|e| e.to_string())?;
    let (system_prompt, user_prompt) =
        build_title_prompts(user_text, args.assistant_text.as_deref());

    for endpoint in endpoints.iter().take(2) {
        if let Some(title) =
            request_title_from_endpoint(&client, endpoint, &system_prompt, &user_prompt).await
        {
            return Ok(Some(title));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_haiku_or_small_fast_model_for_anthropic() {
        let ep = parse_endpoint_from_profile(
            "claude",
            r#"{"env":{"ANTHROPIC_BASE_URL":"https://api.example.com","ANTHROPIC_AUTH_TOKEN":"tok","ANTHROPIC_MODEL":"claude-sonnet-4","ANTHROPIC_DEFAULT_HAIKU_MODEL":"claude-haiku-4"}}"#,
            "",
        )
        .unwrap();
        assert_eq!(ep.model, "claude-haiku-4");
        assert!(ep.use_bearer);
        assert_eq!(
            anthropic_messages_url(&ep.base_url),
            "https://api.example.com/v1/messages"
        );
        assert_eq!(
            anthropic_messages_url("https://api.example.com/v1"),
            "https://api.example.com/v1/messages"
        );
    }

    #[test]
    fn parses_all_three_protocol_responses() {
        assert_eq!(
            extract_anthropic_text(&json!({
                "content": [{ "type": "text", "text": "WPS 表格自动生成" }]
            }))
            .as_deref(),
            Some("WPS 表格自动生成")
        );
        assert_eq!(
            extract_openai_chat_text(&json!({
                "choices": [{ "message": { "content": "优化侧边栏选中态" } }]
            }))
            .as_deref(),
            Some("优化侧边栏选中态")
        );
        assert_eq!(
            extract_openai_responses_text(&json!({
                "output": [{ "content": [{ "type": "output_text", "text": "修复登录超时问题" }] }]
            }))
            .as_deref(),
            Some("修复登录超时问题")
        );
    }

    #[test]
    fn sanitizes_generated_title_cleanly() {
        assert_eq!(
            sanitize_generated_title("标题：「WPS 桌面控制生成表格」。\n额外说明").as_deref(),
            Some("WPS 桌面控制生成表格")
        );
        assert_eq!(
            sanitize_generated_title("**Fix sidebar active state**!").as_deref(),
            Some("Fix sidebar active state")
        );
        assert_eq!(sanitize_generated_title("a"), None);
    }
}
