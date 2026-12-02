import { useCallback, useEffect, useRef, useState } from "react";
import { formatCollabError, getCollabGroupHistory, mergeCollabGroupMessages, onCollabChanged } from "../../../services/collaboration";
import type { CollabGroupMessage } from "../../../types/collaboration";
import { startAdaptiveInterval } from "../../../utils/adaptivePoll";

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
    let refreshing = false;
    let loadingOlder = false;
    let messages: CollabGroupMessage[] = [];
    let hasOlder = false;
    let unlisten: (() => void) | undefined;
    setState({ groupId, messages: [], loading: groupId != null, error: null, hasOlder: false });
    const publish = (error: string | null = null) => {
      if (!disposed) setState({ groupId, messages, loading: refreshing || loadingOlder, error, hasOlder });
    };
    const clear = () => {
      messages = [];
      hasOlder = false;
      publish(null);
    };
    const refresh = async () => {
      if (!groupId || disposed || refreshing) return;
      refreshing = true;
      try {
        if (!messages.length) {
          const page = await getCollabGroupHistory(groupId);
          if (disposed) return;
          messages = page.messages; hasOlder = page.hasOlder;
        } else {
          // Fetch forward from the last seen sequence; a burst larger than one page must not leave a gap.
          let after = messages[messages.length - 1]!.sequence;
          while (!disposed) {
            const page = await getCollabGroupHistory(groupId, { after, limit: 200 });
            if (disposed) return;
            messages = mergeCollabGroupMessages(messages, page.messages);
            if (!page.hasNewer || page.newest == null || page.newest <= after) break;
            after = page.newest;
          }
          // Existing messages carry mutable execution badges, so refresh their current state too.
          const latest = await getCollabGroupHistory(groupId);
          if (disposed) return;
          if (latest.messages.length === 0 && !latest.hasOlder && !latest.hasNewer) {
            messages = [];
            hasOlder = false;
          } else {
            messages = mergeCollabGroupMessages(messages, latest.messages);
          }
        }
        publish();
      } catch (e) { publish(formatCollabError(e)); }
      finally { refreshing = false; if (!disposed) setState((s) => s.groupId === groupId ? { ...s, loading: loadingOlder } : s); }
    };
    const older = async () => {
      if (!groupId || disposed || loadingOlder || !messages.length || !hasOlder) return;
      loadingOlder = true; publish();
      try {
        const page = await getCollabGroupHistory(groupId, { before: messages[0]!.sequence });
        if (disposed) return;
        messages = mergeCollabGroupMessages(messages, page.messages);
        hasOlder = page.hasOlder;
        publish();
      } catch (e) { publish(formatCollabError(e)); }
      finally { loadingOlder = false; if (!disposed) setState((s) => s.groupId === groupId ? { ...s, loading: refreshing } : s); }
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
