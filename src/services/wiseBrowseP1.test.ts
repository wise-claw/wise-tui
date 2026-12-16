import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRefRegistry } from "../../stagehand-cli/refs.mjs";
import { createDiagnosticsStore, summarizeDiagnostics } from "../../stagehand-cli/diagnostics.mjs";
import { parseWiseBrowseArgv, formatCliOutput } from "../../stagehand-cli/argv.mjs";
import { handleMcpMessage } from "../../stagehand-cli/mcp.mjs";

describe("P1: real-time console / page-error / network diagnostics", () => {
  test("external page churn releases SDK subscriptions, errors and snapshot trees", async () => {
    const store = createDiagnosticsStore();
    const refs = createRefRegistry();
    let active = 0;
    const page = {
      async on() {
        active++;
        return { unsubscribe: async () => { active--; } };
      },
    };
    await store.ensurePage(page, "live");
    for (let i = 0; i < 500; i++) {
      const key = `closed-${i}`;
      await store.ensurePage(page, key);
      await store.ensurePage(page, key);
      store.record(key, { kind: "page-error", message: "error" });
      refs.set(key, "https://test", {}, "tree");
      const live = new Set(["live"]);
      store.retainPages(live);
      refs.retainPages(live);
      expect(store.getSummary(key).total).toBe(0);
      expect(refs.getSnapshotMeta(key)).toBeNull();
    }
    expect(active).toBe(1);
    store.clear();
    expect(active).toBe(0);
  });

  test("invalidation handles late subscriptions, events and Playwright off()", async () => {
    const store = createDiagnosticsStore();
    let removed = 0;
    let late!: (event: unknown) => void;
    const pending = store.ensurePage({
      async on(_event: string, fn: typeof late) {
        late = fn;
        return { unsubscribe: () => { removed++; } };
      },
    }, "same");
    store.invalidate("same");
    let current!: typeof late;
    await store.ensurePage({
      on(_event: string, fn: typeof late) { current = fn; },
      off(_event: string, fn: typeof late) { if (fn === current) removed++; },
    }, "same");
    await pending;
    late({ type: () => "error", text: () => "old" });
    current({ type: () => "error", text: () => "new" });
    expect(store.getSummary("same").consoleErrors).toEqual(["new"]);
    store.clear();
    expect(removed).toBe(2);
  });

  test("summarizes and tracks delta errors per page", () => {
    const store = createDiagnosticsStore({ maxEventsPerPage: 20 });
    const c0 = store.cursor();
    store.record("p1", { kind: "console-warning", message: "deprecated api" });
    expect(store.deltaErrorsSince("p1", c0)).toBe(null);

    const c1 = store.cursor();
    store.record("p1", { kind: "page-error", message: "TypeError: boom" });
    store.record("p1", { kind: "network-http", method: "POST", url: "https://api.test/orders", status: 403 });
    expect(store.deltaErrorsSince("p1", c1)).toEqual({
      pageErrors: ["TypeError: boom"],
      failedRequests: ["POST https://api.test/orders -> 403"],
    });

    const summary = store.getSummary("p1", { clear: true });
    expect(summary.errorCount).toBe(2);
    expect(summary.consoleWarnings).toEqual(["deprecated api"]);
    expect(store.getSummary("p1").total).toBe(0);
  });

  test("parses diagnostics CLI flags and surfaces action diagnostics in formatCliOutput", () => {
    expect(parseWiseBrowseArgv(["diagnostics", "--clear", "--tab", "p1"])).toEqual({
      kind: "rpc",
      method: "diagnostics",
      params: { clear: true, targetTab: "p1" },
      needsSession: true,
    });
    const out = formatCliOutput(
      "click",
      { clicked: true },
      { url: "https://example.test", title: "App", diagnostics: { failedRequests: ["POST /api -> 500"] } },
    );
    expect(out.diagnostics).toEqual({ failedRequests: ["POST /api -> 500"] });
  });

  test("attaches incremental page errors and failed requests to action pageMeta in sidecar", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wise-p1-diag-"));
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
          const drained = [];
          const listeners = [];
          const page = {
            pageId: 'p-diag',
            url: async () => 'https://example.test/checkout',
            title: async () => 'Checkout',
            on: (ev, cb) => { if (ev === 'console') listeners.push(cb); },
            evaluate: async (expr) => {
              if (String(expr).includes("diag: typeof window.__wiseDiagDrain")) {
                return { url: await page.url(), title: await page.title(), diag: drained.splice(0, drained.length) };
              }
              if (String(expr).startsWith("typeof window.__wiseDiagDrain")) return drained.splice(0, drained.length);
              return null;
            },
            locator: () => ({
              click: async () => {
                for (const cb of listeners) cb({ type: () => 'error', text: () => 'Submit failed' });
                drained.push({ kind: 'network-http', method: 'POST', url: 'https://example.test/api/pay', status: 500 });
                return { clicked: true };
              },
            }),
          };
          return {
            close: async () => {},
            context: {
              addInitScript: async () => {},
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
        { id: 2, method: "click", params: { target: "#pay", _cliMeta: { includePageMeta: true } } },
        { id: 3, method: "diagnostics", params: { clear: true } },
        { id: 4, method: "diagnostics", params: {} },
        { id: 5, method: "stop", params: {} },
      ];
      const res = spawnSync(process.execPath, [path.join(dir, "cli.mjs")], {
        input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n",
        encoding: "utf8",
        timeout: 5000,
      });
      expect(res.status).toBe(0);
      const replies = res.stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(replies[1].result._envelope).toBe(true);
      expect(replies[1].result.pageMeta.diagnostics).toEqual({
        consoleErrors: ["Submit failed"],
        failedRequests: ["POST https://example.test/api/pay -> 500"],
      });
      expect(replies[2].result.errorCount).toBe(2);
      expect(replies[3].result.errorCount).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("MCP exposes browser_diagnostics tool", async () => {
    const res = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_diagnostics", arguments: { clear: true } } },
      {
        callDaemonSingleTrip: async (method: string, params: any) => ({
          result: { ...summarizeDiagnostics([{ kind: "page-error", message: "boom" }]), method, clear: params.clear },
          pageMeta: { url: "https://example.test" },
        }),
      },
    );
    expect(res.result.isError).toBe(false);
    expect(res.result.content[0].text).toContain("boom");
  });
});
