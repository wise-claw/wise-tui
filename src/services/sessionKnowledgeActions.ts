import type { ClaudeMessage, ClaudeSession } from "../types";
import { normalizeSessionExecutionEngine } from "../constants/sessionExecutionEngine";
import { resolveDiskTranscriptCandidates } from "../hooks/useClaudeSessions.transcript";
import { sessionMessagesFromJsonlLines } from "../utils/sessionMessagesMemory";
import { userMessagePlainTextForDisplay } from "../utils/claudeChatMessageDisplay";
import { assistantMessageVisiblePlainText } from "./claudeSessionState";
import { loadClaudeSessionJsonl, loadCodexRpcSessionJsonl } from "./claudeDisk";
import { loadCursorSessionJsonl } from "./cursorDisk";
import { loadNativeCliSessionTranscript } from "./nativeCliSessions";
import {
  buildSkillMarkdown,
  distillSkillFromMessages,
  sanitizeSkillSlugClient,
  type TaughtSkillDraft,
} from "./collaboration/botTeachSkill";
import {
  createClaudeProjectSkill,
  readClaudeAutoMemoryFile,
  saveClaudeAutoMemoryFile,
  saveClaudeProjectSkillFile,
} from "./claude";
import { readProjectRelativeFile, writeProjectRelativeFile } from "./projectRelativeFiles";
import { getWiseSkillsHome } from "./skills";
import { writeTextFileAbsolute } from "./sessionLink";
import { addCollabMemory } from "./collaboration/ipc";
import { saveBotLocalSkill } from "./collaboration/botWorkbench";

export interface SessionPlainTurn {
  role: "user" | "assistant";
  content: string;
  timestamp?: number;
}

export function extractPlainConversationTurns(
  messages: readonly ClaudeMessage[],
): SessionPlainTurn[] {
  const turns: SessionPlainTurn[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      const text = userMessagePlainTextForDisplay(msg).trim();
      if (text) {
        turns.push({ role: "user", content: text, timestamp: msg.timestamp });
      }
    } else if (msg.role === "assistant") {
      const text = assistantMessageVisiblePlainText(msg).trim();
      if (text) {
        turns.push({ role: "assistant", content: text, timestamp: msg.timestamp });
      }
    }
  }
  return turns;
}

/**
 * 加载单个会话的完整对话消息：内存已有完整消息时直接复用，否则按引擎候选自动从磁盘 JSONL 补全。
 */
export async function loadSessionMessagesForActions(
  session: ClaudeSession,
  repositoryPathOverride?: string,
): Promise<ClaudeMessage[]> {
  const inMemoryTurns = extractPlainConversationTurns(session.messages);
  if (inMemoryTurns.length > 0 && !session.diskTranscriptPartial) {
    return session.messages;
  }

  const repoPath = (repositoryPathOverride ?? session.repositoryPath ?? "").trim();
  if (!repoPath) return session.messages;

  const engine = normalizeSessionExecutionEngine(session.executionEngine);
  const candidates = resolveDiskTranscriptCandidates(session, engine);

  for (const candidate of candidates) {
    try {
      let lines: string[] = [];
      if (
        candidate.source === "native_codex" ||
        candidate.source === "native_deepseek" ||
        candidate.source === "native_cursor"
      ) {
        const cliEngine =
          candidate.source === "native_codex"
            ? "codex"
            : candidate.source === "native_deepseek"
              ? "deepseek"
              : "cursor";
        lines = await loadNativeCliSessionTranscript(cliEngine, repoPath, candidate.key, {
          tailLines: null,
        });
      } else if (candidate.source === "cursor") {
        lines = await loadCursorSessionJsonl(repoPath, candidate.key, { tailLines: null });
      } else if (candidate.source === "codex_rpc") {
        lines = await loadCodexRpcSessionJsonl(repoPath, candidate.key, { tailLines: null });
      } else {
        lines = await loadClaudeSessionJsonl(repoPath, candidate.key, { tailLines: null });
      }

      if (lines.length === 0) continue;
      const parsed = sessionMessagesFromJsonlLines(lines, {
        afterTimestamp: session.historyClearedAt,
        tailRequestLines: Math.max(lines.length, 1),
        fullTranscript: true,
        unlimitedMessageCount: true,
      });
      if (extractPlainConversationTurns(parsed.messages).length > 0) {
        return parsed.messages;
      }
    } catch {
      /* 单个来源不可读时继续尝试下一个候选 */
    }
  }

  return session.messages;
}

