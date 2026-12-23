import {
  CloseOutlined,
  ExpandAltOutlined,
  HolderOutlined,
  LoadingOutlined,
  MinusOutlined,
  PlusOutlined,
} from "@ant-design/icons";
import { Button, Spin, message } from "antd";
import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type {
  ClaudeComposerExecuteBubbleOptions,
  ClaudeSession,
  EmployeeItem,
  PendingExecutionTask,
  ProjectItem,
  Repository,
  SessionExecutionEngine,
  WorkflowTemplateItem,
} from "../../types";
import type { ClaudeSessionConnectionKind } from "../../constants/claudeConnection";
import {
  closeFloatingSession,
  setFloatingSessionBinding,
  setFloatingSessionMinimized,
  setFloatingSessionPosition,
  setFloatingSessionRect,
  useFloatingSessionState,
} from "../../stores/floatingSessionStore";
import {
  getClaudeSessionSnapshot,
  useClaudeSessionLiveSnapshot,
  useClaudeSessionsStructureSnapshot,
} from "../../stores/claudeSessionsLiveStore";
import {
  resolveSidebarSessionTitle,
  sidebarSessionPreferenceKey,
  useSidebarSessionPreferences,
} from "../../stores/sidebarSessionPreferencesStore";
import { useDockSlice } from "../../hooks/useDockSlice";
import { buildPaneSessionOptions, filterPaneSessionOptions } from "../../utils/paneSessionOptions";
import { buildWorkspaceRepositoryFlatSelectOptions } from "../../utils/workspaceRepositoryTreeSelect";
import {
  normalizeRepositoryPathKey,
  resolveRepositoryForSession,
} from "../../utils/repositoryMainSessionBinding";
import { resolveEngineForSession } from "../../utils/sessionExecutionEngine";
import {
  FLOATING_SESSION_PILL_HEIGHT,
  FLOATING_SESSION_PILL_WIDTH,
  clampFloatingSessionPosition,
  clampFloatingSessionSize,
  resizeFloatingSessionRect,
  resolveDefaultFloatingSessionRect,
  type FloatingSessionPoint,
  type FloatingSessionRect,
  type FloatingSessionResizeDirection,
} from "../../utils/floatingSessionGeometry";
import {
  floatingSessionCloseShortcutLabel,
  shouldFloatingSessionHandleCloseShortcut,
} from "../../utils/floatingSessionShortcut";
import { ClaudeSessionMessagesColumn } from "../ClaudeSessions/ClaudeSessionMessagesColumn";
import { composerRegionChunk } from "../ClaudeSessions/ClaudeChatComposerTray";
import { getSessionPreview } from "../ClaudeSessions/claudeChatHelpers";
import { PaneRepositoryPicker } from "../ClaudeSessions/PaneRepositoryPicker";
import { PaneSessionPicker } from "../ClaudeSessions/PaneSessionPicker";
import { IconFloatingSession } from "../icons/IconFloatingSession";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import "./FloatingSessionWindow.css";

const ComposerRegionLazy = lazyWithRetry(() =>
  composerRegionChunk.then((module) => ({ default: module.ComposerRegion })),
);

const RESIZE_DIRECTIONS: readonly FloatingSessionResizeDirection[] = [
  "n",
  "s",
  "e",
  "w",
  "nw",
  "ne",
  "sw",
  "se",
];

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      "button, a, input, textarea, select, [role='button'], [role='combobox'], .ant-select, .ant-dropdown-trigger",
    ),
  );
}

function readViewportSize(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  return {
    width: window.innerWidth || 1280,
    height: window.innerHeight || 800,
  };
}

