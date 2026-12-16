import {
  getClaudeHooksStatus,
  getClaudeMcpRuntimeHealth,
  getClaudeMcpStatus,
  listClaudeProjectSkills,
  listClaudeSubagents,
  listClaudeUserSkills,
  runClaudeCliCommand,
} from "./claude";
import { listAntigravityUserSkills } from "./antigravity";
import { listCodexUserSkills } from "./codex";
import {
  buildContextBreakdownSnapshot,
  formatContextTokenCount,
  loadContextOverheadEstimate,
} from "./claudeContextBreakdown";
import {
  formatContextStatusHint,
  getSessionContextMetrics,
} from "./claudeSessionContext";
import {
  claudePluginInstall,
  claudePluginListInstalled,
  claudePluginMarketBootstrap,
  claudePluginUninstall,
} from "./claudePluginMarket";
import { invalidateSlashCatalogCache } from "./slashCatalogCache";
import { resolveEngineSlashCatalogGroup } from "../constants/engineSlashCommands";
import type { SessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { ClaudeHookScopeData, ClaudeMcpItem, ClaudeSession } from "../types";
import { formatClaudeModelLabel } from "../utils/claudeModel";
import {
  formatInstalledPluginsMarkdown,
  formatPluginCliPassthrough,
  formatPluginMarketplaceAddResult,
  formatPluginMutateResult,
} from "../utils/formatComposerPluginOutput";
import {
  COMPOSER_GOAL_SUBCOMMAND_HELP,
  COMPOSER_LOCAL_SLASH_HELP,
  parseComposerLocalSlashCommand,
  prepareSlashCommandOutboundForEngine,
  resolveComposerPluginInstallRef,
  type ComposerGoalSlashCommand,
  type ComposerLocalSlashCommand,
  type ComposerPluginSlashCommand,
} from "../utils/composerLocalSlashCommand";
import { dispatchOpenModelPicker } from "./claudeModelProfiles";
import {
  clearCodexThreadGoal,
  getCodexThreadGoal,
  setCodexThreadGoal,
  type CodexThreadGoal,
  type CodexThreadGoalTarget,
} from "./codexRpc";
import {
  getCodexThreadGoalSnapshot,
  setCodexThreadGoalSnapshot,
} from "../stores/codexThreadGoalStore";
import {
  codexGoalStatusLabel,
  formatCodexGoalDuration,
  formatCodexGoalTokens,
} from "../utils/codexThreadGoal";

export {
  parseComposerLocalSlashCommand,
  prepareSlashCommandOutboundForEngine,
  COMPOSER_LOCAL_SLASH_HELP,
};

export interface ComposerLocalSlashDeps {
  sessionId: string;
  repositoryPath: string;
  repositoryName?: string;
  session?: ClaudeSession | null;
  /** 已解析的当前会话执行引擎（含继承自工作区/全局默认引擎的情况）。 */
  executionEngine?: SessionExecutionEngine | null;
  compactSessionHistory?: (sessionId: string, prompt?: string) => void | Promise<void>;
  clearSessionHistory?: (sessionId: string) => void | Promise<void>;
  createNewSession?: () => void | Promise<void>;
  /**
   * `/goal <文本>`：设置持久目标并开启 Codex 回合（由 composer 注入 send 链路）。
   * displayPrompt 用于复用已展示的用户气泡（如 `/goal resume`），不影响目标正文。
   */
  startCodexGoal?: (objective: string, displayPrompt?: string) => void | Promise<void>;
}

async function loadInstalledPlugins(repositoryPath: string | null | undefined) {
  try {
    return await claudePluginListInstalled(repositoryPath);
  } catch {
    return [];
  }
}

async function executePluginCommand(
  command: ComposerPluginSlashCommand,
  repositoryPath?: string | null,
): Promise<string> {
  if (command.action === "list") {
    const rows = await claudePluginListInstalled(repositoryPath);
    return ["## 已安装插件", "", formatInstalledPluginsMarkdown(rows)].join("\n");
  }

  if (command.action === "marketplace_add") {
    const source = command.marketplaceSource?.trim();
    if (!source) throw new Error("请提供市场源，例如 /plugin marketplace add owner/repo");
    const out = await runClaudeCliCommand(
      ["plugin", "marketplace", "add", source],
      repositoryPath,
      { timeoutMs: 600_000 },
    );
    const installed = await loadInstalledPlugins(repositoryPath);
    return formatPluginMarketplaceAddResult({
      source,
      cliOutput: out.trim() || `Successfully added marketplace from ${source}`,
      installed,
    });
  }

  if (command.action === "marketplace_update") {
    const out = await runClaudeCliCommand(
      ["plugin", "marketplace", "update"],
      repositoryPath,
      { timeoutMs: 600_000 },
    );
    const installed = await loadInstalledPlugins(repositoryPath);
    return formatPluginMutateResult({
      action: "update",
      cliOutput: out.trim() || "Successfully refreshed plugin marketplaces.",
      installed,
    });
  }

  if (command.action === "cli") {
    const args = command.cliArgs ?? [];
    if (args.length === 0) {
      throw new Error("请提供 /plugin 子命令");
    }
    const out = await runClaudeCliCommand(["plugin", ...args], repositoryPath, { timeoutMs: 600_000 });
    return formatPluginCliPassthrough(out.trim(), args);
  }

  const installRef = resolveComposerPluginInstallRef(command.installRef ?? "");
  const scope = command.scope;

  if (command.action === "install") {
    const out = await claudePluginInstall(installRef, scope, repositoryPath);
    const installed = await loadInstalledPlugins(repositoryPath);
    invalidateSlashCatalogCache();
    return formatPluginMutateResult({
      action: "install",
      installRef,
      scope,
      cliOutput: out.trim() || `Successfully installed ${installRef}`,
      installed,
      extraNote: "新开 Claude 会话后生效。",
    });
  }

  if (command.action === "uninstall") {
    const out = await claudePluginUninstall(installRef, scope, repositoryPath);
    const installed = await loadInstalledPlugins(repositoryPath);
    invalidateSlashCatalogCache();
    return formatPluginMutateResult({
      action: "uninstall",
      installRef,
      scope,
      cliOutput: out.trim() || `Successfully uninstalled ${installRef}`,
      installed,
    });
  }

  const cliVerb = command.action === "enable" ? "enable" : "disable";
  const out = await runClaudeCliCommand(
    ["plugin", cliVerb, installRef, "--scope", scope],
    repositoryPath,
    { timeoutMs: 120_000 },
  );
  const installed = await loadInstalledPlugins(repositoryPath);
  invalidateSlashCatalogCache();
  return formatPluginMutateResult({
    action: command.action,
    installRef,
    scope,
    cliOutput: out.trim() || `Successfully ${cliVerb}d ${installRef}`,
    installed,
  });
}

function mcpScopeLabel(scope: ClaudeMcpItem["scope"]): string {
  switch (scope) {
    case "user":
      return "用户";
    case "local":
      return "本地";
    case "project":
      return "项目";
    case "plugin":
      return "插件";
    default:
      return scope;
  }
}

function formatMcpItem(item: ClaudeMcpItem, healthByName: Map<string, string>): string {
  const runtime = healthByName.get(item.name);
  const runtimeLabel =
    runtime === "connected" ? "运行中" : runtime === "failed" ? "连接失败" : "未检测";
  const enabled = item.enabled ? "已启用" : "已禁用";
  const tools = item.tools.length > 0 ? ` · 工具 ${item.tools.length} 个` : "";
  return `• ${item.name}（${mcpScopeLabel(item.scope)} · ${enabled} · ${runtimeLabel}${tools}）`;
}

async function formatMcpList(repositoryPath: string): Promise<string> {
  const [status, health] = await Promise.all([
    getClaudeMcpStatus(repositoryPath),
    getClaudeMcpRuntimeHealth(repositoryPath).catch(
      () => [] as Awaited<ReturnType<typeof getClaudeMcpRuntimeHealth>>,
    ),
  ]);
  const healthByName = new Map(health.map((row) => [row.name, row.status]));
  const sections: Array<{ title: string; items: ClaudeMcpItem[] }> = [
    { title: "用户级", items: status.user },
    { title: "项目本地", items: status.local },
    { title: "项目共享", items: status.projectShared },
    { title: "插件 MCP", items: status.pluginMcp },
    { title: "旧版用户设置", items: status.legacyUserSettings },
    { title: "旧版项目设置", items: status.legacyProjectSettings },
  ];
  const lines: string[] = ["MCP 服务列表："];
  let total = 0;
  for (const section of sections) {
    if (section.items.length === 0) continue;
    lines.push("", `【${section.title}】`);
    for (const item of section.items) {
      lines.push(formatMcpItem(item, healthByName));
      total += 1;
    }
  }
  if (total === 0) {
    lines.push("（未配置 MCP）");
  }
  lines.push("", "在 Wise 中管理：创作 → MCP，或使用 Claude Code 工具面板。");
  return lines.join("\n");
}

async function formatSkillsList(
  repositoryPath: string,
  executionEngine: SessionExecutionEngine = "claude",
): Promise<string> {
  // 按执行环境识别用户级全局技能：Codex 扫描 `~/.codex/skills` 等，
  // Antigravity 扫描 `~/.gemini/config/skills` 等，其余引擎展示 Claude 用户级技能。
  const catalogGroup = resolveEngineSlashCatalogGroup(executionEngine);
  const isCodexEngine = catalogGroup === "codex";
  const isAntigravityEngine = catalogGroup === "antigravity";
  const [userSkills, projectSkills] = await Promise.all([
    isCodexEngine
      ? listCodexUserSkills()
      : isAntigravityEngine
        ? listAntigravityUserSkills()
        : listClaudeUserSkills(),
    listClaudeProjectSkills(repositoryPath),
  ]);
  const lines: string[] = ["Skills 列表："];
  if (userSkills.length > 0) {
    lines.push(
      "",
      isCodexEngine
        ? "【用户级 Codex Skills（~/.codex/skills 等）】"
        : isAntigravityEngine
          ? "【用户级 Antigravity Skills（~/.gemini/config/skills 等）】"
          : "【用户级 ~/.claude/skills】",
    );
    for (const skill of userSkills) {
      const desc = skill.description?.trim();
      lines.push(`• ${skill.name}${desc ? ` — ${desc}` : ""}`);
    }
  }
  if (!isCodexEngine && !isAntigravityEngine && projectSkills.length > 0) {
    lines.push("", "【项目级 .claude/skills】");
    for (const skill of projectSkills) {
      const desc = skill.description?.trim();
      const kind = skill.entryKind === "command" ? "命令" : "技能";
      lines.push(`• ${skill.name}（${kind}）${desc ? ` — ${desc}` : ""}`);
    }
  }
  if (userSkills.length === 0 && projectSkills.length === 0) {
    lines.push("（未发现 Skills）");
  }
  lines.push("", "在 Wise 中管理：创作 → Skills Hub。");
  return lines.join("\n");
}

function summarizeHookScope(title: string, scope: ClaudeHookScopeData): string[] {
  const lines: string[] = [];
  const eventNames = Object.keys(scope.hooks);
  if (scope.disableAllHooks) {
    lines.push(`【${title}】全部 Hook 已禁用`);
    return lines;
  }
  if (eventNames.length === 0) {
    return lines;
  }
  let handlerCount = 0;
  for (const groups of Object.values(scope.hooks)) {
    for (const group of groups) {
      handlerCount += group.hooks.length;
    }
  }
  lines.push(`【${title}】${eventNames.length} 个事件 · ${handlerCount} 条处理器`);
  for (const event of eventNames.sort()) {
    const groups = scope.hooks[event] ?? [];
    const count = groups.reduce((sum, g) => sum + g.hooks.length, 0);
    lines.push(`  • ${event}（${count}）`);
  }
  return lines;
}

async function formatHooksList(repositoryPath: string): Promise<string> {
  const status = await getClaudeHooksStatus(repositoryPath);
  const lines: string[] = ["Hook 配置摘要："];
  lines.push(
    ...summarizeHookScope("用户级", status.user),
    ...summarizeHookScope("项目级", status.project),
    ...summarizeHookScope("本地", status.local),
    ...(status.plugins ?? []).flatMap((scope, index) =>
      summarizeHookScope(`插件${(status.plugins?.length ?? 0) > 1 ? ` ${index + 1}` : ""}`, scope),
    ),
  );
  if (lines.length === 1) {
    lines.push("（未配置 Hook）");
  }
  lines.push("", "在 Wise 中编辑：默认配置 → Claude Hooks。");
  return lines.join("\n");
}

async function formatAgentsList(repositoryPath: string): Promise<string> {
  const agents = await listClaudeSubagents(repositoryPath);
  if (agents.length === 0) {
    return "子代理列表：\n（未发现 .claude/agents 配置）\n\n在 Wise 中管理：Claude Code 工具 → 子代理。";
  }
  const lines = ["子代理列表："];
  for (const agent of agents) {
    const active = agent.isActive ? " · 活跃" : "";
    const desc = agent.description?.trim();
    lines.push(`• ${agent.name}（${agent.scope}${active}）${desc ? ` — ${desc}` : ""}`);
  }
  lines.push("", "运行中任务与团队：侧栏「我的团队」。");
  return lines.join("\n");
}

function formatSessionStatus(session: ClaudeSession): string {
  const model = formatClaudeModelLabel(session.model);
  const claudeId = session.claudeSessionId?.trim() || "（尚未建立）";
  const msgCount = session.messages.length;
  const statusMap: Record<ClaudeSession["status"], string> = {
    idle: "空闲",
    connecting: "连接中",
    running: "运行中",
    completed: "已完成",
    cancelled: "已取消",
    error: "错误",
  };
  return [
    "当前会话状态：",
    `• 标签 ID：${session.id}`,
    `• Claude session_id：${claudeId}`,
    `• 模型：${model}`,
    `• 状态：${statusMap[session.status] ?? session.status}`,
    `• 消息条数：${msgCount}`,
    `• 仓库：${session.repositoryName || session.repositoryPath}`,
    session.diskTranscriptPartial ? "• 历史：仅加载部分 transcript（可点「加载完整历史」）" : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 解析 `/ultracode` 命令对应的 per-session 切换动作。
 *
 * 优先级由调用方维护：
 *   - explicitFollowUp（`ultracodePrompt` 非空字符串）→ 写 true
 *   - explicitOff（`ultracodePrompt === ""`）            → 写 false
 *   - 纯 toggle（`ultracodePrompt === null`）            → 按当前态反转：
 *       - 当前为 true（override 或全局）→ 清除 override，回到 follow global
 *       - 当前为 false                 → 写 true
 *
 * 当 `globalUltracodeEnabled` 为 true 但 override 未设时，"toggle 后剥 undef"
 * 行为等价于"无视觉变化"——这是预期：用户意图是关掉本会话的 ultracode，
 * 但全局态下 per-session 无法表达"显式关闭全局"，只能回到 follow global。
 * 如需"本会话显式关闭全局 ultracode"，应输入 `/ultracode off`。
 */
export function resolveUltracodeToggleDecision(input: {
  command: ComposerLocalSlashCommand & { kind: "ultracode" };
  session: Pick<ClaudeSession, "ultracodeEnabled"> | null | undefined;
  globalUltracodeEnabled: boolean;
}): { next: boolean | null; prompt: string | null } {
  const { command, session, globalUltracodeEnabled } = input;
  const prompt = command.ultracodePrompt;
  if (prompt !== undefined && prompt !== null) {
    if (prompt === "") {
      return { next: false, prompt: null };
    }
    return { next: true, prompt };
  }
  const currentlyActive =
    typeof session?.ultracodeEnabled === "boolean"
      ? session.ultracodeEnabled
      : globalUltracodeEnabled;
  return {
    next: currentlyActive ? null : true,
    prompt: null,
  };
}

async function formatContextUsage(
  session: ClaudeSession,
  detailed: boolean,
): Promise<string> {
  const metrics = getSessionContextMetrics(session);
  const hint = formatContextStatusHint(metrics);
  const lines = [
    "## 上下文占用（Wise 估算）",
    `约 ${formatContextTokenCount(metrics.estimatedTokens)} tokens（${metrics.ctxPercent}%）`,
  ];
  if (hint) {
    lines.push(hint);
  }
  if (!detailed) {
    lines.push("", "发送 /context all 查看分类明细。");
    return lines.join("\n");
  }

  const overhead = await loadContextOverheadEstimate(session.repositoryPath);
  const snapshot = buildContextBreakdownSnapshot(session, overhead, metrics);
  lines.push("", "### 分类明细");
  for (const category of snapshot.categories) {
    if (category.tokens <= 0) continue;
    lines.push(`• ${category.label}：${formatContextTokenCount(category.tokens)}`);
  }
  if (snapshot.estimated) {
    lines.push("", "（基于本地配置与消息估算，非 Claude TUI 实测）");
  }
  return lines.join("\n");
}

function pendingLabelFor(command: ComposerLocalSlashCommand): string {
  switch (command.kind) {
    case "plugin": {
      const plugin = command.plugin;
      if (!plugin) return "正在处理插件命令…";
      if (plugin.action === "install") return `正在安装插件 ${plugin.installRef ?? ""}…`;
      if (plugin.action === "uninstall") return `正在卸载插件 ${plugin.installRef ?? ""}…`;
      if (plugin.action === "enable") return `正在启用插件 ${plugin.installRef ?? ""}…`;
      if (plugin.action === "disable") return `正在禁用插件 ${plugin.installRef ?? ""}…`;
      if (plugin.action === "marketplace_add") {
        return `正在添加插件市场…`;
      }
      if (plugin.action === "marketplace_update") return "正在刷新插件市场…";
      if (plugin.action === "cli") {
        return `正在执行 claude plugin ${plugin.cliArgs?.join(" ") ?? ""}…`;
      }
      return "正在读取已安装插件…";
    }
    case "compact":
      return "正在执行 /compact 压缩会话历史…";
    case "clear":
      return "正在清空当前会话…";
    case "mcp":
      return "正在读取 MCP 配置…";
    case "skills":
      return "正在扫描 Skills…";
    case "hooks":
      return "正在读取 Hook 配置…";
    case "agents":
      return "正在读取子代理配置…";
    case "status":
      return "正在读取会话状态…";
    case "context":
      return command.contextDetailed ? "正在计算上下文明细…" : "正在计算上下文占用…";
    case "doctor":
      return "正在运行 claude doctor…";
    case "reload_plugins":
      return "正在刷新插件市场…";
    case "reload_skills":
      return "正在重新扫描 Skills…";
    case "redirect":
      return command.redirectMessage ?? "该命令需在 Wise 中通过替代入口完成。";
    case "models":
      return "正在打开模型切换面板…";
    case "config":
      return [
        "Claude Code 交互式 /config 在 Wise 嵌入式会话中不可用。",
        "请在 Wise 顶栏「默认配置」中管理 Claude 连接、模型、FCC 与相关设置。",
        "插件：创作 → 插件市场；MCP：创作 → MCP；Skills：创作 → Skills Hub。",
      ].join("\n");
    case "ultracode":
      return ""; // 由 caller 同步写 store，无需 spinner 文案
    case "goal":
      // 目标命令与普通消息一致：只落用户气泡 + 回合输出，不插「正在同步…」这类状态提示。
      return "";
    default:
      return "正在处理命令…";
  }
}

export function composerLocalSlashPendingMessage(command: ComposerLocalSlashCommand): string | null {
  if (
    command.kind === "help" ||
    command.kind === "config" ||
    // `/goal` 与普通消息一致：只写用户气泡 + 回合输出，不插「正在同步…」提示。
    command.kind === "goal" ||
    command.kind === "compact" ||
    command.kind === "clear" ||
    command.kind === "new" ||
    command.kind === "redirect" ||
    command.kind === "models"
  ) {
    return null;
  }
  return pendingLabelFor(command);
}

/**
 * 该命令会自己去开一轮 Codex 回合（`/goal <文本>`、`/goal resume`）。
 * 这类命令的用户气泡由发送链路按普通消息写入，composer 不能再补一次，否则会出现两条相同气泡。
 */
export function composerLocalSlashDispatchesTurn(
  command: ComposerLocalSlashCommand,
): boolean {
  if (command.kind !== "goal") return false;
  // 参数非法时只回本地提示，不会真正开回合 → 气泡仍需 composer 自己写。
  if (command.goal?.usageError) return false;
  const action = command.goal?.action;
  return action === "set" || action === "resume";
}

function formatCodexGoalMarkdown(
  goal: CodexThreadGoal | null,
  heading: string,
  sessionRunning: boolean,
): string {
  if (!goal) {
    return [
      `## ${heading}`,
      "",
      "当前会话尚未设置持久目标。",
      "",
      COMPOSER_GOAL_SUBCOMMAND_HELP,
    ].join("\n");
  }
  return [
    `## ${heading}`,
    "",
    `- 目标：${goal.objective}`,
    `- 状态：${codexGoalStatusLabel(goal.status, sessionRunning)}`,
    `- Token：${formatCodexGoalTokens(goal)}`,
    `- 用时：${formatCodexGoalDuration(goal.timeUsedSeconds)}`,
    `- 线程：${goal.threadId || "（未绑定）"}`,
    "",
    "管理：/goal pause · /goal resume · /goal budget 50k · /goal complete · /goal clear",
  ].join("\n");
}

const GOAL_ACTION_HEADINGS: Record<string, string> = {
  set: "已设置 Codex 持久目标",
  pause: "已暂停 Codex 持久目标",
  resume: "已继续 Codex 持久目标",
  complete: "已标记 Codex 持久目标完成",
  budget: "已更新 Codex 目标 token 预算",
};

async function executeGoalCommand(
  command: ComposerGoalSlashCommand,
  deps: ComposerLocalSlashDeps,
): Promise<string | null> {
  if (command.usageError) return command.usageError;
  const session = deps.session;
  const effectiveEngine = deps.executionEngine ?? session?.executionEngine;
  if (resolveEngineSlashCatalogGroup(effectiveEngine) !== "codex") {
    return "「/goal」仅支持 Codex 引擎会话。请把会话引擎切换为 Codex 后重试。";
  }

  const projectPath = (deps.repositoryPath || session?.repositoryPath || "").trim();
  const threadId = (session?.claudeSessionId ?? "").trim() || null;
  const target: CodexThreadGoalTarget = { sessionId: deps.sessionId, threadId, projectPath };
  const sessionRunning = session?.status === "running" || session?.status === "connecting";
  const isQuery =
    command.action === "status" ||
    (command.action === "budget" && command.tokenBudget === undefined);

  // 只读查询不冷启动 app-server：尚无线程时直接用本地投影回答。
  if (isQuery && !threadId) {
    return formatCodexGoalMarkdown(
      getCodexThreadGoalSnapshot(deps.sessionId),
      "Codex 持久目标",
      sessionRunning,
    );
  }
  // 没有线程就不存在服务端目标；避免为查询/暂停/清除冷启动空线程。
  if (!threadId && command.action !== "set") {
    return command.action === "clear"
      ? "当前会话没有可清除的持久目标。"
      : "当前会话尚未设置持久目标。请先用 /goal <目标文本> 设置。";
  }
  if (!projectPath) {
    throw new Error("缺少项目路径，无法连接 Codex app-server");
  }

  if (command.action === "clear") {
    const cleared = await clearCodexThreadGoal(target);
    setCodexThreadGoalSnapshot(deps.sessionId, null);
    return cleared ? "已清除 Codex 持久目标。" : "当前会话没有可清除的持久目标。";
  }

  if (isQuery) {
    const goal = await getCodexThreadGoal(target);
    setCodexThreadGoalSnapshot(deps.sessionId, goal);
    return formatCodexGoalMarkdown(goal, "Codex 持久目标", sessionRunning);
  }

  if (command.action === "set") {
    const objective = command.objective?.trim();
    if (!objective) throw new Error("目标内容为空。用法：/goal <目标文本>。");
    // 对齐 Codex CLI available_during_task：回合运行中更新目标直接走共享 RPC，
    // 避免被会话忙锁拦截或重复开启新回合。
    if (sessionRunning && threadId) {
      const goal = await setCodexThreadGoal(target, { objective, status: "active" });
      setCodexThreadGoalSnapshot(deps.sessionId, goal);
      return formatCodexGoalMarkdown(goal, GOAL_ACTION_HEADINGS.set, sessionRunning);
    }
    // 空闲态由 app-server 自动开启 turn，必须走正常回合链路才能把输出流进会话。
    if (!deps.startCodexGoal) {
      throw new Error("当前环境不支持 /goal，请在 Codex 会话输入框中使用。");
    }
    await deps.startCodexGoal(objective, `/goal ${objective}`);
    return null;
  }

  // 状态/预算类操作要求已有目标，避免 app-server 建出空目标。
  const existing = await getCodexThreadGoal(target);
  if (!existing) {
    setCodexThreadGoalSnapshot(deps.sessionId, null);
    return "当前会话尚未设置持久目标。请先用 /goal <目标文本> 设置。";
  }
  if (command.action === "resume" && deps.startCodexGoal && !sessionRunning) {
    // 空闲态走正常回合链路（底层通过 thread/goal/set active 立即恢复并流式消费输出）。
    await deps.startCodexGoal(existing.objective, "/goal resume");
    return null;
  }
  const patch =
    command.action === "pause"
      ? { status: "paused" as const }
      : command.action === "resume"
        ? { status: "active" as const }
        : command.action === "complete"
          ? { status: "complete" as const }
          : { tokenBudget: command.tokenBudget ?? null };
  const goal = await setCodexThreadGoal(target, patch);
  setCodexThreadGoalSnapshot(deps.sessionId, goal);
  return formatCodexGoalMarkdown(
    goal,
    GOAL_ACTION_HEADINGS[command.action] ?? "Codex 持久目标",
    sessionRunning,
  );
}

export async function executeComposerLocalSlashCommand(
  command: ComposerLocalSlashCommand,
  deps: ComposerLocalSlashDeps,
): Promise<string | null> {
  const { sessionId, repositoryPath, session } = deps;

  switch (command.kind) {
    case "redirect":
      return command.redirectMessage ?? "该命令在嵌入式会话中不可用。";

    case "plugin":
      if (!command.plugin) throw new Error("插件命令解析失败");
      return executePluginCommand(command.plugin, repositoryPath);

    case "compact": {
      if (!deps.compactSessionHistory) {
        throw new Error("当前会话不支持 /compact");
      }
      await deps.compactSessionHistory(sessionId, command.raw.trim());
      return null;
    }

    case "clear": {
      if (!deps.clearSessionHistory) throw new Error("当前环境不支持 /clear");
      await deps.clearSessionHistory(sessionId);
      return null;
    }

    case "new": {
      if (!deps.createNewSession) throw new Error("当前环境不支持 /new");
      await deps.createNewSession();
      return null;
    }

    case "mcp":
      return formatMcpList(repositoryPath);

    case "skills":
      return formatSkillsList(
        repositoryPath,
        deps.executionEngine ?? deps.session?.executionEngine,
      );

    case "hooks":
      return formatHooksList(repositoryPath);

    case "agents":
      return formatAgentsList(repositoryPath);

    case "status": {
      if (!session) {
        throw new Error("无法读取当前会话状态");
      }
      return formatSessionStatus(session);
    }

    case "context": {
      if (!session) {
        throw new Error("无法计算上下文占用");
      }
      return formatContextUsage(session, command.contextDetailed === true);
    }

    case "doctor": {
      const out = await runClaudeCliCommand(["doctor"], repositoryPath, { timeoutMs: 300_000 });
      return out.trim() || "claude doctor 已完成，无额外输出。";
    }

    case "reload_plugins": {
      await claudePluginMarketBootstrap();
      invalidateSlashCatalogCache();
      return "已刷新插件市场缓存。请新开 Claude 会话以加载最新插件。";
    }

    case "reload_skills": {
      const out = await runClaudeCliCommand(["-p", "/reload-skills"], repositoryPath, {
        timeoutMs: 60_000,
      });
      return out.trim() || "已重新扫描 Skills 目录。";
    }

    case "help":
      return COMPOSER_LOCAL_SLASH_HELP;

    case "models":
      dispatchOpenModelPicker();
      return "模型切换面板已打开。";

    case "goal":
      if (!command.goal) throw new Error("目标命令解析失败");
      return executeGoalCommand(command.goal, deps);

    case "config":
      return pendingLabelFor(command);

    default:
      throw new Error("不支持的本地斜杠命令");
  }
}
