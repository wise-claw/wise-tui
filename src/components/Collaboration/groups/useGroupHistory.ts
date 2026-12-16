import { useCallback, useEffect, useRef, useState } from "react";
import { formatCollabError, getCollabGroupHistory, mergeCollabGroupMessages, onCollabChanged } from "../../../services/collaboration";
import type { CollabGroupMessage } from "../../../types/collaboration";
import { startAdaptiveInterval } from "../../../utils/adaptivePoll";

// 最近一页包含可变的执行状态。只比较这一页，长正文直接比较，不序列化整个历史。
function matchesHistoryTail(current: CollabGroupMessage[], latest: CollabGroupMessage[]): boolean {
  const offset = current.length - latest.length;
  if (offset < 0) return false;
  return latest.every((row, index) => {
    const previous = current[offset + index]!;
    if (previous === row) return true;
    const keys = Object.keys(row) as (keyof CollabGroupMessage)[];
    return keys.length === Object.keys(previous).length && keys.every((key) => {
      const value = row[key];
      return value === previous[key] ||
        (Array.isArray(value) && JSON.stringify(value) === JSON.stringify(previous[key]));
    });
  });
}

/** Cursor pages are merged, refreshes are serialized, and old-group responses cannot replace a new chat. */
export function useGroupHistory(groupId: string | null, requirementId?: string) {
  const [state, setState] = useState<{ groupId: string | null; messages: CollabGroupMessage[]; loading: boolean; error: string | null; hasOlder: boolean }>(
    { groupId: null, messages: [], loading: false, error: null, hasOlder: false },
  );
  const reloadRef = useRef<() => Promise<void>>(async () => {});
  const olderRef = useRef<() => Promise<void>>(async () => {});
  const clearRef = useRef<() => void>(() => {});
  useEffect(() => {
    let disposed = false;
    let clearRevision = 0;
    let refreshing = false;
    let loadingOlder = false;
    let messages: CollabGroupMessage[] = [];
    let hasOlder = false;
    let unlisten: (() => void) | undefined;
    setState({ groupId, messages: [], loading: groupId != null, error: null, hasOlder: false });
    const publish = (error: string | null = null) => {
      if (disposed) return;
      const next = { groupId, messages, loading: refreshing || loadingOlder, error, hasOlder };
      setState((prev) => prev.groupId === groupId && prev.messages === next.messages &&
        prev.loading === next.loading && prev.error === error && prev.hasOlder === next.hasOlder ? prev : next);
    };
    const clear = () => {
      clearRevision += 1;
      messages = [];
      hasOlder = false;
      publish(null);
    };
    const refresh = async () => {
      if (!groupId || disposed || refreshing) return;
      refreshing = true;
      const revision = clearRevision;
      let error: string | null = null;
      try {
        const latest = await getCollabGroupHistory(groupId);
        if (disposed || revision !== clearRevision) return;
        if (!messages.length) {
          messages = latest.messages;
          hasOlder = latest.hasOlder;
        } else if (!latest.messages.length && !latest.hasOlder && !latest.hasNewer) {
          messages = [];
          hasOlder = false;
        } else {
          // 最新页与已加载历史重叠时，一次读取就能同时更新消息和执行徽标。
          let after = messages[messages.length - 1]!.sequence;
          if (latest.hasOlder && latest.oldest != null && latest.oldest > after) {
            // 突发消息超过一页。按游标补齐缺口，较晚读取的页保留最新执行状态。
            const pages: CollabGroupMessage[] = [];
            while (after < latest.oldest) {
              const page = await getCollabGroupHistory(groupId, { after, limit: 200 });
              if (disposed || revision !== clearRevision) return;
              pages.push(...page.messages);
              if (!page.hasNewer || page.newest == null || page.newest <= after) break;
              after = page.newest;
            }
            messages = mergeCollabGroupMessages(messages, [...latest.messages, ...pages]);
          } else if (!matchesHistoryTail(messages, latest.messages)) {
            messages = mergeCollabGroupMessages(messages, latest.messages);
          }
        }
      } catch (e) {
        if (revision === clearRevision) error = formatCollabError(e);
      } finally {
        refreshing = false;
        publish(error);
      }
    };
    const older = async () => {
      if (!groupId || disposed || loadingOlder || !messages.length || !hasOlder) return;
      const revision = clearRevision;
      loadingOlder = true;
      publish();
      let error: string | null = null;
      try {
        const page = await getCollabGroupHistory(groupId, { before: messages[0]!.sequence });
        if (disposed || revision !== clearRevision) return;
        messages = mergeCollabGroupMessages(messages, page.messages);
        hasOlder = page.hasOlder;
      } catch (e) {
        if (revision === clearRevision) error = formatCollabError(e);
      } finally {
        loadingOlder = false;
        publish(error);
      }
    };
    reloadRef.current = refresh; olderRef.current = older; clearRef.current = clear;
    if (!groupId) return;
    void refresh();
    void onCollabChanged((rid) => { if (rid == null || rid === requirementId) void refresh(); }).then((fn) => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});
    const stopPolling = startAdaptiveInterval(() => void refresh(), 5000, 30000);
    return () => { disposed = true; unlisten?.(); stopPolling(); };
  }, [groupId, requirementId]);
  const refresh = useCallback(() => reloadRef.current(), []);
  const loadOlder = useCallback(() => olderRef.current(), []);
  const clear = useCallback(() => clearRef.current(), []);
  return { ...state, messages: state.groupId === groupId ? state.messages : [], refresh, loadOlder, clear };
}
