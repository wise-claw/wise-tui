import { CheckOutlined, DownOutlined, FolderOutlined, SearchOutlined } from "@ant-design/icons";
import { Input, Popover } from "antd";
import { useMemo, useState } from "react";
import type { ProjectItem, Repository } from "../../types";
import "./NewSessionRepositoryPicker.css";

export interface NewSessionRepositoryPickerProps {
  repositories: Repository[];
  selectedRepositoryId: number | null;
  defaultProject?: ProjectItem | null;
  onSelect: (repositoryId: number | null) => void;
  disabled?: boolean;
}

/** 只选择下一次新建会话的目标，不改变正在进行的会话。 */
export function NewSessionRepositoryPicker({
  repositories,
  selectedRepositoryId,
  defaultProject,
  onSelect,
  disabled = false,
}: NewSessionRepositoryPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const selected = repositories.find((repo) => repo.id === selectedRepositoryId);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtered = useMemo(() => repositories.filter((repo) =>
    `${repo.name}\n${repo.path}`.toLocaleLowerCase().includes(normalizedQuery),
  ), [repositories, normalizedQuery]);
  const showProject = defaultProject && `${defaultProject.name}\n${defaultProject.rootPath ?? ""}`
    .toLocaleLowerCase().includes(normalizedQuery);
  const select = (id: number | null) => {
    onSelect(id);
    setOpen(false);
    setQuery("");
  };
  return (
    <Popover
      trigger="click"
      placement="topLeft"
      open={open && !disabled}
      onOpenChange={(next) => { setOpen(next); setQuery(""); }}
      classNames={{ root: "app-new-session-repository-popover" }}
      content={
        <div className="app-new-session-repository-menu">
          <Input
            autoFocus
            prefix={<SearchOutlined />}
            variant="borderless"
            placeholder="搜索仓库"
            aria-label="搜索仓库"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") { setOpen(false); event.stopPropagation(); }
            }}
          />
          <div className="app-new-session-repository-list" role="menu" aria-label="新会话目标仓库">
            {showProject ? (
              <button type="button" role="menuitemradio" aria-checked={selectedRepositoryId == null}
                className="app-new-session-repository-option" onClick={() => select(null)}>
                <FolderOutlined /><span className="app-new-session-repository-option__copy">
                  <span>{defaultProject.name}</span><small>当前工作区</small>
                </span>{selectedRepositoryId == null ? <CheckOutlined /> : null}
              </button>
            ) : null}
            {filtered.map((repo) => (
              <button type="button" key={repo.id} role="menuitemradio" aria-checked={repo.id === selectedRepositoryId}
                className="app-new-session-repository-option" title={repo.path} onClick={() => select(repo.id)}>
                <FolderOutlined /><span className="app-new-session-repository-option__copy">
                  <span>{repo.name}</span><small>{repo.path}</small>
                </span>{repo.id === selectedRepositoryId ? <CheckOutlined /> : null}
              </button>
            ))}
            {!filtered.length && !showProject ? <div className="app-new-session-repository-empty">{normalizedQuery ? "未找到匹配的仓库" : "请先从侧栏添加仓库"}</div> : null}
          </div>
          <div className="app-new-session-repository-hint">选择后，点击「新建会话」开始</div>
        </div>
      }
    >
      <button type="button" className="app-session-quick-pill app-new-session-repository-trigger"
        disabled={disabled} aria-haspopup="dialog" aria-expanded={open && !disabled} aria-label="切换新会话仓库"
        title={selected?.path ?? defaultProject?.rootPath ?? "选择新会话使用的仓库"}>
        <FolderOutlined /><span>{selected?.name ?? defaultProject?.name ?? "选择仓库"}</span><DownOutlined />
      </button>
    </Popover>
  );
}
