import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { App, Switch } from "antd";
import { ComposerRegion } from "../ClaudeChatInput/composer-region";
import {
  wiseHudSelectSession,
  wiseHudCancel,
  wiseHudExit,
  wiseHudNewSession,
  wiseHudSetDetailsOpen,
  wiseHudSubmit,
} from "../../services/wiseHud";
import { HudContextPicker } from "./HudContextPicker";
import { HudQuickActionsPicker } from "./HudQuickActionsPicker";
import { HudSessionPicker } from "./HudSessionPicker";
import { HudCompletionToasts } from "./HudCompletionToasts";
import { ClaudeSessionMessagesColumn } from "../ClaudeSessions/ClaudeSessionMessagesColumn";
import { collectTauriListeners, safeUnlisten } from "../../utils/safeTauriUnlisten";
import {
  HUD_CHROME_FOCUS_SUPPRESS_MS,
  isHudChromeControl,
  shouldCloseHudDetailsForChromeTarget,
} from "../../utils/hudSelectPopup";
import {
  hudComposerSessionToClaudeSession,
  parseWiseHudActiveChanged,
  parseWiseHudSubmitResultPayload,
  WISE_HUD_ACTIVE_EVENT,
  WISE_HUD_SUBMIT_RESULT_EVENT,
  type WiseHudRunStatus,
  type WiseHudSessionSnapshot,
} from "../../utils/wiseHudSnapshot";
import type { HudCompletionToastView } from "../../utils/hudCompletionToast";
import type { ImageAttachmentPart } from "../../types";
import {
  HUD_DETAILS_HEIGHT_DEFAULT,
  hudDetailsHeightFromDrag,
} from "../../utils/hudDetailsHeight";
import {
  hudSessionDetailsLeaveDurationMs,
  prefersHudReducedMotion,
  shouldRenderHudSessionDetails,
} from "../../utils/hudSessionDetailsMotion";
import { buildRepositoryMentionOptions } from "../../utils/projectRoleTagOptions";
import { useGitRepositoryStats } from "../../hooks/useGitRepositoryStats";
import { useGitActionShortcuts, type GitShortcutActionRunner } from "../../hooks/useGitActionShortcuts";
import { refreshGitRepositoryStats } from "../../stores/gitRepositoryStatsStore";
import { resolveHudGitShortcutTarget } from "../../utils/hudGitShortcutTarget";
import {
  aiCommitPullPushRepository,
  formatGitPushError,
  gitCommitPullPushNoopMessage,
  gitCommitPullPushSuccessMessage,
  isGitMergeConflictError,
} from "../../services/gitCommitPullPush";
import { runHudGitShortcutAction } from "../../services/gitShortcutAction";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import "./HudComposerBar.css";

export type HudOverlayMode = "none" | "images" | "menu" | "details";

export interface HudComposerBarProps {
  snapshot: WiseHudSessionSnapshot;
  /** 配置启用时，每次进入 HUD 或切换会话显示两行常驻详情。 */
  persistentDetailsEnabled?: boolean;
  onPersistentDetailsChange?: (enabled: boolean) => Promise<void>;
  /** 配置在 HUD 重新激活时会重新读取，用该版本号同步显示状态。 */
  detailsPreferenceRevision?: number;
  toasts?: readonly HudCompletionToastView[];
  queuedToastCount?: number;
  onDismissToast?: (id: string) => void;
  onOverlayOpenChange?: (mode: HudOverlayMode) => void;
  detailsHeight?: number;
  onDetailsHeightChange?: (height: number) => void;
  onDetailsHeightCommit?: (height: number) => void;
}

/** HUD 重挂载或切换会话时，仍按仓库阻止重复提交推送。 */
const hudGitSyncingRepositoryPaths = new Set<string>();

