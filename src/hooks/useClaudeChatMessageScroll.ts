import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type FocusEvent } from "react";
import type { ClaudeSession } from "../types";
import {
  clearChatScrollFileOpenLock,
  isChatScrollFileOpenLocked,
  setClaudeChatUserPausedFollow,
  takeChatScrollFileOpenAnchor,
} from "../stores/claudeChatMessageScrollBridge";
import { CHAT_MESSAGE_LIST_BOTTOM_RECLAIM_PX } from "../constants/claudeMessageList";
import { WORKFLOW_UI_EVENT_REPOSITORY_FILE_EDITOR_CLOSED } from "../constants/workflowUiEvents";
import {
  markClaudeScrollInteraction,
} from "../stores/claudeScrollInteractionGate";
import { shouldShowListEndThinkingHint } from "../utils/claudeChatMessageListRows";
import type { ChatMessageListNavigationHandle } from "../components/ClaudeSessions/ClaudeVirtualMessageList";

/** 流式贴底：每帧最多移动的像素（越大越跟手，越小越丝滑） */
const SCROLL_FOLLOW_MAX_STEP_PX = 72;
/** 流式贴底读 layout 的最小间隔，避免每 RAF 强制 sync layout */
const SCROLL_FOLLOW_MIN_INTERVAL_MS = 16;
/** 闲置会话 Markdown 挂载会连发 DOM 变更；合并贴底，避免切换会话时消息区连跳。 */
const IDLE_HYDRATE_SCROLL_DEBOUNCE_MS = 80;
/** 距底部小于该值仍视为贴底：内容高度变化 / 窗口回收 clamp 触发的 scroll 不应暂停跟随。 */
const STILL_PINNED_TO_BOTTOM_PX = CHAT_MESSAGE_LIST_BOTTOM_RECLAIM_PX;

export interface UseClaudeChatMessageScrollOptions {
  session: ClaudeSession;
  hideMessages?: boolean;
}

