import { Activity, Suspense, useState, type ReactNode } from "react";
import type { AuthorPane } from "./AuthorPanelTabs";

// Bound retained editors/canvases instead of mounting the entire settings center.
const RETAINED_PANE_LIMIT = 4;

interface Props {
  pane: AuthorPane;
  active: boolean;
  fallback: ReactNode;
  children: (pane: AuthorPane) => ReactNode;
}

export function AuthorPaneCache({ pane, active, fallback, children }: Props) {
  const [recentPanes, setRecentPanes] = useState<AuthorPane[]>([pane]);
  let panes = recentPanes;
  if (recentPanes[recentPanes.length - 1] !== pane) {
    panes = [...recentPanes.filter((key) => key !== pane), pane].slice(-RETAINED_PANE_LIMIT);
    setRecentPanes(panes);
  }

  return panes.map((key) => (
    <Activity key={key} name={`settings:${key}`} mode={active && key === pane ? "visible" : "hidden"}>
      <div className="author-panel__scroll" data-author-pane={key}>
        <Suspense fallback={fallback}>{children(key)}</Suspense>
      </div>
    </Activity>
  ));
}
