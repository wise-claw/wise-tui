import { resolveCodexComposerModelDisplay } from "../../utils/codexComposerModelDisplay";
import { DeleteOutlined } from "@ant-design/icons";
import { Dropdown, Input, Modal, Spin, message, type MenuProps } from "antd";
import { HoverHint } from "../shared/HoverHint";
import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { getClaudeModelPickerOptions } from "../../services/claude";
import { listCodexModels, type CodexModelListItem } from "../../services/codex";
import { listCursorModels, type CursorModelListItem } from "../../services/cursorAgent";
import { listOpencodeModels, type OpencodeModelListItem } from "../../services/opencode";
import { listGeminiModels, type GeminiModelListItem } from "../../services/gemini";
import { listQoderModels, type QoderModelListItem } from "../../services/qoder";
import { listAntigravityModels, type AntigravityModelListItem } from "../../services/antigravity";
import {
  listDeepSeekModels,
  type DeepseekHarnessConfig,
  type DeepSeekModelListItem,
} from "../../services/deepseek";
import { listCodeBuddyModels, type CodeBuddyModelListItem } from "../../services/codebuddy";
import {
  applyClaudeModelProfile,
  applyClaudeRuntimeModel,
  clearCodexUserSettings,
  dispatchClaudeUserSettingsChanged,
  dispatchModelProfileStoreChanged,
  getClaudeModelProfileStore,
  WISE_CLAUDE_USER_SETTINGS_CHANGED,
  WISE_OPEN_MODEL_PICKER,
  type ClaudeUserSettingsChangedDetail,
} from "../../services/claudeModelProfiles";
import { CURSOR_SDK_DEFAULT_MODEL } from "../../constants/cursorSdk";
import { useModelProfileSwitcher } from "../../hooks/useClaudeModelProfileStore";
import { getCachedModelProfileStore, seedModelProfileStoreCache } from "../../stores/modelProfileStoreCache";
import type { ClaudeSession } from "../../types";
import type { ClaudeModelProfile, ModelProfileEngine } from "../../types/claudeModelProfile";
import {
  normalizeModelProfileEngine,
  resolveActiveModelProfileId,
  resolveEffectiveModelForProfileEngine,
} from "../../types/claudeModelProfile";
import {
  formatModelProfileDropdownPartsTitle,
  resolveActiveModelProfileComposerBarLabel,
  resolveModelProfileDropdownParts,
  resolveModelProfileDropdownLabelByModelId,
} from "../../utils/modelProfileDisplay";
import {
  ComposerModelPickerBarLabel,
  ComposerModelPickerMenuLabel,
  splitFlatModelDropdownLabel,
} from "./ComposerModelPickerMenuLabel";
import {
  buildCursorModelPickerOptions,
  formatCursorModelLabel,
  isCursorSdkModelId,
  resolveCursorComposerModel,
} from "../../utils/cursorModel";
import { fromComposerModelMenuKey, toComposerModelMenuKey } from "../../utils/composerModelMenuKey";
import {
  OPENCODE_DEFAULT_MODEL,
  buildOpencodeModelPickerOptions,
  formatOpencodeModelLabel,
  isOpencodeModelId,
  matchesOpencodeModelPickerFilter,
  type OpencodeModelPickerOption,
} from "../../utils/opencodeModel";
import {
  buildCodexModelPickerOptions,
  formatCodexModelLabel,
  isCodexModelId,
  matchesCodexModelPickerFilter,
  mergeCodexKnownModels,
  resolveCodexComposerModel,
  type CodexModelPickerOption,
} from "../../utils/codexModel";
import {
  GEMINI_DEFAULT_MODEL,
  buildGeminiModelPickerOptions,
  formatGeminiModelLabel,
  isGeminiModelId,
  matchesGeminiModelPickerFilter,
} from "../../utils/geminiModel";
import {
  QODER_DEFAULT_MODEL,
  buildQoderModelPickerOptions,
  formatQoderModelLabel,
  isQoderModelId,
  matchesQoderModelPickerFilter,
} from "../../utils/qoderModel";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  buildAntigravityModelPickerOptions,
  formatAntigravityModelLabel,
  isAntigravityModelId,
  matchesAntigravityModelPickerFilter,
} from "../../utils/antigravityModel";
import {
  DEEPSEEK_DEFAULT_MODEL,
  buildDeepSeekModelPickerOptions,
  formatDeepSeekModelLabel,
  isDeepSeekModelId,
} from "../../utils/deepseekModel";
import {
  CODEBUDDY_DEFAULT_MODEL,
  buildCodeBuddyModelPickerOptions,
  formatCodeBuddyModelLabel,
  isCodeBuddyModelId,
} from "../../utils/codebuddyModel";
import {
  buildClaudeModelPickerOptions,
  formatClaudeModelLabel,
  isClaudeProfileModelId,
  isKnownClaudePickerModel,
} from "../../utils/claudeModel";
import {
  normalizeSessionExecutionEngine,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import { createLatestTaskQueue, type LatestTaskQueue } from "../../utils/latestTaskQueue";
import { useComposerActiveProxyRoute } from "../../hooks/useComposerActiveProxyRoute";
import {
  getCachedExecutionEngineDefaultModel,
  loadExecutionEngineModelDefaults,
  saveExecutionEngineDefaultModel,
} from "../../services/executionEngineModelDefaults";
import {
  getCachedAntigravityModels,
  getCachedClaudeModelPickerOptions,
  getCachedCodexModels,
  getCachedCursorModels,
  getCachedDeepseekModels,
  getCachedCodebuddyModels,
  getCachedGeminiModels,
  getCachedOpencodeModels,
  getCachedQoderModels,
  loadExecutionEngineModelLists,
  saveCachedAntigravityModels,
  saveCachedClaudeModelPickerOptions,
  saveCachedCodexModels,
  saveCachedCursorModels,
  saveCachedDeepseekModels,
  saveCachedCodebuddyModels,
  saveCachedGeminiModels,
  saveCachedOpencodeModels,
  saveCachedQoderModels,
} from "../../services/executionEngineModelListCache";
import { ClaudeModelTopbarPanelLazy } from "../ClaudeSessions/ClaudeModelTopbarPanel.lazy";
import { DeepseekHarnessSettingsModal } from "../ClaudeSessions/DeepseekHarnessSettingsModal";
import "../ClaudeSessions/ClaudeModelTopbarTrigger.css";
import "./ComposerModelPicker.css";

const claudeModelTopbarPanelChunk = import("../ClaudeSessions/ClaudeModelTopbarPanel");

function ModelPickerIcon() {
  return (
    <svg
      className="app-composer-model-picker__icon"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 2L2 7l10 5 10-5-10-5z" />
      <path d="M2 17l10 5 10-5" />
      <path d="M2 12l10 5 10-5" />
    </svg>
  );
}

function findProfileByModelId(
  engine: ModelProfileEngine | null,
  modelId: string,
  store: ReturnType<typeof getCachedModelProfileStore>,
): ClaudeModelProfile | undefined {
  if (!engine || !store) return undefined;
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  return store.profiles.find(
    (p) =>
      normalizeModelProfileEngine(p.engine) === engine &&
      (p.modelId ?? "").trim() === trimmed,
  );
}

interface ComposerModelExplicitPick {
  scope: string;
  value: string;
  label: string;
  company: string;
}

function opencodeOptionProviderLabel(option: OpencodeModelPickerOption): string {
  const providerName = option.providerName?.trim();
  if (providerName) return providerName;
  return option.providerId?.trim() ?? "";
}

function matchesClaudeModelPickerFilter(
  query: string,
  option: { value: string; label: string },
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    option.value.toLowerCase().includes(q) ||
    option.label.toLowerCase().includes(q)
  );
}

function stopSemiComposerPointerBubble(event: MouseEvent) {
  event.stopPropagation();
}

