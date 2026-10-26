import { mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import path from "node:path";

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

/** Lifetime lock shared by daemon and stdio processes, including profile ownership. */
export async function acquireProcessLock(directory) {
  await mkdir(path.dirname(directory), { recursive: true });
  const ownerFile = path.join(directory, "owner.json");
  const owner = JSON.stringify({ pid: process.pid, token: `${process.pid}-${Math.random()}` });
  const stale = async () => {
    try { return !isProcessAlive(JSON.parse(await readFile(ownerFile, "utf8")).pid); }
    catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      // A process may still be writing its owner file after mkdir.
      try { return Date.now() - (await stat(directory)).mtimeMs > 30_000; }
      catch (missing) { if (missing.code === "ENOENT") return false; throw missing; }
    }
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!await stale()) throw new Error(`浏览器运行资源正被其他进程使用：${directory}`);
      // Only one stale-owner reaper can enter this directory. Recheck after
      // acquiring it: another contender may already have replaced the lock.
      const reap = path.join(directory, "reap");
      try { await mkdir(reap); }
      catch (busy) {
        if (["ENOENT", "EEXIST"].includes(busy.code)) continue;
        throw busy;
      }
      try { if (await stale()) await rm(directory, { recursive: true, force: true }); }
      finally { await rm(reap, { recursive: true, force: true }); }
      continue;
    }
    try { await writeFile(ownerFile, owner, { mode: 0o600 }); }
    catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
    return async () => {
      try {
        if (await readFile(ownerFile, "utf8") === owner) await rm(directory, { recursive: true, force: true });
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    };
  }
  throw new Error(`浏览器启动资源正在恢复，请稍后重试：${directory}`);
}

/** One request per socket. A disconnect is terminal; actions are never retried. */
export function requestSocket(socket, request, timeoutMs = 180_000) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let bytes = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
      socket.destroy();
      error ? reject(error) : resolve(result);
    };
    const onError = (error) => finish(error);
    const onEnd = () => finish(new Error("浏览器连接在返回结果前断开；操作可能已执行，请先检查页面状态"));
    const onData = (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 8 * 1024 * 1024) return finish(new Error("浏览器响应超过 8 MiB，请缩小提取范围或将结果保存为文件"));
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, end));
        if (!reply || reply.id !== request.id || typeof reply.ok !== "boolean") throw new Error("浏览器返回了无效的 RPC 响应");
        if (reply.ok) finish(null, reply.result);
        else finish(new Error(reply.error || "浏览器命令失败"));
      } catch (error) { finish(error); }
    };
    const timer = setTimeout(() => finish(new Error("浏览器命令超时；操作可能仍在执行，请检查状态后再操作")), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onEnd);
    try { socket.write(`${JSON.stringify(request)}\n`); }
    catch (error) { finish(error); }
  });
}
