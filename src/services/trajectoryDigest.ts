import type { ClaudeMessage, ClaudeSession, ToolUsePart } from "../types";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { ExperienceOutcome } from "./harnessEvolution";

export interface TrajectoryToolSummary {
  name: string;
  target?: string;
  ok: boolean;
  errorExcerpt?: string;
}

export interface TrajectoryVerificationSignal {
  command: string;
  passed: boolean;
  outputTail?: string;
}

export interface TrajectoryDigest {
  sessionId: string;
  repositoryPath: string;
  engine: SessionExecutionEngine | string;
  windowRange: { fromMessageIndex: number; toMessageIndex: number };
  lastMessageHash: string;
  userGoal: string;
  userCorrections: string[];
  explicitRuleIntents: string[];
  touchedPaths: string[];
  toolSummary: TrajectoryToolSummary[];
  skillLoads: string[];
  verificationSignals: TrajectoryVerificationSignal[];
  assistantResolution: string;
  transcriptExcerpt: string;
  verdict: ExperienceOutcome;
  verdictConfidence: "hard" | "soft" | "none";
}

export interface AutoDistillationGateDecision {
  shouldDistill: boolean;
  reason: string;
}

const MAX_TRANSCRIPT_CHARS = 5600;
const MAX_RESOLUTION_CHARS = 1800;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_API_KEY]"],
  [/\b(ghp_[A-Za-z0-9]{20,})\b/g, "[REDACTED_GH_TOKEN]"],
  [/\b(Bearer\s+[A-Za-z0-9._-]{16,})\b/gi, "Bearer [REDACTED]"],
  [/((?:API_KEY|SECRET|PASSWORD|TOKEN)\s*[=:]\s*)["']?[^\s"']{8,}["']?/gi, "$1[REDACTED]"],
];

const CORRECTION_PATTERNS: RegExp[] = [
  /不对|不是这样|还是不准|不大准|还是有问题|没修好|报错了|失败了|不要这样|别这么做|重新/,
  /\b(wrong|still broken|doesn't work|not working|instead of|don't do|never do|fix again)\b/i,
];

const EXPLICIT_RULE_PATTERNS: RegExp[] = [
  /以后.*(记住|遵循|不要|必须|一律|统一)|这个仓库.*(约定|规则|规范|禁止)|写进\s*(AGENTS\.md|CLAUDE\.md)/i,
  /\b(always remember|from now on|repo convention|add to (AGENTS|CLAUDE)\.md)\b/i,
];

const VERIFY_CMD_PATTERN =
  /\b(bun test|bunx tsc|tsc\b|cargo test|cargo check|pytest|vitest|jest|npm test|pnpm test|go test|eslint|clippy)\b/i;

const EDIT_TOOL_NAMES = new Set([
  "edit",
  "write",
  "multiedit",
  "apply_patch",
  "str_replace_editor",
  "patch",
  "notebookedit",
]);

