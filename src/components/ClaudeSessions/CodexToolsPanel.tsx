import { Button, Empty, Select, Spin, Tabs, Tag, message } from "antd";
import { ReloadOutlined, SettingOutlined } from "@ant-design/icons";
import { Suspense, useEffect, useState } from "react";
import type { AuthorPane } from "../../types/viewMode";
import { IconExecutionEngine } from "../icons/IconExecutionEngine";
import { useCodexDefaultSettingsSetting } from "../DefaultConfigPanel/useCodexDefaultSettingsSetting";
import { useModelProfileSwitcher } from "../../hooks/useClaudeModelProfileStore";
import { ClaudeModelTopbarPanelLazy } from "./ClaudeModelTopbarPanel.lazy";
import {
  CODEX_REASONING_EFFORTS, CODEX_REASONING_EFFORT_LABELS,
} from "../../constants/codexReasoningEffort";
import {
  getCachedExecutionEngineDefaultReasoning, loadExecutionEngineReasoningDefaults,
  saveExecutionEngineDefaultReasoning,
} from "../../services/executionEngineReasoningDefaults";
import { listCodexMcpServers, listCodexSkills, type McpServerStatusInfo, type SkillInfo } from "../../services/codexRpc";

interface Props {
  engine: "codex" | "codex-rpc";
  sessionId?: string;
  repositoryPath?: string;
  surfaceActive: boolean;
  onOpenAuthorConfig?: (pane: AuthorPane) => void;
  onClose: () => void;
}

function CodexCommonSettings({ engine, surfaceActive }: Pick<Props, "engine" | "surfaceActive">) {
  const settings = useCodexDefaultSettingsSetting();
  const [effort, setEffort] = useState("default");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!surfaceActive) return;
    let cancelled = false;
    setLoading(true);
    void loadExecutionEngineReasoningDefaults().then(() => {
      if (!cancelled) setEffort(getCachedExecutionEngineDefaultReasoning(engine) ?? "default");
    }).catch(() => { if (!cancelled) message.error("读取推理强度失败"); }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [engine, surfaceActive]);
  const disabled = settings.loading || settings.saving;
  return (
    <div className="app-codex-tools-settings">
      <div className="app-execution-tools-row"><span>运行权限</span>
        <Select size="small" aria-label="Codex 权限预设" value={settings.permissionPreset} disabled={disabled}
          onChange={(value) => { void settings.savePermissionPreset(value).catch(() => undefined); }}
          options={[
            { label: "请求批准", value: "ask" }, { label: "替我审批", value: "auto" },
            { label: "完全访问", value: "full" }, { label: "自定义", value: "custom" },
          ]} />
      </div>
      <div className="app-execution-tools-row"><span>文件访问范围</span>
        <Select size="small" aria-label="Codex 文件访问范围" value={settings.sandboxMode ?? ""} disabled={disabled}
          onChange={(value) => { void settings.saveSandboxMode(value || null).catch(() => undefined); }}
          options={[
            { label: "跟随配置", value: "" }, { label: "只读", value: "read-only" },
            { label: "工作区可写", value: "workspace-write" }, { label: "完全访问", value: "danger-full-access" },
          ]} />
      </div>
      <div className="app-execution-tools-row"><span>操作审批</span>
        <Select size="small" aria-label="Codex 操作审批" value={settings.approvalPolicy ?? ""} disabled={disabled}
          onChange={(value) => { void settings.saveApprovalPolicy(value || null).catch(() => undefined); }}
          options={[
            { label: "跟随配置", value: "" }, { label: "始终询问", value: "untrusted" },
            { label: "风险时询问", value: "on-request" }, { label: "不询问", value: "never" },
          ]} />
      </div>
      <div className="app-execution-tools-row"><span>新会话推理强度</span>
        <Select size="small" aria-label="Codex 新会话推理强度" value={effort} disabled={loading || saving}
          options={CODEX_REASONING_EFFORTS.map((value) => ({ value, label: CODEX_REASONING_EFFORT_LABELS[value] }))}
          onChange={(value) => {
            setSaving(true);
            void saveExecutionEngineDefaultReasoning(engine, value).then(() => setEffort(value))
              .catch(() => message.error("保存推理强度失败")).finally(() => setSaving(false));
          }} />
      </div>
      <p className="app-execution-tools-hint">权限设置用于后续执行；推理强度作为新会话默认值。</p>
    </div>
  );
}

function mcpAuthLabel(item: McpServerStatusInfo | SkillInfo): string | null {
  const status = item.authStatus ?? item.auth_status;
  if (typeof status !== "string") return null;
  const labels: Record<string, string> = {
    notLoggedIn: "未登录", oAuth: "OAuth", bearerToken: "Token", unsupported: "不支持认证",
  };
  return labels[status] ?? status;
}

