//! R4 Dedicated Visual Grounding Client (pure Rust via reqwest).
//!
//! Translates a target description + cropped window PNG (base64) into precise
//! pixel coordinates using a dedicated lightweight GUI grounding model
//! (e.g. local Ollama/MLX MAI-UI-8B, UI-TARS-1.5-7B, Qwen3-VL, or cloud VLM).

use crate::computer_use::{GroundingProvider, VisualGroundingConfig};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GroundingPoint {
    pub x: i64,
    pub y: i64,
    pub raw_response: String,
    pub model: String,
}

const GROUNDING_SYSTEM_PROMPT: &str = "\
You are a precise GUI element grounding model. \
Given a screenshot and a target UI element description, return ONLY a compact JSON object \
with the center point coordinates: {\"x\": <number>, \"y\": <number>}. \
Do not include markdown fences or extra text.";

pub async fn locate_element_visual(
    config: &VisualGroundingConfig,
    image_base64: &str,
    target: &str,
    image_width: u32,
    image_height: u32,
) -> Result<GroundingPoint, String> {
    if config.provider == GroundingProvider::Disabled {
        return Err("独立视觉定位未启用，请使用 desktop_inspect(includeScreenshot=true) 获取窗口截图并由当前模型直接定位坐标。".to_string());
    }
    let base_url = config.base_url.trim().trim_end_matches('/');
    if base_url.is_empty() {
        return Err("视觉定位端点 URL 不能为空。".to_string());
    }
    let model = config.model.trim();
    if model.is_empty() {
        return Err("视觉定位模型名称不能为空。".to_string());
    }
    let cleaned_image = strip_data_url_prefix(image_base64);
    if cleaned_image.is_empty() {
        return Err("缺少用于视觉定位的截图数据。".to_string());
    }

    let coord_hint = if config.normalized_1000 {
        "Use a 0-1000 normalized coordinate system where (0,0) is top-left and (1000,1000) is bottom-right."
    } else {
        "Use exact pixel coordinates matching the image dimensions."
    };
    let user_prompt = format!(
        "Locate the center of this UI element: {target}\nImage size: {image_width}x{image_height}.\n{coord_hint}\nRespond ONLY with JSON: {{\"x\": number, \"y\": number}}"
    );

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(config.timeout_ms.clamp(1_500, 60_000)))
        .build()
        .map_err(|e| format!("初始化视觉定位 HTTP 客户端失败：{e}"))?;

    let raw_text = match config.provider {
        GroundingProvider::OpenaiCompat => {
            call_openai_compat(&client, config, base_url, model, cleaned_image, &user_prompt).await?
        }
        GroundingProvider::Anthropic => {
            call_anthropic(&client, config, base_url, model, cleaned_image, &user_prompt).await?
        }
        GroundingProvider::Disabled => unreachable!(),
    };

    let (x, y) = parse_grounding_coordinates(
        &raw_text,
        image_width,
        image_height,
        config.normalized_1000,
    )?;

    Ok(GroundingPoint {
        x,
        y,
        raw_response: raw_text,
        model: model.to_string(),
    })
}

async fn call_openai_compat(
    client: &reqwest::Client,
    config: &VisualGroundingConfig,
    base_url: &str,
    model: &str,
    image_b64: &str,
    user_prompt: &str,
) -> Result<String, String> {
    let endpoint = if base_url.ends_with("/chat/completions") {
        base_url.to_string()
    } else {
        format!("{base_url}/chat/completions")
    };
    let body = json!({
        "model": model,
        "temperature": 0.0,
        "max_tokens": 96,
        "messages": [
            { "role": "system", "content": GROUNDING_SYSTEM_PROMPT },
            {
                "role": "user",
                "content": [
                    { "type": "text", "text": user_prompt },
                    {
                        "type": "image_url",
                        "image_url": { "url": format!("data:image/png;base64,{image_b64}") }
                    }
                ]
            }
        ]
    });

    let mut req = client.post(&endpoint).json(&body);
    if !config.api_key.trim().is_empty() {
        req = req.bearer_auth(config.api_key.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("视觉定位请求失败（{endpoint}）：{e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取视觉定位响应失败：{e}"))?;
    if !status.is_success() {
        return Err(format!(
            "视觉定位服务返回 HTTP {}：{}",
            status.as_u16(),
            text.chars().take(400).collect::<String>()
        ));
    }
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|e| format!("解析视觉定位响应 JSON 失败：{e}"))?;
    parsed
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "视觉定位响应缺少 choices[0].message.content".to_string())
}

