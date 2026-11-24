import {
  canonicalExecutionEngineId,
  executionEngineDisplayName,
  SESSION_EXECUTION_ENGINES,
} from "../../constants/sessionExecutionEngine";
import type {
  CollabAgentConfig,
  CollabDispatchMode,
  CollabKnowledgeRef,
  CollabMcpBinding,
  CollabRunPolicy,
  CollabSkillBinding,
} from "../../types/collaboration";
import { runClaudeQuick } from "../claudeQuick";

/**
 * 对话式创建 / 调整智能体：把自然语言转成 `AgentDraftPatch`。
 *
 * 契约：
 * - 模型解析优先（runClaudeQuick 单次调用），失败或无可用工作目录时退回本地规则解析，对话始终可用；
 * - 所有外部输入（模型输出、用户文本）都经 `normalizeAgentDraftPatch` 校验，只接受候选清单内的技能 / MCP / 知识 / 执行环境；
 * - 补丁只描述变化，应用后由调用方落回表单或草稿，形成「对话 → 实时回填」的闭环。
 */

export type AgentDraftScope = "global" | "repository";

export interface AgentDraftMemory {
  enabled: boolean;
  autoSaveVerified: boolean;
  maxItems: number;
}

export interface AgentDraftRun {
  defaultMode: CollabDispatchMode;
  maxConcurrentAttempts: number;
  repairRoundBudget: number;
  executionAttemptBudget: number;
  budgetMs: number | null;
  isolation: CollabRunPolicy["isolation"];
  acceptancePolicy: CollabRunPolicy["acceptancePolicy"];
}

export interface AgentDraft {
  name: string;
  description: string;
  scope: AgentDraftScope;
  engineId: string;
  model: string | null;
  soulMd: string;
  agentsMd: string;
  skillIds: string[];
  mcpServerIds: string[];
  knowledgeIds: string[];
  memory: AgentDraftMemory;
  run: AgentDraftRun;
}

export type AgentDraftPatch = Partial<
  Omit<AgentDraft, "memory" | "run">
> & {
  memory?: Partial<AgentDraftMemory>;
  run?: Partial<AgentDraftRun>;
};

export interface AgentDraftSkillCandidate {
  id: string;
  label: string;
  sourcePath: string | null;
}

export interface AgentDraftMcpCandidate {
  serverId: string;
  label: string;
}

export interface AgentDraftKnowledgeCandidate {
  resourceId: string;
  label: string;
  latestVersion: number;
}

export interface AgentDraftCandidates {
  skills: AgentDraftSkillCandidate[];
  mcps: AgentDraftMcpCandidate[];
  knowledge: AgentDraftKnowledgeCandidate[];
  engines: string[];
}

export interface AgentDraftChange {
  key: string;
  label: string;
  from: string;
  to: string;
}

export interface AgentDraftChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AgentDraftNormalizeResult {
  patch: AgentDraftPatch;
  warnings: string[];
}

export interface AgentDraftChatResult {
  reply: string;
  patch: AgentDraftPatch;
  changes: AgentDraftChange[];
  source: "model" | "rules";
  warnings: string[];
}

/** 单轮模型调用的超时；超时或失败一律退回本地规则，不阻塞对话。 */
export const AGENT_DRAFT_MODEL_TIMEOUT_MS = 90_000;
const MAX_MD_LENGTH = 12_000;
const MAX_NAME_LENGTH = 60;
const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_MODEL_ID_LENGTH = 120;

export const EMPTY_AGENT_DRAFT_CANDIDATES: AgentDraftCandidates = {
  skills: [],
  mcps: [],
  knowledge: [],
  engines: ["claude"],
};

export function emptyAgentDraft(scope: AgentDraftScope = "global"): AgentDraft {
  return {
    name: "",
    description: "",
    scope,
    engineId: "claude",
    model: null,
    soulMd: "",
    agentsMd: "",
    skillIds: [],
    mcpServerIds: [],
    knowledgeIds: [],
    memory: { enabled: true, autoSaveVerified: true, maxItems: 20 },
    run: {
      defaultMode: "execute",
      maxConcurrentAttempts: 2,
      repairRoundBudget: 3,
      executionAttemptBudget: 3,
      budgetMs: null,
      isolation: "strict",
      acceptancePolicy: "manual",
    },
  };
}

