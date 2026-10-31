import { getAppSetting, setAppSetting } from "../../services/appSettingsStore";
import { DEFAULT_AUTHOR_PANE, type AuthorPane } from "../../types/viewMode";
import { AUTHOR_TAB_STORAGE_KEY, isAuthorPane } from "./AuthorPanelTabs";

const HIDDEN_NAV_PANES = new Set(["agents", "workflows", "mcp", "skills", "my-extensions", "extensions", "hooks", "claude-plugins", "auto-approve", "sandbox"]);

/** 侧栏可见 Tab + 工作区等直达 Pane。 */
export function resolveAuthorNavPane(pane: AuthorPane | string, fallback: AuthorPane = DEFAULT_AUTHOR_PANE): AuthorPane {
  if (pane === "claude-config" || pane === "artifacts") return fallback;
  return isAuthorPane(pane) ? pane : fallback;
}

export function readAuthorPaneFromStorage(fallback: AuthorPane = DEFAULT_AUTHOR_PANE): AuthorPane {
  if (typeof window === "undefined") return fallback;
  const raw = window.localStorage.getItem(AUTHOR_TAB_STORAGE_KEY)?.trim() ?? "";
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
  if (typeof window !== "undefined") {
    window.localStorage.setItem(AUTHOR_TAB_STORAGE_KEY, resolved);
  }
  void setAppSetting(AUTHOR_TAB_STORAGE_KEY, resolved).catch(() => {
    /* Last Author tab is a UI convenience; keep local fallback if settings write fails. */
  });
}
