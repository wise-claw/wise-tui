import { isAuthorPane } from "../components/AuthorPanel/AuthorPanelTabs";
import {
  WISE_UI_EVENT_NAVIGATE,
  WISE_UI_EVENT_OPEN_CAPABILITY_HUB,
  type WiseUiCapabilityHubOpenDetail,
  type WiseUiNavigationDetail,
  type WiseUiWorkbenchNavigationDetail,
  type WiseUiWorkbenchTarget,
} from "../constants/wiseUiNavigationEvents";
import type { AuthorPane } from "../types/viewMode";
import { buildWiseAuthorLink } from "../utils/wiseAuthorLinks";

export { buildWiseAuthorLink };

const WORKBENCH_TARGETS = new Set<WiseUiWorkbenchTarget>([
  "chat",
  "bot",
  "agents",
  "workflows",
  "scheduled-tasks",
  "channels",
  "writing",
]);

export function isWiseUiWorkbenchTarget(value: string): value is WiseUiWorkbenchTarget {
  return WORKBENCH_TARGETS.has(value as WiseUiWorkbenchTarget);
}

export function buildWiseWorkbenchLink(
  workbench: WiseUiWorkbenchTarget,
  params?: {
    tab?: string;
    workflowId?: string;
    agentId?: string;
    action?: string;
  },
): string {
  const search = new URLSearchParams();
  if (params?.tab?.trim()) search.set("tab", params.tab.trim());
  if (params?.workflowId?.trim()) search.set("workflowId", params.workflowId.trim());
  if (params?.agentId?.trim()) search.set("agentId", params.agentId.trim());
  if (params?.action?.trim()) search.set("action", params.action.trim());
  const qs = search.toString();
  return `wise://workbench/${workbench}${qs ? `?${qs}` : ""}`;
}

export function parseWiseUiHref(href: string): WiseUiNavigationDetail | null {
  const trimmed = href.trim();
  if (!trimmed.toLowerCase().startsWith("wise://")) return null;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "wise:") return null;

    if (url.hostname === "author") {
      const pane = url.pathname.replace(/^\/+/, "").trim();
      if (!pane || !isAuthorPane(pane)) return null;
      const query = Object.fromEntries(url.searchParams.entries());
      return {
        kind: "author",
        pane,
        query: Object.keys(query).length > 0 ? query : undefined,
      };
    }

    if (url.hostname === "workbench") {
      const target = url.pathname.replace(/^\/+/, "").trim();
      if (!target || !isWiseUiWorkbenchTarget(target)) return null;
      const query = Object.fromEntries(url.searchParams.entries());
      const detail: WiseUiWorkbenchNavigationDetail = {
        kind: "workbench",
        workbench: target,
        ...(query.tab ? { tab: query.tab } : {}),
        ...(query.workflowId ? { workflowId: query.workflowId } : {}),
        ...(query.agentId ? { agentId: query.agentId } : {}),
        ...(query.action ? { action: query.action } : {}),
        ...(Object.keys(query).length > 0 ? { query } : {}),
      };
      return detail;
    }
  } catch {
    return null;
  }

  return null;
}

export function dispatchWiseUiNavigation(detail: WiseUiNavigationDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<WiseUiNavigationDetail>(WISE_UI_EVENT_NAVIGATE, { detail }));
}

export function navigateWiseAuthor(pane: AuthorPane, query?: Record<string, string>): void {
  dispatchWiseUiNavigation({
    kind: "author",
    pane,
    ...(query && Object.keys(query).length > 0 ? { query } : {}),
  });
}

export function navigateWiseWorkbench(
  workbench: WiseUiWorkbenchTarget,
  options?: {
    tab?: string;
    workflowId?: string;
    agentId?: string;
    action?: string;
    query?: Record<string, string>;
  },
): void {
  dispatchWiseUiNavigation({
    kind: "workbench",
    workbench,
    ...(options?.tab ? { tab: options.tab } : {}),
    ...(options?.workflowId ? { workflowId: options.workflowId } : {}),
    ...(options?.agentId ? { agentId: options.agentId } : {}),
    ...(options?.action ? { action: options.action } : {}),
    ...(options?.query ? { query: options.query } : {}),
  });
}

export function openWiseCapabilityHub(initialQuery?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<WiseUiCapabilityHubOpenDetail>(WISE_UI_EVENT_OPEN_CAPABILITY_HUB, {
      detail: initialQuery?.trim() ? { initialQuery: initialQuery.trim() } : {},
    }),
  );
}

/** 在容器上委托处理 wise:// 应用内导航链接。 */
export function attachWiseLinkDelegation(container: HTMLElement): () => void {
  function handleLinkClick(e: MouseEvent) {
    if (e.defaultPrevented) return;
    const target = e.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a");
    if (!anchor || !container.contains(anchor)) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    const nav = parseWiseUiHref(href);
    if (!nav) return;
    e.preventDefault();
    e.stopPropagation();
    dispatchWiseUiNavigation(nav);
  }

  container.addEventListener("click", handleLinkClick);
  return () => container.removeEventListener("click", handleLinkClick);
}
