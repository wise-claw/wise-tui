import { useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  AutoComplete,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Segmented,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
} from "antd";
import {
  ApiOutlined,
  CalendarOutlined,
  ClockCircleOutlined,
  CopyOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import type { AgentAutomation } from "../../../services/collaboration/agentAutomations";
import { getWebhookBridgeInfo, rotateAgentAutomationWebhook } from "../../../services/collaboration/agentAutomations";
import {
  buildCronExpression,
  buildWebhookCurlSnippet,
  CRON_PRESETS,
  describeCronExpression,
  parseCronForVisual,
  validateCronSyntax,
  type CronSimpleFrequency,
} from "../../../services/collaboration/cronPresets";
import { listBotLocalSkills } from "../../../services/collaboration/botWorkbench";
import { formatCollabError } from "../../../services/collaboration";
import type { BotLocalSkill, CollabAgentSummary } from "../../../types/collaboration";
import { formatAutomationIntervalLabel, snapIntervalForUnitChange } from "../agents/globalAgentWorkspaceState";
import "./AgentAutomationEditor.css";

const ROUTINE_QUICK_TEMPLATES = [
  {
    label: "工作日早报 · 09:00",
    name: "工作日早报",
    triggerKind: "cron" as const,
    scheduleExpr: "0 9 * * 1-5",
    prompt:
      "整理今日工作早报：\n1. 回顾昨日已完成事项与遗留待办；\n2. 列出今日最高优先级的 3 项推进目标；\n3. 标注需要提前确认的风险或依赖。",
  },
  {
    label: "每日巡检汇总 · 18:00",
    name: "每日晚间巡检",
    triggerKind: "cron" as const,
    scheduleExpr: "0 18 * * 1-5",
    prompt:
      "执行每日收尾巡检：\n1. 汇总今天的工作区文件与变更进展；\n2. 列出未闭环事项与明日衔接建议；\n3. 输出简洁中文日报并保存记录。",
  },
  {
    label: "每周五周报 · 17:30",
    name: "每周进展周报",
    triggerKind: "cron" as const,
    scheduleExpr: "30 17 * * 5",
    prompt:
      "汇总本周关键成果与下周计划：\n1. 按「核心成果 / 指标与产物 / 风险与阻塞 / 下周计划」四段输出；\n2. 语言精炼、结论先行。",
  },
];

const WEEKDAY_OPTIONS = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 0, label: "周日" },
];

