import { lazy, Suspense } from "react";
import { cancelRepositoryGroupCreate, closeRepositoryGroup, openRepositoryGroup, useGroupNavigation } from "../../../stores/collabGroupNavigationStore";
const Groups = lazy(() => import("./CollabGroupsHubSection").then((module) => ({ default: module.CollabGroupsHubSection })));

export function RepositoryGroupWorkspace({ onReloadExecutionTranscript }: { onReloadExecutionTranscript?: (sessionId: string) => void | Promise<void> } = {}) {
  const state = useGroupNavigation();
  if (!state.groupId && state.createRepositoryId == null) return null;
  return <div className={state.groupId ? "collab-group-workspace-layer" : "collab-group-create-host"}>
    <Suspense fallback={<div role="status">正在加载群组…</div>}>
      <Groups presentation="workspace" groupId={state.groupId} memberAgentId={state.memberAgentId} actionRequest={state.actionRequest} createRepositoryId={state.createRepositoryId}
        onReloadExecutionTranscript={onReloadExecutionTranscript} onSelectGroup={openRepositoryGroup} onCloseConversation={closeRepositoryGroup} onCancelCreate={cancelRepositoryGroupCreate} />
    </Suspense>
  </div>;
}
