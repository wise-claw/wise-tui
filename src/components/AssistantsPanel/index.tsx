import { PlusOutlined, ReloadOutlined, UserOutlined } from "@ant-design/icons";
import { App, Button, Drawer, Form, Input, Modal, Segmented, Select, Typography } from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AssistantHubBody } from "../AssistantHubShared/AssistantHubBody";
import type { AssistantHubFilter } from "../AssistantHubShared/groupAssistants";
import { AssistantSettingsDrawer } from "../CockpitSurface/AssistantSettingsDrawer";
import { resolveAssistantKind } from "../CockpitSurface/assistantKind";
import { listAgents } from "../../services/agentRegistry";
import {
  deleteAssistant,
  listAssistants,
  saveCustomAssistant,
} from "../../services/assistants";
import { setAssistantsCache } from "../../stores/assistantsStore";
import type { DetectedAgent } from "../../types/detectedAgent";
import type { AssistantEntry, AssistantEntryKind, CustomAssistantInput } from "../../types/assistant";
import type { WorkflowTemplateItem } from "../../types";
import {
  ASSISTANT_ENTRY_KIND_OPTIONS,
  resolveAssistantEntryKind,
  resolveAssistantRunScriptSource,
  type AssistantRunScriptSource,
} from "../../utils/assistantTemplateEntry";
import { normalizeScheduledTaskScriptFilePath } from "../../utils/scheduledTaskScript";
import { ScheduledTaskScriptFileSelect } from "../RepositoryScheduledTasksModal/ScheduledTaskScriptFileSelect";
import {
  AuthorPanelHubTab,
  AuthorPanelHubTabs,
  AuthorPanelPageShell,
} from "../AuthorPanel/AuthorPanelPageShell";
import {
  buildAssistantRuntimeBundleJson,
  parseAssistantRuntimeBundle,
  resolveAssistantRuntime,
  saveAssistantRuntimeOverrides,
  type AssistantRuntimeBundle,
} from "../../services/assistantPromptLayers";
import {
  buildAgentEngineIndex,
  buildAssistantEngineOptions,
  resolveAssistantEngineBinding,
} from "./engineBinding";
import { AssistantTemplateBundleFields } from "./AssistantTemplateBundleFields";
import "../CockpitSurface/index.css";
import "./AssistantsPanel.css";

const EMPTY_RUNTIME_BUNDLE: AssistantRuntimeBundle = { disabled: [], custom: [] };

interface FormValues {
  id?: string;
  name: string;
  description?: string;
  entryKind: AssistantEntryKind;
  engineId: string;
  systemPrompt?: string;
  model?: string;
  entryUrl?: string;
  entryWorkflowId?: string;
  entryScript?: string;
  scriptSource: AssistantRunScriptSource;
  entryScriptFilePath?: string;
}

export interface AssistantsPanelProps {
  activeProjectId?: string | null;
  activeProjectName?: string | null;
  activeRepositoryPath?: string | null;
  workflowTemplates?: WorkflowTemplateItem[];
  /** 激活快捷操作（对话 / 链接 / 工作流 / 脚本） */
  onActivateAssistant?: (assistant: AssistantEntry) => void | Promise<void>;
  /** @deprecated 使用 onActivateAssistant */
  onOpenAssistant?: (assistantId: string) => void;
}

