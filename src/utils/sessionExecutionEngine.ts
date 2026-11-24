import {
  normalizeSessionExecutionEngine,
  SESSION_EXECUTION_ENGINE_LABELS,
  type SessionExecutionEngine,
} from "../constants/sessionExecutionEngine";
import { getCachedDefaultExecutionEngine } from "../services/wiseDefaultConfigStore";
import type { PaneClaudeProxyRoute, PaneRuntimeOverride } from "../types/paneRuntimeOverride";
import type { EmployeeItem, Repository } from "../types";
import { normalizeEmployeeBindingName } from "./employeeBindingName";
import { parseExecutionEnvironmentWorkerRepositoryName } from "./executionEnvironmentDispatch";
import { isProjectRootSessionDisplayName, normalizeRepositoryPathKey } from "./repositoryMainSessionBinding";
import { extractBoundEmployeeNameFromDisplay } from "./sessionOwnerHints";

function findEnabledEmployeeByBindingName(
  employees: readonly EmployeeItem[],
  bindingName: string,
): EmployeeItem | undefined {
  const target = normalizeEmployeeBindingName(bindingName);
  if (!target) return undefined;
  return employees.find(
    (employee) =>
      employee.enabled && normalizeEmployeeBindingName(employee.name) === target,
  );
}

type ClaudeSessionLike = {
  repositoryPath: string;
  repositoryName: string;
  /** 标签级引擎覆盖（@引擎新建会话等）。 */
  executionEngine?: SessionExecutionEngine;
};

/** 多屏 spawn 时各窗格绑定的 session / repository（与 PaneSlot 子集一致）。 */
export interface SessionPaneSpawnContext {
  activeSessionId?: string | null;
  /** 主窗格 chatContextRepository；extra 槽位 repositoryId 为空时的回退。 */
  chatContextRepository?: Repository | null;
  /** 主窗格（Pane 0）运行时覆盖。 */
  primaryPaneRuntime?: PaneRuntimeOverride | null;
  extraPanes?: readonly {
    sessionId: string | null;
    repositoryId: number | null;
    executionEngine?: SessionExecutionEngine;
    claudeProxyRoute?: PaneClaudeProxyRoute;
  }[];
}

/** 与 ClaudeChat composer 一致的会话所属仓库（侧栏选中或路径匹配）。 */
export function resolveChatContextRepository(
  session: ClaudeSessionLike,
  repositories: readonly Repository[],
  activeRepository?: Repository | null,
): Repository | null {
  if (activeRepository) return activeRepository;
  const pathKey = normalizeRepositoryPathKey(session.repositoryPath ?? "");
  return repositories.find((item) => normalizeRepositoryPathKey(item.path) === pathKey) ?? null;
}

/** 派发路径与 Composer 展示使用同一套仓库/引擎解析，避免 UI 为 Cursor 却仍 spawn Claude。 */
export function resolveEngineForSession(
  session: ClaudeSessionLike,
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  activeRepository?: Repository | null,
  defaultEngine?: SessionExecutionEngine,
): SessionExecutionEngine {
  const chatRepo = resolveChatContextRepository(session, repositories, activeRepository);
  return resolveSessionExecutionEngine(
    session,
    repositories,
    employees,
    chatRepo,
    defaultEngine,
  );
}

export function resolveRepositoryPathForSessionExecution(
  session: ClaudeSessionLike,
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  activeRepository?: Repository | null,
): string {
  const chatRepo = resolveChatContextRepository(session, repositories, activeRepository);
  return resolveExecutionRepositoryPath(session, repositories, employees, chatRepo);
}

/** 按会话路径/名称解析所属仓库；不依赖窗口焦点或侧栏选中（多窗格 spawn 用）。 */
export function resolveSessionOwnedRepository(
  session: ClaudeSessionLike,
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
): Repository | null {
  return resolveExecutionEngineRepository(session, repositories, employees, null);
}

/**
 * 解析会话在多屏布局中的仓库上下文：extra 槽位 repositoryId → 主窗格 chatContext → 会话自有仓库。
 * 与 ClaudeMultiPaneGrid / ClaudeChat 的 activeRepository 传递规则一致。
 */
export function resolveSessionPaneContextRepository(
  session: ClaudeSessionLike & { id?: string },
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  paneContext?: SessionPaneSpawnContext | null,
): Repository | null {
  const sessionId = typeof session.id === "string" ? session.id.trim() : "";

  if (paneContext && sessionId) {
    for (const slot of paneContext.extraPanes ?? []) {
      if (slot.sessionId?.trim() !== sessionId) continue;
      if (slot.repositoryId != null) {
        const byId = repositories.find((item) => item.id === slot.repositoryId);
        if (byId) return byId;
      }
      if (paneContext.chatContextRepository) return paneContext.chatContextRepository;
      break;
    }

    if (
      paneContext.activeSessionId?.trim() === sessionId &&
      paneContext.chatContextRepository
    ) {
      return paneContext.chatContextRepository;
    }
  }

  return resolveSessionOwnedRepository(session, repositories, employees);
}

