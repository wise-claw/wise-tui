import { expect, test } from "bun:test";
import { sessionMessagesFromJsonlLines } from "../utils/sessionMessagesMemory";
import { parseDiskTranscript, type ParseRequest, type ParseResponse } from "./transcriptParser";

function linesFor(text: string) {
  return [JSON.stringify({ type: "user", timestamp: 1000, message: { role: "user", content: text } })];
}

test("worker parses history with the same filtering and limits as the inline parser", async () => {
  const worker = new Worker(new URL("./transcriptParser.worker.ts", import.meta.url), { type: "module" });
  const lines = [...linesFor("first"), ...linesFor("second")];
  const options = { tailRequestLines: 2, memoryMax: 1 };
  try {
    const response = await new Promise<ParseResponse>((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = reject;
      worker.postMessage({ id: 7, lines, options } satisfies ParseRequest);
    });
    expect(response).toEqual({ id: 7, result: sessionMessagesFromJsonlLines(lines, options) });
    expect(response.result.messages.map((message) => message.content)).toEqual(["second"]);
    expect(response.result.diskTranscriptPartial).toBe(true);
  } finally {
    worker.terminate();
  }
});

test("out-of-order responses stay with their own session and worker failure releases pending loads", async () => {
  const saved = { window: globalThis.window, Worker: globalThis.Worker };
  const requests: ParseRequest[] = [];
  let parser!: TestWorker;
  class TestWorker {
    onmessage!: (event: { data: ParseResponse }) => void;
    onerror!: () => void;
    constructor() { parser = this; }
    postMessage(request: ParseRequest) { requests.push(request); }
    terminate() {}
  }
  Object.assign(globalThis, { window: {}, Worker: TestWorker });
  try {
    const parse = (text: string) => parseDiskTranscript(linesFor(text), { tailRequestLines: 10 });
    const first = parse("first");
    const second = parse("second");
    expect(requests).toHaveLength(2);
    for (const { id, lines, options } of requests.reverse()) {
      parser.onmessage({ data: { id, result: sessionMessagesFromJsonlLines(lines, options) } });
    }
    expect((await first).messages[0]?.content).toBe("first");
    expect((await second).messages[0]?.content).toBe("second");
    const pending = [parse("a"), parse("b")];
    parser.onerror();
    expect((await Promise.all(pending)).map((value) => value.messages[0]?.content)).toEqual(["a", "b"]);
    expect((await parse("fallback")).messages[0]?.content).toBe("fallback");
    expect(requests).toHaveLength(4);
  } finally {
    Object.assign(globalThis, saved);
  }
});
