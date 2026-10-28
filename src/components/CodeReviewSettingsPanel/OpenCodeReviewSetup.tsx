import { useCallback, useEffect, useState } from "react";
import { Alert, Button, Input, Select, Space, Typography, message } from "antd";
import {
  addOpenCodeReviewConfiguration, getOpenCodeReviewModelSources, getOpenCodeReviewStatus,
  type OpenCodeReviewModelSource, type OpenCodeReviewStatus,
} from "../../services/codeReview/openCodeReview";

const { Text } = Typography;

export function OpenCodeReviewSetup({ repositoryPath }: { repositoryPath: string }) {
  const [status, setStatus] = useState<OpenCodeReviewStatus | null>(null);
  const [sources, setSources] = useState<OpenCodeReviewModelSource[]>([]);
  const [sourceId, setSourceId] = useState("");
  const [protocol, setProtocol] = useState("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");

  const reload = useCallback(async () => {
    setLoading(true);
    const [runtime, available] = await Promise.allSettled([
      getOpenCodeReviewStatus(repositoryPath), getOpenCodeReviewModelSources(),
    ]);
    if (runtime.status === "fulfilled") setStatus(runtime.value);
    if (available.status === "fulfilled") {
      setSources(available.value);
      setSourceId(previous => previous === "manual" || available.value.some(source => source.id === previous)
        ? previous : available.value[0]?.id ?? "manual");
    }
    if (runtime.status === "rejected" || available.status === "rejected") {
      setError("读取 OCR 环境或模型配置失败，请重新检测后重试");
    }
    setLoading(false);
  }, [repositoryPath]);

  useEffect(() => { void reload(); }, [reload]);
  const manual = sourceId === "manual";
  const complete = Boolean(sourceId) && (!manual || [baseUrl, model, apiKey].every(value => value.trim()));
  const add = async () => {
    if (adding || !complete) return;
    setAdding(true); setError("");
    try {
      await addOpenCodeReviewConfiguration({ repositoryPath, ...(manual
        ? { manual: { protocol, baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey.trim() } }
        : { sourceId }) });
      setApiKey("");
      await reload();
      message.success("已为当前仓库添加 OCR 配置");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setAdding(false); }
  };

  return <div className="code-review-settings-panel__ocr-setup">
    <div className="code-review-settings-panel__runtime">
      <Text type={status?.installed && status.configured ? "success" : "secondary"}>
        {loading ? "正在检测 OCR…" : status?.configured
          ? `当前仓库已配置：${status.model ?? "OCR 模型"}${status.installed ? "" : "（CLI 尚未就绪）"}`
          : status?.installed ? "CLI 已安装，尚未为当前仓库添加配置" : "OCR 尚未就绪"}
      </Text>
      <Button size="small" loading={loading} disabled={adding} onClick={() => { setError(""); void reload(); }}>重新检测</Button>
    </div>
    {error ? <Alert type="error" showIcon title="OCR 配置未完成" description={error} /> : null}
    <Text type="secondary">选择 Wise 已有 API 模型后，一键安装所需 CLI 并添加当前仓库配置；也可手动填写接口。</Text>
    <Select aria-label="OCR 模型配置来源" loading={loading} disabled={adding || loading} value={sourceId || undefined}
      placeholder="选择已有模型配置" onChange={setSourceId} options={[
        ...sources.map(source => ({ value: source.id, label: `${source.label} · ${source.model}` })),
        { value: "manual", label: "手动填写接口" },
      ]} />
    {manual ? <>
      {sources.length === 0 ? <Text type="secondary">未找到可复用的 API 配置。订阅登录凭据不能直接用作 OCR API Key，请填写可用接口。</Text> : null}
      <Select aria-label="OCR 接口协议" disabled={adding} value={protocol} onChange={setProtocol} options={[
        { value: "openai", label: "OpenAI 兼容（Chat Completions）" },
        { value: "openai-responses", label: "OpenAI Responses" },
        { value: "anthropic", label: "Anthropic 兼容" },
      ]} />
      <Input aria-label="OCR 接口地址" disabled={adding} value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="接口地址，例如 https://api.example.com/v1" />
      <Input aria-label="OCR 模型名称" disabled={adding} value={model} onChange={event => setModel(event.target.value)} placeholder="模型名称" />
      <Input.Password aria-label="OCR API Key" disabled={adding} value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder="API Key" autoComplete="off" />
    </> : null}
    <Space wrap>
      <Button type="primary" loading={adding} disabled={loading || !complete} onClick={() => void add()}>
        {adding ? "正在添加…" : status?.configured ? "更新配置" : "一键添加"}
      </Button>
      <Typography.Link href="https://github.com/alibaba/open-code-review" target="_blank" rel="noreferrer">使用说明</Typography.Link>
    </Space>
    <details><summary>手动配置方式</summary>
      <Text code copyable>npm install -g @alibaba-group/open-code-review</Text><br />
      <Text code copyable>ocr config provider</Text><br />
      <Text code copyable>ocr config model</Text>
    </details>
  </div>;
}