/** 配置 + 元信息 → 对话草稿；用于把当前表单状态作为对话起点。 */
export function agentDraftFromConfig(input: {
  name: string;
  description: string;
  config: CollabAgentConfig;
  scope?: AgentDraftScope;
}): AgentDraft {
  const { config } = input;
  return {
    name: input.name.trim(),
    description: input.description.trim(),
    scope: input.scope ?? config.scope ?? "global",
    engineId: canonicalExecutionEngineId(config.engineId),
    model: config.model?.trim() || null,
    soulMd: config.soulMd ?? "",
    agentsMd: config.agentsMd ?? "",
    skillIds: config.skillBindings.map((s) => s.id),
    mcpServerIds: config.mcpBindings.map((m) => m.serverId),
    knowledgeIds: config.knowledgeRefs.map((k) => k.resourceId),
    memory: { ...config.memoryPolicy },
    run: {
      defaultMode: config.runPolicy.defaultMode,
      maxConcurrentAttempts: config.runPolicy.maxConcurrentAttempts,
      repairRoundBudget: config.runPolicy.repairRoundBudget,
      executionAttemptBudget: config.runPolicy.executionAttemptBudget,
      budgetMs: config.runPolicy.budgetMs,
      isolation: config.runPolicy.isolation,
      acceptancePolicy: config.runPolicy.acceptancePolicy,
    },
  };
}

function clampInt(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\r\n/g, "\n").trim();
  if (!text) return undefined;
  return text.slice(0, max);
}

function uniqueStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter((v): v is string => Boolean(v));
  return Array.from(new Set(rows));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 校验并归一化补丁：丢弃未知字段、越界数值、候选清单之外的能力引用。
 * 模型输出与本地解析结果共用这一层，保证进入界面的数据一定可渲染。
 */
export function normalizeAgentDraftPatch(
  raw: unknown,
  candidates: AgentDraftCandidates,
): AgentDraftNormalizeResult {
  const source = asRecord(raw);
  const patch: AgentDraftPatch = {};
  const warnings: string[] = [];
  if (!source) return { patch, warnings };

  const name = cleanText(source.name, MAX_NAME_LENGTH);
  if (name) patch.name = name;

  const description = cleanText(source.description, MAX_DESCRIPTION_LENGTH);
  if (description) patch.description = description;

  const scope = source.scope;
  if (scope === "global" || scope === "repository") patch.scope = scope;

  const engineRaw = typeof source.engineId === "string" ? source.engineId.trim() : "";
  if (engineRaw) {
    const engineId = canonicalExecutionEngineId(engineRaw);
    const allowed = new Set(
      (candidates.engines.length ? candidates.engines : [...SESSION_EXECUTION_ENGINES]).map(
        canonicalExecutionEngineId,
      ),
    );
    if (allowed.has(engineId)) patch.engineId = engineId;
    else warnings.push(`执行环境「${engineRaw}」当前不可用，已忽略`);
  }

  if (source.model === null) patch.model = null;
  else if (typeof source.model === "string") {
    const model = source.model.trim().slice(0, MAX_MODEL_ID_LENGTH);
    patch.model = model ? model : null;
  }

  const soulMd = source.soulMd;
  if (typeof soulMd === "string") patch.soulMd = soulMd.replace(/\r\n/g, "\n").slice(0, MAX_MD_LENGTH);
  const agentsMd = source.agentsMd;
  if (typeof agentsMd === "string") patch.agentsMd = agentsMd.replace(/\r\n/g, "\n").slice(0, MAX_MD_LENGTH);

  const skillIds = uniqueStrings(source.skillIds);
  if (skillIds) {
    const known = new Set(candidates.skills.map((s) => s.id));
    const kept = skillIds.filter((id) => known.has(id));
    const dropped = skillIds.filter((id) => !known.has(id));
    if (dropped.length && candidates.skills.length) {
      warnings.push(`技能库中没有 ${dropped.map((d) => `「${d}」`).join("、")}，已忽略`);
    }
    patch.skillIds = kept;
  }

  const mcpServerIds = uniqueStrings(source.mcpServerIds);
  if (mcpServerIds) {
    const known = new Set(candidates.mcps.map((m) => m.serverId));
    const kept = mcpServerIds.filter((id) => known.has(id));
    const dropped = mcpServerIds.filter((id) => !known.has(id));
    if (dropped.length && candidates.mcps.length) {
      warnings.push(`未找到 MCP 服务 ${dropped.map((d) => `「${d}」`).join("、")}，已忽略`);
    }
    patch.mcpServerIds = kept;
  }

  const knowledgeIds = uniqueStrings(source.knowledgeIds);
  if (knowledgeIds) {
    const known = new Set(candidates.knowledge.map((k) => k.resourceId));
    const kept = knowledgeIds.filter((id) => known.has(id));
    const dropped = knowledgeIds.filter((id) => !known.has(id));
    if (dropped.length && candidates.knowledge.length) {
      warnings.push(`知识库中没有 ${dropped.map((d) => `「${d}」`).join("、")}，已忽略`);
    }
    patch.knowledgeIds = kept;
  }

  const memory = asRecord(source.memory);
  if (memory) {
    const next: Partial<AgentDraftMemory> = {};
    if (typeof memory.enabled === "boolean") next.enabled = memory.enabled;
    if (typeof memory.autoSaveVerified === "boolean") next.autoSaveVerified = memory.autoSaveVerified;
    const maxItems = clampInt(memory.maxItems, 0, 50);
    if (maxItems !== undefined) next.maxItems = maxItems;
    if (Object.keys(next).length) patch.memory = next;
  }

  const run = asRecord(source.run);
  if (run) {
    const next: Partial<AgentDraftRun> = {};
    if (run.defaultMode === "discuss" || run.defaultMode === "plan" || run.defaultMode === "execute") {
      next.defaultMode = run.defaultMode;
    }
    const concurrent = clampInt(run.maxConcurrentAttempts, 1, 8);
    if (concurrent !== undefined) next.maxConcurrentAttempts = concurrent;
    const repair = clampInt(run.repairRoundBudget, 1, 20);
    if (repair !== undefined) next.repairRoundBudget = repair;
    const attempts = clampInt(run.executionAttemptBudget, 1, 20);
    if (attempts !== undefined) next.executionAttemptBudget = attempts;
    if (run.budgetMs === null) next.budgetMs = null;
    else {
      const minutes = clampInt(run.budgetMs, 1, 24 * 60);
      if (minutes !== undefined) next.budgetMs = minutes * 60_000;
    }
    if (run.isolation === "strict" || run.isolation === "best_effort") next.isolation = run.isolation;
    if (run.acceptancePolicy === "machine" || run.acceptancePolicy === "manual") {
      next.acceptancePolicy = run.acceptancePolicy;
    }
    if (Object.keys(next).length) patch.run = next;
  }

  return { patch, warnings };
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** 纯函数：把补丁并入草稿；数组整体替换，嵌套策略逐项合并。 */
export function applyAgentDraftPatch(draft: AgentDraft, patch: AgentDraftPatch): AgentDraft {
  return {
    ...draft,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
    ...(patch.engineId !== undefined ? { engineId: patch.engineId } : {}),
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.soulMd !== undefined ? { soulMd: patch.soulMd } : {}),
    ...(patch.agentsMd !== undefined ? { agentsMd: patch.agentsMd } : {}),
    ...(patch.skillIds !== undefined ? { skillIds: [...patch.skillIds] } : {}),
    ...(patch.mcpServerIds !== undefined ? { mcpServerIds: [...patch.mcpServerIds] } : {}),
    ...(patch.knowledgeIds !== undefined ? { knowledgeIds: [...patch.knowledgeIds] } : {}),
    memory: { ...draft.memory, ...(patch.memory ?? {}) },
    run: { ...draft.run, ...(patch.run ?? {}) },
  };
}

