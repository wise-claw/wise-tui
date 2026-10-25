//! A bounded initialize + tools/list probe. It never calls an advertised tool.
use std::{collections::BTreeMap, process::Stdio, time::Duration};

use serde_json::{json, Value};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};

use super::protocol::{McpConnectionTestResult, McpToolSummary};

const PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];

async fn write_message<W: AsyncWrite + Unpin>(writer: &mut W, value: Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    writer
        .write_all(&bytes)
        .await
        .map_err(|e| format!("MCP 写入失败：{e}"))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("MCP 写入失败：{e}"))
}

async fn response<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin>(
    reader: &mut R,
    writer: &mut W,
    id: u64,
) -> Result<Value, String> {
    for _ in 0..128 {
        let mut line = String::new();
        if reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("MCP 读取失败：{e}"))?
            == 0
        {
            return Err("MCP 服务在响应前关闭了输出".into());
        }
        let value: Value =
            serde_json::from_str(&line).map_err(|e| format!("MCP stdout 包含非法 JSON：{e}"))?;
        if value.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err("MCP 响应缺少 JSON-RPC 2.0 标识".into());
        }
        if let Some(method) = value.get("method").and_then(Value::as_str) {
            if let Some(request_id) = value.get("id") {
                let reply = if method == "ping" {
                    json!({"jsonrpc":"2.0", "id":request_id, "result":{}})
                } else {
                    json!({"jsonrpc":"2.0", "id":request_id, "error":{"code":-32601,"message":"Probe client does not support this method"}})
                };
                write_message(writer, reply).await?;
            }
            continue;
        }
        if value.get("id") != Some(&json!(id)) {
            return Err("MCP 响应 ID 与请求不匹配".into());
        }
        if let Some(error) = value.get("error") {
            return Err(format!(
                "MCP 请求失败：{}",
                error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("服务返回错误")
            ));
        }
        return value
            .get("result")
            .filter(|r| r.is_object())
            .cloned()
            .ok_or_else(|| "MCP 响应缺少 result 对象".into());
    }
    Err("MCP 服务通知过多，未返回请求结果".into())
}

