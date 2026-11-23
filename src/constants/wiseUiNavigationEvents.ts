import type { AuthorPane } from "../types/viewMode";

export const WISE_UI_EVENT_NAVIGATE = "wise:ui-navigate";
export const WISE_UI_EVENT_OPEN_CAPABILITY_HUB = "wise:open-capability-hub";

export type WiseUiWorkbenchTarget =
  | "chat"
  | "bot"
  | "agents"
  | "workflows"
  | "scheduled-tasks"
  | "channels"
  | "writing";

export interface WiseUiCapabilityHubOpenDetail {
  initialQuery?: string;
}

export interface WiseUiAuthorNavigationDetail {
  kind: "author";
  pane: AuthorPane;
  query?: Record<string, string>;
}

export interface WiseUiWorkbenchNavigationDetail {
  kind: "workbench";
  workbench: WiseUiWorkbenchTarget;
  tab?: string;
  workflowId?: string;
  agentId?: string;
  action?: string;
  query?: Record<string, string>;
}

export type WiseUiNavigationDetail =
  | WiseUiAuthorNavigationDetail
  | WiseUiWorkbenchNavigationDetail;
