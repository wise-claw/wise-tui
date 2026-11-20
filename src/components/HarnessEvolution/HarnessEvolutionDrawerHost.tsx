import { Drawer } from "antd";
import { Suspense, useMemo } from "react";
import { normalizeHarnessRepoKey } from "../../services/harnessEvolution";
import {
  closeHarnessEvolutionDrawer,
  useHarnessEvolutionDrawer,
} from "../../stores/harnessEvolutionStore";
import type { ClaudeSession } from "../../types";
import { lazyWithRetry } from "../../utils/lazyWithRetry";

const LazyHarnessEvolutionReviewPanel = lazyWithRetry(() =>
  import("./HarnessEvolutionReviewPanel").then((module) => ({
    default: module.HarnessEvolutionReviewPanel,
  })),
);

export interface HarnessEvolutionDrawerHostProps {
  sessions: readonly ClaudeSession[];
  activeSessionId: string | null;
}

export function HarnessEvolutionDrawerHost({
  sessions,
  activeSessionId,
}: HarnessEvolutionDrawerHostProps) {
  const drawer = useHarnessEvolutionDrawer();

  const activeSession = useMemo(() => {
    if (!drawer.open || !drawer.repositoryPath) return null;
    const targetRepoKey = normalizeHarnessRepoKey(drawer.repositoryPath);
    if (!targetRepoKey) return null;
    if (activeSessionId) {
      const found = sessions.find((item) => item.id === activeSessionId);
      if (found && normalizeHarnessRepoKey(found.repositoryPath) === targetRepoKey) {
        return found;
      }
    }
    const matching = sessions.filter(
      (item) =>
        normalizeHarnessRepoKey(item.repositoryPath) === targetRepoKey &&
        !item.isSide &&
        !item.groupExecution,
    );
    if (matching.length === 0) return null;
    return matching.reduce((latest, cur) =>
      (cur.createdAt ?? 0) >= (latest.createdAt ?? 0) ? cur : latest,
    );
  }, [activeSessionId, drawer.open, drawer.repositoryPath, sessions]);

  if (!drawer.open || !drawer.repositoryPath) return null;

  const title = drawer.repositoryName
    ? `Harness 自进化 · ${drawer.repositoryName}`
    : "Harness 自进化";

  return (
    <Drawer
      title={title}
      placement="right"
      width={720}
      open={drawer.open}
      destroyOnClose
      onClose={closeHarnessEvolutionDrawer}
    >
      <Suspense fallback={null}>
        <LazyHarnessEvolutionReviewPanel
          repositoryPath={drawer.repositoryPath}
          activeSession={activeSession}
        />
      </Suspense>
    </Drawer>
  );
}