function ModelPickerTriggerButton({
  modelBarParts,
  modelBarTitle,
  expanded,
  disabled,
  iconOnly = false,
}: {
  modelBarParts: { company: string; modelName: string };
  modelBarTitle: string;
  expanded: boolean;
  disabled?: boolean;
  /** 右栏紧凑模式：只渲染图标，去掉模型名/厂商与 chevron。 */
  iconOnly?: boolean;
}) {
  return (
    <button
      title={`当前模型：${modelBarTitle}`}
      type="button"
      className={
        "app-composer-model-picker__select" +
        (expanded ? " app-composer-model-picker__select--open" : "") +
        (iconOnly ? " app-composer-model-picker__select--icon-only" : "")
      }
      aria-haspopup="dialog"
      aria-label={`当前模型：${modelBarTitle}`}
      aria-expanded={expanded}
      disabled={disabled}
      onMouseDown={stopSemiComposerPointerBubble}
    >
      <ModelPickerIcon />
      {iconOnly ? null : (
        <>
          <ComposerModelPickerBarLabel
            company={modelBarParts.company}
            modelName={modelBarParts.modelName}
            title={modelBarTitle}
          />
          <svg
            className="app-composer-model-picker__chevron"
            width="8"
            height="8"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </>
      )}
    </button>
  );
}

interface Props {
  session: ClaudeSession;
  sessionExecutionEngine?: SessionExecutionEngine;
  model: string;
  onModelChange: (model: string) => void;
  reasoningControl?: ReactNode;
  disabled?: boolean;
  /** 右栏紧凑模式：触发按钮只渲染图标。 */
  iconOnly?: boolean;
}

