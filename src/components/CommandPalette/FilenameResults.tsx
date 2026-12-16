import { useLayoutEffect, useRef } from "react";
import { useVirtualListVisibleRange } from "../../hooks/useVirtualListVisibleRange";
import { ExplorerTreeFileIcon, ExplorerTreeFolderIcon } from "../GitPanel/explorerTreeChrome";
import type { RepositoryExplorerEntry } from "../../services/repositoryFiles";

export type FilenameResult = RepositoryExplorerEntry & { kind: "filename" };

const ROW_HEIGHT = 28;

export function FilenameResults({
  items,
  activeIndex,
  onSelect,
  onOpen,
}: {
  items: FilenameResult[];
  activeIndex: number;
  onSelect: (index: number) => void;
  onOpen: (item: FilenameResult) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const range = useVirtualListVisibleRange({
    scrollRootRef: scrollRef,
    rowCount: items.length,
    rowHeight: ROW_HEIGHT,
    overscanRows: 5,
    initialVisibleEnd: 22,
    preferSyncRangeUpdates: true,
  });

  useLayoutEffect(() => {
    const list = scrollRef.current;
    if (!list) return;
    const top = activeIndex * ROW_HEIGHT;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + ROW_HEIGHT - list.clientHeight;
    }
  }, [activeIndex]);

  return (
    <div className="app-command-palette-list app-command-palette-filenames" ref={scrollRef}>
      <div style={{ position: "relative", height: items.length * ROW_HEIGHT }}>
        {items.slice(range.start, range.end).map((item, offset) => {
          const index = range.start + offset;
          const slash = item.path.lastIndexOf("/");
          const name = item.path.slice(slash + 1);
          return (
            <div
              key={item.path}
              title={item.path}
              className={`app-command-palette-item${index === activeIndex ? " app-command-palette-item--active" : ""}`}
              style={{ top: index * ROW_HEIGHT, height: ROW_HEIGHT }}
              onClick={() => onOpen(item)}
              onMouseMove={() => onSelect(index)}
            >
              <span className="app-command-palette-item-label">
                {item.isDir ? (
                  <ExplorerTreeFolderIcon name={name} expanded={false} className="app-command-palette-item-file-icon" />
                ) : (
                  <ExplorerTreeFileIcon fileName={name} className="app-command-palette-item-file-icon" />
                )}
                <span className="app-command-palette-item-name">{name}</span>
                {slash > 0 && <span className="app-command-palette-item-dir"> — {item.path.slice(0, slash)}</span>}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
