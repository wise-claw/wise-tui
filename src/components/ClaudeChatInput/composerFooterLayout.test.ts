import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { updateComposerFooterLayout } from "./composerFooterLayout";

test("footer progressively compacts across tiers and recovers when expanded", () => {
  const window = new Window();
  const root = window.document.createElement("div");
  window.document.body.append(root);
  const update = () => updateComposerFooterLayout(root as unknown as HTMLElement);
  // Semi mounts the editor/footer after the composer itself.
  update();
  root.innerHTML =
    '<div class="semi-aiChatInput-footer" style="column-gap:6px;padding:0 8px"><div class="app-claude-semi-footer-toolbar-left"></div><div class="app-claude-semi-footer-toolbar-right"></div></div>';
  const footer = root.firstElementChild!;
  let width = 620;
  let rightFullWidth = 260;
  let sawFullMeasure = false;

  Object.defineProperty(footer, "clientWidth", { get: () => width });
  const [left, right] = Array.from(footer.children);

  left!.getBoundingClientRect = () => {
    expect(root.hasAttribute("data-footer-labels-measuring")).toBe(true);
    const tier = root.getAttribute("data-footer-labels-compact");
    // 左侧在 full 下为 230px，进入 left/engine/all 档位后收起权限与本地文字变为 150px
    return { width: tier ? 150 : 230 } as DOMRect;
  };
  right!.getBoundingClientRect = () => {
    expect(root.hasAttribute("data-footer-labels-measuring")).toBe(true);
    const tier = root.getAttribute("data-footer-labels-compact");
    if (!tier) {
      sawFullMeasure = true;
      return { width: rightFullWidth } as DOMRect;
    }
    if (tier === "left") return { width: rightFullWidth } as DOMRect;
    if (tier === "engine") return { width: 170 } as DOMRect;
    return { width: 110 } as DOMRect;
  };

  // 充裕宽度（可用 598px >= 490px）：完整展示
  update();
  expect(root.getAttribute("data-footer-labels-compact")).toBeNull();
  expect(root.hasAttribute("data-footer-labels-measuring")).toBe(false);

  // 中等窄宽度（可用 438px，490 > 438，但收起左侧后 150+260=410 <= 438）：进入 left 档
  width = 460;
  update();
  expect(root.getAttribute("data-footer-labels-compact")).toBe("left");

  // 更窄（可用 358px，left 档 410 > 358，engine 档 150+170=320 <= 358）：进入 engine 档
  width = 380;
  update();
  expect(root.getAttribute("data-footer-labels-compact")).toBe("engine");

  // 窄栏（可用 278px，engine 档 320 > 278，all 档 150+110=260 <= 278）：进入 all 档
  width = 300;
  update();
  expect(root.getAttribute("data-footer-labels-compact")).toBe("all");

  // 极窄（可用 198px < all 档 260px）：兜底进入 wrap 档折行
  width = 220;
  update();
  expect(root.getAttribute("data-footer-labels-compact")).toBe("wrap");

  // 重新拉宽：总是先测完整布局并恢复完整展示
  sawFullMeasure = false;
  width = 620;
  update();
  expect(sawFullMeasure).toBe(true);
  expect(root.getAttribute("data-footer-labels-compact")).toBeNull();

  // 模型名变长（230+420=650 > 598，left 档 150+420=570 <= 598）：自动收起左侧
  rightFullWidth = 420;
  update();
  expect(root.getAttribute("data-footer-labels-compact")).toBe("left");

  // 切回短模型名：恢复完整展示
  rightFullWidth = 260;
  update();
  expect(root.getAttribute("data-footer-labels-compact")).toBeNull();
  expect(root.hasAttribute("data-footer-labels-measuring")).toBe(false);

  // 隐藏容器（clientWidth = 0）时不误触发收起
  width = 0;
  update();
  expect(root.getAttribute("data-footer-labels-compact")).toBeNull();

  window.happyDOM.abort();
});
