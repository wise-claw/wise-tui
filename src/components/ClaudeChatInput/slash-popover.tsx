import { useCollabComposerAgents } from "../../stores/collabComposerStore";
import React, { useState, useEffect, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { Spin } from "antd";
import { searchRepositoryFiles } from "../../services/repositoryFiles";
import { loadSlashCatalog } from "../../services/slashCatalogCache";
import type { RepositoryMentionOption } from "../../utils/projectRoleTagOptions";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { AtMentionDefaultTarget } from "../../constants/atMentionDefault";
import {
  atMentionDefaultTargetFromSlashOption,
  DEFAULT_AT_MENTION_DEFAULT_TARGET,
  encodeAtMentionDefaultSelectValue,
  isSlashOptionAtMentionDefault,
} from "../../constants/atMentionDefault";
import { resolveAtMentionSelectedIndex } from "../../utils/atMentionDefaultSelection";
import { keyboardEventToChord } from "../../utils/atMentionShortcutChord";
import { beginKeyShortcutCapture, endKeyShortcutCapture } from "../../utils/keyShortcutCaptureLock";
import type { createComposerTriggerStore, TriggerInfo } from "./slash-trigger";
import { listBuiltinSlashCommandsForEngine } from "../../constants/engineSlashCommands";
import {
  buildSlashOptionSections,
  getFilteredAtOptions,
  getFilteredSlashOptions,
  mapSlashCatalogToOptions,
  OMC_COMMANDS,
  type SlashOption,
} from "../../utils/slashPopoverOptions";
import {
  ensureSpaceAfterAtInsert,
  insertPlainAt,
  removeAtTriggerFromPlain,
  replaceSlashCommandLine,
} from "./composer-plain-utils";
import { isImeComposingKeyEvent } from "./composerImeGuard";
import {
  hasExecutionEnvironmentMention,
  stripExecutionEnvironmentMention,
} from "../../utils/executionEnvironmentDispatch";
import {
  computeSlashPopoverPlacement,
  resolveSlashPopoverOpaqueBackground,
  resolveSlashPopoverPortalRoot,
} from "./composer-trigger-anchor";
import { ExplorerTreeFileIcon, ExplorerTreeFolderIcon } from "../GitPanel/explorerTreeChrome";

export type { SlashOption };

/** 与 Semi AIChatInput 搭配：用纯文本 + 光标操作 @ / 补全，不再依赖 contentEditable DOM。 */
export interface ComposerPlainSurface {
  anchorEl: () => HTMLElement | null;
  /** 渲染弹出框时刷新 @ / 触发字符的视口锚点 */
  resolveTriggerAnchorRect?: () => DOMRect | null;
  getPlain: () => string;
  getCursor: () => number;
  setPlainAndCursor: (plain: string, cursor: number) => void;
  focus: () => void;
}

interface SlashPopoverProps {
  conversationMode?: boolean;
  surfaceRef: React.MutableRefObject<ComposerPlainSurface | null>;
  trigger: TriggerInfo & { triggerStart?: number };
  onDismiss: () => void;
  onSelect: (option: SlashOption) => void;
  repositoryPath?: string;
  employeeOptions?: Array<{ id: string; name: string }>;
  teamOptions?: Array<{ id: string; name: string }>;
  /** wise_trellis 项目下注入的角色标签选项；当前 @ 面板暂不展示。 */
  projectRoleTagOptions?: ReadonlyArray<unknown>;
  /** wise_trellis 项目下可 @ 并直接派发任务的仓库列表。 */
  projectRepositoryMentionOptions?: ReadonlyArray<RepositoryMentionOption>;
  /** 当 wise_trellis 项目隐藏员工 UI 时，把 @-mode 的员工行一并去除。 */
  hideEmployeesInAtMode?: boolean;
  codexAvailable?: boolean;
  cursorAvailable?: boolean;
  opencodeAvailable?: boolean;
  qoderAvailable?: boolean;
  antigravityAvailable?: boolean;
  deepseekAvailable?: boolean;
  codebuddyAvailable?: boolean;
  /** @ 空查询打开时默认高亮项（配置中心可改）。 */
  atMentionDefaultTarget?: AtMentionDefaultTarget;
  shortcutHints?: Readonly<Record<string, string>>;
  /** 在菜单内直接录制 / 清除 @ 提及快捷键。 */
  onAtMentionShortcutChange?: (target: AtMentionDefaultTarget, chord: string) => void | Promise<void>;
  /** 在菜单内将执行环境 / 终端 / 仓库设为 @ 默认。 */
  onAtMentionDefaultTargetChange?: (target: AtMentionDefaultTarget) => void | Promise<void>;
  /** 当前会话执行引擎：决定 `/` 补全展示哪套内置命令。 */
  sessionExecutionEngine?: SessionExecutionEngine;
  /** 弹出层 z-index；在 Ant Modal（如需求弹窗 z-index 10000）等高层级容器内需显式调高。 */
  zIndex?: number;
  /**
   * `anchored`：主窗口内 fixed portal，贴着光标上方。
   * `inline`：HUD 胶囊外的 overlay 层，避免被圆角条裁切。
   */
  layout?: "anchored" | "inline";
}

function reservedSlashLabelsForEngine(
  engine: SessionExecutionEngine | null | undefined,
): Set<string> {
  return new Set(
    listBuiltinSlashCommandsForEngine(engine).map((cmd) => cmd.label.trim().toLowerCase()),
  );
}

const EMPTY_SLASH_OPTIONS = {
  detectedPluginSlashOptions: [] as SlashOption[],
  installedPluginSlashOptions: [] as SlashOption[],
  installPluginSlashOptions: [] as SlashOption[],
  skillSlashOptions: [] as SlashOption[],
};

function MentionKindEmployeeIcon({ label = "终端" }: { label?: string }) {
  return (
    <svg
      className="app-claude-slash-popover__kind-svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label={label}
    >
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}

function slashOptionsFingerprint(options: readonly SlashOption[]): string {
  return options
    .map((o) =>
      [o.type, o.label, o.path ?? "", o.name ?? "", o.executionEngine ?? "", o.workflowId ?? ""].join(
        ":",
      ),
    )
    .join("\n");
}

function MentionKindTeamIcon() {
  return (
    <svg
      className="app-claude-slash-popover__kind-svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label="工作流"
    >
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

/** 查询词变化只更新菜单，不重渲染会话输入区和编辑器。 */
export function ComposerSlashPopover({
  triggers,
  ...props
}: Omit<SlashPopoverProps, "trigger" | "onDismiss"> & {
  triggers: ReturnType<typeof createComposerTriggerStore>;
}) {
  const trigger = React.useSyncExternalStore(triggers.subscribe, triggers.getSnapshot, triggers.getSnapshot);
  if (!trigger) return null;
  return <SlashPopover {...props} trigger={{ ...trigger, rect: null }} onDismiss={triggers.dismiss} />;
}

export function SlashPopover({
  conversationMode = false,
  surfaceRef,
  trigger,
  onDismiss,
  onSelect,
  repositoryPath,
  employeeOptions = [],
  teamOptions = [],
  projectRoleTagOptions: _projectRoleTagOptions = [],
  projectRepositoryMentionOptions = [],
  hideEmployeesInAtMode = false,
  codexAvailable = true,
  cursorAvailable = true,
  opencodeAvailable = false,
  qoderAvailable = false,
  antigravityAvailable = false,
  deepseekAvailable = false,
  codebuddyAvailable = false,
  atMentionDefaultTarget = DEFAULT_AT_MENTION_DEFAULT_TARGET,
  shortcutHints,
  onAtMentionShortcutChange,
  onAtMentionDefaultTargetChange,
  sessionExecutionEngine = "claude",
  zIndex = 1200,
  layout = "anchored",
}: SlashPopoverProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const selectedIndexRef = React.useRef(selectedIndex);
  selectedIndexRef.current = selectedIndex;
  const [recordingTarget, setRecordingTarget] = useState<AtMentionDefaultTarget | null>(null);
  const popoverListRef = React.useRef<HTMLDivElement | null>(null);
  const [fileResults, setFileResults] = useState<SlashOption[]>([]);
  const [fileLoading, setFileLoading] = useState(false);
  const [slashCatalogOptions, setSlashCatalogOptions] = useState(EMPTY_SLASH_OPTIONS);
  const [omcInstalled, setOmcInstalled] = useState(false);
  const [slashCatalogLoading, setSlashCatalogLoading] = useState(false);

  const mode = trigger.mode;
  const query = trigger.query;

  const detectedPluginLabelSet = useMemo(
    () =>
      new Set(slashCatalogOptions.detectedPluginSlashOptions.map((row) => row.label.trim().toLowerCase())),
    [slashCatalogOptions.detectedPluginSlashOptions],
  );

  useEffect(() => {
    if (mode !== "slash") {
      setSlashCatalogOptions(EMPTY_SLASH_OPTIONS);
      setOmcInstalled(false);
      setSlashCatalogLoading(false);
      return;
    }

    let cancelled = false;
    setSlashCatalogLoading(true);

    void (async () => {
      try {
        const snapshot = await loadSlashCatalog(repositoryPath?.trim() || null, {
          executionEngine: sessionExecutionEngine,
        });
        if (cancelled) return;

        const detectedLabels = new Set(
          snapshot.detectedPluginCommands.map((row) => row.label.trim().toLowerCase()),
        );
        const reserved = reservedSlashLabelsForEngine(sessionExecutionEngine);
        for (const label of detectedLabels) reserved.add(label);
        if (snapshot.omcInstalled) {
          for (const cmd of OMC_COMMANDS) {
            if (!detectedLabels.has(cmd.label.trim().toLowerCase())) {
              reserved.add(cmd.label.trim().toLowerCase());
            }
          }
        }

        setOmcInstalled(snapshot.omcInstalled);
        setSlashCatalogOptions(
          mapSlashCatalogToOptions({
            detectedPluginCommands: snapshot.detectedPluginCommands,
            installedPluginCommands: snapshot.installedPluginCommands,
            installPluginCommands: snapshot.installPluginCommands,
            projectSkills: snapshot.projectSkills,
            userSkills: snapshot.userSkills,
            reservedSkillLabels: reserved,
          }),
        );
      } catch {
        if (!cancelled) {
          setOmcInstalled(false);
          setSlashCatalogOptions(EMPTY_SLASH_OPTIONS);
        }
      } finally {
        if (!cancelled) setSlashCatalogLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [mode, repositoryPath, sessionExecutionEngine]);

  useEffect(() => {
    if (mode !== "at" || !repositoryPath) {
      setFileResults((prev) => prev.length ? [] : prev);
      setFileLoading(false);
      return;
    }

    let cancelled = false;
    setFileLoading(true);

    const token = query.replace(/^\/+/, "");
    const delayMs = token.length === 0 ? 0 : 50;

    const timer = window.setTimeout(async () => {
      if (cancelled) return;
      try {
        const entries = await searchRepositoryFiles(repositoryPath, token);
        if (cancelled) return;
        setFileResults(
          entries.map((entry) => ({
            type: "file" as const,
            label: entry.path.split("/").pop() || entry.path,
            description: entry.path,
            path: entry.path,
            isDir: entry.isDir,
          })),
        );
      } catch {
        if (!cancelled) setFileResults([]);
      } finally {
        if (!cancelled) setFileLoading(false);
      }
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, query, repositoryPath]);

  const employeeOptionsKey = useMemo(
    () => employeeOptions.map((e) => `${e.id}:${e.name}`).join("\n"),
    [employeeOptions],
  );
  const teamOptionsKey = useMemo(
    () => teamOptions.map((t) => `${t.id}:${t.name}`).join("\n"),
    [teamOptions],
  );
  const repositoryOptionsKey = useMemo(
    () =>
      projectRepositoryMentionOptions
        .map((repository) => `${repository.repositoryId}:${repository.mention}:${repository.label}`)
        .join("\n"),
    [projectRepositoryMentionOptions],
  );
  const fileResultsKey = useMemo(
    () => fileResults.map((f) => `${f.path ?? ""}:${f.label}`).join("\n"),
    [fileResults],
  );
  const slashCatalogOptionsKey = useMemo(
    () =>
      [
        slashCatalogOptions.detectedPluginSlashOptions.map((s) => s.label).join("\n"),
        slashCatalogOptions.installedPluginSlashOptions.map((s) => s.label).join("\n"),
        slashCatalogOptions.installPluginSlashOptions.map((s) => s.label).join("\n"),
        slashCatalogOptions.skillSlashOptions.map((s) => s.label).join("\n"),
      ].join("|"),
    [slashCatalogOptions],
  );
  const atMentionDefaultTargetKey = encodeAtMentionDefaultSelectValue(atMentionDefaultTarget);

  const slashFiltered = useMemo(() => {
    if (mode !== "slash") {
      return { options: [] as SlashOption[], truncated: false };
    }
    return getFilteredSlashOptions(
      query,
      slashCatalogOptions.detectedPluginSlashOptions,
      slashCatalogOptions.installedPluginSlashOptions,
      slashCatalogOptions.installPluginSlashOptions,
      slashCatalogOptions.skillSlashOptions,
      omcInstalled,
      detectedPluginLabelSet,
      sessionExecutionEngine,
    );
  }, [
    mode,
    query,
    slashCatalogOptions,
    slashCatalogOptionsKey,
    omcInstalled,
    detectedPluginLabelSet,
    sessionExecutionEngine,
  ]);

  const collabAgents = useCollabComposerAgents();
  const options = useMemo(() => {
    if (!mode) return [];
    if (mode === "slash") {
      return slashFiltered.options;
    }
    const atOptions = getFilteredAtOptions(
      query,
      fileResults,
      employeeOptions,
      teamOptions,
      projectRepositoryMentionOptions,
      hideEmployeesInAtMode,
      codexAvailable,
      cursorAvailable,
      opencodeAvailable,
      qoderAvailable,
      antigravityAvailable,
      deepseekAvailable,
      codebuddyAvailable,
    );
    const directoryOptions: SlashOption[] = collabAgents
      .filter(agent => agent.status === "enabled" && (!query || `${agent.name} ${agent.id}`.toLowerCase().includes(query.toLowerCase())))
      .map(agent => ({ type: "agent", label: agent.name, name: agent.id, description: "Wise 智能体" }));
    const combined = [...directoryOptions, ...atOptions];
    return conversationMode ? combined.filter((option) => option.type === "agent" || option.type === "file") : combined;
  }, [
    collabAgents,
    conversationMode,
    mode,
    query,
    slashFiltered,
    fileResults,
    fileResultsKey,
    employeeOptions,
    employeeOptionsKey,
    teamOptions,
    teamOptionsKey,
    projectRepositoryMentionOptions,
    repositoryOptionsKey,
    hideEmployeesInAtMode,
    codexAvailable,
    cursorAvailable,
    opencodeAvailable,
    qoderAvailable,
    antigravityAvailable,
    deepseekAvailable,
    codebuddyAvailable,
  ]);

  const slashOptionsTruncated = mode === "slash" && slashFiltered.truncated;

  const slashSections = useMemo(
    () => (mode === "slash" ? buildSlashOptionSections(options) : []),
    [mode, options],
  );

  const optionsFingerprint = useMemo(() => slashOptionsFingerprint(options), [options]);

  const targetSelectedIndex = useMemo(() => {
    if (mode === "at" && query.trim().length === 0) {
      return resolveAtMentionSelectedIndex(options, atMentionDefaultTarget);
    }
    return 0;
  }, [mode, query, options, atMentionDefaultTargetKey, atMentionDefaultTarget]);

  useEffect(() => {
    setSelectedIndex((prev) => (prev === targetSelectedIndex ? prev : targetSelectedIndex));
  }, [targetSelectedIndex]);

  const handleSelect = useCallback(
    (option: SlashOption) => {
      const surface = surfaceRef.current;
      if (!surface || !mode) return;

      let plain = surface.getPlain();
      let cursor = surface.getCursor();

      if (mode === "at") {
        if (option.type === "execution_engine" && option.executionEngineAvailable === false) {
          return;
        }
        ({ plain, cursor } = removeAtTriggerFromPlain(plain, cursor, query));
        if (option.type === "file" && option.path) {
          ({ plain, cursor } = insertPlainAt(plain, cursor, `@${conversationMode && !/^(?:[\/\\]|\.\.?[\/\\]|~[\/\\]|[a-zA-Z]:[\/\\])/.test(option.path) ? "./" : ""}${option.path}`));
        } else if (option.type === "agent" && option.name) {
          ({ plain, cursor } = insertPlainAt(plain, cursor, `@${option.name}`));
        } else if (option.type === "team" && option.name) {
          ({ plain, cursor } = insertPlainAt(plain, cursor, `@${option.name}`));
        } else if (option.type === "repository" && option.name) {
          ({ plain, cursor } = insertPlainAt(plain, cursor, `@${option.name}`));
        } else if (option.type === "execution_engine" && option.name) {
          if (hasExecutionEnvironmentMention(plain)) {
            const { text: strippedText } = stripExecutionEnvironmentMention(plain);
            plain = strippedText;
            cursor = Math.min(cursor, plain.length);
          }
          ({ plain, cursor } = insertPlainAt(plain, cursor, `@${option.name}`));
        }
        ({ plain, cursor } = ensureSpaceAfterAtInsert(plain, cursor));
      } else if (mode === "slash") {
        ({ plain, cursor } = replaceSlashCommandLine(plain, cursor, option.label));
      }

      surface.setPlainAndCursor(plain, cursor);
      onDismiss();
      onSelect(option);
    },
    [mode, query, surfaceRef, onDismiss, onSelect, conversationMode],
  );

  const handleSetAtMentionDefault = useCallback(
    (option: SlashOption) => {
      const next = atMentionDefaultTargetFromSlashOption(option);
      if (!next || !onAtMentionDefaultTargetChange) return;
      if (isSlashOptionAtMentionDefault(option, atMentionDefaultTarget)) return;
      void onAtMentionDefaultTargetChange(next);
    },
    [atMentionDefaultTarget, onAtMentionDefaultTargetChange],
  );

  useEffect(() => {
    if (mode !== "at") {
      setRecordingTarget(null);
    }
  }, [mode]);

  useEffect(() => {
    if (!recordingTarget || !onAtMentionShortcutChange) return;
    beginKeyShortcutCapture();
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.key === "Escape") {
        setRecordingTarget(null);
        return;
      }
      if (
        (event.key === "Backspace" || event.key === "Delete") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        void onAtMentionShortcutChange(recordingTarget, "");
        setRecordingTarget(null);
        return;
      }
      const chord = keyboardEventToChord(event);
      if (chord) {
        void onAtMentionShortcutChange(recordingTarget, chord);
        setRecordingTarget(null);
      }
    };
    window.addEventListener("keydown", onCaptureKeyDown, { capture: true });
    return () => {
      endKeyShortcutCapture();
      window.removeEventListener("keydown", onCaptureKeyDown, { capture: true });
    };
  }, [recordingTarget, onAtMentionShortcutChange]);

  useEffect(() => {
    if (!mode) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (recordingTarget) return;
      if (!["Escape", "Tab", "ArrowDown", "ArrowUp", "Enter"].includes(e.key)) return;
      if (isImeComposingKeyEvent(e)) return;
      const root = surfaceRef.current?.anchorEl?.();
      const target = e.target as Node | null;
      const active = document.activeElement;
      const eventComesFromSurface = Boolean(target && root?.contains(target));
      const focusIsWithinSurface = Boolean(active && root?.contains(active));
      if (!root || (!eventComesFromSurface && !focusIsWithinSurface)) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onDismiss();
        return;
      }

      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        const selected = options[selectedIndexRef.current];
        if (selected) {
          handleSelect(selected);
        }
        return;
      }

      if (options.length === 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        setSelectedIndex((i) => Math.min(i + 1, options.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setSelectedIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        const selected = options[selectedIndexRef.current];
        if (selected) {
          handleSelect(selected);
        }
      }
    };

    // 必须在 window 捕获阶段先于 Semi/Tiptap 处理方向键，否则编辑器可能移动光标并截断事件。
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [mode, options, optionsFingerprint, handleSelect, onDismiss, surfaceRef, recordingTarget]);

  useEffect(() => {
    if (!mode) return;
    const selected = popoverListRef.current?.querySelector<HTMLElement>(
      `[data-slash-option-index="${selectedIndex}"]`,
    );
    selected?.scrollIntoView({ block: "nearest" });
  }, [mode, selectedIndex, optionsFingerprint]);

  const inline = layout === "inline";
  const [layoutRevision, refreshLayout] = React.useReducer((n: number) => n + 1, 0);
  // 会话补全跟随触发字符，查询词和选择项变化不必重测。其他编辑器仍跟随光标。
  const anchorKey = trigger.triggerStart ?? trigger;
  const anchor = useMemo(() => {
    if (!mode || inline || typeof document === "undefined") return null;
    const root = surfaceRef.current?.anchorEl();
    const rect = surfaceRef.current?.resolveTriggerAnchorRect?.() ?? trigger.rect;
    if (!root || !rect) return null;
    return {
      root,
      placement: computeSlashPopoverPlacement(root, rect),
      portalRoot: resolveSlashPopoverPortalRoot(root),
      background: resolveSlashPopoverOpaqueBackground(root),
    };
  }, [mode, inline, surfaceRef, anchorKey, trigger.rect, layoutRevision]);

  const root = anchor?.root;
  useEffect(() => {
    if (!root || trigger.triggerStart === undefined) return;
    const onScroll = (event: Event) => {
      const target = event.target;
      // 排除菜单自身的 scrollIntoView 和无关消息区的流式滚动。
      if (
        target === document ||
        (target instanceof Element && (target.contains(root) || root.contains(target)))
      ) refreshLayout();
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(refreshLayout);
    observer?.observe(root);
    window.addEventListener("resize", refreshLayout);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", refreshLayout);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [root, trigger.triggerStart]);

  if (!mode || typeof document === "undefined" || (!inline && !anchor)) return null;
  const placement = anchor?.placement;
  const portalRoot = anchor?.portalRoot ?? document.body;
  const opaqueBackground = anchor?.background ?? "#ffffff";

  const popoverBaseStyle: React.CSSProperties = inline
    ? {
        position: "fixed",
        left: 12,
        right: 12,
        bottom: 56,
        top: "auto",
        width: "auto",
        maxHeight: 280,
        overflowY: "auto",
        zIndex: 50,
        background: "#ffffff",
        backgroundColor: "#ffffff",
      }
    : {
        position: "fixed",
        left: `${placement!.left}px`,
        bottom: `${placement!.bottom}px`,
        zIndex,
        width: "480px",
        background: opaqueBackground,
        backgroundColor: opaqueBackground,
        opacity: 1,
        border: "1px solid var(--ant-color-border-secondary)",
        borderRadius: "8px",
        boxShadow: "var(--ant-box-shadow-secondary)",
      };

  const popoverClassName = inline
    ? "app-claude-slash-popover app-claude-slash-popover--inline"
    : "app-claude-slash-popover";

  const mountPopover = (node: React.ReactElement) =>
    portalRoot ? createPortal(node, portalRoot) : node;

  if (mode === "at" && fileLoading && options.length === 0) {
    return mountPopover(
      <div
        className={popoverClassName}
        style={{
          ...popoverBaseStyle,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "12px",
        }}
      >
        <Spin size="small" />
      </div>,
    );
  }

  if (mode === "slash" && slashCatalogLoading && options.length === 0) {
    return mountPopover(
      <div
        className={popoverClassName}
        style={{
          ...popoverBaseStyle,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "12px",
        }}
      >
        <Spin size="small" />
      </div>,
    );
  }

  if (options.length === 0) return null;

  return mountPopover(
    <div
      ref={popoverListRef}
      className={popoverClassName}
      role="listbox"
      aria-label={mode === "at" ? "@ 提及选项" : "命令选项"}
      style={{
        ...popoverBaseStyle,
        maxHeight: inline ? 280 : "400px",
        overflowY: "auto",
        padding: "4px",
      }}
    >
      {mode === "slash" ? (
        <>
          {slashSections.map((section) => (
            <div key={section.group}>
              <div className="app-claude-slash-popover-group-title">{section.title}</div>
              {section.items.map(({ option, flatIndex }) => (
                <div
                  key={`${option.type}-${option.group ?? ""}-${option.label}-${option.path ?? ""}-${option.workflowId ?? ""}`}
                  data-slash-option-index={flatIndex}
                  role="option"
                  aria-selected={flatIndex === selectedIndex}
                  className={`app-claude-slash-popover-item ${flatIndex === selectedIndex ? "app-claude-slash-popover-item--active" : ""}`}
                  onClick={() => handleSelect(option)}
                  onMouseEnter={() => setSelectedIndex(flatIndex)}
                  style={{ gap: 0, padding: "3px 4px" }}
                >
                  {renderOptionContent(option)}
                </div>
              ))}
            </div>
          ))}
          {slashOptionsTruncated ? (
            <div
              className="app-claude-slash-popover-group-title"
              style={{ color: "var(--ant-color-text-tertiary)", fontWeight: 400 }}
            >
              继续输入以筛选更多命令…
            </div>
          ) : null}
        </>
      ) : (
        options.map((opt, i) => {
          const shortcutTarget = atMentionDefaultTargetFromSlashOption(opt);
          const shortcutTargetKey = shortcutTarget
            ? encodeAtMentionDefaultSelectValue(shortcutTarget)
            : undefined;
          const shortcut = shortcutTargetKey ? shortcutHints?.[shortcutTargetKey] : undefined;
          const isRecordingShortcut = Boolean(
            recordingTarget &&
              shortcutTargetKey &&
              encodeAtMentionDefaultSelectValue(recordingTarget) === shortcutTargetKey,
          );
          const showExecutionEngineTitle =
            opt.type === "execution_engine" &&
            (i === 0 || options[i - 1]?.type !== "execution_engine");
          const showEmployeeTitle =
            opt.type === "agent" &&
            (i === 0 || options[i - 1]?.type !== "execution_engine") &&
            options[i - 1]?.type !== "agent";
          const showRepositoryTitle =
            opt.type === "repository" && options[i - 1]?.type !== "repository";
          return (
            <div key={`${opt.type}-${opt.group ?? ""}-${opt.label}-${opt.path ?? ""}-${opt.workflowId ?? ""}-${opt.repositoryId ?? ""}`}>
              {showExecutionEngineTitle ? (
                <div className="app-claude-slash-popover-group-title">执行环境</div>
              ) : null}
              {showEmployeeTitle ? (
                <div className="app-claude-slash-popover-group-title">{conversationMode ? "群成员" : "终端"}</div>
              ) : null}
              {showRepositoryTitle ? (
                <div className="app-claude-slash-popover-group-title">仓库 · 选择后派发任务</div>
              ) : null}
              <div
                data-slash-option-index={i}
                role="option"
                aria-selected={i === selectedIndex}
                className={`app-claude-slash-popover-item-wrap${
                  i === selectedIndex ? " app-claude-slash-popover-item-wrap--active" : ""
                }`}
                onMouseEnter={() => setSelectedIndex(i)}
              >
                <div
                  title={`${opt.label}${shortcut ? `（${shortcut}）` : ""}；↑ / ↓ 选择，Enter 确认，Esc 关闭`}
                  className={`app-claude-slash-popover-item${
                    i === selectedIndex ? " app-claude-slash-popover-item--active" : ""
                  }${
                    opt.type === "execution_engine" && opt.executionEngineAvailable === false
                      ? " app-claude-slash-popover-item--disabled"
                      : ""
                  }`}
                  onClick={() => {
                    if (opt.type === "execution_engine" && opt.executionEngineAvailable === false) return;
                    handleSelect(opt);
                  }}
                  style={{ gap: 0, padding: "3px 4px" }}
                >
                  {renderOptionContent(
                    opt,
                    !conversationMode && isSlashOptionAtMentionDefault(opt, atMentionDefaultTarget),
                    conversationMode,
                  )}
                </div>
                {!conversationMode && shortcutTarget && onAtMentionShortcutChange ? (
                  <span className="app-claude-slash-popover-item__shortcut-group">
                    <button
                      type="button"
                      className={`app-claude-slash-popover-item__shortcut-btn${
                        isRecordingShortcut
                          ? " app-claude-slash-popover-item__shortcut-btn--recording"
                          : shortcut
                            ? " app-claude-slash-popover-item__shortcut-btn--bound"
                            : ""
                      }`}
                      title={
                        isRecordingShortcut
                          ? "按下含修饰键的组合键（Esc 取消，Backspace 清除）"
                          : shortcut
                            ? `快捷键 ${shortcut}（点击修改）`
                            : "设置快捷键（需含修饰键，如 ⌥⇧1）"
                      }
                      aria-label={
                        isRecordingShortcut
                          ? "正在录制快捷键"
                          : shortcut
                            ? `更改快捷键 ${shortcut}`
                            : "设置快捷键"
                      }
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        event.stopPropagation();
                        setRecordingTarget(isRecordingShortcut ? null : shortcutTarget);
                      }}
                    >
                      {isRecordingShortcut ? "请按键…" : shortcut ?? "快捷键"}
                    </button>
                    {!isRecordingShortcut && shortcut ? (
                      <button
                        type="button"
                        className="app-claude-slash-popover-item__shortcut-clear"
                        title="清除快捷键"
                        aria-label="清除快捷键"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.stopPropagation();
                          void onAtMentionShortcutChange(shortcutTarget, "");
                        }}
                      >
                        ×
                      </button>
                    ) : null}
                  </span>
                ) : shortcut ? (
                  <kbd
                    className="app-claude-slash-popover-item__shortcut"
                    title={`快捷键 ${shortcut}`}
                  >
                    {shortcut}
                  </kbd>
                ) : null}
                {!conversationMode && shortcutTarget && onAtMentionDefaultTargetChange ? (
                  <button
                    type="button"
                    className={`app-claude-slash-popover-item__default-btn${
                      isSlashOptionAtMentionDefault(opt, atMentionDefaultTarget)
                        ? " app-claude-slash-popover-item__default-btn--current"
                        : ""
                    }`}
                    title={
                      isSlashOptionAtMentionDefault(opt, atMentionDefaultTarget)
                        ? "已是 @ 打开时的默认选中项"
                        : "设为 @ 打开时的默认选中项"
                    }
                    aria-label={
                      isSlashOptionAtMentionDefault(opt, atMentionDefaultTarget)
                        ? "已是默认"
                        : "设为默认"
                    }
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleSetAtMentionDefault(opt);
                    }}
                  >
                    {isSlashOptionAtMentionDefault(opt, atMentionDefaultTarget) ? "默认" : "设为默认"}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })
      )}
    </div>,
  );
}

function renderOptionContent(opt: SlashOption, isAtMentionDefault = false, conversationMode = false) {
  return (
    <>
      {opt.type !== "file" && (
        <span style={{ fontSize: "14px", flexShrink: 0, marginRight: "8px", display: "flex", alignItems: "center" }}>
          {opt.type === "execution_engine" ? (
            <ExecutionEngineMentionIcon engine={opt.executionEngine ?? "claude"} />
          ) : opt.type === "agent" ? (
            <svg
              className="app-claude-slash-popover__kind-svg"
              width="16"
              height="16"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ display: "block" }}
            >
              <rect x="3.5" y="7" width="13" height="9" rx="3" fill="none" />
              <circle cx="7.5" cy="11.5" r="1" fill="currentColor" />
              <circle cx="12.5" cy="11.5" r="1" fill="currentColor" />
              <path d="M10 3.5v2.5" />
              <circle cx="10" cy="3" r="1.2" fill="none" />
              <path d="M5.5 4 4 7" />
              <path d="M14.5 4l1.5 3" />
            </svg>
          ) : opt.type === "team" ? (
            <svg
              className="app-claude-slash-popover__kind-svg"
              width="16"
              height="16"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ display: "block" }}
            >
              <circle cx="7" cy="8" r="3" />
              <circle cx="13" cy="10" r="3" />
              <path d="M2.5 17c0-2 2.5-3.5 4.5-3.5s4.5 1.5 4.5 3.5" />
              <path d="M16.5 17c0-1.5-1.27-2.73-3-3" />
            </svg>
          ) : opt.type === "repository" ? (
            <svg
              className="app-claude-slash-popover__kind-svg"
              width="16"
              height="16"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ display: "block" }}
              aria-hidden
            >
              <path d="M3 5.5 10 2l7 3.5v9L10 18l-7-3.5v-9Z" />
              <path d="m3 5.5 7 3.5 7-3.5M10 9v9" />
            </svg>
          ) : (
            <svg
              className="app-claude-slash-popover__kind-svg"
              width="16"
              height="16"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ display: "block" }}
            >
              <polyline points="11 1 3 10 10 10 9 19 17 9 10 9 11 1" />
            </svg>
          )}
        </span>
      )}
      {opt.type === "file" && opt.isDir ? (
        <ExplorerTreeFolderIcon
          name={opt.label || opt.path?.split("/").pop() || "folder"}
          expanded={false}
          className="app-claude-slash-popover__file-icon"
        />
      ) : null}
      {opt.type === "file" && !opt.isDir ? (
        <ExplorerTreeFileIcon
          fileName={opt.label || opt.path?.split("/").pop() || "file"}
          className="app-claude-slash-popover__file-icon"
        />
      ) : null}
      <span
        style={{
          flex: 1,
          minWidth: 0,
          display: "flex",
          alignItems: "center",
          gap: 8,
        }}
      >
        <span
          style={{
            fontWeight: 500,
            fontSize: "13px",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            flexShrink: 0,
            maxWidth: "min(220px, 46%)",
          }}
        >
          {opt.label}
        </span>
        {opt.type === "file" && opt.path && opt.path !== "__pick__" && (
          <span
            style={{
              color: "var(--ant-color-text-tertiary)",
              fontSize: "12px",
              marginLeft: "12px",
              flexShrink: 0,
              maxWidth: "300px",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {opt.description ?? opt.path}
          </span>
        )}
        {(opt.type === "command" ||
          opt.type === "execution_engine" ||
          opt.type === "repository") &&
          opt.description && (
          <span
            style={{
              color: "var(--ant-color-text-tertiary)",
              fontSize: "12px",
              flex: "1 1 0%",
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {opt.description}
            {isAtMentionDefault ? " (默认)" : ""}
          </span>
        )}
        {opt.type === "agent" && isAtMentionDefault ? (
          <span className="app-claude-slash-popover-item__default-badge">默认</span>
        ) : null}
        {opt.type === "agent" && (
          <span className="app-claude-slash-popover__kind" title={conversationMode ? "群成员" : "终端"}>
            <MentionKindEmployeeIcon label={conversationMode ? "群成员" : "终端"} />
          </span>
        )}
        {opt.type === "team" && (
          <span className="app-claude-slash-popover__kind" title="工作流">
            <MentionKindTeamIcon />
          </span>
        )}
        {opt.type === "repository" && (
          <span className="app-claude-slash-popover__kind" title="仓库">
            仓库
          </span>
        )}
      </span>
    </>
  );
}

function ExecutionEngineMentionIcon({ engine }: { engine: SessionExecutionEngine }) {
  if (engine === "claude") {
    return (
      <svg
        className="app-claude-slash-popover__kind-svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ display: "block" }}
        aria-hidden
      >
        <polyline points="4 17 10 11 4 5" />
        <line x1="12" y1="19" x2="20" y2="19" />
      </svg>
    );
  }
  if (engine === "codex") {
    return (
      <svg
        className="app-claude-slash-popover__kind-svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ display: "block" }}
        aria-hidden
      >
        <polygon points="12 2 2 7 12 12 22 7 12 2" />
        <polyline points="2 17 12 22 22 17" />
        <polyline points="2 12 12 17 22 12" />
      </svg>
    );
  }
  return (
    <svg
      className="app-claude-slash-popover__kind-svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ display: "block" }}
      aria-hidden
    >
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
      <path d="M12 12l8-4.5" />
      <path d="M12 12v9" />
      <path d="M12 12L4 7.5" />
    </svg>
  );
}