export interface FloatingSessionWindowProps {
  sessions: ClaudeSession[];
  repositories: Repository[];
  projects: ProjectItem[];
  activeRepository?: Repository;
  repositoryMainBindings?: Record<string, string>;
  employees?: EmployeeItem[];
  mentionEmployees?: EmployeeItem[];
  workflowTemplates?: WorkflowTemplateItem[];
  workflowGraphStatusByWorkflowId?: Record<string, string>;
  codexAvailable?: boolean;
  cursorAvailable?: boolean;
  opencodeAvailable?: boolean;
  qoderAvailable?: boolean;
  antigravityAvailable?: boolean;
  deepseekAvailable?: boolean;
  codebuddyAvailable?: boolean;
  onCreateFloatingSession: (repository: Repository) => Promise<string | null>;
  onExecuteSession: (
    sessionId: string,
    prompt: string,
    dispatchTarget?: Pick<
      PendingExecutionTask,
      "targetType" | "targetEmployeeName" | "targetWorkflowId" | "targetWorkflowName"
    >,
    executeOptions?: ClaudeComposerExecuteBubbleOptions,
  ) => boolean | void | Promise<boolean | void>;
  onCancelSession: (sessionId: string, opts?: { retractLastUserTurn?: boolean }) => void;
  onUpdateSessionModel: (
    sessionId: string,
    model: string,
    opts?: { persistDefault?: boolean },
  ) => void;
  onUpdateSessionConnectionKind: (
    sessionId: string,
    kind: ClaudeSessionConnectionKind,
  ) => void | Promise<void>;
  onUpdateSessionUltracode?: (sessionId: string, next: boolean | null) => void;
  onUpdateSessionCodexReasoningEffort?: (sessionId: string, effort: string) => void;
  onUpdateSessionClaudeReasoningEffort?: (sessionId: string, effort: string) => void;
  onUpdateSessionExecutionEngine?: (
    sessionId: string,
    engine: SessionExecutionEngine,
  ) => void | Promise<void>;
  onOpenExecutionEnvironment?: () => void;
  onRespondToQuestion: (sessionId: string, answers: string[], customAnswer?: string) => void;
  onDismissQuestion: (sessionId: string) => void;
  onRespondToPermission: (sessionId: string, response: "allow_once" | "allow_always" | "deny") => void;
  onToggleTodo: (sessionId: string, todoId: string) => void;
  onClearFollowups: (sessionId: string) => void;
  onClearRevertItems: (sessionId: string) => void;
  onSendFollowup: (sessionId: string, id: string) => void;
  onRestoreRevert: (sessionId: string, id: string) => void | Promise<void>;
  onAppendSystemMessage?: (sessionId: string, text: string) => void;
  onAppendUserMessage?: (sessionId: string, text: string) => void;
  onCompactSessionHistory?: (sessionId: string) => void | Promise<void>;
  onClearSessionHistory?: (sessionId: string) => void | Promise<void>;
  onSwitchMainSession?: (sessionId: string) => void;
  onOpenTaskDetail?: (taskId: string) => void;
  onOpenHistorySessionInInspector?: (sessionId: string) => void;
}

