import { IconSun } from "../AppearanceThemeToggle";
import { IconPageMonitor } from "../ChromeDevtoolsMonitor/PageMonitorTopbarTrigger";
import { IconBrowserAutomation } from "../BrowserAutomation/BrowserAutomationTopbarTrigger";
import type { ReactNode } from "react";
import { IconSessionDataLink } from "./SessionDataLinkTopbarTrigger";
import { IconSessionFeedbackLoop } from "./SessionFeedbackLoopTopbarTrigger";
import { IconFloatingSession } from "../icons/IconFloatingSession";
import { IconKeyboardShortcuts } from "../icons/IconKeyboardShortcuts";

export type SessionTopbarOverflowPanel =
  | "fcc"
  | "fccTraffic"
  | "opencodeProxy"
  | "llmProxy"
  | "sessionDataLink"
  | "sessionFeedbackLoop"
  | "multiPane"
  | "attachmentPlacement"
  | "webPage"
  | "terminal"
  | "floatingSession"
  | "shortcutsGuide"
  | "pageMonitor"
  | "browserAutomation"
  | "computerUse"
  | "theme";

function TopbarMenuIconSvg({ children }: { children: ReactNode }) {
  return (
    <span className="app-topbar-overflow-menu-icon" aria-hidden>
      <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        {children}
      </svg>
    </span>
  );
}

function IconFccProxyMenu() {
  return (
    <TopbarMenuIconSvg>
      <path
        d="M12 3 4 8v8l8 5 8-5V8l-8-5Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="M12 12 4 8M12 12l8-4M12 12v8"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </TopbarMenuIconSvg>
  );
}

function IconFccTrafficMenu() {
  return (
    <TopbarMenuIconSvg>
      <path d="M5 7h14M5 12h10M5 17h12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="19" cy="7" r="1.75" fill="currentColor" />
      <circle cx="17" cy="12" r="1.75" fill="currentColor" />
      <circle cx="19" cy="17" r="1.75" fill="currentColor" />
    </TopbarMenuIconSvg>
  );
}

function IconOpencodeProxyMenu() {
  return (
    <TopbarMenuIconSvg>
      <circle cx="12" cy="12" r="7" stroke="currentColor" strokeWidth="1.75" />
      <path d="M9 12h6M12 9v6" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </TopbarMenuIconSvg>
  );
}

function IconLlmProxyMenu() {
  return (
    <TopbarMenuIconSvg>
      <path d="M4 8h6M14 8h6M4 16h6M14 16h6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M10 8v8M14 8v8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="7" cy="8" r="2" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="17" cy="16" r="2" stroke="currentColor" strokeWidth="1.5" />
    </TopbarMenuIconSvg>
  );
}

function IconSessionDataLinkMenu() {
  return (
    <span className="app-topbar-overflow-menu-icon" aria-hidden>
      <IconSessionDataLink />
    </span>
  );
}

function IconSessionFeedbackLoopMenu() {
  return (
    <span className="app-topbar-overflow-menu-icon" aria-hidden>
      <IconSessionFeedbackLoop />
    </span>
  );
}

function IconWebPageMenu() {
  return (
    <TopbarMenuIconSvg>
      <circle cx="12" cy="12" r="8.25" stroke="currentColor" strokeWidth="1.75" />
      <path d="M3.75 12h16.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      <path
        d="M12 3.75c2.6 2.2 3.9 4.95 3.9 8.25s-1.3 6.05-3.9 8.25c-2.6-2.2-3.9-4.95-3.9-8.25s1.3-6.05 3.9-8.25Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
    </TopbarMenuIconSvg>
  );
}

function IconMultiPaneMenu() {
  return <TopbarMenuIconSvg><rect x="3" y="4" width="8" height="16" rx="1.5" stroke="currentColor" strokeWidth="1.7" /><rect x="13" y="4" width="8" height="16" rx="1.5" stroke="currentColor" strokeWidth="1.7" /></TopbarMenuIconSvg>;
}

function IconTerminalMenu() {
  return <TopbarMenuIconSvg><rect x="3" y="4" width="18" height="16" rx="2" stroke="currentColor" strokeWidth="1.7" /><path d="m7 9 3 3-3 3M13 15h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></TopbarMenuIconSvg>;
}

function IconAttachmentPlacementMenu() {
  return (
    <TopbarMenuIconSvg>
      <rect x="3" y="4" width="18" height="16" rx="2" stroke="currentColor" strokeWidth="1.7" />
      <path d="M15 4v16" stroke="currentColor" strokeWidth="1.7" />
      <path d="M6.5 8h5M6.5 12h5M6.5 16h3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </TopbarMenuIconSvg>
  );
}

const OVERFLOW_MENU_ICONS: Record<SessionTopbarOverflowPanel, ReactNode> = {
  fcc: <IconFccProxyMenu />,
  fccTraffic: <IconFccTrafficMenu />,
  opencodeProxy: <IconOpencodeProxyMenu />,
  llmProxy: <IconLlmProxyMenu />,
  sessionDataLink: <IconSessionDataLinkMenu />,
  sessionFeedbackLoop: <IconSessionFeedbackLoopMenu />,
  multiPane: <IconMultiPaneMenu />,
  attachmentPlacement: <IconAttachmentPlacementMenu />,
  webPage: <IconWebPageMenu />,
  terminal: <IconTerminalMenu />,
  floatingSession: <span className="app-topbar-overflow-menu-icon" aria-hidden><IconFloatingSession /></span>,
  shortcutsGuide: <span className="app-topbar-overflow-menu-icon" aria-hidden><IconKeyboardShortcuts /></span>,
  theme: <span className="app-topbar-overflow-menu-icon" aria-hidden><IconSun /></span>,
  pageMonitor: <span className="app-topbar-overflow-menu-icon" aria-hidden><IconPageMonitor /></span>,
  browserAutomation: <span className="app-topbar-overflow-menu-icon" aria-hidden><IconBrowserAutomation /></span>,
  computerUse: <TopbarMenuIconSvg><rect x="3" y="4" width="18" height="13" rx="2" stroke="currentColor" strokeWidth="1.7" /><path d="M9 21h6M12 17v4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></TopbarMenuIconSvg>,
};

export function topbarOverflowMenuIcon(panel: SessionTopbarOverflowPanel): ReactNode {
  return OVERFLOW_MENU_ICONS[panel];
}