export function useClaudeChatMessageScroll({ session, hideMessages = false }: UseClaudeChatMessageScrollOptions) {
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const messageListNavRef = useRef<ChatMessageListNavigationHandle>(null);
  const pinToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const userPausedFollowRef = useRef(false);
  const awaitNewMessageBeforeFollowRef = useRef(false);
  const followFingerprintAtBlurRef = useRef("");
  const scrollFollowLoopRafRef = useRef<number | null>(null);
  const lastScrollFollowLayoutAtRef = useRef(0);
  const lastScrollFollowMovedAtRef = useRef(0);
  const programmaticScrollClearRaf1Ref = useRef<number | null>(null);
  const programmaticScrollClearRaf2Ref = useRef<number | null>(null);
  const reduceMotionRef = useRef(false);
  const scrollNavTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    const media = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined;
    if (!media) return;
    const sync = () => {
      reduceMotionRef.current = Boolean(media.matches);
    };
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);
  /** 会话切换后的延迟贴底定时器：见 [session.id] reset effect。 */
  const switchResetTimerRef = useRef<number | null>(null);
  const sessionStatusRef = useRef(session.status);
  sessionStatusRef.current = session.status;
  const sessionMessagesRef = useRef(session.messages);
  sessionMessagesRef.current = session.messages;
  const lastUserMessagePinIdRef = useRef<number | null>(null);

  const buildMessagesFollowFingerprint = useCallback((messages: ClaudeSession["messages"]) => {
    if (messages.length === 0) return "empty";
    const last = messages[messages.length - 1]!;
    const partsTextLen =
      last.parts?.reduce((sum, part) => {
        if (part.type === "text") return sum + part.text.length;
        if (part.type === "reasoning") return sum + part.text.length;
        return sum;
      }, 0) ?? 0;
    return `${messages.length}:${last.id}:${last.content.length}:${partsTextLen}`;
  }, []);

  const shouldAutoFollow = useCallback(() => {
    if (hideMessages) return false;
    return pinToBottomRef.current;
  }, [hideMessages]);

  const canScrollForNewContent = useCallback(() => {
    if (!awaitNewMessageBeforeFollowRef.current) return true;
    const fp = buildMessagesFollowFingerprint(sessionMessagesRef.current);
    if (fp === followFingerprintAtBlurRef.current) return false;
    awaitNewMessageBeforeFollowRef.current = false;
    return true;
  }, [buildMessagesFollowFingerprint]);

  const isSessionStreaming = useCallback(() => {
    const status = sessionStatusRef.current;
    return status === "running" || status === "connecting";
  }, []);

  const getMessagesScrollTarget = useCallback((sc: HTMLDivElement) => {
    return Math.max(0, sc.scrollHeight - sc.clientHeight);
  }, []);

  const applyScrollTowardBottom = useCallback(
    (sc: HTMLDivElement, opts?: { smooth?: boolean }): boolean => {
      const target = getMessagesScrollTarget(sc);
      const current = sc.scrollTop;
      const gap = target - current;
      if (gap <= 0.5) return false;

      programmaticScrollRef.current = true;
      const nextTop =
        !opts?.smooth || gap <= 2
          ? target
          : current + Math.min(SCROLL_FOLLOW_MAX_STEP_PX, Math.max(2, gap * 0.3));
      sc.scrollTop = nextTop;
      lastScrollTopRef.current = nextTop;
      if (programmaticScrollClearRaf1Ref.current !== null) {
        window.cancelAnimationFrame(programmaticScrollClearRaf1Ref.current);
        programmaticScrollClearRaf1Ref.current = null;
      }
      if (programmaticScrollClearRaf2Ref.current !== null) {
        window.cancelAnimationFrame(programmaticScrollClearRaf2Ref.current);
        programmaticScrollClearRaf2Ref.current = null;
      }
      programmaticScrollClearRaf1Ref.current = window.requestAnimationFrame(() => {
        programmaticScrollClearRaf1Ref.current = null;
        programmaticScrollClearRaf2Ref.current = window.requestAnimationFrame(() => {
          programmaticScrollClearRaf2Ref.current = null;
          programmaticScrollRef.current = false;
        });
      });
      return true;
    },
    [getMessagesScrollTarget],
  );

  const snapScrollToBottom = useCallback(() => {
    const sc = messagesScrollRef.current;
    if (!sc) return;
    applyScrollTowardBottom(sc);
  }, [applyScrollTowardBottom]);

  const cancelScrollFollowLoop = useCallback(() => {
    if (scrollFollowLoopRafRef.current != null) {
      window.cancelAnimationFrame(scrollFollowLoopRafRef.current);
      scrollFollowLoopRafRef.current = null;
    }
  }, []);

  const tickScrollFollowLoopRef = useRef<() => void>(() => undefined);

  const ensureScrollFollowLoop = useCallback(() => {
    if (!shouldAutoFollow() || !isSessionStreaming()) return;
    lastScrollFollowMovedAtRef.current = performance.now();
    if (scrollFollowLoopRafRef.current != null) return;
    scrollFollowLoopRafRef.current = window.requestAnimationFrame(() => tickScrollFollowLoopRef.current());
  }, [shouldAutoFollow, isSessionStreaming]);

  const armAutoFollowOnMessagesBlur = useCallback(() => {
    if (isChatScrollFileOpenLocked()) return;
    if (!userPausedFollowRef.current) return;
    userPausedFollowRef.current = false;
    pinToBottomRef.current = true;
    awaitNewMessageBeforeFollowRef.current = true;
    followFingerprintAtBlurRef.current = buildMessagesFollowFingerprint(sessionMessagesRef.current);
    setClaudeChatUserPausedFollow(false);
  }, [buildMessagesFollowFingerprint]);

  const pauseAutoFollowForUserScroll = useCallback(() => {
    if (userPausedFollowRef.current) return;
    userPausedFollowRef.current = true;
    pinToBottomRef.current = false;
    awaitNewMessageBeforeFollowRef.current = false;
    cancelScrollFollowLoop();
    setClaudeChatUserPausedFollow(true);
  }, [cancelScrollFollowLoop]);

  /** 从暂停态恢复贴底跟随：滚回底部 / 文件锚点原本在底部 / 新一轮开始。 */
  const resumeAutoFollowAfterPause = useCallback(() => {
    userPausedFollowRef.current = false;
    pinToBottomRef.current = true;
    awaitNewMessageBeforeFollowRef.current = false;
    followFingerprintAtBlurRef.current = "";
    setClaudeChatUserPausedFollow(false);
    if (isSessionStreaming()) {
      ensureScrollFollowLoop();
    }
  }, [ensureScrollFollowLoop, isSessionStreaming]);

  const handleMessagesBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      const sc = messagesScrollRef.current;
      if (!sc) return;
      const next = event.relatedTarget;
      if (next instanceof Node && sc.contains(next)) return;
      armAutoFollowOnMessagesBlur();
    },
    [armAutoFollowOnMessagesBlur],
  );

  const tickScrollFollowLoop = useCallback(() => {
    scrollFollowLoopRafRef.current = null;
    // 交互门闩仅用于推迟 live flush（指针悬停 / 滚动节流），不应阻断贴底跟随：
    // 执行中用户通常正盯着消息区，pointermove 会持续 mark interaction，
    // 若在此 return 则 RAF 环空转、最新消息永远进不了视口。
    if (!shouldAutoFollow()) return;
    if (!canScrollForNewContent()) return;

    const sc = messagesScrollRef.current;
    if (!sc) return;

    const streaming = isSessionStreaming();
    const now = performance.now();
    if (streaming && now - lastScrollFollowLayoutAtRef.current < SCROLL_FOLLOW_MIN_INTERVAL_MS) {
      if (shouldAutoFollow()) {
        scrollFollowLoopRafRef.current = window.requestAnimationFrame(() => tickScrollFollowLoopRef.current());
      }
      return;
    }
    lastScrollFollowLayoutAtRef.current = now;
    // 流式内容增长时分帧跟随；主动上翻仍由 wheel 立即暂停。
    const moved = applyScrollTowardBottom(sc, { smooth: streaming && !reduceMotionRef.current });
    if (moved) {
      lastScrollFollowMovedAtRef.current = now;
    }

    // 已经在底部且连续 >450ms 无增高（例如工具调用等待/思考停顿期）时自动停转 rAF，
    // 收到新流式消息时会由 session.messages effect 立即重新唤醒，避免空转 60Hz 强制 layout。
    if (streaming && shouldAutoFollow() && (moved || now - lastScrollFollowMovedAtRef.current < 450)) {
      scrollFollowLoopRafRef.current = window.requestAnimationFrame(() => tickScrollFollowLoopRef.current());
    }
  }, [shouldAutoFollow, canScrollForNewContent, isSessionStreaming, applyScrollTowardBottom]);

  tickScrollFollowLoopRef.current = tickScrollFollowLoop;

  const scheduleScrollToBottom = useCallback(() => {
    if (!shouldAutoFollow()) return;
    if (!canScrollForNewContent()) return;
    const sc = messagesScrollRef.current;
    if (!sc) return;

    if (isSessionStreaming()) {
      applyScrollTowardBottom(sc, { smooth: !reduceMotionRef.current });
      ensureScrollFollowLoop();
      return;
    }

    applyScrollTowardBottom(sc);
    window.requestAnimationFrame(() => {
      if (!shouldAutoFollow()) return;
      if (!canScrollForNewContent()) return;
      const scNow = messagesScrollRef.current;
      if (!scNow) return;
      applyScrollTowardBottom(scNow);
    });
  }, [
    shouldAutoFollow,
    canScrollForNewContent,
    isSessionStreaming,
    applyScrollTowardBottom,
    ensureScrollFollowLoop,
  ]);

  const pauseFollowForMessageNavigation = useCallback(() => {
    userPausedFollowRef.current = true;
    pinToBottomRef.current = false;
    awaitNewMessageBeforeFollowRef.current = false;
    cancelScrollFollowLoop();
    setClaudeChatUserPausedFollow(true);
  }, [cancelScrollFollowLoop]);

  const scrollMessageTargetIntoView = useCallback(
    (target: Element | null, behavior: ScrollBehavior = "smooth") => {
      const sc = messagesScrollRef.current;
      if (!sc || !(target instanceof HTMLElement) || !sc.contains(target)) {
        return false;
      }
      const scRect = sc.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const targetTop =
        sc.scrollTop + targetRect.top - scRect.top - Math.max(0, (sc.clientHeight - targetRect.height) / 2);
      const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const nextTop = Math.max(0, Math.min(maxTop, targetTop));
      pauseFollowForMessageNavigation();
      sc.scrollTo({ top: nextTop, behavior });
      lastScrollTopRef.current = nextTop;
      return true;
    },
    [pauseFollowForMessageNavigation],
  );

  const scrollToSessionMessageId = useCallback(
    (messageId: number) => {
      if (scrollNavTimeoutRef.current != null) {
        window.clearTimeout(scrollNavTimeoutRef.current);
      }
      scrollNavTimeoutRef.current = window.setTimeout(() => {
        scrollNavTimeoutRef.current = null;
        const row = document.querySelector(`[data-message-id="${CSS.escape(String(messageId))}"]`);
        if (scrollMessageTargetIntoView(row)) return;
        messageListNavRef.current?.scrollToMessageId(messageId);
      }, 50);
    },
    [scrollMessageTargetIntoView],
  );

  const showListEndThinkingHint = useMemo(
    () => shouldShowListEndThinkingHint(session.messages, session.status),
    [session.messages, session.status],
  );

  useEffect(() => {
    cancelScrollFollowLoop();
    if (scrollNavTimeoutRef.current != null) {
      window.clearTimeout(scrollNavTimeoutRef.current);
      scrollNavTimeoutRef.current = null;
    }
    pinToBottomRef.current = true;
    userPausedFollowRef.current = false;
    awaitNewMessageBeforeFollowRef.current = false;
    followFingerprintAtBlurRef.current = "";
    lastUserMessagePinIdRef.current = null;
    clearChatScrollFileOpenLock();
    takeChatScrollFileOpenAnchor();
    setClaudeChatUserPausedFollow(false);

    // 切会话后消息 / 虚拟窗口 / Markdown 要数帧才稳定：布局贴底 effect 只在
    // `session.messages` 引用变化时重跑，同引用切换（B 已在内存、快照未变）时不会触发；
    // MutationObserver 微任务又早于本被动 effect 执行，若切会话瞬间贴底处于暂停态，
    // MO 入口会跳过调度且之后不再有 DOM 变更兜底——加载出的消息就会停在中间位置。
    // 这里在 DOM 稳定窗口后强制补一次贴底（fire 时仍尊重 shouldAutoFollow，用户真在
    // 滚动则不打断），配合 MO 的 fire 时机判定，保证「切换会话即展示最新消息」。
    if (switchResetTimerRef.current != null) {
      window.clearTimeout(switchResetTimerRef.current);
    }
    switchResetTimerRef.current = window.setTimeout(() => {
      switchResetTimerRef.current = null;
      if (shouldAutoFollow()) {
        snapScrollToBottom();
      }
    }, IDLE_HYDRATE_SCROLL_DEBOUNCE_MS + 120);

    return () => {
      if (switchResetTimerRef.current != null) {
        window.clearTimeout(switchResetTimerRef.current);
        switchResetTimerRef.current = null;
      }
    };
  }, [session.id, cancelScrollFollowLoop, shouldAutoFollow, snapScrollToBottom]);

  useEffect(() => {
    const onFileEditorClosed = () => {
      const anchor = takeChatScrollFileOpenAnchor();
      if (!anchor) {
        clearChatScrollFileOpenLock();
        return;
      }
      const restore = () => {
        const sc = messagesScrollRef.current;
        if (!sc) {
          clearChatScrollFileOpenLock();
          return;
        }
        const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
        const anchorNearBottom = maxTop - anchor.scrollTop <= STILL_PINNED_TO_BOTTOM_PX;
        if (anchorNearBottom) {
          // 打开文件前处于底部跟随：关闭后恢复跟随，避免长执行中停在中间。
          resumeAutoFollowAfterPause();
        } else {
          pauseFollowForMessageNavigation();
        }
        programmaticScrollRef.current = true;
        sc.scrollTop = anchor.scrollTop;
        lastScrollTopRef.current = anchor.scrollTop;
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            programmaticScrollRef.current = false;
            clearChatScrollFileOpenLock();
          });
        });
      };
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(restore);
      });
    };
    window.addEventListener(WORKFLOW_UI_EVENT_REPOSITORY_FILE_EDITOR_CLOSED, onFileEditorClosed);
    return () => {
      window.removeEventListener(WORKFLOW_UI_EVENT_REPOSITORY_FILE_EDITOR_CLOSED, onFileEditorClosed);
    };
  }, [pauseFollowForMessageNavigation, resumeAutoFollowAfterPause]);

  useEffect(() => {
    if (session.messages.length === 0) return;
    const last = session.messages[session.messages.length - 1]!;
    if (last.role !== "user" && last.role !== "system") return;
    if (lastUserMessagePinIdRef.current === last.id) return;
    lastUserMessagePinIdRef.current = last.id;
    resumeAutoFollowAfterPause();
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        if (!shouldAutoFollow()) return;
        snapScrollToBottom();
      });
    });
  }, [
    session.messages,
    session.status,
    resumeAutoFollowAfterPause,
    snapScrollToBottom,
    shouldAutoFollow,
  ]);

  useLayoutEffect(() => {
    if (hideMessages) return;
    const sc = messagesScrollRef.current;
    if (!sc) return;
    let pinRaf = 0;

    lastScrollTopRef.current = sc.scrollTop;

    const composerEditorHasFocus = () => {
      const ae = document.activeElement;
      return ae instanceof Element && ae.closest("[data-wise-composer-root] .ProseMirror") != null;
    };

    const ensureScrollContainerFocus = () => {
      if (composerEditorHasFocus()) return;
      const ae = document.activeElement;
      // 已在本滚动容器内：再 focus 会触发 WebKit 隐式 scroll-into-view，
      // 触顶时 wheel 与 focus-rect reset 互相拉锯 → 弹簧式上下微弹。跳过重复 focus。
      if (ae instanceof Element && sc.contains(ae)) return;
      sc.focus({ preventScroll: true });
    };

    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= 2) return;
      markClaudeScrollInteraction();
      ensureScrollContainerFocus();
      // 仅向上滚动（读更早内容）暂停贴底；向下滚动由 scroll 事件在回到底部时恢复跟随。
      if (event.deltaY < 0) {
        pauseAutoFollowForUserScroll();
      }
    };

    const onScroll = () => {
      if (programmaticScrollRef.current) return;
      markClaudeScrollInteraction();
      if (pinRaf !== 0) return;
      pinRaf = window.requestAnimationFrame(() => {
        pinRaf = 0;
        if (programmaticScrollRef.current) return;
        const currentScrollTop = sc.scrollTop;
        const prevScrollTop = lastScrollTopRef.current;
        const maxScrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
        const distanceToBottom = maxScrollTop - currentScrollTop;
        // 贴底回收卸载顶部行、流式增高后的 clamp 都会改 scrollTop；只要仍在底部阈值内
        // 就保持跟随；若之前暂停（上翻阅读 / 文件锚点恢复等），滚回底部时恢复贴底跟随，
        // 否则长执行中末条始终是 assistant、没有新用户消息可触发重贴，最新内容会一直停在视口下方。
        if (distanceToBottom <= STILL_PINNED_TO_BOTTOM_PX) {
          if (!pinToBottomRef.current) {
            resumeAutoFollowAfterPause();
          }
          lastScrollTopRef.current = currentScrollTop;
          return;
        }
        // 流式贴底跟随产生的 scroll 可能在 reclaim 阈值外：仍视为自动跟随，勿误判为用户上翻。
        if (isSessionStreaming() && pinToBottomRef.current && currentScrollTop >= prevScrollTop) {
          lastScrollTopRef.current = currentScrollTop;
          return;
        }
        if (Math.abs(currentScrollTop - prevScrollTop) > 1) {
          ensureScrollContainerFocus();
          pauseAutoFollowForUserScroll();
        }
        lastScrollTopRef.current = currentScrollTop;
      });
    };
    sc.addEventListener("wheel", onWheel, { passive: true, capture: true });
    sc.addEventListener("scroll", onScroll, { passive: true });
    pinToBottomRef.current = true;
    return () => {
      sc.removeEventListener("wheel", onWheel, { capture: true });
      sc.removeEventListener("scroll", onScroll);
      if (pinRaf !== 0) window.cancelAnimationFrame(pinRaf);
    };
  }, [session.id, hideMessages, pauseAutoFollowForUserScroll, resumeAutoFollowAfterPause]);

  useLayoutEffect(() => {
    if (hideMessages) return;
    // 流式贴底由 RAF 环负责；此处同步 scroll 会在每条 token 更新时强制 layout，造成周期性卡顿。
    if (isSessionStreaming()) return;
    // 切会话瞬间 messages 常为空：先贴底再灌入会闪一下再跳到底。
    if (session.messages.length === 0) return;
    scheduleScrollToBottom();
  }, [session.messages, session.status, hideMessages, scheduleScrollToBottom, isSessionStreaming]);

  const isStreamingStatus = session.status === "running" || session.status === "connecting";

  useEffect(() => {
    if (hideMessages) return;
    if (shouldAutoFollow() && isStreamingStatus) {
      ensureScrollFollowLoop();
      return;
    }
    cancelScrollFollowLoop();
  }, [
    session.messages,
    isStreamingStatus,
    hideMessages,
    shouldAutoFollow,
    ensureScrollFollowLoop,
    cancelScrollFollowLoop,
  ]);

  useLayoutEffect(() => {
    // 流式期间不挂载 subtree MutationObserver，避免 WebKit 对每次流式 DOM 变动分配 MutationRecord[]。
    if (hideMessages || isStreamingStatus) return;
    const sc = messagesScrollRef.current;
    if (!sc) return;

    let debounceTimer: number | null = null;
    const mo = new MutationObserver(() => {
      if (isSessionStreaming()) return;
      if (sessionMessagesRef.current.length === 0) return;
      if (debounceTimer != null) window.clearTimeout(debounceTimer);
      // MO 微任务可能早于切会话的被动 reset effect 执行：不能在入口因「贴底暂停」直接
      // 跳过调度，否则暂停在随后的 reset 中解除后，不再有 DOM 变更来触发补滚。改为先
      // 调度、在 debounce 到期时按当时的 shouldAutoFollow 状态决定是否真正贴底。
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        if (shouldAutoFollow() && !isSessionStreaming() && sessionMessagesRef.current.length > 0) {
          scheduleScrollToBottom();
        }
      }, IDLE_HYDRATE_SCROLL_DEBOUNCE_MS);
    });
    // 勿监听 characterData：流式 Markdown 每 token 都会触发 MO，主线程会周期性卡死。
    mo.observe(sc, { childList: true, subtree: true });

    return () => {
      mo.disconnect();
      if (debounceTimer != null) window.clearTimeout(debounceTimer);
    };
  }, [session.id, hideMessages, isStreamingStatus, scheduleScrollToBottom, shouldAutoFollow, isSessionStreaming]);

  useEffect(
    () => () => {
      cancelScrollFollowLoop();
      if (programmaticScrollClearRaf1Ref.current !== null) {
        window.cancelAnimationFrame(programmaticScrollClearRaf1Ref.current);
        programmaticScrollClearRaf1Ref.current = null;
      }
      if (programmaticScrollClearRaf2Ref.current !== null) {
        window.cancelAnimationFrame(programmaticScrollClearRaf2Ref.current);
        programmaticScrollClearRaf2Ref.current = null;
      }
      if (scrollNavTimeoutRef.current != null) {
        window.clearTimeout(scrollNavTimeoutRef.current);
        scrollNavTimeoutRef.current = null;
      }
      if (switchResetTimerRef.current != null) {
        window.clearTimeout(switchResetTimerRef.current);
        switchResetTimerRef.current = null;
      }
    },
    [cancelScrollFollowLoop],
  );

  return {
    messagesScrollRef,
    messageListNavRef,
    handleMessagesBlur,
    pauseFollowForMessageNavigation,
    scrollToSessionMessageId,
    scrollMessageTargetIntoView,
    showListEndThinkingHint,
  };
}
