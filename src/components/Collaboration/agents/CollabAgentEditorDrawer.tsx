import { AgentAutomationHeader } from "../automation/GlobalAgentAutomations";
import { canonicalExecutionEngineId, executionEngineSelectOptions } from "../../../constants/sessionExecutionEngine";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Checkbox,
  Divider,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { useCollabAgent } from "../../../hooks/useCollabAgent";
import {
  agentStatusLabel,
  APPROVAL_CATEGORY_OPTIONS,
  DEFAULT_APPROVAL_POLICY,
  getCollabAgent,
  duplicateCollabAgent,
  findCollabAgentTemplate,
  formatCollabError,
  isCollabTemplateOutdated,
  getCollabCapabilityMatrix,
  listCollabAgents,
  listCollabResources,
  projectSelectOptions,
  setCollabAgentStatus,
  updateCollabAgent,
} from "../../../services/collaboration";
import { BotBlueprintExportModal } from "./BotBlueprintModal";
import { listMcpServers } from "../../../services/mcp";
import { getA2aServerStatus } from "../../../services/a2a";
import { listProjects } from "../../../services/projectState";
import { loadRepositories, openInFinder } from "../../../services/repository";
import type { ProjectItem, Repository } from "../../../types";
import type {
  CollabAgentConfig,
  CollabAgentSummary,
  CollabCapabilityMatrix,
  CollabMcpBinding,
  CollabResource,
  CollabSkillBinding,
} from "../../../types/collaboration";
import { CollabAgentBindingsPanel } from "./CollabAgentBindingsPanel";
import { CollabAgentEffectiveConfigPanel } from "./CollabAgentEffectiveConfigPanel";
import { CollabAgentMemoryPanel } from "./CollabAgentMemoryPanel";
import { CollabAgentModelSelect } from "./CollabAgentModelSelect";
import { CollabAgentSkillsPanel } from "./CollabAgentSkillsPanel";
import { AgentDraftChatPanel, resolveAgentDraftWorkdir, useAgentDraftCandidates } from "./AgentDraftChatPanel";
import { AgentDraftPreview } from "./AgentDraftPreview";
import {
  agentDraftFromConfig,
  applyAgentDraftPatch,
  applyAgentDraftToConfig,
  type AgentDraftPatch,
} from "../../../services/collaboration/agentDraftChat";
import "../collaboration.css";

interface Props {
  agentId: string | null;
  open: boolean;
  onClose: () => void;
  onDuplicated?: (agentId: string) => void;
}

/**
 * 仓库智能体编辑：概览、绑定仓库、灵魂设定/工作规则、知识/记忆、技能/MCP、运行策略，
 * 以及按仓库查看实际生效配置。
 */
