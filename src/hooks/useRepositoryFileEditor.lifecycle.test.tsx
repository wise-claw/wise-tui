import { expect, test } from "bun:test";
import { mockIPC } from "@tauri-apps/api/mocks";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useRepositoryFileEditor } from "./useRepositoryFileEditor";
import { ensureWebPreview } from "../services/webPreviewRuntime";

test("pane teardown releases media and native tabs and ignores late file reads", async () => {
  const dom = new Window();
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom, document: dom.document, isTauri: true, IS_REACT_ACT_ENVIRONMENT: true,
    MutationObserver: dom.MutationObserver, requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const created: string[] = [];
  const revoked: string[] = [];
  const closed: string[] = [];
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = () => {
    const url = `blob:test-${created.length}`;
    created.push(url);
    return url;
  };
  URL.revokeObjectURL = (url) => { revoked.push(url); };
  let finishRead!: (value: string) => void;
  let delay = false;
  mockIPC((cmd, args) => {
    if (cmd === "stat_project_relative_file") return { byteLen: 3 };
    if (cmd === "read_project_relative_file_base64") {
      return delay ? new Promise<string>((resolve) => { finishRead = resolve; }) : "YWJj";
    }
    if (cmd === "web_preview_close") closed.push((args as { label: string }).label);
    return null;
  }, { shouldMockEvents: true });
  let editor!: ReturnType<typeof useRepositoryFileEditor>;
  function Probe() {
    editor = useRepositoryFileEditor({ repositoryPath: "/repo", paneIndex: 0 });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  let mounted = true;
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => editor.openRepositoryFile("first.mp3"));
    await act(async () => editor.openRepositoryFile("second.mp4"));
    expect(created).toHaveLength(2);
    expect(revoked).toEqual([created[0]]);
    await act(async () => editor.openRepositoryFile("https://example.test"));
    const id = editor.fileEditorTabs[0]!.webPreview!.id;
    await ensureWebPreview(id, "https://example.test", { x: 0, y: 0, width: 100, height: 100 });
    delay = true;
    await act(async () => editor.openRepositoryFile("late.mp3"));
    await act(async () => root.unmount());
    mounted = false;
    await act(async () => finishRead("YWJj"));
    expect(created).toHaveLength(2);
    expect(revoked).toEqual(created);
    expect(closed).toEqual([`web-preview-${id}`]);
  } finally {
    if (mounted) await act(async () => root.unmount());
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    await dom.happyDOM.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
