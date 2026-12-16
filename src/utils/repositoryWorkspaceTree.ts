import { groupExecutionOwner } from "../stores/groupExecutionSessionsStore";
import { getPinnedSidebarSessionIds } from "../stores/sidebarSessionPreferencesStore";
import type {
  ClaudeSession,
  EmployeeMonitorItem,
  Repository,
  SessionConversationTaskItem,
  TeamMonitorItem,
} from "../types";
import { isCodeReviewPromptHistorySession } from "./codeReviewPromptSession";
import { isConventionalCommitPromptHistorySession } from "./conventionalCommitMessage";
import {
  isProjectRootSessionDisplayName,
  normalizeRepositoryPathKey,
  repositoryPathsMatch,
} from "./repositoryMainSessionBinding";
import { isSessionFeedbackLoopHistorySession } from "./sessionFeedbackLoopDispatch";
import { getSessionUpdatedAt } from "../components/ClaudeSessions/sessionGrouping";
import { listSessionsForRepositoryPath, dedupeClaudeSessionsByIdentity } from "./sessionHistoryScope";
import { sortRepositoriesByWorkspaceOrder } from "./workspaceRepositoryOrder";
import { WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT_DEFAULT } from "../constants/workspaceSidebarLayout";

/** 仓库展开子树默认展示行数（终端/派发/工作流 + 会话合计，不含 More）。 */
export const WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT = WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT_DEFAULT;

/** 侧栏「更多」每次追加的行数。 */
export const WORKSPACE_SIDEBAR_ROW_MORE_STEP = 3;

/** @deprecated 使用 WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT */
export const WORKSPACE_SIDEBAR_SESSION_PREVIEW_LIMIT = WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT;

function excludeUtilityHistorySessions(sessions: ClaudeSession[]): ClaudeSession[] {
  return sessions.filter(
    (session) =>
      !isConventionalCommitPromptHistorySession(session) &&
      !isCodeReviewPromptHistorySession(session) &&
      !isSessionFeedbackLoopHistorySession(session),
  );
}

function sessionUpdatedAtMs(session: ClaudeSession): number {
  return getSessionUpdatedAt(session);
}

/** 主侧栏：仓库即工作区，扁平去重后按自定义顺序（无顺序则按显示名）。 */
export function collectFlatWorkspaceRepositories(
  repositories: ReadonlyArray<Repository>,
  floatingRepositories: ReadonlyArray<Repository> = [],
  order: readonly number[] = [],
): Repository[] {
  const byId = new Map<number, Repository>();
  for (const repo of repositories) {
    byId.set(repo.id, repo);
  }
  for (const repo of floatingRepositories) {
    if (!byId.has(repo.id)) {
      byId.set(repo.id, repo);
    }
  }
  return sortRepositoriesByWorkspaceOrder([...byId.values()], order);
}

/** 侧栏会话历史：按仓库归属，排除工具型 oneshot 与多仓同步会话。 */
function workspaceHistoryCandidates(
  sessions: ReadonlyArray<ClaudeSession>,
  repositoryPath: string,
): ClaudeSession[] {
  return excludeUtilityHistorySessions(
    dedupeClaudeSessionsByIdentity(
      listSessionsForRepositoryPath(sessions, repositoryPath).filter(
        (session) => !groupExecutionOwner(session) && !session.multiRepoWorkspaceId?.trim(),
      ),
    ),
  );
}

export function listWorkspaceSidebarHistorySessions(
  sessions: ReadonlyArray<ClaudeSession>,
  repositoryPath: string,
): ClaudeSession[] {
  return workspaceHistoryCandidates(sessions, repositoryPath)
    .sort((a, b) => sessionUpdatedAtMs(b) - sessionUpdatedAtMs(a));
}

/**
 * 侧栏当前会画出来的会话（每个仓库按时间取前 N 条未置顶会话 + 全部置顶会话）。
 * 内存回收不能把这些会话的正文和标题清成「新会话」。
 */