export function CollabAgentEditorDrawer({ agentId, open, onClose, onDuplicated }: Props) {
  const { message } = AntApp.useApp();
  const { data, error, reload } = useCollabAgent(open ? agentId : null);
  const [draft, setDraft] = useState<CollabAgentConfig | null>(null);
  const [meta, setMeta] = useState({ name: "", description: "", defaultOwnerProjectId: "" });
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [matrix, setMatrix] = useState<CollabCapabilityMatrix>({});
  const [resources, setResources] = useState<CollabResource[]>([]);
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [mcpIds, setMcpIds] = useState<string[]>([]);
  const [tab, setTab] = useState("overview");
  const [exportOpen, setExportOpen] = useState(false);
  const [workdir, setWorkdir] = useState<string | null>(null);
  const [a2aBaseUrl, setA2aBaseUrl] = useState<string>("http://127.0.0.1:9321");
  const { candidates: draftCandidates, loading: draftCandidatesLoading } = useAgentDraftCandidates(
    open && tab === "chat",
  );

  const profile = data?.profile ?? null;

  useEffect(() => {
    if (!open) return;
    void listProjects().then(setProjects).catch(() => setProjects([]));
    void loadRepositories().then(setRepositories).catch(() => setRepositories([]));
    void getCollabCapabilityMatrix().then(setMatrix).catch(() => setMatrix({}));
    void listCollabResources(null).then(setResources).catch(() => setResources([]));
    void listCollabAgents(false).then(setAgents).catch(() => setAgents([]));
    void listMcpServers()
      .then((rows) => setMcpIds(rows.filter((r) => r.enabled).flatMap((r) => [r.id, r.name])))
      .catch(() => setMcpIds([]));
    void getA2aServerStatus()
      .then((st) => {
        if (st?.baseUrl) setA2aBaseUrl(st.baseUrl);
      })
      .catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!profile || dirty) return;
    setDraft({ ...profile.draft, engineId: canonicalExecutionEngineId(profile.draft.engineId) });
    setMeta({
      name: profile.name,
      description: profile.description,
      defaultOwnerProjectId: profile.defaultOwnerProjectId ?? "",
    });
  }, [dirty, profile]);

  useEffect(() => {
    setDirty(false);
    setTab("overview");
  }, [agentId]);

  const patchDraft = (patch: Partial<CollabAgentConfig>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    setDirty(true);
  };
  const patchRun = (patch: Partial<CollabAgentConfig["runPolicy"]>) => {
    setDraft((d) => (d ? { ...d, runPolicy: { ...d.runPolicy, ...patch } } : d));
    setDirty(true);
  };

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) message.success(ok);
      await reload();
      return true;
    } catch (e) {
      message.error(formatCollabError(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const latestEdit = useRef({ draft, meta });
  latestEdit.current = { draft, meta };
  const saving = useRef<Promise<boolean> | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => { setSaveError(null); }, [draft, meta]);
  const saveDraft = async (): Promise<boolean> => {
    if (saving.current) await saving.current;
    if (!profile || !latestEdit.current.draft) return false;
    const edit = latestEdit.current;
    const operation = (async () => {
      setBusy("save");
      try {
        const fresh = await getCollabAgent(profile.id);
        await updateCollabAgent({ agentId: profile.id, expectedRowVersion: fresh.profile.rowVersion,
          name: edit.meta.name.trim() || profile.name, description: edit.meta.description,
          defaultOwnerProjectId: edit.meta.defaultOwnerProjectId, draft: edit.draft! });
        if (latestEdit.current.draft === edit.draft && latestEdit.current.meta === edit.meta) setDirty(false);
        setSaveError(null);
        await reload();
        return true;
      } catch (e) { setSaveError(formatCollabError(e)); return false; }
      finally { setBusy(null); saving.current = null; }
    })();
    saving.current = operation;
    return operation;
  };
  useEffect(() => {
    if (!open || !dirty || busy || !draft || !profile || saveError) return;
    const timer = window.setTimeout(() => { void saveDraft(); }, 500);
    return () => window.clearTimeout(timer);
  }, [open, dirty, busy, draft, meta, profile, saveError]);

  const chatDraft = useMemo(
    () =>
      draft
        ? agentDraftFromConfig({
            name: meta.name,
            description: meta.description,
            config: draft,
            scope: draft.scope ?? "global",
          })
        : null,
    [draft, meta.description, meta.name],
  );

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    const repoPath = data?.bindings.find((b) => b.status === "active")?.repositoryId;
    const path = repositories.find((r) => r.id === repoPath)?.path ?? null;
    void resolveAgentDraftWorkdir(path).then((resolved) => {
      if (!disposed) setWorkdir(resolved);
    });
    return () => {
      disposed = true;
    };
  }, [data?.bindings, open, repositories]);

  /** 对话调整直接落到草稿，沿用现有自动保存与版本记录，无需额外确认步骤。 */
  const applyChatPatch = (patch: AgentDraftPatch) => {
    if (!draft || !chatDraft) return;
    const next = applyAgentDraftPatch(chatDraft, patch);
    setDraft(applyAgentDraftToConfig(draft, next, draftCandidates));
    setMeta((m) => ({ ...m, name: next.name, description: next.description }));
    setDirty(true);
  };

  const engineOptions = useMemo(
    () => executionEngineSelectOptions([...Object.keys(matrix), draft?.engineId ?? "claude"]),
    [matrix, draft?.engineId],
  );
  const projectOptions = projectSelectOptions(projects, repositories);
  const otherAgents = agents.filter((a) => a.id !== profile?.id).map((a) => ({ value: a.id, label: a.name }));

  if (!open) return null;
  const status = profile ? agentStatusLabel(profile.status) : null;

  return (
    <Drawer
      open={open}
      onClose={() => { void (async () => { if (dirty && !(await saveDraft())) return; onClose(); })(); }}
      width={920}
      destroyOnClose
      title={
        profile ? (
          <Space size={8} wrap>
            <span>{profile.name}</span>
            {status ? <Tag color={status.tone}>{status.label}</Tag> : null}
            <Typography.Text type="secondary" copyable>{profile.id}</Typography.Text>
            {busy === "save" ? <Tag>正在同步</Tag> : null}
          </Space>
        ) : (
          "智能体"
        )
      }
      extra={
        profile ? (
          <Space size={6} wrap>
            {profile.status === "enabled" ? (
              <Popconfirm
                title="停用后拒绝新派发，执行中的任务在检查点停止"
                onConfirm={() =>
                  void run("status", () => setCollabAgentStatus(profile.id, "disable", profile.rowVersion), "已停用")
                }
              >
                <Button size="small" danger loading={busy === "status"}>
                  停用
                </Button>
              </Popconfirm>
            ) : profile.status !== "archived" ? (
              <Button
                size="small"
                loading={busy === "status"}
                onClick={() =>
                  void run("status", () => setCollabAgentStatus(profile.id, "enable", profile.rowVersion), "已启用")
                }
              >
                启用
              </Button>
            ) : null}
            <Button
              size="small"
              loading={busy === "dup"}
              onClick={() =>
                void run("dup", async () => {
                  const copy = await duplicateCollabAgent(profile.id, `${profile.name} 副本`);
                  onDuplicated?.(copy.id);
                }, "已复制智能体")
              }
            >
              复制
            </Button>
            <Button size="small" onClick={() => setExportOpen(true)}>
              导出蓝图
            </Button>
            {profile.status !== "enabled" && profile.status !== "archived" ? (
              <Popconfirm
                title="归档后不再出现在接收者中；历史需求仍显示原身份"
                onConfirm={() =>
                  void run("status", () => setCollabAgentStatus(profile.id, "archive", profile.rowVersion), "已归档")
                }
              >
                <Button size="small">归档</Button>
              </Popconfirm>
            ) : null}
          </Space>
        ) : null
      }
    >
      {profile && <AgentAutomationHeader agentId={profile.id} />}
      {saveError && <Alert type="error" message={saveError} action={<Button onClick={() => { setSaveError(null); void saveDraft(); }}>重试同步</Button>} />}
      {error ? <Alert type="error" showIcon message={formatCollabError(error)} style={{ marginBottom: 12 }} /> : null}
      {!profile || !draft ? (
        <Empty description="加载中…" />
      ) : (
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: "overview",
              label: "概览",
              children: (
                <Form layout="vertical" size="small">
                  {data?.configPath && <Typography.Paragraph type="secondary" copyable={{ text: data.configPath }}>配置目录：<Typography.Link title="在文件管理器中打开" onClick={() => { void openInFinder(data.configPath!).catch(e => message.error(formatCollabError(e))); }}>{data.configPath}</Typography.Link></Typography.Paragraph>}
                  {isCollabTemplateOutdated(draft) ? (
                    <Alert
                      type="info"
                      showIcon
                      style={{ marginBottom: 12 }}
                      message={`创建时使用的模板「${findCollabAgentTemplate(draft.templateId)?.label ?? draft.templateId}」已更新`}
                      description="已有智能体不会被自动覆盖；如需采纳，请在灵魂设定 / 工作规则中手动对照修改。"
                    />
                  ) : null}
                  <Form.Item label="名称" required>
                    <Input
                      value={meta.name}
                      maxLength={60}
                      onChange={(e) => {
                        setMeta((m) => ({ ...m, name: e.target.value }));
                        setDirty(true);
                      }}
                    />
                  </Form.Item>
                  <Form.Item label="工作范围" extra="全局智能体在独立工作目录运行，可由事件和定时任务唤醒。">
                    <Select aria-label="工作范围" value={draft.scope ?? "repository"} options={[
                      { value: "global", label: "全局 · 无需仓库" }, { value: "repository", label: "仓库协作" },
                    ]} onChange={(scope: "global" | "repository") => patchDraft({ scope })} />
                  </Form.Item>
                  <Form.Item label="职责说明">
                    <Input.TextArea
                      autoSize={{ minRows: 2, maxRows: 5 }}
                      value={meta.description}
                      onChange={(e) => {
                        setMeta((m) => ({ ...m, description: e.target.value }));
                        setDirty(true);
                      }}
                    />
                  </Form.Item>
                  <Space size={12} wrap>
                    <Form.Item label="默认主责项目">
                      <Select
                        style={{ width: 220 }}
                        allowClear
                        value={meta.defaultOwnerProjectId || undefined}
                        options={projectOptions}
                        onChange={(v?: string) => {
                          setMeta((m) => ({ ...m, defaultOwnerProjectId: v ?? "" }));
                          setDirty(true);
                        }}
                      />
                    </Form.Item>
                    <Form.Item label="执行环境">
                      <Select
                        aria-label="执行环境"
                        style={{ width: 160 }}
                        value={draft.engineId}
                        options={engineOptions.length ? engineOptions : [{ value: "claude", label: "claude" }]}
                        onChange={(v: string) => {
                          const cap = matrix[canonicalExecutionEngineId(v)];
                          const supportsStrict =
                            cap != null &&
                            cap.independentInstructions === "verified" &&
                            cap.memoryIsolation === "verified" &&
                            cap.mcpRestriction === "verified";
                          if (!supportsStrict && draft.runPolicy.isolation === "strict") {
                            patchDraft({
                              engineId: v,
                              model: null,
                              runPolicy: { ...draft.runPolicy, isolation: "best_effort" },
                            });
                            message.info("所选引擎不支持严格隔离，已自动切换为「尽力隔离」以确保正常调度执行");
                          } else {
                            patchDraft({ engineId: v, model: null });
                          }
                        }}
                      />
                    </Form.Item>
                    <Form.Item label="模型（留空跟随默认）">
                      <CollabAgentModelSelect
                        engine={draft.engineId}
                        repositoryPath={repositories.find((r) => r.id === data?.bindings.find((b) => b.status === "active")?.repositoryId)?.path}
                        value={draft.model}
                        onChange={(model) => patchDraft({ model })}
                      />
                    </Form.Item>
                  </Space>
                  {(() => {
                    const cap = matrix[canonicalExecutionEngineId(draft.engineId)];
                    const supportsStrict =
                      cap != null &&
                      cap.independentInstructions === "verified" &&
                      cap.memoryIsolation === "verified" &&
                      cap.mcpRestriction === "verified";
                    if (!Object.keys(matrix).length || supportsStrict || draft.runPolicy.isolation !== "strict") {
                      return null;
                    }
                    return (
                      <Alert
                        type="warning"
                        showIcon
                        style={{ marginBottom: 12 }}
                        message="当前引擎在「严格隔离」下会被调度器阻塞，无法启动会话"
                        description="请将配置隔离切换为「尽力隔离」，或改用已登录的 Claude Code / Codex（codex-rpc）。"
                        action={
                          <Button
                            size="small"
                            type="primary"
                            onClick={() => patchRun({ isolation: "best_effort" })}
                          >
                            切换为尽力隔离
                          </Button>
                        }
                      />
                    );
                  })()}
                  <Divider style={{ margin: "12px 0" }} />
                  <Form.Item
                    label="A2A 全局联通端点"
                    extra="启用后自动加入 Wise 全局 A2A 智能体网络，支持跨仓库、跨工作区及外部 A2A 框架标准发现与调用。"
                  >
                    <Space direction="vertical" size={4} style={{ width: "100%" }}>
                      <Typography.Text
                        style={{ fontSize: 12 }}
                        copyable={{ text: `${a2aBaseUrl}/a2a/agents/${profile.id}/.well-known/agent-card.json` }}
                      >
                        Agent Card：<code>{`${a2aBaseUrl}/a2a/agents/${profile.id}/.well-known/agent-card.json`}</code>
                      </Typography.Text>
                      <Typography.Text
                        style={{ fontSize: 12 }}
                        copyable={{ text: `${a2aBaseUrl}/a2a/agents/${profile.id}` }}
                      >
                        JSON-RPC：<code>{`${a2aBaseUrl}/a2a/agents/${profile.id}`}</code>
                      </Typography.Text>
                    </Space>
                  </Form.Item>
                </Form>
              ),
            },
            {
              key: "chat",
              label: "对话调整",
              children: chatDraft ? (
                <div className="agent-editor-chat">
                  <AgentDraftChatPanel
                    draft={chatDraft}
                    candidates={draftCandidates}
                    sourcesLoading={draftCandidatesLoading}
                    workdir={workdir}
                    onApply={applyChatPatch}
                    intro="用一句话改配置：名称、职责、执行环境、技能、MCP、记忆与运行策略都可以直接说，改动会实时写回并自动保存。"
                    suggestions={[
                      "并发上限改成 3，改成机器验收",
                      "生成一份工作规则，强调先验证再交付",
                      "接入 Jira，订阅接口规范",
                    ]}
                    placeholder="例如：把职责改成负责交付验收，取消自动沉淀经验"
                  />
                  <AgentDraftPreview
                    draft={chatDraft}
                    candidates={draftCandidates}
                    footer="改动会自动保存；需要回到改动前，点上方「撤销上一轮」。"
                  />
                </div>
              ) : null,
            },
            {
              key: "bindings",
              label: `工作范围（${(data?.bindings.filter((b) => b.status === "active").length ?? 0) + (data?.groupScopes?.length ?? 0)}）`,
              children: (
                <CollabAgentBindingsPanel
                  agentId={profile.id}
                  bindings={data?.bindings ?? []}
                  groupScopes={data?.groupScopes ?? []}
                  projects={projects}
                  repositories={repositories}
                  onChanged={reload}
                />
              ),
            },
            {
              key: "soul",
              label: "灵魂设定 / 工作规则",
              children: (
                <Form layout="vertical" size="small">
                  <Form.Item label="SOUL.md（身份、原则、沟通方式）" extra="仅属于该智能体，不写入仓库。">
                    <Input.TextArea
                      autoSize={{ minRows: 6, maxRows: 18 }}
                      value={draft.soulMd}
                      onChange={(e) => patchDraft({ soulMd: e.target.value })}
                    />
                  </Form.Item>
                  <Form.Item
                    label="智能体 AGENTS.md（工作规则）"
                    extra="与仓库原有 AGENTS.md / CLAUDE.md 同时生效，冲突时以仓库规则和接口契约为准；不会覆盖仓库文件。"
                  >
                    <Input.TextArea
                      autoSize={{ minRows: 6, maxRows: 18 }}
                      value={draft.agentsMd}
                      onChange={(e) => patchDraft({ agentsMd: e.target.value })}
                    />
                  </Form.Item>
                </Form>
              ),
            },
            {
              key: "knowledge",
              label: "知识 / 记忆",
              children: (
                <>
                  <div className="collab-section-title">订阅知识</div>
                  <Select
                    mode="multiple"
                    style={{ width: "100%" }}
                    placeholder="选择共享知识资源（在“共享知识”中维护）"
                    value={draft.knowledgeRefs.map((k) => k.resourceId)}
                    options={resources.map((r) => ({ value: r.id, label: `${r.title} · v${r.latestVersion}` }))}
                    onChange={(ids: string[]) =>
                      patchDraft({
                        knowledgeRefs: ids.map(
                          (id) =>
                            draft.knowledgeRefs.find((k) => k.resourceId === id) ?? {
                              resourceId: id,
                              pinnedVersion: null,
                              label: resources.find((r) => r.id === id)?.title ?? id,
                            },
                        ),
                      })
                    }
                  />
                  {draft.knowledgeRefs.map((k) => (
                    <div key={k.resourceId} className="collab-card__line" style={{ marginTop: 6 }}>
                      <Typography.Text>{k.label}</Typography.Text>
                      <span>固定版本</span>
                      <InputNumber
                        size="small"
                        min={1}
                        placeholder="最新"
                        value={k.pinnedVersion ?? undefined}
                        onChange={(v) =>
                          patchDraft({
                            knowledgeRefs: draft.knowledgeRefs.map((x) =>
                              x.resourceId === k.resourceId ? { ...x, pinnedVersion: typeof v === "number" ? v : null } : x,
                            ),
                          })
                        }
                      />
                    </div>
                  ))}
                  <div className="collab-section-title">记忆策略</div>
                  <Space size={16} wrap>
                    <span>
                      启用记忆 <Switch size="small" checked={draft.memoryPolicy.enabled} onChange={(v) => patchDraft({ memoryPolicy: { ...draft.memoryPolicy, enabled: v } })} />
                    </span>
                    <span>
                      验证通过后自动沉淀{" "}
                      <Switch
                        size="small"
                        checked={draft.memoryPolicy.autoSaveVerified}
                        onChange={(v) => patchDraft({ memoryPolicy: { ...draft.memoryPolicy, autoSaveVerified: v } })}
                      />
                    </span>
                    <span>
                      每次最多注入{" "}
                      <InputNumber
                        size="small"
                        min={0}
                        max={50}
                        value={draft.memoryPolicy.maxItems}
                        onChange={(v) => patchDraft({ memoryPolicy: { ...draft.memoryPolicy, maxItems: Number(v ?? 0) } })}
                      />{" "}
                      条
                    </span>
                  </Space>
                  <CollabAgentMemoryPanel agentId={profile.id} projects={projects} repositories={repositories} />
                </>
              ),
            },
            {
              key: "skills",
              label: "技能 / MCP",
              children: (
                <CollabAgentSkillsPanel
                  skills={draft.skillBindings}
                  mcps={draft.mcpBindings}
                  repositories={repositories}
                  onSkillsChange={(skillBindings: CollabSkillBinding[]) => patchDraft({ skillBindings })}
                  onMcpsChange={(mcpBindings: CollabMcpBinding[]) => patchDraft({ mcpBindings })}
                />
              ),
            },
            {
              key: "policy",
              label: "运行策略",
              children: (
                <Form layout="vertical" size="small">
                  <Space size={16} wrap>
                    <Form.Item label="默认输入模式">
                      <Select
                        style={{ width: 140 }}
                        value={draft.runPolicy.defaultMode}
                        options={[
                          { value: "execute", label: "执行需求" },
                          { value: "plan", label: "先规划" },
                          { value: "discuss", label: "讨论" },
                        ]}
                        onChange={(v) => patchRun({ defaultMode: v })}
                      />
                    </Form.Item>
                    <Form.Item label="单需求并发上限">
                      <InputNumber min={1} max={8} value={draft.runPolicy.maxConcurrentAttempts} onChange={(v) => patchRun({ maxConcurrentAttempts: Number(v ?? 1) })} />
                    </Form.Item>
                    <Form.Item label="每任务执行次数预算">
                      <InputNumber min={1} max={20} value={draft.runPolicy.executionAttemptBudget} onChange={(v) => patchRun({ executionAttemptBudget: Number(v ?? 1) })} />
                    </Form.Item>
                    <Form.Item label="修正轮次预算">
                      <InputNumber min={1} max={20} value={draft.runPolicy.repairRoundBudget} onChange={(v) => patchRun({ repairRoundBudget: Number(v ?? 1) })} />
                    </Form.Item>
                    <Form.Item label="需求时长预算（分钟，留空不限）">
                      <InputNumber
                        min={1}
                        value={draft.runPolicy.budgetMs ? Math.round(draft.runPolicy.budgetMs / 60000) : undefined}
                        onChange={(v) => patchRun({ budgetMs: typeof v === "number" ? v * 60000 : null })}
                      />
                    </Form.Item>
                  </Space>
                  <Space size={16} wrap>
                    <Form.Item label="配置隔离" extra="严格：执行环境无法证明隔离时阻塞执行；尽力：降级并提示。">
                      <Select
                        style={{ width: 160 }}
                        value={draft.runPolicy.isolation}
                        options={[
                          { value: "strict", label: "严格隔离" },
                          { value: "best_effort", label: "尽力隔离" },
                        ]}
                        onChange={(v) => patchRun({ isolation: v })}
                      />
                    </Form.Item>
                    <Form.Item label="验收方式">
                      <Select
                        style={{ width: 160 }}
                        value={draft.runPolicy.acceptancePolicy}
                        options={[
                          { value: "manual", label: "人工验收" },
                          { value: "machine", label: "机器证据自动验收" },
                        ]}
                        onChange={(v) => patchRun({ acceptancePolicy: v })}
                      />
                    </Form.Item>
                  </Space>
                  <Form.Item label="可委派的专业执行者" extra="委派默认一层；专业智能体只能在获准任务范围工作，不能再转派整条需求。">
                    <Select
                      mode="multiple"
                      value={draft.delegationPolicy.allowedExecutorAgentIds}
                      options={otherAgents}
                      onChange={(ids: string[]) => patchDraft({ delegationPolicy: { allowedExecutorAgentIds: ids } })}
                    />
                  </Form.Item>
                  <Divider style={{ margin: "14px 0" }} />
                  <Form.Item label="安全边界与人工审批模式" extra="遇到高风险动作时暂停并提交审批单，经你确认后继续执行。">
                    <Segmented
                      size="small"
                      value={draft.approvalPolicy?.mode ?? DEFAULT_APPROVAL_POLICY.mode}
                      options={[
                        { value: "balanced", label: "平衡（推荐）" },
                        { value: "strict", label: "严格审批" },
                        { value: "autonomous", label: "自主模式" },
                      ]}
                      onChange={(mode) => {
                        const m = mode as "balanced" | "strict" | "autonomous";
                        const categories =
                          m === "strict"
                            ? APPROVAL_CATEGORY_OPTIONS.map((c) => c.value)
                            : m === "autonomous"
                              ? []
                              : DEFAULT_APPROVAL_POLICY.requireApprovalCategories;
                        patchDraft({
                          approvalPolicy: {
                            ...(draft.approvalPolicy ?? DEFAULT_APPROVAL_POLICY),
                            mode: m,
                            requireApprovalCategories: categories,
                          },
                        });
                      }}
                    />
                  </Form.Item>
                  <Form.Item label="需要人工审批的敏感动作">
                    <Checkbox.Group
                      value={draft.approvalPolicy?.requireApprovalCategories ?? DEFAULT_APPROVAL_POLICY.requireApprovalCategories}
                      options={APPROVAL_CATEGORY_OPTIONS.map((c) => ({ label: c.label, value: c.value }))}
                      onChange={(vals) =>
                        patchDraft({
                          approvalPolicy: {
                            ...(draft.approvalPolicy ?? DEFAULT_APPROVAL_POLICY),
                            requireApprovalCategories: vals as string[],
                          },
                        })
                      }
                    />
                  </Form.Item>
                  <Form.Item label="自定义安全红线">
                    <Input.TextArea
                      rows={2}
                      placeholder="例如：绝不向外部发送未审阅的邮件或消息"
                      value={draft.approvalPolicy?.customGuardrails ?? ""}
                      onChange={(e) =>
                        patchDraft({
                          approvalPolicy: {
                            ...(draft.approvalPolicy ?? DEFAULT_APPROVAL_POLICY),
                            customGuardrails: e.target.value,
                          },
                        })
                      }
                    />
                  </Form.Item>
                </Form>
              ),
            },
            {
              key: "effective",
              label: "实际生效配置",
              children: (
                <CollabAgentEffectiveConfigPanel
                  global={data?.activeRevision?.config.scope === "global"}
                  agentId={profile.id}
                  bindings={(data?.bindings ?? []).filter((b) => b.status === "active")}
                  groupScopes={data?.groupScopes ?? []}
                  projects={projects}
                  repositories={repositories}
                  knownMcpServerIds={mcpIds}
                  activeRevision={profile.activeRevision}
                />
              ),
            },
          ]}
        />
      )}
      {profile && (
        <BotBlueprintExportModal
          open={exportOpen}
          agentId={profile.id}
          agentName={profile.name}
          onClose={() => setExportOpen(false)}
        />
      )}
    </Drawer>
  );
}
