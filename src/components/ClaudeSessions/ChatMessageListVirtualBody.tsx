import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  useChatMessageListPendingScroll,
  useChatMessageListWindow,
} from "../../hooks/useChatMessageListWindow";
import type { SessionConversationTaskItem } from "../../types";
import type { DispatchRecordMeta, SessionDispatchLookup } from "../../utils/claudeChatMessageDisplay";
import type { ChatMessageListRow } from "../../utils/claudeChatMessageListRows";
import { hasRenderableChatMessageBody } from "../../utils/claudeChatMessageDisplay";
import { findChatMessageRowIndexByMessageId } from "../../utils/chatMessageListWindow";
import { ChatMessageListRowContent } from "./ChatMessageListRowContent";
import { chatMessageListRowClassName } from "./chatMessageListRowStyles";

export interface ChatMessageListNavigationHandle {
  scrollToMessageId: (messageId: string | number) => boolean;
  scrollToRowIndex: (
    index: number,
    opts?: { align?: "start" | "center" | "end" | "auto"; behavior?: ScrollBehavior },
  ) => boolean;
}

interface Props {
  rows: ChatMessageListRow[];
  sessionId?: string;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** 切换会话时重置尾部窗口 */
  listResetKey?: string;
  listVariant?: "chat" | "monitor";
  resolveExecutionEnvironmentDispatchTask?: (meta: DispatchRecordMeta) => SessionConversationTaskItem | null;
  onOpenTaskDetail?: (taskId: string) => void;
  onOpenHistorySessionInInspector?: (sessionId: string) => void;
  onOpenSessionConversationTaskDetail?: (task: SessionConversationTaskItem) => void;
  sessionsForDispatchLookup?: SessionDispatchLookup;
  onReplayUserMessage?: (prompt: string) => void;
  /** 自定义行渲染；提供时覆盖 listVariant 默认内容 */
  renderRow?: (row: ChatMessageListRow, index: number) => ReactNode;
  onNavigate?: () => void;
  messageListProfile?: "primary" | "companion";
  companionMessageListWindow?: { initialVisible: number; loadStep: number };
  /** 内存窗口耗尽时衔接磁盘全量重载（仅主窗格 chat 变体传入） */
  onWindowExhausted?: () => void;
  /** 全量磁盘重载后解除 maxVisible 封顶，使加载更早消息按钮在长会话下仍可逐段扩展窗口。 */
  transcriptMemoryUnlimited?: boolean;
  /** 为 false 时用户消息不吸顶（HUD 详情）。默认 true。 */
  pinUserMessages?: boolean;
}

/** 影响单行 element 输出的上下文 prop 集合（element 缓存引用相等判据用）。 */
export interface RowElementCacheContext {
  sessionId?: string;
  listVariant?: "chat" | "monitor";
  resolveExecutionEnvironmentDispatchTask?: (meta: DispatchRecordMeta) => SessionConversationTaskItem | null;
  onOpenTaskDetail?: (taskId: string) => void;
  onOpenHistorySessionInInspector?: (sessionId: string) => void;
  onOpenSessionConversationTaskDetail?: (task: SessionConversationTaskItem) => void;
  sessionsForDispatchLookup?: SessionDispatchLookup;
  onReplayUserMessage?: (prompt: string) => void;
  renderRow?: (row: ChatMessageListRow, index: number) => ReactNode;
  pinUserMessages?: boolean;
}

/** 单行 element 缓存条目：element 引用 + 命中判据所需的全量输入。 */
export interface CachedRowElement extends RowElementCacheContext {
  element: ReactElement;
  row: ChatMessageListRow;
  index: number;
}

/**
 * 行 element 缓存命中判据（纯函数，便于单测）。
 * token tick 时前缀行 row 引用不变、所有 ctx prop 引用稳定 → 命中复用 element 引用，
 * 触发 React bailoutOnAlreadyFinishedWork 跳过整子树（不 diff div、不调 rowContentEqual / rowPropsEqual）。
 * messageListProfile/companionMessageListWindow 仅经窗口 sizing → index 间接影响，已被 index 覆盖；
 * onNavigate/scrollContainerRef 不传入行 element，不需纳入；listResetKey 单独触发清空。
 */
export function rowElementCacheHit(
  cached: CachedRowElement,
  row: ChatMessageListRow,
  index: number,
  ctx: RowElementCacheContext,
): boolean {
  return (
    cached.row === row &&
    cached.index === index &&
    cached.sessionId === ctx.sessionId &&
    cached.listVariant === ctx.listVariant &&
    cached.resolveExecutionEnvironmentDispatchTask === ctx.resolveExecutionEnvironmentDispatchTask &&
    cached.onOpenTaskDetail === ctx.onOpenTaskDetail &&
    cached.onOpenHistorySessionInInspector === ctx.onOpenHistorySessionInInspector &&
    cached.onOpenSessionConversationTaskDetail === ctx.onOpenSessionConversationTaskDetail &&
    cached.sessionsForDispatchLookup === ctx.sessionsForDispatchLookup &&
    cached.onReplayUserMessage === ctx.onReplayUserMessage &&
    cached.renderRow === ctx.renderRow &&
    cached.pinUserMessages === ctx.pinUserMessages
  );
}

