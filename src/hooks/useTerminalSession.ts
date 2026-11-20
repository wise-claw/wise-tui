// @refresh reset
import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { Repository } from "../types";
import type {
  TerminalAttachResponse,
  TerminalSurfaceSnapshot,
} from "../types/terminal";
import {
  subscribeTerminalExit,
  subscribeTerminalOutput,
} from "../services/events";
import {
  attachTerminalSession,
  closeTerminalSession,
  openTerminalSession,
  resizeTerminalSession,
  writeTerminalSession,
} from "../services/terminal";
import {
  getTerminalThemeState,
  subscribeTerminalTheme,
} from "../stores/terminalThemeStore";
import { shouldIgnoreTerminalError } from "../utils/terminalErrors";
import { waitForTerminalContainerStableLayout } from "../utils/terminalTheme";
import {
  readTerminalXtermTheme,
  TERMINAL_FONT_FAMILY,
  TERMINAL_FONT_SIZE,
  TERMINAL_LINE_HEIGHT,
} from "../utils/terminalXtermTheme";

export type TerminalStatus = "idle" | "connecting" | "ready" | "error";

export type TerminalSessionState = {
  status: TerminalStatus;
  message: string;
  /** xterm 宿主节点；终端 DOM 由 xterm 注入，并随 dispose 一起移除。 */
  containerRef: RefObject<HTMLDivElement | null>;
  focusInput: () => void;
  cleanupTerminalSession: (workspaceId: string, terminalId: string) => void;
};

interface UseTerminalSessionOptions {
  /** PTY 命名空间，须与 `useTerminalContext({ workspaceId })` / `writeTerminalSession` 一致。 */
  workspaceId: string;
  activeRepository: Repository | null;
  activeTerminalId: string | null;
  isVisible: boolean;
  focusRequestVersion: number;
  surfaceSnapshot?: TerminalSurfaceSnapshot | null;
  onSurfaceSnapshot?: (snapshot: TerminalSurfaceSnapshot) => void;
  /** 卸载 UI 时是否结束后端 PTY；tab 切换时应为 false。 */
  closeOnUnmount?: boolean;
  onSessionExit?: (workspaceId: string, terminalId: string) => void;
  /** 终端选区写入剪贴板成功时回调（用于 toast）。 */
  onCopySuccess?: () => void;
}

const TERMINAL_RESIZE_DEBOUNCE_MS = 100;
const MAX_CONTAINER_WAIT_FRAMES = 120;
/** 与后端 alacritty `scrolling_history` 对齐，避免长会话回滚缓冲吃满内存。 */
const TERMINAL_SCROLLBACK = 2_000;

