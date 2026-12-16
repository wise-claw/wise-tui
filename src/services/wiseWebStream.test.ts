import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("Wise persistent web transport", () => {
  const dir = mkdtempSync(join(tmpdir(), "wise-stream-"));
  const client = join(dir, "bin", "wise-web.mjs");
  const seen: { path: string; body: string; port?: number }[] = [];
  const server = createServer(async (req, res) => {
    if (req.headers["x-wise-management-secret"] !== "local-test") {
      res.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    seen.push({ path: req.url!, body, port: req.socket.remotePort });
    if (req.url === "/v1/manage/web.click") {
      req.socket.destroy(); // simulate a write that committed but lost its reply
      return;
    }
    if (req.url === "/v1/manage/web.get") {
      res.writeHead(307, { Location: "/v1/manage/web.click" }).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, data: JSON.parse(body) }));
  });
  beforeAll(async () => {
    mkdirSync(join(dir, "bin"));
    copyFileSync(join(import.meta.dir, "../../src-tauri/src/collaboration/wise-web.mjs"), client);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    writeFileSync(join(dir, "bridge.json"), JSON.stringify(server.address()));
    writeFileSync(join(dir, "management.json"), '{"secret":"local-test"}');
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const commands = (...actions: string[]) => actions.map((action, id) => JSON.stringify({ id, action })).join("\n");
  async function call(runtime: string, text: string) {
    seen.length = 0;
    const child = Bun.spawn([runtime, client, "stream"], {
      stdin: new Blob([text]), stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(stdout + stderr).not.toContain("local-test");
    return { exit, rows: stdout.trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) };
  }
  for (const runtime of ["node", "bun"]) {
    test(runtime + " preserves split UTF-8, CRLF, empty lines, order and the final unterminated line", async () => {
      const value = "测🐋试".repeat(14000) + "\r\n\t\\";
      const input = [{ id: "first", action: "fill", args: { value } }, { id: 0, action: "tabs" }];
      const { exit, rows } = await call(runtime, input.map(x => JSON.stringify(x)).join("\r\n\n"));
      expect(exit).toBe(0);
      expect(rows.map(r => r.id)).toEqual(["first", 0]);
      expect(rows[0].data.value).toBe(value);
      expect(seen.map(s => s.path)).toEqual(["/v1/manage/web.fill", "/v1/manage/web.tabs"]);
      expect(seen[0].port).toBeDefined();
      expect(seen[1].port).toBe(seen[0].port);
    });
    test(runtime + " guards page waits and preserves explicit navigation waits", async () => {
      const pageToken = "7:abc/0/0/0";
      const requests = [
        {target:"#name"}, {text:"就绪"}, {ms:0}, {fn:"true",url:"/next"}, {condition:"true",load:true},
        {url:"/next"}, {load:true}, {idle:true}, {networkIdle:true}, {url:"/next",ifPage:"explicit"},
      ];
      const input = [{id:0,action:"inspect",args:{label:"web-preview-1",pageToken}},
        ...requests.map((args,i)=>({id:i+1,action:"wait",args:{tab:"1",...args}}))];
      const {exit, rows} = await call(runtime,input.map(r=>JSON.stringify(r)).join("\n"));
      expect(exit).toBe(0);
      expect(rows.slice(1).map(r=>r.data.ifPage)).toEqual([
        pageToken,pageToken,pageToken,pageToken,pageToken,undefined,undefined,undefined,undefined,"explicit",
      ]);
    });
    test(runtime + " binds only the immediately following matching control or first batch step", async () => {
      const row = { within:"item=李", also:"杭州" }, target = "#name", label = "web-preview-1";
      const wait = { action:"wait", args:{ ...row,target,label,waitToken:"one" } };
      const fill = { action:"fill", args:{ ...row,target,tab:"1" } };
      const batch = (step:object) => ({action:"batch",args:{steps:[step]}});
      const input = [
        wait, fill, fill, wait, batch({fill:target,...row}), wait, batch({fill:{target,...row}}),
        wait, batch({action:"fill",...row,target}), wait, batch({fill:target,...row,tab:"2"}),
        wait, batch({fill:target,...row,also:"上海"}), wait, batch({fill:"#other",...row}),
        wait, {...fill,args:{...fill.args,ifWait:"explicit"}}, wait, {action:"tabs"}, fill,
        {action:"wait",args:{label,...row,text:"完成",waitToken:"two"}},fill,
        {action:"wait",args:{...wait.args,state:"hidden"}},batch({paste:"hi",target:"#other",...row}),
      ];
      const {exit,rows}=await call(runtime,input.map((item,id)=>JSON.stringify({id,...item})).join("\n"));
      expect(exit).toBe(0);
      expect(rows.map(r=>r.data.ifWait).filter(Boolean)).toEqual(["one","one","one","one","explicit","two","one"]);
    });
    test(runtime + " never replays a write or forwards credentials on a redirect", async () => {
      for (const action of ["click", "get"]) {
        const { exit, rows } = await call(runtime, commands("tabs", action, "fill"));
        expect(exit).toBe(3);
        expect(rows).toHaveLength(2);
        expect(rows[1].error.code).toBe("UNKNOWN_OUTCOME");
        expect(seen.map(s => s.path)).toEqual(["/v1/manage/web.tabs", "/v1/manage/web." + action]);
      }
    });
    test(runtime + " rejects invalid actions, misplaced parameters and oversized input before dispatch", async () => {
      for (const bad of [commands("../ui.open-web"), "bad", '{"id":1,"action":"click","tab":"wrong"}']) {
        const result = await call(runtime, bad + "\n" + commands("fill"));
        expect(result.exit).toBe(2);
        expect(seen).toHaveLength(0);
      }
      const large = await call(runtime, " ".repeat(2 * 1024 * 1024 + 1) + "\n" + commands("fill"));
      expect(large.exit).toBe(3);
      expect(seen).toHaveLength(0);
    });
  }
});