export const FloatingSessionWindow = memo(function FloatingSessionWindow({
  sessions,
  repositories,
  projects,
  activeRepository,
  repositoryMainBindings = {},
  employees = [],
  mentionEmployees = [],
  workflowTemplates = [],
  workflowGraphStatusByWorkflowId = {},
  codexAvailable = true,
  cursorAvailable = true,
  opencodeAvailable = false,
  qoderAvailable = false,
  antigravityAvailable = false,
  deepseekAvailable = false,
  codebuddyAvailable = false,
  onCreateFloatingSession,
  onExecuteSession,
  onCancelSession,
  onUpdateSessionModel,
  onUpdateSessionConnectionKind,
  onUpdateSessionUltracode,
  onUpdateSessionCodexReasoningEffort,
  onUpdateSessionClaudeReasoningEffort,
  onUpdateSessionExecutionEngine,
  onOpenExecutionEnvironment,
  onRespondToQuestion,
  onDismissQuestion,
  onRespondToPermission,
  onToggleTodo,
  onClearFollowups,
  onClearRevertItems,
  onSendFollowup,
  onRestoreRevert,
  onAppendSystemMessage,
  onAppendUserMessage,
  onCompactSessionHistory,
  onClearSessionHistory,
  onSwitchMainSession,
  onOpenTaskDetail,
  onOpenHistorySessionInInspector,
}: FloatingSessionWindowProps) {
  const floating = useFloatingSessionState();
  const structureSessions = useClaudeSessionsStructureSnapshot(floating.open);
  const allSessions = structureSessions.length > 0 ? structureSessions : sessions;
  const preferences = useSidebarSessionPreferences();
  const [viewport, setViewport] = useState(readViewportSize);
  const [creating, setCreating] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [resizing, setResizing] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const creatingRef = useRef(false);
  const autoInitTriedRef = useRef(false);

  const dragSessionRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startX: number;
    startY: number;
    latestX: number;
    latestY: number;
    moved: boolean;
    pillMode: boolean;
  } | null>(null);

  const resizeSessionRef = useRef<{
    pointerId: number;
    direction: FloatingSessionResizeDirection;
    startClientX: number;
    startClientY: number;
    startRect: FloatingSessionRect;
    latestRect: FloatingSessionRect;
  } | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => {
      setViewport(readViewportSize());
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Resolve bound session (checking both structure list and live snapshot for freshly created sessions)
  const boundSession = useMemo<ClaudeSession | null>(() => {
    if (!floating.sessionId) return null;
    return (
      allSessions.find(
        (item) => item.id === floating.sessionId || item.claudeSessionId === floating.sessionId,
      ) ??
      getClaudeSessionSnapshot(floating.sessionId) ??
      null
    );
  }, [allSessions, floating.sessionId]);

  const liveSession = useClaudeSessionLiveSnapshot(
    boundSession?.id ?? floating.sessionId ?? "",
    floating.open && Boolean(boundSession?.id || floating.sessionId),
  );
  const currentSession = liveSession ?? boundSession;

  // Resolve repository independently for the floating window
  const currentRepository = useMemo<Repository | null>(() => {
    if (floating.repositoryId != null) {
      const explicit = repositories.find((repo) => repo.id === floating.repositoryId);
      if (explicit) return explicit;
    }
    if (currentSession) {
      const fromSession = resolveRepositoryForSession({
        session: currentSession,
        repositories,
        bindings: repositoryMainBindings,
        sessions: allSessions,
      });
      if (fromSession) return fromSession;
    }
    return activeRepository ?? repositories[0] ?? null;
  }, [
    activeRepository,
    allSessions,
    currentSession,
    floating.repositoryId,
    repositories,
    repositoryMainBindings,
  ]);

  // Keep repositoryId synced when a specific session is opened directly (e.g. from sidebar menu)
  useEffect(() => {
    if (!floating.open || !currentSession || !currentRepository) return;
    const sessionRepoKey = normalizeRepositoryPathKey(currentSession.repositoryPath);
    const currentRepoKey = normalizeRepositoryPathKey(currentRepository.path);
    if (sessionRepoKey && sessionRepoKey !== currentRepoKey) {
      const matched = repositories.find(
        (repo) => normalizeRepositoryPathKey(repo.path) === sessionRepoKey,
      );
      if (matched && matched.id !== floating.repositoryId) {
        setFloatingSessionBinding({ repositoryId: matched.id });
      }
    } else if (floating.repositoryId == null) {
      setFloatingSessionBinding({ repositoryId: currentRepository.id });
    }
  }, [currentRepository, currentSession, floating.open, floating.repositoryId, repositories]);

  const handleCreateNewSession = useCallback(
    async (targetRepo?: Repository | null) => {
      const repo = targetRepo ?? currentRepository;
      if (!repo) {
        message.warning("请先在工作台添加并选择一个仓库");
        return;
      }
      if (creatingRef.current) return;
      creatingRef.current = true;
      setCreating(true);
      try {
        const newSessionId = await onCreateFloatingSession(repo);
        if (newSessionId) {
          setFloatingSessionBinding({
            sessionId: newSessionId,
            repositoryId: repo.id,
          });
        }
      } catch (err) {
        message.error(err instanceof Error ? err.message : "创建浮窗会话失败");
      } finally {
        creatingRef.current = false;
        setCreating(false);
      }
    },
    [currentRepository, onCreateFloatingSession],
  );

  // Auto-create an independent floating session when opened with no valid session bound yet
  useEffect(() => {
    if (!floating.open) {
      autoInitTriedRef.current = false;
      return;
    }
    if (currentSession) {
      autoInitTriedRef.current = true;
      return;
    }
    if (autoInitTriedRef.current || creatingRef.current || !currentRepository) return;
    autoInitTriedRef.current = true;
    void handleCreateNewSession(currentRepository);
  }, [currentRepository, currentSession, floating.open, handleCreateNewSession]);

  // Focus floating composer when explicitly opened/restored
  useEffect(() => {
    if (!floating.open || floating.minimized || !currentSession) return;
    const timer = window.setTimeout(() => {
      const editor = rootRef.current?.querySelector<HTMLElement>(
        ".wise-floating-session__composer .app-claude-semi-chat-input-wrap .tiptap",
      );
      editor?.focus();
    }, 90);
    return () => window.clearTimeout(timer);
  }, [floating.focusRequestNonce, floating.minimized, floating.open, currentSession?.id]);

  // ⌘W / Ctrl+W：关闭独立浮窗会话（捕获阶段拦截，避免被编辑器输入吞掉）
  useEffect(() => {
    if (!floating.open || typeof window === "undefined") return;
    const handleCloseShortcut = (event: KeyboardEvent) => {
      if (
        !shouldFloatingSessionHandleCloseShortcut(event, {
          open: floating.open,
          minimized: floating.minimized,
          rootElement: rootRef.current,
        })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeFloatingSession();
    };
    window.addEventListener("keydown", handleCloseShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleCloseShortcut, { capture: true });
  }, [floating.minimized, floating.open]);

  // Compute clamped rect
  const resolvedRect = useMemo<FloatingSessionRect>(() => {
    if (!floating.position) {
      return resolveDefaultFloatingSessionRect(viewport);
    }
    const size = clampFloatingSessionSize(floating.size, viewport);
    const pos = clampFloatingSessionPosition(floating.position, size, viewport);
    return { ...pos, ...size };
  }, [floating.position, floating.size, viewport]);

  const pillPosition = useMemo<FloatingSessionPoint>(() => {
    const base = floating.position ?? {
      x: resolvedRect.x + resolvedRect.width - FLOATING_SESSION_PILL_WIDTH,
      y: resolvedRect.y + resolvedRect.height - FLOATING_SESSION_PILL_HEIGHT,
    };
    return clampFloatingSessionPosition(
      base,
      { width: FLOATING_SESSION_PILL_WIDTH, height: FLOATING_SESSION_PILL_HEIGHT },
      viewport,
    );
  }, [floating.position, resolvedRect, viewport]);

  // Repository picker options
  const repoPickerData = useMemo(() => {
    const flatOptions = buildWorkspaceRepositoryFlatSelectOptions(projects, repositories, {
      includeProjects: false,
    });
    const items = flatOptions.map((item) => ({ key: item.value, label: item.label }));
    const selectedKey = currentRepository ? `repo:${currentRepository.id}` : "";
    const matched = flatOptions.find((item) => item.value === selectedKey);
    return {
      selectedKey,
      label: matched?.label || currentRepository?.name?.trim() || "选择仓库",
      items,
    };
  }, [currentRepository, projects, repositories]);

  // Session picker options scoped to floating window's selected repository
  const sessionPickerOptions = useMemo(() => {
    const repoPath = currentRepository?.path?.trim() || currentSession?.repositoryPath?.trim() || "";
    if (!repoPath) return [];
    const allBuilt = buildPaneSessionOptions(allSessions, "", [], preferences);
    const filtered = filterPaneSessionOptions(allBuilt, repoPath).map((opt) => ({
      ...opt,
      disabled: false,
    }));
    if (
      currentSession &&
      !filtered.some((opt) => opt.value === currentSession.id)
    ) {
      const label = resolveSidebarSessionTitle(
        preferences[sidebarSessionPreferenceKey(repoPath, currentSession)],
        getSessionPreview(currentSession),
      );
      return [
        {
          value: currentSession.id,
          repositoryPath: repoPath,
          label,
          disabled: false,
          status: currentSession.status,
        },
        ...filtered,
      ];
    }
    return filtered;
  }, [allSessions, currentRepository?.path, currentSession, preferences]);

  const currentSessionTitle = useMemo(() => {
    if (!currentSession) return "浮窗会话";
    const repoPath = currentRepository?.path?.trim() || currentSession.repositoryPath?.trim() || "";
    return resolveSidebarSessionTitle(
      preferences[sidebarSessionPreferenceKey(repoPath, currentSession)],
      getSessionPreview(currentSession),
    );
  }, [currentRepository?.path, currentSession, preferences]);

  const handleSelectFloatingRepository = useCallback(
    (key: string) => {
      if (!key.startsWith("repo:")) return;
      const repoId = Number(key.slice(5));
      if (!Number.isFinite(repoId)) return;
      const targetRepo = repositories.find((repo) => repo.id === repoId);
      if (!targetRepo) return;
      if (currentRepository?.id === targetRepo.id) return;

      // Switch floating window to the most recent session of targetRepo, or create a fresh independent one
      const repoKey = normalizeRepositoryPathKey(targetRepo.path);
      const existing = allSessions.find(
        (item) => !item.isSide && normalizeRepositoryPathKey(item.repositoryPath) === repoKey,
      );
      if (existing) {
        setFloatingSessionBinding({
          repositoryId: targetRepo.id,
          sessionId: existing.id,
        });
      } else {
        setFloatingSessionBinding({
          repositoryId: targetRepo.id,
          sessionId: null,
        });
        void handleCreateNewSession(targetRepo);
      }
    },
    [allSessions, currentRepository?.id, handleCreateNewSession, repositories],
  );

  const handleSelectFloatingSession = useCallback(
    (sessionId: string) => {
      const target = allSessions.find((item) => item.id === sessionId);
      const repo = target
        ? resolveRepositoryForSession({
            session: target,
            repositories,
            bindings: repositoryMainBindings,
            sessions: allSessions,
          })
        : currentRepository;
      setFloatingSessionBinding({
        sessionId,
        repositoryId: repo?.id ?? currentRepository?.id ?? null,
      });
    },
    [allSessions, currentRepository, repositories, repositoryMainBindings],
  );

  // ── Drag handlers (header & minimized pill) ──
  const startDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, pillMode: boolean) => {
      if (event.button !== 0) return;
      if (isInteractiveDragTarget(event.target)) return;
      event.preventDefault();
      if (!pillMode) {
        rootRef.current?.focus({ preventScroll: true });
      }
      const startOrigin = pillMode ? pillPosition : { x: resolvedRect.x, y: resolvedRect.y };
      dragSessionRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startX: startOrigin.x,
        startY: startOrigin.y,
        latestX: startOrigin.x,
        latestY: startOrigin.y,
        moved: false,
        pillMode,
      };
      setDragging(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
    },
    [pillPosition, resolvedRect.x, resolvedRect.y],
  );

  const moveDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      const dx = event.clientX - session.startClientX;
      const dy = event.clientY - session.startClientY;
      if (!session.moved && Math.hypot(dx, dy) >= 4) {
        session.moved = true;
      }
      const boxSize = session.pillMode
        ? { width: FLOATING_SESSION_PILL_WIDTH, height: FLOATING_SESSION_PILL_HEIGHT }
        : { width: resolvedRect.width, height: resolvedRect.height };
      const clamped = clampFloatingSessionPosition(
        { x: session.startX + dx, y: session.startY + dy },
        boxSize,
        readViewportSize(),
      );
      session.latestX = clamped.x;
      session.latestY = clamped.y;
      setFloatingSessionPosition(clamped);
    },
    [resolvedRect.height, resolvedRect.width],
  );

  const endDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragSessionRef.current = null;
    setDragging(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* ignore */
    }
    if (session.moved) {
      setFloatingSessionPosition(
        { x: session.latestX, y: session.latestY },
        { persist: true },
      );
    } else if (session.pillMode) {
      setFloatingSessionMinimized(false);
    }
  }, []);

  // ── Resize handlers ──
  const startResize = useCallback(
    (direction: FloatingSessionResizeDirection, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      resizeSessionRef.current = {
        pointerId: event.pointerId,
        direction,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startRect: resolvedRect,
        latestRect: resolvedRect,
      };
      setResizing(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
    },
    [resolvedRect],
  );

  const moveResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const active = resizeSessionRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const next = resizeFloatingSessionRect(
      active.startRect,
      {
        x: event.clientX - active.startClientX,
        y: event.clientY - active.startClientY,
      },
      active.direction,
      readViewportSize(),
    );
    active.latestRect = next;
    setFloatingSessionRect(next);
  }, []);

  const endResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const active = resizeSessionRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    resizeSessionRef.current = null;
    setResizing(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* ignore */
    }
    setFloatingSessionRect(active.latestRect, { persist: true });
  }, []);

  const activeSessionIdForDock = currentSession?.id ?? "";
  const dock = useDockSlice(activeSessionIdForDock);

  const sessionExecutionEngine = useMemo<SessionExecutionEngine>(() => {
    if (!currentSession) return "claude";
    return resolveEngineForSession(currentSession, repositories, employees, currentRepository ?? undefined);
  }, [currentRepository, currentSession, employees, repositories]);

  const employeeMentionOptions = useMemo(
    () =>
      mentionEmployees
        .map((emp) => ({ id: emp.id, name: emp.name.trim() }))
        .filter((emp) => emp.name.length > 0),
    [mentionEmployees],
  );

  const publishedTeamMentions = useMemo(
    () =>
      workflowTemplates
        .filter((tpl) => (workflowGraphStatusByWorkflowId[tpl.id] ?? "").toLowerCase() === "published")
        .map((tpl) => ({ id: tpl.id, name: tpl.name.trim() }))
        .filter((tpl) => tpl.name.length > 0),
    [workflowGraphStatusByWorkflowId, workflowTemplates],
  );

  const handleComposerExecute = useCallback(
    (
      sessionId: string,
      prompt: string,
      _consumePending?: string | PendingExecutionTask,
      dispatchTarget?: Pick<
        PendingExecutionTask,
        "targetType" | "targetEmployeeName" | "targetWorkflowId" | "targetWorkflowName"
      >,
      executeOptions?: ClaudeComposerExecuteBubbleOptions,
    ) => {
      return onExecuteSession(sessionId, prompt, dispatchTarget, executeOptions);
    },
    [onExecuteSession],
  );

  const handleSessionModelChange = useCallback(
    (model: string, opts?: { persistDefault?: boolean }) => {
      if (!currentSession) return;
      onUpdateSessionModel(currentSession.id, model, opts);
    },
    [currentSession, onUpdateSessionModel],
  );

  const handleSessionConnectionKindChange = useCallback(
    (kind: ClaudeSessionConnectionKind) => {
      if (!currentSession) return;
      void onUpdateSessionConnectionKind(currentSession.id, kind);
    },
    [currentSession, onUpdateSessionConnectionKind],
  );

  const handleSessionExecutionEngineChange = useCallback(
    (engine: SessionExecutionEngine) => {
      if (!currentSession || !onUpdateSessionExecutionEngine) return;
      void onUpdateSessionExecutionEngine(currentSession.id, engine);
    },
    [currentSession, onUpdateSessionExecutionEngine],
  );

  const handleCancel = useCallback(
    (opts?: { retractLastUserTurn?: boolean }) => {
      if (!currentSession) return;
      onCancelSession(currentSession.id, opts);
    },
    [currentSession, onCancelSession],
  );

  const handleRespondToPermission = useCallback(
    (response: "allow_once" | "allow_always" | "deny") => {
      if (!currentSession) return;
      onRespondToPermission(currentSession.id, response);
    },
    [currentSession, onRespondToPermission],
  );

  const handleToggleTodo = useCallback(
    (todoId: string) => {
      if (!currentSession) return;
      onToggleTodo(currentSession.id, todoId);
    },
    [currentSession, onToggleTodo],
  );

  const handleClearFollowups = useCallback(() => {
    if (!currentSession) return;
    onClearFollowups(currentSession.id);
  }, [currentSession, onClearFollowups]);

  const handleClearRevertItems = useCallback(() => {
    if (!currentSession) return;
    onClearRevertItems(currentSession.id);
  }, [currentSession, onClearRevertItems]);

  const handleSendFollowup = useCallback(
    (id: string) => {
      if (!currentSession) return;
      onSendFollowup(currentSession.id, id);
    },
    [currentSession, onSendFollowup],
  );

  const handleRestoreRevert = useCallback(
    (id: string) => {
      if (!currentSession) return;
      return onRestoreRevert(currentSession.id, id);
    },
    [currentSession, onRestoreRevert],
  );

  const handlePopIntoMain = useCallback(() => {
    if (!currentSession || !onSwitchMainSession) return;
    onSwitchMainSession(currentSession.id);
    closeFloatingSession();
  }, [currentSession, onSwitchMainSession]);

  if (!floating.open) return null;

  const closeShortcutLabel = floatingSessionCloseShortcutLabel();
  const isRunning = currentSession?.status === "running" || currentSession?.status === "connecting";
  const statusTone = isRunning
    ? "running"
    : currentSession?.status === "error"
      ? "error"
      : currentSession?.status === "completed"
        ? "completed"
        : "idle";

  if (floating.minimized) {
    return (
      <div
        ref={rootRef}
        className={`wise-floating-session-pill${dragging ? " wise-floating-session-pill--dragging" : ""}`}
        style={{
          left: pillPosition.x,
          top: pillPosition.y,
        }}
        role="region"
        aria-label="浮窗会话（已最小化）"
        onPointerDown={(event) => startDrag(event, true)}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div className="wise-floating-session-pill__main" title="点击展开，拖动调整位置">
          <span
            className={`wise-floating-session__status-dot wise-floating-session__status-dot--${statusTone}`}
            aria-hidden
          />
          <div className="wise-floating-session-pill__text">
            <span className="wise-floating-session-pill__title">{currentSessionTitle}</span>
            <span className="wise-floating-session-pill__subtitle">
              {currentRepository?.name ?? "浮窗会话"}
              {isRunning ? " · 运行中" : ""}
            </span>
          </div>
        </div>
        <div className="wise-floating-session-pill__actions">
          <button
            type="button"
            className="wise-floating-session__icon-btn"
            title="展开浮窗会话"
            aria-label="展开浮窗会话"
            onClick={() => setFloatingSessionMinimized(false)}
          >
            <ExpandAltOutlined />
          </button>
          <button
            type="button"
            className="wise-floating-session__icon-btn wise-floating-session__icon-btn--danger"
            title="关闭浮窗"
            aria-label="关闭浮窗"
            onClick={() => closeFloatingSession()}
          >
            <CloseOutlined />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className={`wise-floating-session${dragging ? " wise-floating-session--dragging" : ""}${resizing ? " wise-floating-session--resizing" : ""}`}
      style={{
        left: resolvedRect.x,
        top: resolvedRect.y,
        width: resolvedRect.width,
        height: resolvedRect.height,
      }}
      role="dialog"
      aria-modal="false"
      aria-label="浮窗会话"
    >
      {/* ── Drag Header ── */}
      <div
        className="wise-floating-session__header"
        onPointerDown={(event) => startDrag(event, false)}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div className="wise-floating-session__header-left">
          <span className="wise-floating-session__drag-grip" title="按住拖动浮窗" aria-hidden>
            <HolderOutlined />
          </span>
          <span
            className={`wise-floating-session__status-dot wise-floating-session__status-dot--${statusTone}`}
            title={isRunning ? "运行中" : currentSession?.status === "error" ? "执行失败" : "就绪"}
          />
          <div className="wise-floating-session__pickers">
            {repoPickerData.items.length > 0 ? (
              <div className="wise-floating-session__repo-wrap">
                <PaneRepositoryPicker
                  label={repoPickerData.label}
                  selectedKey={repoPickerData.selectedKey}
                  items={repoPickerData.items}
                  onSelectKey={handleSelectFloatingRepository}
                />
              </div>
            ) : (
              <span className="wise-floating-session__title-fallback">浮窗会话</span>
            )}
            {sessionPickerOptions.length > 0 ? (
              <>
                <span className="wise-floating-session__picker-divider" aria-hidden />
                <div className="wise-floating-session__session-wrap">
                  <PaneSessionPicker
                    value={currentSession?.id}
                    options={sessionPickerOptions}
                    onSelect={handleSelectFloatingSession}
                  />
                </div>
              </>
            ) : null}
          </div>
        </div>

        <div className="wise-floating-session__header-actions">
          <button
            type="button"
            className="wise-floating-session__icon-btn"
            title="新建独立浮窗会话"
            aria-label="新建独立浮窗会话"
            disabled={creating || !currentRepository}
            onClick={() => void handleCreateNewSession(currentRepository)}
          >
            {creating ? <LoadingOutlined spin /> : <PlusOutlined />}
          </button>
          {currentSession && onSwitchMainSession ? (
            <button
              type="button"
              className="wise-floating-session__icon-btn"
              title="在主会话区打开此会话"
              aria-label="在主会话区打开此会话"
              onClick={handlePopIntoMain}
            >
              <ExpandAltOutlined />
            </button>
          ) : null}
          <button
            type="button"
            className="wise-floating-session__icon-btn"
            title="最小化为悬浮胶囊"
            aria-label="最小化浮窗"
            onClick={() => setFloatingSessionMinimized(true)}
          >
            <MinusOutlined />
          </button>
          <button
            type="button"
            className="wise-floating-session__icon-btn wise-floating-session__icon-btn--danger"
            title={`关闭浮窗（${closeShortcutLabel}，不中断后台运行中的会话）`}
            aria-label="关闭浮窗"
            onClick={() => closeFloatingSession()}
          >
            <CloseOutlined />
          </button>
        </div>
      </div>

      {/* ── Messages Body ── */}
      <div className="wise-floating-session__body">
        {!currentRepository && !currentSession ? (
          <div className="wise-floating-session__empty">
            <div className="wise-floating-session__empty-icon">
              <IconFloatingSession />
            </div>
            <div className="wise-floating-session__empty-title">暂无可用仓库</div>
            <div className="wise-floating-session__empty-hint">
              请先在左侧工作区添加并打开一个仓库，即可在独立浮窗中发起会话。
            </div>
          </div>
        ) : !currentSession ? (
          <div className="wise-floating-session__empty">
            <div className="wise-floating-session__empty-icon">
              {creating ? <LoadingOutlined spin /> : <IconFloatingSession />}
            </div>
            <div className="wise-floating-session__empty-title">
              {creating ? "正在创建独立会话..." : "独立浮窗会话"}
            </div>
            <div className="wise-floating-session__empty-hint">
              与主会话区完全独立运行，可自由拖动与缩放，不影响当前主工作区上下文。
            </div>
            {!creating ? (
              <Button
                type="primary"
                size="small"
                onClick={() => void handleCreateNewSession(currentRepository)}
              >
                新建浮窗会话
              </Button>
            ) : null}
          </div>
        ) : currentSession.messages.length === 0 ? (
          <div className="wise-floating-session__empty">
            <div className="wise-floating-session__empty-icon">
              <IconFloatingSession />
            </div>
            <div className="wise-floating-session__empty-title">独立浮窗会话已就绪</div>
            <div className="wise-floating-session__empty-hint">
              在下方直接提问，或在顶栏切换仓库与历史会话；可拖动顶栏移动、拖拽边缘缩放。
            </div>
            {currentRepository ? (
              <span className="wise-floating-session__empty-repo" title={currentRepository.path}>
                {currentRepository.name}
              </span>
            ) : null}
          </div>
        ) : (
          <ClaudeSessionMessagesColumn
            session={currentSession}
            listVariant="chat"
            pinUserMessages={false}
            onOpenTaskDetail={onOpenTaskDetail}
            onOpenHistorySessionInInspector={onOpenHistorySessionInInspector}
          />
        )}
      </div>

      {/* ── Composer ── */}
      {currentSession ? (
        <div className="wise-floating-session__composer">
          <Suspense
            fallback={
              <div className="wise-floating-session__composer-loading" role="status" aria-label="输入区加载中">
                <Spin size="small" />
              </div>
            }
          >
            <ComposerRegionLazy
              session={currentSession}
              draftBucketKey="floating-session"
              compactFooterChrome
              gitRepositoryPath={currentRepository?.path ?? currentSession.repositoryPath}
              repositoryId={currentRepository?.id ?? null}
              employeesForDispatchRoute={employees}
              employeeMentions={employeeMentionOptions}
              teamMentions={publishedTeamMentions}
              sessionExecutionEngine={sessionExecutionEngine}
              codexAvailable={codexAvailable}
              cursorAvailable={cursorAvailable}
              opencodeAvailable={opencodeAvailable}
              qoderAvailable={qoderAvailable}
              antigravityAvailable={antigravityAvailable}
              deepseekAvailable={deepseekAvailable}
              codebuddyAvailable={codebuddyAvailable}
              onOpenExecutionEnvironment={onOpenExecutionEnvironment}
              onExecute={handleComposerExecute}
              onCancel={handleCancel}
              onSessionModelChange={handleSessionModelChange}
              onSessionConnectionKindChange={handleSessionConnectionKindChange}
              onSessionExecutionEngineChange={handleSessionExecutionEngineChange}
              onUpdateSessionUltracode={onUpdateSessionUltracode}
              onUpdateSessionCodexReasoningEffort={onUpdateSessionCodexReasoningEffort}
              onUpdateSessionClaudeReasoningEffort={onUpdateSessionClaudeReasoningEffort}
              todos={dock.todos}
              questionRequest={dock.questionRequest}
              questionRequestQueueLength={dock.questionRequestQueue.length}
              questionRequestStatus={dock.questionRequestStatus}
              questionRequestError={dock.questionRequestError}
              permissionRequest={dock.permissionRequest}
              permissionRequestStatus={dock.permissionRequestStatus}
              permissionRequestError={dock.permissionRequestError}
              followupItems={dock.followupItems}
              revertItems={dock.revertItems}
              respondQuestionAt={onRespondToQuestion}
              dismissQuestionAt={onDismissQuestion}
              onRespondToPermission={handleRespondToPermission}
              onToggleTodo={handleToggleTodo}
              onClearFollowups={handleClearFollowups}
              onClearRevertItems={handleClearRevertItems}
              onSendFollowup={handleSendFollowup}
              onRestoreRevert={handleRestoreRevert}
              onAppendSystemMessage={onAppendSystemMessage}
              onAppendUserMessage={onAppendUserMessage}
              onCompactSessionHistory={onCompactSessionHistory}
              onClearSessionHistory={onClearSessionHistory}
              onCreateNewSession={() => handleCreateNewSession(currentRepository)}
            />
          </Suspense>
        </div>
      ) : null}

      {/* ── Edge & Corner Resize Handles ── */}
      {RESIZE_DIRECTIONS.map((dir) => (
        <div
          key={dir}
          className={`wise-floating-session__resize-handle wise-floating-session__resize-handle--${dir}`}
          aria-hidden
          onPointerDown={(event) => startResize(dir, event)}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
        />
      ))}
    </div>
  );
});
