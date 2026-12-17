import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { WISE_THEME_SKINS } from "../../constants/appTheme";

test("各主题下，双栏文件面板和拖动条都以包含输入区的会话主区定位", async () => {
  const win = new Window();
  try {
    const doc = win.document;
    for (const path of ["./index.css", "../../styles/seasonalSkins.css"]) {
      const style = doc.createElement("style");
      style.textContent = await Bun.file(new URL(path, import.meta.url)).text();
      doc.head.appendChild(style);
    }
    const layout = `
      <div class="app-claude-chat-main">
        <div class="app-claude-chat-workbench has-aux-rail">
          <div class="app-claude-chat-aux-resizer"></div>
          <aside class="app-claude-chat-aux-rail"></aside>
        </div>
        <div class="app-claude-chat-bottom"></div>
      </div>`;
    const styleOf = (name: string) => win.getComputedStyle(doc.querySelector(".app-claude-chat-" + name)!);
    for (const skin of WISE_THEME_SKINS) {
      doc.documentElement.dataset.wiseSkin = skin;
      // happy-dom 在根节点切换主题后仍会缓存子节点的计算样式。
      doc.body.innerHTML = layout;
      expect(styleOf("main").position).toBe("relative");
      expect(styleOf("workbench").position).toBe("static");
      expect(styleOf("workbench").overflow).toBe("visible");
      expect(styleOf("aux-rail").position).toBe("absolute");
      expect(styleOf("aux-resizer").position).toBe("absolute");
    }
  } finally {
    await win.happyDOM.abort();
  }
});
