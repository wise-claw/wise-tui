import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe.skipIf(process.platform === "win32")("wise web shell transport", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "wise-web-cli-"));
    const source = readFileSync(join(import.meta.dir, "../../src-tauri/src/collaboration/collab_cli.sh"), "utf8");
    writeFileSync(join(dir, "cli"), source.replace("@DIR@", dir));
    writeFileSync(join(dir, "bridge.json"), '{"port":12345}\n');
    writeFileSync(join(dir, "management.json"), '{"secret":"test"}\n');
    // Capture the actual argument bytes without making requests or touching a live browser.
    writeFileSync(join(dir, "curl"), `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = '@-' ]; then cat; printf '\\0'; else printf '%s\\0' "$arg"; fi
done
`, { mode: 0o755 });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function send(...args: string[]) {
    const argv = execFileSync("/bin/sh", ["cli", "--web", ...args], {
      cwd: dir,
      env: { PATH: dir + ":/usr/bin:/bin" },
      encoding: "utf8",
    }).split("\0");
    return { json: argv.includes("Accept: application/json"), body: JSON.parse(argv[argv.indexOf("--data-binary") + 1]) };
  }

  test("compact bridge files without a final LF require no helper process", () => {
    // Rust writes exactly these bytes. With only our curl stub on PATH,
    // invoking sed to recover a discarded read would fail.
    writeFileSync(join(dir, "bridge.json"), '{"pid":99,"port":12345,"startedAt":123}');
    writeFileSync(join(dir, "management.json"), '{"secret":"test"}');
    try {
      const argv = execFileSync("/bin/sh", ["cli", "--web", "tabs"], {
        cwd: dir, env: { PATH: dir }, encoding: "utf8",
      }).split("\0");
      expect(argv).toContain("http://127.0.0.1:12345/v1/manage/web.tabs");
      expect(argv).toContain("X-Wise-Management-Secret: test");
      expect(argv.slice(0,3)).toEqual(["-q","--noproxy","*"]);
    } finally {
      writeFileSync(join(dir, "bridge.json"), '{"port":12345}\n');
      writeFileSync(join(dir, "management.json"), '{"secret":"test"}\n');
    }
  });

  test("open passes navigation milestones separately from the URL", () => {
    const url = "https://example.test/?a=1&b=2";
    expect(send("open", url, "--wait-until", "domcontentloaded", "--snapshot").body)
      .toEqual({ url, waitUntil: "domcontentloaded", snapshot: true });
    expect(send("open", "--wait-until=load", url, "--tab", "preview-2", "--timeout", "950").body)
      .toEqual({ url, waitUntil: "load", tab: "preview-2", timeoutMs: 950 });
  });

  test("single refs and CSS selectors never read a payload file", () => {
    expect(send("click", "#go", "--wait", "140", "--timeout", "1200", "--snapshot").body)
      .toEqual({ target: "#go", waitMs: 140, timeoutMs: 1200, snapshot: true });
    expect(send("click", "@e12", "--focus-only", "--no-wait").body).toEqual({
      target: "@e12", focusOnly: true, noWait: true,
    });
    writeFileSync(join(dir, "e12"), '{"target":"wrong"}');
    for (const target of ["@e12", "@E7", '[data-testid="保存"]']) {
      expect(send("click", target).body).toEqual({ target });
    }
    writeFileSync(join(dir, "e12.json"), '{"target":"#ok"}');
    expect(send("click", "@e12.json").body).toEqual({ target: "#ok" });
    expect(send("batch", '[{"click":"@e1"}]').body).toEqual([{ click: "@e1" }]);
  });

  test("rejects malformed row indices before transport", () => {
    for (const index of ["", "0", "-2", "01", "2.5", '1,"amount":20']) {
      expect(() => send("scroll", "--container", "#grid", "--index", index)).toThrow();
      expect(() => send("scroll", "--container", "#grid", "--index=1", "--column", index)).toThrow();
    }
  });

  test("preserves quoted, multiline and trailing whitespace exactly", () => {
    const value = '汉字 "a" \\n\nline\t2\r\n\n';
    expect(send("fill", "@e2", value, "--json")).toEqual({ json: true, body: { target: "@e2", value } });
    expect(send("paste", "--target", "#field", value).body).toEqual({ target: "#field", text: value });
  });

  test("form submission preserves the selected target", () => {
    const fields = { 昵称: "Wise" };
    expect(send("fill-form", JSON.stringify(fields), "--submit").body).toEqual({ fields, submit: true });
    expect(send("fill-form", JSON.stringify(fields), "--submit-target", "@e5").body).toEqual({ fields, submit: "@e5" });
    expect(send("fill-form", JSON.stringify(fields), "--submit-target=#save").body).toEqual({ fields, submit: "#save" });
    expect(send("fill-form", JSON.stringify(fields), "--wait", "900").body).toEqual({ fields, waitMs: 900 });
  });

  test("page guards are distinct from element refs and cannot be overwritten", () => {
    const ifPage="14:ab.cd.ef/0/0/1";
    for (const action of ["click","fill","type","select","press","key","hover","scroll","paste","upload","drag","highlight","wait"]) {
      expect(send(action, "@e123", "--if-page", ifPage).body.ifPage).toBe(ifPage);
    }
    expect(send("batch", '[{"click":"#save"}]', "--if-page="+ifPage).body)
      .toEqual({steps:[{click:"#save"}],ifPage});
    expect(send("fill-form", '{"a":"b"}', "--if-page", ifPage).body).toEqual({fields:{a:"b"},ifPage});
    expect(()=>send("click","button","--if-page=")).toThrow();
    expect(()=>send("fill","input","txt","--if-page",ifPage,"--if-page="+ifPage)).toThrow();
  });

  test("keeps the single-use wait guard separate from page guards and input values", () => {
    const ifPage = "2:a.b.c/1/2/3", ifWait = ifPage + ":w" + "ab".repeat(16);
    for (const action of ["click","fill","type","select","press","key","hover","paste"]) {
      expect(send(action, "@e9", "--if-wait", ifWait, "--if-page="+ifPage).body)
        .toMatchObject({ ifWait, ifPage });
    }
    expect(send("batch", '[{"click":"#save"}]', "--if-wait="+ifWait).body)
      .toEqual({ steps:[{click:"#save"}], ifWait });
    expect(()=>send("click","#save","--if-wait=")).toThrow();
    expect(()=>send("click","#save","--if-wait",ifWait,"--if-wait="+ifWait)).toThrow();
  });

  test("preserves explicit option modes, empty values and native multi-select arrays", () => {
    expect(send("select", "@e2", "1", "--by", "index").body).toEqual({target:"@e2", value:"1", by:"index"});
    expect(send("select", "#city", "", "--by=value").body).toEqual({target:"#city", value:"", by:"value"});
    expect(send("select", "#city", "--values", '["上海","北京"]', "--by", "label").body)
      .toEqual({target:"#city", value:["上海","北京"], by:"label"});
    expect(send("select", "#city", "--values", "[]").body).toEqual({target:"#city", value:[]});
    expect(send("fill", "#notes", "--by").body).toEqual({target:"#notes", value:"--by"});
  });

  test("scoped actions preserve selectors, values and explicit first-match behavior", () => {
    const within = '[data-row-key="记录 B"]';
    expect(send("click", "role=button:编辑", "--within", "row=张三", "--also", "订单 42").body)
      .toEqual({target:"role=button:编辑",within:"row=张三",also:"订单 42"});
    expect(send("wait", "role=button:保存", "--within=row=张三", "--also", "杭州", "--actionable").body)
      .toEqual({target:"role=button:保存",within:"row=张三",also:"杭州",state:"actionable"});
    expect(send("wait", "--text", "处理中", "--within", "item=张三", "--hidden").body)
      .toEqual({text:"处理中",within:"item=张三",state:"hidden"});
    expect(()=>send("wait","button","--actionable","--hidden")).toThrow();
    expect(()=>send("wait","button","--within=")).toThrow();
    expect(send("snapshot", "--within=item=张三", "--also=杭州").body)
      .toEqual({within:"item=张三",also:"杭州"});
    expect(send("press", "End", "--target", "input", "--within=row=张三", "--also=杭州").body)
      .toEqual({key:"End",target:"input",within:"row=张三",also:"杭州"});
    expect(send("paste", " 内容 ", "--target", "input", "--within=row=张三", "--also", "杭州").body)
      .toEqual({text:" 内容 ",target:"input",within:"row=张三",also:"杭州"});
    expect(() => send("click", "button", "--within=row=张三", "--within", "row=李四")).toThrow();
    expect(() => send("find", "编辑", "--within=row=张三", "--also=")).toThrow();
    for (const action of ["click", "hover", "scroll", "wait"]) {
      expect(send(action, "role=button:编辑", "--within", within, "--strict").body)
        .toEqual({ target: "role=button:编辑", within, strict: true });
    }
    for (const action of ["fill", "type", "select"]) {
      expect(send(action, "--within=@e2", "input", "输入内容", "--first").body)
        .toEqual({ target: "input", value: "输入内容", within: "@e2", strict: false });
    }
  });

  test("parses output and motion flags separately from page content", () => {
    expect(send("eval", 'document.querySelector("p")', "--json")).toEqual({
      json: true, body: { script: 'document.querySelector("p")' },
    });
    expect(send("find", "按钮", "--json").body).toEqual({ query: "按钮" });
    expect(send("find", "编辑", "--role", "button", "--context").body)
      .toEqual({ query: "编辑", role: "button", context: true });
    expect(send("inspect", "--within", "row=订单 42").body).toEqual({ within: "row=订单 42" });
    expect(send("snapshot", "--within=css=.card >> text=张三", "--diff").body)
      .toEqual({ within: "css=.card >> text=张三", diff: true });
    expect(send("find", "保存", "--role", "button", "--within", "#a", "--viewport").body)
      .toEqual({ query:"保存", role:"button", within:"#a", viewport:true });
    expect(send("find", "--within=@e123", "-v", "姓名").body)
      .toEqual({ query:"姓名", within:"@e123", viewport:true });
    expect(send("scroll", "down", "400", "--smooth").body).toEqual({ direction: "down", amount: 400, smooth: true });
    expect(send("scroll", "--container", "#orders", "--index", "9876").body).toEqual({ container: "#orders", index: 9876 });
    expect(send("scroll", "--index=42", "-c", "#list", "--snapshot").body).toEqual({ container: "#list", index: 42, snapshot: true });
    expect(send("scroll", "--index=42", "-c", "#grid", "--column", "12").body).toEqual({ container: "#grid", index: 42, column: 12 });
    expect(send("scroll", "--column=12", "--index", "42", "-c", "#grid").body).toEqual({ container: "#grid", index: 42, column: 12 });
    expect(send("scroll", "right", "320", "--within=#list", "--container", ".row", "--first", "--smooth").body)
      .toEqual({ direction:"right", amount:320, within:"#list", container:".row", strict:false, smooth:true });
    expect(send("drag", "@e2", "@e5", "--steps", "14", "--duration", "180", "--snapshot", "--json")).toEqual({
      json: true, body: { from: "@e2", to: "@e5", steps: 14, durationMs: 180, snapshot: true },
    });
    expect(send("drag", "@e1", "@e2", "--steps", "8", "--smooth").body).toEqual({
      from: "@e1", to: "@e2", steps: 8, smooth: true,
    });
    expect(send("drag", "#handle", "--pointer", "--dx", "-20.5", "--dy", "8").body)
      .toEqual({from:"#handle",mode:"pointer",dx:-20.5,dy:8});
    expect(send("drag", "@e1", "@e3", "--after").body)
      .toEqual({from:"@e1",to:"@e3",placement:"after"});
    expect(send("drag", "@e1", "@e3", "--right", "--aim-only").body)
      .toEqual({from:"@e1",to:"@e3",placement:"right",aimOnly:true});
    expect(() => send("drag", "#handle", "--dx", "1.2.3")).toThrow();
    expect(send("click", "@e1", "--no-wait").body).toEqual({ target: "@e1", noWait: true });
  });
});