const runHudGitShortcut: GitShortcutActionRunner = (action, target) => {
  const path = target.repositoryPath.trim();
  if (!path || hudGitSyncingRepositoryPaths.has(path)) return;
  hudGitSyncingRepositoryPaths.add(path);
  return Promise.resolve()
    .then(() => runHudGitShortcutAction(action, target))
    .finally(() => hudGitSyncingRepositoryPaths.delete(path));
};

function IconHudExit() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="4" y="5" width="16" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.8" />
      <path d="M14.5 5v14" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}

function IconHudPlus() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 6v12M6 12h12" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

function IconHudStop() {
  return (
    <svg viewBox="0 0 10 10" aria-hidden="true">
      <rect width="10" height="10" rx="2" fill="currentColor" />
    </svg>
  );
}

function IconHudClose() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function HudGitActions({
  repositoryPath,
  executionEngine,
  disabled,
}: {
  repositoryPath: string;
  executionEngine: SessionExecutionEngine;
  disabled?: boolean;
}) {
  const { message } = App.useApp();
  const stats = useGitRepositoryStats(repositoryPath);
  const [syncing, setSyncing] = useState(false);
  const [phase, setPhase] = useState("");
  const syncLockRef = useRef(false);
  const mountedRef = useRef(true);
  const operationSeqRef = useRef(0);
  const changedLines = stats.additions + stats.deletions;
  const statsTitle = changedLines > 0
    ? `代码变更：新增 ${stats.additions} 行，删除 ${stats.deletions} 行；点击提交并推送`
    : "当前没有代码行变更；点击检查并推送待同步提交";
  const actionTitle = disabled
    ? "任务运行中，完成后可提交并推送"
    : syncing
      ? `${phase || "同步"}中…`
      : statsTitle;

  useEffect(() => {
    // 切换仓库时让新仓库拥有独立 UI 状态；旧操作继续在原仓库完成，不能回写这里。
    operationSeqRef.current += 1;
    syncLockRef.current = false;
    setSyncing(false);
    setPhase("");
  }, [repositoryPath]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      operationSeqRef.current += 1;
    };
  }, []);

  const handleSync = useCallback(async () => {
    const targetPath = repositoryPath.trim();
    if (disabled || syncLockRef.current) return;
    if (!targetPath) {
      message.warning("仓库路径为空，无法提交推送");
      return;
    }
    if (hudGitSyncingRepositoryPaths.has(targetPath)) {
      message.info("当前仓库正在提交推送");
      return;
    }

    const operationSeq = ++operationSeqRef.current;
    const updateIfCurrent = (update: () => void) => {
      if (!mountedRef.current || operationSeqRef.current !== operationSeq) return;
      update();
    };
    syncLockRef.current = true;
    hudGitSyncingRepositoryPaths.add(targetPath);
    setSyncing(true);
    setPhase("读取变更");
    try {
      const outcome = await aiCommitPullPushRepository(targetPath, {
        executionEngine,
        onPhase: (nextPhase) => updateIfCurrent(() => setPhase(nextPhase)),
      });
      const success = gitCommitPullPushSuccessMessage(outcome);
      if (success) message.success(success);
      else message.info(gitCommitPullPushNoopMessage());
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (isGitMergeConflictError(detail)) {
        message.warning("拉取/合并存在冲突，请手动解决后重试");
      } else {
        message.error(`提交推送失败：${formatGitPushError(detail)}`);
      }
    } finally {
      hudGitSyncingRepositoryPaths.delete(targetPath);
      refreshGitRepositoryStats(targetPath);
      updateIfCurrent(() => {
        syncLockRef.current = false;
        setSyncing(false);
        setPhase("");
      });
    }
  }, [disabled, executionEngine, message, repositoryPath]);

  if (changedLines === 0 && !syncing) return null;

  return (
    <div className="app-hud-git-actions">
      <button
        type="button"
        className={`app-hud-git-stats${syncing ? " app-hud-git-stats--syncing" : ""}`}
        aria-label={actionTitle}
        aria-busy={syncing}
        title={actionTitle}
        disabled={disabled || syncing}
        onClick={() => void handleSync()}
      >
        <span className="app-hud-git-stats__add">{stats.additions}</span>
        {syncing ? (
          <span className="app-hud-git-stats__progress" aria-hidden />
        ) : (
          <span className="app-hud-git-stats__separator" aria-hidden>/</span>
        )}
        <span className="app-hud-git-stats__delete">{stats.deletions}</span>
      </button>
    </div>
  );
}

