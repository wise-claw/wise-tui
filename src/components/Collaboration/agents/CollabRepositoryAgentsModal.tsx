import { useCallback, useEffect, useMemo, useState } from "react";
import { App as AntApp, Button, Empty, List, Modal, Popconfirm, Select, Space, Tag, Typography } from "antd";
import {
  agentStatusLabel,
  bindCollabAgent,
  formatCollabError,
  ensureRepositoryProject,
  listCollabAgents,
  onCollabChanged,
  unbindCollabAgent,
} from "../../../services/collaboration";
import { listProjects } from "../../../services/projectState";
import { loadRepositories } from "../../../services/repository";
import { closeCollabAgentScope, useCollabAgentScope } from "../../../stores/collabUiStore";
import type { CollabAgentBinding, CollabAgentSummary } from "../../../types/collaboration";
import { CollabAgentCreateModal } from "./CollabAgentCreateModal";
import { CollabAgentEditorDrawer } from "./CollabAgentEditorDrawer";

export interface Row {
  agent: CollabAgentSummary;
  bindings: CollabAgentBinding[];
}

export function repositoryAgentRows(agents: readonly CollabAgentSummary[], scope: { projectId: string | null; repositoryId: number | null }) {
  const repositoryAgents = agents.filter(agent => agent.scope !== "global" && agent.status !== "archived");
  const matches = (binding: CollabAgentBinding) => binding.status === "active" && (scope.projectId == null || binding.projectId === scope.projectId) && (scope.repositoryId == null || binding.repositoryId === scope.repositoryId);
  const rows: Row[] = repositoryAgents.map(agent => ({ agent, bindings: agent.bindings.filter(matches) })).filter(row => row.bindings.length > 0);
  const bindable = repositoryAgents.filter(agent => !rows.some(row => row.agent.id === agent.id));
  return { rows, bindable };
}

/** 仓库 / 工作区设置入口：查看绑定到此处的智能体，绑定已有或新建并绑定。 */
export function CollabRepositoryAgentsModal() {
  const scope = useCollabAgentScope();
  const { message } = AntApp.useApp();
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [pick, setPick] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const [binding, setBinding] = useState(false);
  const presetRepositoryIds = useMemo(
    () => scope?.repositoryId != null ? [scope.repositoryId] : [],
    [scope?.repositoryId],
  );

  useEffect(() => {
    setPick(null);
    setCreating(false);
    setEditingId(null);
    setAgents([]);
  }, [scope]);

  const load = useCallback(() => {
    if (!scope) return;
    void listCollabAgents(false)
      .then(setAgents)
      .catch((e) => message.error(formatCollabError(e)));
  }, [message, scope]);

  useEffect(() => {
    if (!scope) return;
    load();
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void onCollabChanged((id) => {
      if (id == null) load();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [load, scope]);

  if (!scope) return null;

  const { rows, bindable } = repositoryAgentRows(agents, scope);

  const bindExisting = async () => {
    if (!pick || !bindable.some(agent => agent.id === pick) || scope.repositoryId == null || binding) return;
    setBinding(true);
    try {
      let projectId = scope.projectId;
      if (!projectId) {
        const [projects, repositories] = await Promise.all([listProjects(), loadRepositories()]);
        const repository = repositories.find((r) => r.id === scope.repositoryId);
        if (!repository) throw new Error("仓库不存在，请重新打开弹窗");
        projectId = (await ensureRepositoryProject(projects, repository)).projectId;
      }
      await bindCollabAgent({ agentId: pick, projectId, repositoryId: scope.repositoryId });
      window.dispatchEvent(new CustomEvent("wise:repository-agent-added", { detail: scope.repositoryId }));
      setPick(null);
      message.success("已绑定，可在智能体配置中设置职责与覆盖项");
      load();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBinding(false);
    }
  };

  return (
    <>
      <Modal open title={`仓库智能体 · ${scope.title}`} footer={null} width={640} onCancel={closeCollabAgentScope}>
        <Space direction="vertical" style={{ width: "100%" }} size={12}>
          <List
            size="small"
            dataSource={rows}
            locale={{ emptyText: <Empty description="当前仓库尚未添加智能体" /> }}
            renderItem={({ agent, bindings }) => {
              const status = agentStatusLabel(agent.status);
              return (
                <List.Item
                  actions={[
                    <Button key="edit" size="small" type="link" onClick={() => setEditingId(agent.id)}>
                      配置
                    </Button>,
                    ...(scope.repositoryId != null
                      ? bindings.map((b) => (
                          <Popconfirm
                            key={b.id}
                            title="解除绑定？进行中的任务会在下次授权校验时停止"
                            onConfirm={() =>
                              void unbindCollabAgent(b.id)
                                .then(load)
                                .catch((e) => message.error(formatCollabError(e)))
                            }
                          >
                            <Button size="small" type="link" danger>
                              解绑
                            </Button>
                          </Popconfirm>
                        ))
                      : []),
                  ]}
                >
                  <Space direction="vertical" size={2}>
                    <Space size={6}>
                      <Typography.Text strong>{agent.name}</Typography.Text>
                      <Tag color={status.tone}>{status.label}</Tag>
                      {bindings.some((b) => b.isDefault) ? <Tag color="blue">默认</Tag> : null}
                    </Space>
                    <Typography.Text type="secondary">
                      {bindings.map((b) => b.responsibility || b.roleTags.join("、") || "未填写职责").join("；")}
                    </Typography.Text>
                  </Space>
                </List.Item>
              );
            }}
          />
          <Space wrap>
            {scope.repositoryId != null ? (
              <>
                <Select
                  style={{ width: 240 }}
                  placeholder="选择已有仓库智能体"
                  value={pick ?? undefined}
                  showSearch
                  optionFilterProp="label"
                  notFoundContent="暂无可添加的仓库智能体"
                  options={bindable.map((a) => ({ value: a.id, label: a.name }))}
                  onChange={setPick}
                />
                <Button disabled={!pick} loading={binding} onClick={() => void bindExisting()}>
                  添加
                </Button>
              </>
            ) : null}
            <Button type="primary" onClick={() => setCreating(true)}>
              新建仓库智能体
            </Button>
          </Space>
        </Space>
      </Modal>
      <CollabAgentCreateModal
        open={creating}
        presetProjectId={scope.projectId}
        requiredRepositoryId={scope.repositoryId}
        presetRepositoryIds={presetRepositoryIds}
        onClose={() => setCreating(false)}
        onCreated={(id) => {
          setCreating(false);
          load();
          if (scope.repositoryId != null) {
            const repositoryId = scope.repositoryId;
            void listCollabAgents().then(items => {
              if (items.some(agent => agent.id === id && agent.bindings.some(binding => binding.repositoryId === repositoryId && binding.status === "active"))) {
                window.dispatchEvent(new CustomEvent("wise:repository-agent-added", { detail: repositoryId }));
              }
            }).catch(() => {});
          }
          setEditingId(id);
        }}
      />
      <CollabAgentEditorDrawer
        agentId={editingId}
        open={editingId != null}
        onClose={() => {
          setEditingId(null);
          load();
        }}
        onDuplicated={(id) => setEditingId(id)}
      />
    </>
  );
}
