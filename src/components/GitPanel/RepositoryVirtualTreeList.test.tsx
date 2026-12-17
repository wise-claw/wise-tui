import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RepositoryExplorerTreeActionsProvider } from "./RepositoryExplorerTreeActionsContext";
import { RepositoryVirtualTreeList } from "./RepositoryVirtualTreeList";
import type { FlatRepositoryTreeRow } from "./repositoryTreeFlatten";

const noop = () => {};

function renderTree(rows: FlatRepositoryTreeRow[]) {
  const markup = renderToStaticMarkup(
    <RepositoryExplorerTreeActionsProvider value={{
      onToggleDir: noop, onSelectNode: noop, onInlineValueChange: noop,
      onInlineCommit: noop, onInlineCancel: noop,
    }}>
      <RepositoryVirtualTreeList
        scrollRootRef={{ current: null }}
        rows={rows}
        selectedPath={null}
        hoverPath={null}
        loadingDirKeys={new Set()}
        inlineCreate={null}
        inlineRename={null}
        onInlineValueChange={noop}
        onInlineCommit={noop}
        onInlineCancel={noop}
        onInlineRenameCommit={noop}
        gitStatusRevision={0}
        editorDirtyRevision={0}
      />
    </RepositoryExplorerTreeActionsProvider>,
  );
  return { markup, width: Number(markup.match(/min-width:(\d+)px/)?.[1]) };
}

test("最长文件移出虚拟窗口时保持横向宽度，收起该目录后释放宽度", () => {
  const file = (name: string): FlatRepositoryTreeRow => ({
    kind: "file", key: name, node: { name, path: name, isDir: false }, depth: 1,
  });
  const shortRows = Array.from({ length: 100 }, (_, i) => file(`f${i}.ts`));
  const name = "very-long-filename-outside-the-visible-range.ts";
  const visible = renderTree([file(name), ...shortRows]);
  const offscreen = renderTree([...shortRows, file(name)]);
  expect(visible.markup).toContain(name);
  expect(offscreen.markup).not.toContain(name);
  expect(offscreen.width).toBe(visible.width);
  expect(renderTree(shortRows).width).toBeLessThan(visible.width);
});
