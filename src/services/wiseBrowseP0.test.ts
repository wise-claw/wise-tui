import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildRefSnapshot,
  createRefRegistry,
  normalizeXPathSelector,
  parseRefToken,
} from "../../stagehand-cli/refs.mjs";
import { parseWiseBrowseArgv, summarizeBrowseResult } from "../../stagehand-cli/argv.mjs";
import { handleMcpMessage, MCP_TOOLS } from "../../stagehand-cli/mcp.mjs";
import { registerRuntimeHolder } from "../../stagehand-cli/updater.mjs";

describe("P0: A11y @ref snapshot & registry", () => {
  test("parses @ref tokens without colliding with plain CSS selectors", () => {
    expect(parseRefToken("@e1")).toBe("@e1");
    expect(parseRefToken(" @E12 ")).toBe("@e12");
    expect(parseRefToken("ref=e3")).toBe("@e3");
    expect(parseRefToken("ref=@e4")).toBe("@e4");
    expect(parseRefToken("button")).toBe(null);
    expect(parseRefToken("#e1")).toBe(null);
    expect(parseRefToken("e1")).toBe(null);
    expect(normalizeXPathSelector("/html/body/button[1]")).toBe("xpath=/html/body/button[1]");
    expect(normalizeXPathSelector("xpath=//button")).toBe("xpath=//button");
  });

  test("builds compact interactive @ref tree and resolves / invalidates refs across navigation", () => {
    const raw = {
      formattedTree: [
        "[0-1] RootWebArea: 登录",
        "  [0-2] heading: 欢迎使用 Wise",
        "  [0-3] textbox: 用户名",
        "  [0-4] button: 立即登录",
        "  [0-5] link: 忘记密码",
      ].join("\n"),
      xpathMap: {
        "0-1": "/html[1]/body[1]",
        "0-2": "/html[1]/body[1]/h1[1]",
        "0-3": "/html[1]/body[1]/input[1]",
        "0-4": "/html[1]/body[1]/button[1]",
        "0-5": "/html[1]/body[1]/a[1]",
      },
      urlMap: {
        "0-5": "https://example.test/reset",
      },
    };

    const interactive = buildRefSnapshot(raw, { interactive: true });
    expect(interactive.refCount).toBe(3);
    expect(interactive.tree).toContain("[@e1] textbox: 用户名");
    expect(interactive.tree).toContain("[@e2] button: 立即登录");
    expect(interactive.tree).toContain("[@e3] link: 忘记密码 (https://example.test/reset)");
    expect(interactive.tree).not.toContain("欢迎使用 Wise");

    const registry = createRefRegistry();
    registry.set("page-1", "https://example.test/login?from=home", interactive.refs);
    expect(registry.resolve("page-1", "@e2", "https://example.test/login?tab=2").selector).toBe(
      "xpath=/html[1]/body[1]/button[1]",
    );
    expect(registry.resolve("page-1", "#raw-css", "https://example.test/login").selector).toBe("#raw-css");
    expect(() => registry.resolve("page-1", "@e99", "https://example.test/login")).toThrow("不存在或已失效");
    expect(() => registry.resolve("page-1", "@e2", "https://example.test/dashboard")).toThrow("页面已跳转");
    registry.invalidate("page-1");
    expect(() => registry.resolve("page-1", "@e2", "https://example.test/login")).toThrow("不存在或已失效");
  });
});

describe("P0: batch, snapshot flags, mcp argv parsing", () => {
  test("parses snapshot --interactive, batch JSON, and mcp mode", () => {
    expect(parseWiseBrowseArgv(["snapshot", "--interactive", "--filter", "登录", "--max-nodes", "50"])).toEqual({
      kind: "rpc",
      method: "snapshot",
      params: { filter: "登录", interactive: true, includeIframes: false, diff: false, maxNodes: 50 },
      needsSession: true,
    });

    expect(
      parseWiseBrowseArgv(["batch", '[{"fill":"@e1","value":"Wise"},{"click":"@e2"}]', "--tab", "p1"]),
    ).toEqual({
      kind: "rpc",
      method: "batch",
      params: {
        steps: [
          { fill: "@e1", value: "Wise" },
          { click: "@e2" },
        ],
        file: undefined,
        stopOnFail: true,
        traceOnFail: false,
        targetTab: "p1",
      },
      needsSession: true,
    });

    expect(parseWiseBrowseArgv(["mcp"])).toEqual({ kind: "mcp" });
    expect(parseWiseBrowseArgv(["--mcp"])).toEqual({ kind: "mcp" });
    expect(summarizeBrowseResult("batch", { ok: true, completed: 3, total: 3 })).toBe("批量执行完成（3/3 步）");
    expect(summarizeBrowseResult("snapshot", { refCount: 12 })).toBe("已获取页面快照（12 个可引用元素）");
  });
});

