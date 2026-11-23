import { App } from "antd";
import { Suspense, useCallback, useState } from "react";
import { useWorkspaceTodos } from "../../hooks/useWorkspaceTodos";
import {
  closeWorkspaceTodoCreateModal,
  useWorkspaceTodoCreateModalEpoch,
  useWorkspaceTodoCreateModalOpen,
} from "../../stores/workspaceTodosPanelStore";
import { createWorkspaceTodoItem } from "../../types/workspaceTodos";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import type { WorkspaceTodoEditInput } from "./WorkspaceTodoEditModal";

const LazyWorkspaceTodoEditModal = lazyWithRetry(() =>
  import("./WorkspaceTodoEditModal").then((module) => ({
    default: module.WorkspaceTodoEditModal,
  })),
);

function WorkspaceTodoCreateModalHost() {
  const { message } = App.useApp();
  const open = useWorkspaceTodoCreateModalOpen();
  const epoch = useWorkspaceTodoCreateModalEpoch();
  const { items, setItems } = useWorkspaceTodos();

  const handleSubmit = useCallback(
    async (input: WorkspaceTodoEditInput) => {
      const now = Date.now();
      const created = createWorkspaceTodoItem(input.title, now, input.quadrant);
      created.notes = input.notes;
      created.dueAt = input.dueAt;
      setItems([...items, created]);
      message.success("待办已新增");
    },
    [items, message, setItems],
  );

  return (
    <Suspense fallback={null}>
      <LazyWorkspaceTodoEditModal
        key={epoch}
        open={open}
        mode="create"
        initialItem={null}
        defaultQuadrant="schedule"
        onClose={closeWorkspaceTodoCreateModal}
        onSubmit={handleSubmit}
      />
    </Suspense>
  );
}

/** 首次触发全局「新增待办」快捷键时再挂载弹窗，避免首屏额外开销。 */
export function DeferredWorkspaceTodoCreateModal() {
  const open = useWorkspaceTodoCreateModalOpen();
  const [requested, setRequested] = useState(false);
  if (!requested && open) {
    setRequested(true);
  }
  if (!requested && !open) return null;
  return <WorkspaceTodoCreateModalHost />;
}
