import { openGlobalAgent } from "../../../stores/collabGroupNavigationStore";
import { executionEngineDisplayName } from "../../../constants/sessionExecutionEngine";
import { useCallback, useEffect, useState } from "react";
import { Button, Tag } from "antd";
import { PlusOutlined, UploadOutlined } from "@ant-design/icons";
import { agentStatusLabel, DISPATCH_MODE_LABELS, listCollabAgents, onCollabChanged } from "../../../services/collaboration";
import type { CollabAgentSummary } from "../../../types/collaboration";
import { CollabAgentCreateModal } from "./CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "./CollabAgentEditorDrawer";
import { BotBlueprintImportModal } from "./BotBlueprintModal";
import "../collaboration.css";
import { CollabGroupsHubSection } from "../groups/CollabGroupsHubSection";

/** Hub「助手」中的仓库智能体分区：列表、新建、打开配置。 */
export function CollabAgentsHubSection({ presentation = "hub" }: { presentation?: "hub" | "sidebar" }) {
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const load = useCallback(() => {
    void listCollabAgents(showArchived)
      .then(setAgents)
      .catch(() => setAgents([]));
  }, [showArchived]);

  useEffect(() => {
    load();
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void onCollabChanged((requirementId) => {
      if (requirementId == null) load();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [load]);

  return (
    <>
    <section className="cockpit-hub__recents collab-hub-agents" aria-label="智能体模板">
      <div className="collab-hub-agents__head">
        <h2 className="cockpit-hub__section-title">{presentation === "sidebar" ? "智能体" : "智能体"}</h2>
        <span>
          <Button size="small" type="link" onClick={() => setShowArchived((v) => !v)}>
            {showArchived ? "隐藏已归档" : "显示已归档"}
          </Button>
          <Button title="从蓝图导入" size="small" icon={<UploadOutlined />} onClick={() => setImporting(true)} style={{ marginRight: 6 }}>
            导入
          </Button>
          <Button title="创建智能体" size="small" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
            创建
          </Button>
        </span>
      </div>
      {agents.length === 0 ? (
        <p className="collab-hub-agents__empty">
          {presentation === "sidebar" ? "创建智能体并配置共同工作范围。" : "全局智能体无需仓库，可从工作区直接执行或由事件、定时任务唤醒；仓库智能体继续按绑定范围协作。"}
        </p>
      ) : (
        <ul className="cockpit-hub__recent-list">
          {agents.map((a) => {
            const status = agentStatusLabel(a.status);
            return (
              <li key={a.id}>
                <button type="button" className="cockpit-hub__recent-item" onClick={() => a.scope === "global" ? openGlobalAgent(a.id) : setEditingId(a.id)}>
                  <span className="cockpit-hub__recent-title">
                    <span className="collab-hub-agents__dot" style={{ background: a.avatarColor ?? "var(--ant-color-primary, #1677ff)" }} />
                    {a.name}
                    <Tag color={status.tone} style={{ marginInlineStart: 8 }}>
                      {status.label}
                    </Tag>
                  </span>
                  <span className="cockpit-hub__recent-meta">
                    {a.scope === "global" ? "全局 · 独立工作目录" : `${a.bindings.filter((b) => b.status === "active").length} 个仓库`}
                    {" · "}
                    {executionEngineDisplayName(a.engineId)}
                    {" · 默认"}
                    {DISPATCH_MODE_LABELS[a.defaultMode]?.label ?? a.defaultMode}
                    {a.description ? ` · ${a.description}` : ""}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <CollabAgentCreateModal
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(id) => {
          setCreating(false);
          load();
          setEditingId(id);
        }}
      />
      <BotBlueprintImportModal
        open={importing}
        onClose={() => setImporting(false)}
        onImported={(id) => {
          setImporting(false);
          load();
          openGlobalAgent(id);
        }}
      />
      <CollabAgentEditorDrawer
        agentId={editingId}
        open={editingId != null}
        onClose={() => {
          setEditingId(null);
          load();
        }}
        onDuplicated={(id) => {
          load();
          setEditingId(id);
        }}
      />
    </section>
    <CollabGroupsHubSection presentation={presentation} />
    </>
  );
}
