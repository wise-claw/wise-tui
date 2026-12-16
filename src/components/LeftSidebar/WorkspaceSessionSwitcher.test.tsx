import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearCompletedSessionRecords, getExecutedSessionIds, publishClaudeSessions } from "../../stores/claudeSessionsLiveStore";
import { ensureSidebarSessionPreferencesLoaded } from "../../stores/sidebarSessionPreferencesStore";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClaudeSession } from "../../types";
import { groupOpenedSessions, repositoryShortcutSessions, nextRunningSession, sessionSwitchShortcut, sessionActivityMessage, useSessionSwitchShortcuts, WorkspaceSessionSwitcher, WorkspaceSessionSummary } from "./WorkspaceSessionSwitcher";

const session = (id: string, status: ClaudeSession['status'], extra: Partial<ClaudeSession> = {}): ClaudeSession => ({
  id, status, claudeSessionId: `claude-${id}`, repositoryName: 'wise', repositoryPath: '/wise', model: '', messages: [], createdAt: 0, pendingPrompt: '', ...extra,
});

describe('opened session switcher', () => {
  test('counts only completions executed since app opened, excluding restored history', () => {
    const items = [session('run', 'running'), session('connect', 'connecting'), session('done', 'completed'), session('resident', 'idle', { messages: [{ id: 1, role: 'assistant', content: 'done', parts: [], timestamp: 1 }] }), session('history', 'completed'), session('historical-idle', 'idle', { messages: [{ id: 2, role: 'assistant', content: 'old', parts: [], timestamp: 0 }] }), session('empty', 'idle'), session('error', 'error'), session('cancelled', 'cancelled'), session('side', 'running', { isSide: true })];
    const grouped = groupOpenedSessions(items, new Set(['done', 'resident', 'error', 'cancelled']));
    expect(grouped.running.map(s => s.id)).toEqual(['run', 'connect']);
    expect(grouped.completed.map(s => s.id)).toEqual(['done', 'resident']);
  });
  test('includes failed ordinary and side sessions without requiring completion tracking', () => {
    const grouped = groupOpenedSessions([session('normal', 'error'), session('agent', 'error', { isSide: true }), session('cancel', 'cancelled')], new Set());
    expect(grouped.failed.map(item => item.id)).toEqual(['normal', 'agent']);
  });
  test('cycles both ways, resolves engine IDs and starts from another workspace', () => {
    const items = [session('a', 'running'), session('b', 'running'), session('c', 'running')];
    expect(nextRunningSession(items, 'c', 1)?.id).toBe('a');
    expect(nextRunningSession(items, 'a', -1)?.id).toBe('c');
    expect(nextRunningSession(items, 'claude-b', 1)?.id).toBe('c');
    expect(nextRunningSession(items, 'other', 1)?.id).toBe('a');
    expect(nextRunningSession(items, 'other', -1)?.id).toBe('c');
    expect(nextRunningSession([], null, 1)).toBeUndefined();
  });
  test('clears individual and all completed records, protects running sessions and preserves transcripts', () => {
    const a = session('clear-a', 'running');
    const b = session('clear-b', 'running');
    const c = session('clear-c', 'running');
    publishClaudeSessions([a, b, c]);
    const doneA = { ...a, status: 'completed' as const };
    const doneB = { ...b, status: 'idle' as const };
    publishClaudeSessions([doneA, doneB, c]);
    clearCompletedSessionRecords([a.id, c.id]);
    expect(groupOpenedSessions([doneA, doneB, c], getExecutedSessionIds()).completed.map(s => s.id)).toEqual([b.id]);
    expect(getExecutedSessionIds().has(c.id)).toBe(true);
    publishClaudeSessions([doneA, doneB, c]);
    expect(getExecutedSessionIds().has(a.id)).toBe(false);
    clearCompletedSessionRecords([a.id, b.id]);
    expect(groupOpenedSessions([doneA, doneB, c], getExecutedSessionIds()).completed).toEqual([]);
    expect(doneA.claudeSessionId).toBe(a.claudeSessionId);
    publishClaudeSessions([a, doneB, c]);
    publishClaudeSessions([doneA, doneB, c]);
    expect(groupOpenedSessions([doneA, doneB, c], getExecutedSessionIds()).completed.map(s => s.id)).toEqual([a.id]);
  });
  test('uses repository shortcuts and shifted running shortcuts and skips unrelated keys', () => {
    const key = { key: 'ArrowDown', altKey: true, shiftKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, isComposing: false };
    expect(sessionSwitchShortcut(key)).toEqual({ group: 'repository', direction: 1 });
    expect(sessionSwitchShortcut({ ...key, shiftKey: true, key: 'ArrowUp' })).toEqual({ group: 'running', direction: -1 });
    const items = [session('done-a', 'completed'), session('done-b', 'idle')];
    expect(nextRunningSession(items, 'claude-done-a', 1)?.id).toBe('done-b');
    expect(nextRunningSession(items, 'done-b', 1)?.id).toBe('done-a');
    for (const override of [{ altKey: false }, { ctrlKey: true }, { metaKey: true }, { defaultPrevented: true }, { isComposing: true }, { key: 'ArrowLeft' }]) {
      expect(sessionSwitchShortcut({ ...key, ...override })).toBeNull();
    }
  });
  test('repository cycle includes idle and completed sessions and excludes other repositories', () => {
    const items = [session('idle', 'idle'), session('done', 'completed'), session('run', 'running'), session('other', 'running', { repositoryPath: '/other' })];
    const candidates = repositoryShortcutSessions(items, '/wise');
    expect(candidates.map(item => item.id).sort()).toEqual(['done', 'idle', 'run']);
    expect(repositoryShortcutSessions(items, '')).toEqual([]);
    expect(nextRunningSession(candidates, candidates.at(-1)!.id, 1)?.id).toBe(candidates[0].id);
  });
  test("shows the actual user message from a global agent task", () => {
    const item = session("global", "running", { messages: [{ id: 1, role: "user", timestamp: 123, parts: [], content: "# 全局智能体任务：你好\n\n运行说明\n\n## 需求：你好\n\n你好\n第二行\n\n## 任务规格\n\n{}" }] });
    expect(sessionActivityMessage(item)).toEqual({ text: "你好 第二行", timestamp: 123 });
  });
  test('shows accessible counts including zero', () => {
    publishClaudeSessions([session('run', 'running')]);
    const html = renderToStaticMarkup(<WorkspaceSessionSwitcher sessions={[session('run', 'running')]} activeSessionId={null} />);
    expect(html).toContain('aria-label="会话动态"');
    expect(html).toContain('运行中 1');
    expect(html).toContain('已完成 0');
    expect(html).toContain('aria-label="调整会话动态高度"');
    expect(html).toContain('aria-expanded="true"');
  });
  test('keeps a compact clickable summary in the workspace header when activity is hidden', () => {
    publishClaudeSessions([session('run', 'running')]);
    const html = renderToStaticMarkup(<WorkspaceSessionSummary sessions={[session('run', 'running')]} />);
    expect(html).toContain('workspace-session-summary');
    expect(html).toContain('workspace-session-summary__trigger');
    expect(html).toContain('aria-label="会话动态：运行中 1，已完成 0"');
    expect(html).toContain('aria-haspopup="dialog"');
  });
  test('opens on the requested group when controlled from the summary', () => {
    publishClaudeSessions([session('run', 'running')]);
    const html = renderToStaticMarkup(<WorkspaceSessionSwitcher sessions={[session('run', 'running')]} activeSessionId={null} selectedGroup="completed" />);
    expect(html).toMatch(/aria-selected="true"[^>]*workspace-session-switcher-completed/);
  });
});

