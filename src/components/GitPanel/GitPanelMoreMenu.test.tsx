import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { GitPanelMoreMenu } from "./GitPanelMoreMenu";

test("toolbar exposes history and browser without a More menu", () => {
  const html = renderToStaticMarkup(<GitPanelMoreMenu repositoryPath="/repo" onOpenHistory={() => {}} onOpenInBrowser={() => {}} />);
  expect(html).toContain('aria-label="提交历史"');
  expect(html).toContain('aria-label="在浏览器中打开仓库"');
  expect(html).not.toContain('aria-label="更多 Git 操作"');
  expect(html).not.toContain('aria-label="代码审查"');
  expect(html).not.toContain('aria-label="Git 与代码审查设置"');
});
