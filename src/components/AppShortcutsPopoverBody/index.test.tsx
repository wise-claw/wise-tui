import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppShortcutsPopoverBody } from ".";

describe("AppShortcutsPopoverBody", () => {
  test("renders the shortcut command list", () => {
    const html = renderToStaticMarkup(<AppShortcutsPopoverBody density="default" />);

    expect(html).toContain("app-shortcuts-popover--page");
    expect(html).toContain("快捷键命令清单");
    expect(html).toContain("F3");
    expect(html).toContain("⌘J");
    expect(html).toContain("Ctrl+J");
    expect(html).toContain("⌘K");
    expect(html).toContain("Ctrl+K");
    expect(html).toContain("⌘⇧8");
    expect(html).toContain("平铺排列多个小屏窗口");
    expect(html).toContain("⌘⇧9");
    expect(html).toContain("切换小屏模式");
    expect(html).not.toContain("Ctrl+F");
    expect(html).not.toContain("Ctrl+Shift+F");
  });

  test("keeps the compact mode available for legacy popover surfaces", () => {
    const html = renderToStaticMarkup(<AppShortcutsPopoverBody density="compact" />);

    expect(html).toContain("app-shortcuts-popover--compact");
    expect(html).toContain("F3");
  });
});
