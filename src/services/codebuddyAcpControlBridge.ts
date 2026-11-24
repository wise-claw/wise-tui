/**
 * Bridge CodeBuddy ACP control events into notificationHub so PermissionDock can
 * render without a separate Modal stack.
 */
import { notificationHub } from "../notifications/hub";
import type { PermissionRequest } from "../types";
import {
  onCodebuddyAcpPermissionRequest,
  type CodebuddyAcpPermissionRequestPayload,
} from "./codebuddyAcp";

function mapPermission(payload: CodebuddyAcpPermissionRequestPayload): PermissionRequest {
  return {
    id: payload.requestId,
    tool: payload.toolName || "Tool",
    description: payload.description || "",
    controlSubtype: "permission",
  };
}

/** Start listening; returns a disposer. Safe to call once at app bootstrap. */
export async function startCodebuddyAcpControlBridge(): Promise<() => void> {
  const unsubs = await Promise.all([
    onCodebuddyAcpPermissionRequest((payload) => {
      const sid = payload.sessionId?.trim();
      if (!sid) return;
      notificationHub.setPermissionRequest(sid, mapPermission(payload));
    }),
  ]);
  return () => {
    for (const u of unsubs) u();
  };
}