async fn discover<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin>(
    reader: &mut R,
    writer: &mut W,
) -> Result<Vec<McpToolSummary>, String> {
    write_message(
        writer,
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":PROTOCOL_VERSIONS[0],"capabilities":{},
            "clientInfo":{"name":"wise-connection-probe","version":env!("CARGO_PKG_VERSION")}
        }}),
    )
    .await?;
    let init = response(reader, writer, 1).await?;
    if !PROTOCOL_VERSIONS.contains(
        &init
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or(""),
    ) {
        return Err("MCP 服务返回不支持的协议版本".into());
    }
    if !init.get("capabilities").is_some_and(Value::is_object)
        || !init.get("serverInfo").is_some_and(Value::is_object)
    {
        return Err("MCP initialize 缺少 capabilities 或 serverInfo".into());
    }
    write_message(
        writer,
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    )
    .await?;
    if init.pointer("/capabilities/tools").is_none() {
        return Ok(Vec::new());
    }
    let mut tools = Vec::new();
    let mut cursors = std::collections::HashSet::new();
    let mut params = json!({});
    for id in 2..34 {
        write_message(
            writer,
            json!({"jsonrpc":"2.0","id":id,"method":"tools/list","params":params}),
        )
        .await?;
        let result = response(reader, writer, id).await?;
        let page = result
            .get("tools")
            .and_then(Value::as_array)
            .ok_or_else(|| "MCP tools/list 缺少 tools 数组".to_string())?;
        for tool in page {
            let name = tool
                .get("name")
                .and_then(Value::as_str)
                .filter(|n| !n.trim().is_empty())
                .ok_or_else(|| "MCP 工具缺少名称".to_string())?;
            tools.push(McpToolSummary {
                name: name.to_string(),
                description: tool
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
            if tools.len() > 2048 {
                return Err("MCP 工具数量超过自检上限".into());
            }
        }
        match result.get("nextCursor") {
            None | Some(Value::Null) => return Ok(tools),
            Some(Value::String(cursor)) if !cursor.is_empty() && cursors.insert(cursor.clone()) => {
                params = json!({"cursor":cursor})
            }
            _ => return Err("MCP tools/list 返回无效或重复的分页游标".into()),
        }
    }
    Err("MCP 工具分页超过自检上限".into())
}

pub(super) async fn probe_stdio(
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    timeout: Duration,
) -> McpConnectionTestResult {
    let mut child = match tokio::process::Command::new(command)
        .args(args)
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return McpConnectionTestResult::fail(format!("无法启动 MCP 服务：{error}")),
    };
    let mut input = child.stdin.take().expect("piped stdin");
    // Bound total bytes, including one unterminated line, before allocating strings.
    let mut output = BufReader::new(
        child
            .stdout
            .take()
            .expect("piped stdout")
            .take(4 * 1024 * 1024),
    );
    let result = tokio::time::timeout(timeout, discover(&mut output, &mut input)).await;
    drop(input);
    // Close only the probe process; a shared daemon is not ours to stop.
    if tokio::time::timeout(Duration::from_millis(300), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
    match result {
        Ok(Ok(tools)) => McpConnectionTestResult {
            tools: Some(tools),
            ..McpConnectionTestResult::ok_empty()
        },
        Ok(Err(error)) => McpConnectionTestResult::fail(error),
        Err(_) => McpConnectionTestResult::fail("MCP 连接自检超时，服务未完成握手或工具发现"),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn init() -> &'static str {
        r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}}}"#
    }

    async fn shell(script: String) -> McpConnectionTestResult {
        probe_stdio(
            "/bin/sh",
            &["-c".into(), script],
            &BTreeMap::new(),
            Duration::from_secs(2),
        )
        .await
    }

    #[tokio::test]
    async fn discovers_tools_after_handshake_and_pagination() {
        let script = format!(
            r#"
read -r request
printf '%s\n' '{}'
read -r initialized
case "$initialized" in *notifications/initialized*) ;; *) exit 1;; esac
read -r request
printf '%s\n' '{{"jsonrpc":"2.0","id":2,"result":{{"tools":[{{"name":"get_window_state"}}],"nextCursor":"next"}}}}'
read -r request
case "$request" in *next*) ;; *) exit 1;; esac
printf '%s\n' '{{"jsonrpc":"2.0","id":3,"result":{{"tools":[{{"name":"click","description":"Click"}}]}}}}'
"#,
            init()
        );
        let result = shell(script).await;
        assert!(result.ok, "{:?}", result.error);
        let tools = result.tools.unwrap();
        assert_eq!(
            tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            vec!["get_window_state", "click"]
        );
    }

    #[tokio::test]
    async fn missing_binary_and_early_exit_are_failures() {
        assert!(
            !probe_stdio(
                "/wise-nonexistent-mcp",
                &[],
                &BTreeMap::new(),
                Duration::from_secs(1)
            )
            .await
            .ok
        );
        assert!(shell("exit 0".into()).await.error.unwrap().contains("关闭"));
    }

    #[tokio::test]
    async fn rejects_protocol_errors_and_malformed_output() {
        for output in [
            "not-json",
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"denied"}}"#,
            r#"{"jsonrpc":"2.0","id":99,"result":{}}"#,
        ] {
            let result = shell(format!("read -r request; printf '%s\\n' '{output}'")).await;
            assert!(!result.ok);
        }
    }

    #[tokio::test]
    async fn answers_server_ping_and_ignores_notifications() {
        let result = shell(format!(r#"
read -r request
printf '%s\n' '{{"jsonrpc":"2.0","id":"server-ping","method":"ping"}}'
read -r reply
case "$reply" in *server-ping*result*) ;; *) exit 1;; esac
printf '%s\n' '{{"jsonrpc":"2.0","method":"notifications/message","params":{{"level":"info","data":"ready"}}}}'
printf '%s\n' '{}'
read -r initialized
read -r request
printf '%s\n' '{{"jsonrpc":"2.0","id":2,"result":{{"tools":[]}}}}'
"#, init())).await;
        assert!(result.ok, "{:?}", result.error);
    }

    #[tokio::test]
    async fn rejects_repeated_tool_cursors() {
        let result = shell(format!(
            r#"
read -r request
printf '%s\n' '{}'
read -r initialized
read -r request
printf '%s\n' '{{"jsonrpc":"2.0","id":2,"result":{{"tools":[],"nextCursor":"same"}}}}'
read -r request
printf '%s\n' '{{"jsonrpc":"2.0","id":3,"result":{{"tools":[],"nextCursor":"same"}}}}'
"#,
            init()
        ))
        .await;
        assert!(result.error.unwrap().contains("游标"));
    }

    #[tokio::test]
    async fn bounds_stalled_server() {
        let result = probe_stdio(
            "/bin/sh",
            &["-c".into(), "exec sleep 30".into()],
            &BTreeMap::new(),
            Duration::from_millis(30),
        )
        .await;
        assert!(result.error.unwrap().contains("超时"));
    }

    #[tokio::test]
    #[ignore = "requires the installed macOS cua-driver and its local daemon"]
    async fn installed_cua_driver_advertises_window_tools() {
        let bin = crate::cua_driver::resolve_cua_driver_executable().expect("installed cua-driver");
        let result = probe_stdio(
            bin.to_str().unwrap(),
            &["mcp".into(), "--claude-code-computer-use-compat".into()],
            &BTreeMap::new(),
            Duration::from_secs(10),
        )
        .await;
        assert!(result.ok, "{:?}", result.error);
        let tools = result.tools.unwrap();
        assert!(tools.iter().any(|t| t.name == "get_window_state"));
        assert!(tools.iter().any(|t| t.name == "click"));
    }
}
