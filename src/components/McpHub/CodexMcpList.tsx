import {
  CheckCircleFilled,
  CopyOutlined,
  DeleteOutlined,
  ExclamationCircleFilled,
  InfoCircleOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { Alert, App, Button, Empty, Modal, Popconfirm, Segmented, Tag, Tooltip, Typography } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { useMemo, useState } from "react";

/** Codex `mcp list --json` 的非敏感投影：环境变量只给键名，参数里的疑似密钥已由后端打码。 */
export interface CodexMcpSummary {
  name: string;
  enabled: boolean;
  transport?: string;
  command?: string | null;
  args?: string[];
  envKeys?: string[];
  cwd?: string | null;
  url?: string | null;
  startupTimeoutSec?: number | null;
  toolTimeoutSec?: number | null;
  authStatus?: string | null;
  disabledReason?: string | null;
}

interface Props {
  servers: CodexMcpSummary[];
  error: string | null;
  query: string;
  loading?: boolean;
  onRefresh?: () => void;
  /** 移除成功后由外部重新拉取列表 */
  onRemoved?: () => void | Promise<void>;
  /** 空态时把用户送到「推荐接入」 */
  onGoRecommended?: () => void;
}

type StatusFilter = "all" | "enabled" | "disabled";

const TRANSPORT_LABELS: Record<string, string> = {
  stdio: "stdio",
  streamable_http: "http",
  streamablehttp: "http",
  sse: "sse",
};

function transportLabel(transport?: string): string {
  if (!transport) return "stdio";
  return TRANSPORT_LABELS[transport.toLowerCase()] ?? transport;
}

function commandLine(server: CodexMcpSummary): string {
  if (server.command) return [server.command, ...(server.args ?? [])].join(" ");
  if (server.url) return server.url;
  return "—";
}

function shortenPath(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+/, "~").replace(/^[A-Za-z]:\\Users\\[^\\]+/, "~");
}

function formatSeconds(value?: number | null): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value >= 60 ? `${Math.round(value / 60)} min` : `${Math.round(value)} s`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 某些 WebView / 非安全上下文下 clipboard 不可用，退回到选区复制。
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    document.body.removeChild(area);
    return true;
  } catch {
    return false;
  }
}

