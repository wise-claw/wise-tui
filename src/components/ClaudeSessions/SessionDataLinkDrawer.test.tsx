import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionLinkRecordItem } from "./SessionDataLinkDrawer";
import type { SessionLinkRecord } from "../../types/sessionLink";

const input: SessionLinkRecord = { id: "input-1", timestampMs: 100, layer: "model_input", kind: "model_input", turnIndex: 1, summary: "模型请求正文", observed: true, source: "llm_proxy", inputScope: "model_request", payload: { system: "system text", messages: [{ role: "user", content: "the question" }], tools: [{ name: "lookup" }], model: "test-model" } };

test("model input is visibly expanded with original request sections", () => {
  const html = renderToStaticMarkup(<SessionLinkRecordItem record={input} />);
  for (const text of ["模型输入", "系统提示与指令", "system text", "消息与输入内容", "the question", "工具定义", "lookup", "模型参数与其他字段", "test-model"]) expect(html).toContain(text);
});

test("visible user input clearly says complete model request was not captured", () => {
  const html = renderToStaticMarkup(<SessionLinkRecordItem record={{ ...input, inputScope: "visible_context", observed: false, payload: { userInput: "known input" } }} />);
  expect(html).toContain("未捕获完整模型请求");
  expect(html).toContain("known input");
});
