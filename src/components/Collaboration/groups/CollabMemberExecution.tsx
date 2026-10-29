import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, Spin } from "antd";
import { useClaudeSessionLiveSnapshot } from "../../../stores/claudeSessionsLiveStore";
import { ClaudeVirtualMessageList } from "../../ClaudeSessions/ClaudeVirtualMessageList";
import { UserMessagePreviewLinesContext } from "../../ClaudeSessions/UserMessageCollapsibleBody";
import "../../ClaudeSessions/index.css";

/** The actual runtime transcript stays inside the member container and subscribes to streaming updates. */
export function CollabMemberExecution({ sessionId, onReload }: { sessionId: string; onReload?: (sessionId: string) => void | Promise<void> }) {
  const session = useClaudeSessionLiveSnapshot(sessionId);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let disposed = false;
    following.current = true; setError("");
    if (onReload) {
      setLoading(true);
      void Promise.resolve().then(() => onReload(sessionId)).catch((reason) => {
        if (!disposed) setError(reason instanceof Error ? reason.message : String(reason));
      }).finally(() => { if (!disposed) setLoading(false); });
    }
    return () => { disposed = true; };
  }, [sessionId, onReload]);
  useLayoutEffect(() => {
    if (following.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [session?.messages, sessionId]);
  return <div ref={scrollRef} className="collab-group-messages collab-group-execution" role="log" aria-label="成员执行过程" data-execution-session={sessionId}
    onScroll={() => { const node = scrollRef.current; if (node) following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64; }}>
    {error && <div role="alert">{error}<Button type="link" size="small" onClick={() => { setError(""); void Promise.resolve(onReload?.(sessionId)).catch((reason) => setError(String(reason))); }}>重试加载</Button></div>}
    {session?.messages.length ? <UserMessagePreviewLinesContext.Provider value={1}><ClaudeVirtualMessageList session={session} scrollContainerRef={scrollRef} listVariant="chat" pinUserMessages={false} showListEndThinkingHint={session.status === "running" || session.status === "connecting"} /></UserMessagePreviewLinesContext.Provider> :
      <div className="collab-group-chat__empty">{loading || session?.status === "running" || session?.status === "connecting" ? <Spin size="small" /> : null}<p>{loading ? "正在加载执行记录…" : session?.status === "error" ? "本轮执行失败，暂无输出" : "等待成员执行输出"}</p><span>工具调用和回复会直接显示在这里</span></div>}
  </div>;
}
