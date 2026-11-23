export type WorkflowVariableValueType = "string" | "number" | "boolean" | "select";

export type WorkflowVariableAssignOperation = "set" | "append" | "clear";

export interface WorkflowVariableAssignment {
  id: string;
  variable: string;
  operation: WorkflowVariableAssignOperation;
  value: string;
}

export type WorkflowHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface WorkflowHttpHeader {
  id: string;
  key: string;
  value: string;
}

export interface WorkflowHttpRequestConfig {
  method: WorkflowHttpMethod;
  url: string;
  headers: WorkflowHttpHeader[];
  body: string;
  timeoutSeconds?: number;
  responseVariable?: string;
  continueOnError: boolean;
}

export const DEFAULT_WORKFLOW_HTTP_CONFIG: WorkflowHttpRequestConfig = {
  method: "POST",
  url: "",
  headers: [{ id: "hdr-1", key: "Content-Type", value: "application/json" }],
  body: "",
  timeoutSeconds: 30,
  responseVariable: "http_response",
  continueOnError: false,
};

export type WorkflowHumanApprovalMode = "approve_reject" | "confirm_only";

export interface WorkflowHumanApprovalConfig {
  prompt: string;
  approvalMode: WorkflowHumanApprovalMode;
  assigneeHint?: string;
  timeoutMinutes?: number;
}

export const DEFAULT_WORKFLOW_HUMAN_CONFIG: WorkflowHumanApprovalConfig = {
  prompt: "请审核上一阶段的产出内容，确认是否继续执行后续流程。",
  approvalMode: "approve_reject",
  assigneeHint: "",
  timeoutMinutes: 60,
};

export interface WorkflowEndOutputVariable {
  id: string;
  name: string;
  value: string;
}

export interface WorkflowEndOutputConfig {
  outputTemplate: string;
  outputVariables: WorkflowEndOutputVariable[];
}

export const DEFAULT_WORKFLOW_END_OUTPUT_CONFIG: WorkflowEndOutputConfig = {
  outputTemplate: "",
  outputVariables: [],
};

export type WorkflowNoteColor = "yellow" | "blue" | "green" | "pink";

export type WorkflowNotifyChannel = "all" | "dingtalk" | "feishu" | "wecom" | "telegram";

export interface WorkflowNotifyConfig {
  channel: WorkflowNotifyChannel;
  title: string;
  message: string;
  continueOnError: boolean;
}

export const DEFAULT_WORKFLOW_NOTIFY_CONFIG: WorkflowNotifyConfig = {
  channel: "all",
  title: "Wise 工作流通知",
  message: "阶段产出：\n{{last_output}}",
  continueOnError: true,
};
