import type { ClaudeSession, Repository } from "../types";
import { extractBoundEmployeeNameFromDisplay } from "./sessionOwnerHints";

export const REPOSITORY_MAIN_SESSION_BINDING_STORAGE_KEY = "wise.repositoryMainSessionBindings.v1";

/**
 * 仓库主会话绑定表存储键：主窗使用全局键，辅助主窗（`main-dock-*`）按窗口 label 隔离，
 * 避免多开窗口互盖 `wise.repositoryMainSessionBindings.v1` 中的 tab id。
 * 与后端 `main_window::workspace_window_repo_main_bindings_storage_key` 保持一致。
 */
export function repositoryMainSessionBindingsStorageKey(
  windowLabel: string | null | undefined,
): string {
  const raw = typeof windowLabel === "string" ? windowLabel.trim() : "";
  if (!raw || raw === "main") {
    return REPOSITORY_MAIN_SESSION_BINDING_STORAGE_KEY;
  }
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${REPOSITORY_MAIN_SESSION_BINDING_STORAGE_KEY}:${safe}`;
}

/**
 * 右栏「仓库会话」专属的侧会话绑定表（key=仓库 path，value=side session id）。
 * 与主会话绑定表隔离；侧会话不进中栏 tab 列表，不影响主会话 resolve。
 */
export const REPOSITORY_SIDE_SESSION_BINDING_STORAGE_KEY = "wise.repositorySideSessionBindings.v1";

/** 解析侧会话绑定表（与 `parseRepositoryMainSessionBindings` 同形态）。 */
export function parseRepositorySideSessionBindings(raw: string | null | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) {
        out[normalizeRepositoryPathKey(k)] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** 项目主会话绑定 key，与成员仓 filesystem path 隔离。 */
export const PROJECT_MAIN_SESSION_BINDING_PREFIX = "wise://workspace/";

export function projectMainSessionBindingKey(projectId: string): string {
  return `${PROJECT_MAIN_SESSION_BINDING_PREFIX}${projectId.trim()}`;
}

export function isProjectMainSessionBindingKey(key: string): boolean {
  return normalizeRepositoryPathKey(key).startsWith(PROJECT_MAIN_SESSION_BINDING_PREFIX);
}

export function normalizeRepositoryPathKey(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

/** 比较仓库路径是否指向同一目录（忽略尾部斜杠与 Windows 分隔符）。 */
export function repositoryPathsMatch(a: string, b: string): boolean {
  const left = normalizeRepositoryPathKey(a);
  const right = normalizeRepositoryPathKey(b);
  return left.length > 0 && left === right;
}

export function isProjectRootSessionDisplayName(repositoryName: string): boolean {
  return repositoryName.trim().startsWith("Project: ");
}

function isNestedRepositoryPath(repositoryPathKey: string, sessionPathKey: string): boolean {
  return repositoryPathKey.length > sessionPathKey.length && repositoryPathKey.startsWith(`${sessionPathKey}/`);
}

function isProjectRootedSessionForRepository(
  session: ClaudeSession,
  repositoryPathKey: string,
): boolean {
  const sessionPathKey = normalizeRepositoryPathKey(session.repositoryPath);
  if (!sessionPathKey || !isProjectRootSessionDisplayName(session.repositoryName ?? "")) {
    return false;
  }
  return isNestedRepositoryPath(repositoryPathKey, sessionPathKey);
}

/** 历史会话 / 磁盘扫描：成员仓视图下也包含挂在工作区根目录的项目级会话。 */
export function sessionMatchesRepositoryScope(session: ClaudeSession, repositoryPath: string): boolean {
  const scopeKey = normalizeRepositoryPathKey(repositoryPath);
  if (!scopeKey) return false;
  if (repositoryPathsMatch(session.repositoryPath ?? "", repositoryPath)) return true;
  return isProjectRootedSessionForRepository(session, scopeKey);
}

export function parseRepositoryMainSessionBindings(raw: string | null | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) {
        out[normalizeRepositoryPathKey(k)] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 可作为「仓库主会话」绑定目标：
 * - 未配置主 Owner 智能体：路径一致且无 `员工:` 子会话展示名；
 * - 已配置：路径一致且 `员工:` 后姓名与配置一致。
 */
export function isRepositoryMainSessionTab(
  session: ClaudeSession,
  repositoryPathKey: string,
  mainOwnerAgentName?: string | null,
): boolean {
  const sessionPathKey = normalizeRepositoryPathKey(session.repositoryPath);
  if (sessionPathKey !== repositoryPathKey) {
    return isProjectRootedSessionForRepository(session, repositoryPathKey);
  }
  const configured = mainOwnerAgentName?.trim();
  const employeeName = extractBoundEmployeeNameFromDisplay(session.repositoryName ?? "");
  if (configured) {
    return employeeName === configured;
  }
  return !employeeName;
}

/**
 * 手动「新建会话」时可复用的空白主会话：同仓、无消息、空草稿、非运行中、非侧会话。
 * 若已有此类「新会话」，应切换过去而不是再开一条。
 */
export function findReusableEmptyMainSession(
  sessions: readonly ClaudeSession[],
  repositoryPath: string,
  mainOwnerAgentName?: string | null,
): ClaudeSession | null {
  const pathKey = normalizeRepositoryPathKey(repositoryPath);
  if (!pathKey) return null;
  let best: ClaudeSession | null = null;
  for (const session of sessions) {
    if (session.isSide) continue;
    if (session.status === "running" || session.status === "connecting") continue;
    if (session.messages.length > 0) continue;
    if (session.pendingPrompt?.trim()) continue;
    if (session.diskPreview?.trim()) continue;
    // 成员仓复用不得落到 Project 根会话（路径不同时 isRepositoryMainSessionTab 仍可能为 true）。
    if (isProjectRootSessionDisplayName(session.repositoryName ?? "")) continue;
    if (normalizeRepositoryPathKey(session.repositoryPath) !== pathKey) continue;
    if (!isRepositoryMainSessionTab(session, pathKey, mainOwnerAgentName)) continue;
    if (!best || session.createdAt > best.createdAt) {
      best = session;
    }
  }
  return best;
}

export function resolveMainOwnerAgentNameForRepositoryPath(
  repositories: Repository[],
  repositoryPath: string,
): string | null {
  const key = normalizeRepositoryPathKey(repositoryPath);
  const hit = repositories.find((r) => normalizeRepositoryPathKey(r.path) === key);
  const v = hit?.mainOwnerAgentName?.trim();
  return v && v.length > 0 ? v : null;
}

/** 绑定值可能是 Wise 标签 `id`，也可能是迁移后的 Claude `claudeSessionId`。 */
export function resolveSessionFromBindingValue(
  bound: string,
  sessions: readonly ClaudeSession[],
): ClaudeSession | null {
  const v = bound.trim();
  if (!v) {
    return null;
  }
  return (
    sessions.find((x) => x.id === v) ?? sessions.find((x) => x.claudeSessionId?.trim() === v) ?? null
  );
}

export function resolveBoundMainSessionId(
  repositoryPath: string,
  bindings: Record<string, string> | null | undefined,
  sessions: readonly ClaudeSession[],
  mainOwnerAgentName?: string | null,
): string | null {
  const key = normalizeRepositoryPathKey(repositoryPath);
  const bound = bindings?.[key]?.trim();
  if (!bound) return null;
  const s = resolveSessionFromBindingValue(bound, sessions);
  if (!s) return null;
  // 绑定若指向「刚 create 的空壳 Wise 临时 id」（无正文/无磁盘 id），视为失效，
  // 让侧栏 pick 回落到有历史的会话。避免 ensureMainSession 反复激活空标签。
  // 注意：不要误伤合法的新建空会话（非 session_<ts>_ 形态）或已有 claudeSessionId 的标签。
  const isWiseTempEmptyShell =
    /^session_\d+_/i.test(s.id) &&
    (s.messages?.length ?? 0) === 0 &&
    !s.claudeSessionId?.trim() &&
    !s.diskPreview?.trim();
  if (isWiseTempEmptyShell) {
    return null;
  }
  if (isProjectMainSessionBindingKey(key)) {
    if (extractBoundEmployeeNameFromDisplay(s.repositoryName ?? "")) {
      return null;
    }
    return s.id;
  }
  // 成员仓路径绑定：必须精确同路径且非 Project 根会话。
  // 禁止把 Project 根会话（或其它仓会话）绑到多个成员路径，否则执行时多仓同亮绿点。
  if (isProjectRootSessionDisplayName(s.repositoryName ?? "")) {
    return null;
  }
  if (normalizeRepositoryPathKey(s.repositoryPath) !== key) {
    return null;
  }
  if (isRepositoryMainSessionTab(s, key, mainOwnerAgentName)) {
    return s.id;
  }
  return null;
}

/** 该 Wise 标签是否已是当前仓库（或项目）主会话绑定目标 */
export function isSessionBoundAsRepositoryMain(
  session: ClaudeSession,
  bindings: Record<string, string>,
  sessions: readonly ClaudeSession[],
  repositories: Repository[],
): boolean {
  const path = session.repositoryPath?.trim();
  if (!path) {
    return false;
  }
  const mainOwner = resolveMainOwnerAgentNameForRepositoryPath(repositories, path);
  return resolveBoundMainSessionId(path, bindings, sessions, mainOwner) === session.id;
}

/** 仅凭 Claude 会话 ID 反查已注册仓库（Wise 标签或主会话绑定表）。 */
export function resolveRepositoryByClaudeSessionId(params: {
  claudeSessionId: string;
  repositories: Repository[];
  bindings: Record<string, string>;
  sessions: readonly ClaudeSession[];
}): Repository | null {
  const sid = params.claudeSessionId.trim();
  if (!sid) {
    return null;
  }

  const directSession = params.sessions.find((item) => item.claudeSessionId?.trim() === sid);
  if (directSession) {
    return resolveRepositoryForSession({
      session: directSession,
      repositories: params.repositories,
      bindings: params.bindings,
      sessions: params.sessions,
    });
  }

  for (const [pathKey, bound] of Object.entries(params.bindings)) {
    if (isProjectMainSessionBindingKey(pathKey)) {
      continue;
    }
    const repoPathKey = normalizeRepositoryPathKey(pathKey);
    const boundSession = resolveSessionFromBindingValue(bound, params.sessions);
    const matches =
      bound.trim() === sid || boundSession?.claudeSessionId?.trim() === sid;
    if (!matches) {
      continue;
    }
    const repo = params.repositories.find(
      (item) => normalizeRepositoryPathKey(item.path) === repoPathKey,
    );
    if (repo) {
      return repo;
    }
  }
  return null;
}

/**
 * 仓库主会话绑定先看仓库自身 key；若没有，则回退到「项目根主会话」：
 * 绑定表里若某个 session 的路径是该仓库的父目录且展示名为 `Project: ...`，
 * 则视为该仓库可回切的主会话。
 */
export function resolveRepositoryMainSessionId(
  repositoryPath: string,
  bindings: Record<string, string>,
  sessions: readonly ClaudeSession[],
  mainOwnerAgentName?: string | null,
): string | null {
  const direct = resolveBoundMainSessionId(repositoryPath, bindings, sessions, mainOwnerAgentName);
  if (direct) {
    return direct;
  }
  const key = normalizeRepositoryPathKey(repositoryPath);
  const seen = new Set<string>();
  let bestId: string | null = null;
  let bestDepth = -1;
  for (const rawId of Object.values(bindings)) {
    const sessionId = rawId.trim();
    if (!sessionId || seen.has(sessionId)) {
      continue;
    }
    seen.add(sessionId);
    const session = sessions.find((item) => item.id === sessionId);
    if (!session || !isProjectRootedSessionForRepository(session, key)) {
      continue;
    }
    const depth = normalizeRepositoryPathKey(session.repositoryPath).length;
    if (depth > bestDepth) {
      bestDepth = depth;
      bestId = session.id;
    }
  }
  return bestId;
}

/**
 * 会话若不是直接挂在某个仓库路径下，则回退到「哪些仓库把它当主会话」的逆向查询。
 * 项目根主会话会命中其成员仓库；若同时命中多个仓库，优先当前已选中的那个。
 */
export function resolveRepositoryForSession(params: {
  session: ClaudeSession;
  repositories: Repository[];
  bindings: Record<string, string>;
  sessions: readonly ClaudeSession[];
  preferredRepositoryId?: number | null;
}): Repository | null {
  const { session, repositories, bindings, sessions, preferredRepositoryId } = params;
  const directKey = normalizeRepositoryPathKey(session.repositoryPath);
  const direct = repositories.find((repo) => normalizeRepositoryPathKey(repo.path) === directKey);
  if (direct) {
    return direct;
  }

  const matched = repositories.filter((repo) => {
    const mainOwnerAgentName = resolveMainOwnerAgentNameForRepositoryPath(repositories, repo.path);
    return resolveRepositoryMainSessionId(repo.path, bindings, sessions, mainOwnerAgentName) === session.id;
  });
  if (matched.length === 0) {
    return null;
  }
  if (preferredRepositoryId != null) {
    const preferred = matched.find((repo) => repo.id === preferredRepositoryId);
    if (preferred) {
      return preferred;
    }
  }
  matched.sort(
    (a, b) => normalizeRepositoryPathKey(b.path).length - normalizeRepositoryPathKey(a.path).length,
  );
  return matched[0] ?? null;
}

export function sessionMatchesRepository(params: {
  session: ClaudeSession;
  repository: Repository;
  bindings: Record<string, string>;
  sessions: readonly ClaudeSession[];
}): boolean {
  const { session, repository, bindings, sessions } = params;
  const resolved = resolveRepositoryForSession({
    session,
    repositories: [repository],
    bindings,
    sessions,
    preferredRepositoryId: repository.id,
  });
  return resolved?.id === repository.id;
}

/**
 * 换绑主会话时是否应释放上一标签的宿主进程。
 *
 * 仍在执行的会话必须保留为后台跑：新建/复用空会话不得把它打成 idle。
 */
export function shouldReleasePreviousMainSessionHostOnRebind(
  previous: Pick<ClaudeSession, "status"> | null | undefined,
): boolean {
  if (!previous) return false;
  return previous.status !== "running" && previous.status !== "connecting";
}