export function useTerminalSession({
  workspaceId,
  activeRepository,
  activeTerminalId,
  isVisible,
  focusRequestVersion,
  surfaceSnapshot,
  onSurfaceSnapshot,
  closeOnUnmount = false,
  onSessionExit,
  onCopySuccess,
}: UseTerminalSessionOptions): TerminalSessionState {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const [status, setStatus] = useState<TerminalStatus>("idle");
  const [message, setMessage] = useState("");

  const onSessionExitRef = useRef(onSessionExit);
  useEffect(() => {
    onSessionExitRef.current = onSessionExit;
  }, [onSessionExit]);

  const onSurfaceSnapshotRef = useRef(onSurfaceSnapshot);
  useEffect(() => {
    onSurfaceSnapshotRef.current = onSurfaceSnapshot;
  }, [onSurfaceSnapshot]);

  const onCopySuccessRef = useRef(onCopySuccess);
  useEffect(() => {
    onCopySuccessRef.current = onCopySuccess;
  }, [onCopySuccess]);

  const focusInput = useCallback(() => {
    // 父级 inert / is-hidden 时 focus 静默失败，无需额外的可聚焦状态机。
    termRef.current?.focus();
  }, []);

  const cleanupTerminalSession = useCallback(
    (sessionWorkspaceId: string, terminalId: string) => {
      void closeTerminalSession(sessionWorkspaceId, terminalId).catch(
        (error) => {
          if (!shouldIgnoreTerminalError(error)) {
            console.warn("close terminal session failed", error);
          }
        },
      );
    },
    [],
  );

  const cwd = activeRepository?.path ?? null;
  const initialSizeRef = useRef(
    surfaceSnapshot?.cols && surfaceSnapshot?.rows
      ? { cols: surfaceSnapshot.cols, rows: surfaceSnapshot.rows }
      : undefined,
  );

  useEffect(() => {
    initialSizeRef.current =
      surfaceSnapshot?.cols && surfaceSnapshot?.rows
        ? { cols: surfaceSnapshot.cols, rows: surfaceSnapshot.rows }
        : undefined;
  }, [activeTerminalId, surfaceSnapshot]);

  useEffect(() => {
    if (focusRequestVersion <= 0) return;
    focusInput();
  }, [focusRequestVersion, focusInput]);

  useEffect(() => {
    if (!workspaceId || !activeTerminalId || !cwd || !isVisible) {
      return;
    }

    let cancelled = false;
    let cleanup: (() => void) | undefined;
    let containerWaitRaf: number | null = null;
    let containerWaitFrames = 0;

    const startSession = () => {
      const container = containerRef.current;
      if (!container) {
        if (containerWaitFrames >= MAX_CONTAINER_WAIT_FRAMES) return;
        containerWaitFrames += 1;
        containerWaitRaf = requestAnimationFrame(() => {
          if (!cancelled) startSession();
        });
        return;
      }

      const terminalId = activeTerminalId;
      let sessionEnded = false;
      let sessionReady = false;
      let disposed = false;

      const term = new Terminal({
        allowProposedApi: true,
        cols: initialSizeRef.current?.cols ?? 80,
        rows: initialSizeRef.current?.rows ?? 24,
        scrollback: TERMINAL_SCROLLBACK,
        fontFamily: TERMINAL_FONT_FAMILY,
        fontSize: TERMINAL_FONT_SIZE,
        lineHeight: TERMINAL_LINE_HEIGHT,
        cursorBlink: true,
        cursorStyle: "block",
        // macOS 上把 Option 当 Meta，shell 与 vim 的 alt 组合键才可用。
        macOptionIsMeta: true,
        rightClickSelectsWord: true,
        theme: readTerminalXtermTheme(container, getTerminalThemeState().dark),
      });
      termRef.current = term;

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      // CJK 宽字符按 Unicode 11 宽度表处理，避免中文与 TUI 边框错位。
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = "11";
      term.loadAddon(new WebLinksAddon());

      let resizeDebounceTimer: number | null = null;
      let lastSentSize: { cols: number; rows: number } | null = null;
      let replayCursor = 0;
      let replayApplied = false;
      const pendingChunks: { data: string; cursor: number | null }[] = [];

      const persistSnapshot = () => {
        onSurfaceSnapshotRef.current?.({
          cols: term.cols,
          rows: term.rows,
          cursor: replayCursor,
        });
      };

      const sendResize = (cols: number, rows: number) => {
        if (!sessionReady || sessionEnded || cancelled) return;
        if (lastSentSize?.cols === cols && lastSentSize?.rows === rows) return;
        lastSentSize = { cols, rows };
        void resizeTerminalSession(workspaceId, terminalId, cols, rows).catch(
          (error) => {
            if (!shouldIgnoreTerminalError(error)) {
              console.warn("resize terminal session failed", error);
            }
          },
        );
        persistSnapshot();
      };

      const fit = () => {
        if (cancelled || sessionEnded || disposed) return;
        const liveContainer = containerRef.current;
        if (!liveContainer) return;
        // 中栏 tab 隐藏或布局未就绪时尺寸会归零；勿把 PTY 缩成 1×1，否则切回像内容被清空。
        if (liveContainer.clientWidth < 8 || liveContainer.clientHeight < 8) {
          return;
        }
        try {
          fitAddon.fit();
        } catch (error) {
          console.warn("fit terminal failed", error);
        }
      };

      const writeData = (data: string) => {
        if (sessionEnded || !data) return;
        void writeTerminalSession(workspaceId, terminalId, data).catch(
          (error) => {
            if (shouldIgnoreTerminalError(error)) {
              sessionEnded = true;
              return;
            }
            console.warn("write terminal session failed", error);
            setStatus((prev) => (prev === "ready" ? "error" : prev));
            setMessage(
              error instanceof Error ? error.message : "终端写入失败",
            );
          },
        );
      };

      // replay 与实时流必须按后端 cursor 去重，否则重放段会显示两遍。后端每个 chunk
      // 在 manager 锁内整体追加后才发事件，因此不存在部分重叠，比较 cursor 即可。
      // 高频 PTY 输出按帧合批写入 xterm，避免单帧内多次同步解析与重绘。
      const liveWriteQueue: string[] = [];
      let liveWriteRaf: number | null = null;
      const flushLiveWrites = () => {
        liveWriteRaf = null;
        if (disposed || cancelled || liveWriteQueue.length === 0) {
          liveWriteQueue.length = 0;
          return;
        }
        const batch = liveWriteQueue.length === 1 ? liveWriteQueue[0]! : liveWriteQueue.join("");
        liveWriteQueue.length = 0;
        term.write(batch);
      };

      const writeLive = (data: string, cursor: number | null) => {
        if (sessionEnded) return;
        if (cursor !== null && cursor <= replayCursor) return;
        if (typeof requestAnimationFrame !== "function") {
          term.write(data);
          return;
        }
        liveWriteQueue.push(data);
        if (liveWriteRaf === null) {
          liveWriteRaf = requestAnimationFrame(flushLiveWrites);
        }
      };

      const outputUnsub = subscribeTerminalOutput((event) => {
        if (
          event.workspaceId !== workspaceId ||
          event.terminalId !== terminalId
        ) {
          return;
        }
        if (!event.data) return;
        if (!replayApplied) {
          pendingChunks.push({ data: event.data, cursor: event.cursor });
          return;
        }
        writeLive(event.data, event.cursor);
      });

      const exitUnsub = subscribeTerminalExit((event) => {
        if (
          event.workspaceId !== workspaceId ||
          event.terminalId !== terminalId
        ) {
          return;
        }
        if (liveWriteRaf !== null) {
          cancelAnimationFrame(liveWriteRaf);
          liveWriteRaf = null;
        }
        flushLiveWrites();
        sessionEnded = true;
        onSessionExitRef.current?.(workspaceId, terminalId);
      });

      term.onData(writeData);
      term.onResize(({ cols, rows }) => sendResize(cols, rows));

      const copySelection = () => {
        if (!term.hasSelection()) return;
        const text = term.getSelection();
        if (!text) return;
        void navigator.clipboard
          .writeText(text)
          .then(() => onCopySuccessRef.current?.())
          .catch((error) => {
            console.warn("copy terminal selection failed", error);
          });
      };

      // xterm 未绑定 Shift+PageUp/PageDown 与 Cmd+A，这里补齐既有交互。
      // 复制/粘贴/IME/拖选由 xterm 自身处理。
      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== "keydown") return true;
        if (
          event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          (event.key === "PageUp" || event.key === "PageDown")
        ) {
          const page = Math.max(1, term.rows - 1);
          // xterm scrollLines 正数向新、负数向旧。
          term.scrollLines(event.key === "PageUp" ? -page : page);
          return false;
        }
        if (
          event.key === "a" &&
          !event.altKey &&
          (event.metaKey || (event.ctrlKey && event.shiftKey))
        ) {
          term.selectAll();
          copySelection();
          return false;
        }
        return true;
      });

      const onCopy = () => {
        if (term.hasSelection()) onCopySuccessRef.current?.();
      };
      container.addEventListener("copy", onCopy);

      const resizeObserver = new ResizeObserver(() => {
        if (resizeDebounceTimer !== null) {
          window.clearTimeout(resizeDebounceTimer);
        }
        resizeDebounceTimer = window.setTimeout(() => {
          resizeDebounceTimer = null;
          fit();
        }, TERMINAL_RESIZE_DEBOUNCE_MS);
      });

      let paintedDark = getTerminalThemeState().dark;
      let themeFrame: number | null = null;
      const paintTheme = () => {
        themeFrame = null;
        if (disposed || cancelled) return;
        const { dark } = getTerminalThemeState();
        paintedDark = dark;
        term.options.theme = readTerminalXtermTheme(containerRef.current, dark);
      };
      const themeUnsub = subscribeTerminalTheme(() => {
        if (disposed || getTerminalThemeState().dark === paintedDark) return;
        // store 可能在 React 提交 data-terminal-theme 之前就 emit（setState updater 内同步调用），
        // 此刻读 --terminal-* 会拿到上一套主题的前后景色。等一帧让 DOM 落地再读。
        if (themeFrame === null) {
          themeFrame = requestAnimationFrame(paintTheme);
        }
      });

      const applyReplay = (attach: TerminalAttachResponse) => {
        replayCursor = attach.cursor;
        if (attach.replay) term.write(attach.replay);
        replayApplied = true;
        for (const chunk of pendingChunks) {
          writeLive(chunk.data, chunk.cursor);
        }
        pendingChunks.length = 0;
        persistSnapshot();
      };

      const finalizeReady = () => {
        if (cancelled) return;
        sessionReady = true;
        setStatus("ready");
        setMessage("");
        fit();
        // bootstrap 里的 fit 早于 attach，那时 sessionReady 还是 false，onResize 被丢弃。
        // 就绪后补发一次当前尺寸，否则 PTY 会一直停在初始 80×24，输出换行与画面错位。
        sendResize(term.cols, term.rows);
        requestAnimationFrame(() => {
          if (!cancelled && !sessionEnded) focusInput();
        });
      };

      // Register teardown before the first IPC await: unmount/visibility changes
      // can happen while attach/open is pending and must release DOM listeners now.
      cleanup = () => {
        if (disposed) return;
        disposed = true;
        cancelled = true;
        if (resizeDebounceTimer !== null) {
          window.clearTimeout(resizeDebounceTimer);
        }
        if (themeFrame !== null) {
          cancelAnimationFrame(themeFrame);
          themeFrame = null;
        }
        if (liveWriteRaf !== null) {
          cancelAnimationFrame(liveWriteRaf);
          liveWriteRaf = null;
        }
        liveWriteQueue.length = 0;
        resizeObserver.disconnect();
        themeUnsub();
        container.removeEventListener("copy", onCopy);
        outputUnsub();
        exitUnsub();
        persistSnapshot();
        termRef.current = null;
        // dispose 一并释放 xterm 自身的 DOM、渲染器与 onData/onResize 等监听。
        term.dispose();
        if (closeOnUnmount) {
          cleanupTerminalSession(workspaceId, terminalId);
        }
      };

      const bootstrap = async () => {
        setStatus("connecting");
        setMessage("正在连接终端…");
        await waitForTerminalContainerStableLayout(container);
        if (cancelled) return;

        if (typeof document !== "undefined" && document.fonts) {
          await document.fonts.ready;
        }
        if (cancelled) return;

        term.open(container);
        resizeObserver.observe(container);
        fit();

        try {
          const attach = await attachTerminalSession(workspaceId, terminalId, 0);
          if (cancelled) return;
          applyReplay(attach);
          finalizeReady();
        } catch (error) {
          if (cancelled) return;
          const errMessage =
            error instanceof Error ? error.message : String(error);
          const missing = errMessage
            .toLowerCase()
            .includes("terminal session not found");
          if (!missing && !shouldIgnoreTerminalError(error)) {
            setStatus("error");
            setMessage(errMessage || "终端连接失败");
            return;
          }
          const { cols, rows } = term;
          try {
            await openTerminalSession(workspaceId, terminalId, cols, rows, cwd, {
              source: "user",
            });
            if (cancelled) {
              if (closeOnUnmount) {
                cleanupTerminalSession(workspaceId, terminalId);
              }
              return;
            }
            lastSentSize = { cols, rows };
            try {
              const attach = await attachTerminalSession(
                workspaceId,
                terminalId,
                0,
              );
              if (!cancelled) applyReplay(attach);
            } catch {
              // 首段输出可等 terminal-output 事件
            }
            finalizeReady();
          } catch (openError) {
            if (cancelled) return;
            if (!shouldIgnoreTerminalError(openError)) {
              console.warn("open terminal session failed", openError);
            }
            setStatus("error");
            setMessage(
              openError instanceof Error
                ? openError.message
                : "终端启动失败",
            );
          }
        }
      };

      void bootstrap().catch((error) => {
        const wasCancelled = cancelled;
        cleanup?.();
        if (!wasCancelled) {
          setStatus("error");
          setMessage(error instanceof Error ? error.message : "终端连接失败");
        }
      });
    };

    startSession();

    return () => {
      cancelled = true;
      if (containerWaitRaf !== null) {
        cancelAnimationFrame(containerWaitRaf);
      }
      cleanup?.();
    };
  }, [
    workspaceId,
    cwd,
    activeTerminalId,
    isVisible,
    cleanupTerminalSession,
    closeOnUnmount,
    focusInput,
  ]);

  return {
    status,
    message,
    containerRef,
    focusInput,
    cleanupTerminalSession,
  };
}