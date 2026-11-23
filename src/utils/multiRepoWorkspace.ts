import { normalizeSessionExecutionEngine } from "../constants/sessionExecutionEngine";
import type { ClaudeSession, Repository } from "../types";
import type { MultiRepoWorkspace } from "../types/multiRepoWorkspace";
import { getSessionUpdatedAt } from "../components/ClaudeSessions/sessionGrouping";
import { isCodeReviewPromptHistorySession } from "./codeReviewPromptSession";
import { isConventionalCommitPromptHistorySession } from "./conventionalCommitMessage";
import { normalizeRepositoryPathKey } from "./repositoryMainSessionBinding";
import { repositorySidebarDisplayName, repositoryFolderBasename } from "./repositoryType";
import { isSessionFeedbackLoopHistorySession } from "./sessionFeedbackLoopDispatch";
import type { GitPanelRepositoryEntry } from "./workspaceRepositoryTreeSelect";

export const MULTI_REPO_WORKSPACES_STORAGE_KEY = "wise.multiRepoWorkspaces.v1";
export const ACTIVE_MULTI_REPO_WORKSPACE_ID_STORAGE_KEY = "wise.activeMultiRepoWorkspaceId.v1";
export const MULTI_REPO_SESSION_NAME_PREFIX = "多仓: ";

function normalizePositiveIntIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    const id = typeof item === "number" ? item : Number(item);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 从 app_settings JSON 安全解析多仓工作区列表。 */
export function parseMultiRepoWorkspaces(raw: string | null | undefined): MultiRepoWorkspace[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { workspaces?: unknown }).workspaces)
        ? (parsed as { workspaces: unknown[] }).workspaces
        : [];
    const seenIds = new Set<string>();
    const out: MultiRepoWorkspace[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const id = typeof record.id === "string" ? record.id.trim() : "";
      const name = typeof record.name === "string" ? record.name.trim() : "";
      if (!id || !name || seenIds.has(id)) continue;
      seenIds.add(id);
      const repositoryIds = normalizePositiveIntIds(record.repositoryIds);
      const createdAt =
        typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
          ? record.createdAt
          : Date.now();
      const updatedAt =
        typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
          ? record.updatedAt
          : createdAt;
      out.push({
        id,
        name,
        repositoryIds,
        createdAt,
        updatedAt,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function serializeMultiRepoWorkspaces(workspaces: readonly MultiRepoWorkspace[]): string {
  return JSON.stringify({
    version: 1,
    workspaces: workspaces.map((ws) => ({
      id: ws.id,
      name: ws.name.trim(),
      repositoryIds: normalizePositiveIntIds(ws.repositoryIds),
      createdAt: ws.createdAt,
      updatedAt: ws.updatedAt,
    })),
  });
}

/** 严格按多仓工作区的 `repositoryIds` 顺序解析成员仓库（不扫描父目录）。 */
export function resolveMultiRepoWorkspaceMembers(
  workspace: MultiRepoWorkspace | null | undefined,
  repositories: readonly Repository[],
): Repository[] {
  if (!workspace || workspace.repositoryIds.length === 0) return [];
  const byId = new Map(repositories.map((repo) => [repo.id, repo] as const));
  const seen = new Set<number>();
  const members: Repository[] = [];
  for (const id of workspace.repositoryIds) {
    if (seen.has(id)) continue;
    const repo = byId.get(id);
    if (!repo || !repo.path?.trim()) continue;
    seen.add(id);
    members.push(repo);
  }
  return members;
}

/** 解析主锚定仓库（作为 CLI 进程的 cwd）；默认为首个有效成员仓库。 */
export function resolveMultiRepoWorkspacePrimaryRepository(
  workspace: MultiRepoWorkspace | null | undefined,
  repositories: readonly Repository[],
): Repository | null {
  return resolveMultiRepoWorkspaceMembers(workspace, repositories)[0] ?? null;
}

/**
 * 解析当前会话在多仓模式下的实际主目录（cwd）：
 * - 若会话原 `repositoryPath` 仍在当前成员仓库列表中，则保留以保持会话续接稳定；
 * - 若原主仓库已被移出多仓工作区，则自动切换到当前首个成员仓库。
 */
export function resolveMultiRepoSessionEffectiveCwd(
  workspace: MultiRepoWorkspace | null | undefined,
  repositories: readonly Repository[],
  sessionRepositoryPath?: string | null,
): string {
  const members = resolveMultiRepoWorkspaceMembers(workspace, repositories);
  if (members.length === 0) {
    return sessionRepositoryPath?.trim() ?? "";
  }
  const currentKey = normalizeRepositoryPathKey(sessionRepositoryPath ?? "");
  if (currentKey) {
    const matched = members.find((repo) => normalizeRepositoryPathKey(repo.path) === currentKey);
    if (matched) return matched.path.trim();
  }
  return members[0]!.path.trim();
}

/**
 * 解析除主目录 `cwd` 之外需要挂载的额外仓库路径列表（用于 `--add-dir` / `writable_roots`）。
 */
export function resolveMultiRepoWorkspaceAddDirs(
  workspace: MultiRepoWorkspace | null | undefined,
  repositories: readonly Repository[],
  cwdPath?: string | null,
): string[] {
  const members = resolveMultiRepoWorkspaceMembers(workspace, repositories);
  if (members.length === 0) return [];
  const effectiveCwdKey = normalizeRepositoryPathKey(
    cwdPath?.trim() || members[0]!.path.trim(),
  );
  const seenKeys = new Set<string>(effectiveCwdKey ? [effectiveCwdKey] : []);
  const addDirs: string[] = [];
  for (const repo of members) {
    const trimmed = repo.path.trim();
    const key = normalizeRepositoryPathKey(trimmed);
    if (!trimmed || !key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    addDirs.push(trimmed);
  }
  return addDirs;
}

/** 将多仓成员转换为 GitPanel / 文件树面板使用的严格成员条目。 */
export function resolveMultiRepoGitPanelEntries(
  workspace: MultiRepoWorkspace | null | undefined,
  repositories: readonly Repository[],
): GitPanelRepositoryEntry[] {
  return resolveMultiRepoWorkspaceMembers(workspace, repositories).map((repo) => ({
    repositoryId: repo.id,
    path: repo.path.trim(),
    name: repositorySidebarDisplayName(repo),
    executionEngine: normalizeSessionExecutionEngine(repo.executionEngine),
    openAppId: repo.openAppId,
  }));
}

/** 生成用于检测成员仓库范围变化的稳定指纹（顺序与路径均纳入）。 */
export function multiRepoWorkspaceScopeFingerprint(
  workspace: MultiRepoWorkspace | null | undefined,
  repositories: readonly Repository[],
): string {
  if (!workspace) return "";
  const members = resolveMultiRepoWorkspaceMembers(workspace, repositories);
  return `${workspace.id}::${members.map((r) => `${r.id}:${normalizeRepositoryPathKey(r.path)}`).join("|")}`;
}

/**
 * 构造多仓同步开发模式的系统上下文块，注入给 Claude / Codex / Gemini / OpenCode / Cursor 等引擎。
 * 明确声明当前添加的所有仓库路径，并严格限定作用与修改范围仅限这些仓库。
 */
export function buildMultiRepoSyncSystemPromptBlock(
  workspace: MultiRepoWorkspace,
  members: readonly Repository[],
  effectiveCwdPath?: string | null,
): string {
  if (members.length === 0) return "";
  const cwdKey = normalizeRepositoryPathKey(effectiveCwdPath?.trim() || members[0]!.path.trim());
  const repoLines = members.map((repo, index) => {
    const displayName = repositorySidebarDisplayName(repo);
    const folderName = repositoryFolderBasename(repo);
    const trimmedPath = repo.path.trim();
    const isPrimary = normalizeRepositoryPathKey(trimmedPath) === cwdKey;
    const nameLabel =
      displayName !== folderName ? `${displayName} (${folderName})` : displayName;
    const roleSuffix = isPrimary ? " [主工作目录 / cwd]" : " [挂载协作仓库]";
    return `${index + 1}. **${nameLabel}**${roleSuffix}\n   - 绝对路径: \`${trimmedPath}\``;
  });

  return [
    `<wise_multi_repo_workspace name="${workspace.name.trim()}" count="${members.length}">`,
    `当前会话处于【多仓同步开发模式】（工作区：${workspace.name.trim()}），已组织以下 ${members.length} 个仓库进行协同开发：`,
    "",
    ...repoLines,
    "",
    "执行与范围约束（必须严格遵守）：",
    "1. **严格限定作用范围**：仅允许读取、修改、测试与执行 Git 操作于上述已添加的仓库目录内；禁止修改或触碰未列入清单的同级目录或其他仓库。",
    "2. **跨仓库同步开发**：当需求涉及多个仓库联动（如接口契约、类型定义、前端/后端/文档同步变更）时，请主动检查并同步更新相关仓库，确保跨仓一致性。",
    "3. **绝对路径操作**：访问非主工作目录（非 cwd）的协作仓库文件或执行命令时，请显式使用其绝对路径（例如 `git -C <仓库绝对路径> ...` 或绝对文件路径）。",
    "4. **按仓库清晰汇报**：汇总分析、改动与验证结果时，请按仓库名称分组列出各仓库的变更情况。",
    "</wise_multi_repo_workspace>",
  ].join("\n");
}

export function buildMultiRepoWorkspaceSessionDisplayName(workspace: Pick<MultiRepoWorkspace, "name">): string {
  const trimmed = workspace.name.trim() || "未命名多仓";
  return `${MULTI_REPO_SESSION_NAME_PREFIX}${trimmed}`;
}

export function isMultiRepoSession(
  session: Pick<ClaudeSession, "multiRepoWorkspaceId"> | null | undefined,
): boolean {
  return Boolean(session?.multiRepoWorkspaceId?.trim());
}

/** 列出属于指定多仓工作区的会话（排除工具型 oneshot，运行中置顶，其余按时间倒序）。 */
export function listMultiRepoWorkspaceSessions(
  sessions: readonly ClaudeSession[],
  workspaceId: string,
): ClaudeSession[] {
  const targetId = workspaceId.trim();
  if (!targetId) return [];
  const filtered = sessions.filter(
    (session) =>
      session.multiRepoWorkspaceId?.trim() === targetId &&
      !session.isSide &&
      !session.groupExecution &&
      !isConventionalCommitPromptHistorySession(session) &&
      !isCodeReviewPromptHistorySession(session) &&
      !isSessionFeedbackLoopHistorySession(session),
  );
  return filtered.sort((a, b) => {
    const aRunning = a.status === "running" || a.status === "connecting" ? 1 : 0;
    const bRunning = b.status === "running" || b.status === "connecting" ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    return getSessionUpdatedAt(b) - getSessionUpdatedAt(a);
  });
}

/** 按选中的仓库列表自动建议多仓工作区名称。 */
export function suggestMultiRepoWorkspaceName(repositories: readonly Repository[]): string {
  const names = repositories
    .map((repo) => repositorySidebarDisplayName(repo).trim())
    .filter(Boolean);
  if (names.length === 0) return "多仓工作区";
  if (names.length === 1) return `${names[0]} 多仓`;
  if (names.length === 2) return `${names[0]} + ${names[1]}`;
  return `${names[0]} + ${names[1]} 等 ${names.length} 仓`;
}

/** 全局删除仓库后，从各多仓工作区中清理已不存在的仓库 ID。 */
export function pruneMissingRepositoriesFromWorkspaces(
  workspaces: readonly MultiRepoWorkspace[],
  validRepositoryIds: ReadonlySet<number>,
): { workspaces: MultiRepoWorkspace[]; changed: boolean } {
  let changed = false;
  const next = workspaces.map((ws) => {
    const filtered = ws.repositoryIds.filter((id) => validRepositoryIds.has(id));
    if (filtered.length === ws.repositoryIds.length) return ws;
    changed = true;
    return {
      ...ws,
      repositoryIds: filtered,
      updatedAt: Date.now(),
    };
  });
  return { workspaces: next, changed };
}
