//! Self-hosted SearXNG connectivity probe used by the MCP Hub.
//!
//! The probe only calls the public JSON search endpoint. It never writes
//! credentials or configuration, so it is safe to run before installing the
//! `mcp-searxng` adapter.

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde::Serialize;

const PROBE_QUERY: &str = "searxng";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearxngProbeResult {
    pub ok: bool,
    pub url: String,
    pub result_count: usize,
    pub unresponsive_engine_count: usize,
    pub elapsed_ms: u64,
    pub message: String,
}

fn normalize_base_url(input: &str) -> Result<reqwest::Url, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("请输入 SearXNG 实例地址".into());
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let mut url = reqwest::Url::parse(&candidate).map_err(|e| format!("SearXNG 地址无效：{e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("SearXNG 地址必须使用 http 或 https".into());
    }
    if url.host_str().is_none() {
        return Err("SearXNG 地址缺少主机名".into());
    }
    url.set_query(None);
    url.set_fragment(None);
    let path = url.path().trim_end_matches('/');
    let normalized_path = if path.is_empty() {
        "/".to_string()
    } else {
        format!("{path}/")
    };
    url.set_path(&normalized_path);
    Ok(url)
}

fn build_search_url(base: &reqwest::Url) -> Result<reqwest::Url, String> {
    let mut url = base
        .join("search")
        .map_err(|e| format!("无法生成 SearXNG 搜索地址：{e}"))?;
    url.query_pairs_mut()
        .append_pair("q", PROBE_QUERY)
        .append_pair("format", "json")
        .append_pair("safesearch", "1");
    Ok(url)
}

fn summarize_payload(payload: &serde_json::Value) -> Result<(usize, usize), String> {
    let results = payload
        .get("results")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| {
            "SearXNG 返回的 JSON 缺少 results 数组；请确认实例已开启 JSON 输出格式".to_string()
        })?;
    let unresponsive = payload
        .get("unresponsive_engines")
        .and_then(serde_json::Value::as_array)
        .map_or(0, Vec::len);
    Ok((results.len(), unresponsive))
}

fn shared_searxng_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .redirect(reqwest::redirect::Policy::limited(3))
                .user_agent(concat!("Wise-SearXNG-Probe/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|e| format!("无法创建 SearXNG 检测客户端：{e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[tauri::command]
pub async fn test_searxng_instance(url: String) -> Result<SearxngProbeResult, String> {
    let base = normalize_base_url(&url)?;
    let search_url = build_search_url(&base)?;
    let client = shared_searxng_client()?;

    let started = Instant::now();
    let response = client
        .get(search_url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| format!("无法连接 SearXNG（{}）：{e}", base))?;
    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let body = response
        .text()
        .await
        .map_err(|e| format!("读取 SearXNG 响应失败：{e}"))?;
    let elapsed_ms = started.elapsed().as_millis() as u64;

    if !status.is_success() {
        let hint = if status == reqwest::StatusCode::FORBIDDEN {
            "请确认 settings.yml 的 search.formats 包含 json，且访问控制未拦截该请求"
        } else {
            "请检查实例地址、反向代理和容器日志"
        };
        return Err(format!(
            "SearXNG 返回 HTTP {}。{}。响应：{}",
            status.as_u16(),
            hint,
            body.trim().chars().take(240).collect::<String>()
        ));
    }

    let payload: serde_json::Value = serde_json::from_str(&body).map_err(|_| {
        if content_type.contains("html") || body.trim_start().starts_with('<') {
            "SearXNG 返回了 HTML 而不是 JSON。请在 settings.yml 的 search.formats 中加入 json，然后重启实例"
                .to_string()
        } else {
            format!(
                "SearXNG 返回内容不是有效 JSON：{}",
                body.trim().chars().take(240).collect::<String>()
            )
        }
    })?;
    let (result_count, unresponsive_engine_count) = summarize_payload(&payload)?;
    let message = if result_count == 0 {
        "SearXNG JSON 接口可用，但本次探测未返回结果；请检查实例的引擎配置或网络出口".to_string()
    } else if unresponsive_engine_count > 0 {
        format!(
            "SearXNG JSON 接口可用，返回 {result_count} 条结果；{unresponsive_engine_count} 个引擎当前无响应"
        )
    } else {
        format!("SearXNG JSON 接口可用，返回 {result_count} 条结果")
    };

    Ok(SearxngProbeResult {
        ok: true,
        url: base.to_string(),
        result_count,
        unresponsive_engine_count,
        elapsed_ms,
        message,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_base_urls_and_preserves_path_prefixes() {
        assert_eq!(
            normalize_base_url(" http://localhost:8888/ ")
                .unwrap()
                .as_str(),
            "http://localhost:8888/"
        );
        assert_eq!(
            normalize_base_url("https://search.example.com/searxng?x=1#top")
                .unwrap()
                .as_str(),
            "https://search.example.com/searxng/"
        );
        assert_eq!(
            normalize_base_url("localhost:8888").unwrap().as_str(),
            "http://localhost:8888/"
        );
    }

    #[test]
    fn rejects_non_http_and_empty_urls() {
        assert!(normalize_base_url("").is_err());
        assert!(normalize_base_url("ftp://search.example.com").is_err());
        assert!(normalize_base_url("not a url").is_err());
    }

    #[test]
    fn builds_json_search_url() {
        let base = normalize_base_url("http://localhost:8888").unwrap();
        let search = build_search_url(&base).unwrap();
        assert_eq!(search.path(), "/search");
        assert_eq!(
            search
                .query_pairs()
                .find(|(key, _)| key == "format")
                .map(|(_, value)| value.into_owned()),
            Some("json".to_string())
        );
        assert_eq!(
            search
                .query_pairs()
                .find(|(key, _)| key == "q")
                .map(|(_, value)| value.into_owned()),
            Some(PROBE_QUERY.to_string())
        );
    }

    #[test]
    fn summarizes_results_and_unresponsive_engines() {
        let payload = serde_json::json!({
            "results": [{ "title": "a" }, { "title": "b" }],
            "unresponsive_engines": [["google", "timeout"]]
        });
        assert_eq!(summarize_payload(&payload).unwrap(), (2, 1));
    }

    #[test]
    fn rejects_json_without_results_array() {
        assert!(summarize_payload(&serde_json::json!({ "error": "nope" })).is_err());
    }

    #[tokio::test]
    async fn probes_a_json_search_endpoint_end_to_end() {
        async fn search() -> axum::Json<serde_json::Value> {
            axum::Json(serde_json::json!({
                "results": [{ "title": "ok" }],
                "unresponsive_engines": []
            }))
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = axum::Router::new().route("/search", axum::routing::get(search));
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let result = test_searxng_instance(format!("http://{address}"))
            .await
            .unwrap();
        assert!(result.ok);
        assert_eq!(result.result_count, 1);
        assert_eq!(result.unresponsive_engine_count, 0);
        server.abort();
    }
}
