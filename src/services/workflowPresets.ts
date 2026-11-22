import type { CanvasSnapshot } from "../components/workflowGraph/workflowX6CanvasShared";
import { autoLayoutCanvasSnapshot } from "./workflowAutoLayout";

export interface WorkflowPresetTemplate {
  id: string;
  name: string;
  category: "研发交付" | "质量验收" | "智能分析" | "自动化集成";
  description: string;
  badges: string[];
  nodePreview: string[];
  buildSnapshot: (fallbackEmployeeId?: string) => CanvasSnapshot;
}

function uid(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export const WORKFLOW_PRESET_TEMPLATES: WorkflowPresetTemplate[] = [
  {
    id: "preset-minimal-agent",
    name: "标准单阶段起步流",
    category: "研发交付",
    description: "最简可用的起步骨架：接收任务输入与变量，由智能体执行后直接输出交付结果。",
    badges: ["快速起步", "3 节点"],
    nodePreview: ["开始", "执行 Agent", "结束"],
    buildSnapshot: (fallbackEmployeeId) => {
      const startId = uid("start");
      const agentId = uid("node-employee");
      const endId = uid("end");
      return autoLayoutCanvasSnapshot({
        nodes: [
          {
            id: startId,
            kind: "start",
            title: "开始",
            x: 0,
            y: 0,
            workflowVariables: [
              { name: "goal", label: "任务目标", type: "string", required: true, defaultValue: "" },
            ],
          },
          {
            id: agentId,
            kind: "material",
            materialKey: "employee",
            theme: "green",
            title: "执行阶段",
            stageTask: "围绕任务目标 {{goal}} 完成分析与具体交付，并输出清晰结论。",
            employeeId: fallbackEmployeeId,
            acceptanceEnabled: false,
            x: 0,
            y: 0,
          },
          {
            id: endId,
            kind: "end",
            title: "结束",
            x: 0,
            y: 0,
            endOutputTemplate: "任务已完成：\n\n{{last_output}}",
            endOutputVariables: [],
          },
        ],
        edges: [
          { id: uid("edge"), source: startId, target: agentId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: agentId, target: endId, sourcePort: "right", targetPort: "left" },
        ],
      });
    },
  },
  {
    id: "preset-rd-delivery-gate",
    name: "需求研发与验收交付流",
    category: "研发交付",
    description: "经典研发闭环：先注入规范提示词，再由研发智能体实现，最后经由验收网关评审（通过交付，驳回打回返工）。",
    badges: ["推荐", "含驳回闭环"],
    nodePreview: ["开始", "提示词模板", "研发实现", "验收网关", "结束"],
    buildSnapshot: (fallbackEmployeeId) => {
      const startId = uid("start");
      const promptId = uid("node-prompt");
      const implId = uid("node-employee");
      const gateId = uid("node-gateway");
      const endId = uid("end");
      return autoLayoutCanvasSnapshot({
        nodes: [
          {
            id: startId,
            kind: "start",
            title: "开始",
            x: 0,
            y: 0,
            workflowVariables: [
              { name: "module", label: "目标模块", type: "string", defaultValue: "核心业务模块" },
              { name: "priority", label: "优先级", type: "select", options: ["P0", "P1", "P2"], defaultValue: "P1" },
            ],
          },
          {
            id: promptId,
            kind: "material",
            materialKey: "prompt",
            theme: "cyan",
            title: "研发规范提示词",
            promptInjectionMode: "structured_block",
            promptMessages: [
              {
                id: "pm-sys",
                role: "system",
                content: "请严格遵守项目架构规范、类型安全与单元测试要求，优先聚焦模块「{{module}}」。",
              },
              {
                id: "pm-user",
                role: "user",
                content: "当前优先级：{{priority}}。请基于需求说明输出设计要点与实现改动。",
              },
            ],
            x: 0,
            y: 0,
          },
          {
            id: implId,
            kind: "material",
            materialKey: "employee",
            theme: "green",
            title: "研发实现",
            stageTask: "根据需求与规范完成「{{module}}」代码实现，并补充针对性单元测试。",
            employeeId: fallbackEmployeeId,
            stageSuccessCriteria: [
              { name: "核心功能实现", requirement: "完成既定需求且无类型错误。" },
              { name: "单元测试覆盖", requirement: "新增或更新自动化测试并全部通过。" },
            ],
            acceptanceEnabled: false,
            x: 0,
            y: 0,
          },
          {
            id: gateId,
            kind: "material",
            materialKey: "gateway",
            theme: "green",
            title: "质量验收网关",
            stageTask: "评审研发实现产出，核对代码质量、边界条件与测试验证结果。",
            employeeId: fallbackEmployeeId,
            acceptanceEnabled: true,
            acceptanceCriteria: "1. 需求要点全部落实；\n2. 关键路径与异常边界处理完整；\n3. 测试与静态检查通过。",
            x: 0,
            y: 0,
          },
          {
            id: endId,
            kind: "end",
            title: "结束",
            x: 0,
            y: 0,
            endOutputTemplate: "【{{module}}】已完成研发与验收：\n\n{{last_output}}",
            endOutputVariables: [{ id: "eov-1", name: "module", value: "{{module}}" }],
          },
        ],
        edges: [
          { id: uid("edge"), source: startId, target: promptId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: promptId, target: implId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: implId, target: gateId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: gateId, target: endId, sourcePort: "if", targetPort: "left", label: "通过" },
          { id: uid("edge"), source: gateId, target: implId, sourcePort: "else", targetPort: "top", label: "驳回" },
        ],
      });
    },
  },
  {
    id: "preset-rag-analysis",
    name: "知识检索增强分析流",
    category: "智能分析",
    description: "面向代码库与文档问答的 RAG 编排：先进行知识图谱检索，再注入分析提示词，由智能体输出带引用的结构化结论。",
    badges: ["RAG", "知识检索"],
    nodePreview: ["开始", "知识检索", "提示词模板", "分析 Agent", "结束"],
    buildSnapshot: (fallbackEmployeeId) => {
      const startId = uid("start");
      const kbId = uid("node-knowledge");
      const promptId = uid("node-prompt");
      const agentId = uid("node-employee");
      const endId = uid("end");
      return autoLayoutCanvasSnapshot({
        nodes: [
          {
            id: startId,
            kind: "start",
            title: "开始",
            x: 0,
            y: 0,
            workflowVariables: [
              { name: "topic", label: "检索主题", type: "string", required: true, defaultValue: "工作流引擎" },
            ],
          },
          {
            id: kbId,
            kind: "material",
            materialKey: "knowledge",
            theme: "cyan",
            title: "代码图谱检索",
            knowledgeQuery: "与 {{topic}} 相关的核心模块、调用链路与关键接口",
            knowledgeSearchMode: "hybrid",
            knowledgeTopK: 15,
            knowledgeSubgraphHop: 2,
            knowledgeSubgraphDirection: "both",
            knowledgeOutputMode: "structured",
            knowledgeRequireCitation: true,
            x: 0,
            y: 0,
          },
          {
            id: promptId,
            kind: "material",
            materialKey: "prompt",
            theme: "cyan",
            title: "结构化输出模板",
            promptInjectionMode: "structured_block",
            promptMessages: [
              {
                id: "pm-1",
                role: "system",
                content: "请基于检索上下文输出结构化技术报告，包含：架构总览、关键文件清单、风险点与改造建议。",
              },
            ],
            x: 0,
            y: 0,
          },
          {
            id: agentId,
            kind: "material",
            materialKey: "employee",
            theme: "green",
            title: "架构分析专家",
            stageTask: "结合检索结果分析「{{topic}}」的现状与改进方案，并给出准确的文件引用。",
            employeeId: fallbackEmployeeId,
            acceptanceEnabled: false,
            x: 0,
            y: 0,
          },
          {
            id: endId,
            kind: "end",
            title: "结束",
            x: 0,
            y: 0,
            endOutputTemplate: "# {{topic}} 分析报告\n\n{{last_output}}",
            endOutputVariables: [],
          },
        ],
        edges: [
          { id: uid("edge"), source: startId, target: kbId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: kbId, target: promptId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: promptId, target: agentId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: agentId, target: endId, sourcePort: "right", targetPort: "left" },
        ],
      });
    },
  },
  {
    id: "preset-branch-routing",
    name: "条件分支多路路由流",
    category: "智能分析",
    description: "先由预分类节点评估任务复杂度或优先级，通过条件分支动态路由至快速通道或深度专家处理路径。",
    badges: ["条件路由", "多出口"],
    nodePreview: ["开始", "分类评估", "条件分支", "紧急处理 / 常规处理", "结束"],
    buildSnapshot: (fallbackEmployeeId) => {
      const startId = uid("start");
      const triageId = uid("node-employee");
      const branchId = uid("node-branch");
      const fastId = uid("node-employee");
      const normalId = uid("node-employee");
      const endId = uid("end");
      return autoLayoutCanvasSnapshot({
        nodes: [
          {
            id: startId,
            kind: "start",
            title: "开始",
            x: 0,
            y: 0,
            workflowVariables: [
              { name: "severity", label: "严重等级", type: "select", options: ["high", "normal"], defaultValue: "normal" },
            ],
          },
          {
            id: triageId,
            kind: "material",
            materialKey: "employee",
            theme: "green",
            title: "问题预分类",
            stageTask: "快速分析问题影响面并判断是否为高优先级阻塞项（当前等级：{{severity}}）。",
            employeeId: fallbackEmployeeId,
            acceptanceEnabled: false,
            x: 0,
            y: 0,
          },
          {
            id: branchId,
            kind: "material",
            materialKey: "branch",
            theme: "purple",
            title: "优先级分流",
            branchCriteria: "按严重等级或上阶段输出关键字进行路由",
            branchConditions: [
              {
                id: "bc-high",
                label: "高优先级",
                portId: "branch-high",
                kind: "rules",
                logic: "or",
                rules: [
                  { source: "variable", key: "severity", operator: "eq", value: "high" },
                  { source: "last_output", operator: "contains", value: "P0" },
                ],
              },
              {
                id: "bc-default",
                label: "常规路径",
                portId: "else",
                kind: "default",
                logic: "and",
                rules: [],
              },
            ],
            x: 0,
            y: 0,
          },
          {
            id: fastId,
            kind: "material",
            materialKey: "employee",
            theme: "green",
            title: "紧急修复专班",
            stageTask: "立即定位根因、给出最小安全修复补丁并验证回归。",
            employeeId: fallbackEmployeeId,
            acceptanceEnabled: false,
            x: 0,
            y: 0,
          },
          {
            id: normalId,
            kind: "material",
            materialKey: "employee",
            theme: "green",
            title: "常规排期处理",
            stageTask: "整理技术方案、评估改动范围并按标准流程实现。",
            employeeId: fallbackEmployeeId,
            acceptanceEnabled: false,
            x: 0,
            y: 0,
          },
          {
            id: endId,
            kind: "end",
            title: "结束",
            x: 0,
            y: 0,
            endOutputTemplate: "{{last_output}}",
            endOutputVariables: [],
          },
        ],
        edges: [
          { id: uid("edge"), source: startId, target: triageId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: triageId, target: branchId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: branchId, target: fastId, sourcePort: "branch-high", targetPort: "left", label: "高优先级" },
          { id: uid("edge"), source: branchId, target: normalId, sourcePort: "else", targetPort: "left", label: "常规路径" },
          { id: uid("edge"), source: fastId, target: endId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: normalId, target: endId, sourcePort: "right", targetPort: "left" },
        ],
      });
    },
  },
  {
    id: "preset-test-fix-loop",
    name: "自动测试与修复循环流",
    category: "质量验收",
    description: "利用循环 + Shell 代码执行 + 变量赋值 + 修复智能体，持续迭代直到测试通过或达到最大轮次。",
    badges: ["循环迭代", "自动修复"],
    nodePreview: ["开始", "循环控制器", "执行测试", "记录状态", "修复 Agent", "结束"],
    buildSnapshot: (fallbackEmployeeId) => {
      const startId = uid("start");
      const loopId = uid("loop");
      const codeId = uid("node-code");
      const varId = uid("node-variable");
      const fixId = uid("node-employee");
      const endId = uid("end");
      return autoLayoutCanvasSnapshot({
        nodes: [
          {
            id: startId,
            kind: "start",
            title: "开始",
            x: 0,
            y: 0,
            workflowVariables: [
              { name: "test_cmd", label: "测试命令", type: "string", defaultValue: "bun test" },
            ],
          },
          {
            id: loopId,
            kind: "loop",
            title: "测试修复循环",
            loopMaxIterations: 3,
            loopVariables: [{ name: "fix_status", label: "修复状态", defaultValue: "pending" }],
            loopExitConditions: [
              {
                id: "exit-pass",
                label: "测试全部通过",
                portId: "loop-exit-0",
                kind: "rules",
                logic: "and",
                rules: [{ source: "last_output", operator: "contains", value: "ALL_PASS" }],
              },
            ],
            x: 0,
            y: 0,
          },
          {
            id: codeId,
            kind: "material",
            materialKey: "code",
            theme: "magenta",
            title: "运行测试套件",
            codeMode: "command",
            codeLanguage: "shell",
            codeSource: "{{test_cmd}}",
            codeTimeoutSeconds: 120,
            x: 0,
            y: 0,
          },
          {
            id: varId,
            kind: "material",
            materialKey: "variable",
            theme: "cyan",
            title: "记录本轮日志",
            variableAssignments: [
              { id: "va-1", variable: "last_test_log", operation: "set", value: "{{last_output}}" },
            ],
            x: 0,
            y: 0,
          },
          {
            id: fixId,
            kind: "material",
            materialKey: "employee",
            theme: "green",
            title: "自动修复 Agent",
            stageTask: "第 {{loop_iteration}} 轮修复：分析最近测试输出，修复失败用例；若测试已全部通过请在结尾输出 ALL_PASS。",
            employeeId: fallbackEmployeeId,
            acceptanceEnabled: false,
            x: 0,
            y: 0,
          },
          {
            id: endId,
            kind: "end",
            title: "结束",
            x: 0,
            y: 0,
            endOutputTemplate: "自动修复流程结束：\n\n{{last_output}}",
            endOutputVariables: [],
          },
        ],
        edges: [
          { id: uid("edge"), source: startId, target: loopId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: loopId, target: codeId, sourcePort: "loop-body", targetPort: "left", label: "循环体" },
          { id: uid("edge"), source: codeId, target: varId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: varId, target: fixId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: fixId, target: loopId, sourcePort: "top", targetPort: "loop-back-in", label: "返回循环" },
          { id: uid("edge"), source: loopId, target: endId, sourcePort: "loop-next", targetPort: "left", label: "下一步" },
        ],
      });
    },
  },
  {
    id: "preset-human-webhook",
    name: "人工审批与 Webhook 通知流",
    category: "自动化集成",
    description: "适用于发布审批、变更通知等高敏感场景：智能体生成方案 → 人工审批（通过/驳回） → HTTP Webhook 推送通知。",
    badges: ["人工介入", "Webhook"],
    nodePreview: ["开始", "方案生成", "人工审批", "HTTP 通知", "结束"],
    buildSnapshot: (fallbackEmployeeId) => {
      const startId = uid("start");
      const planId = uid("node-employee");
      const humanId = uid("node-human");
      const httpId = uid("node-http");
      const endId = uid("end");
      return autoLayoutCanvasSnapshot({
        nodes: [
          {
            id: startId,
            kind: "start",
            title: "开始",
            x: 0,
            y: 0,
            workflowVariables: [
              { name: "release_version", label: "发布版本", type: "string", defaultValue: "v2.0.0" },
              { name: "webhook_url", label: "通知 Webhook", type: "string", defaultValue: "https://hooks.example.com/release" },
            ],
          },
          {
            id: planId,
            kind: "material",
            materialKey: "employee",
            theme: "green",
            title: "生成变更方案",
            stageTask: "为版本 {{release_version}} 整理发布清单、风险评估与回滚预案。",
            employeeId: fallbackEmployeeId,
            acceptanceEnabled: false,
            x: 0,
            y: 0,
          },
          {
            id: humanId,
            kind: "material",
            materialKey: "human",
            theme: "amber",
            title: "发布人工审批",
            humanPrompt: "请审阅版本 {{release_version}} 的发布方案与回滚预案，确认是否允许推送发布通知。",
            humanApprovalMode: "approve_reject",
            humanAssigneeHint: "发布负责人",
            humanTimeoutMinutes: 60,
            x: 0,
            y: 0,
          },
          {
            id: httpId,
            kind: "material",
            materialKey: "http",
            theme: "blue",
            title: "推送 Webhook 通知",
            httpMethod: "POST",
            httpUrl: "{{webhook_url}}",
            httpHeaders: [{ id: "hdr-1", key: "Content-Type", value: "application/json" }],
            httpBody: '{\n  "version": "{{release_version}}",\n  "summary": "{{last_output}}"\n}',
            httpTimeoutSeconds: 30,
            httpResponseVariable: "notify_result",
            httpContinueOnError: true,
            x: 0,
            y: 0,
          },
          {
            id: endId,
            kind: "end",
            title: "结束",
            x: 0,
            y: 0,
            endOutputTemplate: "版本 {{release_version}} 审批流程已完成。",
            endOutputVariables: [],
          },
        ],
        edges: [
          { id: uid("edge"), source: startId, target: planId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: planId, target: humanId, sourcePort: "right", targetPort: "left" },
          { id: uid("edge"), source: humanId, target: httpId, sourcePort: "if", targetPort: "left", label: "通过" },
          { id: uid("edge"), source: humanId, target: planId, sourcePort: "else", targetPort: "top", label: "驳回" },
          { id: uid("edge"), source: httpId, target: endId, sourcePort: "right", targetPort: "left" },
        ],
      });
    },
  },
];
