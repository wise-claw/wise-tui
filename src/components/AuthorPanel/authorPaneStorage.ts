import { getAppSetting, setAppSetting } from "../../services/appSettingsStore";
import { DEFAULT_AUTHOR_PANE, type AuthorPane } from "../../types/viewMode";
import {
  isAuxMainWorkspaceWindow,
  readWindowScopedUiStorage,
  writeWindowScopedUiStorage,
} from "../../utils/windowScopedStorage";
import { AUTHOR_TAB_STORAGE_KEY, isAuthorPane } from "./AuthorPanelTabs";

const HIDDEN_NAV_PANES = new Set(["agents", "auto-approve", "sandbox"]);

/** 侧栏可见 Tab + 工作区等直达 Pane。 */
export function resolveAuthorNavPane(pane: AuthorPane | string, fallback: AuthorPane = DEFAULT_AUTHOR_PANE): AuthorPane {
  if (pane === "claude-config" || pane === "artifacts") return fallback;
  return isAuthorPane(pane) ? pane : fallback;
}

export function readAuthorPaneFromStorage(fallback: AuthorPane = DEFAULT_AUTHOR_PANE): AuthorPane {
  const raw = readWindowScopedUiStorage(AUTHOR_TAB_STORAGE_KEY)?.trim() ?? "";
  return HIDDEN_NAV_PANES.has(raw) ? fallback : resolveAuthorNavPane(isAuthorPane(raw) ? raw : fallback, fallback);
}

export async function readAuthorPaneFromSettings(fallback: AuthorPane = DEFAULT_AUTHOR_PANE): Promise<AuthorPane> {
  const raw = (await getAppSetting(AUTHOR_TAB_STORAGE_KEY))?.trim() ?? "";
  if (HIDDEN_NAV_PANES.has(raw)) return fallback;
  return resolveAuthorNavPane(isAuthorPane(raw) ? raw : readAuthorPaneFromStorage(fallback), fallback);
}

export function writeAuthorPaneToStorage(pane: AuthorPane): void {
  if (!isAuthorPane(pane)) return;
  const resolved = resolveAuthorNavPane(pane);
  writeWindowScopedUiStorage(AUTHOR_TAB_STORAGE_KEY, resolved);
  if (isAuxMainWorkspaceWindow()) return;
  void setAppSetting(AUTHOR_TAB_STORAGE_KEY, resolved).catch(() => {
    /* Last Author tab is a UI convenience; keep local fallback if settings write fails. */
  });
}
