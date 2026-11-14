import { Empty, Spin } from "antd";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { subscribeTerminalOutput } from "../../services/events";
import { attachTerminalSession } from "../../services/terminal";
import {
  getTerminalThemeState,
  subscribeTerminalTheme,
} from "../../stores/terminalThemeStore";
import {
  readTerminalXtermTheme,
  TERMINAL_FONT_FAMILY,
  TERMINAL_FONT_SIZE,
  TERMINAL_LINE_HEIGHT,
} from "../../utils/terminalXtermTheme";
import {
  normalizeBackgroundScriptOutputText,
  resolveBackgroundScriptDisplayText,
} from "../../utils/backgroundScriptOutput";
import { shouldIgnoreTerminalError } from "../../utils/terminalErrors";
import "@xterm/xterm/css/xterm.css";

export interface BackgroundScriptTerminalViewProps {
  workspaceId: string;
  terminalId: string;
  /** attach 失败或进程已退出时展示的 terminal-output 累积文本 */
  fallbackOutput?: string;
}

/**
 * 运行面板详情：只读附着已有后台 PTY，展示 assistant-script / workflow-code 终端输出。
 * 进程退出后 session 会从后端移除，此时 fallback 到 dispatch store 捕获的 terminal-output。
 */
export const BackgroundScriptTerminalView = memo(function BackgroundScriptTerminalView({
  workspaceId,
  terminalId,
  fallbackOutput = "",
}: BackgroundScriptTerminalViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<"loading" | "terminal" | "text">("loading");
  const [liveText, setLiveText] = useState("");

  const normalizedFallback = useMemo(
    () => normalizeBackgroundScriptOutputText(fallbackOutput),
    [fallbackOutput],
  );
  // 脚本运行期间 fallbackOutput 每个 chunk 都在增长。它只能作为兜底文本读取，
  // 不能进 attach effect 的依赖，否则每段输出都会销毁并重建 xterm、重发一次 attach。
  const fallbackRef = useRef(normalizedFallback);
  useEffect(() => {
    fallbackRef.current = normalizedFallback;
  }, [normalizedFallback]);

  useEffect(() => {
    setLiveText("");
    setStatus("loading");

    const host = hostRef.current;
    const wid = workspaceId.trim();
    const tid = terminalId.trim();
    if (!wid || !tid) {
      setStatus("text");
      return;
    }

    let cancelled = false;
    let term: Terminal | null = null;
    let fitAddon: FitAddon | null = null;
    let resizeObserver: ResizeObserver | undefined;
    let themeUnsub: (() => void) | undefined;
    let replayCursor = 0;
    let mode: "pending" | "terminal" | "text" = "pending";
    const pending: { data: string; cursor: number | null }[] = [];
    const textChunks: string[] = [];

    const showTextFallback = () => {
      if (cancelled) return;
      setLiveText(
        resolveBackgroundScriptDisplayText(textChunks, fallbackRef.current),
      );
      setStatus("text");
    };

    // 先订阅再 attach：期间到达的 chunk 先排队，attach 成功后按 cursor 去重补写。
    const outputUnsub = subscribeTerminalOutput((event) => {
      if (event.workspaceId !== wid || event.terminalId !== tid) return;
      if (!event.data) return;
      if (mode === "pending") {
        pending.push({ data: event.data, cursor: event.cursor });
        return;
      }
      if (mode === "terminal") {
        if (term && (event.cursor === null || event.cursor > replayCursor)) {
          term.write(event.data);
        }
        return;
      }
      textChunks.push(event.data);
      showTextFallback();
    });

    const fit = () => {
      if (cancelled || !fitAddon || !host) return;
      if (host.clientWidth < 8 || host.clientHeight < 8) return;
      try {
        fitAddon.fit();
      } catch {
        // 布局未就绪时 fit 可能抛错，等下一次 ResizeObserver 回调。
      }
    };

    void (async () => {
      try {
        const attach = await attachTerminalSession(wid, tid, 0);
        if (cancelled) return;
        if (!host) {
          mode = "text";
          for (const chunk of pending) textChunks.push(chunk.data);
          pending.length = 0;
          showTextFallback();
          return;
        }

        const instance = new Terminal({
          allowProposedApi: true,
          disableStdin: true,
          cursorBlink: false,
          scrollback: 2_000,
          fontFamily: TERMINAL_FONT_FAMILY,
          fontSize: TERMINAL_FONT_SIZE,
          lineHeight: TERMINAL_LINE_HEIGHT,
          theme: readTerminalXtermTheme(host, getTerminalThemeState().dark),
        });
        term = instance;
        fitAddon = new FitAddon();
        instance.loadAddon(fitAddon);
        instance.loadAddon(new Unicode11Addon());
        instance.unicode.activeVersion = "11";
        instance.open(host);

        mode = "terminal";
        replayCursor = attach.cursor;
        if (attach.replay) instance.write(attach.replay);
        for (const chunk of pending) {
          if (chunk.cursor === null || chunk.cursor > replayCursor) {
            instance.write(chunk.data);
          }
        }
        pending.length = 0;
        setStatus("terminal");
        fit();

        themeUnsub = subscribeTerminalTheme(() => {
          if (cancelled || !term) return;
          term.options.theme = readTerminalXtermTheme(
            hostRef.current,
            getTerminalThemeState().dark,
          );
        });

        resizeObserver = new ResizeObserver(fit);
        resizeObserver.observe(host);
      } catch (error) {
        if (cancelled) return;
        if (!shouldIgnoreTerminalError(error)) {
          console.warn("attach background script terminal failed", error);
        }
        mode = "text";
        for (const chunk of pending) textChunks.push(chunk.data);
        pending.length = 0;
        showTextFallback();
      }
    })();

    return () => {
      cancelled = true;
      outputUnsub();
      themeUnsub?.();
      resizeObserver?.disconnect();
      term?.dispose();
      term = null;
      fitAddon = null;
    };
  }, [terminalId, workspaceId]);

  const displayText = liveText || normalizedFallback;

  return (
    <div className="app-monitor-panel__background-script-terminal">
      <div className="app-monitor-panel__background-script-terminal-viewport">
        {/* 宿主始终渲染，xterm 才有确定尺寸可测量；文本兜底以覆盖层展示。 */}
        <div
          ref={hostRef}
          className="app-monitor-panel__background-script-terminal-xterm"
        />
        {status === "loading" ? (
          <div className="app-monitor-panel__background-script-terminal-loading" aria-busy="true">
            <Spin size="small" />
            <span>连接终端输出…</span>
          </div>
        ) : null}
        {status === "text" ? (
          displayText ? (
            <pre className="app-monitor-panel__background-script-terminal-text">{displayText}</pre>
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无脚本输出" />
          )
        ) : null}
      </div>
    </div>
  );
});