function HudRunStatusChip({
  runningCount,
  runStatus,
  detailsVisible,
  disabled,
  onToggle,
}: {
  runningCount: number;
  runStatus: WiseHudRunStatus;
  detailsVisible: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  const label =
    runStatus === "running"
      ? `${runningCount} 个任务运行中`
      : runStatus === "completed"
        ? "全部完成"
        : "就绪";
  const title = disabled
    ? label
    : detailsVisible
      ? `${label}，点击收起会话详情`
      : `${label}，点击打开会话详情`;
  return (
    <button
      type="button"
      className={`app-hud-run-chip app-hud-run-chip--${runStatus}${detailsVisible ? " app-hud-run-chip--open" : ""}`}
      aria-label={title}
      aria-pressed={detailsVisible}
      title={title}
      disabled={disabled}
      onClick={() => {
        if (disabled) return;
        onToggle();
      }}
    >
      {runStatus === "running" ? (
        <span className="app-hud-run-chip__meter" aria-hidden>
          <span className="app-hud-run-chip__spinner" />
          <span className="app-hud-run-chip__count">
            {runningCount > 9 ? "9+" : Math.max(1, runningCount)}
          </span>
        </span>
      ) : (
        <span className="app-hud-run-chip__check" aria-hidden>
          <svg viewBox="0 0 16 16">
            <path
              d="M3.6 8.2 6.6 11.1 12.4 4.7"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      )}
    </button>
  );
}

function HudNewSessionButton({ disabled }: { disabled?: boolean }) {
  return (
    <button
      type="button"
      className="app-hud-new-session-btn"
      aria-label="新建会话"
      title={disabled ? "请先选择仓库" : "新建 HUD 会话"}
      disabled={disabled}
      onClick={() => {
        if (disabled) return;
        void wiseHudNewSession();
      }}
    >
      <IconHudPlus />
    </button>
  );
}

function HudExitButton() {
  return (
    <button
      type="button"
      className="app-hud-exit-btn"
      aria-label="退出 HUD"
      title="退出 HUD，回到主窗口（⌥H / Alt+H）"
      onClick={() => void wiseHudExit()}
    >
      <IconHudExit />
    </button>
  );
}

function HudStopButton() {
  return (
    <button
      type="button"
      className="app-hud-stop-btn"
      aria-label="停止当前运行"
      title="停止当前运行"
      onClick={() => void wiseHudCancel()}
    >
      <span className="app-hud-stop-btn__ring" aria-hidden>
        <IconHudStop />
      </span>
    </button>
  );
}

export function HudComposerBar({
  snapshot,
  persistentDetailsEnabled = false,
  onPersistentDetailsChange,
  detailsPreferenceRevision = 0,
  toasts = [],
  queuedToastCount = 0,
  onDismissToast,
  onOverlayOpenChange,
  detailsHeight = HUD_DETAILS_HEIGHT_DEFAULT,
  onDetailsHeightChange,
  onDetailsHeightCommit,
}: HudComposerBarProps) {
  const { message } = App.useApp();
  const session = useMemo(() => hudComposerSessionToClaudeSession(snapshot), [snapshot]);
  useGitActionShortcuts(() => resolveHudGitShortcutTarget(snapshot), runHudGitShortcut);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [menuOverlay, setMenuOverlay] = useState(false);
  const [contextOverlay, setContextOverlay] = useState(false);
  const [quickActionsOverlay, setQuickActionsOverlay] = useState(false);
  const [previewImage, setPreviewImage] = useState<ImageAttachmentPart | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsDismissed, setDetailsDismissed] = useState(false);
  const [detailsLeaving, setDetailsLeaving] = useState(false);
  const detailsOpenRef = useRef(detailsOpen);
  const detailsLeavingRef = useRef(false);
  const detailsLeaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const contextOverlayRef = useRef(contextOverlay);
  contextOverlayRef.current = contextOverlay;
  const quickActionsOverlayRef = useRef(quickActionsOverlay);
  quickActionsOverlayRef.current = quickActionsOverlay;
  const menuOverlayRef = useRef(menuOverlay);
  menuOverlayRef.current = menuOverlay;
  const suppressEditorFocusRef = useRef(false);
  const suppressEditorFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = snapshot.busy;
  const [savingPersistentDetails, setSavingPersistentDetails] = useState(false);
  /** 配置启用时默认显示完整详情；否则由状态入口按需打开。 */
  const detailsVisible = Boolean(session) && !detailsDismissed && (persistentDetailsEnabled || detailsOpen);
  const detailsRendered = shouldRenderHudSessionDetails(detailsVisible, detailsLeaving);
  detailsOpenRef.current = detailsVisible;

  const cancelDetailsLeave = useCallback(() => {
    if (detailsLeaveTimerRef.current != null) {
      clearTimeout(detailsLeaveTimerRef.current);
      detailsLeaveTimerRef.current = null;
    }
    detailsLeavingRef.current = false;
    setDetailsLeaving(false);
  }, []);

  const closeSessionDetails = useCallback(() => {
    if (detailsLeavingRef.current || !detailsOpenRef.current) return;
    detailsOpenRef.current = false;
    setDetailsOpen(false);
    setDetailsDismissed(true);
    const leaveMs = hudSessionDetailsLeaveDurationMs(prefersHudReducedMotion());
    if (leaveMs <= 0) {
      cancelDetailsLeave();
      return;
    }
    detailsLeavingRef.current = true;
    setDetailsLeaving(true);
    detailsLeaveTimerRef.current = setTimeout(() => {
      detailsLeaveTimerRef.current = null;
      detailsLeavingRef.current = false;
      setDetailsLeaving(false);
    }, leaveMs);
  }, [cancelDetailsLeave]);

  const setContextOverlayWanted = useCallback((wanted: boolean) => {
    contextOverlayRef.current = wanted;
    setContextOverlay(wanted);
  }, []);

  const setQuickActionsOverlayWanted = useCallback((wanted: boolean) => {
    quickActionsOverlayRef.current = wanted;
    setQuickActionsOverlay(wanted);
  }, []);

  const setMenuOverlayWanted = useCallback((wanted: boolean) => {
    menuOverlayRef.current = wanted;
    setMenuOverlay(wanted);
  }, []);

  const suppressEditorAutofocus = useCallback(() => {
    suppressEditorFocusRef.current = true;
    if (suppressEditorFocusTimerRef.current) {
      clearTimeout(suppressEditorFocusTimerRef.current);
    }
    suppressEditorFocusTimerRef.current = setTimeout(() => {
      suppressEditorFocusTimerRef.current = null;
      suppressEditorFocusRef.current = false;
    }, HUD_CHROME_FOCUS_SUPPRESS_MS);
  }, []);

  const handleDetailsResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !detailsVisible) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    suppressEditorAutofocus();
    const startScreenY = event.screenY;
    const startHeight = detailsHeight;
    let latestHeight = startHeight;
    const handlePointerMove = (moveEvent: PointerEvent) => {
      latestHeight = hudDetailsHeightFromDrag(startHeight, startScreenY, moveEvent.screenY);
      onDetailsHeightChange?.(latestHeight);
    };
    const finish = () => {
      window.removeEventListener("pointermove", handlePointerMove, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", finish, true);
      document.documentElement.classList.remove("app-hud-details-resizing");
      onDetailsHeightCommit?.(latestHeight);
    };
    document.documentElement.classList.add("app-hud-details-resizing");
    window.addEventListener("pointermove", handlePointerMove, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", finish, true);
  }, [detailsHeight, detailsVisible, onDetailsHeightChange, onDetailsHeightCommit, suppressEditorAutofocus]);

  useEffect(
    () => () => {
      if (suppressEditorFocusTimerRef.current) {
        clearTimeout(suppressEditorFocusTimerRef.current);
      }
      if (detailsLeaveTimerRef.current != null) {
        clearTimeout(detailsLeaveTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    setPreviewImage(null);
  }, [session?.id]);

  useEffect(() => {
    cancelDetailsLeave();
    setDetailsOpen(persistentDetailsEnabled);
    setDetailsDismissed(false);
  }, [cancelDetailsLeave, persistentDetailsEnabled, detailsPreferenceRevision]);

  useEffect(() => {
    // HUD 内切换 Tab 时保持详情显示，仅恢复可能被当前会话关闭的状态。
    cancelDetailsLeave();
    setDetailsDismissed(false);
  }, [cancelDetailsLeave, session?.id]);

  useEffect(() => {
    if (!(menuOverlay || contextOverlay || quickActionsOverlay)) return;
    setPreviewImage(null);
    closeSessionDetails();
  }, [closeSessionDetails, menuOverlay, contextOverlay, quickActionsOverlay]);

  useEffect(() => {
    onOverlayOpenChange?.(
      menuOverlay || contextOverlay || quickActionsOverlay
        ? "menu"
        : previewImage
          ? "images"
          : detailsRendered
            ? "details"
            : "none",
    );
  }, [
    menuOverlay,
    contextOverlay,
    quickActionsOverlay,
    previewImage,
    detailsRendered,
    onOverlayOpenChange,
  ]);

  useEffect(() => {
    void wiseHudSetDetailsOpen(detailsVisible);
  }, [detailsVisible]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (previewImage) {
        event.preventDefault();
        event.stopPropagation();
        setPreviewImage(null);
        return;
      }
      if (detailsVisible) {
        event.preventDefault();
        event.stopPropagation();
        closeSessionDetails();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [closeSessionDetails, previewImage, detailsVisible]);

  const handleHudImagePreviewChange = useCallback((image: ImageAttachmentPart | null) => {
    setPreviewImage((prev) => {
      if (image == null) return null;
      if (prev?.id === image.id) return null;
      return image;
    });
  }, []);

  const handleExecute = useCallback((sessionId: string, prompt: string) => {
    const text = prompt.replace(/\u200B/g, "").trim();
    if (!text) return;
    void wiseHudSubmit(text, sessionId || snapshot.sessionId);
  }, [snapshot.sessionId]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen<unknown>(WISE_HUD_SUBMIT_RESULT_EVENT, (event) => {
      const result = parseWiseHudSubmitResultPayload(event.payload);
      if (!result?.queued) return;
      message.info("会话执行中，本则消息已加入待执行队列");
    })
      .then((next) => {
        if (cancelled) next();
        else unlisten = next;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [message]);

  const repositoryMentionOptions = useMemo(
    () => buildRepositoryMentionOptions(snapshot.repositories),
    [snapshot.repositories],
  );

  const overlayBlocksEditorFocus = useCallback(() => {
    return (
      suppressEditorFocusRef.current ||
      detailsOpenRef.current ||
      detailsLeavingRef.current ||
      contextOverlayRef.current ||
      quickActionsOverlayRef.current ||
      menuOverlayRef.current
    );
  }, []);

  const focusEditor = useCallback(() => {
    if (overlayBlocksEditorFocus()) return;
    const editor = shellRef.current?.querySelector<HTMLElement>(
      ".app-claude-semi-chat-input-wrap .tiptap",
    );
    editor?.focus();
  }, [overlayBlocksEditorFocus]);

  const handleBarPointerDownCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      if (!isHudChromeControl(event.target)) return;
      suppressEditorAutofocus();
      if (shouldCloseHudDetailsForChromeTarget(event.target)) {
        closeSessionDetails();
      }
    },
    [closeSessionDetails, suppressEditorAutofocus],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => focusEditor(), 80);
    return () => window.clearTimeout(timer);
  }, [focusEditor, session?.id]);

  useEffect(() => {
    let cancelled = false;
    let unlistenFocus: (() => void) | undefined;
    let unlistenActive: (() => void) | undefined;
    void (async () => {
      try {
        const win = getCurrentWindow();
        const [u1, u2] = await collectTauriListeners([
          win.onFocusChanged(({ payload: focused }) => {
            if (!focused) return;
            const active = document.activeElement;
            if (
              active instanceof Element &&
              active !== document.body &&
              active !== document.documentElement
            ) {
              return;
            }
            focusEditor();
          }),
          listen<unknown>(WISE_HUD_ACTIVE_EVENT, (event) => {
            const active = parseWiseHudActiveChanged(event.payload);
            if (active === true) {
              if (!contextOverlayRef.current) focusEditor();
            }
            else if (active === false) setDetailsOpen(false);
          }),
        ]);
        if (cancelled) {
          safeUnlisten(u1);
          safeUnlisten(u2);
          return;
        }
        unlistenFocus = () => safeUnlisten(u1);
        unlistenActive = () => safeUnlisten(u2);
      } catch {
        /* 非 Tauri 预览 */
      }
    })();
    return () => {
      cancelled = true;
      unlistenFocus?.();
      unlistenActive?.();
    };
  }, [focusEditor]);

  const activeRepositoryIdRef = useRef(snapshot.activeRepositoryId);
  activeRepositoryIdRef.current = snapshot.activeRepositoryId;

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen("global-create-new-session", () => {
      if (activeRepositoryIdRef.current == null) {
        message.warning("请先选择一个仓库");
        return;
      }
      void wiseHudNewSession();
    })
      .then((fn) => {
        if (cancelled) void safeUnlisten(fn);
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [message]);

  const contextPicker = (
    <HudContextPicker snapshot={snapshot} onOverlayWantedChange={setContextOverlayWanted} />
  );

  return (
    <div className="app-hud-shell" ref={shellRef} onPointerDownCapture={handleBarPointerDownCapture}>
      {previewImage ? (
        <button
          type="button"
          className="app-hud-image-float"
          aria-label="关闭图片预览"
          title="点击关闭预览"
          onClick={() => setPreviewImage(null)}
        >
          <img src={previewImage.dataUrl} alt={previewImage.filename} />
        </button>
      ) : null}
      <HudCompletionToasts toasts={toasts} queuedCount={queuedToastCount} onDismiss={onDismissToast ?? (() => undefined)}
        onSelect={(toast) => {
          void wiseHudSelectSession(toast.sessionId).then(() => {
            cancelDetailsLeave();
            setDetailsDismissed(false);
            setDetailsOpen(true);
            onDismissToast?.(toast.id);
          }).catch(() => message.error("无法打开会话，请重试"));
        }} />
      {detailsRendered && !previewImage ? (
        <div
          className={`app-hud-session-details${detailsLeaving ? " app-hud-session-details--leaving" : ""}`}
        >
          <div className="app-hud-session-details__header">
            <div
              title="拖动调整会话详情高度"
              className="app-hud-session-details__resize-handle"
              role="separator"
              aria-label="拖动调整会话详情高度"
              aria-orientation="horizontal"
              onPointerDown={handleDetailsResizeStart}
            >
              <span aria-hidden />
            </div>
            <div className="app-hud-session-details__toolbar">
              <HudSessionPicker
                tabs={snapshot.sessionTabs}
                activeSessionId={snapshot.sessionId}
                onPointerDown={suppressEditorAutofocus}
              />
              <div className="app-hud-session-details__actions">
                <label className="app-hud-session-details__persistent" onPointerDown={suppressEditorAutofocus}>
                  <Switch
                    size="small"
                    aria-label="常驻会话详情"
                    checked={persistentDetailsEnabled}
                    loading={savingPersistentDetails}
                    disabled={!onPersistentDetailsChange}
                    onChange={(enabled) => {
                      if (!onPersistentDetailsChange || savingPersistentDetails) return;
                      setSavingPersistentDetails(true);
                      void onPersistentDetailsChange(enabled)
                        .catch(() => message.error("保存常驻设置失败，请重试"))
                        .finally(() => setSavingPersistentDetails(false));
                    }}
                  />
                  <span>常驻</span>
                </label>
                <span className="app-hud-session-details__divider" aria-hidden />
                <button
                  type="button"
                  className="app-hud-session-details__close"
                  aria-label="关闭会话详情"
                  title="关闭详情（Esc）"
                  onClick={() => {
                    closeSessionDetails();
                  }}
                >
                  <IconHudClose />
                </button>
              </div>
            </div>
          </div>
          {session ? (
            <ClaudeSessionMessagesColumn
              session={session}
              listVariant="chat"
              pinUserMessages={false}
            />
          ) : (
            <div className="app-hud-session-details__empty">暂无会话</div>
          )}
        </div>
      ) : null}
      <div className={`app-hud-bar${running ? " app-hud-bar--running" : ""}${detailsVisible ? " app-hud-bar--details-open" : ""}`}>
        <div
          className="app-hud-bar-drag"
          data-tauri-drag-region
          aria-hidden
          onMouseDown={(event) => event.preventDefault()}
        />
        <div className="app-hud-bar-leading-cluster">
          <div className="app-hud-bar-leading-actions">
            <HudNewSessionButton disabled={snapshot.activeRepositoryId == null} />
            <HudQuickActionsPicker snapshot={snapshot} onOverlayWantedChange={setQuickActionsOverlayWanted} />
          </div>
          <span className="app-hud-bar-divider" aria-hidden />
          <HudRunStatusChip
            runningCount={snapshot.runningCount}
            runStatus={snapshot.runStatus}
            detailsVisible={detailsVisible}
            disabled={!session}
            onToggle={() => {
              if (detailsVisible) {
                closeSessionDetails();
                return;
              }
              cancelDetailsLeave();
              setDetailsDismissed(false);
              setDetailsOpen(true);
              detailsOpenRef.current = true;
            }}
          />
        </div>
        {session ? (
          <div className="app-hud-composer">
            <ComposerRegion
              session={session}
              gitRepositoryPath={session.repositoryPath}
              onExecute={handleExecute}
              onSessionModelChange={() => undefined}
              onCancel={() => {
                void wiseHudCancel();
              }}
              todos={[]}
              questionRequest={null}
              permissionRequest={null}
              followupItems={[]}
              revertItems={[]}
              respondQuestionAt={() => undefined}
              dismissQuestionAt={() => undefined}
              onRespondToPermission={() => undefined}
              onSendFollowup={() => undefined}
              onRestoreRevert={() => undefined}
              sessionExecutionEngine={snapshot.engine}
              allowSendWhileBusy
              hudChrome
              projectRepositoryMentionOptions={repositoryMentionOptions}
              hudLeadingActions={contextPicker}
              hudBeforeSendActions={
                <HudGitActions
                  repositoryPath={session.repositoryPath}
                  executionEngine={snapshot.engine}
                  disabled={snapshot.busy}
                />
              }
              hudTrailingActions={
                <>
                  {snapshot.canCancel ? <HudStopButton /> : null}
                  <span className="app-hud-bar-divider" aria-hidden />
                  <HudExitButton />
                </>
              }
              onHudOverlayChange={setMenuOverlayWanted}
              onHudImagePreviewChange={handleHudImagePreviewChange}
              draftBucketKey={`hud:${session.id}`}
            />
          </div>
        ) : (
          <>
            <div className="app-hud-empty-hint">选择仓库后可新建会话</div>
            {contextPicker}
            <span className="app-hud-bar-divider" aria-hidden />
            <HudExitButton />
          </>
        )}
      </div>
    </div>
  );
}