function summarizeInline(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

export function distillSessionSkillDraft(input: {
  sessionTitle: string;
  repositoryName?: string;
  messages: readonly ClaudeMessage[];
}): TaughtSkillDraft {
  const turns = extractPlainConversationTurns(input.messages);
  return distillSkillFromMessages({
    threadTitle: input.sessionTitle,
    agentName: input.repositoryName ? `工作区 · ${input.repositoryName}` : undefined,
    messages: turns.map((t) => ({ role: t.role, content: t.content })),
  });
}

export interface SessionMemoryDraft {
  title: string;
  content: string;
}

export function distillSessionMemoryDraft(input: {
  sessionTitle: string;
  repositoryName?: string;
  messages: readonly ClaudeMessage[];
}): SessionMemoryDraft {
  const turns = extractPlainConversationTurns(input.messages);
  const userTurns = turns.filter((t) => t.role === "user");
  const assistantTurns = turns.filter((t) => t.role === "assistant");

  const title =
    (input.sessionTitle && input.sessionTitle !== "新会话" ? input.sessionTitle : "") ||
    (userTurns[0] ? summarizeInline(userTurns[0].content, 36) : "会话经验记录");

  const lines: string[] = [];
  if (userTurns[0]) {
    lines.push(`- 背景/目标：${summarizeInline(userTurns[0].content, 200)}`);
  }
  if (userTurns.length > 1) {
    const extras = userTurns
      .slice(1, 4)
      .map((u) => summarizeInline(u.content, 120))
      .join("；");
    lines.push(`- 补充约束：${extras}`);
  }
  const latestAnswer = assistantTurns[assistantTurns.length - 1];
  if (latestAnswer) {
    const trimmed = latestAnswer.content.trim();
    const excerpt = trimmed.length > 600 ? `${trimmed.slice(0, 600)}…` : trimmed;
    lines.push(`- 核心结论：\n${excerpt}`);
  }
  if (lines.length === 0) {
    lines.push("- 在此记录需要跨会话长期保留的项目约定、排障经验或关键决策。");
  }

  return {
    title,
    content: lines.join("\n"),
  };
}

export function formatSessionTranscriptMarkdown(input: {
  session: ClaudeSession;
  sessionTitle: string;
  repositoryName: string;
  messages: readonly ClaudeMessage[];
}): string {
  const turns = extractPlainConversationTurns(input.messages);
  const sid = input.session.claudeSessionId?.trim() || input.session.id;
  const exportedAt = new Date().toLocaleString("zh-CN", { hour12: false });
  const header = [
    `# ${input.sessionTitle || "会话记录"}`,
    "",
    `- 工作区：${input.repositoryName || input.session.repositoryPath || "未指定"}`,
    `- 会话 ID：\`${sid}\``,
    `- 导出时间：${exportedAt}`,
    `- 对话轮数：${turns.length} 条消息`,
    "",
    "---",
    "",
  ];

  if (turns.length === 0) {
    return [...header, "_（该会话暂无可导出的文本对话内容）_", ""].join("\n");
  }

  const body = turns.map((turn, idx) => {
    const roleLabel = turn.role === "user" ? "用户" : "助手";
    return `## ${idx + 1}. ${roleLabel}\n\n${turn.content}\n`;
  });

  return [...header, ...body].join("\n");
}

export type SessionSkillTarget = "project" | "wise-global" | "bot";

export async function saveSessionSkillToTarget(input: {
  target: SessionSkillTarget;
  repositoryPath: string;
  botAgentId?: string | null;
  slug: string;
  name: string;
  description: string;
  body: string;
}): Promise<{ locationLabel: string; slug: string }> {
  const cleanSlug = sanitizeSkillSlugClient(input.slug.trim() || input.name.trim());
  const markdown = buildSkillMarkdown({
    slug: cleanSlug,
    name: input.name.trim(),
    description: input.description.trim(),
    body: input.body,
  });

  if (input.target === "project") {
    const repoPath = input.repositoryPath.trim();
    if (!repoPath) throw new Error("当前会话缺少有效的项目目录路径");
    try {
      await createClaudeProjectSkill(repoPath, cleanSlug);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("已存在")) {
        throw err;
      }
    }
    await saveClaudeProjectSkillFile(repoPath, cleanSlug, "SKILL.md", markdown);
    return {
      slug: cleanSlug,
      locationLabel: `.claude/skills/${cleanSlug}/SKILL.md`,
    };
  }

  if (input.target === "wise-global") {
    const skillsHome = (await getWiseSkillsHome())?.trim();
    if (!skillsHome) {
      throw new Error("未解析到 Wise 全局技能目录");
    }
    const sep = skillsHome.includes("\\") ? "\\" : "/";
    const normalizedHome = skillsHome.replace(/[\\/]+$/, "");
    const targetFile = `${normalizedHome}${sep}${cleanSlug}${sep}SKILL.md`;
    await writeTextFileAbsolute(targetFile, markdown);
    return {
      slug: cleanSlug,
      locationLabel: `~/.wise/skills/${cleanSlug}/SKILL.md`,
    };
  }

  const agentId = input.botAgentId?.trim();
  if (!agentId) {
    throw new Error("请先选择要保存技能的目标 Bot 搭档");
  }
  await saveBotLocalSkill({
    agentId,
    slug: cleanSlug,
    name: input.name.trim(),
    description: input.description.trim(),
    content: markdown,
  });
  return {
    slug: cleanSlug,
    locationLabel: `Bot 技能 · skills/${cleanSlug}/SKILL.md`,
  };
}