function scrollElementIntoScrollContainer(
  sc: HTMLDivElement,
  target: HTMLElement,
  behavior: ScrollBehavior = "smooth",
): void {
  const scRect = sc.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const nextTop =
    sc.scrollTop +
    targetRect.top -
    scRect.top -
    Math.max(0, (sc.clientHeight - targetRect.height) / 2);
  const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
  sc.scrollTo({ top: Math.max(0, Math.min(maxTop, nextTop)), behavior });
}

interface StickyUserMessageShift {
  row: HTMLElement;
  offset: number;
}

export function syncStickyUserMessageRows(
  sc: HTMLDivElement,
  rows: readonly HTMLElement[],
  previousShift: StickyUserMessageShift | null,
): StickyUserMessageShift | null {
  // offsetTop 不受 transform 影响：先读完布局量再清位移，避免读写交替触发两次强制回流。
  const scrollTop = sc.scrollTop;
  let activeIndex = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.offsetTop <= scrollTop + 1) activeIndex = i;
    else break;
  }
  // 只复位确实位移的行；直接扣 CSS 位移量会在祖先缩放动画中混用坐标系。
  if (previousShift) previousShift.row.style.transform = "";
  let active = rows[activeIndex];
  const next = rows[activeIndex + 1];
  let shift: StickyUserMessageShift | null = null;
  if (active && next) {
    const scTop = typeof sc.getBoundingClientRect === "function" ? sc.getBoundingClientRect().top : 0;
    const activeRect = active.getBoundingClientRect();
    const nextRect = next.getBoundingClientRect();
    // 若 active 本帧刚获得 sticky-active（此前尚未吸顶），其 getBoundingClientRect().top 仍在视口上方；
    // 用吸顶后的预期底边计算交叠，避免首帧穿透下一条用户消息。
    const stickyBottom = Math.max(activeRect.top, scTop) + activeRect.height;
    const overlap = Math.max(0, stickyBottom - nextRect.top);
    if (overlap >= activeRect.height) active = next;
    else if (overlap > 0) shift = { row: active, offset: overlap };
  }
  if (shift) {
    shift.row.style.transform = `translate3d(0, -${shift.offset}px, 0)`;
  }
  for (const row of rows) {
    row.classList.toggle("app-claude-messages-virtual-row--user-sticky-active", row === active);
  }
  return shift;
}