export function resolvePaneRuntimeOverrideForSession(
  session: ClaudeSessionLike & { id?: string },
  paneContext?: SessionPaneSpawnContext | null,
): PaneRuntimeOverride | null {
  const sessionId = typeof session.id === "string" ? session.id.trim() : "";
  if (!paneContext || !sessionId) return null;

  if (paneContext.activeSessionId?.trim() === sessionId && paneContext.primaryPaneRuntime) {
    const primary = paneContext.primaryPaneRuntime;
    if (primary.executionEngine || primary.claudeProxyRoute) {
      return primary;
    }
  }

  for (const slot of paneContext.extraPanes ?? []) {
    if (slot.sessionId?.trim() !== sessionId) continue;
    if (slot.executionEngine || slot.claudeProxyRoute) {
      return {
        executionEngine: slot.executionEngine,
        claudeProxyRoute: slot.claudeProxyRoute,
      };
    }
    break;
  }

  return null;
}

/** 多屏窗格 Claude spawn 是否绕过 Wise 内置 Anthropic 代理注入。 */
export function resolveClaudeProxyBypassForSessionSpawn(
  session: ClaudeSessionLike & { id?: string },
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  paneContext?: SessionPaneSpawnContext | null,
): boolean {
  const engine = resolveEngineForSessionSpawn(session, repositories, employees, paneContext);
  if (engine !== "claude") return false;
  const override = resolvePaneRuntimeOverrideForSession(session, paneContext);
  return override?.claudeProxyRoute === "bypass";
}

/** 多窗格 / 多窗口 spawn：各会话按所在窗格 executionEngine 路由，不受其它窗格焦点影响。 */
export function resolveEngineForSessionSpawn(
  session: ClaudeSessionLike & { id?: string },
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  paneContext?: SessionPaneSpawnContext | null,
): SessionExecutionEngine {
  const override = resolvePaneRuntimeOverrideForSession(session, paneContext);
  if (override?.executionEngine) {
    return normalizeSessionExecutionEngine(override.executionEngine);
  }
  const contextRepo = resolveSessionPaneContextRepository(
    session,
    repositories,
    employees,
    paneContext,
  );
  return resolveSessionExecutionEngine(session, repositories, employees, contextRepo);
}

export function resolveRepositoryPathForSessionSpawn(
  session: ClaudeSessionLike & { id?: string },
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  paneContext?: SessionPaneSpawnContext | null,
): string {
  const contextRepo = resolveSessionPaneContextRepository(
    session,
    repositories,
    employees,
    paneContext,
  );
  return resolveExecutionRepositoryPath(session, repositories, employees, contextRepo);
}

/** 解析执行引擎配置应写入/读取的仓库（成员会话返回 null，走员工配置）。 */
export function resolveExecutionEngineRepository(
  session: ClaudeSessionLike,
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  activeRepository?: Repository | null,
): Repository | null {
  const employeeName = extractBoundEmployeeNameFromDisplay(session.repositoryName ?? "");
  if (employeeName) {
    if (findEnabledEmployeeByBindingName(employees, employeeName)) return null;
  }

  const pathKey = normalizeRepositoryPathKey(session.repositoryPath ?? "");
  const byPath = repositories.find((item) => normalizeRepositoryPathKey(item.path) === pathKey);
  if (byPath) return byPath;

  const namePrefix = session.repositoryName.split("/")[0]?.trim() ?? "";
  if (namePrefix && !isProjectRootSessionDisplayName(namePrefix)) {
    const byName = repositories.find((item) => item.name.trim() === namePrefix);
    if (byName) return byName;
  }

  if (activeRepository) return activeRepository;

  return null;
}

export function resolveSessionExecutionEngine(
  session: ClaudeSessionLike,
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  activeRepository?: Repository | null,
  defaultEngine?: SessionExecutionEngine,
): SessionExecutionEngine {
  const sessionEngine = session.executionEngine?.trim();
  if (sessionEngine) {
    return normalizeSessionExecutionEngine(sessionEngine);
  }

  const execWorker = parseExecutionEnvironmentWorkerRepositoryName(session.repositoryName ?? "");
  if (execWorker) {
    return normalizeSessionExecutionEngine(execWorker.engine);
  }

  const employeeName = extractBoundEmployeeNameFromDisplay(session.repositoryName ?? "");
  if (employeeName) {
    const match = findEnabledEmployeeByBindingName(employees, employeeName);
    if (match) {
      return normalizeSessionExecutionEngine(match.executionEngine);
    }
  }

  const repo = resolveExecutionEngineRepository(session, repositories, employees, activeRepository);
  const repoEngine = repo?.executionEngine?.trim();
  if (repoEngine) return normalizeSessionExecutionEngine(repoEngine);
  return defaultEngine
    ? normalizeSessionExecutionEngine(defaultEngine)
    : getCachedDefaultExecutionEngine();
}

