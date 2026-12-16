import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { createComposerTriggerStore } from "./slash-trigger";
import { detectAtSlashTrigger } from "./composer-plain-utils";

mock.module("../../services/slashCatalogCache", () => ({
  loadSlashCatalog: async () => ({
    detectedPluginCommands: [], installedPluginCommands: [], installPluginCommands: [],
    projectSkills: [], userSkills: [], omcInstalled: false,
  }),
}));
mock.module("../../stores/collabComposerStore", () => ({ useCollabComposerAgents: () => [] }));
const { ComposerSlashPopover } = await import("./slash-popover");

test("会话命令补全仅在打开、移动锚点或布局变化时测量，连续输入不重渲染父级", async () => {
  const win = new Window();
  const globals = {
    window: win, document: win.document, Element: win.Element, Node: win.Node,
    HTMLElement: win.HTMLElement, getComputedStyle: win.getComputedStyle.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const shell = document.createElement("div");
  document.body.appendChild(shell);
  const root = createRoot(shell);
  const triggers = createComposerTriggerStore();
  let plain = "";
  let renders = 0;
  const measure = mock(() => new win.DOMRect(40, 300, 1, 16) as unknown as DOMRect);
  const surfaceRef = { current: {
    anchorEl: () => shell,
    resolveTriggerAnchorRect: measure,
    getPlain: () => plain,
    getCursor: () => plain.length,
    setPlainAndCursor: (value: string) => { plain = value; },
    focus: () => {},
  } };
  function Composer() {
    useSyncExternalStore(triggers.subscribe, triggers.getMode);
    renders++;
    return <ComposerSlashPopover triggers={triggers} surfaceRef={surfaceRef}
      employeeOptions={[{ id: "1", name: "小明" }]}
      sessionExecutionEngine="antigravity" onSelect={() => {}} />;
  }
  const type = (value: string) => act(async () => {
    plain = value;
    triggers.set(detectAtSlashTrigger(value, value.length));
  });

  try {
    await act(async () => { root.render(<Composer />); });
    await type("你好");
    expect(measure).not.toHaveBeenCalled();
    await type("/");
    const opened = renders;
    for (const line of ["/h", "/he", "/hel"]) await type(line);
    expect(renders).toBe(opened);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="listbox"]')?.textContent).toContain("help");
    await type("请 /hel");
    expect(measure).toHaveBeenCalledTimes(2);
    await act(async () => { win.dispatchEvent(new win.Event("resize")); });
    expect(measure).toHaveBeenCalledTimes(3);
    await act(async () => {
      shell.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event);
    });
    expect(plain).toBe("请 /help ");
    expect(triggers.getSnapshot()).toBeNull();
    await type("请 /hel");
    expect(measure).toHaveBeenCalledTimes(4);

    await type("请 @小");
    await type("请 @小明");
    expect(measure).toHaveBeenCalledTimes(5);
    await act(async () => {
      shell.dispatchEvent(new win.KeyboardEvent("keydown", {
        key: "Enter", bubbles: true, isComposing: true,
      }) as unknown as Event);
    });
    expect(triggers.getMode()).toBe("at");
    await act(async () => {
      shell.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Tab", bubbles: true }) as unknown as Event);
    });
    expect(plain).toBe("请 @小明 ");
    expect(triggers.getSnapshot()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await win.happyDOM.abort();
  }
});
