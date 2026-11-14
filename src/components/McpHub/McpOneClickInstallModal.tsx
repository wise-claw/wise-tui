import { Alert, App, Button, Form, Input, Modal, Select, Space } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { addClaudeMcpServer } from "../../services/claude";
import { testSearxngInstance, type SearxngProbeResult } from "../../services/searxng";
import type { RecommendedMcp } from "./recommendedMcps";
import type { ClaudeMcpAddPayload } from "../../types";

interface Props {
  open: boolean;
  onClose: () => void;
  mcp: RecommendedMcp | null;
  repositoryPath?: string | null;
  defaultTarget?: "codex" | "claude";
  onInstalled: () => void | Promise<void>;
}

export function McpOneClickInstallModal({ open, onClose, mcp, repositoryPath, defaultTarget, onInstalled }: Props) {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [submitting, setSubmitting] = useState(false);
  const [probeLoading, setProbeLoading] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<SearxngProbeResult | null>(null);
  const supportsSearxngProbe = mcp?.envVars?.some((ev) => ev.name === "SEARXNG_URL") ?? false;

  useEffect(() => {
    setProbeError(null);
    setProbeResult(null);
    if (!open || !mcp) return;

    // Build initial form values
    const initialValues: Record<string, string> = {};
    if (mcp.envVars) {
      for (const ev of mcp.envVars) {
        if (ev.isPath && repositoryPath) {
          initialValues[ev.name] = repositoryPath;
        } else {
          initialValues[ev.name] = ev.name === "MINIMAX_API_RESOURCE_MODE" ? "local" : ev.name === "MINIMAX_API_HOST" ? "https://api.minimaxi.com" : ev.defaultValue ?? "";
        }
      }
    }

    form.setFieldsValue({
      target: defaultTarget ?? (mcp.name === "wise-qwen3-tts" ? "codex" : "claude"),
      scope: repositoryPath ? "local" : "user",
      ...initialValues,
    });
  }, [open, mcp, repositoryPath, defaultTarget, form]);

  const probeSearxng = useCallback(async () => {
    const value = (form.getFieldValue("SEARXNG_URL") as string | undefined)?.trim();
    if (!value) {
      setProbeError("请先填写 SearXNG 实例地址");
      setProbeResult(null);
      return;
    }
    setProbeLoading(true);
    setProbeError(null);
    setProbeResult(null);
    try {
      setProbeResult(await testSearxngInstance(value));
    } catch (e) {
      setProbeError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbeLoading(false);
    }
  }, [form]);

  const submit = useCallback(async () => {
    if (!mcp) return;
    const v = await form.validateFields();

    if (v.target === "claude" && (v.scope === "local" || v.scope === "project") && !repositoryPath?.trim()) {
      message.error("当前未打开工作区，无法在 local 范围进行安装");
      return;
    }

    const envPairs: string[] = [];
    const extraArgs: string[] = [];

    if (mcp.envVars) {
      for (const ev of mcp.envVars) {
        const val = (v[ev.name] as string | undefined)?.trim();
        if (ev.required && !val) {
          message.error(`必须输入 ${ev.label}`);
          return;
        }
        if (val) {
          if (ev.isArg) {
            extraArgs.push(val);
          } else {
            envPairs.push(`${ev.name}=${val}`);
          }
        }
      }
    }

    if (v.target === "claude" && mcp.name === "wise-qwen3-tts" && v.scope === "project") {
      message.error("本地语音适配器和产物目录包含本机路径，请选择 local 或 user 范围。");
      return;
    }
    if (v.target === "claude" && mcp.name === "wise-image-gen" && v.scope === "project") {
      message.error("图片适配器含本机路径且 API Key 不应写入共享项目配置，请选择 local 或 user 范围。");
      return;
    }
    if (v.target === "claude" && mcp.name === "wise-video-gen" && v.scope === "project") {
      message.error("视频适配器含本机路径且 API Key 不应写入共享项目配置，请选择 local 或 user 范围。");
      return;
    }
    if (v.target === "claude" && mcp.name === "MiniMax" && v.scope === "project") {
      message.error("API Key 不应写入共享项目配置，请选择 local 或 user 范围。");
      return;
    }

    setSubmitting(true);
    try {
      const bundledAdapters: Record<string, string> = {
        "wise-qwen3-tts": "prepare_qwen_tts_mcp",
        "wise-image-gen": "prepare_wise_image_gen_mcp",
        "wise-video-gen": "prepare_wise_video_gen_mcp",
      };
      const prepareCommand = bundledAdapters[mcp.name];
      const scriptPath = prepareCommand ? await invoke<string>(prepareCommand) : null;
      const payload: ClaudeMcpAddPayload = {
        scope: v.scope,
        transport: "stdio",
        name: mcp.name,
        repositoryPath: repositoryPath ?? null,
        url: null,
        command: mcp.command,
        args: [...mcp.args, ...(scriptPath ? [scriptPath] : []), ...extraArgs],
        headers: null,
        envPairs: envPairs.length > 0 ? envPairs : null,
      };

      if (v.target === "codex") {
        await invoke("add_codex_stdio_mcp", {
          name: payload.name, command: payload.command, commandArgs: payload.args ?? [], envPairs,
        });
        message.success(
          mcp.name === "searxng"
            ? "已写入 Codex 配置。请重启会话并确认 SearXNG 搜索工具可用。"
            : "已写入 Codex 配置。依赖和模型可能尚未下载，请重启会话并检查连接状态。",
        );
      } else {
        await addClaudeMcpServer(payload);
        message.success("已添加到 Claude MCP 配置。");
      }
      onClose();
      await onInstalled();
    } catch (e) {
      message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }, [form, mcp, message, repositoryPath, onInstalled, onClose]);

  if (!mcp) return null;

  return (
    <Modal
      title={`安装 MCP: ${mcp.label ?? mcp.name}`}
      open={open}
      onOk={() => void submit()}
      onCancel={onClose}
      confirmLoading={submitting}
      destroyOnHidden
      width={420}
      wrapClassName="app-mcp-add-modal"
    >
      <div style={{ marginBottom: 16, fontSize: 12, color: "var(--ant-color-text-secondary)" }}>
        {mcp.description}
      </div>

      <Form
        form={form}
        layout="vertical"
        size="small"
        colon={false}
        onValuesChange={(changed) => {
          if ("SEARXNG_URL" in changed) {
            setProbeError(null);
            setProbeResult(null);
          }
        }}
      >
        <Form.Item name="target" label="执行环境" rules={[{ required: true, message: "请选择执行环境" }]}>
          <Select options={[{ value: "codex", label: "Codex" }, { value: "claude", label: "Claude Code" }]} />
        </Form.Item>
        <Form.Item noStyle shouldUpdate={(previous, current) => previous.target !== current.target}>
          {({ getFieldValue }) => getFieldValue("target") === "codex" ? (
            <div style={{ marginBottom: 12 }}>将写入 Codex 用户级 MCP 配置；注册成功不代表模型已下载或服务已连通。</div>
          ) : (
            <Form.Item name="scope" label="安装范围" rules={[{ required: true, message: "请选择范围" }]}>
              <Select
            size="small"
            popupMatchSelectWidth={false}
            options={[
              { value: "user", label: "user · 本机全部工作区（全局生效）" },
              ...(repositoryPath
                ? [
                    { value: "local", label: "local · 仅本仓库工作区（不提交 Git）" },
                    { value: "project", label: "project · 团队共享工作区 (.mcp.json)" },
                  ]
                : []),
            ]}
              />
            </Form.Item>
          )}
        </Form.Item>

        {mcp.envVars?.map((ev) => (
          <Form.Item
            key={ev.name}
            name={ev.name}
            label={ev.label}
            rules={[{ required: ev.required, message: `请输入 ${ev.label}` }]}
          >
            {ev.name === "MINIMAX_API_RESOURCE_MODE" ? (
              <Select options={[{ value: "local", label: "本地文件（产物中心可查看）" }, { value: "url", label: "链接" }]} />
            ) : <Input size="small" placeholder={ev.placeholder} autoComplete="off" type={ev.name.endsWith("API_KEY") ? "password" : "text"} />}
          </Form.Item>
        ))}

        {supportsSearxngProbe ? (
          <div style={{ marginTop: 4, marginBottom: 12 }}>
            <Space size={8} wrap>
              <Button size="small" loading={probeLoading} onClick={() => void probeSearxng()}>
                测试连接
              </Button>
              <span style={{ fontSize: 11, color: "var(--ant-color-text-tertiary)" }}>
                先确认实例已开启 JSON 输出，再写入 MCP 配置。
              </span>
            </Space>
            {probeError ? (
              <Alert
                style={{ marginTop: 8 }}
                type="error"
                showIcon
                title="SearXNG 连接失败"
                description={probeError}
              />
            ) : null}
            {probeResult ? (
              <Alert
                style={{ marginTop: 8 }}
                type="success"
                showIcon
                title="SearXNG 连接成功"
                description={`${probeResult.message}（${probeResult.elapsedMs} ms）`}
              />
            ) : null}
          </div>
        ) : null}

        <div style={{ marginTop: 12, fontSize: 11, color: "var(--ant-color-text-tertiary)" }}>
          <div>安装类型：<strong>stdio (标准输入输出)</strong></div>
          <div>即将执行的命令：<code>{`${mcp.command} ${mcp.args.join(" ")}`}</code></div>
        </div>
      </Form>
    </Modal>
  );
}
