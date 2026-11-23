import { useEffect, useMemo, useState } from "react";
import { App as AntdApp, Button, Checkbox, Empty, Input, Modal } from "antd";
import { CloseOutlined, FolderAddOutlined, SearchOutlined } from "@ant-design/icons";
import type { Repository } from "../../types";
import type { MultiRepoWorkspace } from "../../types/multiRepoWorkspace";
import {
  closeMultiRepoWorkspaceModal,
  createMultiRepoWorkspace,
  updateMultiRepoWorkspace,
  useMultiRepoWorkspaceStore,
} from "../../stores/multiRepoWorkspaceStore";
import { suggestMultiRepoWorkspaceName } from "../../utils/multiRepoWorkspace";
import { repositorySidebarDisplayName } from "../../utils/repositoryType";
import "./MultiRepoWorkspaceModal.css";

interface Props {
  repositories: Repository[];
  /** 允许在弹窗内直接选择本地新文件夹并注册为 Wise 仓库。 */
  onPickAndRegisterFolder?: () => Promise<Repository | null>;
  /** 创建或保存成功后的回调（例如立即激活该多仓工作区）。 */
  onWorkspaceSaved?: (workspace: MultiRepoWorkspace, mode: "create" | "edit") => void;
}

export function MultiRepoWorkspaceModal({
  repositories,
  onPickAndRegisterFolder,
  onWorkspaceSaved,
}: Props) {
  const { message } = AntdApp.useApp();
  const { modal, workspaces } = useMultiRepoWorkspaceStore();
  const editingWorkspace = useMemo(
    () =>
      modal.mode === "edit" && modal.workspaceId
        ? workspaces.find((ws) => ws.id === modal.workspaceId) ?? null
        : null,
    [modal.mode, modal.workspaceId, workspaces],
  );

  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [query, setQuery] = useState("");
  const [addingFolder, setAddingFolder] = useState(false);

  const repoById = useMemo(
    () => new Map(repositories.map((repo) => [repo.id, repo] as const)),
    [repositories],
  );

  useEffect(() => {
    if (!modal.open) return;
    setQuery("");
    if (modal.mode === "edit" && editingWorkspace) {
      setName(editingWorkspace.name);
      setNameTouched(true);
      setSelectedIds(editingWorkspace.repositoryIds.filter((id) => repoById.has(id)));
      return;
    }
    const initialIds = modal.preselectedRepositoryIds.filter((id) => repoById.has(id));
    setSelectedIds(initialIds);
    const initialRepos = initialIds
      .map((id) => repoById.get(id))
      .filter((repo): repo is Repository => Boolean(repo));
    setName(initialRepos.length > 0 ? suggestMultiRepoWorkspaceName(initialRepos) : "");
    setNameTouched(false);
  }, [modal.open, modal.mode, modal.workspaceId, modal.preselectedRepositoryIds, editingWorkspace, repoById]);

  const selectedRepos = useMemo(
    () =>
      selectedIds
        .map((id) => repoById.get(id))
        .filter((repo): repo is Repository => Boolean(repo)),
    [selectedIds, repoById],
  );

  useEffect(() => {
    if (!modal.open || nameTouched) return;
    setName(selectedRepos.length > 0 ? suggestMultiRepoWorkspaceName(selectedRepos) : "");
  }, [modal.open, nameTouched, selectedRepos]);

  const filteredRepositories = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return repositories;
    return repositories.filter((repo) => {
      const display = repositorySidebarDisplayName(repo).toLowerCase();
      return (
        display.includes(trimmed) ||
        repo.name.toLowerCase().includes(trimmed) ||
        repo.path.toLowerCase().includes(trimmed)
      );
    });
  }, [query, repositories]);

  const toggleRepository = (repoId: number) => {
    setSelectedIds((prev) =>
      prev.includes(repoId) ? prev.filter((id) => id !== repoId) : [...prev, repoId],
    );
  };

  const promoteToPrimary = (repoId: number) => {
    setSelectedIds((prev) => [repoId, ...prev.filter((id) => id !== repoId)]);
  };

  const handleAddLocalFolder = async () => {
    if (!onPickAndRegisterFolder || addingFolder) return;
    setAddingFolder(true);
    try {
      const added = await onPickAndRegisterFolder();
      if (added) {
        setSelectedIds((prev) => (prev.includes(added.id) ? prev : [...prev, added.id]));
      }
    } catch (error) {
      message.error(`添加本地目录失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setAddingFolder(false);
    }
  };

  const handleSubmit = () => {
    if (selectedIds.length === 0) {
      message.warning("请至少选择 1 个仓库");
      return;
    }
    const finalName = name.trim() || suggestMultiRepoWorkspaceName(selectedRepos);
    if (modal.mode === "edit" && editingWorkspace) {
      const updated = updateMultiRepoWorkspace(editingWorkspace.id, {
        name: finalName,
        repositoryIds: selectedIds,
      });
      closeMultiRepoWorkspaceModal();
      if (updated) {
        message.success(`已更新多仓范围（${selectedIds.length} 个仓库）`);
        onWorkspaceSaved?.(updated, "edit");
      }
      return;
    }
    const created = createMultiRepoWorkspace({
      name: finalName,
      repositoryIds: selectedIds,
    });
    closeMultiRepoWorkspaceModal();
    message.success(`已创建多仓工作区「${created.name}」`);
    onWorkspaceSaved?.(created, "create");
  };

  return (
    <Modal
      title={modal.mode === "edit" ? "调整多仓工作区" : "新建多仓工作区"}
      open={modal.open}
      onCancel={closeMultiRepoWorkspaceModal}
      onOk={handleSubmit}
      okText={modal.mode === "edit" ? "保存调整" : "创建并进入多仓模式"}
      cancelText="取消"
      okButtonProps={{ disabled: selectedIds.length === 0 }}
      width={520}
      zIndex={1060}
      destroyOnHidden
    >
      <div className="multi-repo-modal__section">
        <div className="multi-repo-modal__label-row">
          <span className="multi-repo-modal__label">工作区名称</span>
        </div>
        <Input
          value={name}
          maxLength={64}
          placeholder="例如：全栈联调 / wise-tui + ai-agent-book"
          onChange={(event) => {
            setName(event.target.value);
            setNameTouched(true);
          }}
          onPressEnter={handleSubmit}
        />
      </div>

      <div className="multi-repo-modal__section">
        <div className="multi-repo-modal__label-row">
          <span className="multi-repo-modal__label">
            已选多仓范围（{selectedRepos.length} 个仓库）
          </span>
        </div>
        <div className="multi-repo-modal__selected-strip">
          {selectedRepos.length === 0 ? (
            <span className="multi-repo-modal__selected-empty">
              请在下方勾选要组织在一起同步开发的仓库
            </span>
          ) : (
            selectedRepos.map((repo, index) => (
              <span
                key={repo.id}
                className={`multi-repo-modal__selected-tag${index === 0 ? " multi-repo-modal__selected-tag--primary" : ""}`}
                title={repo.path}
              >
                <span>{repositorySidebarDisplayName(repo)}</span>
                {index === 0 ? (
                  <span className="multi-repo-modal__primary-badge">主目录</span>
                ) : (
                  <button
                    type="button"
                    className="multi-repo-modal__tag-btn"
                    title="设为 AI 主工作目录 (cwd)"
                    onClick={() => promoteToPrimary(repo.id)}
                  >
                    设为主
                  </button>
                )}
                <button
                  type="button"
                  className="multi-repo-modal__tag-btn multi-repo-modal__tag-btn--danger"
                  aria-label={`移除 ${repositorySidebarDisplayName(repo)}`}
                  title="移出本次多仓范围"
                  onClick={() => toggleRepository(repo.id)}
                >
                  <CloseOutlined />
                </button>
              </span>
            ))
          )}
        </div>
      </div>

      <div className="multi-repo-modal__section">
        <div className="multi-repo-modal__label-row">
          <span className="multi-repo-modal__label">选择要加入的仓库</span>
          <div className="multi-repo-modal__label-actions">
            {repositories.length > 0 ? (
              <>
                <Button
                  type="link"
                  size="small"
                  style={{ paddingInline: 4 }}
                  onClick={() => setSelectedIds(repositories.map((repo) => repo.id))}
                >
                  全选
                </Button>
                <Button
                  type="link"
                  size="small"
                  style={{ paddingInline: 4 }}
                  onClick={() => setSelectedIds([])}
                >
                  清空
                </Button>
              </>
            ) : null}
            {onPickAndRegisterFolder ? (
              <Button
                size="small"
                icon={<FolderAddOutlined />}
                loading={addingFolder}
                onClick={() => void handleAddLocalFolder()}
              >
                添加本地目录
              </Button>
            ) : null}
          </div>
        </div>

        {repositories.length > 4 ? (
          <Input
            size="small"
            allowClear
            value={query}
            placeholder="搜索已添加的仓库名称或路径…"
            prefix={<SearchOutlined />}
            onChange={(event) => setQuery(event.target.value)}
          />
        ) : null}

        <div className="multi-repo-modal__repo-list">
          {filteredRepositories.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={repositories.length === 0 ? "暂无已添加仓库，请点击上方「添加本地目录」" : "未找到匹配的仓库"}
              style={{ margin: "12px 0" }}
            />
          ) : (
            filteredRepositories.map((repo) => {
              const checked = selectedIds.includes(repo.id);
              return (
                <div
                  key={repo.id}
                  role="option"
                  aria-selected={checked}
                  className={`multi-repo-modal__repo-item${checked ? " multi-repo-modal__repo-item--checked" : ""}`}
                  onClick={() => toggleRepository(repo.id)}
                >
                  <Checkbox checked={checked} />
                  <div className="multi-repo-modal__repo-info">
                    <span className="multi-repo-modal__repo-name">
                      {repositorySidebarDisplayName(repo)}
                    </span>
                    <span className="multi-repo-modal__repo-path" title={repo.path}>
                      {repo.path}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {selectedIds.length === 1 ? (
          <div className="multi-repo-modal__hint multi-repo-modal__hint--warn">
            当前仅选择 1 个仓库；建议至少选择 2 个仓库进行多仓同步开发，也可先保存并随时增减成员。
          </div>
        ) : (
          <div className="multi-repo-modal__hint">
            作用范围严格限定为上方已勾选的仓库；增减仓库后，Git 变更视图、文件树及 AI 同步开发范围将实时生效。
          </div>
        )}
      </div>
    </Modal>
  );
}