describe('useSessionSwitchShortcuts 常驻快捷键', () => {
  const OVERRIDDEN_GLOBAL_KEYS = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  let domWindow: Window | null = null;
  let root: Root | null = null;
  let savedGlobals: Record<string, unknown> = {};

  beforeEach(() => {
    savedGlobals = {};
    for (const key of OVERRIDDEN_GLOBAL_KEYS) {
      savedGlobals[key] = (globalThis as unknown as Record<string, unknown>)[key];
    }
    (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    domWindow = new Window({ url: 'http://localhost/' });
    for (const key of OVERRIDDEN_GLOBAL_KEYS) {
      if (key === 'IS_REACT_ACT_ENVIRONMENT') continue;
      (globalThis as unknown as Record<string, unknown>)[key] = (domWindow as unknown as Record<string, unknown>)[key];
    }
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    for (const key of OVERRIDDEN_GLOBAL_KEYS) {
      (globalThis as unknown as Record<string, unknown>)[key] = savedGlobals[key];
    }
    savedGlobals = {};
    domWindow = null;
  });

  function Probe(props: Parameters<typeof useSessionSwitchShortcuts>[0]) {
    useSessionSwitchShortcuts(props);
    return null;
  }

  test('不依赖会话动态面板：Alt+↑/↓ 切换本仓库会话，Alt+Shift+↑/↓ 切换运行中会话', async () => {
    const items = [session('repo-a', 'idle'), session('repo-b', 'running'), session('other', 'running', { repositoryPath: '/other' })];
    publishClaudeSessions(items);
    const selected: string[] = [];
    const render = (activeSessionId: string) => act(() => {
      root?.render(<Probe sessions={items} repositoryPath="/wise" activeSessionId={activeSessionId} onSelectSession={(id) => selected.push(id)} />);
    });
    render('repo-a');
    // 偏好存储异步 hydration 的 setState 需在 act 内 flush，避免测试结束后调度回调读到已恢复的全局 window。
    await act(async () => { await ensureSidebarSessionPreferencesLoaded(); });
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true })); });
    expect(selected).toEqual(['repo-b']);

    render('repo-b');
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, shiftKey: true })); });
    expect(selected).toEqual(['repo-b', 'other']);
    render('other');
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, shiftKey: true })); });
    expect(selected).toEqual(['repo-b', 'other', 'repo-b']);
    // 快捷键无需等待下一次 React 渲染或流式订阅通知。
    publishClaudeSessions([session('latest', 'connecting'), session('side', 'running', { isSide: true })]);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, shiftKey: true })); });
    expect(selected.at(-1)).toBe('latest');
  });
});
