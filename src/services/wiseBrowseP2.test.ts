import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeMarkdown, DOM_TO_MARKDOWN_FN, SOM_INJECT_FN, SOM_CLEANUP_SCRIPT } from "../../stagehand-cli/content.mjs";
import { createTabScheduler } from "../../stagehand-cli/runtime.mjs";
import { parseWiseBrowseArgv } from "../../stagehand-cli/argv.mjs";
import { handleMcpMessage } from "../../stagehand-cli/mcp.mjs";

const SIDECAR_MODULES = ["cli", "argv", "assert", "auth", "ipc", "runtime", "updater", "refs", "diagnostics", "content", "security"];

describe("P2: structured Markdown, Set-of-Marks screenshots, trace bundles, and per-tab concurrency", () => {
  test("normalizes whitespace and truncates long Markdown", () => {
    expect(normalizeMarkdown("  # Title  \r\n\r\n\r\nParagraph   \n\n\nEnd  ")).toBe("# Title\n\nParagraph\n\nEnd");
    const long = normalizeMarkdown("a".repeat(200), 50);
    expect(long.endsWith("…(truncated)")).toBe(true);
    expect(long.length).toBeLessThan(70);
  });

  test("parses P2 CLI flags for screenshot (--som, --jpeg), batch (--trace-on-fail), and trace", () => {
    expect(parseWiseBrowseArgv(["screenshot", "--som", "--jpeg", "--quality", "80", "--full"])).toEqual({
      kind: "rpc",
      method: "screenshot",
      params: { path: undefined, fullPage: true, som: true, format: "jpeg", quality: 80 },
      needsSession: true,
    });
    expect(parseWiseBrowseArgv(["trace", "--dir", "/tmp/t", "--full", "--tab", "p2"])).toEqual({
      kind: "rpc",
      method: "trace",
      params: { dir: "/tmp/t", fullPage: true, targetTab: "p2" },
      needsSession: true,
    });
    expect(parseWiseBrowseArgv(["batch", '[{"click":"@e1"}]', "--trace-on-fail"])).toEqual({
      kind: "rpc",
      method: "batch",
      params: { steps: [{ click: "@e1" }], file: undefined, stopOnFail: true, traceOnFail: true },
      needsSession: true,
    });
  });

  test("createTabScheduler overlaps distinct tabs, serializes same tab, and barriers exclusive ops", async () => {
    const schedule = createTabScheduler();
    const events: string[] = [];
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => { releaseA = r; });
    const gateB = new Promise<void>((r) => { releaseB = r; });

    const pA1 = schedule("tab-a", async () => {
      events.push("a1:start");
      await gateA;
      events.push("a1:end");
    });
    const pB1 = schedule("tab-b", async () => {
      events.push("b1:start");
      await gateB;
      events.push("b1:end");
    });
    const pA2 = schedule("tab-a", async () => {
      events.push("a2:start");
    });
    const pEx = schedule(null, async () => {
      events.push("exclusive:start");
    }, { exclusive: true });

    await new Promise((r) => setTimeout(r, 15));
    expect(events).toEqual(["a1:start", "b1:start"]);

    releaseA();
    await pA2;
    expect(events).toEqual(["a1:start", "b1:start", "a1:end", "a2:start"]);

    releaseB();
    await Promise.all([pA1, pB1, pEx]);
    expect(events).toEqual(["a1:start", "b1:start", "a1:end", "a2:start", "b1:end", "exclusive:start"]);
  });

  test("supports get markdown, SoM screenshot ref registration, trace, and batch traceOnFail in sidecar", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wise-p2-sidecar-"));
    const traceDir = path.join(dir, "traces");
    const shotPath = path.join(dir, "som.jpg");
    try {
      for (const name of SIDECAR_MODULES) {
        await copyFile(path.join(import.meta.dir, `../../stagehand-cli/${name}.mjs`), path.join(dir, `${name}.mjs`));
      }
      const sdk = path.join(dir, "node_modules/@browserbasehq/stagehand");
      await mkdir(sdk, { recursive: true });
      await writeFile(path.join(sdk, "package.json"), JSON.stringify({ type: "module", exports: "./index.mjs" }));
      await writeFile(
        path.join(sdk, "index.mjs"),
        `
        import { writeFileSync } from "node:fs";
        export const localBrowser = { launch: async () => {
          const clicked = [];
          let cleaned = 0;
          const page = {
            pageId: "p-2",
            url: async () => "https://example.test/docs",
            title: async () => "Docs",
            on: () => {},
            evaluate: async (expr) => {
              const s = String(expr);
              if (s.includes("renderTable")) return "# Docs\\n\\n| Col | Val |\\n| --- | --- |\\n| A | 1 |";
              if (s.includes("__wise-som-overlay") && s.includes("getXPath")) {
                return [{ ref: "@e1", role: "button", name: "Submit", xpath: "/html[1]/body[1]/button[1]", box: { x: 10, y: 20, width: 80, height: 30 } }];
              }
              if (s.includes("el.remove()")) { cleaned += 1; return null; }
              if (s.startsWith("typeof window.__wiseDiagDrain")) return [];
              if (s === "cleanedCount") return cleaned;
              if (s === "clickedLog") return clicked;
              return null;
            },
            screenshot: async (opts) => {
              if (opts?.path) writeFileSync(opts.path, Buffer.from("fake-jpeg"));
              return { type: opts?.type ?? "png", quality: opts?.quality ?? null };
            },
            snapshot: async () => ({
              formattedTree: "[1-1] button: Submit",
              xpathMap: { "1-1": "/html[1]/body[1]/button[1]" },
            }),
            locator: (sel) => ({
              click: async () => {
                if (sel === "#missing") throw new Error("not found");
                clicked.push(sel);
                return { clicked: sel };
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
        { id: 2, method: "get", params: { field: "markdown" } },
        { id: 3, method: "screenshot", params: { path: shotPath, som: true, format: "jpeg", quality: 70 } },
        { id: 4, method: "click", params: { target: "@e1" } },
        { id: 5, method: "evaluate", params: { expression: "cleanedCount" } },
        { id: 6, method: "trace", params: { dir: traceDir, fullPage: true } },
        { id: 7, method: "batch", params: { steps: [{ click: "#missing" }], traceOnFail: true } },
        { id: 8, method: "stop", params: {} },
      ];
      const res = spawnSync(process.execPath, [path.join(dir, "cli.mjs")], {
        env: { ...process.env, HOME: dir, USERPROFILE: dir },
        input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n",
        encoding: "utf8",
        timeout: 5000,
      });
      expect(res.status).toBe(0);
      const replies = res.stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(replies[1].result.value).toContain("| Col | Val |");
      expect(replies[2].result.som).toBe(true);
      expect(replies[2].result.format).toBe("jpeg");
      expect(replies[2].result.refCount).toBe(1);
      expect(replies[3].result.clicked).toBe("xpath=/html[1]/body[1]/button[1]");
      expect(replies[4].result).toBe(1);
      expect(replies[5].result.tracePath).toContain(traceDir);
      const traceJson = JSON.parse(await readFile(replies[5].result.tracePath, "utf8"));
      expect(traceJson.url).toBe("https://example.test/docs");
      expect(traceJson.snapshot.refCount).toBe(1);
      expect(replies[6].result.ok).toBe(false);
      expect(typeof replies[6].result.tracePath).toBe("string");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("MCP exposes browser_trace and forwards SoM/JPEG screenshot options", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const deps = {
      callDaemonSingleTrip: async (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "trace") {
          return { result: { tracePath: "/tmp/t.trace.json", errorCount: 0 }, pageMeta: { url: "https://example.test" } };
        }
        return { result: { path: "/tmp/nonexistent.jpg", som: true, refCount: 2 }, pageMeta: { url: "https://example.test" } };
      },
    };
    const traceRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_trace", arguments: { fullPage: true } } },
      deps,
    );
    expect(traceRes.result.isError).toBe(false);
    expect(traceRes.result.content[0].text).toContain("/tmp/t.trace.json");

    const shotRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_screenshot", arguments: { som: true, format: "jpeg", quality: 72 } } },
      deps,
    );
    expect(shotRes.result.isError).toBe(false);
    expect(calls[1]).toEqual({
      method: "screenshot",
      params: { path: undefined, fullPage: false, som: true, format: "jpeg", quality: 72 },
    });
    expect(typeof DOM_TO_MARKDOWN_FN).toBe("string");
    expect(typeof SOM_INJECT_FN).toBe("string");
    expect(typeof SOM_CLEANUP_SCRIPT).toBe("string");
  });
});
