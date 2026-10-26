import { describe, expect, test } from "bun:test";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { requestSocket, acquireProcessLock } from "../../stagehand-cli/ipc.mjs";

async function peer(handler: (socket: net.Socket) => void, check: (socket: net.Socket) => Promise<void>) {
  const connections = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => {});
    socket.once("data", () => handler(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const socket = net.connect(port, "127.0.0.1");
  try { await check(socket); }
  finally {
    socket.destroy();
    for (const client of connections) client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const request = { id: 7, method: "get", params: { field: "title" } };

describe("browser daemon RPC", () => {
  test("only one concurrent process-lock owner enters and dead owners are recovered", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wise-lock-"));
    const lock = path.join(dir, "owner.lock");
    try {
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => acquireProcessLock(lock)));
      const winners = results.filter((result) => result.status === "fulfilled");
      expect(winners.length).toBe(1);
      await (winners[0] as PromiseFulfilledResult<() => Promise<void>>).value();
      await mkdir(lock);
      await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 2147483647 }));
      const release = await acquireProcessLock(lock);
      expect(JSON.parse(await readFile(path.join(lock, "owner.json"), "utf8")).pid).toBe(process.pid);
      await release();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === "win32")("concurrent daemons preserve one endpoint and recover a stale socket", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wise-start-"));
    const endpoint = path.join(dir, "rpc.sock");
    const cli = path.join(import.meta.dir, "../../stagehand-cli/cli.mjs");
    const env = { ...process.env, WISE_BROWSE_SOCK: endpoint };
    const children: ReturnType<typeof spawn>[] = [];
    const launch = () => {
      const child = spawn(process.execPath, [cli, "--daemon"], { env, stdio: "ignore" });
      children.push(child);
      return child;
    };
    const connect = () => new Promise<net.Socket>((resolve, reject) => {
      const socket = net.connect(endpoint);
      socket.once("connect", () => resolve(socket));
      socket.once("error", reject);
    });
    try {
      const owner = launch();
      let initial: net.Socket | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try { initial = await connect(); break; }
        catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
      }
      expect(initial).toBeDefined();
      expect(await requestSocket(initial!, { id: 1, method: "ping" }, 1000)).toEqual({ pong: true, hasSession: false });
      const peers = Array.from({ length: 5 }, launch);
      await Promise.all(peers.map((child) => new Promise((resolve) => child.once("close", resolve))));
      expect(await readFile(`${endpoint}.pid`, "utf8")).toBe(`${owner.pid}\n`);
      expect(await requestSocket(await connect(), { id: 2, method: "ping" }, 1000)).toEqual({ pong: true, hasSession: false });
      const exited = new Promise((resolve) => owner.once("close", resolve));
      owner.kill("SIGKILL"); // leaves both socket and lifetime lock behind
      await exited;
      const replacement = launch();
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await readFile(`${endpoint}.pid`, "utf8")).trim() === String(replacement.pid)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await requestSocket(await connect(), { id: 3, method: "ping" }, 1000)).toEqual({ pong: true, hasSession: false });
      expect((await readFile(`${endpoint}.pid`, "utf8")).trim()).toBe(String(replacement.pid));
    } finally {
      for (const child of children) if (child.exitCode == null && child.signalCode == null) {
        const closed = new Promise((resolve) => child.once("close", resolve));
        child.kill("SIGTERM");
        await closed;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("assembles chunked replies and closes the request connection", async () => {
    await peer((socket) => {
      socket.write('{"id":7,"ok":true,');
      setTimeout(() => socket.end('"result":"页面标题"}\n'), 5);
    }, async (socket) => {
      expect(await requestSocket(socket, request, 1000)).toBe("页面标题");
      expect(socket.destroyed).toBe(true);
    });
  });

  test("fails immediately if the daemon exits before replying", async () => {
    await peer((socket) => socket.end(), async (socket) => {
      const start = Date.now();
      await expect(requestSocket(socket, request, 3000)).rejects.toThrow("可能已执行");
      expect(Date.now() - start).toBeLessThan(1000);
    });
  });

  test("reports malformed and mismatched responses instead of accepting them", async () => {
    for (const reply of ['not JSON\n', '{"id":1,"ok":true,"result":"wrong request"}\n', '{"id":7,"result":"missing status"}\n']) {
      await peer((socket) => socket.end(reply), async (socket) => {
        await expect(requestSocket(socket, request, 1000)).rejects.toThrow();
      });
    }
  });

  test("bounds stalled replies and never retries an uncertain action", async () => {
    let calls = 0;
    await peer(() => { calls += 1; }, async (socket) => {
      await expect(requestSocket(socket, request, 20)).rejects.toThrow("可能仍在执行");
      expect(socket.destroyed).toBe(true);
      expect(calls).toBe(1);
    });
  });

  test("bounds responses without a newline", async () => {
    await peer((socket) => socket.write("x".repeat(8 * 1024 * 1024 + 1)), async (socket) => {
      await expect(requestSocket(socket, request, 1000)).rejects.toThrow("8 MiB");
    });
  });

  test.skipIf(process.platform === "win32")("a disconnected client does not terminate the shared daemon", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wise-ipc-"));
    const endpoint = path.join(dir, "rpc.sock");
    const child = spawn(process.execPath, [path.join(import.meta.dir, "../../stagehand-cli/cli.mjs"), "--daemon"], {
      env: { ...process.env, WISE_BROWSE_SOCK: endpoint }, stdio: "ignore",
    });
    const connect = () => new Promise<net.Socket>((resolve, reject) => {
      const socket = net.connect(endpoint);
      socket.once("connect", () => resolve(socket));
      socket.once("error", reject);
    });
    try {
      let socket: net.Socket | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        try { socket = await connect(); break; }
        catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
      }
      expect(socket).toBeDefined();
      socket!.write(JSON.stringify({ id: 1, method: "waitTimeout", params: { ms: 80 } }) + "\n");
      await new Promise((resolve) => setTimeout(resolve, 20));
      socket!.destroy();
      const health = await requestSocket(await connect(), { id: 2, method: "ping" }, 1000);
      expect(health).toEqual({ pong: true, hasSession: false });
      expect(child.exitCode).toBe(null);
      const targeted = spawnSync(process.execPath, [path.join(import.meta.dir, "../../stagehand-cli/cli.mjs"), "get", "title", "--tab", "old-page"], {
        env: { ...process.env, WISE_BROWSE_SOCK: endpoint }, encoding: "utf8", timeout: 5000,
      });
      expect(targeted.status).toBe(1);
      expect(targeted.stderr).toContain("浏览器未运行");
      expect(await requestSocket(await connect(), { id: 3, method: "ping" }, 1000)).toEqual({ pong: true, hasSession: false });
    } finally {
      if (child.exitCode == null) {
        const closed = new Promise((resolve) => child.once("close", resolve));
        child.kill("SIGTERM");
        await closed;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
