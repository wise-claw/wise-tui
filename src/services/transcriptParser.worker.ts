import { sessionMessagesFromJsonlLines } from "../utils/sessionMessagesMemory";
import type { ParseRequest, ParseResponse } from "./transcriptParser";

self.onmessage = ({ data: { id, lines, options } }: MessageEvent<ParseRequest>) => {
  self.postMessage({ id, result: sessionMessagesFromJsonlLines(lines, options) } satisfies ParseResponse);
};
