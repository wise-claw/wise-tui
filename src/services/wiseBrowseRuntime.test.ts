import { describe, expect, test } from "bun:test";
import { browserContext, currentPage, selectPage, switchPage, closePage, pageUrl, normalizeCdpUrl, pointerAction, setViewport, finiteNumber, createSerialExecutor, executeOnTab, browserSessionHealth, closeBrowserSession } from "../../stagehand-cli/runtime.mjs";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
const sdkPath = path.join(import.meta.dir, "../../stagehand-cli/node_modules/@browserbasehq/stagehand/dist/index.mjs");
const Page = existsSync(sdkPath) ? (await import(sdkPath)).Page : null;

function tabSession(kind = "v4") {
  let ids = ["a", "b", "c"];
  let native = "a";
  const page = (id: string) => ({
    pageId: id,
    url: async () => `https://${id}.example`,
    close: async () => { ids = ids.filter((item) => item !== id); },
  });
  const context = {
    pages: async () => ids.map(page), // v4 creates fresh wrappers on every read.
    activePage: async () => page(native),
    setActivePage: async (selected: { pageId: string }) => { native = selected.pageId; },
  };
  const session = { kind, stagehand: { browser: { context } }, pageIndex: 0 };
  return { session, context, page, getNative: () => native };
}

