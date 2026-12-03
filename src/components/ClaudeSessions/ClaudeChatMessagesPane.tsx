import { createPortal } from "react-dom";
import { ChatAudioRepositoryContext } from "./MarkdownAudio";
import { OPEN_SELECTION_IN_SPLIT, queueSelectionForComposer } from "../../services/messageSelectionActions";
import { Modal, message } from "antd";
import {
  ApartmentOutlined,
  AuditOutlined,
  BugOutlined,
  BulbOutlined,
  CopyOutlined,
  FolderOutlined,
  SendOutlined,
} from "@ant-design/icons";
import wiseLogoUrl from "../../../app-icon.png";
import { AppShortcutsPopoverBody } from "../AppShortcutsPopoverBody";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useSyncExternalStore,
} from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { ClaudeSession, SessionConversationTaskItem } from "../../types";
import { buildSessionEmptyChatPrompt } from "../../utils/sessionExecutionEngine";
import {
  buildEmptySessionQuickPrompts,
  resolveEmptySessionContextSummary,
  type EmptySessionQuickPrompt,
  type EmptySessionQuickPromptIcon,
} from "../../utils/sessionEmptyQuickPrompts";
import { dispatchApplyComposerCommonPhrase } from "../../constants/composerCommonPhraseEvents";
import { focusComposerEditorForSession } from "../../services/globalScreenshotHotkey";
import { wiseHudToggle } from "../../services/wiseHud";
import type { DispatchRecordMeta, SessionDispatchLookup } from "../../utils/claudeChatMessageDisplay";
import { CHAT_MESSAGES_SCROLLING_CLASS } from "../../constants/chatScrollPerformance";
import {
  isClaudeChatSessionStreaming,
  useChatMessagesPointerBusy,
} from "../../hooks/useChatMessagesPointerBusy";
import { useScrollEndClass } from "../../hooks/useScrollEndClass";
import {
  isSessionTranscriptHydrating,
  subscribeSessionTranscriptHydrating,
} from "../../stores/claudeTranscriptHydrationStore";
import {
  ClaudeVirtualMessageList,
  type ChatMessageListNavigationHandle,
} from "./ClaudeVirtualMessageList";
import { SessionFailureRecoveryCard } from "./SessionFailureRecoveryCard";

export interface ClaudeChatMessagesPaneProps {
  session: ClaudeSession;
  messagesScrollRef: RefObject<HTMLDivElement | null>;
  messageListNavRef: RefObject<ChatMessageListNavigationHandle | null>;
  showListEndThinkingHint: boolean;
  fullTranscriptLoading: boolean;
  onReloadFullDiskTranscript?: (sessionId: string) => void | Promise<void>;
  resolveExecutionEnvironmentDispatchTask?: (meta: DispatchRecordMeta) => SessionConversationTaskItem | null;
  onOpenTaskDetail?: (taskId: string) => void;
  onOpenHistorySessionInInspector?: (sessionId: string) => void;
  onOpenSessionConversationTaskDetail?: (task: SessionConversationTaskItem) => void;
  sessionsForDispatchLookup?: SessionDispatchLookup;
  onReplayUserMessage?: (prompt: string) => void;
  onMessagesBlur: (event: FocusEvent<HTMLDivElement>) => void;
  onNavigateMessage: () => void;
  onFullTranscriptStart: () => void;
  onFullTranscriptEnd: () => void;
  messageListProfile?: "primary" | "companion";
  companionMessageListWindow?: { initialVisible: number; loadStep: number };
  sessionExecutionEngine?: SessionExecutionEngine;
  onCreateNewSession?: () => void;
  onToggleTerminal?: () => void;
  onOpenSearch?: () => void;
}

function renderEmptyQuickPromptIcon(icon: EmptySessionQuickPromptIcon) {
  switch (icon) {
    case "architecture":
      return <ApartmentOutlined />;
    case "review":
      return <AuditOutlined />;
    case "debug":
      return <BugOutlined />;
    case "plan":
      return <BulbOutlined />;
  }
}

