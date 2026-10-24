import { invoke } from "@tauri-apps/api/core";

/** 无正文不等于执行失败：网络重连、后台流式延后时以宿主活跃轮次为准。 */
export async function confirmCodexStreamStall(
  sessionId: string,
  isCurrent: () => boolean,
  query: (sessionId: string) => Promise<string> = (id) =>
    invoke<string>("get_codex_rpc_runtime_status", { sessionId: id }),
): Promise<"stale" | "retry" | "error"> {
  if (!isCurrent()) return "stale";
  let status: string;
  try { status = await query(sessionId); }
  catch { return isCurrent() ? "retry" : "stale"; }
  if (!isCurrent()) return "stale";
  return status === "disconnected" || status === "ready" || status === "resident" ? "error" : "retry";
}