describe("P0: non-blocking runtime holder & stdio RPC end-to-end", () => {
  test("registerRuntimeHolder records PID immediately without blocking", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wise-holder-"));
    try {
      const first = await registerRuntimeHolder(dir, { enabled: true, now: 1000 });
      expect(first.updateDue).toBe(true);
      await writeFile(path.join(dir, "update-state.json"), JSON.stringify({ checkedAt: 1000 }));
      const second = await registerRuntimeHolder(dir, { enabled: true, now: 2000 });
      expect(second.updateDue).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("snapshot -> @ref click/fill -> batch -> single-roundtrip envelope work in sidecar", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wise-p0-rpc-"));
    try {
      for (const name of ["cli", "argv", "assert", "auth", "ipc", "runtime", "updater", "refs", "diagnostics", "content", "security"]) {
        await copyFile(path.join(import.meta.dir, `../../stagehand-cli/${name}.mjs`), path.join(dir, `${name}.mjs`));
      }
      const sdk = path.join(dir, "node_modules/@browserbasehq/stagehand");
      await mkdir(sdk, { recursive: true });
      await writeFile(path.join(sdk, "package.json"), JSON.stringify({ type: "module", exports: "./index.mjs" }));
      await writeFile(
        path.join(sdk, "index.mjs"),
        `
        export const localBrowser = { launch: async () => {
          let currentUrl = 'https://example.test/form';
          const values = {};
          const clicks = [];
          const page = {
            pageId: 'p-1',
            url: async () => currentUrl,
            title: async () => 'Form Page',
            goto: async (u) => { currentUrl = u; },
            snapshot: async () => ({
              formattedTree: '[0-1] textbox: 姓名\\n[0-2] button: 提交',
              xpathMap: { '0-1': '/html/body/input[1]', '0-2': '/html/body/button[1]' },
              urlMap: {},
            }),
            locator: (sel) => ({
              fill: async (val) => { values[sel] = val; return { filled: true }; },
              click: async () => { clicks.push(sel); return { clicked: true }; },
              inputValue: async () => values[sel] ?? '',
              innerText: async () => clicks.join(','),
            }),
          };
          return {
            close: async () => {},
            context: {
              pages: async () => [page],
              newPage: async () => page,
              setActivePage: async () => {},
            },
          };
        } };
        export const Stagehand = { create: async () => ({ close: async () => {} }) };
      `,
      );

      const requests = [
        { id: 1, method: "start", params: { persistAuth: false } },
        { id: 2, method: "snapshot", params: { interactive: true } },
        {
          id: 3,
          method: "batch",
          params: {
            steps: [
              { fill: "@e1", value: "Alice" },
              { click: "@e2" },
              { get: "value", target: "@e1" },
            ],
            _cliMeta: { includePageMeta: true },
          },
        },
        { id: 4, method: "open", params: { url: "https://example.test/next" } },
        { id: 5, method: "click", params: { target: "@e2" } },
        { id: 6, method: "stop", params: {} },
      ];

      const res = spawnSync(process.execPath, [path.join(dir, "cli.mjs")], {
        input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n",
        encoding: "utf8",
        timeout: 5000,
      });
      expect(res.status).toBe(0);
      const replies = res.stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(replies[1].result.refCount).toBe(2);
      expect(replies[1].result.tree).toContain("[@e1] textbox: 姓名");
      expect(replies[2].result._envelope).toBe(true);
      expect(replies[2].result.pageMeta).toMatchObject({ url: "https://example.test/form", title: "Form Page" });
      expect(replies[2].result.result.ok).toBe(true);
      expect(replies[2].result.result.completed).toBe(3);
      expect(replies[2].result.result.results[2].data.value).toBe("Alice");
      // After open(), refs are invalidated so clicking @e2 fails cleanly
      expect(replies[4].ok).toBe(false);
      expect(replies[4].error).toContain("请先执行 snapshot");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("P0: native MCP server handler", () => {
  test("handles initialize, tools/list, browser_snapshot, and browser_screenshot inline image", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wise-mcp-"));
    try {
      const pngPath = path.join(dir, "shot.png");
      await writeFile(pngPath, Buffer.from("89504e470d0a1a0a", "hex"));
      const calls: Array<{ method: string; params: any }> = [];
      const deps = {
        callDaemonSingleTrip: async (method: string, params: any) => {
          calls.push({ method, params });
          if (method === "snapshot") {
            return {
              result: { tree: "[@e1] button: Go", refCount: 1, truncated: false, url: "https://example.test" },
              pageMeta: { url: "https://example.test", title: "Demo" },
            };
          }
          if (method === "screenshot") {
            return {
              result: { path: pngPath },
              pageMeta: { url: "https://example.test", title: "Demo" },
            };
          }
          return { result: { ok: true }, pageMeta: null };
        },
      };

      const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }, deps);
      expect(init.result.serverInfo.name).toBe("wise-browse");

      const list = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps);
      expect(list.result.tools.length).toBe(MCP_TOOLS.length);

      const snap = await handleMcpMessage(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_snapshot", arguments: { interactive: true } } },
        deps,
      );
      expect(snap.result.isError).toBe(false);
      expect(snap.result.content[0].text).toContain("[@e1] button: Go");

      const shot = await handleMcpMessage(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_screenshot", arguments: { fullPage: true } } },
        deps,
      );
      expect(shot.result.content).toHaveLength(2);
      expect(shot.result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
      expect(shot.result.content[1].data.length).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