function chatMessagesPanePropsEqual(
  prev: Readonly<ClaudeChatMessagesPaneProps>,
  next: Readonly<ClaudeChatMessagesPaneProps>,
): boolean {
  if (prev.session.id !== next.session.id) return false;
  if (prev.session.repositoryPath !== next.session.repositoryPath) return false;
  if (prev.session.repositoryName !== next.session.repositoryName) return false;
  if (prev.session.status !== next.session.status) return false;
  if (prev.session.turnTiming !== next.session.turnTiming) return false;
  if (prev.session.diskTranscriptPartial !== next.session.diskTranscriptPartial) return false;
  if (prev.session.transcriptMemoryUnlimited !== next.session.transcriptMemoryUnlimited) return false;
  if (prev.showListEndThinkingHint !== next.showListEndThinkingHint) return false;
  if (prev.fullTranscriptLoading !== next.fullTranscriptLoading) return false;
  if (prev.messageListProfile !== next.messageListProfile) return false;
  if (prev.companionMessageListWindow !== next.companionMessageListWindow) return false;
  if (prev.sessionExecutionEngine !== next.sessionExecutionEngine) return false;
  if (prev.messagesScrollRef !== next.messagesScrollRef) return false;
  if (prev.messageListNavRef !== next.messageListNavRef) return false;
  if (prev.sessionsForDispatchLookup !== next.sessionsForDispatchLookup) return false;
  if (prev.onReplayUserMessage !== next.onReplayUserMessage) return false;
  if (prev.onMessagesBlur !== next.onMessagesBlur) return false;
  if (prev.onNavigateMessage !== next.onNavigateMessage) return false;
  if (prev.onReloadFullDiskTranscript !== next.onReloadFullDiskTranscript) return false;
  if (prev.onOpenTaskDetail !== next.onOpenTaskDetail) return false;
  if (prev.onOpenHistorySessionInInspector !== next.onOpenHistorySessionInInspector) return false;
  if (prev.onOpenSessionConversationTaskDetail !== next.onOpenSessionConversationTaskDetail) return false;
  if (prev.resolveExecutionEnvironmentDispatchTask !== next.resolveExecutionEnvironmentDispatchTask) return false;
  if (prev.onFullTranscriptStart !== next.onFullTranscriptStart) return false;
  if (prev.onFullTranscriptEnd !== next.onFullTranscriptEnd) return false;
  if (prev.onCreateNewSession !== next.onCreateNewSession) return false;
  if (prev.onToggleTerminal !== next.onToggleTerminal) return false;
  if (prev.onOpenSearch !== next.onOpenSearch) return false;
  if (prev.session === next.session) return true;
  const prevMessages = prev.session.messages;
  const nextMessages = next.session.messages;
  if (prevMessages.length !== nextMessages.length) return false;
  // 流式时末条引用每 tick 必变：先查末条短路，避免 O(n) 前缀扫描。
  if (prevMessages.length > 0 && prevMessages[prevMessages.length - 1] !== nextMessages[nextMessages.length - 1]) {
    return false;
  }
  for (let i = 0; i < prevMessages.length - 1; i += 1) {
    if (prevMessages[i] !== nextMessages[i]) return false;
  }
  return true;
}