/** 去掉与草稿一致的项，避免「已应用 0 项」的噪声。 */
export function pruneAgentDraftPatch(draft: AgentDraft, patch: AgentDraftPatch): AgentDraftPatch {
  const next = applyAgentDraftPatch(draft, patch);
  const kept: AgentDraftPatch = {};
  if (next.name !== draft.name) kept.name = next.name;
  if (next.description !== draft.description) kept.description = next.description;
  if (next.scope !== draft.scope) kept.scope = next.scope;
  if (next.engineId !== draft.engineId) kept.engineId = next.engineId;
  if (next.model !== draft.model) kept.model = next.model;
  if (next.soulMd !== draft.soulMd) kept.soulMd = next.soulMd;
  if (next.agentsMd !== draft.agentsMd) kept.agentsMd = next.agentsMd;
  if (!sameList(next.skillIds, draft.skillIds)) kept.skillIds = next.skillIds;
  if (!sameList(next.mcpServerIds, draft.mcpServerIds)) kept.mcpServerIds = next.mcpServerIds;
  if (!sameList(next.knowledgeIds, draft.knowledgeIds)) kept.knowledgeIds = next.knowledgeIds;
  const memory = (Object.keys(next.memory) as (keyof AgentDraftMemory)[]).filter(
    (k) => next.memory[k] !== draft.memory[k],
  );
  if (memory.length) kept.memory = Object.fromEntries(memory.map((k) => [k, next.memory[k]]));
  const run = (Object.keys(next.run) as (keyof AgentDraftRun)[]).filter((k) => next.run[k] !== draft.run[k]);
  if (run.length) kept.run = Object.fromEntries(run.map((k) => [k, next.run[k]]));
  return kept;
}

export type AgentDraftLabelLookup = (kind: "skill" | "mcp" | "knowledge", id: string) => string | undefined;

function listDelta(before: string[], after: string[], label: (id: string) => string): string {
  const added = after.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !after.includes(id));
  const parts: string[] = [];
  if (added.length) parts.push(`+${added.map(label).join("、")}`);
  if (removed.length) parts.push(`-${removed.map(label).join("、")}`);
  return parts.join("  ");
}