function ComposerModelPickerImpl({
  session,
  sessionExecutionEngine: sessionExecutionEngineProp,
  model,
  onModelChange,
  reasoningControl,
  disabled = false,
  iconOnly = false,
}: Props) {
  const sessionExecutionEngine = normalizeSessionExecutionEngine(
    sessionExecutionEngineProp ?? "claude",
  );
  const isCursorEngine = sessionExecutionEngine === "cursor";
  const isOpencodeEngine = sessionExecutionEngine === "opencode";
  const isGeminiEngine = sessionExecutionEngine === "gemini";
  const isQoderEngine = sessionExecutionEngine === "qoder";
  const isAntigravityEngine = sessionExecutionEngine === "antigravity";
  const isDeepseekEngine = sessionExecutionEngine === "deepseek";
  const isCodebuddyEngine = sessionExecutionEngine === "codebuddy";
  const isCodexEngine = sessionExecutionEngine === "codex" || sessionExecutionEngine === "codex-rpc";
  const isClaudeEngine = sessionExecutionEngine === "claude";
  /** Cursor / OpenCode / Gemini / Qoder / Antigravity / DeepSeek / CodeBuddy / Codex / Claude：Composer 快速选择模型；Codex / Claude 另有「管理档案」入口。 */
  const isSelectOnlyEngine =
    isCursorEngine ||
    isOpencodeEngine ||
    isGeminiEngine ||
    isQoderEngine ||
    isAntigravityEngine ||
    isDeepseekEngine ||
    isCodebuddyEngine ||
    isCodexEngine ||
    isClaudeEngine;
  const profileEngine: ModelProfileEngine | null = isCodexEngine
    ? "codex"
    : isClaudeEngine
      ? "claude"
      : isSelectOnlyEngine
        ? null
        : "claude";

  const [claudePicker, setClaudePicker] = useState<
    Awaited<ReturnType<typeof getClaudeModelPickerOptions>> | null
  >(() => getCachedClaudeModelPickerOptions());
  const [codexModels, setCodexModels] = useState<CodexModelListItem[] | null>(
    () => getCachedCodexModels(),
  );
  const [cursorModels, setCursorModels] = useState<CursorModelListItem[] | null>(
    () => getCachedCursorModels(),
  );
  const [opencodeModels, setOpencodeModels] = useState<OpencodeModelListItem[] | null>(
    () => getCachedOpencodeModels(),
  );
  const [geminiModels, setGeminiModels] = useState<GeminiModelListItem[] | null>(
    () => getCachedGeminiModels(),
  );
  const [qoderModels, setQoderModels] = useState<QoderModelListItem[] | null>(
    () => getCachedQoderModels(),
  );
  const [antigravityModels, setAntigravityModels] = useState<AntigravityModelListItem[] | null>(
    () => getCachedAntigravityModels(),
  );
  const [deepseekModels, setDeepseekModels] = useState<DeepSeekModelListItem[] | null>(
    () => getCachedDeepseekModels(),
  );
  const [codebuddyModels, setCodebuddyModels] = useState<CodeBuddyModelListItem[] | null>(
    () => getCachedCodebuddyModels(),
  );
  const [profileStoreRevision, setProfileStoreRevision] = useState(0);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelMounted, setPanelMounted] = useState(false);
  const [selectOnlyMenuOpen, setSelectOnlyMenuOpen] = useState(false);
  const [deepseekSettingsOpen, setDeepseekSettingsOpen] = useState(false);
  const [selectOnlyFilter, setSelectOnlyFilter] = useState("");
  const [modelDefaultsRevision, setModelDefaultsRevision] = useState(0);
  const refreshSequence = useRef(0);
  const selectOnlyFilterInputRef = useRef<HTMLInputElement | null>(null);
  const modelRef = useRef(model);
  modelRef.current = model;
  const pickedModelRef = useRef<string | null>(null);
  /**
   * 最近一次同步到的会话模型（来自会话宿主 / 档案广播）。
   * 用于区分「会话模型被外部改成别的值」与「只是宿主回显本菜单的选择」。
   */
  const seenSessionModelRef = useRef<string>(session.model?.trim() || "");
  /**
   * 用户在本菜单里显式选中的那一项：底栏与同步逻辑都以它为准，
   * 直到会话切换或模型被其它来源改成别的值。解决「切到另一类模型后名称不变」。
   */
  const [explicitPick, setExplicitPick] = useState<ComposerModelExplicitPick | null>(null);
  const explicitPickRef = useRef<ComposerModelExplicitPick | null>(null);
  /**
   * 模型选择的写盘队列：档案 apply 会读改写 settings.json / auth.json / config.toml，
   * 必须串行；且快速连点时早先那次返回后不能再回写模型，否则模型被弹回上一次选择。
   */
  const pickQueueRef = useRef<LatestTaskQueue | null>(null);
  if (!pickQueueRef.current) pickQueueRef.current = createLatestTaskQueue();
  const pickQueue = pickQueueRef.current;
  const rememberExplicitPick = useCallback(
    (option: { value: string; label?: string; company?: string } | null, fallbackValue?: string) => {
      const value = (option?.value ?? fallbackValue ?? "").trim();
      if (!value) {
        explicitPickRef.current = null;
        setExplicitPick(null);
        return;
      }
      const pick: ComposerModelExplicitPick = {
        scope: `${session.id}:${sessionExecutionEngine}`,
        value,
        label: option?.label?.trim() || value,
        company: option?.company?.trim() || "",
      };
      explicitPickRef.current = pick;
      setExplicitPick(pick);
    },
    [session.id, sessionExecutionEngine],
  );

  const { store, setStore, loading: profileStoreLoading } = useModelProfileSwitcher(panelOpen);

  const syncModelIfNeeded = useCallback(
    (next: string) => {
      const trimmed = next.trim();
      if (!trimmed || trimmed === modelRef.current) return;
      onModelChange(trimmed);
    },
    [onModelChange],
  );

  /**
   * 会话模型被外部改成别的值时释放显式选择（档案切档 / 其它窗口 / resume），
   * 避免 Composer 仍把用户早先的选择钉死；紧随本菜单选择的宿主回显不算外部改动。
   */
  const releasePickOnExternalSessionModelChange = useCallback(() => {
    const current = session.model?.trim() || "";
    if (current === seenSessionModelRef.current) return;
    seenSessionModelRef.current = current;
    const picked = pickedModelRef.current?.trim() || "";
    if (picked && current && current !== picked) pickedModelRef.current = null;
  }, [session.model]);

  const hydrateEngineModelListFromCache = useCallback(() => {
    if (isCodexEngine) {
      const cached = getCachedCodexModels();
      if (cached) setCodexModels(cached);
      return;
    }
    if (isCursorEngine) {
      const cached = getCachedCursorModels();
      if (cached) setCursorModels(cached);
      return;
    }
    if (isOpencodeEngine) {
      const cached = getCachedOpencodeModels();
      if (cached) setOpencodeModels(cached);
      return;
    }
    if (isGeminiEngine) {
      const cached = getCachedGeminiModels();
      if (cached) setGeminiModels(cached);
      return;
    }
    if (isQoderEngine) {
      const cached = getCachedQoderModels();
      if (cached) setQoderModels(cached);
      return;
    }
    if (isAntigravityEngine) {
      const cached = getCachedAntigravityModels();
      if (cached) setAntigravityModels(cached);
      return;
    }
    if (isDeepseekEngine) {
      const cached = getCachedDeepseekModels();
      if (cached) setDeepseekModels(cached);
      return;
    }
    if (isCodebuddyEngine) {
      const cached = getCachedCodebuddyModels();
      if (cached) setCodebuddyModels(cached);
      return;
    }
    if (isClaudeEngine) {
      const cached = getCachedClaudeModelPickerOptions();
      if (cached) setClaudePicker(cached);
    }
  }, [
    isClaudeEngine,
    isCodexEngine,
    isCursorEngine,
    isOpencodeEngine,
    isGeminiEngine,
    isQoderEngine,
    isAntigravityEngine,
    isDeepseekEngine,
    isCodebuddyEngine,
  ]);

  // 只有 Claude 的候选模型依赖仓库配置；Codex 等目录是全局的。
  // 切仓库时保留同一目录和刷新函数，避免反复 IPC / CLI 探测。
  const modelCatalogRepositoryPath = isClaudeEngine ? session.repositoryPath : undefined;

  const refreshClaudeModelPicker = useCallback(() => {
    const sequence = ++refreshSequence.current;
    const refresh = async () => {
      // 冷启动先水合本地列表；拉取失败和旧请求返回都不能冲掉当前列表。
      await loadExecutionEngineModelLists();
      const update = async <T,>(
        fetch: () => Promise<T>,
        save: (value: T) => Promise<void>,
        get: () => T | null,
        set: (update: (previous: T | null) => T | null) => void,
      ) => {
        const value = await fetch();
        if (sequence !== refreshSequence.current) return;
        await save(value);
        if (sequence !== refreshSequence.current) return;
        const next = get();
        set((previous) => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
      };
      if (isCodexEngine) {
        await update(listCodexModels, saveCachedCodexModels, getCachedCodexModels, setCodexModels);
      } else if (isCursorEngine) {
        await update(listCursorModels, saveCachedCursorModels, getCachedCursorModels, setCursorModels);
      } else if (isOpencodeEngine) {
        await update(listOpencodeModels, saveCachedOpencodeModels, getCachedOpencodeModels, setOpencodeModels);
      } else if (isGeminiEngine) {
        await update(listGeminiModels, saveCachedGeminiModels, getCachedGeminiModels, setGeminiModels);
      } else if (isQoderEngine) {
        await update(listQoderModels, saveCachedQoderModels, getCachedQoderModels, setQoderModels);
      } else if (isAntigravityEngine) {
        await update(listAntigravityModels, saveCachedAntigravityModels, getCachedAntigravityModels, setAntigravityModels);
      } else if (isDeepseekEngine) {
        await update(
          listDeepSeekModels,
          saveCachedDeepseekModels,
          getCachedDeepseekModels,
          setDeepseekModels,
        );
      } else if (isCodebuddyEngine) {
        await update(
          () => listCodeBuddyModels(session.repositoryPath),
          saveCachedCodebuddyModels,
          getCachedCodebuddyModels,
          setCodebuddyModels,
        );
      } else if (isClaudeEngine) {
        await update(() => getClaudeModelPickerOptions(modelCatalogRepositoryPath),
          saveCachedClaudeModelPickerOptions, getCachedClaudeModelPickerOptions, setClaudePicker);
      }
    };
    void refresh().catch(() => undefined);
  }, [
    isCodexEngine,
    isCursorEngine,
    isOpencodeEngine,
    isGeminiEngine,
    isQoderEngine,
    isAntigravityEngine,
    isDeepseekEngine,
    isCodebuddyEngine,
    isClaudeEngine,
    modelCatalogRepositoryPath,
    session.repositoryPath,
  ]);

  useEffect(() => {
    let cancelled = false;
    void loadExecutionEngineModelLists().then(() => {
      if (cancelled) return;
      hydrateEngineModelListFromCache();
      refreshClaudeModelPicker();
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      refreshSequence.current++;
    };
  }, [hydrateEngineModelListFromCache, refreshClaudeModelPicker]);

  useEffect(() => {
    let cancelled = false;
    void loadExecutionEngineModelDefaults().then(() => {
      if (!cancelled) setModelDefaultsRevision((n) => n + 1);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  // 会话或执行环境变化：上一个环境选的模型不能再参与本环境的解析与展示
  //（否则从 Cursor 切到 Codex 后底栏会继续显示 Auto）。
  useEffect(() => {
    pickedModelRef.current = null;
    seenSessionModelRef.current = session.model?.trim() || "";
    explicitPickRef.current = null;
    setExplicitPick(null);
    setSelectOnlyMenuOpen(false);
    setSelectOnlyFilter("");
    setPanelOpen(false);
    setDeepseekSettingsOpen(false);
    pickQueue.next();
    return () => { pickQueue.next(); };
  }, [session.id, sessionExecutionEngine, pickQueue]);

  useEffect(() => {
    if (!isCursorEngine || !modelDefaultsRevision) return;
    const picked = pickedModelRef.current?.trim() || "";
    if (picked) {
      syncModelIfNeeded(picked);
      return;
    }
    const nextModel = resolveCursorComposerModel({
      currentModel: session.model,
      sessionModel: session.model,
      savedDefault: getCachedExecutionEngineDefaultModel("cursor"),
      knownModels: cursorModels ?? undefined,
    });
    syncModelIfNeeded(nextModel);
  }, [
    isCursorEngine,
    session.id,
    session.model,
    cursorModels,
    modelDefaultsRevision,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    if (!isOpencodeEngine || !modelDefaultsRevision) return;
    const fromSession = session.model?.trim();
    if (fromSession && (fromSession === getCachedExecutionEngineDefaultModel("opencode") ||
      isOpencodeModelId(fromSession, opencodeModels ?? undefined))) {
      syncModelIfNeeded(fromSession);
      return;
    }
    // 会话上没有可用模型时套用用户上次为 OpenCode 选过的模型，避免新会话/刷新退回 Auto。
    const savedDefault = getCachedExecutionEngineDefaultModel("opencode")?.trim() || "";
    const nextModel =
      savedDefault || OPENCODE_DEFAULT_MODEL;
    syncModelIfNeeded(nextModel);
  }, [
    isOpencodeEngine,
    session.id,
    session.model,
    opencodeModels,
    modelDefaultsRevision,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    if (!isGeminiEngine || !modelDefaultsRevision) return;
    const fromSession = session.model?.trim();
    if (fromSession && (fromSession === getCachedExecutionEngineDefaultModel("gemini") ||
      isGeminiModelId(fromSession, geminiModels ?? undefined))) {
      syncModelIfNeeded(fromSession);
      return;
    }
    const savedDefault = getCachedExecutionEngineDefaultModel("gemini")?.trim() || "";
    const nextModel =
      savedDefault || GEMINI_DEFAULT_MODEL;
    syncModelIfNeeded(nextModel);
  }, [
    isGeminiEngine,
    session.id,
    session.model,
    geminiModels,
    modelDefaultsRevision,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    if (!isQoderEngine || !modelDefaultsRevision) return;
    const fromSession = session.model?.trim();
    if (fromSession && (fromSession === getCachedExecutionEngineDefaultModel("qoder") ||
      isQoderModelId(fromSession, qoderModels ?? undefined))) {
      syncModelIfNeeded(fromSession);
      return;
    }
    const savedDefault = getCachedExecutionEngineDefaultModel("qoder")?.trim() || "";
    const nextModel =
      savedDefault || QODER_DEFAULT_MODEL;
    syncModelIfNeeded(nextModel);
  }, [
    isQoderEngine,
    session.id,
    session.model,
    qoderModels,
    modelDefaultsRevision,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    if (!isAntigravityEngine || !modelDefaultsRevision) return;
    const fromSession = session.model?.trim();
    if (fromSession && (fromSession === getCachedExecutionEngineDefaultModel("antigravity") ||
      isAntigravityModelId(fromSession, antigravityModels ?? undefined))) {
      syncModelIfNeeded(fromSession);
      return;
    }
    const savedDefault = getCachedExecutionEngineDefaultModel("antigravity")?.trim() || "";
    const nextModel =
      savedDefault || ANTIGRAVITY_DEFAULT_MODEL;
    syncModelIfNeeded(nextModel);
  }, [
    isAntigravityEngine,
    session.id,
    session.model,
    antigravityModels,
    modelDefaultsRevision,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    if (!isDeepseekEngine || !modelDefaultsRevision) return;
    const fromSession = session.model?.trim();
    if (fromSession && (fromSession === getCachedExecutionEngineDefaultModel("deepseek") ||
      isDeepSeekModelId(fromSession, deepseekModels ?? undefined))) {
      syncModelIfNeeded(fromSession);
      return;
    }
    // 没有已保存的模型时留空，由 dsh 使用其本地配置的默认模型。
    const savedDefault = getCachedExecutionEngineDefaultModel("deepseek")?.trim() || "";
    syncModelIfNeeded(savedDefault || DEEPSEEK_DEFAULT_MODEL);
  }, [
    isDeepseekEngine,
    session.id,
    session.model,
    deepseekModels,
    modelDefaultsRevision,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    if (!isCodebuddyEngine || !modelDefaultsRevision) return;
    const fromSession = session.model?.trim();
    if (
      fromSession &&
      (fromSession === getCachedExecutionEngineDefaultModel("codebuddy") ||
        isCodeBuddyModelId(fromSession, codebuddyModels ?? undefined))
    ) {
      syncModelIfNeeded(fromSession);
      return;
    }
    const savedDefault = getCachedExecutionEngineDefaultModel("codebuddy")?.trim() || "";
    syncModelIfNeeded(savedDefault || CODEBUDDY_DEFAULT_MODEL);
  }, [
    isCodebuddyEngine,
    session.id,
    session.model,
    codebuddyModels,
    modelDefaultsRevision,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    if (!isCodexEngine || !modelDefaultsRevision) return;
    releasePickOnExternalSessionModelChange();
    const store = getCachedModelProfileStore();
    const fromProfile =
      resolveEffectiveModelForProfileEngine("codex", store)?.trim() || null;
    const nextModel = resolveCodexComposerModel({
      pickedModel: pickedModelRef.current,
      savedDefault: getCachedExecutionEngineDefaultModel(sessionExecutionEngine),
      sessionModel: session.model,
      profileModel: fromProfile,
      knownModels: mergeCodexKnownModels(codexModels, store?.profiles ?? []),
    });
    if (nextModel) {
      syncModelIfNeeded(nextModel);
      return;
    }
    // 会话与档案都没有模型（刚从别的执行环境切过来）：套用上次为 Codex 选过的模型，
    // 否则底栏会继续显示上一个环境的模型。
    const savedDefault =
      getCachedExecutionEngineDefaultModel(sessionExecutionEngine)?.trim() || "";
    if (savedDefault) syncModelIfNeeded(savedDefault);
  }, [
    isCodexEngine,
    session.id,
    session.model,
    sessionExecutionEngine,
    codexModels,
    modelDefaultsRevision,
    profileStoreRevision,
    releasePickOnExternalSessionModelChange,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    if (!isClaudeEngine || !modelDefaultsRevision) return;
    releasePickOnExternalSessionModelChange();
    const store = getCachedModelProfileStore();
    const fromProfile =
      resolveEffectiveModelForProfileEngine("claude", store)?.trim() || null;
    const fromSession = session.model?.trim();
    // 与 Codex 一致：会话模型为已知 Claude 模型且与档案不同，视为 Composer 显式切换，不覆盖。
    // 本地档案模型同样算「已知」：否则刚选中的档案模型会在 apply IPC 返回前被旧档案模型打回，
    // 之后反过来被当成显式切换保护住，表现为「点了另一类模型，名称完全没变」。
    if (
      fromSession &&
      (fromSession === getCachedExecutionEngineDefaultModel("claude") ||
        isKnownClaudePickerModel(fromSession, claudePicker) ||
        isClaudeProfileModelId(fromSession, store?.profiles)) &&
      fromProfile &&
      fromSession !== fromProfile
    ) {
      return;
    }
    // 已保存的显式选择优先于可能尚未刷新的档案配置。
    const saved = getCachedExecutionEngineDefaultModel("claude");
    const nextModel = pickedModelRef.current ||
      ((!fromSession || fromSession === saved) ? saved : null) ||
      fromProfile || fromSession || claudePicker?.defaultModel?.trim();
    if (nextModel) syncModelIfNeeded(nextModel);
  }, [
    isClaudeEngine,
    session.id,
    session.model,
    claudePicker,
    modelDefaultsRevision,
    profileStoreRevision,
    releasePickOnExternalSessionModelChange,
    syncModelIfNeeded,
  ]);

  useEffect(() => {
    void getClaudeModelProfileStore()
      .then((nextStore) => {
        seedModelProfileStoreCache(nextStore);
        setProfileStoreRevision((n) => n + 1);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const onSettingsChanged = (event: Event) => {
      const detail = (event as CustomEvent<ClaudeUserSettingsChangedDetail>).detail;
      if (detail?.storeSnapshot) {
        seedModelProfileStoreCache(detail.storeSnapshot);
        setProfileStoreRevision((n) => n + 1);
      }
      // 档案广播只能更新同一模型域，避免 Claude 档案事件写入其它环境。
      if (detail?.engine && detail.engine !== profileEngine) return;
      if (isCodexEngine) {
        const isCodexProfileApply =
          Boolean(detail?.storeSnapshot) && (detail.engine === "codex" || !detail.engine);
        const picked = pickedModelRef.current?.trim() || "";
        const storeSnapshot = detail?.storeSnapshot ?? getCachedModelProfileStore();
        const fromProfile = resolveEffectiveModelForProfileEngine("codex", storeSnapshot);
        // 点选本地档案时不要保留之前的 GPT 目录选择；目录模型套用 OpenAI 档案时 picked 仍在，保持目录模型。
        if (isCodexProfileApply && !picked) {
          pickedModelRef.current = null;
          if (fromProfile?.trim()) {
            syncModelIfNeeded(fromProfile.trim());
            return;
          }
        }
        const nextModel = resolveCodexComposerModel({
          pickedModel: picked || null,
          sessionModel: modelRef.current,
          profileModel: fromProfile,
          knownModels: mergeCodexKnownModels(
            getCachedCodexModels(),
            storeSnapshot?.profiles ?? [],
          ),
          profileApplied: isCodexProfileApply && !picked,
        });
        if (nextModel) {
          syncModelIfNeeded(nextModel);
        }
      } else if (isClaudeEngine) {
        // 与 Codex 一致：全局档案切换后同步会话模型（显式切换会被下一次档案事件覆盖）。
        const fromProfile = detail?.effectiveModel?.trim();
        if (fromProfile) {
          syncModelIfNeeded(fromProfile);
        }
      } else       if (!isSelectOnlyEngine) {
        const fromProfile = detail?.effectiveModel?.trim();
        if (fromProfile) {
          syncModelIfNeeded(fromProfile);
        }
      }
    };
    window.addEventListener(WISE_CLAUDE_USER_SETTINGS_CHANGED, onSettingsChanged);
    return () => window.removeEventListener(WISE_CLAUDE_USER_SETTINGS_CHANGED, onSettingsChanged);
  }, [isCodexEngine, isClaudeEngine, isSelectOnlyEngine, profileEngine, syncModelIfNeeded]);

  useEffect(() => {
    const onOpenModelPicker = () => {
      if (isSelectOnlyEngine) {
        setSelectOnlyMenuOpen(true);
        refreshClaudeModelPicker();
        return;
      }
      setPanelOpen(true);
      setPanelMounted(true);
      void claudeModelTopbarPanelChunk;
      refreshClaudeModelPicker();
    };
    window.addEventListener(WISE_OPEN_MODEL_PICKER, onOpenModelPicker);
    return () => window.removeEventListener(WISE_OPEN_MODEL_PICKER, onOpenModelPicker);
  }, [isSelectOnlyEngine, refreshClaudeModelPicker]);

  const claudeSettingsModel = claudePicker?.defaultModel?.trim() || null;

  useEffect(() => {
    if (isSelectOnlyEngine) return;
    const fromProfile = profileEngine
      ? resolveEffectiveModelForProfileEngine(
          profileEngine,
          getCachedModelProfileStore(),
        )?.trim()
      : null;
    const fromSession = session.model?.trim();
    const fromCfg = claudeSettingsModel;
    const next = fromProfile || fromSession || fromCfg || "sonnet";
    syncModelIfNeeded(next);
  }, [
    session.id,
    session.model,
    claudeSettingsModel,
    isSelectOnlyEngine,
    profileEngine,
    profileStoreRevision,
    syncModelIfNeeded,
  ]);

  const selectOnlyModelOptions = useMemo(() => {
    if (isCursorEngine) {
      const opts: { value: string; label: string }[] = [];
      const seen = new Set<string>();
      const push = (value: string, label?: string) => {
        const v = value.trim();
        if (!v || seen.has(v)) return;
        seen.add(v);
        opts.push({ value: v, label: label ?? formatCursorModelLabel(v) });
      };
      if (cursorModels && cursorModels.length > 0) {
        for (const item of buildCursorModelPickerOptions(cursorModels)) {
          push(item.value, item.label);
        }
      } else {
        push(CURSOR_SDK_DEFAULT_MODEL);
        push("composer-2.5");
      }
      const sessionModel = session.model?.trim();
      if (sessionModel && isCursorSdkModelId(sessionModel, cursorModels ?? undefined)) {
        push(sessionModel);
      }
      const currentModel = model.trim();
      if (currentModel && isCursorSdkModelId(currentModel, cursorModels ?? undefined)) {
        push(currentModel);
      }
      if (opts.length === 0) push(CURSOR_SDK_DEFAULT_MODEL);
      return opts;
    }
    if (isOpencodeEngine) {
      const opts = buildOpencodeModelPickerOptions(opencodeModels ?? []);
      const seen = new Set(opts.map((o) => o.value));
      const push = (
        value: string,
        displayName?: string | null,
        providerId?: string | null,
        providerName?: string | null,
      ) => {
        const v = value.trim();
        if (!v || seen.has(v)) return;
        seen.add(v);
        const option: OpencodeModelPickerOption = {
          value: v,
          label: formatOpencodeModelLabel(v, displayName),
        };
        const providerIdTrimmed = providerId?.trim();
        if (providerIdTrimmed) option.providerId = providerIdTrimmed;
        const providerNameTrimmed = providerName?.trim();
        if (providerNameTrimmed) option.providerName = providerNameTrimmed;
        opts.push(option);
      };
      const sessionModel = session.model?.trim();
      if (sessionModel && isOpencodeModelId(sessionModel, opencodeModels ?? undefined)) {
        const known = opencodeModels?.find((item) => item.id === sessionModel);
        push(sessionModel, known?.displayName, known?.providerId, known?.providerName);
      }
      const currentModel = model.trim();
      if (currentModel && isOpencodeModelId(currentModel, opencodeModels ?? undefined)) {
        const known = opencodeModels?.find((item) => item.id === currentModel);
        push(currentModel, known?.displayName, known?.providerId, known?.providerName);
      }
      return opts;
    }
    if (isGeminiEngine) {
      const opts = buildGeminiModelPickerOptions(geminiModels ?? []);
      const seen = new Set(opts.map((o) => o.value));
      const push = (value: string, displayName?: string | null) => {
        const v = value.trim();
        if (!v || seen.has(v)) return;
        seen.add(v);
        opts.push({ value: v, label: formatGeminiModelLabel(v, displayName) });
      };
      const sessionModel = session.model?.trim();
      if (sessionModel && isGeminiModelId(sessionModel, geminiModels ?? undefined)) {
        const known = geminiModels?.find((item) => item.id === sessionModel);
        push(sessionModel, known?.displayName);
      }
      const currentModel = model.trim();
      if (currentModel && isGeminiModelId(currentModel, geminiModels ?? undefined)) {
        const known = geminiModels?.find((item) => item.id === currentModel);
        push(currentModel, known?.displayName);
      }
      return opts;
    }
    if (isQoderEngine) {
      const opts = buildQoderModelPickerOptions(qoderModels ?? []);
      const seen = new Set(opts.map((o) => o.value));
      const push = (value: string, displayName?: string | null) => {
        const v = value.trim();
        if (!v || seen.has(v)) return;
        seen.add(v);
        opts.push({ value: v, label: formatQoderModelLabel(v, displayName) });
      };
      const sessionModel = session.model?.trim();
      if (sessionModel && isQoderModelId(sessionModel, qoderModels ?? undefined)) {
        const known = qoderModels?.find((item) => item.id === sessionModel);
        push(sessionModel, known?.displayName);
      }
      const currentModel = model.trim();
      if (currentModel && isQoderModelId(currentModel, qoderModels ?? undefined)) {
        const known = qoderModels?.find((item) => item.id === currentModel);
        push(currentModel, known?.displayName);
      }
      return opts;
    }
    if (isAntigravityEngine) {
      const opts = buildAntigravityModelPickerOptions(antigravityModels ?? []);
      const seen = new Set(opts.map((o) => o.value));
      const push = (value: string, displayName?: string | null) => {
        const v = value.trim();
        if (!v || seen.has(v)) return;
        seen.add(v);
        opts.push({ value: v, label: formatAntigravityModelLabel(v, displayName) });
      };
      const sessionModel = session.model?.trim();
      if (sessionModel && isAntigravityModelId(sessionModel, antigravityModels ?? undefined)) {
        const known = antigravityModels?.find((item) => item.id === sessionModel);
        push(sessionModel, known?.displayName);
      }
      const currentModel = model.trim();
      if (currentModel && isAntigravityModelId(currentModel, antigravityModels ?? undefined)) {
        const known = antigravityModels?.find((item) => item.id === currentModel);
        push(currentModel, known?.displayName);
      }
      return opts;
    }
    if (isDeepseekEngine) {
      const opts = buildDeepSeekModelPickerOptions(deepseekModels ?? []);
      const seen = new Set(opts.map((o) => o.value));
      const push = (value: string, displayName?: string | null) => {
        const v = value.trim();
        if (!v || seen.has(v)) return;
        seen.add(v);
        opts.push({ value: v, label: formatDeepSeekModelLabel(v, displayName) });
      };
      const sessionModel = session.model?.trim();
      if (sessionModel && isDeepSeekModelId(sessionModel, deepseekModels ?? undefined)) {
        const known = deepseekModels?.find((item) => item.id === sessionModel);
        push(sessionModel, known?.displayName);
      }
      const currentModel = model.trim();
      if (currentModel && isDeepSeekModelId(currentModel, deepseekModels ?? undefined)) {
        const known = deepseekModels?.find((item) => item.id === currentModel);
        push(currentModel, known?.displayName);
      }
      return opts;
    }
    if (isCodebuddyEngine) {
      const opts = buildCodeBuddyModelPickerOptions(codebuddyModels ?? []);
      const seen = new Set(opts.map((o) => o.value));
      const push = (value: string, displayName?: string | null, description?: string | null) => {
        const v = value.trim();
        if (!v || seen.has(v)) return;
        seen.add(v);
        opts.push({ value: v, label: formatCodeBuddyModelLabel(v, displayName, description) });
      };
      const sessionModel = session.model?.trim();
      if (sessionModel && isCodeBuddyModelId(sessionModel, codebuddyModels ?? undefined)) {
        const known = codebuddyModels?.find((item) => item.id === sessionModel);
        push(sessionModel, known?.displayName, known?.description);
      }
      const currentModel = model.trim();
      if (currentModel && isCodeBuddyModelId(currentModel, codebuddyModels ?? undefined)) {
        const known = codebuddyModels?.find((item) => item.id === currentModel);
        push(currentModel, known?.displayName, known?.description);
      }
      return opts;
    }
    if (isClaudeEngine) {
      // settings.json 配置模型为权威列表；命中配置模型的档案标注公司并携带 profileId。
      return buildClaudeModelPickerOptions({
        picker: claudePicker,
        profiles: getCachedModelProfileStore()?.profiles ?? [],
        sessionModel: session.model,
        currentModel: model,
      });
    }
    if (isCodexEngine) {
      const codexProfiles = getCachedModelProfileStore()?.profiles ?? [];
      const opts = buildCodexModelPickerOptions(codexModels ?? [], codexProfiles);
      const seen = new Set(opts.map((o) => o.value));
      const push = (value: string, displayName?: string | null, provider?: string | null) => {
        const v = value.trim();
        if (!v || seen.has(v)) return;
        seen.add(v);
        opts.push({
          value: v,
          label: formatCodexModelLabel(v, displayName),
          ...(provider?.trim() ? { providerId: provider.trim() } : {}),
        });
      };
      const sessionModel = session.model?.trim();
      if (sessionModel && isCodexModelId(sessionModel, codexModels ?? undefined)) {
        const known = codexModels?.find((item) => item.id === sessionModel);
        push(sessionModel, known?.displayName, known?.provider);
      }
      const currentModel = model.trim();
      if (currentModel && isCodexModelId(currentModel, codexModels ?? undefined)) {
        const known = codexModels?.find((item) => item.id === currentModel);
        push(currentModel, known?.displayName, known?.provider);
      }
      return opts;
    }
    return [];
  }, [
    isCursorEngine,
    isOpencodeEngine,
    isGeminiEngine,
    isQoderEngine,
    isAntigravityEngine,
    isDeepseekEngine,
    isCodebuddyEngine,
    isCodexEngine,
    isClaudeEngine,
    cursorModels,
    opencodeModels,
    geminiModels,
    qoderModels,
    antigravityModels,
    deepseekModels,
    codebuddyModels,
    codexModels,
    claudePicker,
    profileStoreRevision,
    session.model,
    model,
  ]);

  const selectOnlyMenuItems: MenuProps["items"] = useMemo(() => {
    if (!selectOnlyMenuOpen) return [];
    const filterFn = isGeminiEngine
      ? matchesGeminiModelPickerFilter
      : isQoderEngine
        ? matchesQoderModelPickerFilter
      : isAntigravityEngine
        ? matchesAntigravityModelPickerFilter
      : isCodexEngine
        ? matchesCodexModelPickerFilter
        : isClaudeEngine
          ? matchesClaudeModelPickerFilter
          : matchesOpencodeModelPickerFilter;
    const matched: Array<{ option: (typeof selectOnlyModelOptions)[number]; optionIndex: number }> = [];
    for (let i = 0; i < selectOnlyModelOptions.length; i += 1) {
      const option = selectOnlyModelOptions[i]!;
      if (filterFn(selectOnlyFilter, option)) {
        matched.push({ option, optionIndex: i });
      }
    }
    const items: MenuProps["items"] =
      matched.length === 0
        ? [
            {
              key: "__no_match__",
              disabled: true,
              label: (
                <ComposerModelPickerMenuLabel
                  company=""
                  modelName="无匹配模型"
                  title="无匹配模型"
                />
              ),
            },
          ]
        : matched.map(({ option, optionIndex }) => {
            const encodedKey = toComposerModelMenuKey(option.value);
            return {
              key: encodedKey || `opt-${optionIndex}`,
              label: (
                <ComposerModelPickerMenuLabel
                  company={
                    isOpencodeEngine || isCodexEngine
                      ? opencodeOptionProviderLabel(option)
                      : isClaudeEngine
                        ? (option as { company?: string }).company?.trim() ?? ""
                        : ""
                  }
                  modelName={option.label}
                  title={
                    isOpencodeEngine || isCodexEngine || isClaudeEngine
                      ? option.value
                      : option.value === option.label
                        ? option.label
                        : `${option.label}（${option.value}）`
                  }
                />
              ),
            };
          });
    return items;
  }, [
    selectOnlyMenuOpen,
    selectOnlyModelOptions,
    selectOnlyFilter,
    isGeminiEngine,
    isQoderEngine,
    isAntigravityEngine,
    isCodexEngine,
    isClaudeEngine,
    isOpencodeEngine,
  ]);

  const handleSelectOnlyMenuOpenChange = useCallback((open: boolean) => {
    setSelectOnlyMenuOpen(open);
    if (!open) {
      setSelectOnlyFilter("");
      return;
    }
    refreshClaudeModelPicker();
    // 打开后聚焦搜索框，便于立刻过滤长列表。
    window.requestAnimationFrame(() => {
      selectOnlyFilterInputRef.current?.focus({ preventScroll: true });
    });
  }, [refreshClaudeModelPicker]);

  /** 显式选中项仍是当前模型时的底栏展示（公司 + 所选项标签）。 */
  const explicitPickParts = useMemo(() => {
    const pick = explicitPick;
    if (!pick || pick.scope !== `${session.id}:${sessionExecutionEngine}` || pick.value !== model.trim()) return null;
    return { company: pick.company, modelName: pick.label };
  }, [explicitPick, model, session.id, sessionExecutionEngine]);

  const codexModelBarParts = useMemo(() => isCodexEngine
    ? resolveCodexComposerModelDisplay(model, codexModels, getCachedModelProfileStore())
    : null,
  [isCodexEngine, model, codexModels, profileStoreRevision]);

  const modelDisplayLabel = useMemo(() => {
    if (codexModelBarParts) return formatModelProfileDropdownPartsTitle(codexModelBarParts);
    if (explicitPickParts) {
      return explicitPickParts.company
        ? `${explicitPickParts.company} ${explicitPickParts.modelName}`
        : explicitPickParts.modelName;
    }
    if (profileEngine) {
      const store = getCachedModelProfileStore();
      const fromActive = resolveActiveModelProfileComposerBarLabel(profileEngine, store);
      if (fromActive) {
        if (!isCodexEngine && !isClaudeEngine) return fromActive;
        // Codex / Claude：会话显式切换模型后（与档案不一致），展示所选模型而非档案名。
        const effective = resolveEffectiveModelForProfileEngine(profileEngine, store)?.trim();
        if (effective && model.trim() === effective) return fromActive;
      }
    }
    if (isSelectOnlyEngine) {
      const matched = selectOnlyModelOptions.find((o) => o.value === model);
      if (matched) return matched.label;
      if (isCodexEngine) {
        // 无显式会话模型：回退生效档案/配置模型，仍无则展示「默认」（由 codex 自身决定）。
        const store = getCachedModelProfileStore();
        const fromActive = resolveActiveModelProfileComposerBarLabel("codex", store);
        if (fromActive) return fromActive;
        const effective = resolveEffectiveModelForProfileEngine("codex", store)?.trim();
        if (effective) return formatCodexModelLabel(effective);
        return "默认";
      }
      if (isClaudeEngine) return formatClaudeModelLabel(model);
      if (isDeepseekEngine) return formatDeepSeekModelLabel(model);
      if (isCodebuddyEngine) return formatCodeBuddyModelLabel(model);
      return model;
    }
    return model;
  }, [
    codexModelBarParts,
    explicitPickParts,
    selectOnlyModelOptions,
    model,
    profileEngine,
    profileStoreRevision,
    isSelectOnlyEngine,
    isCodexEngine,
    isClaudeEngine,
    isDeepseekEngine,
    isCodebuddyEngine,
  ]);

  const modelDisplayTitle = formatModelProfileDropdownPartsTitle(
    splitFlatModelDropdownLabel(modelDisplayLabel),
  );

  const activeProxyRoute = useComposerActiveProxyRoute(sessionExecutionEngine, {
    modelLabel: modelDisplayTitle,
  });

  const modelBarParts = useMemo(() => {
    if (codexModelBarParts) return codexModelBarParts;
    if (activeProxyRoute) {
      return {
        company: "",
        modelName: activeProxyRoute.label,
      };
    }
    // 用户刚在菜单里选中的项优先：档案 active / effective 还没跟上时也不能显示成别的模型。
    if (explicitPickParts) return explicitPickParts;
    if (isDeepseekEngine) {
      const known = (deepseekModels ?? []).find((item) => item.id === model.trim());
      return { company: "", modelName: formatDeepSeekModelLabel(model, known?.displayName) };
    }
    if (isCodebuddyEngine) {
      const known = (codebuddyModels ?? []).find((item) => item.id === model.trim());
      return {
        company: "",
        modelName: formatCodeBuddyModelLabel(model, known?.displayName, known?.description),
      };
    }
    const profileStore = getCachedModelProfileStore();
    if (profileEngine && profileStore) {
      const activeId = resolveActiveModelProfileId(profileEngine, profileStore);
      if (activeId) {
        const activeProfile = profileStore.profiles.find(
          (p) =>
            p.id === activeId &&
            normalizeModelProfileEngine(p.engine) === profileEngine,
        );
        if (activeProfile) {
          if (!isCodexEngine && !isClaudeEngine) {
            return resolveModelProfileDropdownParts(activeProfile);
          }
          // Codex / Claude：会话显式切换后展示所选模型；仅与会话模型一致时才展示档案。
          const effective = resolveEffectiveModelForProfileEngine(
            profileEngine,
            profileStore,
          )?.trim();
          if (effective && model.trim() === effective) {
            return resolveModelProfileDropdownParts(activeProfile);
          }
        }
      }
      const linked = findProfileByModelId(profileEngine, model, profileStore);
      if (linked) return resolveModelProfileDropdownParts(linked);
      const fromModelId = resolveModelProfileDropdownLabelByModelId(
        profileEngine,
        model,
        profileStore,
      );
      if (fromModelId) return splitFlatModelDropdownLabel(fromModelId);
    }
    return splitFlatModelDropdownLabel(modelDisplayLabel);
  }, [
    codexModelBarParts,
    activeProxyRoute,
    explicitPickParts,
    modelDisplayLabel,
    model,
    profileEngine,
    profileStoreRevision,
    sessionExecutionEngine,
    isClaudeEngine,
    isDeepseekEngine,
    deepseekModels,
    isCodebuddyEngine,
    codebuddyModels,
  ]);

  const modelBarTitle = activeProxyRoute?.tooltip ?? modelDisplayTitle;

  const handlePanelOpenChange = useCallback((next: boolean) => {
    setPanelOpen(next);
    if (next) {
      setPanelMounted(true);
      void claudeModelTopbarPanelChunk;
      refreshClaudeModelPicker();
    }
  }, [refreshClaudeModelPicker]);

  const openManageProfilesPanel = useCallback(() => {
    setSelectOnlyMenuOpen(false);
    setSelectOnlyFilter("");
    setPanelOpen(true);
    setPanelMounted(true);
    void claudeModelTopbarPanelChunk;
  }, []);

  const openDeepseekSettings = useCallback(() => {
    setSelectOnlyMenuOpen(false);
    setSelectOnlyFilter("");
    setDeepseekSettingsOpen(true);
  }, []);

  const handleDeepseekSettingsSaved = useCallback(
    async (config: DeepseekHarnessConfig) => {
      const discovered = await listDeepSeekModels();
      const models = discovered.length > 0
        ? discovered
        : config.models.map((item) => ({
            id: JSON.stringify(["deepseek-official", item.id]),
            displayName: item.name?.trim() || item.id,
            description: item.description,
          }));
      await saveCachedDeepseekModels(models);
      setDeepseekModels(models);
    },
    [],
  );

  const confirmClearCodexSettings = useCallback(() => {
    setSelectOnlyMenuOpen(false);
    Modal.confirm({
      title: "清空 Codex 配置？",
      content: "将同时清空当前用户的 auth.json 与 config.toml，此操作不可恢复。",
      okText: "一键清空",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: async () => {
        await clearCodexUserSettings("all");
        dispatchClaudeUserSettingsChanged({ engine: "codex", effectiveModel: null });
        message.success("auth.json 与 config.toml 已清空");
      },
    });
  }, []);

  const handleSelectOnlyMenuClick = useCallback(
    ({ key }: { key: string }) => {
      if (typeof key !== "string" || key === "__no_match__") return;
      const pickSeq = pickQueue.next();
      const optionIndexMatch = /^opt-(\d+)$/.exec(key);
      const modelId = optionIndexMatch
        ? selectOnlyModelOptions[Number(optionIndexMatch[1])]?.value?.trim() || null
        : fromComposerModelMenuKey(key);
      if (!modelId) return;
      const pickedOption = selectOnlyModelOptions.find((o) => o.value === modelId) as
        | { value: string; label: string; company?: string; providerId?: string; profileId?: string }
        | undefined;
      // 记录用户选的那一项：底栏据此展示，不再被档案 active / effective 反算成别的模型。
      rememberExplicitPick(
        pickedOption
          ? {
              value: pickedOption.value,
              label: pickedOption.label,
              company:
                (pickedOption as { company?: string }).company?.trim() ||
                (isCodexEngine || isOpencodeEngine ? pickedOption.providerId?.trim() : "") ||
                "",
            }
          : null,
        modelId,
      );
      if (isCodexEngine) {
        // 命中已配置档案：应用档案（写入 codex 配置并广播，Composer 同步会话模型）。
        const option = pickedOption as CodexModelPickerOption | undefined;
        if (option?.profileId) {
          const profileId = option.profileId;
          // 显式选择优先：写盘返回前也由它决定底栏 / 会话模型，
          // 否则档案缓存与会话模型仍是旧值时的反算会把选择弹回上一次
          //（表现为「切换模型要点击多次才生效」）。
          pickedModelRef.current = modelId;
          setSelectOnlyMenuOpen(false);
          setSelectOnlyFilter("");
          flushSync(() => {
            onModelChange(modelId);
          });
          void saveExecutionEngineDefaultModel(sessionExecutionEngine, modelId).catch(() => undefined);
          pickQueue.run(pickSeq, async () => {
            const next = await applyClaudeModelProfile(profileId);
            if (pickQueue.current() !== pickSeq) return;
            seedModelProfileStoreCache(next);
            setProfileStoreRevision((n) => n + 1);
            // 写盘后的权威模型：默认档案 config 里的模型可能与菜单项的 modelId 不同。
            const effective = next.effectiveCodexModel?.trim() || modelId;
            pickedModelRef.current = effective;
            if (effective !== modelId) {
              void saveExecutionEngineDefaultModel(sessionExecutionEngine, effective).catch(
                () => undefined,
              );
            }
            dispatchModelProfileStoreChanged(next, { engine: "codex" });
            onModelChange(effective);
          });
          return;
        }
      }
      if (isClaudeEngine) {
        // 命中 Claude 档案：应用档案（写 settings 并广播，触发流式会话按新模型重连）。
        const option = pickedOption;
        if (option?.profileId) {
          const profileId = option.profileId;
          // 与 Codex 一致：显式选择优先，写盘返回后才让位给档案生效模型。
          pickedModelRef.current = modelId;
          setSelectOnlyMenuOpen(false);
          setSelectOnlyFilter("");
          flushSync(() => {
            onModelChange(modelId);
          });
          void saveExecutionEngineDefaultModel(sessionExecutionEngine, modelId).catch(() => undefined);
          pickQueue.run(pickSeq, async () => {
            const next = await applyClaudeModelProfile(profileId);
            if (pickQueue.current() !== pickSeq) return;
            seedModelProfileStoreCache(next);
            setProfileStoreRevision((n) => n + 1);
            const effective = next.effectiveModel?.trim() || modelId;
            pickedModelRef.current = effective;
            if (effective !== modelId) {
              void saveExecutionEngineDefaultModel(sessionExecutionEngine, effective).catch(
                () => undefined,
              );
            }
            dispatchModelProfileStoreChanged(next, {
              engine: "claude",
              sessionReconnect: true,
            });
            onModelChange(effective);
          });
          return;
        }
      }
      pickedModelRef.current = modelId;
      void saveExecutionEngineDefaultModel(sessionExecutionEngine, modelId).catch(() => undefined);
      if (modelId !== model) {
        // 先提交模型，避免受控 selectedKeys 仍是 Auto 时菜单把选择弹回去。
        flushSync(() => {
          onModelChange(modelId);
        });
        if (isClaudeEngine) {
          // 与 Codex 一致：直接切换会话模型；派发 settings 事件触发流式会话按新模型重连。
          dispatchClaudeUserSettingsChanged({
            engine: "claude",
            effectiveModel: modelId,
            sessionReconnect: true,
          });
        }
      }
      // Claude 选择同步写盘；Codex 目录模型仅更新会话，本地档案在上方显式应用。
      if (isClaudeEngine) {
        pickQueue.run(pickSeq, async () => {
          const next = await applyClaudeRuntimeModel(modelId);
          if (pickQueue.current() !== pickSeq) return;
          seedModelProfileStoreCache(next);
          setProfileStoreRevision((n) => n + 1);
        });
      }
      setSelectOnlyMenuOpen(false);
      setSelectOnlyFilter("");
    },
    [
      model,
      onModelChange,
      isCodexEngine,
      isClaudeEngine,
      isOpencodeEngine,
      rememberExplicitPick,
      pickQueue,
      selectOnlyModelOptions,
      sessionExecutionEngine,
    ],
  );

  const trigger = (
    <ModelPickerTriggerButton
      modelBarParts={modelBarParts}
      modelBarTitle={modelBarTitle}
      expanded={isSelectOnlyEngine ? selectOnlyMenuOpen : panelOpen}
      disabled={disabled}
      iconOnly={iconOnly}
    />
  );

  const modelPanelOverlay = (
    <div
      className="app-composer-model-picker-panel-overlay app-claude-model-topbar-popover"
      onMouseDown={stopSemiComposerPointerBubble}
      onClick={stopSemiComposerPointerBubble}
    >
      {panelMounted ? (
        <Suspense
          fallback={
            <div className="app-claude-model-topbar-panel app-claude-model-topbar-panel--loading">
              <Spin />
            </div>
          }
        >
          <ClaudeModelTopbarPanelLazy
            store={store}
            setStore={setStore}
            loading={profileStoreLoading}
            preferredEngine={profileEngine ?? "claude"}
            onApplied={() => setPanelOpen(false)}
          />
        </Suspense>
      ) : (
        <div className="app-claude-model-topbar-panel app-claude-model-topbar-panel--loading">
          <Spin />
        </div>
      )}
    </div>
  );

  if (isSelectOnlyEngine) {
    const hintTitle = isCursorEngine
      ? "切换 Cursor 模型"
      : isGeminiEngine
        ? "切换 Gemini 模型"
        : isQoderEngine
          ? "切换 Qoder 模型"
          : isAntigravityEngine
            ? "切换 Antigravity 模型"
            : isCodexEngine
              ? "切换 Codex 模型"
              : isClaudeEngine
                ? "切换 Claude 模型"
                : isDeepseekEngine
                  ? "切换 DeepSeek 模型"
                  : isCodebuddyEngine
                    ? "切换 CodeBuddy 模型"
                    : "切换 OpenCode 模型";
    const filterPlaceholder = isCursorEngine
      ? "过滤 Cursor 模型…"
      : isGeminiEngine
        ? "过滤 Gemini 模型…"
        : isQoderEngine
          ? "过滤 Qoder 模型…"
          : isAntigravityEngine
            ? "过滤 Antigravity 模型…"
            : isCodexEngine
              ? "过滤 Codex 模型…"
              : isClaudeEngine
                ? "过滤 Claude 模型…"
                : isDeepseekEngine
                  ? "过滤 DeepSeek 模型…"
                  : isCodebuddyEngine
                    ? "过滤 CodeBuddy 模型…"
                    : "过滤 OpenCode 模型…";
    return (
      <div className="app-composer-model-picker">
        <div className="app-composer-model-picker__row">
          <Dropdown
            classNames={{ root: "app-composer-model-picker-dropdown-overlay" }}
            popupRender={(menu) => (
              <div
                className="app-composer-model-picker-dropdown-container app-composer-model-picker-dropdown-container--filterable"
                onMouseDown={stopSemiComposerPointerBubble}
              >
                <div
                  className="app-composer-model-picker-dropdown-filter"
                  onMouseDown={stopSemiComposerPointerBubble}
                  onClick={stopSemiComposerPointerBubble}
                >
                  <Input
                    ref={(node) => {
                      selectOnlyFilterInputRef.current = node?.input ?? null;
                    }}
                    size="small"
                    allowClear
                    value={selectOnlyFilter}
                    placeholder={filterPlaceholder}
                    aria-label={filterPlaceholder}
                    onChange={(event) => setSelectOnlyFilter(event.target.value)}
                    onKeyDown={(event) => {
                      // 阻止上下键被外层 Semi 编辑器抢走；Enter 选中当前高亮项由菜单自身处理。
                      event.stopPropagation();
                      if (event.key === "Escape") {
                        event.preventDefault();
                        handleSelectOnlyMenuOpenChange(false);
                      }
                    }}
                  />
                </div>
                <div className="app-composer-model-picker-dropdown-menu-scroll">{menu}</div>
                {reasoningControl ? (
                  <div
                    className="app-composer-model-picker-dropdown-reasoning"
                    onMouseDown={stopSemiComposerPointerBubble}
                    onClick={stopSemiComposerPointerBubble}
                  >
                    <span>推理强度</span>
                    {reasoningControl}
                  </div>
                ) : null}
                {isCodexEngine || isClaudeEngine || isDeepseekEngine ? (
                  <div
                    className="app-composer-model-picker-dropdown-footer"
                    onMouseDown={stopSemiComposerPointerBubble}
                    onClick={stopSemiComposerPointerBubble}
                  >
                    {isDeepseekEngine ? (
                      <button
                        type="button"
                        className="app-composer-model-picker-dropdown-footer__btn"
                        onClick={openDeepseekSettings}
                      >
                        管理模型与 API Key…
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="app-composer-model-picker-dropdown-footer__btn"
                        onClick={openManageProfilesPanel}
                      >
                        {isCodexEngine ? "管理 Codex 档案…" : "管理 Claude 档案…"}
                      </button>
                    )}
                    {isCodexEngine ? (
                      <button
                        type="button"
                        className="app-composer-model-picker-dropdown-footer__clear-btn"
                        aria-label="一键清空 Codex 配置"
                        title="一键清空 auth.json 与 config.toml"
                        onClick={confirmClearCodexSettings}
                      >
                        <DeleteOutlined />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
            menu={{
              items: selectOnlyMenuItems,
              selectable: true,
              selectedKeys: (() => {
                const encoded = toComposerModelMenuKey(model);
                if (encoded) return [encoded];
                const selectedIndex = selectOnlyModelOptions.findIndex((item) => item.value === model);
                return selectedIndex >= 0 ? [`opt-${selectedIndex}`] : [];
              })(),
              onClick: handleSelectOnlyMenuClick,
            }}
            trigger={["click"]}
            placement="topRight"
            disabled={disabled}
            open={selectOnlyMenuOpen}
            onOpenChange={handleSelectOnlyMenuOpenChange}
          >
            <HoverHint title={hintTitle} placement="top" open={selectOnlyMenuOpen ? false : undefined}>
              <span
                className="app-composer-model-picker__trigger-wrap"
                onMouseDown={stopSemiComposerPointerBubble}
              >
                {trigger}
              </span>
            </HoverHint>
          </Dropdown>
          {isCodexEngine || isClaudeEngine ? (
            <Dropdown
              classNames={{
                root:
                  "app-composer-model-picker-panel-dropdown app-claude-model-topbar-popover app-composer-model-picker-popover",
              }}
              trigger={["click"]}
              placement="topRight"
              disabled={disabled}
              open={panelOpen}
              onOpenChange={handlePanelOpenChange}
              destroyOnHidden={false}
              getPopupContainer={() => document.body}
              popupRender={() => modelPanelOverlay}
            >
              <span className="app-composer-model-picker-panel-anchor" aria-hidden />
            </Dropdown>
          ) : null}
        </div>
        {isDeepseekEngine ? (
          <DeepseekHarnessSettingsModal
            open={deepseekSettingsOpen}
            onClose={() => setDeepseekSettingsOpen(false)}
            onSaved={handleDeepseekSettingsSaved}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className="app-composer-model-picker">
      <div className="app-composer-model-picker__row">
        <Dropdown
          classNames={{
            root:
              "app-composer-model-picker-panel-dropdown app-claude-model-topbar-popover app-composer-model-picker-popover",
          }}
          trigger={["click"]}
          placement="topRight"
          disabled={disabled}
          open={panelOpen}
          onOpenChange={handlePanelOpenChange}
          destroyOnHidden={false}
          getPopupContainer={() => document.body}
          popupRender={() => modelPanelOverlay}
        >
          <HoverHint
            title={activeProxyRoute?.tooltip ?? "模型切换"}
            placement="top"
            open={panelOpen ? false : undefined}
          >
            <span
              className="app-composer-model-picker__trigger-wrap"
              onMouseDown={stopSemiComposerPointerBubble}
            >
              {trigger}
            </span>
          </HoverHint>
        </Dropdown>
      </div>
    </div>
  );
}
// React.memo：Semi AIChatInput 每 transaction setState 会重渲染整棵子树；props 引用稳定时叶子 bail out，避免底栏组件每键 reconcile。
const MemoizedComposerModelPicker = memo(ComposerModelPickerImpl);
MemoizedComposerModelPicker.displayName = "ComposerModelPicker";
export const ComposerModelPicker = MemoizedComposerModelPicker;
