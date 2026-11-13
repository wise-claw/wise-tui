import type { GitShortcutTarget } from "../hooks/useGitActionShortcuts";
import type { WiseHudSessionSnapshot } from "./wiseHudSnapshot";

/** HUD 没有 Git 面板上下文，按当前会话仓库、再回退到当前选中仓库解析。 */
export function resolveHudGitShortcutTarget(
  snapshot: WiseHudSessionSnapshot,
): GitShortcutTarget | null {
  const session = snapshot.composerSession;
  if (session) {
    const sessionPath = session.repositoryPath?.trim() ?? "";
    if (sessionPath) {
      return {
        repositoryPath: sessionPath,
        repositoryName: session.repositoryName?.trim() || undefined,
        executionEngine: session.executionEngine ?? snapshot.engine,
      };
    }
  }
  const repository = snapshot.repositories.find(
    (item) => item.id === snapshot.activeRepositoryId,
  );
  const repositoryPath = repository?.path?.trim() ?? "";
  if (!repositoryPath) return null;
  return {
    repositoryPath,
    repositoryName: repository?.name?.trim() || undefined,
    executionEngine: snapshot.engine,
  };
}
