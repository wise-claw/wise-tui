import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

test("startup failure closes partial resources, releases the profile, and recovers a disconnected session", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "wise-lifecycle-"));
  try {
    for (const name of ["cli", "argv", "assert", "auth", "ipc", "runtime", "updater", "refs", "diagnostics", "content", "security"]) {
      await copyFile(path.join(import.meta.dir, `../../stagehand-cli/${name}.mjs`), path.join(dir, `${name}.mjs`));
    }
    const sdk = path.join(dir, "node_modules/@browserbasehq/stagehand");
    await mkdir(sdk, { recursive: true });
    await writeFile(path.join(sdk, "package.json"), JSON.stringify({ type: "module", exports: "./index.mjs" }));
    await writeFile(path.join(sdk, "index.mjs"), `
      import { appendFileSync } from 'node:fs';
      let generation = 0;
      const record = (value) => appendFileSync(process.env.WISE_TEST_EVENTS, value + '\\n');
      export const localBrowser = { launch: async () => {
        const id = ++generation;
        let disconnected = false;
        let pages = [];
        const page = { pageId: 'page-' + id, url: async () => 'https://example.test', title: async () => 'fixture',
          goto: async () => {}, evaluate: async (expression) => {
            if (expression === 'disconnect') disconnected = true;
            if (expression === 'empty') pages = [];
          } };
        return { id, close: async () => record('browser-close-' + id), context: {
          pages: async () => { if (disconnected) throw new Error('RPC client is closed'); return pages; },
          newPage: async () => { pages.push(page); return page; }, setActivePage: async () => {},
        } };
      } };
      export const Stagehand = { create: async ({browser}) => {
        if (browser.id === 1) throw new Error('initialization failed');
        return { close: async () => record('sdk-close-' + browser.id) };
      } };
    `);
    const requests = [
      ["start", { userDataDir: path.join(dir, "profile"), persistAuth: false }],
      ["ping", {}],
      ["start", { userDataDir: path.join(dir, "profile"), persistAuth: false }],
      ["evaluate", { expression: "empty" }],
      ["open", { url: "https://example.test" }],
      ["evaluate", { expression: "disconnect" }],
      ["status", {}],
      ["ping", {}],
      ["start", { userDataDir: path.join(dir, "profile"), persistAuth: false }],
      ["status", {}],
      ["stop", {}],
    ].map(([method, params], id) => ({ id, method, params }));
    const events = path.join(dir, "events");
    const result = spawnSync(process.execPath, [path.join(dir, "cli.mjs")], {
      env: { ...process.env, WISE_TEST_EVENTS: events },
      input: requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
      encoding: "utf8", timeout: 5000,
    });
    expect(result.status).toBe(0);
    const replies = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(replies).toHaveLength(requests.length);
    expect(replies[0]).toMatchObject({ ok: false, error: "浏览器启动失败：initialization failed" });
    expect(replies[1].result.hasSession).toBe(false);
    expect(replies[2].ok).toBe(true);
    expect(replies[4].ok).toBe(true); // open creates a page after all tabs close
    expect(replies[6].result).toMatchObject({ running: false, pageCount: 0 });
    expect(replies[6].result.error).toContain("RPC client is closed");
    expect(replies[6].result.auth.running).toBe(false);
    expect(replies[7].result.hasSession).toBe(false);
    expect(replies[8].ok).toBe(true);
    expect(replies[9].result).toMatchObject({ running: true, pageCount: 1, title: "fixture" });
    expect(replies[10].result.stopped).toBe(true);
    expect((await readFile(events, "utf8")).trim().split("\n")).toEqual([
      "browser-close-1", "sdk-close-2", "browser-close-2", "sdk-close-3", "browser-close-3",
    ]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
