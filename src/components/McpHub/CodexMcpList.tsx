import { Typography } from "antd";

export interface CodexMcpSummary {
  name: string;
  enabled: boolean;
}

export function CodexMcpList({ servers, error, query }: { servers: CodexMcpSummary[]; error: string | null; query: string }) {
  const visible = servers.filter((item) => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div className="app-mcp-hub-pending-section">
      <div className="app-mcp-hub-pending-subtitle">Codex MCP 配置</div>
      <Typography.Text type="secondary">已配置仅表示注册成功；实际连通状态需在 Codex 会话中确认。</Typography.Text>
      {servers.length ? (
        visible.length ? <div className="app-mcp-hub-grid">
          {visible.map((item) => (
            <article key={item.name} className="app-mcp-hub-card">
              <div className="app-mcp-hub-card-name">{item.name}</div>
              <div className="app-mcp-hub-card-scope">Codex · {item.enabled ? "已配置" : "已禁用"}</div>
            </article>
          ))}
        </div> : <Typography.Text type="secondary">没有符合搜索条件的 Codex MCP</Typography.Text>
      ) : <Typography.Text type="secondary">{error ? "无法读取 Codex 配置" : "暂无 Codex MCP 配置"}</Typography.Text>}
    </div>
  );
}