export const ChatMessageListVirtualBody = forwardRef<ChatMessageListNavigationHandle, Props>(
  function ChatMessageListVirtualBody(
    {
      rows,
      sessionId,
      scrollContainerRef,
      listResetKey,
      listVariant = "chat",
      resolveExecutionEnvironmentDispatchTask,
      onOpenTaskDetail,
      onOpenHistorySessionInInspector,
      onOpenSessionConversationTaskDetail,
      sessionsForDispatchLookup,
      onReplayUserMessage,
      renderRow,
      onNavigate,
      messageListProfile = "primary",
      companionMessageListWindow,
      onWindowExhausted,
      transcriptMemoryUnlimited,
      pinUserMessages = true,
    },
    ref,
  ) {
    const {
      visibleRows,
      hiddenRowCount,
      visibleStartIndex,
      windowActive,
      loadMoreOlder,
      ensureMessageVisible,
      queueScrollToMessageId,
      pendingScrollMessageIdRef,
      scrollGeneration,
    } = useChatMessageListWindow({
      rows,
      scrollContainerRef,
      listResetKey,
      profile: messageListProfile,
      companionMessageListWindow,
      onWindowExhausted,
      transcriptMemoryUnlimited,
    });

    const scrollFn = useCallback(
      (sc: HTMLDivElement, target: HTMLElement, behavior?: ScrollBehavior) => {
        scrollElementIntoScrollContainer(sc, target, behavior);
      },
      [],
    );

    useChatMessageListPendingScroll(
      scrollContainerRef,
      pendingScrollMessageIdRef,
      scrollGeneration,
      onNavigate,
      scrollFn,
    );

    useImperativeHandle(
      ref,
      () => ({
        scrollToMessageId(messageId) {
          const sc = scrollContainerRef.current;
          if (!sc) return false;
          const rowIndex = findChatMessageRowIndexByMessageId(rows, messageId);
          if (rowIndex < 0) return false;

          const expanded = ensureMessageVisible(messageId);
          if (expanded) {
            queueScrollToMessageId(messageId);
            return true;
          }

          const target = sc.querySelector(
            `[data-message-id="${CSS.escape(String(messageId))}"]`,
          );
          if (!(target instanceof HTMLElement)) return false;
          onNavigate?.();
          scrollElementIntoScrollContainer(sc, target, "smooth");
          return true;
        },
        scrollToRowIndex(index, opts) {
          if (index < 0 || index >= rows.length) return false;
          const row = rows[index];
          if (!row || row.kind !== "message") return false;
          const sc = scrollContainerRef.current;
          if (!sc) return false;

          const expanded = ensureMessageVisible(row.msg.id);
          if (expanded) {
            queueScrollToMessageId(row.msg.id);
            return true;
          }

          const target = sc.querySelector(`[data-message-id="${CSS.escape(String(row.msg.id))}"]`);
          if (!(target instanceof HTMLElement)) return false;
          onNavigate?.();
          scrollElementIntoScrollContainer(sc, target, opts?.behavior ?? "smooth");
          return true;
        },
      }),
      [
        ensureMessageVisible,
        onNavigate,
        queueScrollToMessageId,
        rows,
        scrollContainerRef,
      ],
    );

    // 行 element 引用缓存：按 sessionScope::row.key 复用前缀行 element，token tick 时命中 → React bailout 跳过整子树。
    // 切会话（listResetKey / sessionId 变化）时清空缓存并切换 React key 命名空间，
    // 避免两个磁盘恢复会话共享相同 `1:0`/`2:1` key 时复用旧 DOM 节点、吸顶 transform 或子组件局部状态。
    const sessionScope = listResetKey ?? sessionId ?? "";
    const elementCacheRef = useRef<Map<string, CachedRowElement>>(new Map());
    const prevSessionScopeRef = useRef(sessionScope);
    if (prevSessionScopeRef.current !== sessionScope) {
      elementCacheRef.current = new Map();
      prevSessionScopeRef.current = sessionScope;
    }

    const rowRenderCtx: RowElementCacheContext = {
      sessionId,
      listVariant,
      resolveExecutionEnvironmentDispatchTask,
      onOpenTaskDetail,
      onOpenHistorySessionInInspector,
      onOpenSessionConversationTaskDetail,
      sessionsForDispatchLookup,
      onReplayUserMessage,
      renderRow,
      pinUserMessages,
    };
    // 迁移式缓存：每轮新建 nextCache，命中条目迁移，未命中 createElement 写入；
    // 循环后替换 ref，旧 Map 中未迁移条目（已移出窗口的行）随旧 Map GC。
    const nextElementCache = new Map<string, CachedRowElement>();
    let rebuiltStickyRow = false;
    const renderedRows = visibleRows.map((row, offset) => {
      const index = visibleStartIndex + offset;
      if (row.kind === "message" && !hasRenderableChatMessageBody(row.msg)) {
        return null;
      }
      const rowRenderKey = sessionScope ? `${sessionScope}::${row.key}` : row.key;
      const cached = elementCacheRef.current.get(rowRenderKey);
      if (cached && rowElementCacheHit(cached, row, index, rowRenderCtx)) {
        nextElementCache.set(rowRenderKey, cached);
        return cached.element;
      }
      const rowClassName = chatMessageListRowClassName(row, index, { pinUserMessages });
      if (rowClassName.includes("app-claude-messages-virtual-row--user-sticky")) {
        rebuiltStickyRow = true;
      }
      const element = (
        <div key={rowRenderKey} className={rowClassName}>
          {renderRow ? (
            renderRow(row, index)
          ) : (
            <ChatMessageListRowContent
              row={row}
              sessionId={sessionId}
              listVariant={listVariant}
              resolveExecutionEnvironmentDispatchTask={resolveExecutionEnvironmentDispatchTask}
              onOpenTaskDetail={onOpenTaskDetail}
              onOpenHistorySessionInInspector={onOpenHistorySessionInInspector}
              onOpenSessionConversationTaskDetail={onOpenSessionConversationTaskDetail}
              sessionsForDispatchLookup={sessionsForDispatchLookup}
              onReplayUserMessage={onReplayUserMessage}
            />
          )}
        </div>
      );
      nextElementCache.set(rowRenderKey, { element, row, index, ...rowRenderCtx });
      return element;
    });
    elementCacheRef.current = nextElementCache;

    const stickyShiftRef = useRef<StickyUserMessageShift | null>(null);
    const scheduleStickySyncRef = useRef<() => void>(() => {});
    const syncStickyNowRef = useRef<() => void>(() => {});
    const rebuiltStickyVersionRef = useRef(0);
    if (rebuiltStickyRow) {
      rebuiltStickyVersionRef.current += 1;
    }
    const rebuiltStickyVersion = rebuiltStickyVersionRef.current;
    // 流式 tick 只改末条正文、row.key 不变：签名稳定 → 不重查 DOM、不重挂 scroll 监听。
    // 纳入 sessionScope 与每行是否吸顶，确保切到同样 key 序列（如 1:0|2:1）的新会话时必重查 DOM。
    const stickyRowsSignature = `${sessionScope}::${visibleRows
      .map((row) => {
        const isSticky =
          pinUserMessages &&
          row.kind === "message" &&
          row.msg.role === "user" &&
          !row.toolUser &&
          !row.mergedWithPrevious;
        return `${row.key}:${isSticky ? "1" : "0"}`;
      })
      .join("|")}`;

    const stickyCleanupRef = useRef<(() => void) | null>(null);

    const attachStickyScroll = useCallback(() => {
      if (stickyCleanupRef.current) return;
      const sc = scrollContainerRef.current;
      if (!sc) return;
      let frame = 0;
      const stickyRows = Array.from(
        sc.querySelectorAll<HTMLElement>(".app-claude-messages-virtual-row--user-sticky"),
      );
      if (stickyRows.length === 0) {
        stickyShiftRef.current = syncStickyUserMessageRows(sc, stickyRows, stickyShiftRef.current);
        syncStickyNowRef.current = () => {};
        scheduleStickySyncRef.current = () => {};
        stickyCleanupRef.current = () => {};
        return;
      }

      const syncActiveUserMessage = () => {
        frame = 0;
        stickyShiftRef.current = syncStickyUserMessageRows(sc, stickyRows, stickyShiftRef.current);
      };
      const scheduleSync = () => {
        if (frame === 0) frame = window.requestAnimationFrame(syncActiveUserMessage);
      };
      syncStickyNowRef.current = syncActiveUserMessage;
      // 只有单条吸顶用户消息时不存在相邻吸顶交叠，流式增高无需每帧读布局。
      scheduleStickySyncRef.current = stickyRows.length > 1 ? scheduleSync : () => {};

      if (stickyRows.length > 1) {
        sc.addEventListener("scroll", scheduleSync, { passive: true });
      }
      syncActiveUserMessage();
      stickyCleanupRef.current = () => {
        syncStickyNowRef.current = () => {};
        scheduleStickySyncRef.current = () => {};
        if (stickyRows.length > 1) {
          sc.removeEventListener("scroll", scheduleSync);
        }
        if (frame !== 0) window.cancelAnimationFrame(frame);
        if (stickyShiftRef.current) {
          stickyShiftRef.current.row.style.transform = "";
          stickyShiftRef.current = null;
        }
        for (const row of stickyRows) {
          row.classList.remove("app-claude-messages-virtual-row--user-sticky-active");
        }
      };
    }, [scrollContainerRef]);

    useLayoutEffect(() => {
      if (!pinUserMessages) {
        if (stickyShiftRef.current) {
          stickyShiftRef.current.row.style.transform = "";
          stickyShiftRef.current = null;
        }
        return;
      }
      attachStickyScroll();
      return () => {
        stickyCleanupRef.current?.();
        stickyCleanupRef.current = null;
      };
    }, [pinUserMessages, sessionScope, stickyRowsSignature, attachStickyScroll, visibleStartIndex, scrollGeneration]);

    // 首次挂载时子组件 useLayoutEffect 早于父容器 ref={scrollContainerRef} 赋值；
    // 在 commit 后的 useEffect 补挂一次，确保首屏即激活吸顶与滚动监听。
    useEffect(() => {
      if (!pinUserMessages) return;
      attachStickyScroll();
    }, [pinUserMessages, sessionScope, stickyRowsSignature, attachStickyScroll, visibleStartIndex, scrollGeneration]);

    // 正文增高仍逐帧同步吸顶位移；若本次渲染重建了 sticky 行元素，React 会覆写 className，
    // 即使 rows 引用未变且连续两次渲染都重建了 sticky 行，rebuiltStickyVersion 递增也会确保立即补回 active 类。
    useLayoutEffect(() => {
      if (rebuiltStickyRow) {
        syncStickyNowRef.current();
      } else {
        scheduleStickySyncRef.current();
      }
    }, [rows, rebuiltStickyVersion]);

    return (
      <>
        {windowActive && hiddenRowCount > 0 ? (
          <div className="app-claude-messages-load-more">
            <button type="button" className="app-claude-messages-load-more__btn" onClick={loadMoreOlder}>
              加载更早消息（还有 {hiddenRowCount} 条）
            </button>
          </div>
        ) : null}
        {renderedRows}
      </>
    );
  },
);
