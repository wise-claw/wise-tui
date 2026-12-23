import { useMemo } from "react";
import { Dropdown } from "antd";
import { DownOutlined } from "@ant-design/icons";
import type { ProjectItem, Repository } from "../../types";
import type { WorkspaceFocus } from "../../utils/workspaceMode";
import { markPaneActive } from "../../stores/activePaneIndexStore";
import { buildWorkspaceRepositoryFlatSelectOptions } from "../../utils/workspaceRepositoryTreeSelect";

export interface PaneRepositoryPickerProps {
  label: string;
  selectedKey: string;
  items: Array<{ key: string; label: string; kind?: "project" | "repo" }>;
  onSelectKey: (key: string) => void;
}

/** 顶栏仓库 / 工作区下拉切换器（第二屏与收起态第一屏共用）。 */
export function PaneRepositoryPicker({
  label,
  selectedKey,
  items,
  onSelectKey,
}: PaneRepositoryPickerProps) {
  return (
    <Dropdown
      trigger={["click"]}
      classNames={{ root: "app-claude-pane-repository-menu" }}
      getPopupContainer={() =>
        (typeof document !== "undefined"
          ? document.querySelector<HTMLElement>(".ant-app")
          : null) ?? document.body
      }
      menu={{
        selectable: true,
        selectedKeys: selectedKey ? [selectedKey] : [],
        items: items.map((item) => ({
          key: item.key,
          label: (
            <span className="app-claude-pane-repository-menu__item">
              <span className="app-claude-pane-repository-menu__label">{item.label}</span>
              {item.kind === "project" ? (
                <span className="app-claude-pane-repository-menu__kind">工作区</span>
              ) : null}
            </span>
          ),
        })),
        style: { maxHeight: 360, overflowY: "auto" },
        onClick: ({ key }) => {
          onSelectKey(String(key));
        },
      }}
    >
      <button
        type="button"
        className="app-claude-pane-repository-dropdown"
        aria-label="切换仓库"
        title={`当前：${label}（点击切换仓库）`}
      >
        <span className="app-claude-pane-repository-dropdown__label">{label}</span>
        <DownOutlined className="app-claude-pane-repository-dropdown__chevron" aria-hidden="true" />
      </button>
    </Dropdown>
  );
}

export function resolveCollapsedTopbarRepositorySelection(input: {
  activeProject?: ProjectItem | null;
  activeWorkspaceFocus?: WorkspaceFocus;
  activeRepository?: Repository;
  projects: readonly ProjectItem[];
  repositories: readonly Repository[];
  includeProjects: boolean;
}): {
  selectedKey: string;
  label: string;
  items: Array<{ key: string; label: string; kind: "project" | "repo" }>;
} {
  const {
    activeProject,
    activeWorkspaceFocus = "repository",
    activeRepository,
    projects,
    repositories,
    includeProjects,
  } = input;

  const flatOptions = buildWorkspaceRepositoryFlatSelectOptions(projects, repositories, {
    includeProjects,
  });
  const items = flatOptions.map((item) => ({ key: item.value, label: item.label, kind: item.kind }));

  if (activeWorkspaceFocus === "project" && activeProject) {
    const selectedKey = `project:${activeProject.id}`;
    const matched = flatOptions.find((item) => item.value === selectedKey);
    return {
      selectedKey,
      label: matched?.label || activeProject.name?.trim() || "未命名工作区",
      items,
    };
  }

  if (activeRepository) {
    const selectedKey = `repo:${activeRepository.id}`;
    const matched = flatOptions.find((item) => item.value === selectedKey);
    return {
      selectedKey,
      label: matched?.label || activeRepository.name?.trim() || activeRepository.path,
      items,
    };
  }

  return {
    selectedKey: "",
    label: items[0]?.label ?? "选择仓库",
    items,
  };
}

export interface CollapsedTopbarRepositoryPickerProps {
  activeProject?: ProjectItem | null;
  activeWorkspaceFocus?: WorkspaceFocus;
  activeRepository?: Repository;
  projects: readonly ProjectItem[];
  repositories: readonly Repository[];
  paneIndex: number;
  onSelectRepository?: (repositoryId: number) => void;
  onSelectProject?: (projectId: string) => void;
}

export function CollapsedTopbarRepositoryPicker({
  activeProject,
  activeWorkspaceFocus = "repository",
  activeRepository,
  projects,
  repositories,
  paneIndex,
  onSelectRepository,
  onSelectProject,
}: CollapsedTopbarRepositoryPickerProps) {
  const selection = useMemo(
    () =>
      resolveCollapsedTopbarRepositorySelection({
        activeProject,
        activeWorkspaceFocus,
        activeRepository,
        projects,
        repositories,
        includeProjects: Boolean(onSelectProject),
      }),
    [
      activeProject,
      activeWorkspaceFocus,
      activeRepository,
      projects,
      repositories,
      onSelectProject,
    ],
  );

  if (selection.items.length === 0) return null;

  return (
    <PaneRepositoryPicker
      label={selection.label}
      selectedKey={selection.selectedKey}
      items={selection.items}
      onSelectKey={(key) => {
        markPaneActive(paneIndex);
        if (key.startsWith("repo:")) {
          const repositoryId = Number(key.slice(5));
          if (Number.isFinite(repositoryId)) onSelectRepository?.(repositoryId);
        } else if (key.startsWith("project:")) {
          const projectId = key.slice(8).trim();
          if (projectId) onSelectProject?.(projectId);
        }
      }}
    />
  );
}
