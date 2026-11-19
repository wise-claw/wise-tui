import { chatMessageFileBasename, pickMovedFileCandidate } from "../utils/chatMessageMovedFile";
import { statProjectRelativeFile } from "./projectRelativeFiles";
import { searchRepositoryFiles } from "./repositoryFiles";

export interface ResolvedChatMessageFile {
  /** 最终用来打开文件的仓库相对路径（可能是移动后的新位置）。 */
  relativePath: string;
  /** 记录路径已不存在，改用了搜索到的新位置。 */
  moved: boolean;
}

/** 依赖注入点：生产走真实 IPC，测试可直接传桩函数，避免 mock.module 全局污染。 */
export interface ChatMessageFileResolveDeps {
  stat: (repositoryPath: string, relativePath: string) => Promise<unknown>;
  search: (
    repositoryPath: string,
    fileName: string,
  ) => Promise<Array<{ path: string; isDir: boolean }>>;
}

const defaultDeps: ChatMessageFileResolveDeps = {
  stat: statProjectRelativeFile,
  search: searchRepositoryFiles,
};

/**
 * 点击会话消息里的文件行时，解析真正要打开的仓库相对路径。
 *
 * - 记录路径仍存在：原样返回（绝大多数情况，零额外开销之外的一次 stat）；
 * - 记录路径已被移动/删除：按文件名在仓库内搜索，挑出最可能的新位置返回；
 * - 找不到：返回 moved=false + 原路径，由调用方给出可见提示。
 *
 * 只读探测，不改动任何历史消息数据。
 */
export async function resolveChatMessageFileForOpen(
  repositoryPath: string,
  relativePath: string,
  deps: ChatMessageFileResolveDeps = defaultDeps,
): Promise<ResolvedChatMessageFile> {
  const original = relativePath.trim();
  if (!original) return { relativePath, moved: false };

  try {
    await deps.stat(repositoryPath, original);
    return { relativePath: original, moved: false };
  } catch {
    // 记录路径读不到（不存在 / 非普通文件）→ 继续尝试按文件名找回。
  }

  const fileName = chatMessageFileBasename(original);
  if (!fileName) return { relativePath: original, moved: false };

  let candidates;
  try {
    candidates = await deps.search(repositoryPath, fileName);
  } catch {
    return { relativePath: original, moved: false };
  }

  const moved = pickMovedFileCandidate(
    original,
    candidates.map((entry) => ({ path: entry.path, isDir: entry.isDir })),
  );
  if (moved && moved !== original.replace(/\\/g, "/").replace(/^\/+/, "")) {
    return { relativePath: moved, moved: true };
  }
  return { relativePath: original, moved: false };
}