describe("wise browser runtime", () => {
  test("distinguishes a disconnected browser from a live browser with no tabs", async () => {
    expect((await browserSessionHealth(null)).running).toBe(false);
    const session = { browser: { context: { pages: async () => [] } } };
    expect(await browserSessionHealth(session)).toEqual({ running: true, pages: [], error: null });
    session.browser.context.pages = async () => { throw new Error("RPC client is closed"); };
    expect(await browserSessionHealth(session)).toEqual({ running: false, pages: [], error: "RPC client is closed" });
    session.browser.context.pages = () => new Promise(() => {});
    expect(await browserSessionHealth(session, 10)).toEqual({ running: false, pages: [], error: "浏览器连接检查超时" });
  });

  test("closes the browser even when SDK shutdown fails or stalls", async () => {
    for (const close of [async () => { throw new Error("RPC client is closed"); }, () => new Promise(() => {})]) {
      let closed = 0;
      await closeBrowserSession({ stagehand: { close }, browser: { close: async () => { closed += 1; } } }, 10);
      expect(closed).toBe(1);
    }
  });

  test("selects the SDK active page as well as the deterministic target", async () => {
    const { session, context, getNative } = tabSession();
    expect(browserContext(session)).toBe(context);
    await switchPage(session, "1");
    expect(getNative()).toBe("b");
    expect((await currentPage(session)).pageId).toBe("b");
    await switchPage(session, "c");
    expect((await currentPage(session)).pageId).toBe("c");
    await expect(switchPage(session, "")).rejects.toThrow("无效");
    await expect(switchPage(session, "-1")).rejects.toThrow("无效");
  });

  test("closing a preceding tab preserves the selected tab across index shifts", async () => {
    const { session } = tabSession();
    await switchPage(session, "c");
    await closePage(session, "0");
    expect((await currentPage(session)).pageId).toBe("c");
    expect(session.pageIndex).toBe(1);
    await closePage(session);
    expect((await currentPage(session)).pageId).toBe("b");
    await closePage(session);
    await expect(currentPage(session)).rejects.toThrow("tab new");
  });

  test("preserves v3 page identity and handles external tab closure", async () => {
    const first = { url: "https://first.example" };
    const second = { bringToFront: async () => undefined, url: () => "https://second.example" };
    let pages = [first, second];
    const session = { kind: "v3", stagehand: { context: { pages: () => pages } }, pageIndex: 0 };
    await selectPage(session, second);
    expect(await currentPage(session)).toBe(second);
    pages = [first];
    expect(await currentPage(session)).toBe(first);
    expect(await pageUrl(second)).toBe("https://second.example");
    expect(await pageUrl(first)).toBe("https://first.example");
    expect(await pageUrl(null)).toBe(null);
  });

  test("awaits asynchronous SDK URLs before JSON serialization", async () => {
    const { session } = tabSession();
    expect(JSON.stringify({ url: await pageUrl(await currentPage(session)) })).toBe('{"url":"https://a.example"}');
  });

  test("normalizes port-only CDP and refuses invalid configuration", () => {
    expect(normalizeCdpUrl(" 9222 ")).toBe("http://127.0.0.1:9222");
    expect(normalizeCdpUrl("wss://example.test/devtools/browser/abc")).toBe("wss://example.test/devtools/browser/abc");
    for (const value of ["", "0", "65536", "abc", "file:///tmp/browser"]) {
      expect(() => normalizeCdpUrl(value)).toThrow();
    }
  });

  test.skipIf(!Page)("uses real v4 Page pointer and viewport wire contracts", async () => {
    const calls: { method: unknown; params: unknown }[] = [];
    const page = new Page({ send: async (method: unknown, params: unknown) => { calls.push({ method, params }); } }, { pageId: "test-page" });
    await pointerAction(page, "mouseScroll", { dx: 0, dy: 120 });
    expect(calls.at(-1)?.params).toEqual({ pageId: "test-page", x: 0, y: 0, deltaX: 0, deltaY: 120 });
    await pointerAction(page, "mouseDrag", { x1: 10, y1: 20, x2: 30, y2: 40 });
    expect(calls.at(-1)?.params).toEqual({ pageId: "test-page", fromX: 10, fromY: 20, toX: 30, toY: 40 });
    await setViewport(page, "v4", { width: 1280, height: 720 });
    expect(calls.at(-1)?.params).toEqual({ pageId: "test-page", width: 1280, height: 720 });
    await pointerAction(page, "mouseClick", { x: 15, y: 25, button: "right" });
    expect(calls.at(-1)?.params).toEqual({ pageId: "test-page", x: 15, y: 25, options: { button: "right" } });
  });

  test("keeps Playwright-style viewport and releases mouse after a failed drag", async () => {
    let released = false;
    let viewport;
    const page = {
      setViewportSize: async (size: unknown) => { viewport = size; },
      mouse: {
        move: async (x: number) => { if (x === 30) throw new Error("target closed"); },
        down: async () => undefined,
        up: async () => { released = true; },
      },
    };
    await setViewport(page, "v3", { width: 800, height: 600 });
    expect(viewport).toEqual({ width: 800, height: 600 });
    await expect(pointerAction(page, "mouseDrag", { x1: 10, y1: 20, x2: 30, y2: 40 })).rejects.toThrow("target closed");
    expect(released).toBe(true);
  });

  test("rejects invalid geometry before dispatching input", async () => {
    for (const value of [NaN, Infinity, "bad", undefined, ""]) expect(() => finiteNumber(value, "x")).toThrow();
    expect(finiteNumber(0, "x")).toBe(0);
    await expect(pointerAction({}, "mouseClick", { x: -1, y: 2 })).rejects.toThrow("x");
    await expect(setViewport({}, "v4", { width: 0, height: 720 })).rejects.toThrow("width");
  });

  test("serializes concurrent RPC requests and recovers after rejection", async () => {
    const execute = createSerialExecutor();
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = execute(async () => { events.push("start"); await gate; events.push("end"); });
    const second = execute(async () => { events.push("fail"); throw new Error("expected"); });
    const recovered = execute(async () => { events.push("recovered"); return 42; });
    await Promise.resolve();
    expect(events).toEqual(["start"]);
    release();
    await first;
    await expect(second).rejects.toThrow("expected");
    expect(await recovered).toBe(42);
    expect(events).toEqual(["start", "end", "fail", "recovered"]);
  });

  test("stdin EOF drains queued commands before closing the sidecar", () => {
    const input = [
      { id: 1, method: "waitTimeout", params: { ms: 20 } },
      { id: 2, method: "ping" },
      { id: 3, method: "status" },
    ].map((request) => JSON.stringify(request)).join("\n") + "\n";
    const result = spawnSync(process.execPath, [path.join(import.meta.dir, "../../stagehand-cli/cli.mjs")], {
      input, encoding: "utf8", timeout: 5000,
    });
    expect(result.status).toBe(0);
    const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(responses.map((response) => response.id)).toEqual([1, 2, 3]);
    expect(responses.every((response) => response.ok)).toBe(true);
    expect(responses[2].result.running).toBe(false);
  });

  test("each queued command binds its tab before executing", async () => {
    const { session } = tabSession();
    const execute = createSerialExecutor();
    const targets = ["a", "c", "b", "a"];
    const results = await Promise.all(targets.map((target) => execute(() => executeOnTab(session, target, async () => {
      await Promise.resolve();
      return (await currentPage(session)).pageId;
    }))));
    expect(results).toEqual(targets);
    let executed = false;
    await expect(executeOnTab(session, "closed-page", () => { executed = true; })).rejects.toThrow("无效");
    await expect(executeOnTab(session, true, () => { executed = true; })).rejects.toThrow("无效");
    expect(executed).toBe(false);
  });

  test("malformed RPC shapes do not crash the shared command processor", () => {
    const requests = [null, [], { id: 2 }, { id: 3, method: "stop", params: "invalid" }, { id: 4, method: "ping" }];
    const result = spawnSync(process.execPath, [path.join(import.meta.dir, "../../stagehand-cli/cli.mjs")], {
      input: requests.map((request) => JSON.stringify(request)).join("\n") + "\n", encoding: "utf8", timeout: 5000,
    });
    expect(result.status).toBe(0);
    const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(responses.slice(0, 4).every((response) => response.ok === false)).toBe(true);
    expect(responses[4]).toMatchObject({ id: 4, ok: true, result: { pong: true, hasSession: false } });
  });
});
