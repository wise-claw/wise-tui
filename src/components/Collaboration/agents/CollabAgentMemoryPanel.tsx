import { useCallback, useEffect, useMemo, useState } from "react";
import { App as AntApp, Button, Empty, Input, List, Modal, Popconfirm, Segmented, Select, Space, Switch, Tag, Tooltip, Typography } from "antd";
import { CopyOutlined, PlusOutlined, SearchOutlined } from "@ant-design/icons";
import {
  addCollabMemory,
  clearCollabMemories,
  deleteCollabMemory,
  formatCollabError,
  listCollabMemories,
  listCollabMemoryRevisions,
  onCollabChanged,
  updateCollabMemory,
  repositoryWorkspaceLabel,
} from "../../../services/collaboration";
import type { ProjectItem, Repository } from "../../../types";
import type { CollabMemoryItem } from "../../../types/collaboration";

interface Props {
  agentId: string;
  projects: ProjectItem[];
  repositories: Repository[];
}

const SCOPE_LABEL: Record<CollabMemoryItem["scope"], string> = {
  agent: "智能体",
  repository: "仓库",
  requirement: "需求",
};
const TRUST_LABEL: Record<CollabMemoryItem["trust"], { label: string; color: string }> = {
  verified: { label: "已验证", color: "success" },
  candidate: { label: "候选", color: "warning" },
  user: { label: "用户添加", color: "blue" },
};

const MEMORY_QUICK_TEMPLATES = [
  { label: "输出偏好", content: "输出偏好：结论先行、条理清晰、使用中文回复，避免冗长铺垫。" },
  { label: "项目约定", content: "项目约定：所有修改完成后需运行类型检查，并在汇报中附上涉及的文件路径。" },
  { label: "安全边界", content: "安全红线：涉及对外发送通知、删除数据或修改生产配置前，必须先征求确认。" },
];

