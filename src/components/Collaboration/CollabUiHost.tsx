import { memo, Suspense } from "react";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import {
  useCollabAgentScope,
  useCollabProjectSharing,
  useCollabRequirementCreate,
  useOpenCollabRequirementDetail,
} from "../../stores/collabUiStore";

const LazyCollabRepositoryAgentsModal = lazyWithRetry(() =>
  import("./agents/CollabRepositoryAgentsModal").then((m) => ({
    default: m.CollabRepositoryAgentsModal,
  })),
);
const LazyCollabProjectSharingModal = lazyWithRetry(() =>
  import("./resources/CollabProjectSharingModal").then((m) => ({
    default: m.CollabProjectSharingModal,
  })),
);
const LazyCollabRequirementCreateModal = lazyWithRetry(() =>
  import("./requirement/CollabRequirementCreateModal").then((m) => ({
    default: m.CollabRequirementCreateModal,
  })),
);
const LazyCollabRequirementDetailDrawer = lazyWithRetry(() =>
  import("./requirement/CollabRequirementDetailDrawer").then((m) => ({
    default: m.CollabRequirementDetailDrawer,
  })),
);

const CollabRepositoryAgentsModalHost = memo(function CollabRepositoryAgentsModalHost() {
  const scope = useCollabAgentScope();
  if (!scope) return null;
  return (
    <Suspense fallback={null}>
      <LazyCollabRepositoryAgentsModal />
    </Suspense>
  );
});

const CollabProjectSharingModalHost = memo(function CollabProjectSharingModalHost() {
  const scope = useCollabProjectSharing();
  if (!scope) return null;
  return (
    <Suspense fallback={null}>
      <LazyCollabProjectSharingModal />
    </Suspense>
  );
});

const CollabRequirementCreateModalHost = memo(function CollabRequirementCreateModalHost() {
  const preset = useCollabRequirementCreate();
  if (!preset) return null;
  return (
    <Suspense fallback={null}>
      <LazyCollabRequirementCreateModal />
    </Suspense>
  );
});

const CollabRequirementDetailDrawerHost = memo(function CollabRequirementDetailDrawerHost() {
  const detail = useOpenCollabRequirementDetail();
  if (!detail.requirementId) return null;
  return (
    <Suspense fallback={null}>
      <LazyCollabRequirementDetailDrawer />
    </Suspense>
  );
});

/** 协作层全局浮层（仓库智能体管理、项目协作与共享、需求详情），按需懒加载挂载，避免冷启动拉入全部协作弹窗 chunk。 */
export function CollabUiHost() {
  return (
    <>
      <CollabRepositoryAgentsModalHost />
      <CollabProjectSharingModalHost />
      <CollabRequirementCreateModalHost />
      <CollabRequirementDetailDrawerHost />
    </>
  );
}
