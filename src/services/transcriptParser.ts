import { sessionMessagesFromJsonlLines } from "../utils/sessionMessagesMemory";

type ParseArgs = Parameters<typeof sessionMessagesFromJsonlLines>;
type ParseResult = ReturnType<typeof sessionMessagesFromJsonlLines>;
export type ParseRequest = { id: number; lines: ParseArgs[0]; options: ParseArgs[1] };
export type ParseResponse = { id: number; result: ParseResult };

let worker: Worker | undefined;
let unavailable = false;
let sequence = 0;
const pending = new Map<number, (result?: ParseResult) => void>();

function getParser(): Worker | undefined {
  if (unavailable || typeof window === "undefined" || typeof Worker === "undefined") return;
  if (worker) return worker;
  try {
    const parser = new Worker(new URL("./transcriptParser.worker.ts", import.meta.url), { type: "module" });
    parser.onmessage = ({ data }: MessageEvent<ParseResponse>) => {
      const resolve = pending.get(data.id);
      pending.delete(data.id);
      resolve?.(data.result);
    };
    // 部分 WebView 禁止 module worker。释放所有并发请求，让各自的调用方用同一解析器回退。
    parser.onerror = parser.onmessageerror = () => {
      parser.terminate();
      unavailable = true;
      worker = undefined;
      for (const resolve of pending.values()) resolve();
      pending.clear();
    };
    worker = parser;
    return worker;
  } catch {
    unavailable = true;
    return;
  }
}

/** 多个会话共用一个解析线程，避免同时恢复长历史时阻塞输入和切换。 */
export async function parseDiskTranscript(...[lines, options]: ParseArgs): Promise<ParseResult> {
  const parser = lines.length ? getParser() : undefined;
  if (parser) {
    const result = await new Promise<ParseResult | undefined>((resolve) => {
      const id = ++sequence;
      pending.set(id, resolve);
      try {
        parser.postMessage({ id, lines, options } satisfies ParseRequest);
      } catch {
        pending.delete(id);
        resolve(undefined);
      }
    });
    if (result) return result;
  }
  return sessionMessagesFromJsonlLines(lines, options);
}