/** 智能体私有记忆：来源、范围、版本、有效状态；支持搜索筛选、模板录入、修订、复制、删除与查看修订历史。 */
export function CollabAgentMemoryPanel({ agentId, projects, repositories }: Props) {
  const { message } = AntApp.useApp();
  const [items, setItems] = useState<CollabMemoryItem[]>([]);
  const [showDeleted, setShowDeleted] = useState(false);
  const [query, setQuery] = useState("");
  const [trustFilter, setTrustFilter] = useState<"all" | CollabMemoryItem["trust"]>("all");
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<{
    id: string | null;
    content: string;
    scope: CollabMemoryItem["scope"];
    repositoryId: number | null;
    projectId: string | null;
    revision: number;
  } | null>(null);
  const [history, setHistory] = useState<{ id: string; rows: Record<string, unknown>[] } | null>(null);

  const load = useCallback(() => {
    void listCollabMemories(agentId, showDeleted)
      .then(setItems)
      .catch((e) => message.error(formatCollabError(e)));
  }, [agentId, message, showDeleted]);

  useEffect(() => {
    load();
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void onCollabChanged(() => load()).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [load]);

  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (trustFilter !== "all" && item.trust !== trustFilter) return false;
      if (q && !item.content.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [items, query, trustFilter]);

  const openAddModal = () =>
    setEditing({
      id: null,
      content: "",
      scope: "agent",
      repositoryId: null,
      projectId: projects[0]?.id ?? null,
      revision: 0,
    });

  const save = async () => {
    if (!editing || !editing.content.trim() || saving) return;
    setSaving(true);
    try {
      if (editing.id) {
        await updateCollabMemory({
          memoryId: editing.id,
          expectedRevision: editing.revision,
          content: editing.content.trim(),
        });
        message.success("已更新记忆条目");
      } else {
        await addCollabMemory({
          agentId,
          scope: editing.scope,
          content: editing.content.trim(),
          repositoryId: editing.scope === "repository" ? editing.repositoryId : null,
          projectId: editing.projectId,
        });
        message.success("已添加到长期记忆");
      }
      setEditing(null);
      load();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSaving(false);
    }
  };

  const repoName = (id: number | null) =>
    id == null ? "" : (repositories.find((r) => r.id === id)?.name ?? `#${id}`);

  return (
    <>
      <div
        className="collab-section-title"
        style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}
      >
        <span>记忆条目（{items.length}）</span>
        <Space size={6} wrap>
          <span style={{ fontWeight: 400, fontSize: 12 }}>
            已删除 <Switch size="small" checked={showDeleted} onChange={setShowDeleted} />
          </span>
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={openAddModal}>
            添加记忆
          </Button>
          {items.length > 0 && (
            <Popconfirm
              title="清空该智能体全部记忆？（保留修订历史）"
              okText="清空"
              cancelText="取消"
              onConfirm={async () => {
                try {
                  const n = await clearCollabMemories(agentId);
                  message.success(`已清空 ${n} 条`);
                  load();
                } catch (e) {
                  message.error(formatCollabError(e));
                }
              }}
            >
              <Button size="small" danger>
                清空
              </Button>
            </Popconfirm>
          )}
        </Space>
      </div>

      {items.length > 0 && (
        <Space direction="vertical" size={6} style={{ width: "100%", marginBottom: 10 }}>
          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索长期记忆内容…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Segmented
            size="small"
            block
            value={trustFilter}
            onChange={(v) => setTrustFilter(v as typeof trustFilter)}
            options={[
              { value: "all", label: `全部 (${items.length})` },
              { value: "verified", label: "已验证" },
              { value: "user", label: "用户添加" },
              { value: "candidate", label: "候选" },
            ]}
          />
        </Space>
      )}

      {visibleItems.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            items.length === 0
              ? "暂无记忆。记录你的偏好、规范与长期上下文，后续对话会自动生效。"
              : "没有匹配的记忆条目"
          }
        >
          {items.length === 0 && (
            <Button size="small" type="primary" icon={<PlusOutlined />} onClick={openAddModal}>
              添加第一条记忆
            </Button>
          )}
        </Empty>
      ) : (
        <List
          size="small"
          dataSource={visibleItems}
          renderItem={(m) => (
            <List.Item
              actions={
                m.deletedAt
                  ? [<Tag key="d">已删除</Tag>]
                  : [
                      <Tooltip key="c" title="复制记忆内容">
                        <Button
                          size="small"
                          type="text"
                          icon={<CopyOutlined />}
                          aria-label="复制记忆内容"
                          onClick={() =>
                            void navigator.clipboard
                              ?.writeText(m.content)
                              .then(() => message.success("已复制记忆内容"))
                              .catch(() => message.error("复制失败"))
                          }
                        />
                      </Tooltip>,
                      <Button
                        key="e"
                        size="small"
                        type="link"
                        onClick={() =>
                          setEditing({
                            id: m.id,
                            content: m.content,
                            scope: m.scope,
                            repositoryId: m.repositoryId,
                            projectId: m.projectId,
                            revision: m.revision,
                          })
                        }
                      >
                        修订
                      </Button>,
                      <Button
                        key="h"
                        size="small"
                        type="link"
                        onClick={() =>
                          void listCollabMemoryRevisions(m.id)
                            .then((rows) => setHistory({ id: m.id, rows }))
                            .catch((e) => message.error(formatCollabError(e)))
                        }
                      >
                        历史
                      </Button>,
                      ...(m.trust === "candidate"
                        ? [
                            <Button
                              key="v"
                              size="small"
                              type="link"
                              onClick={() =>
                                void updateCollabMemory({ memoryId: m.id, expectedRevision: m.revision, trust: "verified" })
                                  .then(() => {
                                    message.success("已标记为已验证记忆");
                                    load();
                                  })
                                  .catch((e) => message.error(formatCollabError(e)))
                              }
                            >
                              验证
                            </Button>,
                          ]
                        : []),
                      <Popconfirm key="x" title="删除这条记忆？" onConfirm={() => void deleteCollabMemory(m.id).then(load)}>
                        <Button size="small" type="link" danger>
                          删除
                        </Button>
                      </Popconfirm>,
                    ]
              }
            >
              <Space direction="vertical" size={2} style={{ minWidth: 0 }}>
                <Space size={4} wrap>
                  <Tag>{SCOPE_LABEL[m.scope]}</Tag>
                  {m.scope === "repository" ? <Tag>{repoName(m.repositoryId)}</Tag> : null}
                  <Tag color={TRUST_LABEL[m.trust].color}>{TRUST_LABEL[m.trust].label}</Tag>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    v{m.revision}
                  </Typography.Text>
                  {m.expiresAt ? (
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      有效期至 {new Date(m.expiresAt).toLocaleDateString()}
                    </Typography.Text>
                  ) : null}
                  {m.sourceAttemptId ? (
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      来源 {m.sourceAttemptId.slice(0, 12)}
                    </Typography.Text>
                  ) : null}
                </Space>
                <Typography.Paragraph style={{ margin: 0, whiteSpace: "pre-wrap" }} ellipsis={{ rows: 3, expandable: true }}>
                  {m.content}
                </Typography.Paragraph>
              </Space>
            </List.Item>
          )}
        />
      )}

      <Modal
        open={editing != null}
        title={editing?.id ? "修订记忆" : "添加长期记忆"}
        onCancel={() => setEditing(null)}
        onOk={() => void save()}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        okButtonProps={{ disabled: !editing?.content.trim() }}
        destroyOnClose
      >
        {editing ? (
          <Space direction="vertical" size={10} style={{ width: "100%" }}>
            {!editing.id ? (
              <>
                <Space wrap>
                  <Select
                    style={{ width: 140 }}
                    value={editing.scope}
                    options={[
                      { value: "agent", label: "智能体范围" },
                      { value: "repository", label: "仓库范围" },
                    ]}
                    onChange={(v) => setEditing({ ...editing, scope: v })}
                  />
                  {editing.scope === "repository" ? (
                    <Select
                      style={{ width: 220 }}
                      placeholder="选择关联仓库"
                      value={editing.repositoryId ?? undefined}
                      options={repositories.map((r) => ({ value: r.id, label: repositoryWorkspaceLabel(r) }))}
                      onChange={(v: number) => setEditing({ ...editing, repositoryId: v })}
                    />
                  ) : null}
                </Space>
                <Space size={4} wrap>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    快捷模板：
                  </Typography.Text>
                  {MEMORY_QUICK_TEMPLATES.map((tpl) => (
                    <Tag
                      key={tpl.label}
                      style={{ cursor: "pointer", marginInlineEnd: 0 }}
                      onClick={() => setEditing({ ...editing, content: tpl.content })}
                    >
                      {tpl.label}
                    </Tag>
                  ))}
                </Space>
              </>
            ) : null}
            <Input.TextArea
              autoFocus
              showCount
              maxLength={4000}
              autoSize={{ minRows: 4, maxRows: 12 }}
              placeholder="例如：输出周报时先给 3 条核心结论，再附详细数据与风险项…（按 ⌘/Ctrl + Enter 保存）"
              value={editing.content}
              onChange={(e) => setEditing({ ...editing, content: e.target.value })}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void save();
                }
              }}
            />
          </Space>
        ) : null}
      </Modal>
      <Modal open={history != null} title="修订历史" footer={null} onCancel={() => setHistory(null)} width={640}>
        <List
          size="small"
          dataSource={history?.rows ?? []}
          renderItem={(r) => (
            <List.Item>
              <Space direction="vertical" size={0}>
                <Typography.Text type="secondary">
                  v{String(r.revision ?? "")} · {typeof r.createdAt === "number" ? new Date(r.createdAt).toLocaleString() : ""}
                  {typeof r.changeKind === "string" ? ` · ${r.changeKind}` : ""}
                </Typography.Text>
                <Typography.Text>{typeof r.content === "string" ? r.content : ""}</Typography.Text>
              </Space>
            </List.Item>
          )}
        />
      </Modal>
    </>
  );
}
