import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ExternalTerminalCommandPicker,
  ExternalTerminalCommandPopover,
} from "./ExternalTerminalCommandPopover";

describe("ExternalTerminalCommandPicker", () => {
  test("lists each configured command for individual execution", () => {
    const html = renderToStaticMarkup(
      <ExternalTerminalCommandPicker
        workspacePath="/Users/demo/wise-tui"
        command={"bun run dev\nbun run build"}
        source="workspace"
        onRun={() => {}}
        onConfigure={() => {}}
        onClose={() => {}}
      />,
    );

    expect(html).toContain("选择预执行命令");
    expect(html).toContain("bun run dev");
    expect(html).toContain("bun run build");
    expect(html).toContain("依次执行全部（2 条）");
    expect(html).toContain("仅打开终端");
    expect(html).toContain("配置命令");
  });

  test("hides run-all action when only one command is configured", () => {
    const html = renderToStaticMarkup(
      <ExternalTerminalCommandPicker
        workspacePath="/Users/demo/wise-tui"
        command="bun run dev"
        source="global"
        onRun={() => {}}
        onConfigure={() => {}}
        onClose={() => {}}
      />,
    );

    expect(html).toContain("全局默认");
    expect(html).not.toContain("依次执行全部");
  });
});

describe("ExternalTerminalCommandPopover", () => {
  test("describes selectable multi-command behavior", () => {
    const html = renderToStaticMarkup(
      <ExternalTerminalCommandPopover
        workspacePath="/Users/demo/wise-tui"
        initialCommand=""
        onSave={() => {}}
        onClear={() => {}}
        onClose={() => {}}
      />,
    );

    expect(html).toContain("每行一条可选命令");
    expect(html).toContain("可选择其中一条命令执行");
  });
});