/** Cursor/Codex 执行 cwd：优先匹配 session 路径的仓库，否则回退 activeRepository。 */
export function resolveExecutionRepositoryPath(
  session: ClaudeSessionLike,
  repositories: readonly Repository[],
  employees: readonly EmployeeItem[],
  activeRepository?: Repository | null,
): string {
  const pathKey = normalizeRepositoryPathKey(session.repositoryPath ?? "");
  const byPath = repositories.find((item) => normalizeRepositoryPathKey(item.path) === pathKey);
  if (byPath?.path?.trim()) return byPath.path.trim();

  const repo = resolveExecutionEngineRepository(session, repositories, employees, activeRepository);
  if (repo?.path?.trim()) return repo.path.trim();

  return session.repositoryPath.trim();
}

/** Cursor / Codex / OpenCode 以 Wise 标签 id 作为磁盘 transcript 与 cancel 的 session key。 */
export function usesWiseTabIdForDiskTranscript(engine: SessionExecutionEngine): boolean {
  return (
    engine === "cursor" ||
    engine === "codex" ||
    engine === "codex-rpc" ||
    engine === "opencode" ||
    engine === "qoder" ||
    engine === "deepseek" ||
    engine === "codebuddy"
  );
}

/**
 * transcript 落盘位置：`cursor` 指 `~/.wise/cursor-runs`，`codex_rpc` 指 `~/.wise/codex-runs`，`claude` 指 `~/.claude/projects`。
 * 会话可能先由某个引擎写盘、之后仓库执行引擎被改成另一个，故来源与当前引擎不是一一绑定。
 */
export type DiskTranscriptSource =
  | "cursor"
  | "codex_rpc"
  | "claude"
  /** 外部 CLI 自己的原生会话存储（`~/.codex/sessions`）。 */
  | "native_codex"
  /** 外部 CLI 自己的原生会话存储（`~/.dsh/sessions`）。 */
  | "native_deepseek"
  /** 外部 Cursor ACP 会话（`~/.cursor/acp-sessions`；转录优先回读 Wise cursor-runs）。 */
  | "native_cursor";

export function resolveDiskTranscriptSource(
  engine: SessionExecutionEngine,
): DiskTranscriptSource {
  if (engine === "cursor") return "cursor";
  if (engine === "codex-rpc") return "codex_rpc";
  return "claude";
}

/**
 * 当前引擎对应的落盘目录优先，其余目录兜底。
 *
 * Composer 可临时切到 Codex RPC / Cursor，而仓库 `executionEngine` 仍是另一引擎；
 * 刷新后若只探主目录会读不到 `~/.wise/codex-runs` 等已写入的 jsonl。
 */
export function resolveDiskTranscriptSourceCandidates(
  engine: SessionExecutionEngine,
): DiskTranscriptSource[] {
  const primary = resolveDiskTranscriptSource(engine);
  const all: DiskTranscriptSource[] = ["cursor", "codex_rpc", "claude"];
  return [primary, ...all.filter((source) => source !== primary)];
}

export function resolveDiskTranscriptSessionKey(
  session: { id: string; claudeSessionId?: string | null },
  engine: SessionExecutionEngine,
): string {
  if (usesWiseTabIdForDiskTranscript(engine)) {
    return session.id.trim();
  }
  return session.claudeSessionId?.trim() ?? "";
}

export function sessionHasDiskTranscript(
  session: { id: string; claudeSessionId?: string | null },
  engine: SessionExecutionEngine,
): boolean {
  return Boolean(resolveDiskTranscriptSessionKey(session, engine));
}

/**
 * 非活动/全局预算丢弃正文前：是否已有可恢复的磁盘证据。
 *
 * `sessionHasDiskTranscript` 对 Cursor/Codex RPC 等仅凭 tab id 即为 true，
 * 但 jsonl 可能尚未写入；此时清空内存会导致重开会话永久空白。
 * 仅在已有 Claude session id，或曾以磁盘窗口/截断标记 `diskTranscriptPartial` 时才允许丢弃。
 */
export function sessionMessagesSafeToDropForDiskReload(
  session: {
    claudeSessionId?: string | null;
    diskTranscriptPartial?: boolean;
  },
  _engine: SessionExecutionEngine,
): boolean {
  if (session.diskTranscriptPartial === true) return true;
  return Boolean(session.claudeSessionId?.trim());
}

/** 主会话消息区空状态：与 Composer 执行引擎选择一致。 */
export function buildSessionEmptyChatPrompt(engine: SessionExecutionEngine): string {
  return `发送消息开始与 ${SESSION_EXECUTION_ENGINE_LABELS[engine].title} 对话`;
}
