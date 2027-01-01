import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import type { ClaudeSession, MessagePart, TextPart, ToolUsePart, ReasoningPart } from "../../types";
import { formatSessionTurnElapsed } from "../../utils/sessionTurnTiming";
import { useSecondTickNow } from "../../stores/secondTickStore";
import { isRenderableMessagePart } from "../../utils/claudeChatMessageDisplay";
import {
  chatAssistantTextPartClassNames,
  looksLikeStructuredMarkdownSummary,
  cliToolOutputForExpandedBody,
} from "../../utils/assistantOrphanMarkdown";
import {
  countAssistantTextParagraphs,
  joinAssistantTextPartBodies,
} from "../../utils/assistantTextParts";
import { isSkillToolPart, skillToolDisplayName } from "../../utils/skillToolPart";
import { looksLikeMermaidSource } from "../../utils/mermaidBlock";
import { LinkifiedPre } from "./LinkifiedPre";
import { Markdown, StreamingReplyHint, ThinkingDots, ThinkingHintIcon } from "./Markdown";
import { TurnFilesChangedSummaryCard } from "./TurnFilesChangedSummaryCard";
import type { TurnFileChangeEntry } from "../../utils/turnFileChangeSummary";
import { useChatRepositoryPath } from "./chatRepositoryContext";
import { WORKFLOW_UI_EVENT_FOCUS_TASK_TOOL } from "../../constants/workflowUiEvents";
import {
  canonicalFileEditToolName,
  dedupePathOnlyFileEditParts,
  expandFileEditToolParts,
  extractToolFileEditPreview,
  isFileEditToolName,
  isToolEditNoiseOutput,
  relativePathInRepository,
} from "../../utils/toolFileEditPreview";
import { buildToolGroupActivitySummary, classifyToolActivity } from "../../utils/toolGroupActivitySummary";
import { useOpenSubagentMessages } from "./subagentMessageContext";
import {
  buildSubagentCardModel,
  isExplorerNestableToolPart,
  isExplorerSubagentPart,
  isSubagentToolPart,
} from "../../utils/subagentToolDisplay";

// ── SVG Icons ──

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ transform: expanded ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}
    >
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

/** 有文本选区时，第一次点击只用于取消选中，不触发展开/收起。 */
function useClickAfterSelectionGuard() {
  const hadTextSelectionRef = useRef(false);
  const onPointerDown = useCallback((event: React.PointerEvent<HTMLElement>) => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      hadTextSelectionRef.current = false;
      return;
    }
    const container = event.currentTarget;
    const range = selection.getRangeAt(0);
    const commonAncestor = range.commonAncestorContainer;
    hadTextSelectionRef.current = container.contains(commonAncestor);
  }, []);
  const consumeHadTextSelection = useCallback(() => {
    if (!hadTextSelectionRef.current) return false;
    hadTextSelectionRef.current = false;
    return true;
  }, []);
  const resetPointerGuard = useCallback(() => {
    hadTextSelectionRef.current = false;
  }, []);
  return { onPointerDown, consumeHadTextSelection, resetPointerGuard };
}

function CopyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M6.25 6.25V2.92h10.83v10.83h-3.33M13.75 6.25v10.83H2.92V6.25h10.83z" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 10.5 8 13.5 15 6.5" />
    </svg>
  );
}

// ── Text Part ──

/** 零分配检测是否包含至少 3 条列表项（`- ` / `* ` / `+ ` / `1. `），命中即提前返回。 */
function hasAtLeastThreeListItems(text: string): boolean {
  let count = 0;
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    let i = pos;
    while (i < len && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
    if (i < len) {
      const ch = text.charCodeAt(i);
      // -, *, +
      if ((ch === 45 || ch === 42 || ch === 43) && i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next === 32 || next === 9) {
          count += 1;
          if (count >= 3) return true;
        }
      } else if (ch >= 48 && ch <= 57) {
        let d = i + 1;
        while (d < len && text.charCodeAt(d) >= 48 && text.charCodeAt(d) <= 57) d += 1;
        if (d + 1 < len && text.charCodeAt(d) === 46) {
          const afterDot = text.charCodeAt(d + 1);
          if (afterDot === 32 || afterDot === 9) {
            count += 1;
            if (count >= 3) return true;
          }
        }
      }
    }
    const nl = text.indexOf("\n", pos);
    if (nl === -1) break;
    pos = nl + 1;
  }
  return false;
}

type TextRoleVariant = "default" | "process-note" | "final-answer";

const TextPartDisplay = memo(function TextPartDisplay({
  part,
  streaming,
  showPendingHint,
  streamKey,
  roleVariant = "default",
}: {
  part: TextPart;
  streaming: boolean;
  showPendingHint: boolean;
  streamKey?: string;
  roleVariant?: TextRoleVariant;
}) {
  const text = part.text;
  // 流式期 text 每 token 变化，但 class 仅在结构边界（summary / 长文 / 新段落）变化。
  // 桶 = 长度分档 + 段数：第二段一出现就重算 chat-prose，避免末段仍用 0.45em 紧凑间距。
  const paragraphCount = streaming ? countAssistantTextParagraphs(text) : 0;
  const hasList = streaming ? hasAtLeastThreeListItems(text) : false;
  const classBucket = streaming
    ? `${Math.floor(text.length / 256)}:${paragraphCount}:${hasList ? "list" : ""}`
    : text.length;
  const { partClassName, markdownClassName } = useMemo(() => {
    if (roleVariant === "process-note") {
      return {
        partClassName: "app-message-part app-message-part--text app-message-part--process-note",
        markdownClassName: undefined,
      };
    }
    const base = chatAssistantTextPartClassNames(text, streaming);
    if (roleVariant === "final-answer") {
      return {
        partClassName: `${base.partClassName} app-message-part--final-answer`,
        markdownClassName: base.markdownClassName,
      };
    }
    return base;
    // 依赖 classBucket 而非 text：同桶跳过重算；text 仅在 factory 内使用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classBucket, streaming, roleVariant]);

  return (
    <div className={partClassName}>
      <Markdown
        text={text}
        streaming={streaming}
        showPendingHint={showPendingHint}
        className={markdownClassName}
        streamKey={streamKey}
      />
    </div>
  );
}, textPartDisplayEqual);

function textPartDisplayEqual(
  prev: Readonly<{
    part: TextPart;
    streaming: boolean;
    showPendingHint: boolean;
    streamKey?: string;
    roleVariant?: TextRoleVariant;
  }>,
  next: Readonly<{
    part: TextPart;
    streaming: boolean;
    showPendingHint: boolean;
    streamKey?: string;
    roleVariant?: TextRoleVariant;
  }>,
): boolean {
  return (
    prev.streaming === next.streaming &&
    prev.showPendingHint === next.showPendingHint &&
    prev.streamKey === next.streamKey &&
    prev.roleVariant === next.roleVariant &&
    (prev.part === next.part || prev.part.text === next.part.text)
  );
}

// ── Reasoning Part ──

const ReasoningPartDisplay = memo(function ReasoningPartDisplay({
  part,
  streaming,
  showPendingHint,
  streamKey,
}: {
  part: ReasoningPart;
  streaming: boolean;
  showPendingHint: boolean;
  streamKey?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  // 常驻观察者：不随流式 text 每 token 重建（旧实现以 [text, expanded] 为依赖，推理流式期
  // 每 tick cleanup+重跑，反复 new ResizeObserver + rAF 布局读）。文本增长引起的高度变化由
  // ResizeObserver 自身捕获，无需以 text 为依赖。
  const observerRef = useRef<ResizeObserver | null>(null);
  const text = part.text;
  const hasBody = text.trim().length > 0;
  const collapsed = !expanded;

  // 折叠态（max-height ≈ 1 行）下测量正文是否溢出；展开态不消费 overflows，免测。
  useLayoutEffect(() => {
    if (expanded) return;
    const el = bodyRef.current;
    if (!el) return;
    let rafId = 0;
    const measure = () => {
      const nextOverflows = el.scrollHeight > el.clientHeight + 1;
      setOverflows((prev) => (prev === nextOverflows ? prev : nextOverflows));
    };
    const scheduleMeasure = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(measure);
    };
    scheduleMeasure();
    if (!observerRef.current && typeof ResizeObserver !== "undefined") {
      observerRef.current = new ResizeObserver(scheduleMeasure);
    }
    observerRef.current?.observe(el);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observerRef.current?.disconnect();
    };
  }, [expanded]);

  return (
    <div className="app-message-part app-message-part--reasoning">
      <div className="app-message-part-reasoning-shell">
        <div className="app-message-part-reasoning-show">
          {hasBody ? (
            <div
              ref={bodyRef}
              className={`app-message-part-reasoning-show__flow${
                collapsed ? " app-message-part-reasoning-show__flow--clamped" : ""
              }`}
            >
              <span className="app-message-part-reasoning-show__lead">
                <span
                  className={`app-message-part-reasoning-show__icon${streaming ? " app-thinking-hint-icon--active" : ""}`}
                  aria-hidden
                >
                  <ThinkingHintIcon />
                </span>
                <span
                  className={`app-message-part-reasoning-show__label${streaming ? " app-status-text-shimmer" : ""}`}
                >
                  思考:
                </span>
              </span>
              <Markdown
                text={text}
                streaming={streaming}
                showPendingHint={false}
                className="app-message-part--reasoning-content"
                streamKey={streamKey}
              />
              {collapsed && overflows ? (
                <button
                  type="button"
                  className="app-message-part-reasoning-show__toggle app-message-part-reasoning-show__toggle--inline"
                  aria-expanded={false}
                  onClick={() => setExpanded(true)}
                >
                  更多
                </button>
              ) : null}
            </div>
          ) : (
            <div className="app-message-part-reasoning-show__head">
              <span
                className={`app-message-part-reasoning-show__icon${streaming ? " app-thinking-hint-icon--active" : ""}`}
                aria-hidden
              >
                <ThinkingHintIcon />
              </span>
              <span className={streaming ? "app-status-text-shimmer" : undefined}>
                {streaming ? "思考中" : "思考:"}
              </span>
              {streaming ? <ThinkingDots /> : null}
            </div>
          )}
          {hasBody && expanded ? (
            <button
              type="button"
              className="app-message-part-reasoning-show__toggle"
              aria-expanded={true}
              onClick={() => setExpanded(false)}
            >
              收起
            </button>
          ) : null}
          {showPendingHint ? <StreamingReplyHint /> : null}
        </div>
      </div>
    </div>
  );
}, reasoningPartDisplayEqual);

function reasoningPartDisplayEqual(
  prev: Readonly<{ part: ReasoningPart; streaming: boolean; showPendingHint: boolean; streamKey?: string }>,
  next: Readonly<{ part: ReasoningPart; streaming: boolean; showPendingHint: boolean; streamKey?: string }>,
): boolean {
  return (
    prev.streaming === next.streaming &&
    prev.showPendingHint === next.showPendingHint &&
    prev.streamKey === next.streamKey &&
    (prev.part === next.part || prev.part.text === next.part.text)
  );
}

// ── Tool Use Part ──

/** 从 tool input 里按候选键取第一段非空字符串（Claude / Claude Code 字段名略有差异） */
function pickInputString(input: Record<string, unknown>, keys: string[], maxLen = 160): string {
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) {
      const t = v.trim();
      return t.length > maxLen ? `${t.slice(0, maxLen)}…` : t;
    }
    if (Array.isArray(v) && v.length > 0) {
      const joined = v.filter((x): x is string => typeof x === "string").join(", ").trim();
      if (joined) {
        return joined.length > maxLen ? `${joined.slice(0, maxLen)}…` : joined;
      }
    }
  }
  return "";
}