export function AgentAutomationEditor({
  rule,
  agents,
  scoped,
  busy,
  onCancel,
  onSave,
}: {
  rule: AgentAutomation | null;
  agents: CollabAgentSummary[];
  scoped: boolean;
  busy: boolean;
  onCancel: () => void;
  onSave: (rule: AgentAutomation) => Promise<void>;
}) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<AgentAutomation>();
  const kind = Form.useWatch("triggerKind", form) ?? rule?.triggerKind ?? "cron";
  const minutes = Form.useWatch("intervalMinutes", form) ?? rule?.intervalMinutes ?? 60;
  const scheduleExpr = Form.useWatch("scheduleExpr", form) ?? rule?.scheduleExpr ?? "0 9 * * *";
  const enabled = Form.useWatch("enabled", form);
  const isolateThread = Form.useWatch("isolateThread", form);
  const eventName = Form.useWatch("eventName", form);
  const selectedAgentId = Form.useWatch("agentId", form) ?? rule?.agentId ?? "";

  const [unit, setUnit] = useState<1 | 60 | 1440>(60);
  const [webhookBaseUrl, setWebhookBaseUrl] = useState<string | null>(null);
  const [webhookToken, setWebhookToken] = useState<string | null>(null);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [localSkills, setLocalSkills] = useState<BotLocalSkill[]>([]);

  useEffect(() => {
    if (!rule) return;
    form.setFieldsValue({
      ...rule,
      scheduleExpr: rule.scheduleExpr || "0 9 * * *",
      isolateThread: rule.isolateThread ?? true,
    });
    setUnit(rule.intervalMinutes % 1440 === 0 ? 1440 : rule.intervalMinutes % 60 === 0 ? 60 : 1);
    setWebhookToken(rule.webhookToken ?? null);
    void getWebhookBridgeInfo()
      .then((info) => setWebhookBaseUrl(info.baseUrl))
      .catch(() => setWebhookBaseUrl(null));
  }, [rule, form]);

  useEffect(() => {
    if (!rule || !selectedAgentId) {
      setLocalSkills([]);
      return;
    }
    void listBotLocalSkills(selectedAgentId)
      .then(setLocalSkills)
      .catch(() => setLocalSkills([]));
  }, [rule, selectedAgentId]);

  const visual = parseCronForVisual(scheduleExpr || "0 9 * * *");
  const cronError = kind === "cron" ? validateCronSyntax(scheduleExpr || "") : null;
  const agent = agents.find((a) => a.id === (selectedAgentId || rule?.agentId));

  const updateVisualCron = (patch: Partial<{ frequency: CronSimpleFrequency; hour: number; minute: number; weekday: number }>) => {
    const nextFreq = patch.frequency ?? visual.frequency;
    if (nextFreq === "custom") return;
    const nextExpr = buildCronExpression({
      frequency: nextFreq,
      hour: patch.hour ?? visual.hour,
      minute: patch.minute ?? visual.minute,
      weekday: patch.weekday ?? visual.weekday,
    });
    form.setFieldValue("scheduleExpr", nextExpr);
  };

  const fullWebhookUrl =
    webhookBaseUrl && webhookToken
      ? `${webhookBaseUrl}/${webhookToken}`
      : webhookToken
        ? `http://127.0.0.1:<端口>/v1/webhooks/${webhookToken}`
        : "保存规则后自动生成专属本地 Webhook 地址";

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      message.success(`已复制${label}`);
    } catch {
      message.error("复制失败");
    }
  };

  const handleRotateToken = async () => {
    if (!rule?.id || rotatingToken) return;
    setRotatingToken(true);
    try {
      const updated = await rotateAgentAutomationWebhook(rule.id);
      setWebhookToken(updated.webhookToken ?? null);
      message.success("已重新生成 Webhook 密钥，旧地址已失效");
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setRotatingToken(false);
    }
  };

  return (
    <Modal
      width={820}
      className="agent-automation-editor"
      title={rule?.id ? "编辑自动化 Routine" : "新建自动化 Routine"}
      open={!!rule}
      confirmLoading={busy}
      okText="保存 Routine"
      cancelText="取消"
      onCancel={onCancel}
      onOk={() =>
        void form
          .validateFields()
          .then((values) => {
            if (values.triggerKind === "cron") {
              const err = validateCronSyntax(values.scheduleExpr || "");
              if (err) {
                message.error(err);
                return;
              }
            }
            return onSave({
              ...rule!,
              ...values,
              webhookToken: webhookToken ?? rule?.webhookToken ?? null,
              scheduleExpr: (values.scheduleExpr ?? rule?.scheduleExpr ?? "").trim(),
              eventName: (values.eventName ?? rule?.eventName ?? "").trim(),
              isolateThread: values.isolateThread ?? true,
            });
          })
          .catch(() => {})
      }
    >
      <p className="agent-automation-editor__intro">
        支持固定计划（Cron）、周期轮询、内部/Channel 事件与本地 HTTP Webhook 触发；默认每次触发自动开启独立会话线程，不打扰主对话。
      </p>
      {!rule?.id && (
        <Space size={6} wrap style={{ marginBottom: 12 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            快捷场景模板：
          </Typography.Text>
          {ROUTINE_QUICK_TEMPLATES.map((tpl) => (
            <Tag
              key={tpl.label}
              color="blue"
              style={{ cursor: "pointer", marginInlineEnd: 0 }}
              onClick={() => {
                form.setFieldsValue({
                  name: tpl.name,
                  triggerKind: tpl.triggerKind,
                  scheduleExpr: tpl.scheduleExpr,
                  prompt: tpl.prompt,
                });
              }}
            >
              {tpl.label}
            </Tag>
          ))}
        </Space>
      )}
      <Form
        form={form}
        layout="vertical"
        requiredMark="optional"
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !busy) {
            e.preventDefault();
            void form
              .validateFields()
              .then((values) => {
                if (values.triggerKind === "cron") {
                  const err = validateCronSyntax(values.scheduleExpr || "");
                  if (err) {
                    message.error(err);
                    return;
                  }
                }
                return onSave({
                  ...rule!,
                  ...values,
                  webhookToken: webhookToken ?? rule?.webhookToken ?? null,
                  scheduleExpr: (values.scheduleExpr ?? rule?.scheduleExpr ?? "").trim(),
                  eventName: (values.eventName ?? rule?.eventName ?? "").trim(),
                  isolateThread: values.isolateThread ?? true,
                });
              })
              .catch(() => {});
          }
        }}
      >
        <div className="agent-automation-editor__section">
          <h3>
            <span>1</span>任务与执行目标
          </h3>
          <div className="agent-automation-editor__grid">
            <Form.Item
              name="name"
              label="Routine 名称"
              rules={[{ required: true, whitespace: true, message: "请填写任务名称" }]}
            >
              <Input autoFocus={!rule?.id} maxLength={100} placeholder="例如：工作日早报 / GitHub 告警分拣" />
            </Form.Item>
            <Form.Item
              name="agentId"
              label="执行智能体"
              rules={[{ required: true, message: "请选择智能体" }]}
              extra={
                scoped
                  ? `${agent?.name ?? "当前智能体"} · 沿用已发布的执行环境、技能与安全策略`
                  : "沿用智能体已发布的配置与授权范围"
              }
            >
              <Select
                disabled={scoped}
                options={agents.map((a) => ({
                  value: a.id,
                  label: `${a.name}${a.status === "enabled" ? "" : "（未启用）"}`,
                }))}
              />
            </Form.Item>
          </div>
          {localSkills.length > 0 && (
            <Form.Item
              name="skillId"
              label="关联技能（可选）"
              extra="关联后，Routine 触发时会优先按该技能的 SKILL.md 流程执行。"
            >
              <Select
                allowClear
                placeholder="不绑定特定技能，或选择已沉淀的技能"
                options={localSkills.map((s) => ({
                  value: s.slug,
                  label: `${s.name}（${s.slug}）`,
                }))}
              />
            </Form.Item>
          )}
          <Form.Item
            name="prompt"
            label="任务指令"
            rules={[{ required: true, whitespace: true, message: "请填写任务指令" }]}
            extra="建议写清输入来源、处理步骤、输出格式及人工确认点。事件或 Webhook 载荷会附在任务指令之后。"
          >
            <Input.TextArea
              rows={4}
              showCount
              maxLength={20000}
              placeholder={
                "汇总最近的工作进展：\n1. 阅读本次输入与工作目录已有记录\n2. 整理已完成事项、风险和下一步\n3. 输出中文摘要并保存到 briefings/ 目录"
              }
            />
          </Form.Item>
        </div>

        <div className="agent-automation-editor__section">
          <h3>
            <span>2</span>触发条件
          </h3>
          <Form.Item name="triggerKind">
            <Segmented
              block
              options={[
                { value: "cron", label: <><CalendarOutlined /> 固定计划</> },
                { value: "interval", label: <><ClockCircleOutlined /> 周期执行</> },
                { value: "event", label: <><ThunderboltOutlined /> 事件触发</> },
                { value: "webhook", label: <><ApiOutlined /> Webhook</> },
              ]}
            />
          </Form.Item>

          {kind === "cron" && (
            <>
              <div className="agent-automation-editor__frequency" style={{ flexWrap: "wrap", gap: 8 }}>
                <Select
                  aria-label="计划频率"
                  style={{ width: 130 }}
                  value={visual.frequency}
                  options={[
                    { value: "daily", label: "每天" },
                    { value: "weekdays", label: "工作日" },
                    { value: "weekly", label: "每周" },
                    { value: "hourly", label: "每小时" },
                    { value: "custom", label: "自定义 Cron" },
                  ]}
                  onChange={(freq: CronSimpleFrequency) => {
                    if (freq !== "custom") {
                      updateVisualCron({ frequency: freq });
                    }
                  }}
                />
                {visual.frequency === "weekly" && (
                  <Select
                    aria-label="星期"
                    style={{ width: 96 }}
                    value={visual.weekday}
                    options={WEEKDAY_OPTIONS}
                    onChange={(weekday) => updateVisualCron({ weekday })}
                  />
                )}
                {visual.frequency !== "custom" && visual.frequency !== "hourly" && (
                  <Space size={4}>
                    <InputNumber
                      aria-label="小时"
                      min={0}
                      max={23}
                      precision={0}
                      style={{ width: 68 }}
                      value={visual.hour}
                      onChange={(v) => updateVisualCron({ hour: Number(v ?? 0) })}
                    />
                    <span>时</span>
                  </Space>
                )}
                {visual.frequency !== "custom" && (
                  <Space size={4}>
                    <InputNumber
                      aria-label="分钟"
                      min={0}
                      max={59}
                      precision={0}
                      style={{ width: 68 }}
                      value={visual.minute}
                      onChange={(v) => updateVisualCron({ minute: Number(v ?? 0) })}
                    />
                    <span>分</span>
                  </Space>
                )}
              </div>

              <div className="agent-automation-editor__presets">
                {CRON_PRESETS.map((p) => (
                  <Tag
                    key={p.expr}
                    color={scheduleExpr === p.expr ? "blue" : undefined}
                    onClick={() => form.setFieldValue("scheduleExpr", p.expr)}
                  >
                    {p.label}
                  </Tag>
                ))}
              </div>

              <Form.Item
                name="scheduleExpr"
                label="Cron 表达式（分 时 日 月 周，按本机时间）"
                rules={[{ required: true, whitespace: true, message: "请填写 Cron 表达式" }]}
                validateStatus={cronError ? "error" : undefined}
                help={cronError ?? undefined}
              >
                <Input placeholder="例如：0 9 * * 1-5" />
              </Form.Item>

              {!cronError && (
                <Alert
                  type="info"
                  showIcon
                  message={`计划预览：${describeCronExpression(scheduleExpr)}`}
                  description="按本机时区精确触发；应用暂停或重启期间错过的多次计划会合并为一次，不会风暴式补发。"
                />
              )}
            </>
          )}

          {kind === "interval" && (
            <>
              <label className="agent-automation-editor__label">执行频率</label>
              <div className="agent-automation-editor__frequency">
                <span>每隔</span>
                <Form.Item
                  name="intervalMinutes"
                  hidden
                  rules={[{ type: "number", min: 1, max: 525600, message: "执行间隔须为 1 至 525600 分钟" }]}
                >
                  <InputNumber />
                </Form.Item>
                <InputNumber
                  aria-label="执行间隔"
                  min={1}
                  max={Math.floor(525600 / unit)}
                  precision={0}
                  value={Math.max(1, Math.round(minutes / unit))}
                  onChange={(n) => form.setFieldValue("intervalMinutes", Math.max(1, Math.round((n ?? 1) * unit)))}
                />
                <Select
                  aria-label="间隔单位"
                  value={unit}
                  onChange={(nextUnit: 1 | 60 | 1440) => {
                    setUnit(nextUnit);
                    form.setFieldValue("intervalMinutes", snapIntervalForUnitChange(minutes, nextUnit));
                  }}
                  options={[
                    { value: 1, label: "分钟" },
                    { value: 60, label: "小时" },
                    { value: 1440, label: "天" },
                  ]}
                />
                <span>执行一次</span>
              </div>
              <div className="agent-automation-editor__presets">
                {[15, 60, 360, 1440].map((n) => (
                  <Tag
                    key={n}
                    onClick={() => {
                      form.setFieldValue("intervalMinutes", n);
                      setUnit(n >= 1440 ? 1440 : n >= 60 ? 60 : 1);
                    }}
                  >
                    {n < 60 ? `${n} 分钟` : n < 1440 ? `${n / 60} 小时` : "1 天"}
                  </Tag>
                ))}
              </div>
              <Alert
                type="info"
                showIcon
                message={`${formatAutomationIntervalLabel(minutes)}执行一次`}
                description="首次执行在保存或重新启用后的一个间隔。应用恢复后，错过的多次触发合并为一次。"
              />
            </>
          )}

          {kind === "event" && (
            <>
              <Form.Item
                name="eventName"
                label="监听事件"
                rules={[{ required: true, whitespace: true, message: "请选择或填写事件名称" }]}
                extra="使用完整事件名精确匹配；自定义事件由 Channel 或外部集成通过 collab_emit_agent_event 发送。"
              >
                <AutoComplete
                  options={[
                    { value: "requirement.done", label: "需求完成 · requirement.done" },
                    { value: "attempt.finished", label: "执行结束 · attempt.finished" },
                    { value: "channel.message", label: "渠道消息 · channel.message" },
                  ]}
                  placeholder="选择内置事件或填写自定义事件名"
                />
              </Form.Item>
              <Alert
                type="info"
                showIcon
                message={`监听：${eventName || "请选择事件"}`}
                description="只处理启用后到达的新事件。事件携带的数据会附加到任务指令；重复投递同一事件 ID 不会重复执行。"
              />
            </>
          )}

          {kind === "webhook" && (
            <Space direction="vertical" size={10} style={{ width: "100%" }}>
              <Alert
                type="info"
                showIcon
                message="本地 HTTP Webhook 入口"
                description="支持 GitHub Actions、Linear、监控脚本或任意本地服务通过 POST JSON 触发该智能体。使用 X-Webhook-Event-Id 或 Idempotency-Key 头可实现幂等防重放。"
              />
              <div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  Webhook 地址
                </Typography.Text>
                <Space.Compact style={{ width: "100%", marginTop: 4 }}>
                  <Input readOnly value={fullWebhookUrl} />
                  {webhookToken && (
                    <Button
                      icon={<CopyOutlined />}
                      onClick={() => void copyText(fullWebhookUrl, "Webhook 地址")}
                    >
                      复制地址
                    </Button>
                  )}
                  {rule?.id && webhookToken && (
                    <Button
                      icon={<ReloadOutlined />}
                      loading={rotatingToken}
                      onClick={() => void handleRotateToken()}
                    >
                      重置密钥
                    </Button>
                  )}
                </Space.Compact>
              </div>
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    调用示例（curl）
                  </Typography.Text>
                  <Button
                    size="small"
                    type="link"
                    icon={<CopyOutlined />}
                    onClick={() => void copyText(buildWebhookCurlSnippet(webhookBaseUrl, webhookToken), "curl 示例")}
                  >
                    复制示例
                  </Button>
                </div>
                <pre
                  style={{
                    margin: "4px 0 0",
                    padding: "8px 10px",
                    borderRadius: 8,
                    fontSize: 11,
                    background: "var(--wise-surface-recessed, rgba(0,0,0,0.03))",
                    overflow: "auto",
                  }}
                >
                  {buildWebhookCurlSnippet(webhookBaseUrl, webhookToken)}
                </pre>
              </div>
            </Space>
          )}
        </div>

        <div className="agent-automation-editor__section">
          <h3>
            <span>3</span>隔离与运行控制
          </h3>
          <div className="agent-automation-editor__enable" style={{ marginBottom: 10 }}>
            <div>
              <strong>每次触发使用独立会话线程</strong>
              <p>
                {isolateThread
                  ? "每次自动执行生成独立线程，主对话保持清爽，并可在该线程内继续追问"
                  : "直接归入常规运行记录，不自动创建独立线程"}
              </p>
            </div>
            <Form.Item name="isolateThread" valuePropName="checked" noStyle>
              <Switch />
            </Form.Item>
          </div>
          <div className="agent-automation-editor__enable">
            <div>
              <strong>保存后启用</strong>
              <p>{enabled ? "满足触发条件后自动创建执行任务" : "仅保存配置，启用后才会自动触发"}</p>
            </div>
            <Form.Item name="enabled" valuePropName="checked" noStyle>
              <Switch />
            </Form.Item>
          </div>
          <p className="agent-automation-editor__hint">
            建议先点击「试运行」验证输出与安全边界，再开启长期自动触发。
          </p>
        </div>
      </Form>
    </Modal>
  );
}
