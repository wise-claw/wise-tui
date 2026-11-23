import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProjectItem, Repository } from "../../types";
import {
  PaneRepositoryPicker,
  resolveCollapsedTopbarRepositorySelection,
} from "./PaneRepositoryPicker";

const makeRepo = (id: number, path: string, name: string): Repository => ({
  id,
  name,
  path,
  branch: "main",
  status: "clean",
});

const makeProject = (id: string, name: string, repositoryIds: number[]): ProjectItem => ({
  id,
  name,
  rootPath: `/ws/${id}`,
  repositoryIds,
});

describe("PaneRepositoryPicker", () => {
  test("仓库聚焦态选中当前仓库，并包含工作区及独立仓库列表", () => {
    const repoA = makeRepo(1, "/ws/p1/a", "wise-tui");
    const repoB = makeRepo(2, "/ws/p1/b", "wise-api");
    const standalone = makeRepo(3, "/standalone/c", "tools");
    const project = makeProject("p1", "主工作区", [1, 2]);

    const result = resolveCollapsedTopbarRepositorySelection({
      activeProject: project,
      activeWorkspaceFocus: "repository",
      activeRepository: repoA,
      projects: [project],
      repositories: [repoA, repoB, standalone],
      includeProjects: true,
    });

    expect(result.selectedKey).toBe("repo:1");
    expect(result.label).toBe("wise-tui");
    expect(result.items.map((item) => item.key)).toEqual([
      "project:p1",
      "repo:1",
      "repo:2",
      "repo:3",
    ]);
  });

  test("工作区聚焦态选中对应 Project 并展示工作区名", () => {
    const repoA = makeRepo(1, "/ws/p1/a", "wise-tui");
    const project = makeProject("p1", "主工作区", [1]);

    const result = resolveCollapsedTopbarRepositorySelection({
      activeProject: project,
      activeWorkspaceFocus: "project",
      activeRepository: repoA,
      projects: [project],
      repositories: [repoA],
      includeProjects: true,
    });

    expect(result.selectedKey).toBe("project:p1");
    expect(result.label).toBe("主工作区");
  });

  test("渲染与第二屏一致的仓库下拉触发按钮", () => {
    const html = renderToStaticMarkup(
      <PaneRepositoryPicker
        label="wise-tui"
        selectedKey="repo:1"
        items={[{ key: "repo:1", label: "wise-tui" }]}
        onSelectKey={() => {}}
      />,
    );

    expect(html).toContain("app-claude-pane-repository-dropdown");
    expect(html).toContain('aria-label="切换仓库"');
    expect(html).toContain("wise-tui");
  });
});