function truncateToolPreview(text: string, maxLen = 72): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
}

function isPlaceholderToolLabel(label: string): boolean {
  const t = label.trim();
  return !t || t.toLowerCase() === "tool" || t.toLowerCase() === "unknown";
}

function locationPathBasename(part: ToolUsePart): string {
  const locs = part.locations;
  if (!Array.isArray(locs) || locs.length === 0) return "";
  const path = locs[0]?.path?.trim() ?? "";
  if (!path) return "";
  return path.split("/").pop() || path;
}

function locationSubtitle(part: ToolUsePart, maxLen = 120): string {
  const locs = part.locations;
  if (!Array.isArray(locs) || locs.length === 0) return "";
  const first = locs[0];
  if (!first?.path?.trim()) return "";
  const base = first.path.trim().split("/").pop() || first.path.trim();
  const line =
    typeof first.line === "number" && Number.isFinite(first.line) ? `:${first.line}` : "";
  const more = locs.length > 1 ? ` +${locs.length - 1}` : "";
  return truncateToolPreview(`${base}${line}${more}`, maxLen);
}

/** 解析 MCP 工具线名 `mcp__<server>__<tool>` 为可读的 server / tool。 */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!/^mcp__/i.test(name)) return null;
  const segs = name.split("__");
  const server = (segs[1] ?? "").trim();
  const tool = segs.slice(2).join("__").trim() || server || name;
  // 仅把下划线转空格作展示，保留连字符（多为 server 标识的一部分，如 ida-pro-mcp）。
  const humanize = (s: string) => s.replace(/_+/g, " ").trim();
  return { server: humanize(server), tool: humanize(tool) || name };
}

const COMMAND_INPUT_KEYS = [
  "command",
  "CommandLine",
  "commandLine",
  "command_line",
  "cmd",
  "shell_command",
  "script",
  "line",
];

function isCommandToolName(lower: string): boolean {
  return (
    lower === "bash" ||
    lower === "exec" ||
    lower === "shell" ||
    lower === "run_command" ||
    lower === "execute_command"
  );
}

export function getToolDisplayInfo(part: ToolUsePart): { label: string; subtitle: string } {
  const input = part.input as Record<string, unknown>;
  const rawName = part.name.trim();
  // 解析阶段对缺名 tool_use 默认填 "unknown"；展示时归一化为空，走「工具结果」分支。
  const n = rawName.toLowerCase() === "unknown" ? "" : rawName;
  if (!n && (part.output?.trim() || part.error?.trim())) {
    const err = part.error?.trim() ?? "";
    const out = part.output?.trim() ?? "";
    const preview = err ? truncateToolPreview(err, 80) : truncateToolPreview(out, 80);
    return {
      label: "工具结果",
      subtitle: preview || locationSubtitle(part) || (part.id ? `…${part.id.slice(-10)}` : ""),
    };
  }
  const lower = n.toLowerCase();
  const locSub = locationSubtitle(part);

  if (isFileEditToolName(lower)) {
    const preview = extractToolFileEditPreview(part);
    const fileName =
      preview?.fileName ||
      pickInputString(input, ["file_path", "filePath", "path", "target_file", "targetFile"])
        .split(/[/\\]/)
        .filter(Boolean)
        .pop() ||
      locationPathBasename(part);
    const canonical = canonicalFileEditToolName(lower);
    const label =
      canonical === "write" || canonical === "write_file" || canonical === "create_file"
        ? "写入文件"
        : canonical === "apply_patch" || canonical === "applypatch"
          ? "应用补丁"
          : canonical === "delete" || canonical === "delete_file"
            ? "删除文件"
            : "编辑文件";
    return {
      label,
      subtitle: fileName || locSub,
    };
  }

  switch (lower) {
    case "bash":
    case "exec":
    case "shell":
    case "run_command":
    case "execute_command":
      return {
        label: lower === "exec" ? "Exec" : lower === "bash" ? "Bash" : lower === "shell" ? "Shell" : "执行命令",
        subtitle: pickInputString(input, COMMAND_INPUT_KEYS, 2000),
      };
    case "read":
      return {
        label: "读取文件",
        subtitle:
          pickInputString(input, ["file_path", "path", "target_file"]).split("/").pop() ||
          locationPathBasename(part) ||
          "",
      };
    case "edit":
      return {
        label: "编辑文件",
        subtitle:
          pickInputString(input, ["file_path", "path", "target_file"]).split("/").pop() ||
          locationPathBasename(part) ||
          "",
      };
    case "write":
      return {
        label: "写入文件",
        subtitle:
          pickInputString(input, ["file_path", "path", "target_file"]).split("/").pop() ||
          locationPathBasename(part) ||
          "",
      };
    case "glob":
      return {
        label: "Glob",
        subtitle: pickInputString(
          input,
          [
            "pattern",
            "glob_pattern",
            "glob",
            "path",
            "target_directory",
            "root",
            "root_path",
            "paths",
          ],
          1000
        ) || locSub,
      };
    case "grep":
      return {
        label: "Grep",
        subtitle:
          pickInputString(input, ["pattern", "query", "path", "file_path", "glob"], 1000) || locSub,
      };
    case "web_fetch":
    case "webfetch":
      return {
        label: "获取网页",
        subtitle: pickInputString(input, ["url"], 120),
      };
    case "web_search":
      return {
        label: "网页搜索",
        subtitle: pickInputString(input, ["query"], 120),
      };
    case "apply_patch": {
      // Codex 文件编辑：路径已在 Rust 端解析到 file_path；副标题展示首个受影响的文件。
      const filePath = pickInputString(input, ["file_path", "path"]) || locationPathBasename(part);
      const fileName = filePath ? filePath.split("/").pop() || filePath : "补丁";
      return {
        label: "应用补丁",
        subtitle: fileName,
      };
    }
    case "update_plan": {
      const plan = input.plan;
      const steps = Array.isArray(plan) ? plan.length : 0;
      const inProgress = Array.isArray(plan)
        ? (plan as Array<Record<string, unknown>>).findIndex(
            (s) => (s.status ?? "").toString() === "in_progress",
          )
        : -1;
      const headline = inProgress >= 0
        ? (plan as Array<Record<string, unknown>>)[inProgress]?.step
        : "";
      const summary = steps > 0 ? `共 ${steps} 步` : "";
      return {
        label: "更新计划",
        subtitle:
          [headline, summary].filter(Boolean).join(" · ") ||
          pickInputString(input, ["summary"], 140),
      };
    }
    case "view_image": {
      const imagePath = pickInputString(input, ["path"]);
      const fileName = imagePath ? imagePath.split("/").pop() || imagePath : "";
      return {
        label: "查看图片",
        subtitle: fileName,
      };
    }
    case "write_stdin":
      return {
        label: "写入 stdin",
        subtitle: pickInputString(input, ["session_id", "input", "command"], 140),
      };
    case "task": {
      const agentType = pickInputString(input, ["subagent_type", "agent_type"], 48);
      const headline = pickInputString(input, ["description", "title", "summary"], 140);
      const meaningfulHeadline =
        headline && !isPlaceholderToolLabel(headline) ? headline : "";
      const body = meaningfulHeadline || pickInputString(input, ["prompt", "instructions"], 160);
      const modelHint = pickInputString(input, ["model"], 24);
      const bits = [agentType && `[${agentType}]`, body, modelHint && `模型: ${modelHint}`, locSub]
        .filter(Boolean);
      return {
        label: "子 Agent（Task）",
        subtitle: bits.join(" · "),
      };
    }
    default: {
      if (isSkillToolPart(part)) {
        return {
          label: "Skill",
          subtitle: skillToolDisplayName(part),
        };
      }
      const mcp = parseMcpToolName(n);
      if (mcp) {
        const detail = pickInputString(input, [
          "query",
          "url",
          "path",
          "file_path",
          "command",
          "pattern",
          "prompt",
          "description",
        ]);
        return {
          label: mcp.tool,
          subtitle: [mcp.server && `${mcp.server}`, detail || locSub].filter(Boolean).join(" · "),
        };
      }
      const titleHint = pickInputString(input, [
        "description",
        "prompt",
        "subagent_type",
        "title",
        "instructions",
        "command",
        "CommandLine",
        "commandLine",
        "command_line",
        "cmd",
        "pattern",
        "path",
        "file_path",
        "query",
        "url",
        "glob_pattern",
        "target_directory",
      ]);
      const meaningfulTitle =
        titleHint && !isPlaceholderToolLabel(titleHint) ? titleHint : "";
      // ACP 缺名 / 占位名 "Tool"：优先用有意义的 title / locations，避免「Tool · Tool」。
      if (!n || isPlaceholderToolLabel(n)) {
        return {
          label: meaningfulTitle || "工具",
          subtitle: meaningfulTitle ? locSub : locSub || "",
        };
      }
      const subtitle = meaningfulTitle || locSub;
      // 副标题与标签相同时不重复展示（如旧数据 title 与 name 同为占位符）。
      return {
        label: n || part.name,
        subtitle: subtitle && subtitle !== n ? subtitle : locSub && locSub !== n ? locSub : "",
      };
    }
  }
}

function getToolMetaTags(part: ToolUsePart): string[] {
  const input = part.input as Record<string, unknown>;
  const taskIdRaw = input.taskId ?? input.task_id;
  const stageRaw = input.stage ?? input.workflow_stage;
  const taskId = typeof taskIdRaw === "string" && taskIdRaw.trim() ? taskIdRaw.trim() : "";
  const stage = typeof stageRaw === "string" && stageRaw.trim() ? stageRaw.trim() : "";
  const tags: string[] = [];
  const mcp = parseMcpToolName(part.name.trim());
  if (mcp?.server) tags.push(`MCP: ${mcp.server}`);
  if (taskId) tags.push(`任务: ${taskId}`);
  if (stage) tags.push(`阶段: ${stage}`);
  return tags;
}