export type SessionMemoryTarget = "auto-memory" | "claude-md" | "bot-memory";

function appendMarkdownSection(existing: string, sectionTitle: string, body: string): string {
  const dateStr = new Date().toISOString().slice(0, 10);
  const heading = `## ${sectionTitle.trim() || "会话记忆"} (${dateStr})`;
  const block = `${heading}\n\n${body.trim()}\n`;
  const trimmedExisting = existing.trimEnd();
  if (!trimmedExisting) {
    return `${block}`;
  }
  return `${trimmedExisting}\n\n${block}`;
}

export async function saveSessionMemoryToTarget(input: {
  target: SessionMemoryTarget;
  repositoryPath: string;
  title: string;
  content: string;
  botAgentId?: string | null;
  botScope?: "agent" | "repository";
}): Promise<{ locationLabel: string }> {
  const body = input.content.trim();
  if (!body) throw new Error("记忆内容不能为空");

  if (input.target === "auto-memory") {
    const repoPath = input.repositoryPath.trim() || null;
    let existing = "";
    try {
      existing = await readClaudeAutoMemoryFile(repoPath);
    } catch {
      existing = "";
    }
    const next = appendMarkdownSection(existing, input.title, body);
    await saveClaudeAutoMemoryFile({ content: next, repositoryPath: repoPath });
    return { locationLabel: "项目自动记忆 (MEMORY.md)" };
  }

  if (input.target === "claude-md") {
    const repoPath = input.repositoryPath.trim();
    if (!repoPath) throw new Error("当前会话缺少有效的项目目录路径");
    let existing = "";
    try {
      existing = await readProjectRelativeFile(repoPath, "CLAUDE.md");
    } catch {
      existing = "";
    }
    const next = appendMarkdownSection(existing, input.title, body);
    await writeProjectRelativeFile(repoPath, "CLAUDE.md", next);
    return { locationLabel: "项目持久指令 (CLAUDE.md)" };
  }

  const agentId = input.botAgentId?.trim();
  if (!agentId) {
    throw new Error("请先选择要写入记忆的目标 Bot 搭档");
  }
  const combined = input.title.trim() ? `【${input.title.trim()}】\n${body}` : body;
  await addCollabMemory({
    agentId,
    scope: input.botScope ?? "agent",
    content: combined,
    trust: "user",
  });
  return { locationLabel: "Bot 搭档长期记忆" };
}

function sanitizeExportFilename(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (cleaned || "session-transcript").slice(0, 64);
}

export async function exportSessionMarkdownFile(input: {
  session: ClaudeSession;
  sessionTitle: string;
  repositoryName: string;
  messages: readonly ClaudeMessage[];
}): Promise<{ saved: boolean; filePath?: string }> {
  const markdown = formatSessionTranscriptMarkdown(input);
  const fileName = `${sanitizeExportFilename(input.sessionTitle)}.md`;

  const isTauri =
    typeof window !== "undefined" &&
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !==
      "undefined";

  if (isTauri) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const chosen = await save({
      defaultPath: fileName,
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (!chosen || typeof chosen !== "string") {
      return { saved: false };
    }
    await writeTextFileAbsolute(chosen, markdown);
    return { saved: true, filePath: chosen };
  }

  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { saved: true, filePath: fileName };
}
