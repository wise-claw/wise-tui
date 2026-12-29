import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { GitStatusResponse } from "../../types";
import { GitSyncActions } from "./GitSyncActions";

const noop = () => {};

function status(overrides: Partial<GitStatusResponse> = {}): GitStatusResponse {
  return {
    branch: "master",
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    additions: 1,
    deletions: 0,
    ...overrides,
  };
}

function render(loading: Record<string, boolean>, overrides: Partial<GitStatusResponse> = {}) {
  return renderToStaticMarkup(
    <GitSyncActions
      status={status(overrides)}
      loading={{ fetch: false, pull: false, push: false, ...loading }}
      onFetch={noop}
      onPull={noop}
      onPush={noop}
    />,
  );
}

test("publish badge shows 新 without a loading placeholder at rest", () => {
  const html = render({});
  expect(html).toContain('aria-label="arrow-up"');
  expect(html).toContain('class="sync-count sync-count--publish">新</span>');
  expect(html).not.toContain("sync-count--placeholder");
  expect(html).not.toContain("git-sync-count-btn-wrap--busy");
});

test("push loading replaces the publish icon and hides the badge while keeping its slot", () => {
  const html = render({ push: true });
  expect(html).toContain('aria-label="reload"');
  expect(html).toContain("anticon-spin");
  expect(html).not.toContain('aria-label="arrow-up"');
  expect(html).toContain("git-sync-count-btn-wrap--busy");
  // 角标仍渲染占位但不显示、不可点击，避免按钮宽度收缩后图标右移重叠。
  expect(html).toContain('aria-hidden="true"');
  expect(html).toContain("sync-count--placeholder");
  expect(html).not.toContain('class="sync-count sync-count--publish">新</span>');
});

test("ahead count badge uses the same placeholder during push loading", () => {
  const html = render({ push: true }, { upstream: "origin/main", ahead: 3 });
  expect(html).toContain("git-sync-count-btn-wrap--busy");
  expect(html).toContain("sync-count--placeholder");
  expect(html).toContain(">3</span>");
});

test("pull loading replaces arrow-down with spinner and keeps behind badge slot", () => {
  const html = render({ pull: true }, { upstream: "origin/main", behind: 2 });
  expect(html).toContain("git-sync-count-btn-wrap--busy");
  expect(html).toContain('aria-label="reload"');
  expect(html).toContain("anticon-spin");
  expect(html).not.toContain('aria-label="arrow-down"');
  expect(html).toContain("sync-count--behind sync-count--placeholder");
  expect(html).toContain(">2</span>");
});
