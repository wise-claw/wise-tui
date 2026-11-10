import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_SESSION_QUICK_ACTIONS_LAYOUT,
  mergeSessionQuickActionsLayout,
} from "../../constants/sessionQuickActionsLayout";
import { buildSessionQuickActionCatalog } from "../../utils/sessionQuickAssistantCatalog";

mock.module("./prefetchNewSessionSurface", () => ({ prefetchNewSessionSurface: () => {} }));
mock.module("../../hooks/usePointerClickAction", () => ({
  usePointerClickAction: (fn: () => void, disabled?: boolean) => ({
    onPointerDown: () => {},
    onClick: () => { if (!disabled) fn(); },
  }),
}));
const layout = mergeSessionQuickActionsLayout(DEFAULT_SESSION_QUICK_ACTIONS_LAYOUT);
mock.module("../../hooks/useSessionQuickActionsLayout", () => ({
  useSessionQuickActionsLayout: () => ({
    layout,
    setLayout: () => {},
    resetLayout: () => {},
    persistLayout: async () => true,
    catalog: buildSessionQuickActionCatalog([]),
    assistantsById: new Map(),
  }),
}));
mock.module("antd", () => ({
  Dropdown: ({ children, menu }: { children: ReactNode; menu: { items: Array<{ key?: string; label?: ReactNode; type?: string; onClick?: () => void }> } }) => (
    <>
      {children}
      <div data-testid="menu">
        {menu.items.filter((item) => item.type !== "divider").map((item) => (
          <button key={item.key} type="button" data-menu-key={item.key} onClick={item.onClick}>{item.label}</button>
        ))}
      </div>
    </>
  ),
  Modal: ({ open, title, footer, children }: { open: boolean; title: ReactNode; footer: ReactNode; children: ReactNode }) =>
    open ? <div data-testid="modal"><div data-testid="modal-title">{title}</div>{children}{footer}</div> : null,
  Button: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => <button type="button" onClick={onClick}>{children}</button>,
  Switch: () => null,
  Tag: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
const { SessionQuickActionsBar } = await import("./SessionQuickActionsBar");

async function mountBar(onOpenAssistantsHub?: () => void) {
  const window = new Window();
  const saved = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<SessionQuickActionsBar onOpenAssistantsHub={onOpenAssistantsHub} onOpenCommonPhrases={() => {}} />));
  return {
    container,
    cleanup: async () => {
      await act(async () => root.unmount());
      window.happyDOM.abort();
      Object.assign(globalThis, saved);
    },
  };
}

test("快捷菜单只保留一个「管理快捷操作」入口，点击打开管理弹窗", async () => {
  const { container, cleanup } = await mountBar(() => {});
  try {
    const labels = Array.from(container.querySelectorAll("[data-testid=menu] button")).map((el) => el.textContent);
    expect(labels.filter((label) => label === "管理快捷操作")).toHaveLength(1);
    expect(labels).not.toContain("自定义快捷操作");
    expect(container.querySelector("[data-testid=modal]")).toBeNull();
    await act(async () => (container.querySelector("[data-menu-key=__customize]") as HTMLButtonElement).click());
    expect(container.querySelector("[data-testid=modal-title]")?.textContent).toBe("管理快捷操作");
  } finally {
    await cleanup();
  }
});

test("弹窗页脚「编辑快捷操作」进入助手模板管理并关闭弹窗", async () => {
  let opened = 0;
  const { container, cleanup } = await mountBar(() => { opened += 1; });
  try {
    await act(async () => (container.querySelector("[data-menu-key=__customize]") as HTMLButtonElement).click());
    const editEntry = Array.from(container.querySelectorAll("[data-testid=modal] button")).find((el) => el.textContent === "编辑快捷操作");
    expect(editEntry).toBeTruthy();
    await act(async () => (editEntry as HTMLButtonElement).click());
    expect(opened).toBe(1);
    expect(container.querySelector("[data-testid=modal]")).toBeNull();
  } finally {
    await cleanup();
  }
});

test("未提供助手模板入口时弹窗不出现编辑链接", async () => {
  const { container, cleanup } = await mountBar();
  try {
    await act(async () => (container.querySelector("[data-menu-key=__customize]") as HTMLButtonElement).click());
    const labels = Array.from(container.querySelectorAll("[data-testid=modal] button")).map((el) => el.textContent);
    expect(labels).not.toContain("编辑快捷操作");
    expect(labels).toContain("完成");
  } finally {
    await cleanup();
  }
});