export function redactSensitiveText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…`;
}

function simpleStableHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function normalizeRelativeRepoPath(raw: string, repositoryPath: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (!cleaned) return null;
  const repoNorm = repositoryPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  let rel = cleaned;
  if (repoNorm && rel.startsWith(`${repoNorm}/`)) {
    rel = rel.slice(repoNorm.length + 1);
  }
  rel = rel.replace(/^\.\//, "");
  if (!rel || rel.startsWith("/") || rel.includes("..") || rel.length > 260) {
    return null;
  }
  return rel;
}

function extractMessagePlainText(msg: ClaudeMessage): string {
  const partsText = (msg.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
  return partsText || (msg.content ?? "").trim();
}

function extractToolParts(msg: ClaudeMessage): ToolUsePart[] {
  return (msg.parts ?? []).filter((p): p is ToolUsePart => p.type === "tool_use");
}

function extractPathFromTool(tool: ToolUsePart, repositoryPath: string): string[] {
  const found: string[] = [];
  const input = tool.input ?? {};
  const candidates = [
    input.file_path,
    input.filePath,
    input.path,
    input.target_file,
    input.targetPath,
  ];
  for (const c of candidates) {
    if (typeof c === "string") {
      const rel = normalizeRelativeRepoPath(c, repositoryPath);
      if (rel) found.push(rel);
    }
  }
  if (Array.isArray(tool.locations)) {
    for (const loc of tool.locations) {
      if (typeof loc?.path === "string") {
        const rel = normalizeRelativeRepoPath(loc.path, repositoryPath);
        if (rel) found.push(rel);
      }
    }
  }
  return found;
}

function extractCommandFromTool(tool: ToolUsePart): string | undefined {
  const input = tool.input ?? {};
  for (const key of ["command", "cmd", "script"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      return truncateText(val, 180);
    }
  }
  return undefined;
}

function detectSkillLoad(tool: ToolUsePart): string | null {
  const nameLower = (tool.name ?? "").toLowerCase();
  if (nameLower === "skill" || nameLower === "skill.load") {
    const skillName =
      (typeof tool.input?.skill === "string" && tool.input.skill) ||
      (typeof tool.input?.name === "string" && tool.input.name) ||
      null;
    return skillName?.trim() || null;
  }
  const fp =
    (typeof tool.input?.file_path === "string" && tool.input.file_path) ||
    (typeof tool.input?.path === "string" && tool.input.path) ||
    "";
  const match = fp.match(/\.claude\/skills\/([^/]+)\/SKILL\.md$/i);
  return match?.[1] ?? null;
}

/** 从任意引擎的 Wise 会话构造增量蒸馏输入 `TrajectoryDigest`。 */
export function buildTrajectoryDigestFromSession(input: {
  session: Pick<ClaudeSession, "id" | "repositoryPath" | "messages" | "executionEngine" | "status">;
  fromMessageIndex?: number;
  engineFallback?: SessionExecutionEngine | string;
}): TrajectoryDigest {
  const { session } = input;
  const allMessages = session.messages ?? [];
  const fromIdx = Math.max(0, Math.min(input.fromMessageIndex ?? 0, allMessages.length));
  const windowMessages = allMessages.slice(fromIdx);
  const toIdx = allMessages.length;

  const userMessages = windowMessages.filter((m) => m.role === "user");
  const assistantMessages = windowMessages.filter((m) => m.role === "assistant");

  const firstUserOverall = allMessages.find((m) => m.role === "user");
  const userGoal = redactSensitiveText(
    truncateText(
      extractMessagePlainText(userMessages[0] ?? firstUserOverall ?? {
        id: 0,
        role: "user",
        content: "",
        parts: [],
        timestamp: 0,
      }),
      400,
    ),
  );

  const userCorrections: string[] = [];
  const explicitRuleIntents: string[] = [];
  for (const msg of userMessages) {
    const text = redactSensitiveText(extractMessagePlainText(msg));
    if (!text) continue;
    if (CORRECTION_PATTERNS.some((re) => re.test(text))) {
      userCorrections.push(truncateText(text, 280));
    }
    if (EXPLICIT_RULE_PATTERNS.some((re) => re.test(text))) {
      explicitRuleIntents.push(truncateText(text, 280));
    }
  }

  const touchedPathSet = new Set<string>();
  const skillLoadSet = new Set<string>();
  const toolSummary: TrajectoryToolSummary[] = [];
  const verificationSignals: TrajectoryVerificationSignal[] = [];
  let editedFileCount = 0;
  let hadToolError = false;
  let hadPostErrorSuccess = false;

  for (const msg of assistantMessages) {
    for (const tool of extractToolParts(msg)) {
      const ok = tool.status !== "error" && !tool.error;
      const toolNameLower = (tool.name ?? "").toLowerCase();
      const paths = extractPathFromTool(tool, session.repositoryPath);
      const isEdit = EDIT_TOOL_NAMES.has(toolNameLower) || toolNameLower.includes("edit") || toolNameLower.includes("write");
      if (isEdit) {
        editedFileCount += Math.max(1, paths.length);
      }
      for (const p of paths) touchedPathSet.add(p);

      const loadedSkill = detectSkillLoad(tool);
      if (loadedSkill) skillLoadSet.add(loadedSkill);

      const cmd = extractCommandFromTool(tool);
      if (cmd && VERIFY_CMD_PATTERN.test(cmd)) {
        verificationSignals.push({
          command: redactSensitiveText(cmd),
          passed: ok,
          outputTail: tool.output
            ? redactSensitiveText(truncateText(tool.output.slice(-500), 300))
            : tool.error
              ? redactSensitiveText(truncateText(tool.error, 300))
              : undefined,
        });
      }

      if (!ok) {
        hadToolError = true;
      } else if (hadToolError) {
        hadPostErrorSuccess = true;
      }

      if (toolSummary.length < 24) {
        toolSummary.push({
          name: tool.name,
          target: cmd ?? paths[0],
          ok,
          errorExcerpt: tool.error ? redactSensitiveText(truncateText(tool.error, 180)) : undefined,
        });
      }
    }
  }

  // 也从最终回复中提取被显式提到的仓库文件路径（兼容 Codex / 文本摘要）
  const lastAssistantText = assistantMessages.length > 0
    ? redactSensitiveText(extractMessagePlainText(assistantMessages[assistantMessages.length - 1]))
    : "";
  const inlinePathMatches = lastAssistantText
    .replace(/https?:\/\/\S+/gi, " ")
    .match(/(?:^|[\s`"'([@])((?:\.?\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,12})(?=[\s`"'),.:;!?]|$)/g);
  if (inlinePathMatches) {
    for (const raw of inlinePathMatches) {
      const m = raw.replace(/^[\s`"'([@]+/, "");
      const rel = normalizeRelativeRepoPath(m, session.repositoryPath);
      if (rel) touchedPathSet.add(rel);
    }
  }

  const assistantResolution = truncateText(lastAssistantText, MAX_RESOLUTION_CHARS);

  // 组装紧凑脱敏转录片段供后台 LLM 提取
  const transcriptLines: string[] = [];
  let budget = MAX_TRANSCRIPT_CHARS;
  for (const msg of windowMessages) {
    if (msg.role === "system") continue;
    const roleTag = msg.role === "user" ? "USER" : "ASSISTANT";
    const text = redactSensitiveText(extractMessagePlainText(msg));
    if (!text) continue;
    const entry = `[${roleTag}] ${truncateText(text, msg.role === "user" ? 600 : 1200)}`;
    if (entry.length > budget) break;
    transcriptLines.push(entry);
    budget -= entry.length + 1;
  }

  // 判定 verdict 与置信度（硬验证优先，其次纠偏/改动收敛）
  let verdict: ExperienceOutcome = "unknown";
  let verdictConfidence: "hard" | "soft" | "none" = "none";

  const lastVerify = verificationSignals[verificationSignals.length - 1];
  if (lastVerify) {
    verdict = lastVerify.passed ? "success" : "failure";
    verdictConfidence = "hard";
  } else if (session.status === "error") {
    verdict = "failure";
    verdictConfidence = "soft";
  } else if (userCorrections.length > 0 && assistantResolution.length >= 40) {
    verdict = "user_correction";
    verdictConfidence = "soft";
  } else if ((editedFileCount > 0 || hadPostErrorSuccess) && assistantResolution.length >= 60) {
    verdict = "success";
    verdictConfidence = "soft";
  } else if (explicitRuleIntents.length > 0 && assistantResolution.length >= 20) {
    verdict = "user_correction";
    verdictConfidence = "soft";
  }

  const lastMessage = allMessages[allMessages.length - 1];
  const hashSeed = `${toIdx}:${lastMessage?.id ?? 0}:${lastMessage?.timestamp ?? 0}:${assistantResolution.slice(-120)}`;

  return {
    sessionId: session.id,
    repositoryPath: session.repositoryPath,
    engine: session.executionEngine ?? input.engineFallback ?? "claude",
    windowRange: { fromMessageIndex: fromIdx, toMessageIndex: toIdx },
    lastMessageHash: simpleStableHash(hashSeed),
    userGoal,
    userCorrections,
    explicitRuleIntents,
    touchedPaths: [...touchedPathSet].slice(0, 20),
    toolSummary,
    skillLoads: [...skillLoadSet],
    verificationSignals: verificationSignals.slice(-6),
    assistantResolution,
    transcriptExcerpt: transcriptLines.join("\n\n"),
    verdict,
    verdictConfidence,
  };
}

/** 纯本地前置价值过滤（零 LLM 成本）：决定是否值得在后台静默触发蒸馏。 */
export function shouldTriggerAutoDistillation(
  digest: TrajectoryDigest,
): AutoDistillationGateDecision {
  const deltaCount = digest.windowRange.toMessageIndex - digest.windowRange.fromMessageIndex;
  if (deltaCount < 2) {
    return { shouldDistill: false, reason: "增量窗口不足一轮完整问答" };
  }
  if (!digest.repositoryPath.trim()) {
    return { shouldDistill: false, reason: "未绑定仓库路径" };
  }
  if (!digest.assistantResolution.trim()) {
    return { shouldDistill: false, reason: "缺少有效的助手总结回复" };
  }
  if (digest.explicitRuleIntents.length > 0) {
    return { shouldDistill: true, reason: "检测到用户显式仓库约定/记忆指令" };
  }
  if (digest.userCorrections.length > 0) {
    return { shouldDistill: true, reason: "检测到用户纠偏与问题修复过程" };
  }
  if (digest.verificationSignals.length > 0) {
    return { shouldDistill: true, reason: "包含构建/测试验证信号" };
  }
  if (digest.touchedPaths.length > 0 && digest.toolSummary.length >= 1) {
    return { shouldDistill: true, reason: "包含仓库代码修改与根因分析" };
  }
  if (digest.toolSummary.some((t) => !t.ok)) {
    return { shouldDistill: true, reason: "包含工具报错与排障轨迹" };
  }
  return { shouldDistill: false, reason: "纯闲聊或低信息密度对话，跳过蒸馏" };
}
