import { useMemo, useState } from "react";
import { Button } from "antd";
import type { ClaudeLlmProxyRecord } from "../../services/claudeLlmProxy";
import { parseCapturedSse, parseLlmRequestBody } from "../../utils/llmProxyBodyAnalysis";
import { TraceContent } from "../ClaudeSessions/TraceContent";

export function LlmProxyBodyAnalysis({ record }: { record: ClaudeLlmProxyRecord }) {
  const request = useMemo(() => parseLlmRequestBody(record.requestBodyPreview), [record.requestBodyPreview]);
  const response = useMemo(() => parseLlmRequestBody(record.responseBodyPreview), [record.responseBodyPreview]);
  const stream = useMemo(() => parseCapturedSse(record.responseBodyPreview), [record.responseBodyPreview]);
  const [limit, setLimit] = useState(20);
  const requestFields = request ? ["system", "messages", "tools"].filter((key) => key in request) : [];
  if (!requestFields.length && !stream && !response) return null;
  return <section className="app-llm-proxy-analysis" aria-label="请求与响应解析">
    <div className="app-llm-proxy-analysis__head">内容解析 <span>基于已捕获的正文预览</span></div>
    {requestFields.length ? <details>
      <summary>请求内容 · {requestFields.map((key) => `${key === "system" ? "系统指令" : key === "messages" ? "消息" : "工具"}${Array.isArray(request![key]) ? ` ${request![key].length}` : ""}`).join(" · ")}</summary>
      <div className="app-llm-proxy-analysis__content">
        {requestFields.map((key) => <details key={key}><summary>{key === "system" ? "系统指令" : key === "messages" ? "消息" : "工具"}</summary><TraceContent value={request![key]} /></details>)}
      </div>
    </details> : null}
    {response ? <details><summary>响应内容 · 结构化字段</summary><div className="app-llm-proxy-analysis__content"><TraceContent value={response} /></div></details> : null}
    {stream ? <details>
      <summary>流式事件 · {stream.events.length} 条{stream.incomplete || record.responseTruncated ? " · 预览不完整" : ""}</summary>
      <div className="app-llm-proxy-analysis__content">
        <p>按捕获顺序展示完整事件帧；原始响应位于下方。</p>
        {stream.events.slice(0, limit).map((event, index) => <details key={index}><summary>{index + 1}. {event.type}</summary><TraceContent value={event.data} /></details>)}
        {stream.events.length > limit ? <Button size="small" onClick={() => setLimit((value) => value + 20)}>加载更多事件（{limit} / {stream.events.length}）</Button> : null}
      </div>
    </details> : null}
  </section>;
}
