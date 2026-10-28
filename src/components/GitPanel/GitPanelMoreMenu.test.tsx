import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { GitPanelMoreMenu } from "./GitPanelMoreMenu";

test("toolbar exposes code review and settings while history is only in More", () => {
  const html = renderToStaticMarkup(<GitPanelMoreMenu repositoryPath="/repo" onOpenHistory={() => {}} onOpenInBrowser={() => {}} />);
  expect(html).toContain('aria-label="代码审查"');
  expect(html).toContain('aria-keyshortcuts="Meta+Shift+R Control+Shift+R"');
  expect(html).toContain('aria-label="Git 与代码审查设置"');
  expect(html).toContain('aria-label="更多 Git 操作"');
  expect(html).not.toContain('aria-label="提交历史"');
});