function mdSummary(text: string): string {
  const chars = text.replace(/\s+/g, "").length;
  return chars ? `${chars} 字` : "空";
}

const RUN_LABELS: Record<keyof AgentDraftRun, string> = {
  defaultMode: "默认输入模式",
  maxConcurrentAttempts: "并发上限",
  repairRoundBudget: "修正轮次预算",
  executionAttemptBudget: "执行次数预算",
  budgetMs: "时长预算",
  isolation: "配置隔离",
  acceptancePolicy: "验收方式",
};

const MEMORY_LABELS: Record<keyof AgentDraftMemory, string> = {
  enabled: "长期记忆",
  autoSaveVerified: "自动沉淀经验",
  maxItems: "记忆条数上限",
};

function runValueLabel(key: keyof AgentDraftRun, value: AgentDraftRun[keyof AgentDraftRun]): string {
  if (key === "defaultMode") {
    return { execute: "执行需求", plan: "先规划", discuss: "讨论" }[String(value)] ?? String(value);
  }
  if (key === "isolation") return value === "strict" ? "严格隔离" : "尽力隔离";
  if (key === "acceptancePolicy") return value === "machine" ? "机器验收" : "人工验收";
  if (key === "budgetMs") return value == null ? "不限" : `${Math.round(Number(value) / 60_000)} 分钟`;
  return String(value);
}

function boolLabel(value: boolean): string {
  return value ? "开启" : "关闭";
}

/** 逐项对比，产出用于对话气泡里展示的中文变更清单。 */
export function describeAgentDraftChanges(
  before: AgentDraft,
  after: AgentDraft,
  lookup?: AgentDraftLabelLookup,
): AgentDraftChange[] {
  const changes: AgentDraftChange[] = [];
  const label = (kind: "skill" | "mcp" | "knowledge") => (id: string) => lookup?.(kind, id) ?? id;
  const push = (key: string, name: string, from: string, to: string) => {
    if (from !== to) changes.push({ key, label: name, from, to });
  };

  push("name", "名称", before.name || "未命名", after.name || "未命名");
  push("description", "职责说明", before.description || "空", after.description || "空");
  push(
    "scope",
    "工作范围",
    before.scope === "global" ? "全局" : "仓库协作",
    after.scope === "global" ? "全局" : "仓库协作",
  );
  push("engineId", "执行环境", executionEngineDisplayName(before.engineId), executionEngineDisplayName(after.engineId));
  push("model", "模型", before.model ?? "跟随默认", after.model ?? "跟随默认");
  push("soulMd", "灵魂设定", mdSummary(before.soulMd), mdSummary(after.soulMd));
  push("agentsMd", "工作规则", mdSummary(before.agentsMd), mdSummary(after.agentsMd));
  push(
    "skillIds",
    "技能",
    `${before.skillIds.length} 项`,
    listDelta(before.skillIds, after.skillIds, label("skill")) || `${after.skillIds.length} 项`,
  );
  push(
    "mcpServerIds",
    "MCP",
    `${before.mcpServerIds.length} 项`,
    listDelta(before.mcpServerIds, after.mcpServerIds, label("mcp")) || `${after.mcpServerIds.length} 项`,
  );
  push(
    "knowledgeIds",
    "订阅知识",
    `${before.knowledgeIds.length} 项`,
    listDelta(before.knowledgeIds, after.knowledgeIds, label("knowledge")) ||
      `${after.knowledgeIds.length} 项`,
  );

  for (const key of Object.keys(MEMORY_LABELS) as (keyof AgentDraftMemory)[]) {
    const from = before.memory[key];
    const to = after.memory[key];
    if (from === to) continue;
    changes.push({
      key: `memory.${key}`,
      label: MEMORY_LABELS[key],
      from: typeof from === "boolean" ? boolLabel(from) : String(from),
      to: typeof to === "boolean" ? boolLabel(to) : String(to),
    });
  }
  for (const key of Object.keys(RUN_LABELS) as (keyof AgentDraftRun)[]) {
    if (before.run[key] === after.run[key]) continue;
    changes.push({
      key: `run.${key}`,
      label: RUN_LABELS[key],
      from: runValueLabel(key, before.run[key]),
      to: runValueLabel(key, after.run[key]),
    });
  }
  return changes;
}

/** 本地草稿：没有模型时也要给出可用的身份文本，而不是留空。 */
export function buildAgentSoulDraft(input: { name: string; description: string }): string {
  const name = input.name.trim() || "这个智能体";
  const duty = input.description.trim() || "按用户目标持续完成可验证的工作";
  return `# 身份
你是「${name}」。

# 目标
${duty}

# 判断原则
- 先确认目标与边界，再动手；不确定时提出决策请求，不自行扩大范围。
- 优先最小可验证改动，改动后自己先验证一遍。
- 结论要有证据：写明做了什么、验证方式与结果。

# 沟通风格
直接、具体，先说结论再说依据；进度与风险及时同步。`;
}

