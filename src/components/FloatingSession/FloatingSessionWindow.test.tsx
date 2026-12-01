import { beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClaudeSession, Repository } from "../../types";
import {
  openFloatingSession,
  resetFloatingSessionStoreForTest,
  setFloatingSessionMinimized,
} from "../../stores/floatingSessionStore";
import { FloatingSessionWindow, type FloatingSessionWindowProps } from "./FloatingSessionWindow";

const mockRepo: Repository = {
  id: 1,
  name: "wise-tui",
  path: "/repo/wise-tui",
  branch: "main",
  hasChanges: false,
  ahead: 0,
  behind: 0,
};

const mockSession: ClaudeSession = {
  id: "float-sess-1",
  claudeSessionId: null,
  repositoryPath: "/repo/wise-tui",
  repositoryName: "wise-tui",
  model: "",
  status: "idle",
  messages: [],
  createdAt: 1700000000000,
  pendingPrompt: "",
  threadName: "独立浮窗测试",
};

function makeProps(overrides: Partial<FloatingSessionWindowProps> = {}): FloatingSessionWindowProps {
  return {
    sessions: [mockSession],
    repositories: [mockRepo],
    projects: [],
    activeRepository: mockRepo,
    onCreateFloatingSession: async () => "float-sess-new",
    onExecuteSession: () => true,
    onCancelSession: () => undefined,
    onUpdateSessionModel: () => undefined,
    onUpdateSessionConnectionKind: () => undefined,
    onRespondToQuestion: () => undefined,
    onDismissQuestion: () => undefined,
    onRespondToPermission: () => undefined,
    onToggleTodo: () => undefined,
    onClearFollowups: () => undefined,
    onClearRevertItems: () => undefined,
    onSendFollowup: () => undefined,
    onRestoreRevert: () => undefined,
    ...overrides,
  };
}

describe("FloatingSessionWindow", () => {
  beforeEach(() => {
    resetFloatingSessionStoreForTest();
  });

  test("关闭态不渲染浮窗 DOM", () => {
    const html = renderToStaticMarkup(<FloatingSessionWindow {...makeProps()} />);
    expect(html).toBe("");
  });

  test("打开态渲染独立浮窗、拖动顶栏、缩放手柄与空态引导", () => {
    openFloatingSession({ sessionId: mockSession.id, repositoryId: mockRepo.id });
    const html = renderToStaticMarkup(<FloatingSessionWindow {...makeProps()} />);
    expect(html).toContain("wise-floating-session");
    expect(html).toContain("wise-floating-session__header");
    expect(html).toContain("wise-floating-session__resize-handle--se");
    expect(html).toContain("独立浮窗会话已就绪");
    expect(html).toContain("wise-tui");
  });

  test("最小化态渲染可拖动悬浮胶囊", () => {
    openFloatingSession({ sessionId: mockSession.id, repositoryId: mockRepo.id });
    setFloatingSessionMinimized(true);
    const html = renderToStaticMarkup(<FloatingSessionWindow {...makeProps()} />);
    expect(html).toContain("wise-floating-session-pill");
    expect(html).toContain("独立浮窗测试");
    expect(html).toContain("展开浮窗会话");
  });
});
