import assert from "node:assert/strict";
import { join } from "node:path";

export const cli = join(process.env.HOME, ".wise/bin/wise");

export async function webResult(...args) {
  const proc = Bun.spawn([cli, "web", ...args], {
    env: { ...process.env, WISE_WEB_FORMAT:"json" }, stdout:"pipe", stderr:"inherit",
  });
  const output = await new Response(proc.stdout).text();
  const exit = await proc.exited;
  assert.ok(output.trim(), `Wise web ${args[0]} returned no data (exit ${exit})`);
  const result = JSON.parse(output);
  assert.equal(exit, 0, JSON.stringify(result));
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

export async function web(...args) {
  const data = await webResult(...args);
  assert.ok(data.ok !== false, JSON.stringify(data));
  return data;
}

// Keep the wire protocol in the test path. Never read bridge files or make
// direct HTTP calls here: the installed Wise CLI owns the connection.
export function webStream(mode = "stream") {
  const proc = Bun.spawn([cli, "web", mode], { stdin:"pipe", stdout:"pipe", stderr:"inherit" });
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "", seq = 0;
  async function receive() {
    while (!buffered.includes("\n")) {
      const { value, done } = await reader.read();
      assert.ok(!done, "Wise exited before replying");
      buffered += value;
    }
    const pos = buffered.indexOf("\n");
    const result = JSON.parse(buffered.slice(0, pos));
    buffered = buffered.slice(pos + 1);
    return result;
  }
  async function send(...requests) {
    proc.stdin.write(requests.map(x => JSON.stringify(x) + "\n").join(""));
    await proc.stdin.flush();
  }
  return {
    receive, send,
    async call(action, args) {
      const id = ++seq;
      await send({ id, action, args });
      const result = await receive();
      assert.equal(result.id, id);
      assert.ok(result.ok, JSON.stringify(result));
      return result.data;
    },
    async close(expected = 0) {
      proc.stdin.end();
      assert.equal(await proc.exited, expected);
      assert.equal(buffered, "");
      assert.equal((await reader.read()).done, true);
    },
  };
}
