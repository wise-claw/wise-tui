import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import {
  CHAT_MESSAGE_LIST_COMPANION_INITIAL_VISIBLE,
  CHAT_MESSAGE_LIST_COMPANION_LOAD_STEP,
  CHAT_MESSAGE_LIST_COMPANION_MAX_VISIBLE,
  CHAT_MESSAGE_LIST_INITIAL_VISIBLE,
  CHAT_MESSAGE_LIST_LOAD_STEP,
  CHAT_MESSAGE_LIST_MAX_VISIBLE,
  CHAT_MESSAGE_LIST_RECLAIM_IDLE_MS,
  CHAT_MESSAGE_LIST_SCROLL_LOAD_PX,
} from "../constants/claudeMessageList";
import type { ChatMessageListRow } from "../utils/claudeChatMessageListRows";
import {
  findChatMessageRowIndexByMessageId,
  nextChatMessageVisibleCount,
  shouldReclaimOnBottom,
  sliceChatMessageListRows,
  visibleCountToIncludeRowIndex,
} from "../utils/chatMessageListWindow";

interface Options {
  rows: readonly ChatMessageListRow[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** 切换会话时重置窗口 */
  listResetKey?: string;
  /** 主窗格 vs 多屏伴生窗格：伴生窗格使用更小的尾部窗口 */
  profile?: "primary" | "companion";
  /** 伴生窗格 profile 下按屏数覆盖尾部窗口大小 */
  companionMessageListWindow?: { initialVisible: number; loadStep: number };
  /** 内存窗口耗尽（已展示全部内存 rows）时回调，用于衔接磁盘全量重载拉取更早落盘内容；
   *  省略时（如 monitor 变体）耗尽后不再监听滚动，行为不变。 */
  onWindowExhausted?: () => void;
  /** 全量磁盘重载后（transcriptMemoryUnlimited）解除 maxVisible 封顶：内存已保留全部磁盘
   *  消息，让「加载更早消息」按钮在长会话下仍可逐段扩展窗口直至展示全部内存 rows；
   *  贴底回收仍回落到 initialVisible 保护 DOM。 */
  transcriptMemoryUnlimited?: boolean;
}

/**
 * 解析尾部窗口 sizing（纯函数，便于单测）。
 * `transcriptMemoryUnlimited` 为真时（全量磁盘重载后，内存已保留全部磁盘消息）解除
 * `maxVisible` 封顶，使「加载更早消息」按钮在长会话下仍可逐段扩展窗口直至展示全部内存
 * rows；贴底回收仍回落到 initialVisible 保护 DOM，不会无限膨胀。
 */
export function resolveWindowSizing(
  profile: Options["profile"],
  companionMessageListWindow?: Options["companionMessageListWindow"],
  transcriptMemoryUnlimited?: boolean,
) {
  const base =
    profile === "companion"
      ? {
          // 调用方传入的 companionMessageListWindow 仅含 initialVisible/loadStep（如 6/8 屏），
          // 始终补上 companion maxVisible，保证增量浏览封顶语义一致。
          initialVisible: CHAT_MESSAGE_LIST_COMPANION_INITIAL_VISIBLE,
          loadStep: CHAT_MESSAGE_LIST_COMPANION_LOAD_STEP,
          maxVisible: CHAT_MESSAGE_LIST_COMPANION_MAX_VISIBLE,
          ...companionMessageListWindow,
        }
      : {
          initialVisible: CHAT_MESSAGE_LIST_INITIAL_VISIBLE,
          loadStep: CHAT_MESSAGE_LIST_LOAD_STEP,
          maxVisible: CHAT_MESSAGE_LIST_MAX_VISIBLE,
        };
  if (transcriptMemoryUnlimited) {
    return { ...base, maxVisible: Number.POSITIVE_INFINITY };
  }
  return base;
}

export function useChatMessageListWindow({
  rows,
  scrollContainerRef,
  listResetKey,
  profile = "primary",
  companionMessageListWindow,
  onWindowExhausted,
  transcriptMemoryUnlimited,
}: Options) {
  const { initialVisible, loadStep, maxVisible } = resolveWindowSizing(
    profile,
    companionMessageListWindow,
    transcriptMemoryUnlimited,
  );
  const [visibleCount, setVisibleCount] = useState(initialVisible);
  const prevListResetKeyRef = useRef(listResetKey);
  const resetChangedDuringRender = prevListResetKeyRef.current !== listResetKey;
  const effectiveVisibleCount = resetChangedDuringRender ? initialVisible : visibleCount;
  const loadLockedRef = useRef(false);
  // loadMoreOlder 视口保持的 rAF handle + 锁复位兜底定时器。rAF 在窗口不可见时会被浏览器暂停，
  // 此时 loadLockedRef 卡在 true，后续点击（按钮或滚到顶）全被守卫静默拦截--表现「点击加载更早
  // 消息完全无反应、N 不变」，且自持续直到切会话或 rAF 恢复。定时器兜底强制复位锁；rAF 正常
  // 执行时清除定时器，无副作用。
  const loadMoreRafRef = useRef(0);
  const loadMoreUnlockTimerRef = useRef(0);
  /** 贴底回收静置定时器：滚动停稳后才收窗口，见 schedulePendingReclaim。 */
  const reclaimTimerRef = useRef(0);
  const prevRowsLengthRef = useRef(rows.length);

  useEffect(() => {
    prevListResetKeyRef.current = listResetKey;
    setVisibleCount(initialVisible);
    loadLockedRef.current = false;
    if (loadMoreRafRef.current !== 0) {
      window.cancelAnimationFrame(loadMoreRafRef.current);
      loadMoreRafRef.current = 0;
    }
    if (loadMoreUnlockTimerRef.current !== 0) {
      window.clearTimeout(loadMoreUnlockTimerRef.current);
      loadMoreUnlockTimerRef.current = 0;
    }
    if (reclaimTimerRef.current !== 0) {
      window.clearTimeout(reclaimTimerRef.current);
      reclaimTimerRef.current = 0;
    }
    prevRowsLengthRef.current = rows.length;
  }, [initialVisible, listResetKey]);

  // 卸载时清理视口保持 rAF 与兜底定时器，避免回调在组件销毁后操作已分离 DOM 或复位陈旧 ref。
  useEffect(() => {
    return () => {
      if (loadMoreRafRef.current !== 0) window.cancelAnimationFrame(loadMoreRafRef.current);
      if (loadMoreUnlockTimerRef.current !== 0) window.clearTimeout(loadMoreUnlockTimerRef.current);
      if (reclaimTimerRef.current !== 0) window.clearTimeout(reclaimTimerRef.current);
    };
  }, []);

  const slice = sliceChatMessageListRows(rows, effectiveVisibleCount);
  const rowsLengthRef = useRef(rows.length);
  rowsLengthRef.current = rows.length;
  // onScroll effect 依赖 slice.hiddenRowCount；当 visibleCount 与 rows.length 同步等量变化时
  // hiddenRowCount 不变 → effect 不重订阅 → 闭包里 visibleCount 陈旧。故回收判断读 ref。
  const visibleCountRef = useRef(effectiveVisibleCount);
  visibleCountRef.current = effectiveVisibleCount;
  // initialVisible 仅由 profile 决定，但 onScroll effect 不把它列入依赖（避免重订阅），
  // 用 ref 读取以反映 profile/companion 配置变化。
  const initialVisibleRef = useRef(initialVisible);
  initialVisibleRef.current = initialVisible;
  // onWindowExhausted 用 ref 持有：onScroll effect 不把它列入依赖，避免回调变更触发重订阅。
  const onWindowExhaustedRef = useRef<(() => void) | null>(onWindowExhausted ?? null);
  onWindowExhaustedRef.current = onWindowExhausted ?? null;
  // loadMoreOlder 视口保持会把 scrollTop 推到新位置，大视口下可能恰好贴底；
  // 此时属于「主动加载更早」而非「用户滚到底看最新」，抑制紧接着的一次贴底回收，
  // 否则刚扩展的窗口会被立即收回（表现为点击/滚动加载更早消息无效）。由 onScroll 消费。
  const suppressReclaimRef = useRef(false);
  const pendingTailExpandRafRef = useRef(0);
  const pendingTailExpandDeltaRef = useRef(0);

  const cancelPendingReclaim = useCallback(() => {
    if (reclaimTimerRef.current !== 0) {
      window.clearTimeout(reclaimTimerRef.current);
      reclaimTimerRef.current = 0;
    }
  }, []);

  /**
   * 贴底回收延后到滚动静置后执行（真 debounce：每次贴底滚动都重置计时）。
   *
   * 回收一次最多卸载 maxVisible - initialVisible 行；在滚动过程中同步卸载会掉帧，随后
   * 向上滚动触发 loadMoreOlder 又要重新挂载并重新解析 Markdown，上下滚动便在拆建之间
   * 反复横跳，表现为「滚动时消息空白重绘」。延后不改变 DOM 封顶意图。
   *
   * 流式贴底跟随会持续产生 scroll：若不重置计时，首次贴底后约 idleMs 就会回收，
   * scrollHeight 骤降触发的 clamp 曾被误判为用户上翻并关掉跟随。
   */
  const schedulePendingReclaim = useCallback(() => {
    if (reclaimTimerRef.current !== 0) {
      window.clearTimeout(reclaimTimerRef.current);
    }
    reclaimTimerRef.current = window.setTimeout(() => {
      reclaimTimerRef.current = 0;
      const el = scrollContainerRef.current;
      if (!el || loadLockedRef.current) return;
      // 静置期间用户可能已滚离底部、或窗口已因新消息扩展：按实时几何重新判定再回收。
      if (
        !shouldReclaimOnBottom(
          el.scrollTop,
          el.clientHeight,
          el.scrollHeight,
          visibleCountRef.current,
          initialVisibleRef.current,
        )
      ) {
        return;
      }
      setVisibleCount(initialVisibleRef.current);
    }, CHAT_MESSAGE_LIST_RECLAIM_IDLE_MS);
  }, [scrollContainerRef]);

  useEffect(() => {
    const prevLength = prevRowsLengthRef.current;
    const delta = rows.length - prevLength;
    prevRowsLengthRef.current = rows.length;
    if (delta <= 0 || !slice.windowActive) return;
    // 尾部窗口已贴底展示时，新消息到达后扩展窗口以包含新行（每帧最多一次 setState）
    if (slice.hiddenRowCount === 0) {
      pendingTailExpandDeltaRef.current += delta;
      if (pendingTailExpandRafRef.current !== 0) return;
      pendingTailExpandRafRef.current = window.requestAnimationFrame(() => {
        pendingTailExpandRafRef.current = 0;
        const expandBy = pendingTailExpandDeltaRef.current;
        pendingTailExpandDeltaRef.current = 0;
        if (expandBy <= 0) return;
        setVisibleCount((current) =>
          // Math.max(current, ...) 防回缩：visibleCount 若已因定位豁免超过 cap，扩展时保持不缩。
          Math.max(current, Math.min(maxVisible, Math.min(rowsLengthRef.current, current + expandBy))),
        );
      });
    }
    return () => {
      if (pendingTailExpandRafRef.current !== 0) {
        window.cancelAnimationFrame(pendingTailExpandRafRef.current);
        pendingTailExpandRafRef.current = 0;
      }
    };
  }, [maxVisible, rows.length, slice.hiddenRowCount, slice.windowActive]);

  const loadMoreOlder = useCallback(() => {
    if (!slice.windowActive || slice.hiddenRowCount <= 0 || loadLockedRef.current) {
      return;
    }
    loadLockedRef.current = true;
    // 标记抑制下一次贴底回收：视口保持设置的 scrollTop 在大视口下可能贴底，
    // 不抑制则会把刚加载的更早消息立即收回。
    suppressReclaimRef.current = true;
    const sc = scrollContainerRef.current;
    const prevScrollHeight = sc?.scrollHeight ?? 0;
    const prevScrollTop = sc?.scrollTop ?? 0;

    // 用户主动上翻不能被自动尾窗预算截断；回到底部后仍按原策略回收 DOM。
    setVisibleCount((current) => nextChatMessageVisibleCount(current, rows.length, loadStep, Number.POSITIVE_INFINITY));

    // 清除上一次未完成的视口保持回调，防止叠加。
    if (loadMoreRafRef.current !== 0) window.cancelAnimationFrame(loadMoreRafRef.current);
    if (loadMoreUnlockTimerRef.current !== 0) window.clearTimeout(loadMoreUnlockTimerRef.current);
    loadMoreRafRef.current = window.requestAnimationFrame(() => {
      loadMoreRafRef.current = 0;
      if (loadMoreUnlockTimerRef.current !== 0) {
        window.clearTimeout(loadMoreUnlockTimerRef.current);
        loadMoreUnlockTimerRef.current = 0;
      }
      if (sc) {
        sc.scrollTop = prevScrollTop + (sc.scrollHeight - prevScrollHeight);
      }
      loadLockedRef.current = false;
    });
    // rAF 兜底：窗口不可见等场景 rAF 被暂停时，loadLockedRef 卡在 true 会让后续点击全被守卫
    // 静默拦截（「点击加载完全无反应」）。超时强制复位锁并取消 pending rAF（避免恢复后用陈旧的
    // prevScrollTop/Height 错乱视口）；rAF 正常执行时已清除本定时器，不会重复触发。
    loadMoreUnlockTimerRef.current = window.setTimeout(() => {
      loadMoreUnlockTimerRef.current = 0;
      if (loadMoreRafRef.current !== 0) {
        window.cancelAnimationFrame(loadMoreRafRef.current);
        loadMoreRafRef.current = 0;
      }
      loadLockedRef.current = false;
    }, 300);
  }, [loadStep, maxVisible, rows.length, scrollContainerRef, slice.hiddenRowCount, slice.windowActive]);

  useEffect(() => {
    // 内存仅有少量消息也可能是磁盘尾窗；有耗尽回调时仍监听顶部滚动，
    // 避免 rows ≤ 阈值时永远无法衔接更早历史（monitor 无回调时保持原行为）。
    if (slice.hiddenRowCount <= 0 && onWindowExhaustedRef.current === null) {
      return;
    }
    const sc = scrollContainerRef.current;
    if (!sc) return;

    let raf = 0;
    const onScroll = () => {
      if (raf !== 0) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        if (sc.scrollTop <= CHAT_MESSAGE_LIST_SCROLL_LOAD_PX) {
          if (slice.hiddenRowCount > 0) {
            loadMoreOlder();
          } else {
            // 内存窗口已耗尽：衔接磁盘全量重载，拉取更早落盘内容（统一触发点，避免与独立
            // scroll 监听器的 rAF 时序竞争导致「有时加载不了」）。
            onWindowExhaustedRef.current?.();
          }
        }
        // 贴底回收仅在窗口尚有隐藏行时执行（耗尽后无回收意义）。
        if (slice.hiddenRowCount > 0) {
          // 贴底回收：视口最新内容在 slice 尾部，回收顶部最旧行不影响可见区域，
          // 浏览器 clamp scrollTop 无跳动；读 ref 避免 hiddenRowCount 稳定时闭包陈旧。
          // loadMoreOlder 主动加载后视口保持可能把视口推到底部（大视口下），属「加载更早」
          // 而非「用户滚到底看最新」——抑制标志只在「本应回收」时消费并跳过，确保用在
          // loadMoreOlder 视口保持引起的那次 scroll，而非前置的不回收帧；之后用户主动贴底才回收。
          const reclaimable =
            !loadLockedRef.current &&
            shouldReclaimOnBottom(
              sc.scrollTop,
              sc.clientHeight,
              sc.scrollHeight,
              visibleCountRef.current,
              initialVisibleRef.current,
            );
          if (!reclaimable) {
            // 已滚离底部：撤销待执行回收，避免用户回到上方后窗口仍被收回。
            cancelPendingReclaim();
          } else if (suppressReclaimRef.current) {
            suppressReclaimRef.current = false;
            cancelPendingReclaim();
          } else {
            schedulePendingReclaim();
          }
        }
      });
    };

    sc.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      sc.removeEventListener("scroll", onScroll);
      if (raf !== 0) window.cancelAnimationFrame(raf);
      // 重订阅（hiddenRowCount 变化）或卸载时撤销待执行回收：定时器闭包按实时几何复判，
      // 但窗口语义可能已变，留着只会在新语义下打出一次意外回收。
      cancelPendingReclaim();
    };
  }, [
    cancelPendingReclaim,
    loadMoreOlder,
    schedulePendingReclaim,
    scrollContainerRef,
    slice.hiddenRowCount,
    slice.windowActive,
  ]);

  const ensureMessageVisible = useCallback(
    (messageId: string | number): boolean => {
      const rowIndex = findChatMessageRowIndexByMessageId(rows, messageId);
      if (rowIndex < 0) return false;
      const nextCount = visibleCountToIncludeRowIndex(rowIndex, rows.length, visibleCount);
      if (nextCount > visibleCount) {
        setVisibleCount(nextCount);
        return true;
      }
      return false;
    },
    [rows, visibleCount],
  );

  const pendingScrollMessageIdRef = useRef<string | null>(null);
  const [scrollGeneration, setScrollGeneration] = useState(0);

  const queueScrollToMessageId = useCallback((messageId: string | number) => {
    pendingScrollMessageIdRef.current = String(messageId);
    setScrollGeneration((n) => n + 1);
  }, []);

  return {
    ...slice,
    loadMoreOlder,
    ensureMessageVisible,
    queueScrollToMessageId,
    pendingScrollMessageIdRef,
    scrollGeneration,
  };
}

/** 在窗口扩展并完成布局后执行滚动 */
export function useChatMessageListPendingScroll(
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  pendingScrollMessageIdRef: RefObject<string | null>,
  scrollGeneration: number,
  onNavigate: (() => void) | undefined,
  scrollFn: (sc: HTMLDivElement, target: HTMLElement, behavior?: ScrollBehavior) => void,
) {
  useLayoutEffect(() => {
    const messageId = pendingScrollMessageIdRef.current;
    if (!messageId) return;
    pendingScrollMessageIdRef.current = null;
    const sc = scrollContainerRef.current;
    if (!sc) return;
    const target = sc.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (!(target instanceof HTMLElement)) return;
    onNavigate?.();
    scrollFn(sc, target, "smooth");
  }, [scrollGeneration, onNavigate, pendingScrollMessageIdRef, scrollContainerRef, scrollFn]);
}
