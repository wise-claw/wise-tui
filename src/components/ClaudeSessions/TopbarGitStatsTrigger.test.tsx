import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Repository } from "../../types";
import {
  beginGitOperationActivity,
  endGitOperationActivity,
  resetGitOperationActivityStoreForTests,
} from "../../stores/gitOperationActivityStore";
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
  afterEach(() => {
    resetGitOperationActivityStoreForTests();
  });

  test("主屏统一以 dropdown 弹层展示 Git 操作内容（暴露 aria-haspopup=dialog）", () => {
    const html = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 768, deletions: 9, ahead: 0, behind: 0 }}
        paneIndex={0}
      />,
    );

    expect(html).toContain("+768");
    expect(html).toContain("−9");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("查看并操作 Git 变更");
  });

  test("多屏额外窗格同样以 dropdown 弹层展示 Git 操作内容", () => {
    const html = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 5, deletions: 1, ahead: 0, behind: 0 }}
        paneIndex={1}
      />,
    );

    expect(html).toContain("+5");
    expect(html).toContain("−1");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
  });

  test("徽标展示当前分支名（stats 未就绪时退回仓库元数据）", () => {
    const html = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 3, deletions: 1, ahead: 0, behind: 0, branch: "feat/wireless-adb" }}
        paneIndex={0}
      />,
    );
    expect(html).toContain("feat/wireless-adb");
    expect(html).toContain("app-chat-topbar-git-stats__branch");

    const fallbackHtml = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        activeRepository={makeRepo(1, "/repo/wise-tui", "wise-tui")}
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 3, deletions: 1, ahead: 0, behind: 0 }}
        paneIndex={0}
      />,
    );
    expect(fallbackHtml).toContain("main");
  });

  test("弹层外仍有在途 Git 操作时徽标展示处理态", () => {
    beginGitOperationActivity("/repo/wise-tui");
    const html = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 3, deletions: 1, ahead: 0, behind: 0 }}
        paneIndex={0}
      />,
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("app-chat-topbar-git-stats--busy");
    expect(html).toContain("Git 操作进行中");

    endGitOperationActivity("/repo/wise-tui");
    const idleHtml = renderToStaticMarkup(
      <TopbarGitStatsTrigger
        repositoryPath="/repo/wise-tui"
        repositoryName="wise-tui"
        repositories={[makeRepo(1, "/repo/wise-tui", "wise-tui")]}
        gitStats={{ additions: 3, deletions: 1, ahead: 0, behind: 0 }}
        paneIndex={0}
      />,
    );
    expect(idleHtml).toContain('aria-busy="false"');
    expect(idleHtml).not.toContain("app-chat-topbar-git-stats--busy");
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
