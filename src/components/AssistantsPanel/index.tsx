import {
  AppstoreAddOutlined,
  BranchesOutlined,
  CodeOutlined,
  CopyOutlined,
  FolderOutlined,
  LinkOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PushpinOutlined,
  ReloadOutlined,
  SearchOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from "@ant-design/icons";
import {
  App,
  AutoComplete,
  Button,
  Drawer,
  Empty,
  Form,
  Input,
  Modal,
  Segmented,
  Select,
  Space,
  Switch,
  Tooltip,
  Typography,
} from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AssistantHubBody } from "../AssistantHubShared/AssistantHubBody";
import type { AssistantHubFilter } from "../AssistantHubShared/groupAssistants";
import { AssistantSettingsDrawer } from "../CockpitSurface/AssistantSettingsDrawer";
import { resolveAssistantKind } from "../CockpitSurface/assistantKind";
import { updateLayoutItem } from "../../constants/sessionQuickActionsLayout";
import { useSessionQuickActionsLayout } from "../../hooks/useSessionQuickActionsLayout";
import { listAgents } from "../../services/agentRegistry";
import {
  deleteAssistant,
  listAssistants,
  saveCustomAssistant,
} from "../../services/assistants";
import { isSafeExternalHref, openExternalUrl } from "../../services/openExternal";
import { setAssistantsCache } from "../../stores/assistantsStore";
import type { DetectedAgent } from "../../types/detectedAgent";
import type { AssistantEntry, AssistantEntryKind, CustomAssistantInput } from "../../types/assistant";
import type { WorkflowTemplateItem } from "../../types";
import {
  resolveAssistantEntryKind,
  resolveAssistantRunScriptSource,
  type AssistantRunScriptSource,
} from "../../utils/assistantTemplateEntry";
import { repositoryFolderBasename } from "../../utils/repositoryType";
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
import { QuickActionTemplateGallery } from "./QuickActionTemplateGallery";
import {
  AVATAR_COLOR_PRESETS,
  buildQuickActionTargetSummary,
  buildUniqueQuickActionName,
  ENTRY_KIND_CARD_META,
  filterQuickActions,
  MODEL_CANDIDATES,
  normalizeExternalUrlInput,
  pickPreferredDefaultEngineId,
  PROMPT_SNIPPETS,
  QUICK_ACTION_PRESETS,
  SCRIPT_SNIPPETS,
  type QuickActionEntryKindFilter,
  type QuickActionPreset,
} from "./quickActionPresets";
import "../CockpitSurface/index.css";
import "./AssistantsPanel.css";

const EMPTY_RUNTIME_BUNDLE: AssistantRuntimeBundle = { disabled: [], custom: [] };

const ENTRY_KIND_FILTER_OPTIONS: { value: QuickActionEntryKindFilter; label: string }[] = [
  { value: "all", label: "全部类型" },
  { value: "dispatch_direct", label: "立即执行" },
  { value: "run_workflow", label: "后台派发" },
  { value: "run_script", label: "执行脚本" },
  { value: "open_link", label: "打开链接" },
];