export function AssistantsPanel({
  activeProjectId = null,
  activeProjectName = null,
  activeRepositoryPath = null,
  workflowTemplates = [],
  onActivateAssistant,
  onOpenAssistant,
}: AssistantsPanelProps = {}) {
  const { message } = App.useApp();
  const [list, setList] = useState<AssistantEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [agents, setAgents] = useState<DetectedAgent[]>([]);
  const [filter, setFilter] = useState<AssistantHubFilter>("all");
  const [editor, setEditor] = useState<{ open: boolean; row?: AssistantEntry }>({ open: false });
  const [settingsAssistantId, setSettingsAssistantId] = useState<string | null>(null);
  const [form] = Form.useForm<FormValues>();
  const [saving, setSaving] = useState(false);
  const [skillBundle, setSkillBundle] = useState<AssistantRuntimeBundle>(EMPTY_RUNTIME_BUNDLE);
  const [mcpBundle, setMcpBundle] = useState<AssistantRuntimeBundle>(EMPTY_RUNTIME_BUNDLE);
  const [bundleLoading, setBundleLoading] = useState(false);
  const watchedEntryKind = Form.useWatch("entryKind", form) ?? "dispatch_direct";
  const watchedScriptSource = Form.useWatch("scriptSource", form) ?? "inline";

  const settingsAssistant = useMemo(
    () => list.find((a) => a.id === settingsAssistantId) ?? null,
    [list, settingsAssistantId],
  );

  const workflowOptions = useMemo(
    () =>
      workflowTemplates.map((workflow) => ({
        value: workflow.id,
        label: workflow.name.trim() || workflow.id,
      })),
    [workflowTemplates],
  );

  const fetchAll = useCallback(async () => {
    setLoading(true);
    try {
      const [a, eng] = await Promise.all([listAssistants(), listAgents().catch(() => [])]);
      setList(a);
      setAgents(eng);
      // 同步到共享 store：让「更多」弹窗 / 外显主行立刻看到新模板。
      setAssistantsCache(a);
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  const counts = useMemo(
    () => ({
      total: list.length,
      builtin: list.filter((a) => a.source === "builtin").length,
      custom: list.filter((a) => a.source === "custom").length,
      extension: list.filter((a) => a.source === "extension").length,
    }),
    [list],
  );

  const agentEngineIndex = useMemo(() => buildAgentEngineIndex(agents), [agents]);

  const loadTemplateBundles = useCallback(async (assistantId: string) => {
    setBundleLoading(true);
    try {
      const runtime = await resolveAssistantRuntime({ assistantId });
      setSkillBundle(parseAssistantRuntimeBundle(runtime.skillBundleJson));
      setMcpBundle(parseAssistantRuntimeBundle(runtime.mcpBundleJson));
    } catch (e) {
      setSkillBundle(EMPTY_RUNTIME_BUNDLE);
      setMcpBundle(EMPTY_RUNTIME_BUNDLE);
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBundleLoading(false);
    }
  }, [message]);

  const openCreate = useCallback(() => {
    setEditor({ open: true });
    setSkillBundle(EMPTY_RUNTIME_BUNDLE);
    setMcpBundle(EMPTY_RUNTIME_BUNDLE);
    form.setFieldsValue({
      id: undefined,
      name: "",
      description: "",
      entryKind: "dispatch_direct",
      engineId: "claude",
      systemPrompt: "",
      model: undefined,
      entryUrl: "",
      entryWorkflowId: undefined,
      entryScript: "",
      scriptSource: "inline",
      entryScriptFilePath: "",
    });
  }, [form]);

  const openEdit = useCallback(
    (row: AssistantEntry) => {
      if (row.source !== "custom" || !row.customId) return;
      setEditor({ open: true, row });
      void loadTemplateBundles(row.id);
      form.setFieldsValue({
        id: row.customId,
        name: row.name,
        description: row.description,
        entryKind: resolveAssistantEntryKind(row),
        engineId: row.engineId,
        systemPrompt: row.systemPrompt ?? "",
        model: row.model ?? undefined,
        entryUrl: row.entryUrl ?? "",
        entryWorkflowId: row.entryWorkflowId ?? undefined,
        entryScript: row.entryScript ?? "",
        scriptSource: resolveAssistantRunScriptSource(row),
        entryScriptFilePath: normalizeScheduledTaskScriptFilePath(row.entryScriptFilePath) ?? "",
      });
    },
    [form, loadTemplateBundles],
  );

  const closeDrawer = useCallback(() => {
    setEditor({ open: false });
  }, []);

  const handleSave = useCallback(async () => {
    try {
      const v = await form.validateFields();
      const entryKind = v.entryKind ?? "dispatch_direct";
      let entryScript = "";
      let entryScriptFilePath = "";
      if (entryKind === "run_script") {
        if (v.scriptSource === "file") {
          const normalized = normalizeScheduledTaskScriptFilePath(v.entryScriptFilePath);
          if (!normalized) {
            message.error("请选择执行文件");
            return;
          }
          entryScriptFilePath = normalized;
        } else {
          entryScript = (v.entryScript ?? "").trim();
          if (!entryScript) {
            message.error("请填写脚本内容");
            return;
          }
        }
      }
      setSaving(true);
      const input: CustomAssistantInput = {
        id: v.id,
        name: v.name.trim(),
        description: (v.description ?? "").trim(),
        engineId: entryKind === "dispatch_direct" ? v.engineId.trim() : "claude",
        systemPrompt: (v.systemPrompt ?? "").trim(),
        model: v.model?.trim() ? v.model.trim() : null,
        entryKind,
        entryUrl: (v.entryUrl ?? "").trim(),
        entryWorkflowId: v.entryWorkflowId?.trim() ? v.entryWorkflowId.trim() : null,
        entryScript,
        entryScriptFilePath,
      };
      const saved = await saveCustomAssistant(input);
      if (entryKind === "dispatch_direct") {
        await saveAssistantRuntimeOverrides({
          assistantId: saved.id,
          scope: "assistant",
          patch: {
            skillBundleJson: buildAssistantRuntimeBundleJson(skillBundle),
            mcpBundleJson: buildAssistantRuntimeBundleJson(mcpBundle),
          },
        });
      }
      await fetchAll();
      // fetchAll 内已 setAssistantsCache(a)，订阅方会自动重算 catalog。
      closeDrawer();
    } catch (e) {
      if (e instanceof Error) message.error(e.message);
    } finally {
      setSaving(false);
    }
  }, [form, message, fetchAll, closeDrawer, skillBundle, mcpBundle]);

  const handleDelete = useCallback(
    (row: AssistantEntry) => {
      const deleteHint =
        row.source === "custom"
          ? "将永久删除该自定义快捷操作及其覆盖配置。"
          : row.source === "builtin"
            ? "将移除该内置快捷操作。"
            : "将移除该扩展快捷操作。";
      Modal.confirm({
        title: `删除快捷操作「${row.name}」？`,
        content: deleteHint,
        okText: "删除",
        okButtonProps: { danger: true },
        cancelText: "取消",
        onOk: async () => {
          try {
            await deleteAssistant(row.id);
            await fetchAll();
            // fetchAll 内已 setAssistantsCache(a)，订阅方会自动重算 catalog。
          } catch (e) {
            message.error(e instanceof Error ? e.message : String(e));
            throw e;
          }
        },
      });
    },
    [message, fetchAll],
  );

  const handleActivate = useCallback(
    (assistant: AssistantEntry) => {
      if (onActivateAssistant) {
        void onActivateAssistant(assistant);
        return;
      }
      if (onOpenAssistant) {
        onOpenAssistant(assistant.id);
      }
    },
    [onActivateAssistant, onOpenAssistant],
  );

  const engineOptions = useMemo(() => {
    const options = buildAssistantEngineOptions(agents);
    const savedEngineId = editor.row?.engineId?.trim();
    if (savedEngineId && !options.some((option) => option.value === savedEngineId)) {
      options.push({ value: savedEngineId, label: `${savedEngineId} · 原有配置，需重新选择` });
    }
    return options;
  }, [agents, editor.row?.engineId]);

  const filterTabs = (
    <AuthorPanelHubTabs aria-label="快捷操作筛选">
      <AuthorPanelHubTab
        active={filter === "all"}
        label="全部"
        count={counts.total}
        onClick={() => setFilter("all")}
      />
      <AuthorPanelHubTab
        active={filter === "builtin"}
        label="内置"
        count={counts.builtin}
        onClick={() => setFilter("builtin")}
      />
      <AuthorPanelHubTab
        active={filter === "custom"}
        label="自定义"
        count={counts.custom}
        onClick={() => setFilter("custom")}
      />
      <AuthorPanelHubTab
        active={filter === "extension"}
        label="扩展贡献"
        count={counts.extension}
        onClick={() => setFilter("extension")}
      />
    </AuthorPanelHubTabs>
  );

  return (
    <>
      <AuthorPanelPageShell
        className="app-assistants-panel author-panel-page--hub-body"
        id="assistants"
        icon={<UserOutlined />}
        title="快捷操作"
        subtitle="任务入口、系统提示词与 Claude Code 编排预设"
        actions={
          <>
            <Button title="同步快捷操作" size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void fetchAll()}>
              同步快捷操作
            </Button>
            <Button title="新增快捷操作" size="small" type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              新增快捷操作
            </Button>
          </>
        }
        toolbar={filterTabs}
        toolbarLayout="stacked"
      >
        <AssistantHubBody
          assistants={list}
          filter={filter}
          loading={loading}
          mode="manage"
          emptyDescription={
            filter === "custom"
              ? "暂无自定义快捷操作，可点击「新增快捷操作」创建"
              : filter === "extension"
                ? "暂无扩展贡献的快捷操作，请在扩展市场中安装并启用扩展"
                : "此类别暂无快捷操作"
          }
          resolveEngineStatus={(assistant) =>
            resolveAssistantEntryKind(assistant) === "dispatch_direct"
              ? resolveAssistantEngineBinding(assistant, agentEngineIndex)
              : undefined
          }
          renderCardActions={(assistant) => {
            const entryKind = resolveAssistantEntryKind(assistant);
            const needsProject =
              entryKind === "dispatch_direct" &&
              resolveAssistantKind(assistant) === "workflow-orchestration" &&
              !activeProjectId;
            const needsRepository =
              (entryKind === "run_workflow" ||
                entryKind === "run_script" ||
                entryKind === "dispatch_direct") &&
              !activeRepositoryPath?.trim();
            const disabled = needsProject || needsRepository;
            const disabledHint = needsProject
              ? "请先在左栏选择工作区后再执行快捷操作"
              : needsRepository
                ? "请先在左栏选择仓库后再执行"
                : undefined;
            return {
              disabled,
              disabledHint,
              onSelect: onActivateAssistant || onOpenAssistant ? () => handleActivate(assistant) : undefined,
              onOpenSettings: () => setSettingsAssistantId(assistant.id),
              onEdit: assistant.source === "custom" ? () => openEdit(assistant) : undefined,
              onDelete: () => handleDelete(assistant),
            };
          }}
        />
      </AuthorPanelPageShell>

      <AssistantSettingsDrawer
        open={settingsAssistantId !== null}
        assistant={settingsAssistant}
        activeProjectId={activeProjectId}
        activeProjectName={activeProjectName}
        onClose={() => setSettingsAssistantId(null)}
      />

      <Drawer
        title={editor.row ? `编辑快捷操作 · ${editor.row.name}` : "新增快捷操作"}
        className="assistant-template-editor"
        open={editor.open}
        onClose={closeDrawer}
        size="large"
        styles={{ wrapper: { width: "min(720px, 100vw)" } }}
        destroyOnHidden
        footer={
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button onClick={closeDrawer}>
              取消
            </Button>
            <Button type="primary" loading={saving} onClick={() => void handleSave()}>
              保存
            </Button>
          </div>
        }
      >
        <Form form={form} layout="vertical" requiredMark={false} size="middle" className="assistant-template-editor__form">
          <Form.Item name="id" hidden>
            <Input />
          </Form.Item>
          <div className="assistant-template-editor__intro">
            <span className="assistant-template-editor__intro-icon"><PlusOutlined /></span>
            <div><strong>{editor.row ? "完善快捷操作" : "创建你的快捷操作"}</strong><p>把常用任务保存下来，在会话中随时使用。</p></div>
          </div>
          <section className="assistant-template-editor__card" aria-label="基本信息">
          <div className="assistant-template-editor__section-heading">
            <span className="assistant-template-editor__step">01</span>
            <div><h3>基本信息</h3><p>给操作起个容易识别的名字。</p></div>
          </div>
          <Form.Item className="assistant-template-editor__half" name="name" label="操作名称" rules={[{ required: true, message: "需要填写操作名称" }]}>
            <Input placeholder="例如：代码审查助手" />
          </Form.Item>
          <Form.Item className="assistant-template-editor__half" name="description" label="描述（可选）">
            <Input placeholder="一句话说明这个操作适合做什么" />
          </Form.Item>
          </section>
          <section className="assistant-template-editor__card" aria-label="执行方式">
          <div className="assistant-template-editor__section-heading">
            <span className="assistant-template-editor__step">02</span>
            <div><h3>执行方式</h3><p>选择操作类型，设置需要执行的内容。</p></div>
          </div>
          <Form.Item
            name="entryKind"
            className={watchedEntryKind === "dispatch_direct" ? "assistant-template-editor__half" : undefined}
            label="操作类型"
            rules={[{ required: true, message: "需要选择入口类型" }]}
          >
            <Select
              options={ASSISTANT_ENTRY_KIND_OPTIONS.map((item) => ({
                value: item.value,
                label: item.label,
              }))}
            />
          </Form.Item>
          {watchedEntryKind === "dispatch_direct" ? (
            <>
              <Form.Item
                name="engineId"
                className="assistant-template-editor__half"
                label="运行环境"
                rules={[{ required: true, message: "需要选择运行环境" }]}
                extra="选择用于执行此操作的 Agent。"
              >
                <Select options={engineOptions} placeholder="优先选择 Claude Code" />
              </Form.Item>
              <Form.Item
                name="systemPrompt"
                label="任务指令（可选）"
                extra="说明希望 Agent 如何完成任务，支持 Markdown。"
              >
                <Input.TextArea rows={5} placeholder="例如：审查当前代码变更，说明潜在问题并提出改进建议。" />
              </Form.Item>
              <details className="assistant-template-editor__advanced">
                <summary><span>高级设置</span><small>模型、技能和 MCP</small></summary>
                <div className="assistant-template-editor__advanced-content">
                  <Form.Item name="model" label="指定模型（可选）" extra="留空时使用运行环境的默认模型。">
                    <Input placeholder="例如 claude-sonnet-4-6" />
                  </Form.Item>
                  {bundleLoading ? (
                    <div className="assistant-template-bundle-fields">
                      <Typography.Text type="secondary">读取技能和 MCP 配置…</Typography.Text>
                    </div>
                  ) : (
                    <AssistantTemplateBundleFields
                      skillBundle={skillBundle}
                      mcpBundle={mcpBundle}
                      onSkillBundleChange={setSkillBundle}
                      onMcpBundleChange={setMcpBundle}
                    />
                  )}
                </div>
              </details>
            </>
          ) : null}
          {watchedEntryKind === "open_link" ? (
            <Form.Item
              name="entryUrl"
              label="链接地址"
              rules={[
                { required: true, message: "需要填写链接地址" },
                {
                  validator: async (_, value: string | undefined) => {
                    const trimmed = (value ?? "").trim();
                    if (!trimmed) return;
                    if (!/^https?:\/\//i.test(trimmed)) {
                      throw new Error("链接需以 http:// 或 https:// 开头");
                    }
                  },
                },
              ]}
            >
              <Input placeholder="https://example.com/docs" />
            </Form.Item>
          ) : null}
          {watchedEntryKind === "run_workflow" ? (
            <>
              <Form.Item
                name="entryWorkflowId"
                label="团队工作流（可选）"
                help="留空时直接执行；选择后按该工作流派发。"
              >
                <Select
                  allowClear
                  options={workflowOptions}
                  placeholder={workflowOptions.length > 0 ? "选择要执行的工作流（可留空）" : "请先在「工作流」中创建工作流"}
                  showSearch
                  optionFilterProp="label"
                />
              </Form.Item>
              <Form.Item
                name="systemPrompt"
                label="执行提示词（可选）"
                help="分发到工作流时发送的 Markdown 提示；留空则使用默认文案。"
              >
                <Input.TextArea rows={4} placeholder="请按该工作流完成本轮任务…" />
              </Form.Item>
            </>
          ) : null}
          {watchedEntryKind === "run_script" ? (
            <>
              <Form.Item
                name="scriptSource"
                label="脚本来源"
                rules={[{ required: true, message: "请选择脚本来源" }]}
              >
                <Segmented
                  block
                  size="small"
                  options={[
                    { label: "内联脚本", value: "inline" },
                    { label: "仓库文件", value: "file" },
                  ]}
                />
              </Form.Item>
              {watchedScriptSource === "file" ? (
                <Form.Item
                  name="entryScriptFilePath"
                  label="执行文件"
                  rules={[{ required: true, message: "请选择执行文件" }]}
                  help={
                    activeRepositoryPath?.trim()
                      ? "从仓库目录树选择文件；执行时在所选仓库根目录用 zsh 运行。"
                      : "请先在左栏选择目标仓库，再从目录树选择执行文件。"
                  }
                >
                  <ScheduledTaskScriptFileSelect repositoryPath={activeRepositoryPath ?? ""} />
                </Form.Item>
              ) : (
                <Form.Item
                  name="entryScript"
                  label="脚本内容"
                  rules={[{ required: true, message: "需要填写脚本内容" }]}
                  help="在仓库根目录通过 zsh 执行；支持多行脚本与引号。执行前请先在左栏选择目标仓库。"
                >
                  <Input.TextArea rows={5} placeholder={"bun test\n# 或多行 Shell 脚本"} />
                </Form.Item>
              )}
            </>
          ) : null}
          </section>
        </Form>
      </Drawer>
    </>
  );
}