export function shouldRenderOutputAsMarkdown(part: ToolUsePart): boolean {
  if (isSkillToolPart(part)) return true;

  const text = part.output || "";
  if (looksLikeStructuredMarkdownSummary(text)) return true;

  const name = part.name.trim().toLowerCase();
  // If the name is empty or it is a generic "工具结果" or a subagent/task tool
  if (
    !name ||
    name === "task" ||
    name === "subagent" ||
    name === "agent" ||
    name === "taskcreate" ||
    name === "taskupdate" ||
    name === "todowrite"
  ) {
    return true;
  }

  // If it's a code/CLI/filesystem tool, we should NOT render it as markdown to preserve monospace formatting
  const excludeList = [
    "bash",
    "exec",
    "run_command",
    "read",
    "read_file",
    "view_file",
    "edit",
    "edit_file",
    "write",
    "write_file",
    "grep",
    "grep_search",
    "glob",
    "list_dir",
  ];
  if (excludeList.includes(name)) {
    return false;
  }

  if (!text.trim()) return false;

  // Use robust regex with multiline flag 'm' to detect markdown structures.
  // 强调标记必须成对且非空：避免 snake_case / file_path / base_url 这类含单个下划线的
  // 纯文本被误判为 Markdown，从而被重排、吞字或斜体化。
  const hasMarkdownCues =
    /^(?:#+\s|[-*+]\s|\d+\.\s)/m.test(text) ||  // headings, bullets, numbered lists at the start of any line
    /^(?:---|___|\*\*\*)$/m.test(text) ||       // horizontal lines
    /^```/m.test(text) ||                       // 围栏代码块（整段为 ``` 代码时仍按 Markdown 渲染）
    /!\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\n]+)\)/.test(text) || // 图片、视频或音频产物
    /\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\n]+)\.(?:mp4|webm|mov|m4v|mp3|wav|ogg|m4a|aac|flac|opus|weba|mmd|mermaid)(?:[?#][^)\n]*)?>?\)/i.test(text) || // 音视频或流程图链接
    /<(?:video|audio)\b[^>]*>/i.test(text) ||   // HTML 音视频标签
    looksLikeMermaidSource(text) ||              // 裸 Mermaid 流程图
    /\*\*[^*\n]+\*\*/.test(text) ||             // **bold**
    /`[^`\n]+`/.test(text) ||                   // `inline code`
    /(?:^|[^A-Za-z0-9_])__[^_\n]+__(?:[^A-Za-z0-9_]|$)/m.test(text) ||     // __bold__（两侧非单词字符）
    /(?:^|[^A-Za-z0-9_])_[^_\s][^_\n]*_(?:[^A-Za-z0-9_]|$)/m.test(text) || // _emphasis_（两侧非单词字符）
    /\|.+\|.+\|/m.test(text);                   // tables

  return hasMarkdownCues;
}

function toolFailureTextsDuplicate(error: string, output: string): boolean {
  const e = error.trim();
  const o = output.trim();
  if (!e || !o) return false;
  return e === o;
}

function shouldShowToolOutputBody(part: ToolUsePart): boolean {
  const outputText = part.output?.trim() ?? "";
  const errorText = part.error?.trim() ?? "";
  if (!outputText) return false;
  if (errorText && toolFailureTextsDuplicate(errorText, outputText)) return false;
  const editPreview = extractToolFileEditPreview(part);
  if (editPreview && isToolEditNoiseOutput(outputText)) return false;
  return true;
}

export { shouldShowToolOutputBody, toolFailureTextsDuplicate };

const TOOL_INPUT_VALUE_MAX = 2000;

/** 工具调用参数 → 可读的 key/value 行；用于在展开体内展示（bash 与文件编辑各有专属展示，调用方需自行排除）。 */
export function getToolInputParamRows(part: ToolUsePart): { key: string; value: string }[] {
  const input = part.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const rows: { key: string; value: string }[] = [];
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (raw == null) continue;
    let value: string;
    if (typeof raw === "string") value = raw;
    else if (typeof raw === "number" || typeof raw === "boolean") value = String(raw);
    else {
      try {
        value = JSON.stringify(raw, null, 2);
      } catch {
        continue;
      }
    }
    value = value.trim();
    if (!value) continue;
    // 跳过无信息量的占位 title（ACP 适配器曾把缺省 title 填成 "Tool"）。
    if (key === "title" && isPlaceholderToolLabel(value)) continue;
    if (value.length > TOOL_INPUT_VALUE_MAX) value = `${value.slice(0, TOOL_INPUT_VALUE_MAX)}…`;
    rows.push({ key, value });
  }
  // locations 没有进 input 时，展开体仍展示路径，避免「只有占位 title」的空壳卡片。
  if (rows.length === 0 && Array.isArray(part.locations) && part.locations.length > 0) {
    for (const loc of part.locations) {
      const path = loc.path?.trim();
      if (!path) continue;
      const line =
        typeof loc.line === "number" && Number.isFinite(loc.line) ? `:${loc.line}` : "";
      const end =
        typeof loc.endLine === "number" && Number.isFinite(loc.endLine) ? `-${loc.endLine}` : "";
      rows.push({ key: "path", value: `${path}${line}${end}` });
    }
  }
  return rows;
}

function fileEditFingerprint(part: ToolUsePart): string {
  if (!isFileEditToolName(part.name)) return "";
  const preview = extractToolFileEditPreview(part);
  if (!preview) return "|no-edit";
  const lineBucket =
    part.status === "running" ? Math.floor(preview.lines.length / 4) : preview.lines.length;
  return `|${preview.filePath}|+${preview.addedLineCount}|-${preview.removedLineCount}|${lineBucket}|${preview.truncated ? 1 : 0}`;
}

function toolPartRenderFingerprint(part: ToolUsePart): string {
  const editMark = fileEditFingerprint(part);
  const subtitle = getToolDisplayInfo(part).subtitle;
  if (part.status !== "running") {
    return `${part.status}|${part.name}|${subtitle}|${part.output?.length ?? 0}|${part.error ?? ""}|${part.locations?.length ?? 0}${editMark}`;
  }
  const outputBucketSize = isFileEditToolName(part.name) ? 1024 : 512;
  const outBucket = Math.floor((part.output?.length ?? 0) / outputBucketSize);
  const subBucket = Math.floor(subtitle.length / 64);
  const locBucket = part.locations?.length ?? 0;
  return `${part.status}|${part.name}|${outBucket}|${subBucket}|${locBucket}|${part.error ?? ""}${editMark}`;
}

function ToolUseOutputBody({ part, streaming }: { part: ToolUsePart; streaming: boolean }) {
  const lower = part.name.trim().toLowerCase();
  const isCliTool = isCommandToolName(lower);
  const cliOnlyOutput = isCliTool ? cliToolOutputForExpandedBody(part) : (part.output?.trim() ?? "");
  const output = part.output?.trim() ?? "";
  if (!output) return null;

  if (isCliTool) {
    if (!cliOnlyOutput) return null;
    return (
      <div className="app-tool-output-wrap app-tool-output-wrap--cli">
        <LinkifiedPre text={cliOnlyOutput} streaming={streaming} className="app-tool-output app-tool-output--cli" />
      </div>
    );
  }

  // Running tools: plain text only — avoid ReactMarkdown rebuild every output tick.
  if (streaming || !shouldRenderOutputAsMarkdown(part)) {
    return <LinkifiedPre text={output} streaming={streaming} className="app-tool-output" />;
  }
  return <Markdown text={output} streaming={false} className="app-tool-output-markdown" />;
}

function messagePartContentEqual(a: MessagePart, b: MessagePart): boolean {
  if (a === b) return true;
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "text":
      return b.type === "text" && a.text === b.text;
    case "reasoning":
      return b.type === "reasoning" && a.text === b.text;
    case "tool_use":
      if (b.type !== "tool_use") return false;
      if (a.status === "running" || b.status === "running") {
        return toolPartRenderFingerprint(a) === toolPartRenderFingerprint(b);
      }
      return (
        a.name === b.name &&
        a.status === b.status &&
        a.output === b.output &&
        a.error === b.error
      );
    default:
      return false;
  }
}

const ToolUsePartDisplay = memo(function ToolUsePartDisplay({
  part,
  expanded: controlledExpanded,
  onExpandedChange,
}: {
  part: ToolUsePart;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}) {
  const isSkill = isSkillToolPart(part);
  const info = useMemo(() => getToolDisplayInfo(part), [part]);
  const isToolResult = !part.name.trim() && Boolean(part.output?.trim() || part.error?.trim());
  const isErrorState = part.status === "error" || Boolean(part.error?.trim());
  const isBashOrExec = isCommandToolName(part.name.trim().toLowerCase());
  const editPreview = useMemo(() => extractToolFileEditPreview(part), [part]);
  const inputParamRows = useMemo(
    () => (!isBashOrExec && !editPreview ? getToolInputParamRows(part) : []),
    [part, isBashOrExec, editPreview],
  );
  const hasExpandableBody = hasExpandableToolBody(part, info, editPreview);
  const [internalExpanded, setInternalExpanded] = useState(false);
  const expanded = controlledExpanded ?? internalExpanded;
  const setExpanded = useCallback(
    (next: boolean) => {
      if (onExpandedChange) onExpandedChange(next);
      else setInternalExpanded(next);
    },
    [onExpandedChange],
  );
  const tags = useMemo(() => getToolMetaTags(part), [part]);
  const input = part.input as Record<string, unknown>;
  const taskId =
    typeof input.taskId === "string" && input.taskId.trim()
      ? input.taskId.trim()
      : typeof input.task_id === "string" && input.task_id.trim()
        ? input.task_id.trim()
        : "";
  const outputStreaming = part.status === "running";
  const [statusRoll, setStatusRoll] = useState(0);
  const prevToolStatusRef = useRef(part.status);
  useEffect(() => {
    const prev = prevToolStatusRef.current;
    prevToolStatusRef.current = part.status;
    if (shouldRollToolStatus(prev, part.status)) setStatusRoll((n) => n + 1);
  }, [part.status]);
  const showCompactEditCard = Boolean(editPreview && !hasExpandableBody && !isErrorState);
  const { onPointerDown: onTogglePointerDown, consumeHadTextSelection } = useClickAfterSelectionGuard();
  const { copied, copy } = useCopyToClipboard();
  const copyText =
    (part.output?.trim() ? part.output : part.error?.trim()) ||
    (isBashOrExec ? info.subtitle : "") ||
    "";
  const canCopy = Boolean(copyText.trim());

  function handleCopy(e: React.MouseEvent<HTMLButtonElement>) {
    e.stopPropagation();
    void copy(copyText);
  }

  function handleLinkTask(e: React.MouseEvent<HTMLButtonElement>) {
    e.stopPropagation();
    if (!taskId) return;
    window.dispatchEvent(new CustomEvent(WORKFLOW_UI_EVENT_FOCUS_TASK_TOOL, { detail: { taskId } }));
  }

  const statusIcon =
    part.status === "running" ? (
      <span className="app-tool-status-dot app-tool-status-dot--running" />
    ) : part.status === "completed" ? (
      <span className="app-tool-status-dot app-tool-status-dot--completed" />
    ) : part.status === "error" ? (
      <span className="app-tool-status-dot app-tool-status-dot--error" />
    ) : (
      <span className="app-tool-status-dot" />
    );

  return (
    <div
      className={`app-message-part app-message-part--tool${isSkill ? " app-message-part--skill" : ""}${isToolResult ? " app-message-part--tool-result" : ""}${isErrorState ? " app-message-part--tool-error" : ""}${editPreview ? " app-message-part--tool-edit-preview" : ""}${expanded ? " app-message-part--expanded" : ""}${part.status === "running" ? " app-message-part--tool-running" : ""}`}
      data-task-id={taskId || undefined}
      data-tool-name={part.name.trim().toLowerCase() || "result"}
    >
      {showCompactEditCard ? null : (
      <div className="app-message-part-tool-head">
        <button
          title={`${info.label}${hasExpandableBody ? expanded ? "（收起详情）" : "（展开详情）" : ""}`}
          type="button"
          className="app-message-part-header"
          disabled={!hasExpandableBody}
          aria-expanded={hasExpandableBody ? expanded : undefined}
          onPointerDown={hasExpandableBody ? onTogglePointerDown : undefined}
          onClick={() => {
            if (!hasExpandableBody) return;
            if (consumeHadTextSelection()) return;
            setExpanded(!expanded);
          }}
        >
          <span className="app-message-part-header__leading">
            <span
              key={`${part.status}:${statusRoll}`}
              className={statusRoll > 0 ? "app-tool-status-roll" : undefined}
            >
              {statusIcon}
            </span>
          </span>
          <span className="app-message-part-header__main">
            <span className="app-message-part-title">{info.label}</span>
            {isErrorState ? <span className="app-message-part-fail-chip">{part.error?.trim() === "已取消" ? "已取消" : "失败"}</span> : null}
            {info.subtitle ? (
              <span className="app-message-part-subtitle" title={info.subtitle}>
                {info.subtitle}
              </span>
            ) : null}
            {tags.length > 0 ? (
              <span className="app-message-part-header__tags">
                {tags.map((tag) => (
                  <span key={tag} className="app-message-part-tag">
                    {tag}
                  </span>
                ))}
              </span>
            ) : null}
          </span>
          {hasExpandableBody ? (
            <span className="app-message-part-header__chevron" aria-hidden>
              <ChevronIcon expanded={expanded} />
            </span>
          ) : null}
        </button>
        {taskId ? (
          <button type="button" className="app-message-part-link-task-btn" onClick={handleLinkTask}>
            关联任务
          </button>
        ) : null}
        {canCopy ? (
          <button
            type="button"
            className={`app-tool-copy-btn app-tool-copy-btn--head${copied ? " is-copied" : ""}`}
            onClick={handleCopy}
            title={copied ? "已复制" : "复制"}
            aria-label={copied ? "已复制" : "复制"}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </button>
        ) : null}
      </div>
      )}
      {editPreview ? (
        <TurnFilesChangedSummaryCard compact files={[{
          filePath: editPreview.filePath,
          fileName: editPreview.fileName,
          addedLineCount: editPreview.addedLineCount,
          removedLineCount: editPreview.removedLineCount,
        }]} />
      ) : null}
      {expanded && hasExpandableBody ? (
        <div className="app-message-part-content">
          {isBashOrExec && info.subtitle ? (
            <div className="app-tool-expanded-input">
              <span className="app-tool-expanded-input-label">完整命令：</span>
              <pre className="app-tool-expanded-input-code"><code>{info.subtitle}</code></pre>
            </div>
          ) : null}
          {inputParamRows.length > 0 ? (
            <div className="app-tool-input-params">
              {inputParamRows.map(({ key, value }) => (
                <div className="app-tool-input-param" key={key}>
                  <span className="app-tool-input-param__key">{key}</span>
                  <pre className="app-tool-input-param__value">{value}</pre>
                </div>
              ))}
            </div>
          ) : null}
          {part.error?.trim() ? <pre className="app-tool-error">{part.error.trim()}</pre> : null}
          {shouldShowToolOutputBody(part) ? (
            <ToolUseOutputBody part={part} streaming={outputStreaming} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}, toolPartDisplayEqual);

function toolPartStableKey(part: ToolUsePart, originalIndex: number): string {
  return `${originalIndex}:${part.id}`;
}

function hasExpandableToolBody(
  part: ToolUsePart,
  info: ReturnType<typeof getToolDisplayInfo> = getToolDisplayInfo(part),
  editPreview: ReturnType<typeof extractToolFileEditPreview> = extractToolFileEditPreview(part),
): boolean {
  const isBashOrExec = isCommandToolName(part.name.trim().toLowerCase());
  const outputText = part.output?.trim() ?? "";
  const effectiveOutput =
    editPreview && outputText && isToolEditNoiseOutput(outputText) ? "" : outputText;
  if (effectiveOutput || part.error?.trim() || (isBashOrExec && info.subtitle?.trim())) {
    return true;
  }
  // 仅有入参（无输出）的工具（如 MCP / web_fetch / grep / Task）也可展开查看参数。
  if (!isBashOrExec && !editPreview && getToolInputParamRows(part).length > 0) {
    return true;
  }
  return false;
}

/** 仅「运行/等待 → 结束」播翻滚过渡；历史水合与同状态重渲染不重播。 */
export function shouldRollToolStatus(previous: string | null, next: string): boolean {
  return (previous === "running" || previous === "pending") && next !== previous;
}

function toolActivityIcon(kind: string) {
  return kind === "command" ? (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="1.5" y="2" width="13" height="12" rx="2" /><path d="m4.5 5.5 2 2-2 2M8.5 10h3" /></svg>
  ) : (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M3 2.5h7l3 3v8H3z"/><path d="M10 2.5v3h3M5.2 8h5.6M5.2 10.5h5.6"/></svg>
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripWorkspaceCdPrefix(
  command: string,
  repositoryPath: string | null,
): string {
  const repo = repositoryPath?.trim().replace(/\\/g, "/").replace(/\/+$/, "") ?? "";
  if (!repo) return command;
  const normalizedRepo = escapeRegExp(repo);
  const pattern = new RegExp(
    `^cd\\s+(?:"${normalizedRepo}\\/?"|'${normalizedRepo}\\/?'|${normalizedRepo}\\/?)\\s*(?:&&|;)\\s*(.+)$`,
  );
  const match = pattern.exec(command);
  const rest = match?.[1]?.trim();
  return rest ? rest : command;
}

export function latestToolActivity(
  parts: readonly ToolUsePart[],
  repositoryPath: string | null = null,
): {
  part: ToolUsePart;
  action: string;
  detail: string;
  fullDetail: string;
  running: boolean;
  kind: string;
} | null {
  const named = parts.filter((part) => classifyToolActivity(part) !== null);
  const part = [...named].reverse().find((item) => item.status === "running" || item.status === "pending") ?? named[named.length - 1];
  if (!part) return null;
  const info = getToolDisplayInfo(part);
  const kind = classifyToolActivity(part) ?? "tool";
  const failed = part.status === "error" || Boolean(part.error?.trim());
  const cancelled = part.error?.trim() === "已取消";
  const running = !failed && (part.status === "running" || part.status === "pending");
  const name = part.name.trim().toLowerCase();
  const isRead = ["read", "read_file", "view_file"].includes(name);
  const base = kind === "command" ? "执行" : isRead ? "读取" : kind === "search" ? "搜索" : kind === "edit" ? "处理" : "调用";
  const action = cancelled ? "已取消" : failed ? `${base}失败` : part.status === "pending" ? `等待${base}` : running ? `正在${base}` : `已${base}`;
  const fallback = kind === "command" ? "命令" : info.label;
  const display = kind === "tool" && info.subtitle && info.label !== info.subtitle
    ? `${info.label} · ${info.subtitle}`
    : info.subtitle || fallback;
  const fullDetail = display.replace(/\s*\n\s*/g, " ").trim();
  const detail = kind === "command" ? stripWorkspaceCdPrefix(fullDetail, repositoryPath) : fullDetail;
  return { part, action, detail, fullDetail, running, kind };
}

/** Merge consecutive edit events into one row per file, retaining all line counts. */
export function compactFileEditEntries(parts: readonly ToolUsePart[], repositoryPath: string | null = null): TurnFileChangeEntry[] {
  const files = new Map<string, TurnFileChangeEntry>();
  for (const part of parts) {
    const preview = extractToolFileEditPreview(part);
    if (!preview) continue;
    const key = (repositoryPath ? relativePathInRepository(repositoryPath, preview.filePath) ?? preview.filePath : preview.filePath).replace(/\\/g, "/");
    const existing = files.get(key);
    if (existing) {
      existing.addedLineCount += preview.addedLineCount;
      existing.removedLineCount += preview.removedLineCount;
    } else {
      files.set(key, {
        filePath: preview.filePath,
        fileName: preview.fileName,
        addedLineCount: preview.addedLineCount,
        removedLineCount: preview.removedLineCount,
      });
    }
  }
  return [...files.values()];
}

type ToolGroupEntry = { part: ToolUsePart; originalIndex: number };

/** 流式 tick 会重建 parts 数组；按渲染指纹比较，避免整组工具卡每 tick 重渲。 */
function toolGroupDisplayEqual(
  prev: Readonly<{ parts: ToolGroupEntry[]; shimmerActive?: boolean; turnTiming?: ClaudeSession["turnTiming"] }>,
  next: Readonly<{ parts: ToolGroupEntry[]; shimmerActive?: boolean; turnTiming?: ClaudeSession["turnTiming"] }>,
): boolean {
  if (prev.shimmerActive !== next.shimmerActive) return false;
  if (!turnTimingEqual(prev.turnTiming, next.turnTiming)) return false;
  if (prev.parts === next.parts) return true;
  if (prev.parts.length !== next.parts.length) return false;
  for (let i = 0; i < prev.parts.length; i += 1) {
    const a = prev.parts[i]!;
    const b = next.parts[i]!;
    if (a.originalIndex !== b.originalIndex) return false;
    if (a.part === b.part) continue;
    if (toolPartRenderFingerprint(a.part) !== toolPartRenderFingerprint(b.part)) return false;
  }
  return true;
}

export const ToolGroupDisplay = memo(function ToolGroupDisplay({
  parts,
  /** 流式末段工具组：即便工具已结束，仍在摘要行播光波（承接原「思考中」提示）。 */
  shimmerActive = false,
  /** 单工具组回合时嵌入摘要行右侧展示本轮用时，避免卡片上方悬空一行。 */
  turnTiming,
}: {
  parts: { part: ToolUsePart; originalIndex: number }[];
  shimmerActive?: boolean;
  turnTiming?: ClaudeSession["turnTiming"];
}) {
  const repositoryPath = useChatRepositoryPath();
  const toolParts = useMemo(() => parts.map(({ part }) => part), [parts]);
  const summary = useMemo(
    () => buildToolGroupActivitySummary(toolParts, repositoryPath),
    [toolParts, repositoryPath],
  );
  const latest = useMemo(
    () => latestToolActivity(toolParts, repositoryPath),
    [toolParts, repositoryPath],
  );
  const { editItems, otherItems } = useMemo(() => {
    const edits: { part: ToolUsePart; originalIndex: number }[] = [];
    const others: { part: ToolUsePart; originalIndex: number }[] = [];
    for (const item of parts) {
      if (item.part.status === "error" || item.part.error?.trim()) {
        others.push(item);
        continue;
      }
      const expanded = expandFileEditToolParts(item.part);
      const editSlices = expanded.filter((part) => extractToolFileEditPreview(part));
      if (editSlices.length > 0) {
        for (const part of editSlices) edits.push({ part, originalIndex: item.originalIndex });
        continue;
      }
      others.push(item);
    }
    return { editItems: dedupePathOnlyFileEditParts(edits), otherItems: others };
  }, [parts]);
  const editFiles = useMemo(() => compactFileEditEntries(editItems.map(({ part }) => part), repositoryPath), [editItems, repositoryPath]);
  const hasOtherDetails = otherItems.length > 0;
  const keys = useMemo(
    () => parts.map(({ part, originalIndex }) => toolPartStableKey(part, originalIndex)),
    [parts],
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
  const showLatestActivity =
    !detailsOpen &&
    Boolean(latest) &&
    !(latest && !latest.running && latest.kind === "edit" && editFiles.length > 0);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const { onPointerDown, consumeHadTextSelection } = useClickAfterSelectionGuard();
  const showShimmer = summary.running || shimmerActive;
  const [rollExit, setRollExit] = useState<{ key: number; action: string; kind: string } | null>(null);
  const prevLatestRef = useRef<{ id: string; status: string; action: string; kind: string } | null>(null);
  useEffect(() => {
    const prev = prevLatestRef.current;
    const cur = latest
      ? { id: latest.part.id, status: latest.part.status, action: latest.action, kind: latest.kind }
      : null;
    prevLatestRef.current = cur;
    if (prev && cur && prev.id === cur.id && shouldRollToolStatus(prev.status, cur.status)) {
      setRollExit({ key: Date.now(), action: prev.action, kind: prev.kind });
    }
  }, [latest]);

  // keys 每 tick 都是新数组；按签名比较，无变化时返回原 state 让 React 跳过第二遍渲染。
  const keysSignature = keys.join("|");
  useEffect(() => {
    setExpandedMap((prev) => {
      const next: Record<string, boolean> = {};
      let changed = false;
      for (const key of keys) {
        next[key] = prev[key] ?? false;
        if (!(key in prev)) changed = true;
      }
      return changed || Object.keys(prev).length !== keys.length ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keysSignature]);

  return (
    <div
      className={`app-message-parts__tool-group app-message-parts__tool-group--compact${
        detailsOpen ? " app-message-parts__tool-group--details-open" : ""
      }`}
    >
      <button
        title={`${summary.label}${hasOtherDetails ? detailsOpen ? "（收起详情）" : "（展开详情）" : ""}`}
        type="button"
        className={`app-message-parts__tool-group-summary${
          showShimmer ? " app-message-parts__tool-group-summary--running" : ""
        }${hasOtherDetails ? "" : " app-message-parts__tool-group-summary--edits-only"}`}
        aria-expanded={hasOtherDetails ? detailsOpen : undefined}
        aria-busy={showShimmer || undefined}
        disabled={!hasOtherDetails}
        onPointerDown={hasOtherDetails ? onPointerDown : undefined}
        onClick={() => {
          if (!hasOtherDetails) return;
          if (consumeHadTextSelection()) return;
          setDetailsOpen((prev) => !prev);
        }}
      >
        {showShimmer ? <span className="app-tool-group-spinner" aria-hidden /> : null}
        <span className="app-message-parts__tool-group-summary__text">
          <span
            className={`app-message-parts__tool-group-summary__label${
              showShimmer ? " app-status-text-shimmer" : ""
            }`}
          >
            {summary.segments.map((segment, index) => {
              const isLast = index === summary.segments.length - 1;
              const text = isLast ? segment : `${segment}，`;
              const keepTogether = segment.length <= 26;
              return (
                <Fragment key={`${index}-${segment}`}>
                  <span
                    className={
                      keepTogether
                        ? "app-message-parts__tool-group-summary__segment app-message-parts__tool-group-summary__segment--nowrap"
                        : "app-message-parts__tool-group-summary__segment"
                    }
                  >
                    {text}
                  </span>
                  {!isLast ? <wbr /> : null}
                </Fragment>
              );
            })}
          </span>
          {summary.addedLines > 0 || summary.removedLines > 0 ? (
            <>
              {" "}
              <span className="app-message-parts__tool-group-summary__diff" aria-hidden>
                {summary.addedLines > 0 ? (
                  <span className="app-message-parts__tool-group-summary__add">
                    +{summary.addedLines}
                  </span>
                ) : null}
                {summary.removedLines > 0 ? (
                  <span className="app-message-parts__tool-group-summary__remove">
                    -{summary.removedLines}
                  </span>
                ) : null}
              </span>
            </>
          ) : null}
        </span>
        {turnTiming || hasOtherDetails ? (
          <span className="app-message-parts__tool-group-summary__aside">
            {turnTiming ? <TurnDurationBadge timing={turnTiming} variant="process" /> : null}
            {hasOtherDetails ? (
              <span className="app-message-parts__tool-group-summary__chevron" aria-hidden>
                <ChevronIcon expanded={detailsOpen} />
              </span>
            ) : null}
          </span>
        ) : null}
      </button>
      {showLatestActivity && latest ? (
        <div
          key={latest.part.id}
          className={`app-tool-latest-activity${latest.running ? " app-tool-latest-activity--running" : ""}`}
          data-tool-kind={latest.kind}
          title={`${latest.action} ${latest.fullDetail}`}
        >
          <span className="app-tool-latest-activity__status">
            {rollExit ? (
              <span
                key={rollExit.key}
                className="app-tool-latest-activity__roll-exit"
                onAnimationEnd={() => setRollExit(null)}
                aria-hidden
              >
                <span className="app-tool-latest-activity__icon">{toolActivityIcon(rollExit.kind)}</span>
                <span className="app-tool-latest-activity__action">{rollExit.action}</span>
              </span>
            ) : null}
            <span
              key={`${latest.kind}:${latest.part.status}`}
              className={`app-tool-latest-activity__status-current${
                rollExit ? " app-tool-latest-activity__roll-enter" : ""
              }`}
            >
              <span className="app-tool-latest-activity__icon" aria-hidden>
                {toolActivityIcon(latest.kind)}
              </span>
              <span
                className={`app-tool-latest-activity__action${
                  latest.running ? " app-status-text-shimmer" : ""
                }`}
              >
                {latest.action}
              </span>
            </span>
          </span>
          <span className="app-tool-latest-activity__detail">{latest.detail}</span>
          {latest.running ? <span className="app-tool-latest-activity__pulse" aria-label="进行中" /> : null}
        </div>
      ) : null}
      {editFiles.length > 0 ? (
        <div className="app-message-parts__tool-group-edits">
          <TurnFilesChangedSummaryCard compact files={editFiles} />
        </div>
      ) : null}
      {detailsOpen && hasOtherDetails ? (
        <div className="app-message-parts__tool-group-details">
          {otherItems.map(({ part, originalIndex }) => {
            const key = toolPartStableKey(part, originalIndex);
            return (
              <ToolUsePartDisplay
                key={key}
                part={part}
                expanded={expandedMap[key] ?? false}
                onExpandedChange={(next) =>
                  setExpandedMap((prev) => ({ ...prev, [key]: next }))
                }
              />
            );
          })}
        </div>
      ) : null}
    </div>
  );
}, toolGroupDisplayEqual);

function toolPartDisplayEqual(
  prev: Readonly<{ part: ToolUsePart; expanded?: boolean; onExpandedChange?: (expanded: boolean) => void }>,
  next: Readonly<{ part: ToolUsePart; expanded?: boolean; onExpandedChange?: (expanded: boolean) => void }>,
): boolean {
  if (prev.expanded !== next.expanded) return false;
  if (prev.part === next.part) return true;
  return toolPartRenderFingerprint(prev.part) === toolPartRenderFingerprint(next.part);
}

function SubagentIcon({ kind }: { kind: "explorer" | "subagent" }) {
  if (kind === "explorer") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <circle cx="3" cy="4" r="1.15" />
        <circle cx="8" cy="4" r="1.15" />
        <circle cx="13" cy="4" r="1.15" />
        <circle cx="3" cy="8" r="1.15" />
        <circle cx="8" cy="8" r="1.15" />
        <circle cx="13" cy="8" r="1.15" />
        <circle cx="3" cy="12" r="1.15" />
        <circle cx="8" cy="12" r="1.15" />
        <circle cx="13" cy="12" r="1.15" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <path d="M5.2 4.2v7.6M10.8 4.2v7.6" strokeLinecap="round" />
      <path d="M5.2 4.2h1.6M10.8 4.2H9.2M5.2 11.8h1.6M10.8 11.8H9.2" strokeLinecap="round" />
    </svg>
  );
}

const EMPTY_TOOL_USE_PARTS: ToolUsePart[] = [];

const SubagentToolCard = memo(function SubagentToolCard({
  part,
  childParts = EMPTY_TOOL_USE_PARTS,
  shimmerActive = false,
}: {
  part: ToolUsePart;
  childParts?: ToolUsePart[];
  shimmerActive?: boolean;
}) {
  const model = useMemo(() => buildSubagentCardModel(part, childParts), [part, childParts]);
  const openSubagentMessages = useOpenSubagentMessages();
  const [filesOpen, setFilesOpen] = useState(model.kind === "explorer" && model.fileRows.length > 0);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const info = useMemo(() => getToolDisplayInfo(part), [part]);
  const hasExpandableBody = hasExpandableToolBody(part, info);
  const { onPointerDown, consumeHadTextSelection } = useClickAfterSelectionGuard();
  const showWaiting = model.waiting || shimmerActive;
  const fileCount = model.fileRows.length;

  return (
    <div
      className={`app-message-part app-message-part--subagent app-message-part--subagent-${model.kind}${
        showWaiting ? " app-message-part--subagent-waiting" : ""
      }${detailsOpen ? " app-message-part--expanded" : ""}`}
      data-tool-name={part.name.trim().toLowerCase() || "task"}
      data-subagent-kind={model.kind}
    >
      <div className="app-subagent-card">
        <div className="app-subagent-card__head">
          <span className="app-subagent-card__icon" aria-hidden>
            <SubagentIcon kind={model.kind} />
          </span>
          <div className="app-subagent-card__main">
            <div className="app-subagent-card__title-row">
              <span
                title={model.title}
                className={`app-subagent-card__title${
                  showWaiting ? " app-status-text-shimmer" : ""
                }`}
              >
                {model.title}
              </span>
              {model.kind === "explorer" ? (
                <span className="app-subagent-card__kind-tag">Explorer</span>
              ) : null}
              <span className={`app-subagent-card__status app-subagent-card__status--${part.status}`}>{model.waiting ? "调用进行中" : part.error?.trim() === "已取消" ? "已取消" : part.status === "error" ? "调用失败" : "调用已返回"}</span>
            </div>
            {model.subtitle ? (
              <div className="app-subagent-card__subtitle" title={model.subtitle}>
                {model.subtitle}
              </div>
            ) : null}
          </div>
          {openSubagentMessages ? (
            <button
              type="button"
              className="app-subagent-card__view-messages"
              onPointerDown={onPointerDown}
              onClick={() => {
                if (consumeHadTextSelection()) return;
                openSubagentMessages(part);
              }}
            >
              查看子代理
            </button>
          ) : null}
          {hasExpandableBody ? (
            <button
              title={detailsOpen ? "收起子代理详情" : "展开子代理详情"}
              type="button"
              className="app-subagent-card__detail-toggle"
              aria-expanded={detailsOpen}
              onPointerDown={onPointerDown}
              onClick={() => {
                if (consumeHadTextSelection()) return;
                setDetailsOpen((prev) => !prev);
              }}
            >
              <ChevronIcon expanded={detailsOpen} />
            </button>
          ) : null}
        </div>

        {model.kind === "explorer" && fileCount > 0 ? (
          <div className="app-subagent-card__files">
            <button
              title={filesOpen ? "收起探索文件列表" : "展开探索文件列表"}
              type="button"
              className="app-subagent-card__files-toggle"
              aria-expanded={filesOpen}
              onPointerDown={onPointerDown}
              onClick={() => {
                if (consumeHadTextSelection()) return;
                setFilesOpen((prev) => !prev);
              }}
            >
              <span>
                {`${childParts.length > 0 ? "相邻工具活动" : "记录的活动"} · ${fileCount} 条`}
              </span>
              <ChevronIcon expanded={filesOpen} />
            </button>
            {filesOpen ? (
              <ul className="app-subagent-card__file-list">
                {model.fileRows.map((row, idx) => (
                  <li key={`${row.label}-${idx}`} className="app-subagent-card__file-row" title={row.path}>
                    {row.label}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {showWaiting ? (
          <div className="app-subagent-card__waiting" aria-live="polite">
            <span className="app-status-text-shimmer">{model.waiting ? "等待调用结果" : "等待后续响应"}</span>
          </div>
        ) : null}

        {detailsOpen && hasExpandableBody ? (
          <div className="app-message-part-content app-subagent-card__details">
            {getToolInputParamRows(part).length > 0 ? (
              <div className="app-tool-input-params">
                {getToolInputParamRows(part).map(({ key, value }) => (
                  <div className="app-tool-input-param" key={key}>
                    <span className="app-tool-input-param__key">{key}</span>
                    <pre className="app-tool-input-param__value">{value}</pre>
                  </div>
                ))}
              </div>
            ) : null}
            {part.error?.trim() ? <pre className="app-tool-error">{part.error.trim()}</pre> : null}
            {shouldShowToolOutputBody(part) ? (
              <ToolUseOutputBody part={part} streaming={part.status === "running"} />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});

// ── Message Parts ──

/**
 * 把相邻 `text` parts 合并为单个 `merged_text` 组渲染；`reasoning` / `tool_use` / 无可渲染文本不参与合并。
 *
 * 实时多 block（`extractPartsFromParsed` 数组 content）与磁盘回放（`blocksToParts`）都会把同一段
 * 助手正文拆成多个 text part。两个相邻 text part 之间只靠 `.app-message-part + .app-message-part { margin-top: 3px }`
 * 隔出 3px——视觉上无法区分段间空行。把相邻 text part 合并为单 `<Markdown>`，由 ReactMarkdown 把
 * `"\n\n"` 解析成 `<p>`、`app-markdown--chat-prose` 给到 0.65em 段间距，与磁盘 long-prose 视觉一致。
 *
 * 规则：
 * - 相邻 `text` parts 顺序合并，文本间以 `"\n\n"` 拼接（与 `assistantMessagePostToolTextParts` 对齐）。
 * - `reasoning` 与 `text` **不合并**（`ReasoningPartDisplay` 有专门样式与折叠行为，不能混入）。
 * - 同一条助手消息里的多个 `reasoning` 合并为一段（工具/正文夹在中间也不拆成多张「思考:」卡片）。
 * - `tool_use` / 非可见 part 是天然分段边界。
 * - Task/Agent 子代理单独成卡；Explorer 可吞并后续连续 explore 类工具为 childParts。
 * - 空段或全 trim 空白段过滤掉，避免 memo 抖动 / 视觉空行。
 */
export type PartRenderGroup =
  | { type: "single"; part: MessagePart; originalIndex: number }
  | {
      type: "merged_text";
      parts: MessagePart[];
      firstOriginalIndex: number;
      lastOriginalIndex: number;
      /** 拼接后供 `<Markdown>` 渲染的纯文本（已带段间 `\n\n`，已 trim 去重） */
      joinedText: string;
    }
  | { type: "tool_group"; parts: { part: ToolUsePart; originalIndex: number }[] }
  | {
      type: "subagent";
      part: ToolUsePart;
      originalIndex: number;
      childParts: { part: ToolUsePart; originalIndex: number }[];
      /** 预提取的子工具 part 数组，避免渲染期 .map() 破坏 memo(SubagentToolCard)。 */
      childToolParts: ToolUsePart[];
    };

/** 多段 thinking 合成一张思考卡：全量重放走 containment，独立 block 以段落拼接。 */
export function joinReasoningBlockTexts(existing: string, incoming: string): string {
  if (!existing.trim()) return incoming;
  if (!incoming.trim()) return existing;
  if (incoming === existing || incoming.startsWith(existing)) return incoming;
  if (existing.startsWith(incoming)) return existing;
  return `${existing.trimEnd()}\n\n${incoming.trimStart()}`;
}

export function buildMergedTextGroups(visibleParts: readonly MessagePart[]): PartRenderGroup[] {
  const out: PartRenderGroup[] = [];
  for (let i = 0; i < visibleParts.length; i += 1) {
    const part = visibleParts[i]!;
    if (part.type === "tool_use") {
      if (isSubagentToolPart(part)) {
        const childParts: { part: ToolUsePart; originalIndex: number }[] = [];
        const childToolParts: ToolUsePart[] = [];
        let j = i + 1;
        if (isExplorerSubagentPart(part)) {
          while (j < visibleParts.length) {
            const next = visibleParts[j]!;
            if (next.type !== "tool_use") break;
            if (isSubagentToolPart(next)) break;
            if (!isExplorerNestableToolPart(next)) break;
            childParts.push({ part: next, originalIndex: j });
            childToolParts.push(next);
            j += 1;
          }
        }
        out.push({
          type: "subagent",
          part,
          originalIndex: i,
          childParts,
          childToolParts: childToolParts.length > 0 ? childToolParts : EMPTY_TOOL_USE_PARTS,
        });
        i = j - 1;
        continue;
      }
      const lastGroup = out[out.length - 1];
      if (lastGroup && lastGroup.type === "tool_group") {
        lastGroup.parts.push({ part, originalIndex: i });
      } else {
        out.push({ type: "tool_group", parts: [{ part, originalIndex: i }] });
      }
      continue;
    }
    if (part.type === "text") {
      // 收集连续 text parts（跳过中间的 reasoning——reasoning 不与 text 合并，仍按单独段插入）
      const run: MessagePart[] = [part];
      const runIndices: number[] = [i];
      let j = i + 1;
      while (j < visibleParts.length) {
        const next = visibleParts[j]!;
        if (next.type === "text") {
          run.push(next);
          runIndices.push(j);
          j += 1;
          continue;
        }
        break;
      }
      // 计算本 run 的拼接文本（多 part 时 `\n\n` 分隔）；单 part 时 joinedText == trimmed。
      const joinedText = joinAssistantTextPartBodies(
        run.map((p) => (p as TextPart).text),
      );
      if (joinedText.length === 0) {
        // 全空段：跳过（不渲染，避免空 markdown card）
        i = j - 1;
        continue;
      }
      if (run.length === 1) {
        out.push({ type: "single", part, originalIndex: i });
      } else {
        out.push({
          type: "merged_text",
          parts: run,
          firstOriginalIndex: runIndices[0]!,
          lastOriginalIndex: runIndices[runIndices.length - 1]!,
          joinedText,
        });
      }
      i = j - 1;
      continue;
    }
    if (part.type === "reasoning") {
      const existingIdx = out.findIndex(
        (group) => group.type === "single" && group.part.type === "reasoning",
      );
      if (existingIdx >= 0) {
        const existing = out[existingIdx]!;
        if (existing.type === "single" && existing.part.type === "reasoning") {
          out[existingIdx] = {
            type: "single",
            originalIndex: existing.originalIndex,
            part: {
              type: "reasoning",
              text: joinReasoningBlockTexts(existing.part.text, part.text),
              ...(existing.part.streamId ? { streamId: existing.part.streamId } : {}),
            },
          };
        }
        continue;
      }
      out.push({ type: "single", part, originalIndex: i });
      continue;
    }
    // 其它不可渲染 part：单条 single 段
    out.push({ type: "single", part, originalIndex: i });
  }
  return out;
}

export interface MessagePartGroupPartition {
  /** 最后一个工具/子代理活动（含）之前的所有分组，构成「执行过程」。无工具活动时为空数组。 */
  processGroups: PartRenderGroup[];
  /** 最后一个工具/子代理活动之后的分组（最终回答正文）；无工具活动时等于原 groups。 */
  trailingGroups: PartRenderGroup[];
  /** 执行过程中工具组 / 子代理活动的步数。 */
  activityGroupCount: number;
  /** 执行过程中全部工具 part（供汇总摘要与编辑文件列表复用）。 */
  processToolParts: ToolUsePart[];
  /** trailingGroups 中是否包含最终回答正文。 */
  hasFinalAnswer: boolean;
}

/** 已完成回合默认收起执行过程（有最终回答即折叠），不再按步数门槛区分。 */
const AUTO_COLLAPSE_PROCESS_ACTIVITY_THRESHOLD = 1;

function isActivityRenderGroup(group: PartRenderGroup): boolean {
  return (
    group.type === "tool_group" ||
    group.type === "subagent" ||
    (group.type === "single" && group.part.type === "tool_use")
  );
}

function isTextRenderGroup(group: PartRenderGroup): boolean {
  return group.type === "merged_text" || (group.type === "single" && group.part.type === "text");
}

/**
 * 将助手消息的渲染分组拆分为「执行过程」与「最终回答」两层，
 * 让多步工具调用的中间说明退居次级、最终结论自然突出。
 */
export function partitionMessagePartGroups(
  groups: readonly PartRenderGroup[],
): MessagePartGroupPartition {
  let lastActivityIdx = -1;
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    if (isActivityRenderGroup(groups[i]!)) {
      lastActivityIdx = i;
      break;
    }
  }
  if (lastActivityIdx < 0) {
    return {
      processGroups: [],
      trailingGroups: [...groups],
      activityGroupCount: 0,
      processToolParts: [],
      hasFinalAnswer: false,
    };
  }
  const processGroups = groups.slice(0, lastActivityIdx + 1);
  const trailingGroups = groups.slice(lastActivityIdx + 1);
  let activityGroupCount = 0;
  const processToolParts: ToolUsePart[] = [];
  for (const group of processGroups) {
    if (group.type === "tool_group") {
      activityGroupCount += 1;
      for (const entry of group.parts) processToolParts.push(entry.part);
    } else if (group.type === "subagent") {
      activityGroupCount += 1;
      processToolParts.push(group.part);
      for (const child of group.childToolParts) processToolParts.push(child);
    } else if (group.type === "single" && group.part.type === "tool_use") {
      activityGroupCount += 1;
      processToolParts.push(group.part);
    }
  }
  const hasFinalAnswer = trailingGroups.some(isTextRenderGroup);
  return {
    processGroups,
    trailingGroups,
    activityGroupCount,
    processToolParts,
    hasFinalAnswer,
  };
}

export type ProcessStepKind = "default" | "edit" | "error" | "running" | "subagent";

export interface ProcessStep {
  key: string;
  groups: { group: PartRenderGroup; originalGroupIndex: number }[];
  kind: ProcessStepKind;
}

function classifyProcessStepKind(
  stepGroups: readonly { group: PartRenderGroup; originalGroupIndex: number }[],
): ProcessStepKind {
  let hasRunning = false;
  let hasError = false;
  let hasEdit = false;
  let hasSubagent = false;

  const inspectTool = (part: ToolUsePart) => {
    if (part.status === "running" || part.status === "pending") hasRunning = true;
    if (part.status === "error" || Boolean(part.error?.trim())) hasError = true;
    if (isFileEditToolName(part.name) || Boolean(extractToolFileEditPreview(part))) {
      hasEdit = true;
    }
  };

  for (const { group } of stepGroups) {
    if (group.type === "tool_group") {
      for (const entry of group.parts) inspectTool(entry.part);
    } else if (group.type === "subagent") {
      hasSubagent = true;
      inspectTool(group.part);
      for (const child of group.childToolParts) inspectTool(child);
    } else if (group.type === "single" && group.part.type === "tool_use") {
      inspectTool(group.part);
    }
  }

  if (hasRunning) return "running";
  if (hasError) return "error";
  if (hasEdit) return "edit";
  if (hasSubagent) return "subagent";
  return "default";
}

/**
 * 将执行过程里的扁平分组聚合为「说明 + 对应工具活动」的逻辑步骤，
 * 配合左侧时间轴节点与步骤间距，让长过程一眼可扫、重点分明。
 */
export function buildProcessSteps(
  processGroups: readonly PartRenderGroup[],
): ProcessStep[] {
  const steps: {
    groups: { group: PartRenderGroup; originalGroupIndex: number }[];
    hasActivity: boolean;
  }[] = [];

  for (let idx = 0; idx < processGroups.length; idx += 1) {
    const group = processGroups[idx]!;
    const activity = isActivityRenderGroup(group);
    const current = steps[steps.length - 1];

    if (!current) {
      steps.push({
        groups: [{ group, originalGroupIndex: idx }],
        hasActivity: activity,
      });
      continue;
    }

    if (current.hasActivity) {
      // 上一步已经以工具活动收尾，新来的说明或工具活动开启下一步。
      steps.push({
        groups: [{ group, originalGroupIndex: idx }],
        hasActivity: activity,
      });
    } else {
      // 上一步只有前置说明/思考，把紧随其后的工具活动归入同一步。
      current.groups.push({ group, originalGroupIndex: idx });
      if (activity) current.hasActivity = true;
    }
  }

  return steps.map((step, stepIdx) => ({
    key: `process-step-${step.groups[0]!.originalGroupIndex}-${stepIdx}`,
    groups: step.groups,
    kind: classifyProcessStepKind(step.groups),
  }));
}

function collectProcessEditFiles(
  parts: readonly ToolUsePart[],
  repositoryPath: string | null,
): TurnFileChangeEntry[] {
  const edits: { part: ToolUsePart; originalIndex: number }[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.status === "error" || part.error?.trim()) continue;
    const expanded = expandFileEditToolParts(part);
    for (const slice of expanded) {
      if (extractToolFileEditPreview(slice)) {
        edits.push({ part: slice, originalIndex: i });
      }
    }
  }
  if (edits.length === 0) return [];
  return compactFileEditEntries(
    dedupePathOnlyFileEditParts(edits).map(({ part }) => part),
    repositoryPath,
  );
}

function turnTimingEqual(
  prev?: ClaudeSession["turnTiming"],
  next?: ClaudeSession["turnTiming"],
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return prev.startedAt === next.startedAt && prev.completedAt === next.completedAt;
}

function messagePartsDisplayEqual(
  prev: Readonly<{
    parts: MessagePart[];
    streaming: boolean;
    inlinePendingHint?: boolean;
    showThinking?: boolean;
    streamId?: string;
    turnTiming?: ClaudeSession["turnTiming"];
  }>,
  next: Readonly<{
    parts: MessagePart[];
    streaming: boolean;
    inlinePendingHint?: boolean;
    showThinking?: boolean;
    streamId?: string;
    turnTiming?: ClaudeSession["turnTiming"];
  }>,
): boolean {
  if (prev.streaming !== next.streaming) return false;
  if (prev.inlinePendingHint !== next.inlinePendingHint) return false;
  if (prev.showThinking !== next.showThinking) return false;
  if (prev.streamId !== next.streamId) return false;
  if (!turnTimingEqual(prev.turnTiming, next.turnTiming)) return false;
  if (prev.parts === next.parts) return true;
  if (prev.parts.length !== next.parts.length) return false;
  for (let i = 0; i < prev.parts.length; i += 1) {
    if (!messagePartContentEqual(prev.parts[i]!, next.parts[i]!)) return false;
  }
  return true;
}

export function TurnDurationBadge({
  timing,
  variant = "process",
  showLiveIndicator,
}: {
  timing?: ClaudeSession["turnTiming"];
  variant?: "process" | "inline";
  showLiveIndicator?: boolean;
}) {
  const isRunning = Boolean(timing && timing.completedAt === null);
  const liveNow = useSecondTickNow(isRunning);
  if (!timing) return null;
  const effectiveNow = isRunning ? liveNow : (timing.completedAt ?? Date.now());
  const label = formatSessionTurnElapsed(effectiveNow - timing.startedAt);
  const showSpinner = isRunning && (showLiveIndicator ?? variant === "inline");
  if (variant === "inline") {
    return (
      <div
        className={`app-message-turn-duration${isRunning ? " app-message-turn-duration--live" : ""}`}
        title="发送消息后开始计时，停止或本轮问答结束时冻结"
        aria-busy={isRunning || undefined}
      >
        {showSpinner ? <span className="app-message-turn-duration__spinner" aria-hidden /> : null}
        <span
          className={`app-message-turn-duration__text${showSpinner ? " app-status-text-shimmer" : ""}`}
        >
          用时 {label}
        </span>
      </div>
    );
  }
  return (
    <span
      className={`app-message-process__duration${isRunning ? " app-message-process__duration--live" : ""}`}
      title="发送消息后开始计时，停止或本轮问答结束时冻结"
      aria-busy={isRunning || undefined}
    >
      用时 {label}
    </span>
  );
}

export const MessagePartsDisplay = memo(function MessagePartsDisplay({
  parts,
  streaming,
  /** 为 false 时不在各 part 内展示「思考中」（由消息列表底部统一展示） */
  inlinePendingHint = true,
  /** 为 false 时整条隐藏「思考」卡片（默认配置「思考消息」关闭）。 */
  showThinking = true,
  /** 会话:消息 稳定前缀；与 part 索引组合成流式揭示的恢复 key。 */
  streamId,
  /** 本轮助手消息的墙钟计时；有执行过程栏时放在过程栏内，否则作为轻提示置于消息头部。 */
  turnTiming,
}: {
  parts: MessagePart[];
  streaming: boolean;
  inlinePendingHint?: boolean;
  showThinking?: boolean;
  streamId?: string;
  turnTiming?: ClaudeSession["turnTiming"];
}) {
  const repositoryPath = useChatRepositoryPath();
  // reasoning 即使正文为空也要渲染（流式启动期的「思考中」卡片）；空正文由
  // ReasoningPartDisplay 走 head 分支（图标 + 思考中/思考:），其余 part 仍按可渲染性过滤。
  // showThinking=false 时 reasoning 直接出局，避免隐藏后仍占位（折叠卡/正在思考卡）。
  const visibleParts = useMemo(
    () => parts.filter((part) => (part.type === "reasoning" ? showThinking : isRenderableMessagePart(part))),
    [parts, showThinking],
  );
  const groups = useMemo(() => buildMergedTextGroups(visibleParts), [visibleParts]);
  const partition = useMemo(() => partitionMessagePartGroups(groups), [groups]);
  const processSteps = useMemo(
    () => buildProcessSteps(partition.processGroups),
    [partition.processGroups],
  );

  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const { onPointerDown, consumeHadTextSelection } = useClickAfterSelectionGuard();

  const canCollapseProcess =
    partition.processGroups.length > 0 &&
    (partition.activityGroupCount >= 2 || (partition.processGroups.length >= 2 && partition.hasFinalAnswer));
  // 执行完成（流式结束）即默认折叠，含本会话内实时跑完的回合；用户显式展开过则保持展开。
  const shouldAutoCollapse =
    !streaming &&
    partition.hasFinalAnswer &&
    partition.activityGroupCount >= AUTO_COLLAPSE_PROCESS_ACTIVITY_THRESHOLD;
  const latestProcessStep = processSteps[processSteps.length - 1] ?? null;
  const canStreamingLatestOnly =
    streaming &&
    canCollapseProcess &&
    processSteps.length > 1 &&
    latestProcessStep !== null;
  // 流式执行中默认只渲染最新一步（保留该步的处理说明与工具/命令卡片），避免历史步骤逐条叠加撑高消息；
  // 用户显式展开后显示完整过程时间轴，再次收起时回到只展示当前执行步骤的状态，避免隐藏仍在执行的步骤。
  const streamingLatestOnly = canStreamingLatestOnly && userExpanded !== true;
  const processCollapsed =
    canCollapseProcess &&
    !streamingLatestOnly &&
    (userExpanded === null ? shouldAutoCollapse : !userExpanded);

  const processSummary = useMemo(
    () =>
      partition.processToolParts.length > 0
        ? buildToolGroupActivitySummary(partition.processToolParts, repositoryPath)
        : null,
    [partition.processToolParts, repositoryPath],
  );
  const embedTurnTimingInSingleToolGroup = Boolean(
    turnTiming &&
      !canCollapseProcess &&
      partition.processGroups.length === 1 &&
      partition.processGroups[0]?.type === "tool_group",
  );
  const collapsedProcessEditFiles = useMemo(
    () =>
      processCollapsed
        ? collectProcessEditFiles(partition.processToolParts, repositoryPath)
        : [],
    [processCollapsed, partition.processToolParts, repositoryPath],
  );

  if (visibleParts.length === 0) return null;
  if (groups.length === 0) return null;

  const lastOriginalIdx = visibleParts.length - 1;
  // "末段是否含原 parts 末条" 用于 inlinePendingHint：合并段里只要 lastOriginalIndex === lastOriginalIdx，就视为末段。
  const lastGroup = groups[groups.length - 1];
  const lastVisibleIsReasoning = visibleParts[lastOriginalIdx]?.type === "reasoning";

  const toolGroupPending =
    streaming
    && lastGroup?.type === "tool_group"
    && lastGroup.parts[lastGroup.parts.length - 1]?.originalIndex === lastOriginalIdx;

  const subagentPending =
    streaming
    && lastGroup?.type === "subagent"
    && (
      lastGroup.childParts.length > 0
        ? lastGroup.childParts[lastGroup.childParts.length - 1]!.originalIndex === lastOriginalIdx
        : lastGroup.originalIndex === lastOriginalIdx
    );

  const renderGroup = (
    group: PartRenderGroup,
    groupIdx: number,
    roleVariant: TextRoleVariant,
  ) => {
    const isTrailingGroup = groupIdx === groups.length - 1;
    if (group.type === "subagent") {
      const isPendingTail = subagentPending && isTrailingGroup;
      return (
        <SubagentToolCard
          key={`subagent-${group.originalIndex}`}
          part={group.part}
          childParts={group.childToolParts}
          shimmerActive={isPendingTail}
        />
      );
    }
    if (group.type === "tool_group") {
      // 流式末段工具组：光波落在摘要行，不再叠底部「思考中」提示。
      const isPendingTail = toolGroupPending && isTrailingGroup;
      return (
        <ToolGroupDisplay
          key={`tool-group-${groupIdx}`}
          parts={group.parts}
          shimmerActive={isPendingTail}
          turnTiming={embedTurnTimingInSingleToolGroup && groupIdx === 0 ? turnTiming : undefined}
        />
      );
    }
    if (group.type === "merged_text") {
      // 多 text part 合并为单段：复用 TextPartDisplay，content 用 joinedText（已带段间 \n\n）。
      // 使用以首索引为锚的稳定 key（text-run-*），避免相邻 text 流式追加时卸载重建 <Markdown>。
      const hintHere =
        streaming && inlinePendingHint && group.lastOriginalIndex === lastOriginalIdx;
      const mergedPart: TextPart = { type: "text", text: group.joinedText };
      return (
        <TextPartDisplay
          key={`text-run-${group.firstOriginalIndex}`}
          part={mergedPart}
          streaming={streaming && isTrailingGroup}
          showPendingHint={hintHere}
          streamKey={streamId ? `${streamId}:t${group.firstOriginalIndex}` : undefined}
          roleVariant={roleVariant}
        />
      );
    }
    // type === "single"
    const { part, originalIndex } = group;
    const key = part.type === "text" ? `text-run-${originalIndex}` : `${part.type}-${originalIndex}`;
    const hintHere =
      streaming && inlinePendingHint && originalIndex === lastOriginalIdx;
    switch (part.type) {
      case "text":
        return (
          <TextPartDisplay
            key={key}
            part={part}
            streaming={streaming && isTrailingGroup}
            showPendingHint={hintHere}
            streamKey={streamId ? `${streamId}:t${originalIndex}` : undefined}
            roleVariant={roleVariant}
          />
        );
      case "reasoning":
        return (
          <ReasoningPartDisplay
            key={key}
            part={part}
            streaming={streaming && (isTrailingGroup || lastVisibleIsReasoning)}
            showPendingHint={
              hintHere || Boolean(streaming && inlinePendingHint && lastVisibleIsReasoning)
            }
            streamKey={streamId ? `${streamId}:r${originalIndex}` : undefined}
          />
        );
      case "tool_use":
        if (isSubagentToolPart(part)) {
          return (
            <SubagentToolCard
              key={key}
              part={part}
              shimmerActive={streaming && originalIndex === lastOriginalIdx}
            />
          );
        }
        return <ToolUsePartDisplay key={key} part={part} />;
      default:
        return null;
    }
  };

  const hasProcess = partition.processGroups.length > 0;
  const showProcessRail =
    !streamingLatestOnly &&
    (canCollapseProcess || partition.processGroups.length >= 2 || partition.hasFinalAnswer);
  const trailingStartIdx = partition.processGroups.length;

  return (
    <div className={`app-message-parts${hasProcess && partition.hasFinalAnswer ? " app-message-parts--structured" : ""}`}>
      {!canCollapseProcess && !embedTurnTimingInSingleToolGroup && turnTiming ? (
        <TurnDurationBadge
          timing={turnTiming}
          variant="inline"
          showLiveIndicator={!toolGroupPending && !subagentPending}
        />
      ) : null}
      {hasProcess ? (
        <div
          className={`app-message-process${
            processCollapsed ? " app-message-process--collapsed" : " app-message-process--expanded"
          }`}
        >
          {canCollapseProcess ? (
            <button
              type="button"
              className={`app-message-process__toggle${
                processCollapsed
                  ? " app-message-process__toggle--collapsed"
                  : " app-message-process__toggle--expanded"
              }`}
              aria-expanded={!processCollapsed}
              onPointerDown={onPointerDown}
              onClick={() => {
                if (consumeHadTextSelection()) return;
                if (processCollapsed || streamingLatestOnly) {
                  setUserExpanded(true);
                } else {
                  setUserExpanded(canStreamingLatestOnly ? null : false);
                }
              }}
            >
              <span className="app-message-process__chevron" aria-hidden>
                <ChevronIcon expanded={!processCollapsed} />
              </span>
              <span className="app-message-process__main">
                <span className={`app-message-process__title${streaming ? " app-status-text-shimmer" : ""}`}>
                  {streaming ? "正在执行" : "执行过程"}
                </span>
                <span className="app-message-process__meta">
                  {`${partition.activityGroupCount} 步`}
                </span>
                {turnTiming ? <TurnDurationBadge timing={turnTiming} variant="process" /> : null}
                {processCollapsed && processSummary?.label ? (
                  <>
                    <span className="app-message-process__dot" aria-hidden>·</span>
                    <span className="app-message-process__summary">{processSummary.label}</span>
                  </>
                ) : null}
                {processCollapsed &&
                processSummary &&
                (processSummary.addedLines > 0 || processSummary.removedLines > 0) ? (
                  <span className="app-message-parts__tool-group-summary__diff" aria-hidden>
                    {processSummary.addedLines > 0 ? (
                      <span className="app-message-parts__tool-group-summary__add">
                        +{processSummary.addedLines}
                      </span>
                    ) : null}
                    {processSummary.removedLines > 0 ? (
                      <span className="app-message-parts__tool-group-summary__remove">
                        -{processSummary.removedLines}
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </span>
              <span className="app-message-process__hint">
                {processCollapsed ? "展开" : streamingLatestOnly ? "展开全部" : "收起"}
              </span>
            </button>
          ) : null}

          {processCollapsed ? (
            collapsedProcessEditFiles.length > 0 ? (
              <div className="app-message-process__collapsed-edits">
                <TurnFilesChangedSummaryCard compact files={collapsedProcessEditFiles} />
              </div>
            ) : null
          ) : (
            <div
              className={`app-message-process__body${
                showProcessRail ? " app-message-process__body--rail" : ""
              }`}
            >
              {streamingLatestOnly && latestProcessStep ? (
                <div
                  key={latestProcessStep.key}
                  className={`app-message-process__step app-message-process__step--${
                    !partition.hasFinalAnswer && latestProcessStep.kind !== "error"
                      ? "running"
                      : latestProcessStep.kind
                  }`}
                >
                  {showProcessRail ? (
                    <span className="app-message-process__step-dot" aria-hidden />
                  ) : null}
                  <div className="app-message-process__step-content">
                    {latestProcessStep.groups.map(({ group, originalGroupIndex }) =>
                      renderGroup(group, originalGroupIndex, "process-note"),
                    )}
                  </div>
                </div>
              ) : (
                processSteps.map((step, stepIdx) => {
                  const isActiveStreamingStep =
                    streaming &&
                    !partition.hasFinalAnswer &&
                    stepIdx === processSteps.length - 1 &&
                    step.kind !== "error";
                  const stepKind = isActiveStreamingStep ? "running" : step.kind;
                  return (
                    <div
                      key={step.key}
                      className={`app-message-process__step app-message-process__step--${stepKind}`}
                    >
                      {showProcessRail ? (
                        <span className="app-message-process__step-dot" aria-hidden />
                      ) : null}
                      <div className="app-message-process__step-content">
                        {step.groups.map(({ group, originalGroupIndex }) =>
                          renderGroup(group, originalGroupIndex, "process-note"),
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      ) : null}

      {partition.trailingGroups.length > 0 ? (
        hasProcess && partition.hasFinalAnswer ? (
          <div
            className={`app-message-answer${
              processCollapsed
                ? " app-message-answer--after-collapsed"
                : " app-message-answer--after-expanded"
            }`}
          >
            {partition.trailingGroups.map((group, idx) =>
              renderGroup(group, trailingStartIdx + idx, "final-answer"),
            )}
          </div>
        ) : (
          partition.trailingGroups.map((group, idx) =>
            renderGroup(group, trailingStartIdx + idx, "default"),
          )
        )
      ) : null}
    </div>
  );
}, messagePartsDisplayEqual);
