import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import * as codex from "../../services/codexRpc";
import { CodexRuntimeTools, CodexToolsPanel } from "./CodexToolsPanel";

const keys = ["window", "document", "navigator", "getComputedStyle", "HTMLElement", "SVGElement", "ShadowRoot", "IS_REACT_ACT_ENVIRONMENT"] as const;
let descriptors: Array<PropertyDescriptor | undefined>;
let dom: Window;
let root: Root;
let mcp: ReturnType<typeof spyOn<typeof codex, "listCodexMcpServers">>;
let skills: ReturnType<typeof spyOn<typeof codex, "listCodexSkills">>;

beforeEach(() => {
  descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  dom = new Window();
  const values = [dom, dom.document, dom.navigator, dom.getComputedStyle.bind(dom), dom.HTMLElement, dom.SVGElement, dom.ShadowRoot, true];
  keys.forEach((key, i) => Object.defineProperty(globalThis, key, { configurable: true, value: values[i] }));
  root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")));
  mcp = spyOn(codex, "listCodexMcpServers").mockResolvedValue([{ name: "test-mcp", authStatus: "notLoggedIn" }]);
  skills = spyOn(codex, "listCodexSkills").mockResolvedValue([{ name: "test-skill", path: "/repo/SKILL.md", enabled: true }]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mcp.mockRestore(); skills.mockRestore();
  await dom.happyDOM.abort();
  keys.forEach((key, i) => {
    const descriptor = descriptors[i];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  });
});

test("offers compact common settings and separate model, MCP and skills tabs", () => {
  const html = renderToStaticMarkup(<CodexToolsPanel engine="codex-rpc" surfaceActive={false} onClose={() => {}} />);
  for (const label of ["常用", "模型", "MCP", "技能", "文件访问范围", "操作审批", "新会话推理强度"]) expect(html).toContain(label);
  expect(html).toContain("ant-select-sm");
  expect(html).not.toContain("ant-btn-block");
});

test("loads native tools only for the selected visible Codex session", async () => {
  await act(async () => root.render(<CodexRuntimeTools kind="mcp" sessionId="one" surfaceActive={false} />));
  expect(mcp).not.toHaveBeenCalled();
  await act(async () => root.render(<CodexRuntimeTools kind="mcp" sessionId="one" surfaceActive />));
  expect(mcp).toHaveBeenCalledWith("one");
  expect(dom.document.body.textContent).toContain("test-mcp");
  expect(dom.document.body.textContent).toContain("未登录");
  await act(async () => root.render(<CodexRuntimeTools kind="skills" sessionId="two" repositoryPath="/repo" surfaceActive />));
  expect(skills).toHaveBeenCalledWith("two", "/repo");
  expect(dom.document.body.textContent).toContain("test-skill");
  expect(dom.document.body.textContent).not.toContain("test-mcp");
});

test("ignores stale responses after switching sessions", async () => {
  let resolveOld!: (items: codex.McpServerStatusInfo[]) => void;
  mcp.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
  await act(async () => root.render(<CodexRuntimeTools kind="mcp" sessionId="old" surfaceActive />));
  await act(async () => root.render(<CodexRuntimeTools kind="mcp" sessionId="new" surfaceActive />));
  await act(async () => resolveOld([{ name: "stale-server" }]));
  expect(dom.document.body.textContent).toContain("test-mcp");
  expect(dom.document.body.textContent).not.toContain("stale-server");
});

test("explains an unstarted RPC session without showing an empty success state", async () => {
  mcp.mockRejectedValue(new Error("No active RPC session: one"));
  await act(async () => root.render(<CodexRuntimeTools kind="mcp" sessionId="one" surfaceActive />));
  expect(dom.document.body.textContent).toContain("尚未启动 Codex");
  expect(dom.document.body.textContent).not.toContain("暂无 MCP 服务");
});
