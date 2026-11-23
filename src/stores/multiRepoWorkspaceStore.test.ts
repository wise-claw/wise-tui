import { beforeEach, describe, expect, test } from "bun:test";
import {
  __resetMultiRepoWorkspaceStoreForTest,
  addRepositoriesToMultiRepoWorkspace,
  closeMultiRepoWorkspaceModal,
  createMultiRepoWorkspace,
  deleteMultiRepoWorkspace,
  getMultiRepoWorkspaceById,
  getMultiRepoWorkspaceStoreSnapshot,
  onMultiRepoWorkspaceScopeChanged,
  openCreateMultiRepoWorkspaceModal,
  openEditMultiRepoWorkspaceModal,
  pruneDeletedRepositoriesFromMultiRepoWorkspaces,
  removeRepositoryFromMultiRepoWorkspace,
  setActiveMultiRepoWorkspaceId,
  updateMultiRepoWorkspace,
  type MultiRepoWorkspaceScopeChangeEvent,
} from "./multiRepoWorkspaceStore";

describe("multiRepoWorkspaceStore", () => {
  beforeEach(() => {
    __resetMultiRepoWorkspaceStoreForTest();
  });

  test("supports creating, dynamically adjusting repos, and emitting scope change events", () => {
    const events: MultiRepoWorkspaceScopeChangeEvent[] = [];
    const unsubscribe = onMultiRepoWorkspaceScopeChanged((event) => events.push(event));

    const created = createMultiRepoWorkspace({
      name: "联调组",
      repositoryIds: [1, 2, 1],
    });
    expect(created.repositoryIds).toEqual([1, 2]);
    expect(getMultiRepoWorkspaceById(created.id)?.name).toBe("联调组");

    // 动态新增仓库 3
    addRepositoriesToMultiRepoWorkspace(created.id, [3]);
    expect(getMultiRepoWorkspaceById(created.id)?.repositoryIds).toEqual([1, 2, 3]);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      workspaceId: created.id,
      previousRepositoryIds: [1, 2],
      nextRepositoryIds: [1, 2, 3],
    });

    // 动态移出仓库 2
    removeRepositoryFromMultiRepoWorkspace(created.id, 2);
    expect(getMultiRepoWorkspaceById(created.id)?.repositoryIds).toEqual([1, 3]);
    expect(events).toHaveLength(2);

    // 仅重命名不触发 scopeChange
    updateMultiRepoWorkspace(created.id, { name: "全栈联调" });
    expect(getMultiRepoWorkspaceById(created.id)?.name).toBe("全栈联调");
    expect(events).toHaveLength(2);

    unsubscribe();
  });

  test("manages active workspace, modal state, pruning, and deletion cleanly", () => {
    const ws = createMultiRepoWorkspace({ name: "组合A", repositoryIds: [10, 20] });
    setActiveMultiRepoWorkspaceId(ws.id);
    expect(getMultiRepoWorkspaceStoreSnapshot().activeWorkspaceId).toBe(ws.id);

    openEditMultiRepoWorkspaceModal(ws.id);
    expect(getMultiRepoWorkspaceStoreSnapshot().modal).toEqual({
      open: true,
      mode: "edit",
      workspaceId: ws.id,
      preselectedRepositoryIds: [10, 20],
    });

    closeMultiRepoWorkspaceModal();
    expect(getMultiRepoWorkspaceStoreSnapshot().modal.open).toBe(false);

    openCreateMultiRepoWorkspaceModal([10]);
    expect(getMultiRepoWorkspaceStoreSnapshot().modal.mode).toBe("create");
    expect(getMultiRepoWorkspaceStoreSnapshot().modal.preselectedRepositoryIds).toEqual([10]);

    // 清理全局已删除的仓库 20
    pruneDeletedRepositoriesFromMultiRepoWorkspaces(new Set([10]));
    expect(getMultiRepoWorkspaceById(ws.id)?.repositoryIds).toEqual([10]);

    // 解散多仓工作区后自动清空 activeWorkspaceId
    deleteMultiRepoWorkspace(ws.id);
    expect(getMultiRepoWorkspaceById(ws.id)).toBeNull();
    expect(getMultiRepoWorkspaceStoreSnapshot().activeWorkspaceId).toBeNull();
  });
});