export const ClaudeChatMessagesPane = memo(function ClaudeChatMessagesPane({
  session,
  messagesScrollRef,
  messageListNavRef,
  showListEndThinkingHint,
  fullTranscriptLoading,
  onReloadFullDiskTranscript,
  onOpenTaskDetail,
  onOpenHistorySessionInInspector,
  onOpenSessionConversationTaskDetail,
  resolveExecutionEnvironmentDispatchTask,
  sessionsForDispatchLookup,
  onReplayUserMessage,
  onMessagesBlur,
  onNavigateMessage,
  onFullTranscriptStart,
  onFullTranscriptEnd,
  messageListProfile = "primary",
  companionMessageListWindow,
  sessionExecutionEngine = "claude",
  onCreateNewSession,
  onToggleTerminal,
  onOpenSearch,
}: ClaudeChatMessagesPaneProps) {
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const emptyContext = useMemo(
    () =>
      resolveEmptySessionContextSummary({
        repositoryName: session.repositoryName,
        repositoryPath: session.repositoryPath,
        executionEngine: sessionExecutionEngine,
      }),
    [session.repositoryName, session.repositoryPath, sessionExecutionEngine],
  );
  const emptyQuickPrompts = useMemo(
    () =>
      buildEmptySessionQuickPrompts({
        repositoryName: session.repositoryName,
        repositoryPath: session.repositoryPath,
      }),
    [session.repositoryName, session.repositoryPath],
  );
  const applyEmptyQuickPrompt = useCallback(
    (item: EmptySessionQuickPrompt, event?: ReactMouseEvent<HTMLElement>, forceSend = false) => {
      const action = forceSend || event?.shiftKey ? "send" : "insert";
      dispatchApplyComposerCommonPhrase(session.id, {
        id: item.id,
        title: item.title,
        text: item.prompt,
        action,
      });
      if (action === "insert") {
        focusComposerEditorForSession(session.id);
      }
    },
    [session.id],
  );
  const handleCopyRepositoryPath = useCallback(() => {
    const path = emptyContext.repositoryPath;
    if (!path) return;
    void navigator.clipboard.writeText(path).then(
      () => {
        message.success("已复制仓库路径");
      },
      () => {
        message.error("复制路径失败");
      },
    );
  }, [emptyContext.repositoryPath]);
  const [selectionAction, setSelectionAction] = useState<{ text: string; left: number; top: number; bottom: number } | null>(null);
  const selectionToolbarRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const toolbar = selectionToolbarRef.current;
    if (!toolbar || !selectionAction) return;
    const { width, height } = toolbar.getBoundingClientRect();
    const left = Math.max(8, Math.min(selectionAction.left, window.innerWidth - width - 8));
    const above = selectionAction.top - height - 8;
    toolbar.style.left = `${left}px`;
    toolbar.style.top = `${above >= 8 ? above : Math.min(selectionAction.bottom + 8, window.innerHeight - height - 8)}px`;
  }, [selectionAction]);
  useEffect(() => {
    setSelectionAction(null);
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(".app-message-selection-actions")) {
        setSelectionAction(null);
      }
    };
    const dismissOnScroll = () => setSelectionAction(null);
    document.addEventListener("pointerdown", dismiss);
    const scroll = messagesScrollRef.current;
    scroll?.addEventListener("scroll", dismissOnScroll);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      scroll?.removeEventListener("scroll", dismissOnScroll);
    };
  }, [session.id, messagesScrollRef]);
  const captureSelection = () => {
    const selection = window.getSelection();
    const root = messagesScrollRef.current;
    if (!selection || selection.isCollapsed || !root || !selection.anchorNode || !selection.focusNode ||
        !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return;
    const text = selection.toString().trim();
    if (!text || !selection.rangeCount) return;
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    setSelectionAction({ text, left: rect.left, top: rect.top, bottom: rect.bottom });
  };
  const useSelection = (split: boolean) => {
    if (!selectionAction) return;
    const text = selectionAction.text;
    if (split) window.dispatchEvent(new CustomEvent(OPEN_SELECTION_IN_SPLIT, { detail: { sessionId: session.id, text } }));
    else queueSelectionForComposer(session.id, text);
    setSelectionAction(null);
    window.getSelection()?.removeAllRanges();
  };
  const streamingActive = isClaudeChatSessionStreaming(session.status);
  const transcriptHydrating = useSyncExternalStore(
    subscribeSessionTranscriptHydrating,
    () => isSessionTranscriptHydrating(session.id),
    () => false,
  );
  useScrollEndClass(messagesScrollRef, CHAT_MESSAGES_SCROLLING_CLASS, 240, {
    deferLiveSessionUpdates: true,
  });
  useChatMessagesPointerBusy(messagesScrollRef, streamingActive);

  // 全量磁盘重载帧内同步锁:与 fullTranscriptLoading 跨帧锁配合去重,
  // 避免滚动事件在一帧内多次触发 onReloadFullDiskTranscript。
  const fullDiskLoadLockedRef = useRef(false);
  // 切会话时重置锁,避免上一次会话的未释锁阻塞新会话的首次加载。
  useEffect(() => {
    fullDiskLoadLockedRef.current = false;
  }, [session.id]);

  // 内存窗口耗尽(已展示全部内存 rows)时衔接磁盘全量重载,拉取更早落盘内容。
  // 统一由 useChatMessageListWindow 的同一 scroll 监听器触发,消除两条独立监听器的
  // rAF 时序竞争(原 useDiskTranscriptScrollLoad 与 window hook 抢占 scrollTop)。
  const handleWindowExhausted = useCallback(() => {
    // 全量重载后 diskTranscriptPartial 置 false，不再有更早内容可拉，防重复触发。
    if (!session.diskTranscriptPartial) return;
    // onReloadFullDiskTranscript 可选，未传入时无磁盘重载能力，直接返回（避免空跑 start/end）。
    if (!onReloadFullDiskTranscript) return;
    // ref 帧内同步锁 + state 跨帧锁双重去重。
    if (fullDiskLoadLockedRef.current || fullTranscriptLoading) return;
    fullDiskLoadLockedRef.current = true;
    onFullTranscriptStart();
    // onReloadFullDiskTranscript 返回 void | Promise<void>，用 Promise.resolve 统一接 finally。
    void Promise.resolve(onReloadFullDiskTranscript(session.id)).finally(() => {
      onFullTranscriptEnd();
      fullDiskLoadLockedRef.current = false;
    });
  }, [
    session.diskTranscriptPartial,
    session.id,
    fullTranscriptLoading,
    onFullTranscriptStart,
    onFullTranscriptEnd,
    onReloadFullDiskTranscript,
  ]);

  return (
    <ChatAudioRepositoryContext.Provider value={session.repositoryPath}>
    <div
      ref={messagesScrollRef}
      className={`app-claude-messages${session.messages.length === 0 ? " app-claude-messages--empty" : ""}`}
      tabIndex={-1}
      role="log"
      aria-label="对话消息"
      onPointerDownCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest(".app-claude-messages-empty__starter, .app-claude-messages-empty__shortcut-btn")
        ) {
          return;
        }
        const ae = document.activeElement;
        if (ae instanceof Element && ae.closest("[data-wise-composer-root] .ProseMirror")) {
          return;
        }
        messagesScrollRef.current?.focus({ preventScroll: true });
      }}
      onBlur={onMessagesBlur}
      onMouseUp={captureSelection}
      onKeyUp={captureSelection}
    >
      {selectionAction ? createPortal(
        <div ref={selectionToolbarRef} className="app-message-selection-actions" role="toolbar" aria-label="选中文字操作" onMouseDown={(event) => event.preventDefault()}>
          <button type="button" onClick={() => useSelection(false)}>添加到对话</button>
          <button type="button" onClick={() => useSelection(true)}>在分屏中提问</button>
        </div>, document.body
      ) : null}
      {session.messages.length === 0 ? (
        <div className="app-claude-messages-empty">
          {!transcriptHydrating ? (
            <>
              <div className="app-claude-messages-empty__brand" aria-hidden="true">
                <img src={wiseLogoUrl} alt="" width={68} height={68} draggable={false} />
              </div>
              <p className="app-claude-messages-empty__eyebrow">思考 · 构建 · 交付</p>
              <h1 className="app-claude-messages-empty__heading">今天，想构建什么？</h1>
            </>
          ) : null}
          <p className={transcriptHydrating ? undefined : "app-claude-messages-empty__title"}>
            {transcriptHydrating
              ? "正在加载对话历史…"
              : buildSessionEmptyChatPrompt(sessionExecutionEngine)}
          </p>
          {!transcriptHydrating && emptyContext.repositoryLabel ? (
            <div className="app-claude-messages-empty__context-row">
              <button
                type="button"
                className="app-claude-messages-empty__context-chip"
                title={
                  emptyContext.repositoryPath
                    ? `当前工作目录：${emptyContext.repositoryPath}（点击复制路径）`
                    : `当前工作目录：${emptyContext.repositoryLabel}`
                }
                onClick={handleCopyRepositoryPath}
                disabled={!emptyContext.repositoryPath}
              >
                <FolderOutlined className="app-claude-messages-empty__context-icon" aria-hidden />
                <span className="app-claude-messages-empty__context-repo">{emptyContext.repositoryLabel}</span>
                <span className="app-claude-messages-empty__context-dot" aria-hidden>·</span>
                <span className="app-claude-messages-empty__context-engine">{emptyContext.engineLabel}</span>
                {emptyContext.repositoryPath ? (
                  <CopyOutlined className="app-claude-messages-empty__context-copy" aria-hidden />
                ) : null}
              </button>
            </div>
          ) : null}
          {!transcriptHydrating && messageListProfile !== "companion" ? (
            <div className="app-claude-messages-empty__starters" role="list" aria-label="快捷开场任务">
              {emptyQuickPrompts.map((item) => (
                <div key={item.id} className="app-claude-messages-empty__starter-wrap" role="listitem">
                  <button
                    type="button"
                    className="app-claude-messages-empty__starter"
                    title="点击填入输入框，Shift+点击直接发送"
                    onClick={(event) => applyEmptyQuickPrompt(item, event, false)}
                  >
                    <span className={`app-claude-messages-empty__starter-icon app-claude-messages-empty__starter-icon--${item.icon}`} aria-hidden>
                      {renderEmptyQuickPromptIcon(item.icon)}
                    </span>
                    <span className="app-claude-messages-empty__starter-copy">
                      <span className="app-claude-messages-empty__starter-title">{item.title}</span>
                      <span className="app-claude-messages-empty__starter-sub">{item.subtitle}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="app-claude-messages-empty__starter-send"
                    title={`直接发送「${item.title}」`}
                    aria-label={`直接发送「${item.title}」`}
                    onClick={(event) => {
                      event.stopPropagation();
                      applyEmptyQuickPrompt(item, event, true);
                    }}
                  >
                    <SendOutlined />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          {!transcriptHydrating ? (
            <div className="app-claude-messages-empty__shortcuts" aria-label="常用快捷键">
              <button
                type="button"
                className="app-claude-messages-empty__shortcut-btn"
                title="聚焦会话输入框（⌥Z / Alt+Z）"
                onClick={() => focusComposerEditorForSession(session.id)}
              >
                <span>输入</span>
                <kbd>⌥Z</kbd>
              </button>
              <button
                type="button"
                className="app-claude-messages-empty__shortcut-btn"
                title="切换 HUD 模式（⌥H / Alt+H）"
                onClick={() => {
                  void wiseHudToggle();
                }}
              >
                <span>HUD 模式</span>
                <kbd>⌥H</kbd>
              </button>
              <button
                type="button"
                className="app-claude-messages-empty__shortcut-btn"
                title="新建会话（⌘N / Ctrl+N）"
                disabled={!onCreateNewSession}
                onClick={() => onCreateNewSession?.()}
              >
                <span>新建</span>
                <kbd>⌘N</kbd>
              </button>
              <button
                type="button"
                className="app-claude-messages-empty__shortcut-btn"
                title="切换终端面板（⌃` / Ctrl+`）"
                disabled={!onToggleTerminal}
                onClick={() => onToggleTerminal?.()}
              >
                <span>终端</span>
                <kbd>⌃`</kbd>
              </button>
              <button
                type="button"
                className="app-claude-messages-empty__shortcut-btn"
                title="搜索文件名（⌘J）"
                disabled={!onOpenSearch}
                onClick={() => onOpenSearch?.()}
              >
                <span>搜索</span>
                <kbd>⌘J</kbd>
              </button>
              <button type="button" className="app-claude-messages-empty__shortcut-link"
                onClick={() => setShortcutsOpen(true)}>全部快捷键</button>
              <Modal className="app-chat-shortcuts-modal" title="全部快捷键" open={shortcutsOpen} centered footer={null} width={520}
                onCancel={() => setShortcutsOpen(false)}
                styles={{ body: { maxHeight: "calc(100dvh - 160px)", overflowY: "auto", overflowX: "hidden" } }}>
                <AppShortcutsPopoverBody />
              </Modal>
            </div>
          ) : null}
        </div>
      ) : (
        <ClaudeVirtualMessageList
          ref={messageListNavRef}
          session={session}
          showListEndThinkingHint={showListEndThinkingHint}
          scrollContainerRef={messagesScrollRef}
          resolveExecutionEnvironmentDispatchTask={resolveExecutionEnvironmentDispatchTask}
          onOpenTaskDetail={onOpenTaskDetail}
          onOpenHistorySessionInInspector={onOpenHistorySessionInInspector}
          onOpenSessionConversationTaskDetail={onOpenSessionConversationTaskDetail}
          sessionsForDispatchLookup={sessionsForDispatchLookup}
          onReplayUserMessage={onReplayUserMessage}
          onNavigate={onNavigateMessage}
          messageListProfile={messageListProfile}
          companionMessageListWindow={companionMessageListWindow}
          onWindowExhausted={handleWindowExhausted}
          pinUserMessages
        />
      )}
      {session.status === "error" ? (
        <SessionFailureRecoveryCard
          session={session}
          sessionExecutionEngine={sessionExecutionEngine}
          onReplayUserMessage={onReplayUserMessage}
          onCreateNewSession={onCreateNewSession}
        />
      ) : null}
    </div>
    </ChatAudioRepositoryContext.Provider>
  );
}, chatMessagesPanePropsEqual);
