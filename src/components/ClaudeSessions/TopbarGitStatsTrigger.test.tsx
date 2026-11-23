import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Repository } from "../../types";
import {
  resolveTopbarGitPanelEntries,
  TopbarGitStatsTrigger,
} from "./TopbarGitStatsTrigger";

const makeRepo = (id: number, path: string, name: string): Repository => ({
  id,
  name,
  path,
  branch: "main",
  status: "clean",
  executionEngine: "codex",
});

describe("TopbarGitStatsTrigger", () => {
  test("收起态暴露弹窗语义（aria-haspopup=dialog）", () => {
    const html = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 768, deletions: 9, ahead: 0, behind: 0 }}
        collapsed
        onToggleSidebar={() => {}}
        paneIndex={0}
      />,
    );

    expect(html).toContain("+768");
    expect(html).toContain("−9");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
  });

  test("展开态主屏仍直接跳转侧栏 Git 面板，不声明弹窗语义", () => {
    const html = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 12, deletions: 3, ahead: 0, behind: 0 }}
        collapsed={false}
        onToggleSidebar={() => {}}
        paneIndex={0}
      />,
    );

    expect(html).toContain("+12");
    expect(html).not.toContain('aria-haspopup="dialog"');
  });

  test("多屏额外窗格（无侧栏折叠按钮）也启用弹窗语义", () => {
    const html = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 5, deletions: 1, ahead: 0, behind: 0 }}
        collapsed={false}
        paneIndex={1}
      />,
    );

    expect(html).toContain('aria-haspopup="dialog"');
  });

  test("resolveTopbarGitPanelEntries 支持单仓、父目录多子仓与多仓工作区成员", () => {
    const parent = makeRepo(1, "/workspace", "workspace");
    const childA = makeRepo(2, "/workspace/a", "a");
    const childB = makeRepo(3, "/workspace/b", "b");

    const multiChildren = resolveTopbarGitPanelEntries({
      repositoryPath: "/workspace",
      repositoryName: "workspace",
      activeRepository: parent,
      repositories: [parent, childA, childB],
    });
    expect(multiChildren.map((entry) => entry.path)).toEqual(["/workspace/a", "/workspace/b"]);

    const single = resolveTopbarGitPanelEntries({
      repositoryPath: "/workspace/a",
      repositoryName: "a",
      activeRepository: childA,
      repositories: [parent, childA, childB],
    });
    expect(single.map((entry) => entry.path)).toEqual(["/workspace/a"]);
    expect(single[0]?.executionEngine).toBe("codex-rpc");

    const explicitMulti = resolveTopbarGitPanelEntries({
      repositoryPath: "/workspace/a",
      repositoryName: "a",
      activeRepository: childA,
      repositories: [parent, childA, childB],
      multiRepoWorkspace: {
        id: "mrw_1",
        name: "联动工作区",
        repositoryIds: [childA.id, childB.id],
        createdAt: 1,
        updatedAt: 1,
      },
    });
    expect(explicitMulti.map((entry) => entry.path)).toEqual(["/workspace/a", "/workspace/b"]);
  });
});
