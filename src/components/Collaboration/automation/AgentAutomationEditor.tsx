import { useEffect, useState } from "react";
import { Alert, AutoComplete, Form, Input, InputNumber, Modal, Segmented, Select, Switch, Tag } from "antd";
import { ClockCircleOutlined, ThunderboltOutlined } from "@ant-design/icons";
import type { AgentAutomation } from "../../../services/collaboration/agentAutomations";
import type { CollabAgentSummary } from "../../../types/collaboration";
import { formatAutomationIntervalLabel, snapIntervalForUnitChange } from "../agents/globalAgentWorkspaceState";
import "./AgentAutomationEditor.css";

export function AgentAutomationEditor({ rule, agents, scoped, busy, onCancel, onSave }: {
  rule: AgentAutomation | null; agents: CollabAgentSummary[]; scoped: boolean; busy: boolean;
  onCancel: () => void; onSave: (rule: AgentAutomation) => Promise<void>;
}) {
  const [form] = Form.useForm<AgentAutomation>();
  const kind = Form.useWatch("triggerKind", form) ?? rule?.triggerKind;
  const minutes = Form.useWatch("intervalMinutes", form) ?? rule?.intervalMinutes ?? 60;
  const enabled = Form.useWatch("enabled", form);
  const eventName = Form.useWatch("eventName", form);
  const [unit, setUnit] = useState<1 | 60 | 1440>(1);
  useEffect(() => { if (rule) { form.setFieldsValue(rule); setUnit(rule.intervalMinutes % 1440 === 0 ? 1440 : rule.intervalMinutes % 60 === 0 ? 60 : 1); } }, [rule, form]);
  const agent = agents.find(a => a.id === rule?.agentId);
  return <Modal width={800} className="agent-automation-editor" title={rule?.id ? "编辑自动化任务" : "创建自动化任务"} open={!!rule} confirmLoading={busy} okText="保存任务" cancelText="取消" onCancel={onCancel} onOk={() => void form.validateFields().then(values => onSave({ ...rule!, ...values })).catch(() => {})}>
    <p className="agent-automation-editor__intro">配置智能体在什么条件下执行、需要完成什么，以及如何交付结果。</p>
    <Form form={form} layout="vertical" requiredMark="optional">
      <div className="agent-automation-editor__section"><h3><span>1</span>任务与执行目标</h3>
        <div className="agent-automation-editor__grid"><Form.Item name="name" label="任务名称" rules={[{ required: true, whitespace: true, message: "请填写任务名称" }]}><Input maxLength={100} placeholder="例如：每日项目进展汇总" /></Form.Item>
        <Form.Item name="agentId" label="执行智能体" rules={[{ required: true, message: "请选择智能体" }]} extra={scoped ? `${agent?.name ?? "当前智能体"} · 沿用已发布的执行环境、技能与工作范围` : "沿用智能体已发布的配置与授权范围"}><Select disabled={scoped} options={agents.map(a => ({ value: a.id, label: `${a.name}${a.status === "enabled" ? "" : "（未启用）"}` }))} /></Form.Item></div>
        <Form.Item name="prompt" label="任务指令" rules={[{ required: true, whitespace: true, message: "请填写任务指令" }]} extra="建议写清输入来源、处理步骤、输出格式及完成标准。事件数据会随任务一起传给智能体。"><Input.TextArea rows={4} showCount maxLength={20000} placeholder={'汇总最近的项目进展：\n1. 阅读本次输入与相关资料\n2. 整理已完成事项、风险和下一步\n3. 输出中文摘要，并注明资料来源'} /></Form.Item>
      </div>
      <div className="agent-automation-editor__section"><h3><span>2</span>触发条件</h3>
        <Form.Item name="triggerKind"><Segmented block options={[{ value: "interval", label: <><ClockCircleOutlined /> 定时执行</> }, { value: "event", label: <><ThunderboltOutlined /> 事件触发</> }]} /></Form.Item>
        {kind === "interval" ? <><label className="agent-automation-editor__label">执行频率</label><div className="agent-automation-editor__frequency"><span>每隔</span><Form.Item name="intervalMinutes" hidden rules={[{ type: "number", min: 1, max: 525600, message: "执行间隔须为 1 至 525600 分钟" }]}><InputNumber /></Form.Item><InputNumber aria-label="执行间隔" min={1} max={Math.floor(525600 / unit)} precision={0} value={Math.max(1, Math.round(minutes / unit))} onChange={n => form.setFieldValue("intervalMinutes", Math.max(1, Math.round((n ?? 1) * unit)))} /><Select aria-label="间隔单位" value={unit} onChange={(nextUnit: 1 | 60 | 1440) => { setUnit(nextUnit); form.setFieldValue("intervalMinutes", snapIntervalForUnitChange(minutes, nextUnit)); }} options={[{ value: 1, label: "分钟" }, { value: 60, label: "小时" }, { value: 1440, label: "天" }]} /><span>执行一次</span></div><div className="agent-automation-editor__presets">{[15, 60, 360, 1440].map(n => <Tag key={n} onClick={() => { form.setFieldValue("intervalMinutes", n); setUnit(n >= 1440 ? 1440 : n >= 60 ? 60 : 1); }}>{n < 60 ? `${n} 分钟` : n < 1440 ? `${n / 60} 小时` : "1 天"}</Tag>)}</div><Alert type="info" showIcon title={`${formatAutomationIntervalLabel(minutes)}执行一次`} description="首次执行在保存或重新启用后的一个间隔。间隔从启用时起算，不固定在每天某个时刻；应用恢复后，错过的多次触发合并为一次。" /></> : <><Form.Item name="eventName" label="监听事件" rules={[{ required: true, whitespace: true, message: "请选择或填写事件名称" }]} extra="使用完整事件名精确匹配；自定义事件由 Channel 或集成发送。"><AutoComplete options={[{ value: "requirement.done", label: "需求完成 · requirement.done" }, { value: "attempt.finished", label: "执行结束 · attempt.finished" }]} placeholder="选择内置事件或填写自定义事件名" /></Form.Item><Alert type="info" showIcon title={`监听：${eventName || "请选择事件"}`} description="只处理启用后到达的新事件。事件携带的数据会附加到任务指令；发送方重复投递同一事件 ID 不会重复执行。" /></>}
      </div>
      <div className="agent-automation-editor__section"><h3><span>3</span>启用与运行</h3><div className="agent-automation-editor__enable"><div><strong>保存后启用</strong><p>{enabled ? "满足触发条件后自动创建执行任务" : "仅保存配置，启用后才会自动触发"}</p></div><Form.Item name="enabled" valuePropName="checked" noStyle><Switch /></Form.Item></div><p className="agent-automation-editor__hint">应用需保持运行，智能体需已发布并启用。保存后可在任务列表中立即执行、查看最近执行或暂停任务。</p></div>
    </Form>
  </Modal>;
}
