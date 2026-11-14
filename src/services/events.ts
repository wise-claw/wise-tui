import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { TerminalFrame } from "../types/terminal";
import { safeUnlisten } from "../utils/safeTauriUnlisten";

// ── Event Hub ──

type EventHubOptions = {
  onError?: (error: unknown) => void;
};

function createEventHub<T>(event: string) {
  const listeners = new Set<(data: T) => void>();
  let unlisten: UnlistenFn | null = null;
  let setupPromise: Promise<void> | null = null;
  // listen 是异步的：订阅者可能在它落地前就退订，紧接着又重新订阅（切 tab / 重挂载）。
  // 不作废旧的那次注册，它 resolve 后会覆盖 unlisten 句柄，留下一个永远收不回的重复监听，
  // 同一段 PTY 输出被派发两遍——xterm 下表现为重影和重复的终端查询应答。
  let epoch = 0;

  async function setup(onError?: (error: unknown) => void) {
    if (setupPromise) return setupPromise;
    const setupEpoch = epoch;
    setupPromise = (async () => {
      try {
        const nextUnlisten = await listen<T>(event, ({ payload }) => {
          for (const fn of listeners) {
            try {
              fn(payload);
            } catch {
              // ignore individual listener errors
            }
          }
        });
        if (setupEpoch !== epoch) {
          safeUnlisten(nextUnlisten);
          return;
        }
        unlisten = nextUnlisten;
      } catch (error) {
        onError?.(error);
      }
    })();
    return setupPromise;
  }

  function teardownIfIdle(): void {
    if (listeners.size > 0) return;
    epoch += 1;
    safeUnlisten(unlisten);
    unlisten = null;
    setupPromise = null;
  }

  return {
    subscribe(
      onEvent: (data: T) => void,
      options: EventHubOptions = {},
    ): () => void {
      listeners.add(onEvent);
      void setup(options.onError);
      return () => {
        listeners.delete(onEvent);
        teardownIfIdle();
      };
    },
    /** 等待底层 `listen` 挂好；订阅后、触发事件前应 await，避免错过瞬时 exit。 */
    ensureReady(onError?: (error: unknown) => void): Promise<void> {
      return setup(onError);
    },
    teardown(): void {
      epoch += 1;
      safeUnlisten(unlisten);
      unlisten = null;
      setupPromise = null;
      listeners.clear();
    },
  };
}

// ── Terminal Events ──

export type TerminalOutputEvent = {
  workspaceId: string;
  terminalId: string;
  data: string;
  /**
   * 本 chunk 追加后的后端流位置（字节累计）。与 `terminal_attach` 返回的 cursor
   * 同一坐标系，消费者据此判断 chunk 是否已被 replay 覆盖，避免重放段显示两遍。
   * 会话已被 close 摘掉时为 null，此时无从比较，按新内容处理。
   */
  cursor: number | null;
};

export type TerminalExitEvent = {
  workspaceId: string;
  terminalId: string;
  exitCode: number;
  /** 后端 reader 线程异常退出时填上错误描述；正常 EOF 时为 null/undefined。 */
  reason?: string | null;
};

export type TerminalCreatedEvent = {
  workspaceId: string;
  terminalId: string;
  title: string;
  source: "user" | "agent";
  cwd: string;
  cols: number;
  rows: number;
  cursor: number;
};

export type TerminalFrameEvent = {
  workspaceId: string;
  terminalId: string;
  frame: TerminalFrame;
};

const terminalOutputHub = createEventHub<TerminalOutputEvent>("terminal-output");
const terminalExitHub = createEventHub<TerminalExitEvent>("terminal-exit");
const terminalCreatedHub =
  createEventHub<TerminalCreatedEvent>("terminal-created");
const terminalFrameHub = createEventHub<TerminalFrameEvent>("terminal-frame");

export type ChromeDevtoolsIssueEvent = {
  sessionId: string;
  kind: string;
  message: string;
  url?: string | null;
  method?: string | null;
  status?: number | null;
};

const chromeDevtoolsIssueHub =
  createEventHub<ChromeDevtoolsIssueEvent>("chrome-devtools-issue");

export type ChromeSelectionRequirementEventPayload = {
  text: string;
  pageUrl: string;
  pageTitle: string;
  images: Array<{
    alt: string;
    path?: string;
    url?: string;
  }>;
};

const chromeSelectionRequirementHub = createEventHub<ChromeSelectionRequirementEventPayload>(
  "wise-chrome-requirement",
);

export function subscribeTerminalOutput(
  onEvent: (event: TerminalOutputEvent) => void,
  options?: EventHubOptions,
): () => void {
  return terminalOutputHub.subscribe(onEvent, options);
}

export function subscribeTerminalExit(
  onEvent: (event: TerminalExitEvent) => void,
  options?: EventHubOptions,
): () => void {
  return terminalExitHub.subscribe(onEvent, options);
}

/** 工作流代码节点等：先 await 再 spawn，避免短命令 exit 早于 listen 挂载。 */
export async function ensureTerminalOutputAndExitReady(
  onError?: (error: unknown) => void,
): Promise<void> {
  await Promise.all([
    terminalOutputHub.ensureReady(onError),
    terminalExitHub.ensureReady(onError),
  ]);
}

export function subscribeTerminalCreated(
  onEvent: (event: TerminalCreatedEvent) => void,
  options?: EventHubOptions,
): () => void {
  return terminalCreatedHub.subscribe(onEvent, options);
}

export function subscribeTerminalFrame(
  onEvent: (event: TerminalFrameEvent) => void,
  options?: EventHubOptions,
): () => void {
  return terminalFrameHub.subscribe(onEvent, options);
}

export function subscribeChromeDevtoolsIssue(
  onEvent: (event: ChromeDevtoolsIssueEvent) => void,
  options?: EventHubOptions,
): () => void {
  return chromeDevtoolsIssueHub.subscribe(onEvent, options);
}

export function subscribeChromeSelectionRequirement(
  onEvent: (event: ChromeSelectionRequirementEventPayload) => void,
  options?: EventHubOptions,
): () => void {
  return chromeSelectionRequirementHub.subscribe(onEvent, options);
}
