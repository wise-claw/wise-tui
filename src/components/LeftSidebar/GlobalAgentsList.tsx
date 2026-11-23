import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Suspense, useCallback, useEffect, useState } from "react";
import { App as AntApp, Button } from "antd";
import { BulbOutlined, CopyOutlined, PauseCircleOutlined, SettingOutlined, ShareAltOutlined } from "@ant-design/icons";
import { IconAgent } from "../icons/IconAgent";
import { BotBlueprintExportModal } from "../Collaboration/agents/BotBlueprintModal";
import { agentStatusLabel, duplicateCollabAgent, formatCollabError, getCollabAgent, listCollabAgents, listCollabRequirements, onCollabChanged, setCollabAgentStatus } from "../../services/collaboration";
import type { CollabAgentSummary } from "../../types/collaboration";
import { openGlobalAgent, useGroupNavigation } from "../../stores/collabGroupNavigationStore";
import {
  openHarnessEvolutionDrawer,
  useRepoHarnessEvolutionEnabled,
  useRepoPendingReviewCount,
} from "../../stores/harnessEvolutionStore";
import { SidebarMoreMenuDropdown } from "./SidebarMoreMenuDropdown";
import { MoreIcon } from "./SidebarIcons";
import "../Collaboration/groups/repositoryGroups.css";
const Editor = lazyWithRetry(() => import("../Collaboration/agents/CollabAgentEditorDrawer").then(m => ({ default: m.CollabAgentEditorDrawer })));

const globalAgentWorkspacePathCache = new Map<string, string>();

async function resolveGlobalAgentWorkspacePath(agentId: string): Promise<string | null> {
  const cached = globalAgentWorkspacePathCache.get(agentId);
  if (cached) return cached;
  const data = await getCollabAgent(agentId);
  const path = (data.workspacePath ?? data.configPath ?? "").trim();
  if (path) {
    globalAgentWorkspacePathCache.set(agentId, path);
    return path;
  }
  return null;
}

/** Global identities are visible even when this workspace contains no repositories. */
export function useGlobalAgents() {
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [runningAgentIds, setRunningAgentIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const [allAgents, activeReqs] = await Promise.all([
        listCollabAgents(),
        listCollabRequirements(null, false).catch(() => []),
      ]);
      const globalList = allAgents.filter(a => a.scope === "global" && a.status !== "disabled");
      const activeIds = new Set<string>();
      for (const req of activeReqs) {
        if (!req.ownerAgentId || req.controlStatus !== "active") continue;
        if (
          req.counts.activeAttempts > 0 ||
          (req.counts.byState.running ?? 0) > 0 ||
          (req.counts.byState.ready ?? 0) > 0
        ) {
          activeIds.add(req.ownerAgentId);
        }
      }
      setAgents(globalList);
      setRunningAgentIds(activeIds);
      setError(null);
    } catch (e) {
      setError(formatCollabError(e));
    }
  }, []);
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    let timer: number | undefined;
    const scheduleReload = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!disposed) void reload();
      }, 150);
    };
    void reload();
    void onCollabChanged(() => scheduleReload()).then(fn => { if (disposed) fn(); else off = fn; });
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
      off?.();
    };
  }, [reload]);
  return { agents, runningAgentIds, error, reload };
}

