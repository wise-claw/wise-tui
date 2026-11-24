import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface CodebuddyAcpPermissionRequestPayload {
  sessionId: string;
  requestId: string;
  toolName: string;
  description: string;
  options?: unknown;
  raw?: unknown;
}

export async function executeCodebuddyAcp(input: {
  projectPath: string;
  prompt: string;
  model?: string;
  invocationKey?: string;
  tabSessionId?: string;
  codebuddySessionId?: string | null;
  mode?: string;
  /** Defaults to true on the Rust side. */
  autoApprovePermissions?: boolean;
}): Promise<void> {
  // Tauri 2 matches invoke keys to Rust arg names: `params: ExecuteCodebuddyAcpParams`.
  await invoke("execute_codebuddy_acp", {
    params: {
      prompt: input.prompt,
      projectPath: input.projectPath,
      model: input.model,
      invocationKey: input.invocationKey,
      tabSessionId: input.tabSessionId,
      codebuddySessionId: input.codebuddySessionId?.trim() || null,
      mode: input.mode,
      autoApprovePermissions: input.autoApprovePermissions,
    },
  });
}

export async function interruptCodebuddyAcp(sessionId: string): Promise<void> {
  await invoke("interrupt_codebuddy_acp", {
    params: { sessionId },
  });
}

export async function shutdownCodebuddyAcp(sessionId: string): Promise<void> {
  await invoke("shutdown_codebuddy_acp", {
    params: { sessionId },
  });
}

export async function respondCodebuddyAcpPermission(
  sessionId: string,
  requestId: string,
  decision: "allow-once" | "allow-always" | "reject-once" | "cancelled" | string,
): Promise<void> {
  await invoke("respond_codebuddy_acp_permission", {
    params: {
      sessionId,
      requestId,
      decision,
    },
  });
}

export function onCodebuddyAcpPermissionRequest(
  callback: (payload: CodebuddyAcpPermissionRequestPayload) => void,
): Promise<UnlistenFn> {
  return listen<CodebuddyAcpPermissionRequestPayload>(
    "codebuddy-acp:permission-request",
    (event) => {
      callback(event.payload);
    },
  );
}
