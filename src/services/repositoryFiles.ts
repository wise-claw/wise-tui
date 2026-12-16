import { Channel, invoke } from "@tauri-apps/api/core";
import { trackAsyncOperation } from "../stores/operationWatchdogStore";
import {
  REPO_EXPLORER_LIST_TIMEOUT_MS,
  REPO_EXPLORER_SEARCH_TIMEOUT_MS,
  REPO_FILE_MUTATION_TIMEOUT_MS,
} from "../utils/ipcTimeouts";

export interface RepositoryExplorerEntry {
  path: string;
  isDir: boolean;
}

export interface CompactDirListing {
  dir: string;
  entries: RepositoryExplorerEntry[];
}

export interface RepositoryExplorerCompactChildren {
  entries: RepositoryExplorerEntry[];
  compactDirs: CompactDirListing[];
}

/** Backend max search hits returned by `search_repository_files`. */
export const EXPLORER_SEARCH_BACKEND_LIMIT = 200;

export interface RepositoryFileContentMatch {
  path: string;
  line: number;
  preview: string;
  /** 匹配区间在 preview 中的起始 char 偏移（与 code point 切分一致），无匹配时缺省。 */
  matchStart?: number | null;
  /** 匹配区间在 preview 中的结束 char 偏移（exclusive），无匹配时缺省。 */
  matchEnd?: number | null;
}

interface SearchOptions<T> {
  signal: AbortSignal;
  onProgress?: (entries: T[]) => void;
}

async function runRepositorySearch<T>(
  command: "search_repository_files" | "search_repository_file_contents",
  root: string,
  query: string,
  relativeDir?: string,
  options?: SearchOptions<T>,
): Promise<T[]> {
  const signal = options?.signal;
  if (signal?.aborted) return [];
  const requestId = signal ? crypto.randomUUID() : undefined;
  let finished = false;
  let cancel: (() => void) | undefined;
  const stopWalk = () => {
    if (requestId) void invoke("cancel_repository_search", { requestId }).catch(() => {});
  };
  try {
    const onProgress = options?.onProgress
      ? new Channel<T[]>((entries) => {
          // The channel and the final IPC response can arrive out of order.
          if (!finished && !signal?.aborted) options.onProgress?.(entries);
        })
      : undefined;
    // Release the watchdog immediately on abort, even while an OS read is still pending.
    const aborted = signal && new Promise<T[]>((resolve) => {
      cancel = () => {
        stopWalk();
        resolve([]);
      };
      signal.addEventListener("abort", cancel, { once: true });
    });
    const search = invoke<T[]>(command, { root, query, relativeDir: relativeDir || null, requestId, onProgress });
    const entries = await trackAsyncOperation(
      command === "search_repository_files" ? "搜索仓库文件" : "搜索仓库内容",
      aborted ? Promise.race([search, aborted]) : search,
      REPO_EXPLORER_SEARCH_TIMEOUT_MS,
    );
    return signal?.aborted ? [] : entries;
  } catch (error) {
    // A timeout only rejects the JS promise. Stop the disk walk as well.
    if (options && !signal?.aborted) {
      stopWalk();
      throw error;
    }
    return [];
  } finally {
    finished = true;
    if (cancel) signal?.removeEventListener("abort", cancel);
  }
}

export function searchRepositoryFiles(
  repositoryRoot: string,
  query: string,
  relativeDir?: string,
  options?: SearchOptions<RepositoryExplorerEntry>,
): Promise<RepositoryExplorerEntry[]> {
  return runRepositorySearch("search_repository_files", repositoryRoot, query, relativeDir, options);
}

export function searchRepositoryFileContents(
  repositoryRoot: string,
  query: string,
  relativeDir?: string,
  options?: SearchOptions<RepositoryFileContentMatch>,
): Promise<RepositoryFileContentMatch[]> {
  return runRepositorySearch("search_repository_file_contents", repositoryRoot, query, relativeDir, options);
}

/**
 * List files and directories (including empty folders) for the file explorer tree.
 */