export function CodexMcpList({ servers, error, query, loading, onRefresh, onRemoved, onGoRecommended }: Props) {
  const { message } = App.useApp();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [detail, setDetail] = useState<CodexMcpSummary | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      servers.filter((item) => {
        if (statusFilter === "enabled" && !item.enabled) return false;
        if (statusFilter === "disabled" && item.enabled) return false;
        if (!needle) return true;
        return (
          item.name.toLowerCase().includes(needle) ||
          (item.command ?? "").toLowerCase().includes(needle) ||
          (item.envKeys ?? []).some((key) => key.toLowerCase().includes(needle))
        );
      }),
    [servers, statusFilter, needle],
  );

  const enabledCount = servers.filter((item) => item.enabled).length;
  const disabledCount = servers.length - enabledCount;

  const copyCommand = async (server: CodexMcpSummary) => {
    const ok = await copyText(commandLine(server));
    if (ok) message.success(`已复制 ${server.name} 的启动命令（不含环境变量值）`);
    else message.error("复制失败，请手动选择文本");
  };

  const removeServer = async (server: CodexMcpSummary) => {
    setRemoving(server.name);
    try {
      await invoke("remove_codex_mcp_server", { name: server.name });
      message.success(`已从 Codex 配置移除 ${server.name}`);
      if (detail?.name === server.name) setDetail(null);
      await onRemoved?.();
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setRemoving(null);
    }
  };

  const emptyBlock = error ? (
    <Alert
      type="warning"
      showIcon
      title="无法读取 Codex 配置"
      description={error}
      action={
        onRefresh ? (
          <Button size="small" onClick={onRefresh}>
            重试
          </Button>
        ) : null
      }
    />
  ) : servers.length === 0 ? (
    <Empty
      className="app-mcp-hub-empty"
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description="暂无 Codex MCP 配置。可在「推荐接入」安装时把执行环境选为 Codex。"
    >
      {onGoRecommended ? (
        <Button size="small" icon={<SearchOutlined />} onClick={onGoRecommended}>
          去推荐接入
        </Button>
      ) : null}
    </Empty>
  ) : (
    <Empty className="app-mcp-hub-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合筛选条件的 Codex MCP" />
  );

  return (
    <section className="app-codex-mcp-panel">
      <div className="app-codex-mcp-head">
        <div className="app-codex-mcp-head-main">
          <span className="app-codex-mcp-title">Codex MCP 配置</span>
          {servers.length > 0 ? (
            <>
              <Tag className="app-codex-mcp-count" variant="filled">
                {servers.length}
              </Tag>
              <span className="app-codex-mcp-summary">
                用户级 · 启用 {enabledCount}
                {disabledCount > 0 ? ` · 禁用 ${disabledCount}` : ""}
              </span>
            </>
          ) : null}
        </div>
        <div className="app-codex-mcp-head-actions">
          {servers.length > 2 ? (
            <Segmented
              size="small"
              value={statusFilter}
              onChange={(value) => setStatusFilter(value as StatusFilter)}
              options={[
                { value: "all", label: `全部 ${servers.length}` },
                { value: "enabled", label: `启用 ${enabledCount}` },
                { value: "disabled", label: `禁用 ${disabledCount}` },
              ]}
            />
          ) : null}
          {onRefresh ? (
            <Tooltip title="重新读取 codex mcp list">
              <Button
                size="small"
                type="text"
                icon={<ReloadOutlined />}
                loading={loading}
                onClick={onRefresh}
                aria-label="刷新 Codex MCP 配置"
              />
            </Tooltip>
          ) : null}
        </div>
      </div>
      <Typography.Text type="secondary" className="app-codex-mcp-hint">
        已配置仅表示注册成功；实际连通状态需在 Codex 会话中确认，终端执行 codex mcp get 可查看完整配置。
      </Typography.Text>

      {servers.length === 0 || visible.length === 0 ? (
        emptyBlock
      ) : (
        <div className="app-mcp-hub-grid app-codex-mcp-grid">
          {visible.map((server) => {
            const envKeys = server.envKeys ?? [];
            const cwd = server.cwd ? shortenPath(server.cwd) : null;
            const startup = formatSeconds(server.startupTimeoutSec);
            const tool = formatSeconds(server.toolTimeoutSec);
            return (
              <article
                key={server.name}
                className={`app-mcp-hub-card app-codex-mcp-card ${server.enabled ? "app-codex-mcp-card--enabled" : "app-codex-mcp-card--disabled"}`}
              >
                <div className="app-mcp-hub-card-top">
                  <span className="app-mcp-hub-card-avatar" aria-hidden>
                    {server.name.slice(0, 1).toUpperCase()}
                  </span>
                  <div className="app-mcp-hub-card-headline">
                    <div className="app-mcp-hub-card-name-row">
                      <span className="app-mcp-hub-card-name" title={server.name}>
                        {server.name}
                      </span>
                      <Tag
                        className="app-mcp-hub-card-tag"
                        color={server.enabled ? "success" : "default"}
                        icon={server.enabled ? <CheckCircleFilled /> : <ExclamationCircleFilled />}
                      >
                        {server.enabled ? "已启用" : "已禁用"}
                      </Tag>
                    </div>
                    <div className="app-mcp-hub-card-scope">
                      Codex · 用户级配置 · {transportLabel(server.transport)}
                    </div>
                  </div>
                </div>

                <div className="app-mcp-hub-card-command" title={commandLine(server)}>
                  {commandLine(server)}
                </div>

                {envKeys.length > 0 ? (
                  <div className="app-mcp-hub-card-tools app-codex-mcp-env">
                    {envKeys.slice(0, 3).map((key) => (
                      <span key={key} className="app-mcp-hub-tool-chip">
                        {key}
                      </span>
                    ))}
                    {envKeys.length > 3 ? (
                      <Tooltip title={envKeys.slice(3).join("、")}>
                        <span className="app-mcp-hub-tool-more">+{envKeys.length - 3}</span>
                      </Tooltip>
                    ) : null}
                  </div>
                ) : null}

                <div className="app-codex-mcp-meta">
                  {cwd ? (
                    <span className="app-codex-mcp-meta-item" title={server.cwd ?? undefined}>
                      目录 {cwd}
                    </span>
                  ) : null}
                  {startup ? <span className="app-codex-mcp-meta-item">启动 {startup}</span> : null}
                  {tool ? <span className="app-codex-mcp-meta-item">工具 {tool}</span> : null}
                </div>

                {!server.enabled && server.disabledReason ? (
                  <div className="app-codex-mcp-reason" title={server.disabledReason}>
                    禁用原因：{server.disabledReason}
                  </div>
                ) : null}

                <div className="app-mcp-hub-card-actions">
                  <Button
                    type="text"
                    size="small"
                    className="app-codex-mcp-action"
                    icon={<InfoCircleOutlined />}
                    onClick={() => setDetail(server)}
                  >
                    详情
                  </Button>
                  <Button
                    type="text"
                    size="small"
                    className="app-codex-mcp-action"
                    icon={<CopyOutlined />}
                    onClick={() => void copyCommand(server)}
                  >
                    复制命令
                  </Button>
                  <Popconfirm
                    title={`从 Codex 配置移除 ${server.name}？`}
                    description="将执行 codex mcp remove，仅影响 ~/.codex/config.toml。"
                    okText="移除"
                    cancelText="取消"
                    onConfirm={() => void removeServer(server)}
                  >
                    <Button
                      type="text"
                      danger
                      size="small"
                      className="app-codex-mcp-action app-codex-mcp-action--danger"
                      icon={<DeleteOutlined />}
                      loading={removing === server.name}
                      aria-label={`移除 ${server.name}`}
                    />
                  </Popconfirm>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Modal
        title={`Codex MCP · ${detail?.name ?? ""}`}
        open={detail !== null}
        onCancel={() => setDetail(null)}
        footer={
          detail ? (
            <div className="app-codex-mcp-modal-footer">
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() =>
                  void copyText(`codex mcp get ${detail.name}`).then((ok) => {
                    if (ok) message.success("已复制查询命令");
                    else message.error("复制失败，请手动选择文本");
                  })
                }
              >
                复制查询命令
              </Button>
              <Button size="small" type="primary" onClick={() => setDetail(null)}>
                关闭
              </Button>
            </div>
          ) : null
        }
      >
        {detail ? (
          <div className="app-codex-mcp-detail">
            <div className="app-codex-mcp-detail-row">
              <span className="app-codex-mcp-detail-label">状态</span>
              <span className="app-codex-mcp-detail-value">
                {detail.enabled ? "已启用" : "已禁用"}
                {!detail.enabled && detail.disabledReason ? `（${detail.disabledReason}）` : ""}
              </span>
            </div>
            <div className="app-codex-mcp-detail-row">
              <span className="app-codex-mcp-detail-label">传输</span>
              <span className="app-codex-mcp-detail-value">{transportLabel(detail.transport)}</span>
            </div>
            <div className="app-codex-mcp-detail-row app-codex-mcp-detail-row--stack">
              <span className="app-codex-mcp-detail-label">启动命令</span>
              <code className="app-codex-mcp-detail-code">{commandLine(detail)}</code>
            </div>
            {(detail.args ?? []).length > 0 ? (
              <div className="app-codex-mcp-detail-row app-codex-mcp-detail-row--stack">
                <span className="app-codex-mcp-detail-label">参数</span>
                <div className="app-codex-mcp-detail-args">
                  {(detail.args ?? []).map((arg, index) => (
                    <code key={`${arg}-${index}`}>{arg}</code>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="app-codex-mcp-detail-row">
              <span className="app-codex-mcp-detail-label">环境变量</span>
              <span className="app-codex-mcp-detail-value">
                {(detail.envKeys ?? []).length > 0 ? (detail.envKeys ?? []).join("、") : "—"}
                <span className="app-codex-mcp-detail-note">值不在界面展示</span>
              </span>
            </div>
            <div className="app-codex-mcp-detail-row">
              <span className="app-codex-mcp-detail-label">工作目录</span>
              <span className="app-codex-mcp-detail-value">{detail.cwd ?? "—"}</span>
            </div>
            <div className="app-codex-mcp-detail-row">
              <span className="app-codex-mcp-detail-label">超时</span>
              <span className="app-codex-mcp-detail-value">
                启动 {formatSeconds(detail.startupTimeoutSec) ?? "默认"} · 工具 {formatSeconds(detail.toolTimeoutSec) ?? "默认"}
              </span>
            </div>
            <div className="app-codex-mcp-detail-row">
              <span className="app-codex-mcp-detail-label">认证</span>
              <span className="app-codex-mcp-detail-value">{detail.authStatus ?? "—"}</span>
            </div>
            <div className="app-codex-mcp-detail-tip">
              配置在 <code>~/.codex/config.toml</code> 的 <code>[mcp_servers.{detail.name}]</code>；修改后新建 Codex 会话才会重新拉起服务。
            </div>
          </div>
        ) : null}
      </Modal>
    </section>
  );
}