export function collectDisplayedWorkspaceSessionIds(
  sessions: ReadonlyArray<ClaudeSession>,
  perRepositoryLimit: number = WORKSPACE_SIDEBAR_ROW_PREVIEW_LIMIT,
): Set<string> {
  const limit = Math.max(1, perRepositoryLimit);
  const pinnedIds = getPinnedSidebarSessionIds();
  const ids = new Set<string>();
  const pathKeys = new Set<string>();
  const byPathKey = new Map<string, ClaudeSession[]>();
  const byMultiRepoWorkspaceId = new Map<string, ClaudeSession[]>();
  const projectRootSessions: Array<{ pathKey: string; session: ClaudeSession }> = [];

  // 单趟按标准化仓库路径分桶，避免 R 个仓库 × N 条会话的 O(R × N log N) 重复全表扫描。
  for (const session of sessions) {
    if (pinnedIds.has(session.id)) {
      ids.add(session.id);
    }
    if (
      groupExecutionOwner(session) ||
      isConventionalCommitPromptHistorySession(session) ||
      isCodeReviewPromptHistorySession(session) ||
      isSessionFeedbackLoopHistorySession(session)
    ) {
      continue;
    }

    const mrwId = session.multiRepoWorkspaceId?.trim();
    if (mrwId) {
      let bucket = byMultiRepoWorkspaceId.get(mrwId);
      if (!bucket) {
        bucket = [];
        byMultiRepoWorkspaceId.set(mrwId, bucket);
      }
      bucket.push(session);
      continue;
    }

    const rawPath = session.repositoryPath?.trim();
    if (!rawPath) continue;
    const pathKey = normalizeRepositoryPathKey(rawPath);
    if (!pathKey) continue;
    pathKeys.add(pathKey);

    let bucket = byPathKey.get(pathKey);
    if (!bucket) {
      bucket = [];
      byPathKey.set(pathKey, bucket);
    }
    bucket.push(session);

    if (isProjectRootSessionDisplayName(session.repositoryName ?? "")) {
      projectRootSessions.push({ pathKey, session });
    }
  }

  for (const mrwSessions of byMultiRepoWorkspaceId.values()) {
    const deduped = dedupeClaudeSessionsByIdentity(mrwSessions);
    deduped.sort((a, b) => sessionUpdatedAtMs(b) - sessionUpdatedAtMs(a));
    let taken = 0;
    for (const session of deduped) {
      if (pinnedIds.has(session.id)) continue;
      ids.add(session.id);
      taken += 1;
      if (taken >= limit) break;
    }
  }

  for (const pathKey of pathKeys) {
    const direct = byPathKey.get(pathKey);
    let scoped: ClaudeSession[];
    if (projectRootSessions.length === 0) {
      if (!direct || direct.length === 0) continue;
      scoped = direct;
    } else {
      scoped = direct ? direct.slice() : [];
      for (const rootEntry of projectRootSessions) {
        if (
          pathKey.length > rootEntry.pathKey.length &&
          pathKey.startsWith(`${rootEntry.pathKey}/`)
        ) {
          scoped.push(rootEntry.session);
        }
      }
      if (scoped.length === 0) continue;
    }

    const deduped = dedupeClaudeSessionsByIdentity(scoped);
    deduped.sort((a, b) => sessionUpdatedAtMs(b) - sessionUpdatedAtMs(a));
    let taken = 0;
    for (const session of deduped) {
      if (pinnedIds.has(session.id)) continue;
      ids.add(session.id);
      taken += 1;
      if (taken >= limit) break;
    }
  }

  return ids;
}

/** 选中工作区时默认激活的会话：与侧栏列表第一项一致。 */
export function pickFirstWorkspaceSidebarHistorySession(
  sessions: ReadonlyArray<ClaudeSession>,
  repositoryPath: string,
): ClaudeSession | null {
  return listWorkspaceSidebarHistorySessions(sessions, repositoryPath)[0] ?? null;
}

