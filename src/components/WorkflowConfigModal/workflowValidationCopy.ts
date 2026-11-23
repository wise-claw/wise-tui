export function getWorkflowValidationGroupTitle(code: string): string {
  if (code.includes("EDGE")) return "连线错误";
  if (code.includes("NODE") || code.includes("UNREACHABLE") || code.includes("AGENT")) return "节点错误";
  if (code.includes("START") || code.includes("APPROVAL") || code.includes("END")) return "委派结构错误";
  return "其他错误";
}

export function getWorkflowValidationSuggestion(code: string): string {
  const suggestions: Record<string, string> = {
    WF_GRAPH_INVALID_FORMAT: "请确认画布数据为对象结构，包含节点和连线字段。",
    WF_GRAPH_NODES_INVALID: "请检查 nodes 是否为数组。",
    WF_GRAPH_NODES_EMPTY: "请至少添加一个开始节点和一个智能体阶段。",
    WF_GRAPH_NODE_ID_MISSING: "请为该节点填写唯一 id。",
    WF_GRAPH_NODE_ID_DUPLICATED: "请修改重复节点 id，保证每个节点 id 唯一。",
    WF_GRAPH_NODE_TYPE_MISSING: "请为该节点指定开始、阶段或结束类型。",
    WF_GRAPH_EDGES_INVALID: "请检查 edges 是否为数组。",
    WF_GRAPH_EDGES_EMPTY: "请至少连接一条边，形成有效委派路径。",
    WF_GRAPH_EDGE_ID_MISSING: "请为该边填写唯一 id。",
    WF_GRAPH_EDGE_ID_DUPLICATED: "请修改重复边 id，保证每条边 id 唯一。",
    WF_GRAPH_EDGE_ENDPOINT_MISSING: "请补全边的 source 与 target。",
    WF_GRAPH_EDGE_SOURCE_NOT_FOUND: "请将该边连接到存在的源节点。",
    WF_GRAPH_EDGE_TARGET_NOT_FOUND: "请将该边连接到存在的目标节点。",
    WF_GRAPH_START_MISSING: "请添加一个开始节点作为工作流入口。",
    WF_GRAPH_START_DUPLICATED: "请只保留一个 start 节点。",
    WF_GRAPH_APPROVAL_INCOMING_MISSING: "请为智能体阶段添加至少一条入边。",
    WF_GRAPH_APPROVAL_OUTGOING_MISSING: "请为智能体阶段添加至少一条出边。",
    WF_GRAPH_LOOP_BODY_MISSING: "请从循环节点的「循环体」出口连接到循环内首个节点。",
    WF_GRAPH_LOOP_NEXT_MISSING: "请从循环节点的「下一步」出口连接到循环结束后的节点。",
    WF_GRAPH_LOOP_MAX_INVALID: "循环最大次数须在 1–100 之间。",
    WF_GRAPH_END_MISSING: "请添加至少一个结束节点。",
    WF_GRAPH_END_UNREACHABLE: "从「开始」无法到达「结束」，请检查连线是否形成完整路径。",
    WF_GRAPH_NODE_UNREACHABLE: "该节点从「开始」不可达，可能是孤岛节点，请接入主流程。",
    WF_GRAPH_AGENT_EMPLOYEE_MISSING: "请为智能体阶段绑定执行角色。",
    WF_GRAPH_MULTI_OUTGOING_WITHOUT_BRANCH: "该节点有多条出边但未使用条件分支，运行时只会走第一条边。",
    WF_GRAPH_HTTP_URL_MISSING: "请选中该 HTTP 节点并填写完整的请求地址（支持 {{变量}}）。",
    WF_GRAPH_HUMAN_OUTGOING_MISSING: "请为人工审批节点连接「通过」或后续节点的出边。",
    WF_GRAPH_NOTIFY_OUTGOING_MISSING: "请为通道通知节点连接后续出边（例如连接到结束或下一阶段）。",
  };
  return suggestions[code] ?? "请根据错误提示修正节点/边配置后重试发布。";
}