export async function listRepositoryExplorerEntries(
  repositoryRoot: string,
): Promise<RepositoryExplorerEntry[]> {
  return trackAsyncOperation(
    "列出仓库文件",
    invoke<RepositoryExplorerEntry[]>("list_repository_explorer_entries", {
      root: repositoryRoot,
    }),
    REPO_EXPLORER_LIST_TIMEOUT_MS,
  );
}

/** List one directory level for lazy file-tree expansion (`relativeDir` empty = repo root). */
export async function listRepositoryExplorerChildren(
  repositoryRoot: string,
  relativeDir = "",
  directoriesOnly = false,
): Promise<RepositoryExplorerEntry[]> {
  return trackAsyncOperation(
    "加载目录",
    invoke<RepositoryExplorerEntry[]>("list_repository_explorer_children", {
      root: repositoryRoot,
      relativeDir,
      directoriesOnly,
    }),
    REPO_EXPLORER_LIST_TIMEOUT_MS,
  );
}

/**
 * List immediate children of one directory AND pre-peek single-child directory chains
 * (e.g. Java `src/main/java/com/example/app`) in a single IPC call.
 */
export async function listRepositoryExplorerChildrenCompact(
  repositoryRoot: string,
  relativeDir = "",
): Promise<RepositoryExplorerCompactChildren> {
  return trackAsyncOperation(
    "加载目录",
    invoke<RepositoryExplorerCompactChildren>("list_repository_explorer_children_compact", {
      root: repositoryRoot,
      relativeDir,
    }),
    REPO_EXPLORER_LIST_TIMEOUT_MS,
  );
}

/**
 * List a bounded subtree under `relativeDir` in BFS order (for recursive expand in deep projects).
 */
export async function listRepositoryExplorerSubtree(
  repositoryRoot: string,
  relativeDir = "",
): Promise<CompactDirListing[]> {
  return trackAsyncOperation(
    "展开子目录",
    invoke<CompactDirListing[]>("list_repository_explorer_subtree", {
      root: repositoryRoot,
      relativeDir,
    }),
    REPO_EXPLORER_LIST_TIMEOUT_MS,
  );
}

/**
 * Create an empty file at a path relative to the repository root.
 */
export async function createRepositoryFile(
  repositoryRoot: string,
  relativePath: string,
): Promise<void> {
  await trackAsyncOperation(
    "创建文件",
    invoke<void>("create_repository_file", {
      root: repositoryRoot,
      relativePath,
    }),
    REPO_FILE_MUTATION_TIMEOUT_MS,
  );
}

/**
 * Create a directory at a path relative to the repository root.
 */
export async function createRepositoryDirectory(
  repositoryRoot: string,
  relativePath: string,
): Promise<void> {
  await trackAsyncOperation(
    "创建目录",
    invoke<void>("create_repository_directory", {
      root: repositoryRoot,
      relativePath,
    }),
    REPO_FILE_MUTATION_TIMEOUT_MS,
  );
}

/**
 * Delete a file or directory (recursive for directories) relative to the repository root.
 */
export async function deleteRepositoryEntry(
  repositoryRoot: string,
  relativePath: string,
): Promise<void> {
  await trackAsyncOperation(
    "删除路径",
    invoke<void>("delete_repository_entry", {
      root: repositoryRoot,
      relativePath,
    }),
    REPO_FILE_MUTATION_TIMEOUT_MS,
  );
}

/**
 * Rename or move a file or directory within the repository root.
 *
 * Both paths must be relative to `repositoryRoot`. The destination parent
 * directory must already exist (rename does not auto-create parents); the
 * destination itself must NOT exist. Cross-directory renames are allowed.
 */
export async function renameRepositoryEntry(
  repositoryRoot: string,
  oldRelativePath: string,
  newRelativePath: string,
): Promise<void> {
  await trackAsyncOperation(
    "重命名路径",
    invoke<void>("rename_repository_entry", {
      root: repositoryRoot,
      oldRelativePath,
      newRelativePath,
    }),
    REPO_FILE_MUTATION_TIMEOUT_MS,
  );
}
