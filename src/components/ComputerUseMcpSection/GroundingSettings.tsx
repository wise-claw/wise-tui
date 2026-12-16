import { Alert, Button, Form, Input, InputNumber, Modal, Select, Space, Switch } from "antd";
import { useState } from "react";
import {
  groundingEndpoint,
  isWiseMlxPreset,
  localMaiGroundingPreset,
  localGtaGroundingPreset,
  prepareGroundingConfig,
  testComputerUseGrounding,
  type VisualGroundingConfig,
} from "../../services/computerUse";

interface Props {
  value: VisualGroundingConfig;
  disabled: boolean;
  onSave: (next: VisualGroundingConfig) => Promise<boolean>;
}

export function GroundingSettings({ value, disabled, onSave }: Props) {
  const [draft, setDraft] = useState<VisualGroundingConfig | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [latency, setLatency] = useState<number | null>(null);
  const busy = disabled || testing;
  const enabled = draft && draft.provider !== "disabled";
  let destination;
  if (enabled) {
    try {
      destination = groundingEndpoint(draft);
    } catch {
      // Allow an incomplete URL during editing. Check it before testing or saving.
    }
  }

  function edit(next: VisualGroundingConfig | null) {
    setLatency(null);
    setError("");
    setDraft(next);
  }

  async function submit(test: boolean) {
    if (!draft || busy) return;
    setLatency(null);
    setError("");
    try {
      const next = prepareGroundingConfig(draft);
      if (test) {
        setTesting(true);
        setLatency(await testComputerUseGrounding(next));
      } else if (await onSave(next)) {
        edit(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="app-automation-settings__row">
      <span>视觉定位</span>
      <Button size="small" disabled={disabled} onClick={() => edit(value)}>
        {value.provider === "disabled" ? "本机控件与图文识别" : "视觉模型"} · 配置
      </Button>
      <Modal
        title="视觉定位"
        open={draft !== null}
        onCancel={() => edit(null)}
        onOk={() => void submit(false)}
        okText="保存"
        cancelText="取消"
        okButtonProps={{ disabled: busy }}
        cancelButtonProps={{ disabled: busy }}
        closable={!busy}
        keyboard={!busy}
        maskClosable={!busy}
        destroyOnHidden
      >
        {draft && (
          <Form layout="vertical" disabled={busy}>
            <Form.Item label="定位方式">
              <Select
                value={draft.provider}
                options={[
                  { value: "disabled", label: "本机控件与图文识别（默认）" },
                  { value: "openai_compat", label: "OpenAI 兼容服务（含本机 MLX）" },
                  { value: "anthropic", label: "Anthropic 兼容服务" },
                ]}
                onChange={(provider) => edit({ ...draft, provider, apiKey: provider === "disabled" ? draft.apiKey : "" })}
              />
            </Form.Item>
            <Form.Item extra="在 Apple 芯片 Mac 上运行 scripts/serve-computer-use-mlx.py。两种模型均可在同一张截图上定位最多 6 个目标。点击前请核对画面。">
              <Space wrap>
                <Button size="small" onClick={() => edit(localMaiGroundingPreset())}>
                  填入本机 MAI-UI 配置
                </Button>
                <Button size="small" onClick={() => edit(localGtaGroundingPreset())}>
                  填入本机 GTA1 配置
                </Button>
              </Space>
            </Form.Item>
            {enabled ? (
              <>
                <Form.Item label="服务地址">
                  <Input
                    placeholder="http://127.0.0.1:8080/v1"
                    value={draft.baseUrl}
                    onChange={(e) => edit({ ...draft, baseUrl: e.target.value, apiKey: "" })}
                  />
                </Form.Item>
                <Form.Item
                  label="模型名称"
                  extra={isWiseMlxPreset(draft)
                    ? draft.model.trim() === "GTA1-7B"
                      ? "启动服务时请加 --model GTA1-7B。"
                      : "默认保留小图标细节。启动服务时加 --compact 可加快定位，但可能漏掉小图标。"
                    : undefined}
                >
                  <Input
                    placeholder="例如 MAI-UI-2B"
                    value={draft.model}
                    onChange={(e) => edit({ ...draft, model: e.target.value })}
                  />
                </Form.Item>
                <Form.Item
                  label={isWiseMlxPreset(draft) ? "本机服务密钥" : "服务密钥（可选）"}
                  extra={isWiseMlxPreset(draft)
                    ? "填写启动服务时的 WISE_GROUNDING_API_KEY。密钥随配置保存在本机。"
                    : "随配置保存在本机。更改地址后请重新填写。"}
                >
                  <Input.Password
                    autoComplete="new-password"
                    value={draft.apiKey}
                    onChange={(e) => edit({ ...draft, apiKey: e.target.value })}
                  />
                </Form.Item>
                <Form.Item label="坐标格式">
                  <Switch
                    checked={draft.normalized1000}
                    checkedChildren="归一化坐标"
                    unCheckedChildren="截图像素"
                    onChange={(normalized1000) => edit({ ...draft, normalized1000 })}
                  />
                </Form.Item>
                <Form.Item label="超时时间（毫秒）">
                  <InputNumber
                    min={1500} max={60000} precision={0}
                    value={draft.timeoutMs}
                    onChange={(timeoutMs) => edit({ ...draft, timeoutMs: timeoutMs ?? 12000 })}
                  />
                </Form.Item>
                <Alert
                  type={destination?.local ? "info" : "warning"}
                  title={destination
                    ? `视觉定位时，目标窗口截图和定位描述将发送至${destination.local ? "本机服务" : "外部服务"} ${destination.origin}。`
                    : "请输入本机服务地址或可信的 HTTPS 服务地址。"}
                  description="连接测试仅发送 Wise 图标，不读取桌面。"
                />
                <div className="app-automation-settings__actions">
                  <Button loading={testing} onClick={() => void submit(true)}>测试定位</Button>
                  {latency !== null && <span role="status">已返回有效坐标，用时 {latency} 毫秒</span>}
                </div>
              </>
            ) : (
              <Alert
                type="info"
                title="在本机定位控件、系统图标和文字，截图不会发送至模型服务。"
                description="系统文字识别缓慢时，可使用本机已安装的中英文 Tesseract。重名或相似图标可能无法唯一定位，操作前请核对截图。"
              />
            )}
            {error && <Alert type="error" title={error} />}
          </Form>
        )}
      </Modal>
    </div>
  );
}