export function buildAgentRulesDraft(input: { name: string; description: string }): string {
  const duty = input.description.trim() || "完成任务并交付可验证结果";
  return `# 工作规则
- 接收任务后先复述目标与验收标准，达成一致再执行。
- ${duty}。
- 交付时写清产物路径、关键变更和验证命令与结果。
- 遇到阻塞或需要授权的事项，先停下来问，不猜测继续。`;
}

function formatCandidates(candidates: AgentDraftCandidates): string {
  const skills = candidates.skills.map((s) => ({ id: s.id, label: s.label }));
  const mcps = candidates.mcps.map((m) => ({ serverId: m.serverId, label: m.label }));
  const knowledge = candidates.knowledge.map((k) => ({ resourceId: k.resourceId, label: k.label }));
  const engines = candidates.engines.map((id) => ({ engineId: canonicalExecutionEngineId(id), name: executionEngineDisplayName(id) }));
  return [
    `技能（skillIds 只能用 id）：${JSON.stringify(skills)}`,
    `MCP（mcpServerIds 只能用 serverId）：${JSON.stringify(mcps)}`,
    `知识（knowledgeIds 只能用 resourceId）：${JSON.stringify(knowledge)}`,
    `执行环境（engineId 只能取）：${JSON.stringify(engines)}`,
  ].join("\n");
}

export function buildAgentDraftPrompt(input: {
  message: string;
  draft: AgentDraft;
  history: AgentDraftChatTurn[];
  candidates: AgentDraftCandidates;
}): string {
  const history = input.history
    .slice(-8)
    .map((t) => `${t.role === "user" ? "用户" : "助手"}：${t.content}`)
    .join("\n");
  return `你是 Wise 的智能体配置助手。用户在对话里描述想要的智能体，或要求调整现有智能体；你把意图转成配置补丁。

【当前草稿】
${JSON.stringify(input.draft, null, 2)}

【可选能力（只能引用这里的 ID）】
${formatCandidates(input.candidates)}

【对话历史】
${history || "（无）"}

【本轮用户输入】
${input.message}

输出要求（严格遵守）：
1. 只输出一个 JSON 对象，不要 Markdown 代码块、不要任何解释文字。
2. 结构必须是 {"reply": string, "draft": object}。reply 用一句中文说明改了什么；信息不足时用 reply 追问，draft 可为空对象。
3. draft 只包含本轮要变更的字段，未提及的字段不要输出。可用字段：name、description、scope、engineId、model、soulMd、agentsMd、skillIds、mcpServerIds、knowledgeIds、memory{enabled,autoSaveVerified,maxItems}、run{defaultMode,maxConcurrentAttempts,repairRoundBudget,executionAttemptBudget,budgetMs,isolation,acceptancePolicy}。
4. scope 只能是 "global"（全局，无需仓库）或 "repository"（仓库协作）。
5. 数组字段是整体替换：新增一项时，必须把要保留的原有项一起列出；用户要移除某项时，输出移除后的完整数组。
6. skillIds / mcpServerIds / knowledgeIds / engineId 只能取【可选能力】里的值，禁止编造；对不上就保持原样并在 reply 里说明。
7. run.budgetMs 用分钟数，null 表示不限；maxConcurrentAttempts 1-8；executionAttemptBudget、repairRoundBudget 1-20；maxItems 0-50。
8. 用户新建智能体时，若未给名称，按职责起一个不超过 12 个字的中文名称；soulMd、agentsMd 用中文 Markdown 写（身份/目标/判断原则、工作规则/验证/交付），不要写空壳。
9. 用户只是提问或闲聊时，不要改配置，只用 reply 回答。`;
}

