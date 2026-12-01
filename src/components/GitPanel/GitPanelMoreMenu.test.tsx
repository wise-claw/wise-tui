import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  clearCodeReviewFindings,
  publishCodeReviewFindings,
} from "../../stores/codeReviewFindingsStore";
import { GitPanelMoreMenu } from "./GitPanelMoreMenu";

afterEach(() => {
  clearCodeReviewFindings("/repo");
});

test("toolbar exposes history, branch compare, browser, and code review without a More menu", () => {
  const html = renderToStaticMarkup(
    <GitPanelMoreMenu
      repositoryPath="/repo"
      onOpenHistory={() => {}}
      onOpenBranchCompare={() => {}}
      onOpenInBrowser={() => {}}
    />,
  );
  expect(html).toContain('aria-label="提交历史"');
  expect(html).toContain('aria-label="分支对比"');
  expect(html).toContain('aria-label="在浏览器中打开仓库"');
  expect(html).toContain('aria-label="代码评审"');
  expect(html).not.toContain('aria-label="更多 Git 操作"');
});

test("code review toolbar button shows badge only for active unresolved findings", () => {
  publishCodeReviewFindings({
    id: "cr-badge-1",
    repositoryPath: "/repo",
    scope: "uncommitted",
    baseRef: "HEAD",
    branch: "main",
    createdAtMs: Date.now(),
    recommendation: "REQUEST_CHANGES",
    summary: "found 2 issues",
    findings: [
      {
        severity: "HIGH",
        confidence: "HIGH",
        path: "src/a.ts",
        line: 10,
        title: "null deref",
        detail: "detail",
        fix: "fix",
      },
      {
        severity: "LOW",
        confidence: "MEDIUM",
        path: "src/b.ts",
        line: 2,
        title: "resolved one",
        detail: "detail",
        fix: "fix",
        status: "resolved",
      },
    ],
    openQuestions: [],
  });

  const html = renderToStaticMarkup(<GitPanelMoreMenu repositoryPath="/repo" />);
  expect(html).toContain("1 项待处理问题");
  expect(html).toContain("sync-count--behind");
});
