// Installed beside wise-collab. One browser session, one outstanding POST.
// Do not reconnect to a different Wise instance or replay a write after a lost reply.
import { readFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { once } from "node:events";

const mcp = process.argv[2] === "mcp";
const maxBytes = 2 * 1024 * 1024; // bridge.rs MAX_BODY_BYTES
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validId = id => typeof id === "string" || Number.isSafeInteger(id);

function endpoint() {
  const read = name => JSON.parse(readFileSync(new URL("../" + name, import.meta.url), "utf8"));
  const { port } = read("bridge.json");
  const { secret } = read("management.json");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !secret || typeof secret !== "string") throw Error();
  return { port, secret };
}

function post({ port, secret }, path, body) {
  let timer;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1", port, path, agent, method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        "X-Wise-Management-Secret": secret,
      },
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!isObject(reply) || (mcp ? reply.jsonrpc !== "2.0" : typeof reply.ok !== "boolean")) throw Error();
          if (res.statusCode !== 200 && (mcp || reply.ok || res.statusCode < 400)) throw Error();
          resolve(reply);
        } catch { reject(Error()); }
      });
    });
    req.on("error", reject);
    timer = setTimeout(() => {
      reject(Error());
      req.destroy();
    }, 120000);
    req.end(body);
  }).finally(() => clearTimeout(timer));
}

// Limit bytes before parsing, including inputs without a final LF. Decode
// once per line so fragmented Chinese text and emoji stay intact.
async function* lines() {
  const decode = new TextDecoder("utf-8", { fatal: true });
  let parts = [], length = 0;
  for await (const chunk of process.stdin) {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      length += part.length;
      if (length > maxBytes) throw Error();
      parts.push(part);
      if (end < 0) break;
      yield decode.decode(Buffer.concat(parts, length));
      parts = [];
      length = 0;
      start = end + 1;
    }
  }
  if (length) yield decode.decode(Buffer.concat(parts, length));
}

async function send(result) {
  if (!process.stdout.write(JSON.stringify(result) + "\n")) await once(process.stdout, "drain");
}

// An unqualified operation must still match the last observation, even if
// another tab became active in between. Explicit tabs have separate histories.
const guardedActions = new Set(["click","fill","type","fill-form","fillform","select","press",
  "key","hover","scroll","drag","highlight","upload","paste","batch","wait"]);
const observations = new Map();
const waitActions = ["click","fill","type","select","hover","paste","press","key"];
let latest, previousWait;

function tabLabel(action, args) {
  const tab = [args.tab, action === "highlight" ? undefined : args.label, args.tabId]
    .find(v => typeof v === "string" && v.trim())?.trim();
  return !tab || tab.startsWith("web-preview-") ? tab : "web-preview-" + tab;
}

// Match only the adjacent command. The host normalizes and independently
// validates the actual step, even for object and scalar batch shorthands.
function followsWait(wait, action, args, tab) {
  if (action === "batch") {
    const step = args.steps?.[0];
    if (!isObject(step)) return false;
    action = typeof step.action === "string" ? step.action.trim().toLowerCase()
      : waitActions.find(name => Object.hasOwn(step, name));
    const value = step[action];
    args = step.action != null ? step : isObject(value) ? { ...value, ...step }
      : ["press","key","paste"].includes(action) ? step : { target:value, ...step };
    tab = tabLabel(action, args) ?? tab;
  }
  return waitActions.includes(action) && !Object.hasOwn(args, "ifWait") && !!args.target &&
    (!tab || wait.label === tab) && wait.within === args.within && wait.also === args.also &&
    (!wait.target || wait.target === args.target);
}

function streamArgs({ action, args = {} }) {
  const wait = previousWait;
  previousWait = undefined;
  if (!guardedActions.has(action)) return args;
  // Standalone navigation waits may intentionally observe the destination.
  // A predicate must never run there under the source page's observation.
  if (action === "wait" && !args.fn && !args.condition && !args.target && !args.text &&
      args.ms == null && (args.url || args.load || args.idle || args.networkIdle)) return args;
  const tab = tabLabel(action, args);
  if (wait && !Object.hasOwn(args, "ifWait") && followsWait(wait, action, args, tab)) {
    args = { ...args, ifWait:wait.token };
  }
  if (Object.hasOwn(args, "ifPage")) return args;
  const token = tab ? observations.get(tab) : latest;
  return token ? { ...args, ifPage: token } : args;
}

function rememberPage(action, data, args) {
  if (action === "batch" && Array.isArray(data?.steps)) {
    for (const step of data.steps) if (step.ok) rememberPage(step.action, step.data);
  }
  if (!data?.label) return;
  if (action === "wait" && args && typeof data.waitToken === "string" && data.waitToken) {
    previousWait = { label:data.label, token:data.waitToken, within:args.within, also:args.also,
      target:args.state === "hidden" || args.negate === true ? undefined : args.target };
  }
  if (action === "close") {
    observations.delete(data.label);
    return;
  }
  const token = data.snapshot?.pageToken ?? data.cards?.pageToken ??
    (["find","locate","snapshot","inspect","extract"].includes(action) ? data.pageToken : null);
  if (typeof token === "string" && token) {
    latest = token;
    observations.set(data.label, token);
  }
}

async function run() {
  if (!mcp && process.argv.length !== 3) {
    console.error("wise web stream 请将 tab 等参数放在每行的 args 对象中");
    return 2;
  }
  const bridge = endpoint();
  for await (const line of lines()) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { /* invalid input, never send */ }
    const id = validId(msg?.id) ? msg.id : null;
    if (mcp && msg?.jsonrpc === "2.0" && typeof msg.method === "string" && !Object.hasOwn(msg, "id")) {
      // Notifications do not receive a reply. The local MCP bridge is stateless.
      continue;
    }
    const valid = mcp
      ? msg?.jsonrpc === "2.0" && typeof msg.method === "string" && id !== null
      : id !== null && typeof msg.action === "string" && /^[a-z][a-z0-9-]*$/.test(msg.action) &&
        (msg.args === undefined || isObject(msg.args)) &&
        Object.keys(msg).every(key => ["id", "action", "args"].includes(key));
    if (!valid) {
      if (mcp) {
        await send({ jsonrpc: "2.0", id, error: { code: msg === undefined ? -32700 : -32600, message: "Invalid JSON-RPC request" } });
        continue;
      }
      await send({ id, ok: false, error: { code: "INVALID_PAYLOAD", message: "每行需要 id、action 和可选的 args 对象" } });
      return 2;
    }
    const path = mcp ? "/v1/mcp/web" : "/v1/manage/web." + msg.action;
    let reply;
    try {
      reply = await post(bridge, path, mcp ? line : JSON.stringify(streamArgs(msg)));
      if (mcp && reply.id !== id) throw Error();
    } catch {
      const message = "无法确认操作结果，已停止。请检查页面后再继续";
      await send(mcp ? { jsonrpc: "2.0", id, error: { code: -32000, message } }
        : { id, ok: false, error: { code: "UNKNOWN_OUTCOME", message } });
      return 3;
    }
    await send(mcp ? reply : { ...reply, id });
    // A batch can fail inside a successful HTTP response. Discard queued
    // actions on either failure. MCP clients manage their own recovery.
    if (!mcp && (!reply.ok || reply.data?.ok === false)) return 1;
    if (!mcp) rememberPage(msg.action, reply.data, msg.args);
  }
  return 0;
}

try {
  process.exitCode = await run();
} catch {
  console.error("Wise 浏览器通信中断，请检查服务和输入（每行最大 2 MiB）");
  process.exitCode = 3;
} finally {
  agent.destroy();
}