export function parseAgentDraftModelReply(
  raw: string,
  candidates: AgentDraftCandidates,
): { reply: string; patch: AgentDraftPatch; warnings: string[] } {
  const text = raw.replace(/^\s*```[a-zA-Z]*\s*/g, "").replace(/```\s*$/g, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型未返回 JSON");
  const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
  const record = asRecord(parsed);
  if (!record) throw new Error("模型返回结构不正确");
  const normalized = normalizeAgentDraftPatch(record.draft, candidates);
  const reply =
    typeof record.reply === "string" && record.reply.trim()
      ? record.reply.trim().slice(0, 500)
      : "已按你的描述更新配置。";
  return { reply, patch: normalized.patch, warnings: normalized.warnings };
}

const ENGINE_ALIASES: Array<{ keys: string[]; engineId: string }> = [
  { keys: ["claude code", "claude", "克劳德"], engineId: "claude" },
  { keys: ["codex", "gpt-", "openai"], engineId: "codex-rpc" },
  { keys: ["cursor"], engineId: "cursor" },
  { keys: ["deepseek"], engineId: "deepseek" },
  { keys: ["codebuddy", "workbuddy", "cbc"], engineId: "codebuddy" },
  { keys: ["gemini"], engineId: "gemini" },
  { keys: ["opencode"], engineId: "opencode" },
  { keys: ["qoder"], engineId: "qoder" },
  { keys: ["antigravity", "agy"], engineId: "antigravity" },
];

const NEGATION = /(不要|不用|去掉|移除|删掉|删除|别用|取消)\s*$/;

function mentions(text: string, needle: string): boolean {
  const target = needle.trim().toLowerCase();
  if (!target) return false;
  return text.toLowerCase().includes(target);
}

function isNegated(text: string, needle: string): boolean {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(needle.trim().toLowerCase());
  if (idx < 0) return false;
  return NEGATION.test(text.slice(Math.max(0, idx - 8), idx));
}

function extractName(message: string): string | undefined {
  const match = /(?:名称|名字|命名为|起名|叫做|叫|名为)\s*(?:是|为|：|:)?\s*[「“"'《]?([^\s，。；、,.;：:「」“”"'《》]{1,24})/.exec(
    message,
  );
  if (!match?.[1]) return undefined;
  const name = match[1]
    .replace(/(的)?(智能体|助手|agent)$/i, "")
    .replace(/[吧呢啊了]$/, "")
    .trim();
  return name || undefined;
}

function extractDescription(message: string): string | undefined {
  const match = /(?:负责|职责是?|主要做|专门做|用来|帮助我?|帮我)\s*([^。\n]+)/.exec(message);
  const raw = match?.[1]?.trim();
  if (!raw) return undefined;
  return raw.replace(/[。；;]$/, "").trim().slice(0, 300) || undefined;
}

/**
 * 本地规则解析：模型不可用时的退路。覆盖名称、职责、范围、执行环境、模型、
 * 技能/MCP/知识增删、运行策略与记忆开关，并生成身份/规则草稿。
 */
export function inferAgentDraftFromChat(
  message: string,
  input: { draft: AgentDraft; candidates: AgentDraftCandidates },
): { reply: string; patch: AgentDraftPatch; warnings: string[] } {
  const text = message.trim();
  const patch: AgentDraftPatch = {};
  if (!text) return { reply: "说说这个智能体要做什么？", patch, warnings: [] };

  const name = extractName(text);
  if (name) patch.name = name.slice(0, MAX_NAME_LENGTH);

  const description = extractDescription(text);
  if (description) patch.description = description;

  if (/(全局|无需仓库|不绑仓库|独立运行)/.test(text)) patch.scope = "global";
  else if (/(仓库协作|绑定仓库|挂到.{0,12}仓库|加入.{0,12}仓库)/.test(text)) patch.scope = "repository";

  const engineHit = ENGINE_ALIASES.find((row) => row.keys.some((k) => mentions(text, k)));
  if (engineHit && input.candidates.engines.length) {
    const allowed = input.candidates.engines.map(canonicalExecutionEngineId);
    if (allowed.includes(engineHit.engineId)) patch.engineId = engineHit.engineId;
  }

  const modelMatch = /模型\s*(?:用|是|为|：|:)?\s*([a-zA-Z0-9._\-/:]+)/.exec(text);
  if (modelMatch?.[1]) patch.model = modelMatch[1].slice(0, MAX_MODEL_ID_LENGTH);

  const skills = new Set(input.draft.skillIds);
  let skillTouched = false;
  for (const skill of input.candidates.skills) {
    if (!mentions(text, skill.id) && !mentions(text, skill.label)) continue;
    if (isNegated(text, skill.id) || isNegated(text, skill.label)) {
      skills.delete(skill.id);
    } else {
      skills.add(skill.id);
    }
    skillTouched = true;
  }
  if (skillTouched) patch.skillIds = [...skills];

  const mcps = new Set(input.draft.mcpServerIds);
  let mcpTouched = false;
  for (const mcp of input.candidates.mcps) {
    if (!mentions(text, mcp.label)) continue;
    if (isNegated(text, mcp.label)) mcps.delete(mcp.serverId);
    else mcps.add(mcp.serverId);
    mcpTouched = true;
  }
  if (mcpTouched) patch.mcpServerIds = [...mcps];

  const knowledge = new Set(input.draft.knowledgeIds);
  let knowledgeTouched = false;
  for (const item of input.candidates.knowledge) {
    if (!mentions(text, item.label)) continue;
    if (isNegated(text, item.label)) knowledge.delete(item.resourceId);
    else knowledge.add(item.resourceId);
    knowledgeTouched = true;
  }
  if (knowledgeTouched) patch.knowledgeIds = [...knowledge];

  const run: Partial<AgentDraftRun> = {};
  const concurrent = /并发(?:上限)?\s*(?:设为|改成|调到|为|是|=|：|:)?\s*(\d+)/.exec(text);
  if (concurrent?.[1]) {
    const v = clampInt(concurrent[1], 1, 8);
    if (v !== undefined) run.maxConcurrentAttempts = v;
  }
  const attempts = /(?:执行|尝试)次数\s*(?:预算)?\s*(?:设为|改成|调到|为|是|=|：|:)?\s*(\d+)/.exec(text);
  if (attempts?.[1]) {
    const v = clampInt(attempts[1], 1, 20);
    if (v !== undefined) run.executionAttemptBudget = v;
  }
  const repair = /修正轮次\s*(?:预算)?\s*(?:设为|改成|调到|为|是|=|：|:)?\s*(\d+)/.exec(text);
  if (repair?.[1]) {
    const v = clampInt(repair[1], 1, 20);
    if (v !== undefined) run.repairRoundBudget = v;
  }
  const budget = /(?:时长|预算|超时)\s*(?:设为|改成|调到|不超过)?\s*(\d+)\s*分钟/.exec(text);
  if (budget?.[1]) {
    // 统一按分钟交给 normalizeAgentDraftPatch，由它换算成毫秒。
    const v = clampInt(budget[1], 1, 1440);
    if (v !== undefined) run.budgetMs = v;
  }
  if (/(机器验收|自动验收)/.test(text)) run.acceptancePolicy = "machine";
  else if (/人工验收/.test(text)) run.acceptancePolicy = "manual";
  if (/严格隔离/.test(text)) run.isolation = "strict";
  else if (/尽力隔离/.test(text)) run.isolation = "best_effort";
  if (/(先规划|规划模式)/.test(text)) run.defaultMode = "plan";
  else if (/只讨论|讨论模式/.test(text)) run.defaultMode = "discuss";
  else if (/执行需求|直接执行/.test(text)) run.defaultMode = "execute";
  if (Object.keys(run).length) patch.run = run;

  const memory: Partial<AgentDraftMemory> = {};
  if (/(关闭|不要|禁用|关掉)(长期)?记忆/.test(text)) memory.enabled = false;
  else if (/(开启|启用|打开|打开长期)(长期)?记忆/.test(text)) memory.enabled = true;
  if (/不自动(沉淀|保存)/.test(text)) memory.autoSaveVerified = false;
  else if (/(自动沉淀|自动保存经验|自动记忆)/.test(text)) memory.autoSaveVerified = true;
  const memoryItems = /记忆\s*(?:最多|上限|保留)?\s*(\d+)\s*条/.exec(text);
  if (memoryItems?.[1]) {
    const v = clampInt(memoryItems[1], 0, 50);
    if (v !== undefined) memory.maxItems = v;
  }
  if (Object.keys(memory).length) patch.memory = memory;

  const wantSoul = /(生成|写|补充|完善|起草)(一下)?(灵魂|人设|身份|soul)/i.test(text);
  const wantRules = /(生成|写|补充|完善|起草)(一下)?(工作规则|规则|agents)/i.test(text);
  const seed = {
    name: patch.name ?? input.draft.name,
    description: patch.description ?? input.draft.description,
  };
  if (wantSoul || (!input.draft.soulMd.trim() && (patch.name || patch.description))) {
    patch.soulMd = buildAgentSoulDraft(seed);
  }
  if (wantRules || (!input.draft.agentsMd.trim() && (patch.name || patch.description))) {
    patch.agentsMd = buildAgentRulesDraft(seed);
  }

  const normalized = normalizeAgentDraftPatch(patch, input.candidates);
  const pruned = pruneAgentDraftPatch(input.draft, normalized.patch);
  const changes = describeAgentDraftChanges(input.draft, applyAgentDraftPatch(input.draft, pruned));
  const reply = changes.length
    ? `已按本地规则更新 ${changes.length} 项：${changes.map((c) => c.label).join("、")}。`
    : "这句话里没有识别到可落地的配置项。可以这样说：名称叫什么、负责什么、用哪个执行环境、要挂哪些技能。";
  return { reply, patch: pruned, warnings: normalized.warnings };
}

export type AgentDraftQuickRunner = (input: {
  projectPath: string;
  prompt: string;
  timeoutMs?: number;
  model?: string;
}) => Promise<string>;

/**
 * 一轮对话 → 配置补丁。模型优先，失败自动退回本地规则并带上提示，
 * 保证「无 Claude 环境 / 超时 / 输出不合法」时对话创建仍然可用。
 */
export async function requestAgentDraftPatch(
  input: {
    message: string;
    draft: AgentDraft;
    history?: AgentDraftChatTurn[];
    candidates: AgentDraftCandidates;
    projectPath?: string | null;
    model?: string | null;
  },
  deps: { runQuick?: AgentDraftQuickRunner } = {},
): Promise<AgentDraftChatResult> {
  const message = input.message.trim();
  const history = input.history ?? [];
  const fallback = (warning?: string): AgentDraftChatResult => {
    const local = inferAgentDraftFromChat(message, {
      draft: input.draft,
      candidates: input.candidates,
    });
    return {
      reply: local.reply,
      patch: local.patch,
      changes: describeAgentDraftChanges(
        input.draft,
        applyAgentDraftPatch(input.draft, local.patch),
      ),
      source: "rules",
      warnings: [...(warning ? [warning] : []), ...local.warnings],
    };
  };

  const projectPath = input.projectPath?.trim();
  if (!projectPath) return fallback("未找到可用工作目录，本轮按本地规则解析");

  const runQuick = deps.runQuick ?? runClaudeQuick;
  try {
    const raw = await runQuick({
      projectPath,
      prompt: buildAgentDraftPrompt({
        message,
        draft: input.draft,
        history,
        candidates: input.candidates,
      }),
      timeoutMs: AGENT_DRAFT_MODEL_TIMEOUT_MS,
      model: input.model ?? undefined,
    });
    const parsed = parseAgentDraftModelReply(raw, input.candidates);
    const pruned = pruneAgentDraftPatch(input.draft, parsed.patch);
    return {
      reply: parsed.reply,
      patch: pruned,
      changes: describeAgentDraftChanges(
        input.draft,
        applyAgentDraftPatch(input.draft, pruned),
      ),
      source: "model",
      warnings: parsed.warnings,
    };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return fallback(`模型解析失败（${detail.slice(0, 80)}），本轮按本地规则解析`);
  }
}

/** 草稿 → 技能绑定；已有绑定沿用原参数，只补新增项。 */
export function buildSkillBindings(
  ids: string[],
  candidates: AgentDraftSkillCandidate[],
  existing: CollabSkillBinding[] = [],
): CollabSkillBinding[] {
  return ids.flatMap((id) => {
    const current = existing.find((s) => s.id === id);
    if (current) return [current];
    const candidate = candidates.find((s) => s.id === id);
    return [
      {
        id,
        label: candidate?.label ?? id,
        sourcePath: candidate?.sourcePath ?? null,
        version: null,
        required: false,
        repositoryIds: [],
        params: null,
      },
    ];
  });
}

export function buildMcpBindings(
  serverIds: string[],
  candidates: AgentDraftMcpCandidate[],
  existing: CollabMcpBinding[] = [],
): CollabMcpBinding[] {
  return serverIds.flatMap((serverId) => {
    const current = existing.find((m) => m.serverId === serverId);
    if (current) return [current];
    const candidate = candidates.find((m) => m.serverId === serverId);
    return [
      {
        serverId,
        label: candidate?.label ?? serverId,
        tools: [],
        credentialRef: null,
        required: false,
        sourcePath: null,
      },
    ];
  });
}

export function buildKnowledgeRefs(
  resourceIds: string[],
  candidates: AgentDraftKnowledgeCandidate[],
  existing: CollabKnowledgeRef[] = [],
): CollabKnowledgeRef[] {
  return resourceIds.flatMap((resourceId) => {
    const current = existing.find((k) => k.resourceId === resourceId);
    if (current) return [current];
    const candidate = candidates.find((k) => k.resourceId === resourceId);
    return [
      {
        resourceId,
        pinnedVersion: null,
        label: candidate?.label ?? resourceId,
      },
    ];
  });
}

/** 草稿只覆盖它自己管理的字段；委派策略、模板溯源等仍由原配置决定。 */
export function applyAgentDraftToConfig(
  config: CollabAgentConfig,
  draft: AgentDraft,
  candidates: AgentDraftCandidates,
): CollabAgentConfig {
  return {
    ...config,
    scope: draft.scope,
    engineId: draft.engineId,
    model: draft.model,
    soulMd: draft.soulMd,
    agentsMd: draft.agentsMd,
    memoryPolicy: { ...draft.memory },
    runPolicy: { ...config.runPolicy, ...draft.run },
    skillBindings: buildSkillBindings(draft.skillIds, candidates.skills, config.skillBindings),
    mcpBindings: buildMcpBindings(draft.mcpServerIds, candidates.mcps, config.mcpBindings),
    knowledgeRefs: buildKnowledgeRefs(draft.knowledgeIds, candidates.knowledge, config.knowledgeRefs),
  };
}
