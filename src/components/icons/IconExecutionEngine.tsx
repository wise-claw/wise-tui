import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { IconClaudeCodeMascot } from "./IconClaudeCodeMascot";

export function IconExecutionEngine({ engine }: { engine: SessionExecutionEngine }) {
  if (engine === "claude") return <IconClaudeCodeMascot />;
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {engine === "codex" || engine === "codex-rpc" ? <>
        <path d="m12 2 10 5-10 5L2 7Z" />
        <path d="m2 12 10 5 10-5M2 17l10 5 10-5" />
      </> : engine === "cursor" ? <path d="m5 3 15 9-7 2-3 7Z" />
        : engine === "gemini" ? <path d="M12 2c1 6 4 9 10 10-6 1-9 4-10 10-1-6-4-9-10-10 6-1 9-4 10-10Z" />
          : engine === "opencode" ? <><path d="m8 5-6 7 6 7m8-14 6 7-6 7m-3-15-2 18" /></>
            : engine === "qoder" ? <><circle cx="11" cy="11" r="8" /><path d="m14 14 7 7" /></>
              : engine === "codebuddy" ? <><rect x="4" y="5" width="16" height="14" rx="4" /><path d="M9 11h.01M15 11h.01M9.5 15c1.5 1 3.5 1 5 0" /></>
                : <><path d="M3 10c5 0 6 4 10 4s5-3 8-3c0 6-4 10-9 10s-9-4-9-11Z" /><path d="M15 14V7l5-4v8" /></>}
    </svg>
  );
}