/**
 * 点成员仓行时默认激活的会话：与侧栏历史同序，但排除嵌套 scope 带入的 `Project: …` 根会话，
 * 且要求 `repositoryPath` 与目标仓精确匹配。
 * 否则多仓会把同一 Project 根会话绑到多个成员路径，执行后两侧同时亮绿点。
 */
export function pickFirstRepositoryOwnedSidebarHistorySession(
  sessions: ReadonlyArray<ClaudeSession>,
  repositoryPath: string,
): ClaudeSession | null {
  const pathKey = normalizeRepositoryPathKey(repositoryPath);
  if (!pathKey) return null;
  // 只求第一项，避免在点击路径排序整份历史。相同时间保留原顺序。
  let first: ClaudeSession | null = null;
  let newest = -Infinity;
  for (const session of workspaceHistoryCandidates(sessions, pathKey)) {
    if (isProjectRootSessionDisplayName(session.repositoryName ?? "")) continue;
    if (normalizeRepositoryPathKey(session.repositoryPath) !== pathKey) continue;
    const updated = sessionUpdatedAtMs(session);
    if (updated > newest) {
      first = session;
      newest = updated;
    }
  }
  return first;
}

/** 切仓时优先已有正文的会话，避免每次都卡在空占位标签的磁盘 hydrate。 */
export function pickPreferredRepositoryOwnedSidebarSession(
  candidates: ReadonlyArray<ClaudeSession | null | undefined>,
  repositoryPath: string,
): ClaudeSession | null {
  const pathKey = normalizeRepositoryPathKey(repositoryPath);
  if (!pathKey) return null;
  const owned: ClaudeSession[] = [];
  const seen = new Set<string>();
  for (const session of candidates) {
    if (!session) continue;
    if (seen.has(session.id)) continue;
    if (isProjectRootSessionDisplayName(session.repositoryName ?? "")) continue;
    if (normalizeRepositoryPathKey(session.repositoryPath) !== pathKey) continue;
    seen.add(session.id);
    owned.push(session);
  }
  return owned.find((session) => session.messages.length > 0) ?? owned[0] ?? null;
}

export function filterEmployeeMonitorForRepository(
  items: ReadonlyArray<EmployeeMonitorItem>,
  repositoryPath: string,
): EmployeeMonitorItem[] {
  return items.filter((item) => {
    const path = item.repositoryPath?.trim();
    return Boolean(path) && repositoryPathsMatch(path!, repositoryPath);
  });
}

export function filterDispatchTasksForRepository(
  items: ReadonlyArray<SessionConversationTaskItem>,
  repositoryPath: string,
): SessionConversationTaskItem[] {
  return items.filter((item) => {
    const path = item.repositoryPath?.trim();
    return Boolean(path) && repositoryPathsMatch(path!, repositoryPath);
  });
}

export function filterTeamMonitorForRepository(
  items: ReadonlyArray<TeamMonitorItem>,
  repositoryPath: string,
): TeamMonitorItem[] {
  return items.filter((item) => {
    const path = item.repositoryPath?.trim();
    return Boolean(path) && repositoryPathsMatch(path!, repositoryPath);
  });
}

/** 侧栏展开子树行：终端 / 派发 / 工作流 / 会话。执行中的行置顶，其余按时间倒序。 */
export type WorkspaceSidebarTreeRow =
  | { kind: "employee"; item: EmployeeMonitorItem; updatedAt: number }
  | { kind: "dispatch"; item: SessionConversationTaskItem; updatedAt: number }
  | { kind: "team"; item: TeamMonitorItem; updatedAt: number }
  | { kind: "session"; item: ClaudeSession; updatedAt: number };