/** 只读取当前 Codex RPC 会话，不启动 Agent、不回退到 Claude 配置。 */
export function CodexRuntimeTools({ kind, sessionId, repositoryPath, surfaceActive }: {
  kind: "mcp" | "skills";
  sessionId?: string;
  repositoryPath?: string;
  surfaceActive: boolean;
}) {
  const [items, setItems] = useState<Array<McpServerStatusInfo | SkillInfo>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!surfaceActive) return;
    let cancelled = false;
    setItems([]);
    setError("");
    if (!sessionId) { setLoading(false); return; }
    setLoading(true);
    const request = kind === "mcp" ? listCodexMcpServers(sessionId) : listCodexSkills(sessionId, repositoryPath);
    void request.then((data) => { if (!cancelled) setItems(data); }).catch((reason: unknown) => {
      if (cancelled) return;
      const detail = reason instanceof Error ? reason.message : String(reason);
      setError(detail.includes("No active RPC session")
        ? "当前会话尚未启动 Codex，执行一次对话后可刷新查看。"
        : `读取失败：${detail.slice(0, 200)}`);
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [kind, sessionId, repositoryPath, surfaceActive, revision]);
  return (
    <div className="app-codex-tools-runtime">
      <div className="app-codex-tools-toolbar">
        <span>{kind === "mcp" ? "当前会话的 MCP 服务" : "当前目录可用的技能"}</span>
        <Button title={`刷新 Codex ${kind === "mcp" ? "MCP" : "技能"}`} size="small" type="text" icon={<ReloadOutlined />} aria-label={`刷新 Codex ${kind === "mcp" ? "MCP" : "技能"}`}
          disabled={!sessionId || loading} onClick={() => setRevision((value) => value + 1)}>刷新</Button>
      </div>
      {loading ? <div className="app-codex-tools-empty"><Spin size="small" /></div>
        : error ? <p className="app-execution-tools-hint" role="status">{error}</p>
          : !sessionId ? <p className="app-execution-tools-hint">选择一个 Codex 会话后查看。</p>
            : items.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={kind === "mcp" ? "暂无 MCP 服务" : "暂无可用技能"} />
              : <ul className="app-codex-tools-list">{items.map((item, index) => (
                <li key={`${item.name}-${index}`}>
                  <div><strong>{item.name}</strong>
                    {kind === "mcp" && mcpAuthLabel(item) && <Tag>{mcpAuthLabel(item)}</Tag>}
                    {kind === "skills" && typeof item.enabled === "boolean" && <Tag>{item.enabled ? "已启用" : "未启用"}</Tag>}
                  </div>
                  {kind === "skills" && typeof item.path === "string" && <span>{item.path}</span>}
                </li>
              ))}</ul>}
    </div>
  );
}

export function CodexToolsPanel({ engine, sessionId, repositoryPath, surfaceActive, onOpenAuthorConfig, onClose }: Props) {
  const [tab, setTab] = useState("common");
  const { store, setStore, loading } = useModelProfileSwitcher(surfaceActive && tab === "models");
  return (
    <div className="app-execution-tools-panel app-codex-tools-panel">
      <div className="app-execution-tools-header"><IconExecutionEngine engine={engine} /><strong>Codex 配置</strong></div>
      <Tabs size="small" activeKey={tab} onChange={setTab} items={[
        { key: "common", label: "常用", children: <CodexCommonSettings engine={engine} surfaceActive={surfaceActive && tab === "common"} /> },
        { key: "models", label: "模型", children: <Suspense fallback={<Spin size="small" />}>
          <ClaudeModelTopbarPanelLazy store={store} setStore={setStore} loading={loading} preferredEngine="codex" onApplied={onClose} />
        </Suspense> },
        { key: "mcp", label: "MCP", children: <CodexRuntimeTools kind="mcp" sessionId={sessionId} repositoryPath={repositoryPath} surfaceActive={surfaceActive && tab === "mcp"} /> },
        { key: "skills", label: "技能", children: <CodexRuntimeTools kind="skills" sessionId={sessionId} repositoryPath={repositoryPath} surfaceActive={surfaceActive && tab === "skills"} /> },
      ]} />
      {onOpenAuthorConfig && <div className="app-codex-tools-footer"><Button title="执行环境管理" size="small" type="text" icon={<SettingOutlined />}
        onClick={() => onOpenAuthorConfig("engine-registry")}>执行环境管理</Button></div>}
    </div>
  );
}