function GlobalAgentListItem({
  agent: a,
  active,
  running,
  busy,
  onEdit,
  onDuplicate,
  onExport,
  onDisable,
  onError,
}: {
  agent: CollabAgentSummary;
  active: boolean;
  running: boolean;
  busy: boolean;
  onEdit: () => void;
  onDuplicate: () => void;
  onExport: () => void;
  onDisable: () => void;
  onError: (msg: string) => void;
}) {
  const [workspacePath, setWorkspacePath] = useState<string | null>(
    () => globalAgentWorkspacePathCache.get(a.id) ?? null,
  );
  useEffect(() => {
    let cancelled = false;
    const cached = globalAgentWorkspacePathCache.get(a.id);
    if (cached) {
      setWorkspacePath(cached);
      return;
    }
    void resolveGlobalAgentWorkspacePath(a.id)
      .then((path) => {
        if (!cancelled && path) setWorkspacePath(path);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [a.id]);

  const harnessEvolutionEnabled = useRepoHarnessEvolutionEnabled(workspacePath);
  const harnessPendingReviewCount = useRepoPendingReviewCount(workspacePath);
  const harnessLabelBase = harnessEvolutionEnabled
    ? "✓ Harness 进化 · 已开启"
    : "Harness 进化";
  const harnessLabel =
    harnessPendingReviewCount > 0
      ? `${harnessLabelBase}（+${harnessPendingReviewCount} 待审）`
      : harnessLabelBase;

  const handleOpenHarness = async () => {
    try {
      const path = workspacePath ?? (await resolveGlobalAgentWorkspacePath(a.id));
      if (!path) {
        onError("未找到该全局智能体的工作目录");
        return;
      }
      setWorkspacePath(path);
      openHarnessEvolutionDrawer(path, a.name);
    } catch (err) {
      onError(formatCollabError(err));
    }
  };

  return (
    <li className={`repository-group-member-heading${active ? " global-agents-list__item--active" : ""}`}>
      <button
        type="button"
        className={`repository-group-row${active ? " repository-group-row--active" : ""}`}
        onClick={() => openGlobalAgent(a.id)}
      >
        <IconAgent />
        <span className="repository-group-row__name">{a.name}</span>
        {running ? (
          <span className="repository-group-row__meta global-agents-list__running-meta">
            <span className="global-agents-list__running-dot" aria-hidden />
            运行中
          </span>
        ) : (
          <span className="repository-group-row__meta">{agentStatusLabel(a.status).label}</span>
        )}
      </button>
      <SidebarMoreMenuDropdown
        trigger={["click"]}
        placement="bottomRight"
        disabled={busy}
        items={[
          { key: "settings", label: "配置智能体", icon: <SettingOutlined /> },
          {
            key: "harness-evolution",
            label: harnessLabel,
            icon: <BulbOutlined />,
            className: harnessEvolutionEnabled ? "app-sidebar-more-menu-item--harness-active" : undefined,
          },
          { key: "duplicate", label: "复制智能体", icon: <CopyOutlined /> },
          { key: "export", label: "分享 / 导出蓝图", icon: <ShareAltOutlined /> },
          ...(a.status === "enabled"
            ? [
                { type: "divider" as const },
                { key: "disable", label: "停用智能体", icon: <PauseCircleOutlined />, danger: true },
              ]
            : []),
        ]}
        onMenuClick={({ key, domEvent }) => {
          domEvent?.stopPropagation?.();
          if (key === "settings") onEdit();
          else if (key === "harness-evolution") void handleOpenHarness();
          else if (key === "duplicate") onDuplicate();
          else if (key === "export") onExport();
          else if (key === "disable") onDisable();
        }}
      >
        <button
          type="button"
          className="repository-group-more"
          disabled={busy}
          title="智能体更多操作"
          aria-label={`${a.name}的更多操作`}
          onClick={(event) => event.stopPropagation()}
        >
          <MoreIcon />
        </button>
      </SidebarMoreMenuDropdown>
    </li>
  );
}

export function GlobalAgentsList({ agents, runningAgentIds, error, reload }: ReturnType<typeof useGlobalAgents>) {
  const [editing, setEditing] = useState<string | null>(null);
  const [exporting, setExporting] = useState<{ id: string; name: string } | null>(null);
  const state = useGroupNavigation();
  const { message, modal } = AntApp.useApp();
  const [busy, setBusy] = useState<string | null>(null);
  const mutate = async (id: string, action: () => Promise<void>, success: string) => {
    setBusy(id);
    try { await action(); message.success(success); await reload(); }
    catch (error) { message.error(formatCollabError(error)); throw error; }
    finally { setBusy(null); }
  };
  if (!error && agents.length === 0) return null;
  return <section className="global-agents-list" aria-label="全局智能体">
    {error ? <div role="alert" className="repository-group-error">{error}<Button size="small" onClick={() => void reload()}>重试</Button></div> : <ul className="repository-group-list">{agents.map(a => (
      <GlobalAgentListItem
        key={a.id}
        agent={a}
        active={state.globalAgentId === a.id}
        running={Boolean(runningAgentIds?.has(a.id))}
        busy={busy != null}
        onEdit={() => setEditing(a.id)}
        onDuplicate={() => void mutate(a.id, async () => { const copy = await duplicateCollabAgent(a.id, `${a.name} 副本`); setEditing(copy.id); }, "已复制智能体").catch(() => {})}
        onExport={() => setExporting({ id: a.id, name: a.name })}
        onDisable={() => modal.confirm({ title: `停用「${a.name}」？`, content: "停用后拒绝新派发，执行中的任务在检查点停止。", okText: "停用", cancelText: "取消", okButtonProps: { danger: true }, onOk: () => mutate(a.id, async () => { const current = await getCollabAgent(a.id); await setCollabAgentStatus(a.id, "disable", current.profile.rowVersion); }, "已停用智能体") })}
        onError={(msg) => message.error(msg)}
      />
    ))}</ul>}
    <Suspense fallback={null}>
      {editing && <Editor open agentId={editing} onClose={() => { setEditing(null); void reload(); }} />}
    </Suspense>
    {exporting && (
      <BotBlueprintExportModal
        open
        agentId={exporting.id}
        agentName={exporting.name}
        onClose={() => setExporting(null)}
      />
    )}
  </section>;
}