async fn call_anthropic(
    client: &reqwest::Client,
    config: &VisualGroundingConfig,
    base_url: &str,
    model: &str,
    image_b64: &str,
    user_prompt: &str,
) -> Result<String, String> {
    let endpoint = if base_url.ends_with("/messages") {
        base_url.to_string()
    } else if base_url.ends_with("/v1") {
        format!("{base_url}/messages")
    } else {
        format!("{base_url}/v1/messages")
    };
    let body = json!({
        "model": model,
        "max_tokens": 96,
        "temperature": 0.0,
        "system": GROUNDING_SYSTEM_PROMPT,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/png",
                            "data": image_b64
                        }
                    },
                    { "type": "text", "text": user_prompt }
                ]
            }
        ]
    });
    let mut req = client
        .post(&endpoint)
        .header("anthropic-version", "2023-06-01")
        .json(&body);
    if !config.api_key.trim().is_empty() {
        req = req.header("x-api-key", config.api_key.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Anthropic 视觉定位请求失败：{e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取视觉定位响应失败：{e}"))?;
    if !status.is_success() {
        return Err(format!(
            "Anthropic 视觉定位返回 HTTP {}：{}",
            status.as_u16(),
            text.chars().take(400).collect::<String>()
        ));
    }
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|e| format!("解析 Anthropic 视觉定位响应失败：{e}"))?;
    parsed
        .get("content")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find_map(|item| item.get("text").and_then(Value::as_str))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "Anthropic 视觉定位响应缺少 text 内容".to_string())
}

fn strip_data_url_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(idx) = trimmed.find("base64,") {
        trimmed[idx + "base64,".len()..].trim()
    } else {
        trimmed
    }
}

/// Parses `(x, y)` from common VLM grounding outputs:
/// - JSON object `{"x": 500, "y": 250}` (even inside markdown fences)
/// - Array `[500, 250]` or `point=[500, 250]`
/// - Tuple `(500, 250)` or `click(500, 250)`
pub fn parse_grounding_coordinates(
    raw: &str,
    image_width: u32,
    image_height: u32,
    normalized_1000: bool,
) -> Result<(i64, i64), String> {
    let w = image_width.max(1) as f64;
    let h = image_height.max(1) as f64;

    let (rx, ry) = extract_raw_pair(raw).ok_or_else(|| {
        format!(
            "无法从视觉定位输出解析坐标：{}",
            raw.chars().take(200).collect::<String>()
        )
    })?;

    if !rx.is_finite() || !ry.is_finite() || rx < 0.0 || ry < 0.0 {
        return Err(format!("视觉定位返回非法坐标：({rx}, {ry})"));
    }

    // 0.0..=1.0 ratio coordinates
    let (px, py) = if rx <= 1.0 && ry <= 1.0 && (rx > 0.0 || ry > 0.0) {
        (rx * w, ry * h)
    } else if normalized_1000 && rx <= 1000.0 && ry <= 1000.0 {
        (rx / 1000.0 * w, ry / 1000.0 * h)
    } else {
        (rx, ry)
    };

    let clamped_x = px.round().clamp(0.0, (w - 1.0).max(0.0)) as i64;
    let clamped_y = py.round().clamp(0.0, (h - 1.0).max(0.0)) as i64;
    Ok((clamped_x, clamped_y))
}