/** 行是否处于执行中：运行/连接中的会话与运行中的终端、派发、工作流都算。 */
function workspaceSidebarRowIsRunning(row: WorkspaceSidebarTreeRow): boolean {
  switch (row.kind) {
    case "session":
      return row.item.status === "running" || row.item.status === "connecting";
    case "employee":
    case "team":
      return row.item.status === "in_progress";
    case "dispatch":
      return row.item.status === "running";
  }
}

export function buildWorkspaceSidebarTreeRows(input: {
  sessions: ReadonlyArray<ClaudeSession>;
  repositoryPath: string;
  showRunItems?: boolean;
  employeeMonitorItems?: ReadonlyArray<EmployeeMonitorItem>;
  sessionConversationTaskItems?: ReadonlyArray<SessionConversationTaskItem>;
  teamMonitorItems?: ReadonlyArray<TeamMonitorItem>;
}): WorkspaceSidebarTreeRow[] {
  const {
    sessions,
    repositoryPath,
    showRunItems = true,
    employeeMonitorItems,
    sessionConversationTaskItems,
    teamMonitorItems,
  } = input;

  const rows: WorkspaceSidebarTreeRow[] = [];

  const dispatchSessionIds = new Set<string>();
  if (showRunItems) {
    for (const item of filterEmployeeMonitorForRepository(employeeMonitorItems ?? [], repositoryPath)) {
      rows.push({ kind: "employee", item, updatedAt: item.updatedAt });
    }
    for (const item of filterDispatchTasksForRepository(
      sessionConversationTaskItems ?? [],
      repositoryPath,
    )) {
      const sid = item.sessionId?.trim();
      if (sid) dispatchSessionIds.add(sid);
      rows.push({ kind: "dispatch", item, updatedAt: item.updatedAt });
    }
    for (const item of filterTeamMonitorForRepository(teamMonitorItems ?? [], repositoryPath)) {
      rows.push({ kind: "team", item, updatedAt: item.updatedAt });
    }
  }

  for (const item of listWorkspaceSidebarHistorySessions(sessions, repositoryPath)) {
    // 已在「派发」行展示的 worker 不再重复出普通会话行（避免两行同文同时跑）。
    if (dispatchSessionIds.has(item.id)) continue;
    rows.push({ kind: "session", item, updatedAt: sessionUpdatedAtMs(item) });
  }

  rows.sort((a, b) => {
    // 执行中置顶（会话/终端/派发/工作流一视同仁），组内仍按时间倒序。
    const aRunning = workspaceSidebarRowIsRunning(a) ? 1 : 0;
    const bRunning = workspaceSidebarRowIsRunning(b) ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    const byTime = b.updatedAt - a.updatedAt;
    if (byTime !== 0) return byTime;
    // 时间相同：稳定次键，避免点击/重渲时行序互换。
    const aKey =
      a.kind === "session"
        ? a.item.id
        : a.kind === "employee"
          ? a.item.employeeId
          : a.kind === "dispatch"
            ? a.item.key
            : a.item.workflowId;
    const bKey =
      b.kind === "session"
        ? b.item.id
        : b.kind === "employee"
          ? b.item.employeeId
          : b.kind === "dispatch"
            ? b.item.key
            : b.item.workflowId;
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  });
  return rows;
}

/** Cursor 式紧凑相对时间：刚刚 / 5m / 2h / 1d。 */
export function formatWorkspaceSidebarRelativeTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "—";
  const diffMs = Date.now() - value;
  if (diffMs < 45_000) return "刚刚";
  if (diffMs < 3_600_000) return `${Math.max(1, Math.floor(diffMs / 60_000))}m`;
  if (diffMs < 86_400_000) return `${Math.max(1, Math.floor(diffMs / 3_600_000))}h`;
  if (diffMs < 30 * 86_400_000) return `${Math.max(1, Math.floor(diffMs / 86_400_000))}d`;
  return new Date(value).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

export function workspaceSidebarSessionUpdatedAt(session: ClaudeSession): number {
  return sessionUpdatedAtMs(session);
}