interface FormValues {
  id?: string;
  name: string;
  description?: string;
  avatarColor?: string | null;
  entryKind: AssistantEntryKind;
  engineId: string;
  systemPrompt?: string;
  model?: string;
  entryUrl?: string;
  entryWorkflowId?: string;
  entryScript?: string;
  scriptSource: AssistantRunScriptSource;
  entryScriptFilePath?: string;
  pinToSessionBar?: boolean;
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

function renderEntryKindIcon(kind: AssistantEntryKind) {
  switch (kind) {
    case "dispatch_direct":
      return <ThunderboltOutlined />;
    case "run_workflow":
      return <BranchesOutlined />;
    case "run_script":
      return <CodeOutlined />;
    case "open_link":
      return <LinkOutlined />;
  }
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
  const [searchKeyword, setSearchKeyword] = useState("");
  const [entryKindFilter, setEntryKindFilter] = useState<QuickActionEntryKindFilter>("all");
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [installingPresetKey, setInstallingPresetKey] = useState<string | null>(null);
  const [importingStarter, setImportingStarter] = useState(false);
  const [editor, setEditor] = useState<{ open: boolean; row?: AssistantEntry }>({ open: false });
  const [settingsAssistantId, setSettingsAssistantId] = useState<string | null>(null);
  const [form] = Form.useForm<FormValues>();
  const [saving, setSaving] = useState(false);
  const [activePresetKey, setActivePresetKey] = useState<string | null>(null);
  const [skillBundle, setSkillBundle] = useState<AssistantRuntimeBundle>(EMPTY_RUNTIME_BUNDLE);
  const [mcpBundle, setMcpBundle] = useState<AssistantRuntimeBundle>(EMPTY_RUNTIME_BUNDLE);
  const [bundleLoading, setBundleLoading] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const dirtyRef = useRef(false);

  const { layout: quickBarLayout, setLayout: setQuickBarLayout, catalog: quickBarCatalog } =
    useSessionQuickActionsLayout();

  const watchedEntryKind = Form.useWatch("entryKind", form) ?? "dispatch_direct";
  const watchedScriptSource = Form.useWatch("scriptSource", form) ?? "inline";
  const watchedAvatarColor = Form.useWatch("avatarColor", form) ?? null;
  const watchedModel = Form.useWatch("model", form) ?? "";
  const watchedEntryUrl = Form.useWatch("entryUrl", form) ?? "";
  const watchedSystemPrompt = Form.useWatch("systemPrompt", form) ?? "";
  const watchedEntryScript = Form.useWatch("entryScript", form) ?? "";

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

  const workflowNameMap = useMemo(
    () =>
      new Map(
        workflowTemplates.map((workflow) => [
          workflow.id,
          workflow.name.trim() || workflow.id,
        ]),
      ),
    [workflowTemplates],
  );

  const existingNames = useMemo(
    () => new Set(list.map((item) => item.name.trim()).filter(Boolean)),
    [list],
  );

  const pinnedIds = useMemo(() => {
    const pinned = new Set<string>();
    for (const item of quickBarLayout.items) {
      if (item.visible && item.zone === "primary") {
        pinned.add(item.id);
      }
    }
    return pinned;
  }, [quickBarLayout]);

  const pinnedAssistantCount = useMemo(
    () => list.filter((item) => pinnedIds.has(item.id)).length,
    [list, pinnedIds],
  );

  const preferredEngineId = useMemo(() => pickPreferredDefaultEngineId(agents), [agents]);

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

  const filteredList = useMemo(
    () => filterQuickActions(list, { keyword: searchKeyword, entryKind: entryKindFilter }),
    [list, searchKeyword, entryKindFilter],
  );

  const hasActiveSearchOrKindFilter =
    searchKeyword.trim().length > 0 || entryKindFilter !== "all";

  const agentEngineIndex = useMemo(() => buildAgentEngineIndex(agents), [agents]);

  const loadTemplateBundles = useCallback(
    async (assistantId: string, hasSavedModel: boolean) => {
      setBundleLoading(true);
      try {
        const runtime = await resolveAssistantRuntime({ assistantId });
        const parsedSkills = parseAssistantRuntimeBundle(runtime.skillBundleJson);
        const parsedMcps = parseAssistantRuntimeBundle(runtime.mcpBundleJson);
        setSkillBundle(parsedSkills);
        setMcpBundle(parsedMcps);
        setAdvancedOpen(
          hasSavedModel || parsedSkills.custom.length > 0 || parsedMcps.custom.length > 0,
        );
      } catch (e) {
        setSkillBundle(EMPTY_RUNTIME_BUNDLE);
        setMcpBundle(EMPTY_RUNTIME_BUNDLE);
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        setBundleLoading(false);
      }
    },
    [message],
  );

  const setAssistantPinned = useCallback(
    (assistantId: string, pinned: boolean) => {
      const next = updateLayoutItem(
        quickBarLayout,
        assistantId,
        { visible: true, zone: pinned ? "primary" : "overflow" },
        quickBarCatalog,
      );
      // 若新创建的条目尚未进入 quickBarCatalog，直接补入布局确保立刻生效。
      const exists = next.items.some((item) => item.id === assistantId);
      const finalLayout = exists
        ? next
        : {
            ...next,
            items: [
              ...next.items,
              { id: assistantId, visible: true, zone: pinned ? ("primary" as const) : ("overflow" as const) },
            ],
          };
      setQuickBarLayout(finalLayout);
    },
    [quickBarLayout, quickBarCatalog, setQuickBarLayout],
  );

  const handleTogglePin = useCallback(
    (assistant: AssistantEntry) => {
      const nextPinned = !pinnedIds.has(assistant.id);
      setAssistantPinned(assistant.id, nextPinned);
      message.success(
        nextPinned
          ? `已固定「${assistant.name}」到会话快捷栏`
          : `已取消固定「${assistant.name}」（仍可在会话「快捷」菜单中使用）`,
      );
    },
    [pinnedIds, setAssistantPinned, message],
  );

  const resetEmptyForm = useCallback(() => {
    setActivePresetKey(null);
    setSkillBundle(EMPTY_RUNTIME_BUNDLE);
    setMcpBundle(EMPTY_RUNTIME_BUNDLE);
    setAdvancedOpen(false);
    dirtyRef.current = false;
    form.setFieldsValue({
      id: undefined,
      name: "",
      description: "",
      avatarColor: null,
      entryKind: "dispatch_direct",
      engineId: preferredEngineId,
      systemPrompt: "",
      model: undefined,
      entryUrl: "",
      entryWorkflowId: undefined,
      entryScript: "",
      scriptSource: "inline",
      entryScriptFilePath: "",
      pinToSessionBar: false,
    });
  }, [form, preferredEngineId]);

  const openCreate = useCallback(() => {
    setEditor({ open: true });
    resetEmptyForm();
  }, [resetEmptyForm]);

  const openCreateWithPreset = useCallback(
    (preset: QuickActionPreset) => {
      setGalleryOpen(false);
      setEditor({ open: true });
      setActivePresetKey(preset.key);
      setSkillBundle(EMPTY_RUNTIME_BUNDLE);
      setMcpBundle(EMPTY_RUNTIME_BUNDLE);
      setAdvancedOpen(false);
      dirtyRef.current = true;
      const uniqueName = buildUniqueQuickActionName(preset.name, existingNames);
      form.setFieldsValue({
        id: undefined,
        name: uniqueName,
        description: preset.description,
        avatarColor: preset.avatarColor,
        entryKind: preset.entryKind,
        engineId: preferredEngineId,
        systemPrompt: preset.systemPrompt ?? "",
        model: undefined,
        entryUrl: preset.entryUrl ?? "",
        entryWorkflowId: undefined,
        entryScript: preset.entryScript ?? "",
        scriptSource: "inline",
        entryScriptFilePath: "",
        pinToSessionBar: false,
      });
    },
    [existingNames, form, preferredEngineId],
  );

  const openEdit = useCallback(
    (row: AssistantEntry) => {
      if (row.source !== "custom" || !row.customId) return;
      setEditor({ open: true, row });
      setActivePresetKey(null);
      dirtyRef.current = false;
      void loadTemplateBundles(row.id, Boolean(row.model?.trim()));
      form.setFieldsValue({
        id: row.customId,
        name: row.name,
        description: row.description,
        avatarColor: row.avatarColor ?? null,
        entryKind: resolveAssistantEntryKind(row),
        engineId: row.engineId,
        systemPrompt: row.systemPrompt ?? "",
        model: row.model ?? undefined,
        entryUrl: row.entryUrl ?? "",
        entryWorkflowId: row.entryWorkflowId ?? undefined,
        entryScript: row.entryScript ?? "",
        scriptSource: resolveAssistantRunScriptSource(row),
        entryScriptFilePath: normalizeScheduledTaskScriptFilePath(row.entryScriptFilePath) ?? "",
        pinToSessionBar: pinnedIds.has(row.id),
      });
    },
    [form, loadTemplateBundles, pinnedIds],
  );

  const forceCloseDrawer = useCallback(() => {
    dirtyRef.current = false;
    setEditor({ open: false });
  }, []);

  const requestCloseDrawer = useCallback(() => {
    if (!dirtyRef.current) {
      forceCloseDrawer();
      return;
    }
    Modal.confirm({
      title: "放弃未保存的修改？",
      content: "当前表单内容尚未保存，关闭后将不会保留本次编辑。",
      okText: "放弃并关闭",
      okButtonProps: { danger: true },
      cancelText: "继续编辑",
      onOk: () => forceCloseDrawer(),
    });
  }, [forceCloseDrawer]);

  const applyPreset = useCallback(
    (preset: QuickActionPreset) => {
      setActivePresetKey(preset.key);
      dirtyRef.current = true;
      const uniqueName = buildUniqueQuickActionName(preset.name, existingNames);
      form.setFieldsValue({
        name: uniqueName,
        description: preset.description,
        avatarColor: preset.avatarColor,
        entryKind: preset.entryKind,
        systemPrompt: preset.systemPrompt ?? "",
        entryScript: preset.entryScript ?? "",
        scriptSource: "inline",
        entryUrl: preset.entryUrl ?? "",
      });
    },
    [existingNames, form],
  );

  const handleQuickInstallPreset = useCallback(
    async (preset: QuickActionPreset) => {
      if (preset.needsCustomization) {
        openCreateWithPreset(preset);
        return;
      }
      setInstallingPresetKey(preset.key);
      try {
        const name = buildUniqueQuickActionName(preset.name, existingNames);
        const input: CustomAssistantInput = {
          name,
          description: preset.description,
          avatarColor: preset.avatarColor,
          engineId: preset.entryKind === "dispatch_direct" ? preferredEngineId : "claude",
          systemPrompt: preset.systemPrompt ?? "",
          model: null,
          entryKind: preset.entryKind,
          entryUrl: preset.entryUrl ?? "",
          entryWorkflowId: null,
          entryScript: preset.entryScript ?? "",
          entryScriptFilePath: "",
        };
        const saved = await saveCustomAssistant(input);
        await fetchAll();
        message.success(`已添加快捷操作「${saved.name}」`);
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        setInstallingPresetKey(null);
      }
    },
    [existingNames, fetchAll, message, openCreateWithPreset, preferredEngineId],
  );

  const handleImportStarterPack = useCallback(async () => {
    const candidates = QUICK_ACTION_PRESETS.filter(
      (preset) => preset.starter && !preset.needsCustomization && !existingNames.has(preset.name),
    );
    if (candidates.length === 0) {
      message.info("常用套件中的快捷操作已全部存在");
      return;
    }
    setImportingStarter(true);
    try {
      const takenNames = new Set(existingNames);
      let imported = 0;
      for (const preset of candidates) {
        const name = buildUniqueQuickActionName(preset.name, takenNames);
        takenNames.add(name);
        await saveCustomAssistant({
          name,
          description: preset.description,
          avatarColor: preset.avatarColor,
          engineId: preset.entryKind === "dispatch_direct" ? preferredEngineId : "claude",
          systemPrompt: preset.systemPrompt ?? "",
          model: null,
          entryKind: preset.entryKind,
          entryUrl: preset.entryUrl ?? "",
          entryWorkflowId: null,
          entryScript: preset.entryScript ?? "",
          entryScriptFilePath: "",
        });
        imported += 1;
      }
      await fetchAll();
      setGalleryOpen(false);
      message.success(`已一键导入 ${imported} 个常用快捷操作`);
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setImportingStarter(false);
    }
  }, [existingNames, fetchAll, message, preferredEngineId]);

  const handleDuplicate = useCallback(
    async (row: AssistantEntry) => {
      try {
        const entryKind = resolveAssistantEntryKind(row);
        const name = buildUniqueQuickActionName(row.name, existingNames, { suffix: "副本" });
        const saved = await saveCustomAssistant({
          name,
          description: row.description,
          avatarColor: row.avatarColor ?? null,
          engineId: row.engineId || preferredEngineId,
          systemPrompt: row.systemPrompt ?? "",
          model: row.model ?? null,
          entryKind,
          entryUrl: row.entryUrl ?? "",
          entryWorkflowId: row.entryWorkflowId ?? null,
          entryScript: row.entryScript ?? "",
          entryScriptFilePath: normalizeScheduledTaskScriptFilePath(row.entryScriptFilePath) ?? "",
        });
        await fetchAll();
        message.success(`已复制快捷操作「${saved.name}」`);
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      }
    },
    [existingNames, fetchAll, message, preferredEngineId],
  );

  const appendPromptSnippet = useCallback(
    (snippet: string) => {
      const current = (form.getFieldValue("systemPrompt") as string | undefined) ?? "";
      const next = current.trim() ? `${current.trimEnd()}\n${snippet}` : snippet;
      form.setFieldValue("systemPrompt", next);
      dirtyRef.current = true;
    },
    [form],
  );

  const applyScriptSnippet = useCallback(
    (command: string) => {
      const current = (form.getFieldValue("entryScript") as string | undefined) ?? "";
      const next = current.trim() ? `${current.trimEnd()}\n${command}` : command;
      form.setFieldValue("entryScript", next);
      dirtyRef.current = true;
    },
    [form],
  );

  const handleTestOpenUrl = useCallback(async () => {
    const normalized = normalizeExternalUrlInput(watchedEntryUrl);
    if (normalized !== watchedEntryUrl) {
      form.setFieldValue("entryUrl", normalized);
    }
    if (!normalized || !isSafeExternalHref(normalized)) {
      message.warning("请先填写以 http:// 或 https:// 开头的有效链接");
      return;
    }
    try {
      await openExternalUrl(normalized);
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e));
    }
  }, [watchedEntryUrl, form, message]);

  const performSave = useCallback(
    async (opts?: { asCopy?: boolean; runAfterSave?: boolean }) => {
      try {
        const currentUrl = form.getFieldValue("entryUrl") as string | undefined;
        if (currentUrl) {
          const normalizedUrl = normalizeExternalUrlInput(currentUrl);
          if (normalizedUrl !== currentUrl) {
            form.setFieldValue("entryUrl", normalizedUrl);
          }
        }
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
        const targetName = opts?.asCopy
          ? buildUniqueQuickActionName(v.name.trim(), existingNames, { suffix: "副本" })
          : v.name.trim();
        const input: CustomAssistantInput = {
          id: opts?.asCopy ? undefined : v.id,
          name: targetName,
          description: (v.description ?? "").trim(),
          avatarColor: v.avatarColor ?? null,
          engineId: entryKind === "dispatch_direct" ? v.engineId.trim() : "claude",
          systemPrompt: (v.systemPrompt ?? "").trim(),
          model: v.model?.trim() ? v.model.trim() : null,
          entryKind,
          entryUrl: normalizeExternalUrlInput(v.entryUrl ?? ""),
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
        if (typeof v.pinToSessionBar === "boolean") {
          const wasPinned = pinnedIds.has(saved.id);
          if (v.pinToSessionBar !== wasPinned) {
            setAssistantPinned(saved.id, v.pinToSessionBar);
          }
        }
        await fetchAll();
        message.success(
          opts?.asCopy
            ? `已另存副本「${saved.name}」`
            : editor.row
              ? `已更新快捷操作「${saved.name}」`
              : `已创建快捷操作「${saved.name}」`,
        );
        forceCloseDrawer();
        if (opts?.runAfterSave && onActivateAssistant) {
          void onActivateAssistant(saved);
        }
      } catch (e) {
        if (e instanceof Error) message.error(e.message);
      } finally {
        setSaving(false);
      }
    },
    [
      form,
      message,
      fetchAll,
      forceCloseDrawer,
      skillBundle,
      mcpBundle,
      editor.row,
      onActivateAssistant,
      existingNames,
      pinnedIds,
      setAssistantPinned,
    ],
  );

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
            message.success(`已删除快捷操作「${row.name}」`);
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

  const advancedSummaryText = useMemo(() => {
    const parts: string[] = [];
    if (watchedModel.trim()) parts.push(`模型：${watchedModel.trim()}`);
    if (skillBundle.custom.length > 0) parts.push(`${skillBundle.custom.length} 个技能`);
    if (mcpBundle.custom.length > 0) parts.push(`${mcpBundle.custom.length} 个 MCP`);
    return parts.length > 0 ? parts.join(" · ") : "模型、技能和 MCP（可选）";
  }, [watchedModel, skillBundle.custom.length, mcpBundle.custom.length]);

  const activeRepoName = useMemo(
    () => (activeRepositoryPath?.trim() ? repositoryFolderBasename(activeRepositoryPath.trim()) : null),
    [activeRepositoryPath],
  );

  const canRunAfterSave =
    Boolean(onActivateAssistant) &&
    (watchedEntryKind === "open_link" || Boolean(activeRepositoryPath?.trim()));

  const toolbarContent = (
    <div className="app-assistants-panel__toolbar-row">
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

      {list.length > 0 ? (
        <div className="app-assistants-panel__filters">
          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索名称、指令或脚本…"
            value={searchKeyword}
            onChange={(e) => setSearchKeyword(e.target.value)}
            className="app-assistants-panel__search"
            aria-label="搜索快捷操作"
          />
          <Select<QuickActionEntryKindFilter>
            size="small"
            value={entryKindFilter}
            onChange={setEntryKindFilter}
            options={ENTRY_KIND_FILTER_OPTIONS}
            className="app-assistants-panel__kind-select"
            aria-label="按类型筛选快捷操作"
          />
        </div>
      ) : null}
    </div>
  );

  const contextStrip =
    list.length > 0 ? (
      <div className="app-assistants-panel__context-bar">
        <span className="app-assistants-panel__context-item">
          <FolderOutlined />
          {activeRepoName ? (
            <>
              当前执行仓库：<strong>{activeRepoName}</strong>
            </>
          ) : (
            <span>未选择仓库（链接类可直接打开，指令/脚本需在左栏选择仓库）</span>
          )}
        </span>
        <span className="app-assistants-panel__context-item">
          <PushpinOutlined />
          已固定 <strong>{pinnedAssistantCount}</strong> 个到会话快捷栏
        </span>
      </div>
    ) : null;

  const emptyContent = useMemo(() => {
    if (list.length === 0 && (filter === "all" || filter === "custom")) {
      return (
        <QuickActionTemplateGallery
          variant="empty"
          existingNames={existingNames}
          installingKey={installingPresetKey}
          importingStarter={importingStarter}
          onQuickInstall={(preset) => void handleQuickInstallPreset(preset)}
          onCustomizePreset={openCreateWithPreset}
          onImportStarterPack={() => void handleImportStarterPack()}
          onCreateBlank={openCreate}
        />
      );
    }
    if (list.length > 0 && hasActiveSearchOrKindFilter) {
      return (
        <div className="app-assistants-panel__empty-card">
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="没有匹配当前筛选条件的快捷操作"
          >
            <Button
              size="small"
              onClick={() => {
                setSearchKeyword("");
                setEntryKindFilter("all");
              }}
            >
              清空筛选条件
            </Button>
          </Empty>
        </div>
      );
    }
    if (filter === "builtin") {
      return (
        <div className="app-assistants-panel__empty-card">
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="暂无内置快捷操作，可从推荐模板一键导入常用研发场景"
          >
            <Space size={8}>
              <Button size="small" type="primary" onClick={() => setGalleryOpen(true)}>
                浏览推荐模板
              </Button>
              <Button size="small" onClick={openCreate}>
                新增快捷操作
              </Button>
            </Space>
          </Empty>
        </div>
      );
    }
    return undefined;
  }, [
    list.length,
    filter,
    existingNames,
    installingPresetKey,
    importingStarter,
    handleQuickInstallPreset,
    openCreateWithPreset,
    handleImportStarterPack,
    openCreate,
    hasActiveSearchOrKindFilter,
  ]);

  return (
    <>
      <AuthorPanelPageShell
        className="app-assistants-panel author-panel-page--hub-body"
        id="assistants"
        icon={<UserOutlined />}
        title="快捷操作"
        subtitle="将高频 Agent 指令、后台工作流、仓库脚本与常用网页沉淀为一键入口，在会话快捷栏与 HUD 随时触发"
        actions={
          <>
            <Button
              title="从推荐模板一键添加"
              size="small"
              icon={<AppstoreAddOutlined />}
              onClick={() => setGalleryOpen(true)}
            >
              推荐模板
            </Button>
            <Button
              title="同步快捷操作"
              size="small"
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => void fetchAll()}
            >
              同步快捷操作
            </Button>
            <Button
              title="新增快捷操作"
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              onClick={openCreate}
            >
              新增快捷操作
            </Button>
          </>
        }
        toolbar={toolbarContent}
        toolbarLayout="stacked"
      >
        <AssistantHubBody
          assistants={filteredList}
          filter={filter}
          loading={loading}
          mode="manage"
          header={contextStrip}
          emptyContent={emptyContent}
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
            const supportsRuntimeSettings =
              entryKind === "dispatch_direct" || entryKind === "run_workflow";
            return {
              disabled,
              disabledHint,
              targetSummary: buildQuickActionTargetSummary(assistant, workflowNameMap),
              pinned: pinnedIds.has(assistant.id),
              onTogglePin: () => handleTogglePin(assistant),
              onDuplicate: () => void handleDuplicate(assistant),
              onSelect:
                onActivateAssistant || onOpenAssistant ? () => handleActivate(assistant) : undefined,
              onOpenSettings: supportsRuntimeSettings
                ? () => setSettingsAssistantId(assistant.id)
                : undefined,
              onEdit: assistant.source === "custom" ? () => openEdit(assistant) : undefined,
              onDelete: () => handleDelete(assistant),
            };
          }}
        />
      </AuthorPanelPageShell>

      <Drawer
        title="推荐快捷操作模板库"
        className="assistant-template-gallery-drawer"
        open={galleryOpen}
        onClose={() => setGalleryOpen(false)}
        size="large"
        styles={{ wrapper: { width: "min(760px, 100vw)" } }}
        destroyOnHidden
      >
        <QuickActionTemplateGallery
          variant="drawer"
          existingNames={existingNames}
          installingKey={installingPresetKey}
          importingStarter={importingStarter}
          onQuickInstall={(preset) => void handleQuickInstallPreset(preset)}
          onCustomizePreset={openCreateWithPreset}
          onImportStarterPack={() => void handleImportStarterPack()}
        />
      </Drawer>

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
        onClose={requestCloseDrawer}
        size="large"
        styles={{ wrapper: { width: "min(740px, 100vw)" } }}
        destroyOnHidden
        footer={
          <div className="assistant-template-editor__footer">
            <div className="assistant-template-editor__footer-left">
              {editor.row ? (
                <Button
                  icon={<CopyOutlined />}
                  disabled={saving}
                  onClick={() => void performSave({ asCopy: true })}
                >
                  另存为副本
                </Button>
              ) : (
                <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
                  提示：支持 ⌘/Ctrl + Enter 快速保存
                </Typography.Text>
              )}
            </div>
            <div className="assistant-template-editor__footer-right">
              <Button onClick={requestCloseDrawer}>取消</Button>
              {onActivateAssistant ? (
                <Tooltip
                  title={
                    canRunAfterSave
                      ? activeRepoName && watchedEntryKind !== "open_link"
                        ? `保存后立即在「${activeRepoName}」中试运行一次`
                        : "保存后立即执行一次此快捷操作"
                      : "请先在左栏选择目标仓库后再试运行"
                  }
                >
                  <Button
                    icon={<PlayCircleOutlined />}
                    disabled={!canRunAfterSave || saving}
                    onClick={() => void performSave({ runAfterSave: true })}
                  >
                    保存并试运行
                  </Button>
                </Tooltip>
              ) : null}
              <Button type="primary" loading={saving} onClick={() => void performSave()}>
                保存
              </Button>
            </div>
          </div>
        }
      >
        <div
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !saving) {
              e.preventDefault();
              void performSave();
            }
          }}
        >
          <Form
            form={form}
            layout="vertical"
            requiredMark={false}
            size="middle"
            className="assistant-template-editor__form"
            onValuesChange={() => {
              dirtyRef.current = true;
            }}
          >
            <Form.Item name="id" hidden>
              <Input />
            </Form.Item>

            <div className="assistant-template-editor__intro">
              <span
                className="assistant-template-editor__intro-icon"
                style={
                  watchedAvatarColor
                    ? { background: `${watchedAvatarColor}1A`, color: watchedAvatarColor }
                    : undefined
                }
              >
                {renderEntryKindIcon(watchedEntryKind)}
              </span>
              <div>
                <strong>{editor.row ? "完善快捷操作" : "创建你的快捷操作"}</strong>
                <p>把高频任务、脚本或常用网页保存为一键入口，在任意会话与 HUD 浮窗中随时触发。</p>
              </div>
            </div>

            {!editor.row ? (
              <div className="assistant-template-editor__presets">
                <div className="assistant-template-editor__presets-head">
                  <span>快速开始：选择一个常用场景模板（可继续自由修改）</span>
                  {activePresetKey ? (
                    <Button size="small" type="link" style={{ padding: 0, height: "auto" }} onClick={resetEmptyForm}>
                      清空重填
                    </Button>
                  ) : null}
                </div>
                <div className="assistant-template-editor__presets-list">
                  {QUICK_ACTION_PRESETS.map((preset) => (
                    <button
                      key={preset.key}
                      type="button"
                      className={`assistant-template-editor__preset-btn${
                        activePresetKey === preset.key
                          ? " assistant-template-editor__preset-btn--active"
                          : ""
                      }`}
                      onClick={() => applyPreset(preset)}
                    >
                      <span>{preset.label}</span>
                      <span className="assistant-template-editor__preset-badge">{preset.badge}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <section className="assistant-template-editor__card" aria-label="基本信息">
              <div className="assistant-template-editor__section-heading">
                <span className="assistant-template-editor__step">01</span>
                <div>
                  <h3>基本信息</h3>
                  <p>给操作起个容易识别的名字、简介与图标色。</p>
                </div>
              </div>

              <Form.Item
                className="assistant-template-editor__half"
                name="name"
                label="操作名称"
                rules={[
                  { required: true, message: "需要填写操作名称" },
                  {
                    validator: async (_, value: string | undefined) => {
                      const trimmed = (value ?? "").trim();
                      if (!trimmed) return;
                      const dup = list.find(
                        (item) =>
                          item.name.trim() === trimmed && item.id !== editor.row?.id,
                      );
                      if (dup) {
                        throw new Error(`已存在名为「${trimmed}」的快捷操作，请换一个名称`);
                      }
                    },
                  },
                ]}
              >
                <Input placeholder="例如：代码变更审查" maxLength={40} showCount />
              </Form.Item>

              <Form.Item
                className="assistant-template-editor__half"
                name="description"
                label="描述（可选）"
              >
                <Input placeholder="一句话说明这个操作适合做什么" maxLength={80} />
              </Form.Item>

              <Form.Item name="avatarColor" label="标识色（可选）">
                <div className="assistant-template-editor__color-row" role="radiogroup" aria-label="选择标识色">
                  {AVATAR_COLOR_PRESETS.map((swatch) => {
                    const active = (watchedAvatarColor ?? null) === swatch.value;
                    return (
                      <Tooltip key={swatch.label} title={swatch.label}>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={active}
                          aria-label={swatch.label}
                          className={`assistant-template-editor__color-dot${
                            active ? " assistant-template-editor__color-dot--active" : ""
                          }${swatch.value === null ? " assistant-template-editor__color-dot--default" : ""}`}
                          style={swatch.value ? { background: swatch.value } : undefined}
                          onClick={() => {
                            form.setFieldValue("avatarColor", swatch.value);
                            dirtyRef.current = true;
                          }}
                        >
                          {swatch.value === null ? "默" : null}
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>
              </Form.Item>

              <div className="assistant-template-editor__pin-row">
                <div className="assistant-template-editor__pin-toggle">
                  <div>
                    <div className="assistant-template-editor__pin-title">固定到会话快捷栏</div>
                    <div className="assistant-template-editor__pin-desc">
                      开启后直接展示在会话输入框上方的快捷主栏，无需点开「快捷」菜单即可一键触发
                    </div>
                  </div>
                  <Form.Item name="pinToSessionBar" valuePropName="checked" noStyle>
                    <Switch size="small" aria-label="固定到会话快捷栏" />
                  </Form.Item>
                </div>
              </div>
            </section>

            <section className="assistant-template-editor__card" aria-label="执行方式">
              <div className="assistant-template-editor__section-heading">
                <span className="assistant-template-editor__step">02</span>
                <div>
                  <h3>执行方式</h3>
                  <p>选择触发后的执行形态，并配置指令、脚本或链接。</p>
                </div>
              </div>

              <Form.Item
                name="entryKind"
                label="操作类型"
                rules={[{ required: true, message: "需要选择入口类型" }]}
              >
                <div className="assistant-template-editor__kind-grid" role="radiogroup" aria-label="操作类型">
                  {ENTRY_KIND_CARD_META.map((opt) => {
                    const active = watchedEntryKind === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`assistant-template-editor__kind-card${
                          active ? " assistant-template-editor__kind-card--active" : ""
                        }`}
                        onClick={() => {
                          form.setFieldValue("entryKind", opt.value);
                          dirtyRef.current = true;
                        }}
                      >
                        <span className="assistant-template-editor__kind-icon">
                          {renderEntryKindIcon(opt.value)}
                        </span>
                        <div>
                          <div className="assistant-template-editor__kind-title">{opt.label}</div>
                          <div className="assistant-template-editor__kind-desc">{opt.shortDesc}</div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </Form.Item>

              {watchedEntryKind === "dispatch_direct" ? (
                <>
                  <Form.Item
                    name="engineId"
                    label="运行环境"
                    rules={[{ required: true, message: "需要选择运行环境" }]}
                    extra="选择用于执行此操作的 Agent，已自动默认挑选本机就绪环境。"
                  >
                    <Select options={engineOptions} placeholder="优先选择已探测就绪的运行环境" />
                  </Form.Item>

                  <Form.Item
                    name="systemPrompt"
                    label="任务指令"
                    extra="说明希望 Agent 如何完成任务，支持 Markdown；留空将使用默认通用提示词。"
                  >
                    <div>
                      <Input.TextArea
                        rows={5}
                        showCount
                        maxLength={6000}
                        placeholder="例如：审查当前代码变更，说明潜在问题并提出改进建议。"
                        value={watchedSystemPrompt}
                        onChange={(e) => {
                          form.setFieldValue("systemPrompt", e.target.value);
                          dirtyRef.current = true;
                        }}
                      />
                      <div className="assistant-template-editor__snippet-bar">
                        {PROMPT_SNIPPETS.map((item) => (
                          <button
                            key={item.label}
                            type="button"
                            className="assistant-template-editor__snippet-chip"
                            onClick={() => appendPromptSnippet(item.text)}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </Form.Item>

                  <details
                    className="assistant-template-editor__advanced"
                    open={advancedOpen}
                    onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
                  >
                    <summary>
                      <span>高级设置</span>
                      <small>{advancedSummaryText}</small>
                    </summary>
                    <div className="assistant-template-editor__advanced-content">
                      <Form.Item
                        name="model"
                        label="指定模型（可选）"
                        extra="可从常见模型快速选择，或直接输入自定义模型 ID；留空使用运行环境默认模型。"
                      >
                        <AutoComplete
                          allowClear
                          options={MODEL_CANDIDATES}
                          placeholder="例如 claude-sonnet-4-6"
                          filterOption={(inputValue, option) =>
                            (option?.value ?? "")
                              .toLowerCase()
                              .includes(inputValue.trim().toLowerCase()) ||
                            (option?.label ?? "")
                              .toLowerCase()
                              .includes(inputValue.trim().toLowerCase())
                          }
                        />
                      </Form.Item>
                      {bundleLoading ? (
                        <div className="assistant-template-bundle-fields">
                          <Typography.Text type="secondary">读取技能和 MCP 配置…</Typography.Text>
                        </div>
                      ) : (
                        <AssistantTemplateBundleFields
                          skillBundle={skillBundle}
                          mcpBundle={mcpBundle}
                          onSkillBundleChange={(next) => {
                            setSkillBundle(next);
                            dirtyRef.current = true;
                          }}
                          onMcpBundleChange={(next) => {
                            setMcpBundle(next);
                            dirtyRef.current = true;
                          }}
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
                  extra="支持直接粘贴域名（失焦自动补齐 https://），点击快捷操作时将在系统默认浏览器打开。"
                  rules={[
                    { required: true, message: "需要填写链接地址" },
                    {
                      validator: async (_, value: string | undefined) => {
                        const normalized = normalizeExternalUrlInput(value ?? "");
                        if (!normalized) return;
                        if (!/^https?:\/\/.+/i.test(normalized)) {
                          throw new Error("链接需以 http:// 或 https:// 开头");
                        }
                      },
                    },
                  ]}
                >
                  <Space.Compact style={{ width: "100%" }}>
                    <Input
                      placeholder="https://example.com/docs"
                      value={watchedEntryUrl}
                      onChange={(e) => {
                        form.setFieldValue("entryUrl", e.target.value);
                        dirtyRef.current = true;
                      }}
                      onBlur={() => {
                        const normalized = normalizeExternalUrlInput(watchedEntryUrl);
                        if (normalized && normalized !== watchedEntryUrl) {
                          form.setFieldValue("entryUrl", normalized);
                        }
                      }}
                    />
                    <Button
                      icon={<LinkOutlined />}
                      onClick={() => void handleTestOpenUrl()}
                    >
                      测试打开
                    </Button>
                  </Space.Compact>
                </Form.Item>
              ) : null}

              {watchedEntryKind === "run_workflow" ? (
                <>
                  <Form.Item
                    name="entryWorkflowId"
                    label="团队工作流（可选）"
                    extra="留空时创建独立后台 Worker 会话执行；选择后按该团队工作流编排派发。"
                  >
                    <Select
                      allowClear
                      options={workflowOptions}
                      placeholder={
                        workflowOptions.length > 0
                          ? "选择要执行的工作流（可留空）"
                          : "请先在「工作流」中创建工作流"
                      }
                      showSearch
                      optionFilterProp="label"
                    />
                  </Form.Item>
                  <Form.Item
                    name="systemPrompt"
                    label="执行提示词（可选）"
                    extra="派发到后台或工作流时发送的 Markdown 提示；留空则使用默认文案。"
                  >
                    <div>
                      <Input.TextArea
                        rows={4}
                        showCount
                        maxLength={6000}
                        placeholder="请按该工作流完成本轮任务…"
                        value={watchedSystemPrompt}
                        onChange={(e) => {
                          form.setFieldValue("systemPrompt", e.target.value);
                          dirtyRef.current = true;
                        }}
                      />
                      <div className="assistant-template-editor__snippet-bar">
                        {PROMPT_SNIPPETS.map((item) => (
                          <button
                            key={item.label}
                            type="button"
                            className="assistant-template-editor__snippet-chip"
                            onClick={() => appendPromptSnippet(item.text)}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    </div>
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
                      extra={
                        activeRepositoryPath?.trim()
                          ? "从仓库目录树选择脚本文件；执行时在所选仓库根目录用 zsh 运行。"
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
                      extra="在仓库根目录通过 zsh 后台执行，支持多行命令（粘贴的 Markdown 代码块外壳会自动剥离）。"
                    >
                      <div>
                        <Input.TextArea
                          className="assistant-template-editor__code-input"
                          rows={5}
                          placeholder={"bun test\n# 或多行 Shell 脚本"}
                          value={watchedEntryScript}
                          onChange={(e) => {
                            form.setFieldValue("entryScript", e.target.value);
                            dirtyRef.current = true;
                          }}
                        />
                        <div className="assistant-template-editor__snippet-bar">
                          {SCRIPT_SNIPPETS.map((item) => (
                            <button
                              key={item.label}
                              type="button"
                              className="assistant-template-editor__snippet-chip"
                              onClick={() => applyScriptSnippet(item.command)}
                            >
                              + {item.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </Form.Item>
                  )}
                </>
              ) : null}
            </section>
          </Form>
        </div>
      </Drawer>
    </>
  );
}