fn extract_raw_pair(raw: &str) -> Option<(f64, f64)> {
    // 1. Try direct or embedded JSON object with x/y fields
    if let Some(start) = raw.find('{') {
        if let Some(end) = raw.rfind('}') {
            if end > start {
                if let Ok(v) = serde_json::from_str::<Value>(&raw[start..=end]) {
                    if let (Some(x), Some(y)) = (
                        v.get("x").and_then(Value::as_f64),
                        v.get("y").and_then(Value::as_f64),
                    ) {
                        return Some((x, y));
                    }
                    if let Some(arr) = v.get("point").or_else(|| v.get("coordinate")).and_then(Value::as_array) {
                        if arr.len() >= 2 {
                            if let (Some(x), Some(y)) = (arr[0].as_f64(), arr[1].as_f64()) {
                                return Some((x, y));
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Fallback regex for (x, y) or [x, y]
    let re = Regex::new(r"[\(\[]\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*[\)\]]").ok()?;
    let caps = re.captures(raw)?;
    let x = caps.get(1)?.as_str().parse::<f64>().ok()?;
    let y = caps.get(2)?.as_str().parse::<f64>().ok()?;
    Some((x, y))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_json_normalized_1000_coordinates() {
        let (x, y) = parse_grounding_coordinates(r#"{"x": 500, "y": 250}"#, 1440, 900, true).unwrap();
        assert_eq!((x, y), (720, 225));
    }

    #[test]
    fn parses_fenced_ui_tars_tuple_and_clamps_bounds() {
        let raw = "```text\nclick(1000, 1000)\n```";
        let (x, y) = parse_grounding_coordinates(raw, 1280, 800, true).unwrap();
        assert_eq!((x, y), (1279, 799));
    }

    #[test]
    fn parses_unit_ratio_and_raw_pixel_modes() {
        let (x1, y1) = parse_grounding_coordinates("[0.5, 0.5]", 1000, 600, false).unwrap();
        assert_eq!((x1, y1), (500, 300));
        let (x2, y2) = parse_grounding_coordinates(r#"{"x": 842, "y": 410}"#, 1440, 900, false).unwrap();
        assert_eq!((x2, y2), (842, 410));
    }

    #[test]
    fn rejects_unparseable_output() {
        assert!(parse_grounding_coordinates("cannot find button", 1440, 900, true).is_err());
    }

    #[tokio::test]
    async fn locate_element_visual_calls_openai_compat_and_scales_coords() {
        use axum::http::{header, HeaderMap, StatusCode};
        use axum::routing::post;
        use axum::{Json, Router};
        use std::net::{Ipv4Addr, SocketAddr};

        async fn mock_openai(headers: HeaderMap, Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
            let auth = headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            assert_eq!(auth, "Bearer test-secret");
            assert_eq!(body["model"], "mai-ui:8b");
            (
                StatusCode::OK,
                Json(json!({
                    "choices": [{ "message": { "content": "{\"x\": 250, \"y\": 500}" } }]
                })),
            )
        }

        let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route("/v1/chat/completions", post(mock_openai));
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cfg = VisualGroundingConfig {
            provider: GroundingProvider::OpenaiCompat,
            base_url: format!("http://localhost:{port}/v1"),
            model: "mai-ui:8b".to_string(),
            api_key: "test-secret".to_string(),
            normalized_1000: true,
            timeout_ms: 5_000,
        };
        let pt = locate_element_visual(&cfg, "iVBORw0KGgo=", "Export button", 1600, 1000)
            .await
            .unwrap();
        assert_eq!((pt.x, pt.y), (400, 500));
        assert_eq!(pt.model, "mai-ui:8b");
        server.abort();
    }

    #[tokio::test]
    async fn locate_element_visual_calls_anthropic_and_parses_pixels() {
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::post;
        use axum::{Json, Router};
        use std::net::{Ipv4Addr, SocketAddr};

        async fn mock_anthropic(headers: HeaderMap, Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
            let key = headers.get("x-api-key").and_then(|v| v.to_str().ok()).unwrap_or("");
            assert_eq!(key, "ant-key");
            assert_eq!(body["model"], "claude-haiku-4-5");
            (
                StatusCode::OK,
                Json(json!({
                    "content": [{ "type": "text", "text": "{\"x\": 612, \"y\": 308}" }]
                })),
            )
        }

        let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route("/v1/messages", post(mock_anthropic));
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cfg = VisualGroundingConfig {
            provider: GroundingProvider::Anthropic,
            base_url: format!("http://localhost:{port}"),
            model: "claude-haiku-4-5".to_string(),
            api_key: "ant-key".to_string(),
            normalized_1000: false,
            timeout_ms: 5_000,
        };
        let pt = locate_element_visual(&cfg, "data:image/png;base64,iVBORw0KGgo=", "Save icon", 1440, 900)
            .await
            .unwrap();
        assert_eq!((pt.x, pt.y), (612, 308));
        server.abort();
    }
}
