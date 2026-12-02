import { canonicalExecutionEngineId, executionEngineSelectOptions } from "../../../constants/sessionExecutionEngine";
import { useEffect, useMemo, useState } from "react";
import {
  App as AntApp,
  Button,
  Checkbox,
  Form,
  Input,
  InputNumber,
  Modal,
  Segmented,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { UploadOutlined } from "@ant-design/icons";
import { listAssistants } from "../../../services/assistants";
import {
  bindCollabAgent,
  BOT_TEMPLATE_CATEGORIES,
  buildCollabAgentInitialConfig,
  createCollabAgent,
  DEFAULT_APPROVAL_POLICY,
  ensureRepositoryProject,
  filterGlobalBotTemplates,
  formatCollabError,
  getCollabCapabilityMatrix,
  listCollabResources,
  listCollabAgents,
  repositorySelectOptions,
  repositoryWorkspaceLabel,
  setCollabAgentStatus,
  updateBotRosterPrefs,
  type BotTemplateCategory,
  type GlobalBotTemplate,
} from "../../../services/collaboration";
import { saveAgentAutomation } from "../../../services/collaboration/agentAutomations";
import { BotBlueprintImportModal } from "./BotBlueprintModal";
import { listProjects } from "../../../services/projectState";
import { loadRepositories } from "../../../services/repository";
import type { ProjectItem, Repository } from "../../../types";
import type {
  CollabAgentConfig,
  CollabEngineCapabilities,
  CollabResource,
  CollabAgentSummary,
} from "../../../types/collaboration";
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
import "./CollabAgentCreateModal.css";
import type { AssistantEntry } from "../../../types/assistant";

interface Props {
  open: boolean;
  onClose: () => void;
  onCreated: (agentId: string) => void;
  /** 从仓库 / 项目设置进入时预选。 */
  defaultScope?: "global" | "repository";
  /** 从仓库入口创建时必须绑定该仓库。 */
  requiredRepositoryId?: number | null;
  presetProjectId?: string | null;
  presetRepositoryIds?: number[];
  zIndex?: number;
}

interface FormState {
  name: string;
  description: string;
  avatarColor: string | null;
  assistantId: string | null;
  engineId: string;
  repositoryIds: number[];
}

/** 创建阶段直接配置身份、能力与运行策略，创建后即可继续编辑。 */
function emptyAgentConfig(): CollabAgentConfig {
  return {
    scope: "global",
    soulMd: "",
    agentsMd: "",
    engineId: "claude",
    model: null,
    knowledgeRefs: [],
    skillBindings: [],
    mcpBindings: [],
    memoryPolicy: { enabled: true, autoSaveVerified: true, maxItems: 20 },
    delegationPolicy: { allowedExecutorAgentIds: [] },
    runPolicy: {
      defaultMode: "execute",
      maxConcurrentAttempts: 2,
      repairRoundBudget: 3,
      executionAttemptBudget: 3,
      budgetMs: null,
      isolation: "strict",
      acceptancePolicy: "manual",
    },
    approvalPolicy: { ...DEFAULT_APPROVAL_POLICY },
    templateId: null,
    templateHash: null,
  };
}
export function CollabAgentCreateModal({
  open,
  onClose,
  onCreated,
  presetProjectId,
  presetRepositoryIds,
  defaultScope,
  requiredRepositoryId,
  zIndex,
}: Props) {
  const { message } = AntApp.useApp();
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [assistants, setAssistants] = useState<AssistantEntry[]>([]);
  const [engines, setEngines] = useState<string[]>([]);
  const [matrix, setMatrix] = useState<Record<string, CollabEngineCapabilities>>({});
  const [config, setConfig] = useState<CollabAgentConfig>(emptyAgentConfig);
  const [tab, setTab] = useState("identity");
  /** 表单逐项配置 / 角色模板 / 对话生成草稿：共用同一份状态，随时可切换。 */
  const [mode, setMode] = useState<"form" | "templates" | "chat">("form");
  const [selectedGlobalTemplate, setSelectedGlobalTemplate] = useState<GlobalBotTemplate | null>(null);
  const [templateCategory, setTemplateCategory] = useState<"all" | BotTemplateCategory>("all");
  const [createSuggestedRoutine, setCreateSuggestedRoutine] = useState(true);
  const [autoEnable, setAutoEnable] = useState(true);
  const [globalBoundRepoId, setGlobalBoundRepoId] = useState<number | null>(null);
  const [importingBlueprint, setImportingBlueprint] = useState(false);
  const [workdir, setWorkdir] = useState<string | null>(null);
  const { candidates, loading: candidatesLoading } = useAgentDraftCandidates(open && mode === "chat");
  const [resources, setResources] = useState<CollabResource[]>([]);
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const patch = (next: Partial<CollabAgentConfig>) =>
    setConfig((c) => ({ ...c, ...next }));
  const patchRun = (next: Partial<CollabAgentConfig["runPolicy"]>) =>
    setConfig((c) => ({ ...c, runPolicy: { ...c.runPolicy, ...next } }));
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<FormState>({
    name: "",
    description: "",
    avatarColor: null,
    assistantId: null,
    engineId: "claude",
    repositoryIds: [],
  });

  useEffect(() => {
    if (!open) return;
    const initialScope = presetRepositoryIds?.length || presetProjectId ? "repository" : defaultScope ?? "global";
    setConfig({ ...emptyAgentConfig(), scope: initialScope });
    setTab("identity");
    setMode(initialScope === "global" && requiredRepositoryId == null ? "templates" : "form");
    setSelectedGlobalTemplate(null);
    setCreateSuggestedRoutine(true);
    setAutoEnable(true);
    setGlobalBoundRepoId(null);
    void listCollabResources(null)
      .then(setResources)
      .catch(() => setResources([]));
    void listCollabAgents(false)
      .then(setAgents)
      .catch(() => setAgents([]));
    setForm({
      name: "",
      description: "",
      avatarColor: null,
      assistantId: null,
      engineId: "claude",
      repositoryIds: presetRepositoryIds ?? [],
    });
    void Promise.all([listProjects(), loadRepositories()])
      .then(([rows, repos]) => {
        setProjects(rows);
        setRepositories(repos);
        if (presetRepositoryIds?.length) return;
        if (!presetProjectId) return;
        const project = rows.find((p) => p.id === presetProjectId);
        if (!project) return;
        const ids = project.repositoryIds.filter((id) =>
          repos.some((r) => r.id === id),
        );
        if (ids.length)
          setForm((f) => ({
            ...f,
            repositoryIds: f.repositoryIds.length ? f.repositoryIds : ids,
          }));
      })
      .catch(() => {
        setProjects([]);
        setRepositories([]);
      });
    void listAssistants()
      .then(setAssistants)
      .catch(() => setAssistants([]));
    void getCollabCapabilityMatrix()
      .then((m) => {
        setMatrix(m);
        setEngines(Object.keys(m));
      })
      .catch(() => {
        setMatrix({});
        setEngines([]);
      });
  }, [open, presetProjectId, presetRepositoryIds, defaultScope]);

  const repoOptions = useMemo(
    () => repositorySelectOptions(repositories, projects),
    [projects, repositories],
  );

  const chatDraft = useMemo(
    () =>
      agentDraftFromConfig({
        name: form.name,
        description: form.description,
        config,
        scope: config.scope ?? "global",
      }),
    [config, form.description, form.name],
  );

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    void resolveAgentDraftWorkdir(repositories.find((r) => r.id === form.repositoryIds[0])?.path ?? null).then(
      (path) => {
        if (!disposed) setWorkdir(path);
      },
    );
    return () => {
      disposed = true;
    };
  }, [form.repositoryIds, open, repositories]);

  const selectEngineId = (engineId: string) => {
    const canonical = canonicalExecutionEngineId(engineId);
    const cap = matrix[canonical];
    const supportsStrict =
      !cap ||
      (cap.independentInstructions === "verified" &&
        cap.memoryIsolation === "verified" &&
        cap.mcpRestriction === "verified");
    setForm((f) => ({ ...f, engineId }));
    setConfig((c) => ({
      ...c,
      model: null,
      runPolicy:
        !supportsStrict && c.runPolicy.isolation === "strict"
          ? { ...c.runPolicy, isolation: "best_effort" }
          : c.runPolicy,
    }));
  };

  /** 对话补丁回填：名称/职责回表单，其余能力与策略回配置，形成单一事实来源。 */
  const applyChatPatch = (patch: AgentDraftPatch) => {
    const next = applyAgentDraftPatch(chatDraft, patch);
    setForm((f) => ({ ...f, name: next.name, description: next.description, engineId: next.engineId }));
    setConfig((c) => applyAgentDraftToConfig(c, next, candidates));
  };

  const submit = async () => {
    if (busy) return;
    const name = form.name.trim();
    if (!name) {
      if (mode === "templates") message.warning("请先选择一张角色模板，或切到「表单配置」自定义填写");
      else if (mode === "chat") message.warning("先在对话里给它起个名字，或切到「表单配置」填写名称");
      else {
        setTab("identity");
        message.warning("请填写智能体名称");
      }
      return;
    }
    if (requiredRepositoryId != null && (!form.repositoryIds.includes(requiredRepositoryId) || !repositories.some(repo => repo.id === requiredRepositoryId))) {
      setTab("identity");
      message.error("当前仓库不可用，请重新打开后再试");
      return;
    }
    setBusy(true);
    try {
      const assistant =
        assistants.find((a) => a.id === form.assistantId) ?? null;
      let directory = projects;
      const bound: { repositoryId: number; projectId: string }[] = [];
      for (const repositoryId of config.scope === "global" ? [] : form.repositoryIds) {
        const repo = repositories.find((r) => r.id === repositoryId);
        if (!repo) continue;
        const ensured = await ensureRepositoryProject(
          directory,
          repo,
          presetProjectId,
        );
        directory = ensured.projects;
        bound.push({ repositoryId, projectId: ensured.projectId });
      }
      const profile = await createCollabAgent({
        name,
        description: form.description.trim(),
        avatarColor: form.avatarColor ?? assistant?.avatarColor ?? null,
        assistantId: assistant?.id ?? null,
        defaultOwnerProjectId: config.scope === "global" ? null : bound[0]?.projectId ?? presetProjectId ?? null,
        config: {
          ...config,
          engineId: canonicalExecutionEngineId(form.engineId),
          model: config.model?.trim() || null,
        },
      });
      if (autoEnable && profile.status !== "enabled") {
        try {
          await setCollabAgentStatus(profile.id, "enable", profile.rowVersion);
        } catch {
          // Non-fatal: user can enable manually from the workbench.
        }
      }
      if (config.scope === "global" && (selectedGlobalTemplate || globalBoundRepoId != null)) {
        try {
          await updateBotRosterPrefs({
            agentId: profile.id,
            ...(selectedGlobalTemplate
              ? {
                  avatarStyle: selectedGlobalTemplate.avatarStyle ?? "pixel",
                  roleBadge: selectedGlobalTemplate.roleBadge ?? selectedGlobalTemplate.label,
                }
              : {}),
            ...(globalBoundRepoId != null ? { boundRepositoryId: globalBoundRepoId } : {}),
          });
        } catch {
          // Non-fatal: default avatar style still applies.
        }
      }
      if (
        config.scope === "global" &&
        selectedGlobalTemplate?.suggestedRoutine &&
        createSuggestedRoutine
      ) {
        const sr = selectedGlobalTemplate.suggestedRoutine;
        try {
          await saveAgentAutomation({
            id: "",
            name: sr.name,
            agentId: profile.id,
            prompt: sr.prompt,
            triggerKind: sr.triggerKind,
            intervalMinutes: sr.intervalMinutes ?? 60,
            scheduleExpr: sr.scheduleExpr ?? "0 9 * * *",
            eventName: sr.eventName ?? "",
            webhookToken: null,
            skillId: null,
            isolateThread: true,
            // Start paused until user reviews & enables it
            enabled: false,
            nextRunAt: 0,
            revision: 0,
            lastRun: null,
          });
        } catch {
          // Non-fatal: bot is created, user can still add routines in workbench.
        }
      }
      const failed: string[] = [];
      for (const [idx, item] of bound.entries()) {
        try {
          await bindCollabAgent({
            agentId: profile.id,
            projectId: item.projectId,
            repositoryId: item.repositoryId,
            roleTags: [],
            isDefault: idx === 0,
          });
        } catch (e) {
          const repo = repositories.find((r) => r.id === item.repositoryId);
          failed.push(
            `${repo ? repositoryWorkspaceLabel(repo) : item.repositoryId}：${formatCollabError(e)}`,
          );
        }
      }
      if (failed.length)
        message.warning(`已创建，部分仓库绑定失败：${failed.join("；")}`);
      else message.success("智能体已创建，可以接收任务");
      onCreated(profile.id);
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(false);
    }
  };

  const section = (title: string, detail: string) => (
    <div className="agent-create-heading">
      <Typography.Title level={5}>{title}</Typography.Title>
      <Typography.Text type="secondary">{detail}</Typography.Text>
    </div>
  );
  return (
    <Modal
      open={open}
      title={requiredRepositoryId != null ? "新建仓库智能体" : "新建智能体"}
      width={1040}
      zIndex={zIndex}
      className="agent-create-modal"
      okText={requiredRepositoryId != null ? "创建并添加" : "创建智能体"}
      cancelText="取消"
      confirmLoading={busy}
      onOk={() => void submit()}
      onCancel={onClose}
      destroyOnClose
    >
      <div className="agent-create-intro">
        赋予智能体独立的身份、工作区、技能、记忆与安全审批边界，让它按你的规则持续工作。可从角色模板一键起步、导入蓝图、对话生成或逐项配置。
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
        <Segmented
          className="agent-create-mode"
          style={{ marginBottom: 0 }}
          value={mode}
          onChange={(value) => setMode(value as "form" | "templates" | "chat")}
          options={[
            ...(requiredRepositoryId == null ? [{ value: "templates", label: "角色模板" }] : []),
            { value: "form", label: "表单配置" },
            { value: "chat", label: "对话创建" },
          ]}
        />
        {requiredRepositoryId == null && (
          <Button size="small" icon={<UploadOutlined />} onClick={() => setImportingBlueprint(true)}>
            从蓝图导入 (.json)
          </Button>
        )}
      </div>
      {mode === "templates" ? (
        <div>
          <div style={{ marginBottom: 10 }}>
            <Segmented
              size="small"
              value={templateCategory}
              onChange={(val) => setTemplateCategory(val as "all" | BotTemplateCategory)}
              options={BOT_TEMPLATE_CATEGORIES.map((cat) => ({
                value: cat.id,
                label: `${cat.label} (${filterGlobalBotTemplates(cat.id).length})`,
              }))}
            />
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
              gap: 10,
              marginBottom: 14,
              maxHeight: 340,
              overflowY: "auto",
              paddingRight: 2,
            }}
          >
            {filterGlobalBotTemplates(templateCategory).map((tpl) => {
              const active = selectedGlobalTemplate?.id === tpl.id;
              const selectTemplate = () => {
                setSelectedGlobalTemplate(tpl);
                setForm((f) => ({
                  ...f,
                  name: tpl.label,
                  description: tpl.description,
                  avatarColor: tpl.avatarColor,
                }));
                patch({
                  scope: "global",
                  soulMd: tpl.soulMd,
                  agentsMd: tpl.agentsMd,
                  approvalPolicy: { ...tpl.approvalPolicy },
                  runPolicy: {
                    ...config.runPolicy,
                    defaultMode: tpl.recommendedMode ?? "execute",
                  },
                  templateId: tpl.id,
                });
              };
              return (
                <div
                  key={tpl.id}
                  role="button"
                  tabIndex={0}
                  onClick={selectTemplate}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      selectTemplate();
                    }
                  }}
                  style={{
                    border: `1px solid ${active ? "var(--ant-color-primary)" : "var(--ant-color-border-secondary)"}`,
                    borderRadius: 10,
                    padding: 12,
                    cursor: "pointer",
                    background: active ? "var(--ant-color-primary-bg)" : "var(--ant-color-bg-container)",
                    transition: "all 120ms ease",
                  }}
                >
                  <Space size={6} style={{ marginBottom: 6 }}>
                    <span
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: "50%",
                        background: tpl.avatarColor,
                        display: "inline-block",
                      }}
                    />
                    <strong>{tpl.label}</strong>
                    <Tag color={active ? "blue" : undefined}>{tpl.badge}</Tag>
                  </Space>
                  <div style={{ fontSize: 12, color: "var(--ant-color-text-secondary)", lineHeight: 1.5 }}>
                    {tpl.description}
                  </div>
                  {(tpl.suggestedRoutine || tpl.workspaceHint) && (
                    <div style={{ marginTop: 8, fontSize: 11, color: "var(--ant-color-text-tertiary)" }}>
                      {[
                        tpl.workspaceHint,
                        tpl.suggestedRoutine ? `推荐 Routine：${tpl.suggestedRoutine.name}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {selectedGlobalTemplate && (
            <div
              style={{
                border: "1px solid var(--ant-color-border-secondary)",
                borderRadius: 10,
                padding: 12,
                background: "var(--wise-surface-recessed, rgba(0,0,0,0.015))",
              }}
            >
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    智能体名称（可修改）
                  </Typography.Text>
                  <Input
                    style={{ marginTop: 4 }}
                    maxLength={60}
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />
                </div>
                <div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    执行环境
                  </Typography.Text>
                  <Select
                    style={{ width: "100%", marginTop: 4 }}
                    value={form.engineId}
                    options={executionEngineSelectOptions([...engines, form.engineId])}
                    onChange={selectEngineId}
                  />
                </div>
              </div>
              {repositories.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    关联本地项目工作区（可选，留空则使用独立 Bot 目录）
                  </Typography.Text>
                  <Select
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    placeholder="仅使用独立 Bot 工作区"
                    style={{ width: "100%", marginTop: 4 }}
                    value={globalBoundRepoId ?? undefined}
                    options={repoOptions}
                    onChange={(id?: number) => setGlobalBoundRepoId(id ?? null)}
                  />
                </div>
              )}
              {selectedGlobalTemplate.suggestedRoutine && (
                <div style={{ marginTop: 10 }}>
                  <Checkbox
                    checked={createSuggestedRoutine}
                    onChange={(e) => setCreateSuggestedRoutine(e.target.checked)}
                  >
                    同步创建推荐 Routine「{selectedGlobalTemplate.suggestedRoutine.name}」（默认暂停，可在工作台试运行后启用）
                  </Checkbox>
                </div>
              )}
              <div style={{ marginTop: 8 }}>
                <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => setMode("form")}>
                  需要微调灵魂设定 / 技能 / 安全策略？切到「表单配置」 →
                </Button>
              </div>
            </div>
          )}
          <BotBlueprintImportModal
            open={importingBlueprint}
            onClose={() => setImportingBlueprint(false)}
            onImported={(id) => {
              setImportingBlueprint(false);
              onCreated(id);
            }}
          />
        </div>
      ) : mode === "chat" ? (
        <div className="agent-create-chat">
          <AgentDraftChatPanel
            draft={chatDraft}
            candidates={candidates}
            sourcesLoading={candidatesLoading}
            workdir={workdir}
            onApply={applyChatPatch}
            suggestions={[
              "创建一个代码评审官，负责审查提交质量，用 claude，全局运行",
              "做一个交付验收智能体，负责验收结果与产物，接入 Jira，机器验收",
              "生成身份和工作规则，并发上限 3，预算 60 分钟",
            ]}
            placeholder="例如：叫代码评审官，负责审查提交质量，挂代码评审技能，并发上限 2"
          />
          <AgentDraftPreview
            draft={chatDraft}
            candidates={candidates}
            footer="确认无误后点「创建智能体」；需要逐项修改时切到「表单配置」，两边的值是同一份。"
          />
        </div>
      ) : (
      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: "identity",
            label: "身份与范围",
            children: (
              <Form layout="vertical">
                {section(
                  "定义它是谁",
                  "说明职责与执行环境，选择独立运行或参与仓库协作。",
                )}
                <div className="agent-create-grid">
                  <Form.Item label="名称" required>
                    <Input
                      autoFocus
                      maxLength={60}
                      placeholder="例如：产品研发伙伴"
                      value={form.name}
                      onChange={(e) =>
                        setForm({ ...form, name: e.target.value })
                      }
                    />
                  </Form.Item>
                  <Form.Item
                    label="基于现有助手（可选）"
                    extra="选择后复制身份、技能、MCP 和模型，可继续独立修改。"
                  >
                    <Select
                      allowClear
                      showSearch
                      optionFilterProp="label"
                      placeholder="从空白开始"
                      value={form.assistantId ?? undefined}
                      options={assistants.map((a) => ({
                        value: a.id,
                        label: a.name,
                      }))}
                      onChange={(id?: string) => {
                        const assistant = assistants.find((a) => a.id === id);
                        setForm((f) => ({
                          ...f,
                          assistantId: id ?? null,
                          engineId: canonicalExecutionEngineId(assistant?.engineId || f.engineId),
                        }));
                        const base = buildCollabAgentInitialConfig({
                          assistant,
                        });
                        patch({
                          soulMd: base.soulMd ?? "",
                          skillBindings: base.skillBindings ?? [],
                          mcpBindings: base.mcpBindings ?? [],
                          model: base.model ?? null,
                        });
                      }}
                    />
                  </Form.Item>
                </div>
                <Form.Item label="职责说明">
                  <Input.TextArea
                    rows={3}
                    placeholder="它负责什么、服务谁、交付什么结果？"
                    value={form.description}
                    onChange={(e) =>
                      setForm({ ...form, description: e.target.value })
                    }
                  />
                </Form.Item>
                <div className="agent-create-grid">
                  <Form.Item label="执行环境">
                    <Select
                      aria-label="执行环境"
                      value={form.engineId}
                      options={executionEngineSelectOptions([...engines, form.engineId])}
                      onChange={selectEngineId}
                    />
                  </Form.Item>
                  <Form.Item label="模型" extra="可搜索模型名称或输入自定义模型 ID。">
                    <CollabAgentModelSelect
                      engine={form.engineId}
                      repositoryPath={repositories.find((r) => r.id === form.repositoryIds[0])?.path}
                      value={config.model}
                      onChange={(model) => patch({ model })}
                    />
                  </Form.Item>
                </div>
                <Form.Item label="工作范围" extra="全局智能体使用独立工作目录，可直接通过事件、定时任务或手动执行。">
                  <Select aria-label="工作范围" disabled={requiredRepositoryId != null} value={config.scope ?? "repository"} options={[
                    { value: "global", label: "全局 · 无需仓库" }, { value: "repository", label: "仓库协作" },
                  ]} onChange={(scope: "global" | "repository") => patch({ scope })} />
                </Form.Item>
                {config.scope !== "global" && <Form.Item
                  label="绑定仓库"
                  extra={requiredRepositoryId != null ? "当前仓库为必选，创建后会自动绑定。" : "一个身份可以参与多个仓库，按仓库拆分并执行任务。"}
                >
                  <Select
                    mode="multiple"
                    showSearch
                    optionFilterProp="label"
                    placeholder="选择工作区仓库，也可稍后绑定"
                    value={form.repositoryIds}
                    options={repoOptions}
                    onChange={(repositoryIds: number[]) =>
                      setForm({ ...form, repositoryIds: requiredRepositoryId != null ? [...new Set([requiredRepositoryId, ...repositoryIds])] : repositoryIds })
                    }
                  />
                </Form.Item>}
              </Form>
            ),
          },
          {
            key: "soul",
            label: "灵魂与规则",
            children: (
              <Form layout="vertical">
                {section(
                  "塑造行为与判断",
                  "身份决定它如何思考，工作规则决定它如何完成任务。",
                )}
                <Form.Item
                  label="灵魂设定 · SOUL.md"
                  extra="定义角色、目标、判断原则、沟通风格与行为边界，仅属于该智能体。"
                >
                  <Input.TextArea
                    rows={7}
                    placeholder="你是谁？擅长什么？如何做决定？如何与我沟通？"
                    value={config.soulMd}
                    onChange={(e) => patch({ soulMd: e.target.value })}
                  />
                </Form.Item>
                <Form.Item
                  label="工作规则 · AGENTS.md"
                  extra="与仓库已有规则同时生效，不会覆盖仓库文件。"
                >
                  <Input.TextArea
                    rows={7}
                    placeholder="描述工作流程、验证方式、交付要求，以及需要向你确认的事项。"
                    value={config.agentsMd}
                    onChange={(e) => patch({ agentsMd: e.target.value })}
                  />
                </Form.Item>
              </Form>
            ),
          },
          {
            key: "knowledge",
            label: "知识与记忆",
            children: (
              <Form layout="vertical">
                {section(
                  "积累上下文与经验",
                  "订阅共享知识，并决定哪些已验证经验可以在后续任务中复用。",
                )}
                <Form.Item
                  label="订阅知识"
                  extra="跟随资源的最新版本；创建后可在编辑器中固定版本。"
                >
                  <Select
                    mode="multiple"
                    showSearch
                    optionFilterProp="label"
                    placeholder="选择共享知识资源"
                    value={config.knowledgeRefs.map((k) => k.resourceId)}
                    options={resources.map((r) => ({
                      value: r.id,
                      label: `${r.title} · v${r.latestVersion}`,
                    }))}
                    onChange={(ids: string[]) =>
                      patch({
                        knowledgeRefs: ids.map((id) => ({
                          resourceId: id,
                          pinnedVersion: null,
                          label:
                            resources.find((r) => r.id === id)?.title ?? id,
                        })),
                      })
                    }
                  />
                </Form.Item>
                <div className="agent-create-setting">
                  <div>
                    <strong>启用长期记忆</strong>
                    <p>在后续任务中注入已保存的经验。</p>
                  </div>
                  <Switch
                    aria-label="启用长期记忆"
                    checked={config.memoryPolicy.enabled}
                    onChange={(enabled) =>
                      patch({
                        memoryPolicy: { ...config.memoryPolicy, enabled },
                      })
                    }
                  />
                </div>
                <div className="agent-create-setting">
                  <div>
                    <strong>自动沉淀已验证经验</strong>
                    <p>验证通过后保存记忆，持续积累工作经验。</p>
                  </div>
                  <Switch
                    aria-label="自动沉淀已验证经验"
                    disabled={!config.memoryPolicy.enabled}
                    checked={config.memoryPolicy.autoSaveVerified}
                    onChange={(autoSaveVerified) =>
                      patch({
                        memoryPolicy: {
                          ...config.memoryPolicy,
                          autoSaveVerified,
                        },
                      })
                    }
                  />
                </div>
                <Form.Item label="每次最多注入的记忆条数">
                  <InputNumber
                    min={0}
                    max={50}
                    disabled={!config.memoryPolicy.enabled}
                    value={config.memoryPolicy.maxItems}
                    onChange={(v) =>
                      patch({
                        memoryPolicy: {
                          ...config.memoryPolicy,
                          maxItems: v ?? 0,
                        },
                      })
                    }
                  />
                </Form.Item>
              </Form>
            ),
          },
          {
            key: "skills",
            label: `技能与工具（${config.skillBindings.length + config.mcpBindings.length}）`,
            children: (
              <>
                {section(
                  "装配可用能力",
                  "从已有技能库和 MCP 服务中选择能力，设置适用仓库与工具范围。",
                )}
                <CollabAgentSkillsPanel
                  skills={config.skillBindings}
                  mcps={config.mcpBindings}
                  repositories={repositories}
                  onSkillsChange={(skillBindings) => patch({ skillBindings })}
                  onMcpsChange={(mcpBindings) => patch({ mcpBindings })}
                />
              </>
            ),
          },
          {
            key: "policy",
            label: "运行与协作",
            children: (
              <Form layout="vertical">
                {section(
                  "决定如何执行与交付",
                  "设置执行预算、隔离方式、验收标准，以及可以委派的专业执行者。",
                )}
                <div className="agent-create-grid">
                  <Form.Item label="默认输入模式">
                    <Select
                      value={config.runPolicy.defaultMode}
                      options={[
                        { value: "execute", label: "执行需求" },
                        { value: "plan", label: "先规划" },
                        { value: "discuss", label: "讨论" },
                      ]}
                      onChange={(defaultMode) => patchRun({ defaultMode })}
                    />
                  </Form.Item>
                  <Form.Item label="单需求并发上限">
                    <InputNumber
                      min={1}
                      max={8}
                      value={config.runPolicy.maxConcurrentAttempts}
                      onChange={(v) =>
                        patchRun({ maxConcurrentAttempts: v ?? 1 })
                      }
                    />
                  </Form.Item>
                  <Form.Item label="每任务执行次数预算">
                    <InputNumber
                      min={1}
                      max={20}
                      value={config.runPolicy.executionAttemptBudget}
                      onChange={(v) =>
                        patchRun({ executionAttemptBudget: v ?? 1 })
                      }
                    />
                  </Form.Item>
                  <Form.Item label="修正轮次预算">
                    <InputNumber
                      min={1}
                      max={20}
                      value={config.runPolicy.repairRoundBudget}
                      onChange={(v) => patchRun({ repairRoundBudget: v ?? 1 })}
                    />
                  </Form.Item>
                  <Form.Item label="需求时长预算（分钟）">
                    <InputNumber
                      min={1}
                      placeholder="不限"
                      value={
                        config.runPolicy.budgetMs == null
                          ? null
                          : config.runPolicy.budgetMs / 60000
                      }
                      onChange={(v) =>
                        patchRun({ budgetMs: v == null ? null : v * 60000 })
                      }
                    />
                  </Form.Item>
                  <Form.Item
                    label="配置隔离"
                    extra="严格模式下，无法证明配置隔离会阻塞执行。"
                  >
                    <Select
                      value={config.runPolicy.isolation}
                      options={[
                        { value: "strict", label: "严格隔离" },
                        { value: "best_effort", label: "尽力隔离" },
                      ]}
                      onChange={(isolation) => patchRun({ isolation })}
                    />
                  </Form.Item>
                  <Form.Item label="验收方式">
                    <Select
                      value={config.runPolicy.acceptancePolicy}
                      options={[
                        { value: "manual", label: "人工验收" },
                        { value: "machine", label: "机器证据自动验收" },
                      ]}
                      onChange={(acceptancePolicy) =>
                        patchRun({ acceptancePolicy })
                      }
                    />
                  </Form.Item>
                </div>
                <Form.Item
                  label="可委派的专业执行者"
                  extra="仅在获准的任务范围工作，默认只允许一层委派。"
                >
                  <Select
                    mode="multiple"
                    showSearch
                    optionFilterProp="label"
                    placeholder="选择可协作的智能体"
                    value={config.delegationPolicy.allowedExecutorAgentIds}
                    options={agents
                      .filter((a) => a.status === "enabled")
                      .map((a) => ({ value: a.id, label: a.name }))}
                    onChange={(allowedExecutorAgentIds: string[]) =>
                      patch({ delegationPolicy: { allowedExecutorAgentIds } })
                    }
                  />
                </Form.Item>
              </Form>
            ),
          },
        ]}
      />
      )}
      <div className="agent-create-footer">
        <Checkbox checked={autoEnable} onChange={(e) => setAutoEnable(e.target.checked)}>
          创建后立即启用（推荐，创建完成即可直接对话）
        </Checkbox>
      </div>
      {mode !== "templates" && (
        <BotBlueprintImportModal
          open={importingBlueprint}
          onClose={() => setImportingBlueprint(false)}
          onImported={(id) => {
            setImportingBlueprint(false);
            onCreated(id);
          }}
        />
      )}
    </Modal>
  );
}
