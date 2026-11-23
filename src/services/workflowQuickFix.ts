import type { CanvasEdgeItem, CanvasNodeItem, CanvasSnapshot } from "../components/workflowGraph/workflowX6CanvasShared";
import { isAgentMaterialKey } from "../components/workflowGraph/workflowX6CanvasShared";
import type { WorkflowGraphValidationError } from "./workflowGraphs";

const AUTO_FIXABLE_CODES = new Set<string>([
  "WF_GRAPH_START_MISSING",
  "WF_GRAPH_END_MISSING",
  "WF_GRAPH_AGENT_EMPLOYEE_MISSING",
  "WF_GRAPH_APPROVAL_OUTGOING_MISSING",
  "WF_GRAPH_HUMAN_OUTGOING_MISSING",
  "WF_GRAPH_NOTIFY_OUTGOING_MISSING",
  "WF_GRAPH_EDGE_SOURCE_NOT_FOUND",
  "WF_GRAPH_EDGE_TARGET_NOT_FOUND",
  "WF_GRAPH_EDGE_ENDPOINT_MISSING",
]);

export function canAutoFixValidationError(
  error: WorkflowGraphValidationError,
  fallbackEmployeeId?: string,
): boolean {
  if (!AUTO_FIXABLE_CODES.has(error.code)) return false;
  if (error.code === "WF_GRAPH_AGENT_EMPLOYEE_MISSING") {
    return Boolean(fallbackEmployeeId?.trim());
  }
  return true;
}

export interface WorkflowQuickFixResult {
  snapshot: CanvasSnapshot;
  fixedCount: number;
  summary: string;
}

function makeEdgeId(): string {
  return `edge-fix-${crypto.randomUUID().slice(0, 8)}`;
}

function defaultOutgoingPortForNode(node: CanvasNodeItem): { sourcePort: string; label?: string } {
  if (node.kind === "loop") return { sourcePort: "loop-next", label: "下一步" };
  if (
    node.materialKey === "gateway" ||
    (node.materialKey === "employee" && Boolean(node.acceptanceEnabled)) ||
    (node.materialKey === "human" && node.humanApprovalMode !== "confirm_only")
  ) {
    return { sourcePort: "if", label: "通过" };
  }
  return { sourcePort: "right" };
}

/**
 * 纯函数：针对常见工作流图结构校验错误执行一键修复（返回新快照，支持撤销栈）。
 */
export function applyWorkflowValidationQuickFix(input: {
  snapshot: CanvasSnapshot;
  errors: WorkflowGraphValidationError[];
  fallbackEmployeeId?: string;
}): WorkflowQuickFixResult {
  let nodes: CanvasNodeItem[] = input.snapshot.nodes.map((n) => ({ ...n }));
  let edges: CanvasEdgeItem[] = input.snapshot.edges.map((e) => ({ ...e }));
  const fallbackEmp = input.fallbackEmployeeId?.trim() || "";
  const actions: string[] = [];
  let fixedCount = 0;

  const ensureEndNode = (): CanvasNodeItem => {
    const existing = nodes.find((n) => n.kind === "end");
    if (existing) return existing;
    const maxX = nodes.reduce((acc, n) => Math.max(acc, n.x), 80);
    const avgY =
      nodes.length > 0 ? Math.round(nodes.reduce((acc, n) => acc + n.y, 0) / nodes.length) : 160;
    const created: CanvasNodeItem = {
      id: `end-${crypto.randomUUID().slice(0, 8)}`,
      kind: "end",
      title: "结束",
      x: maxX + 260,
      y: avgY,
      endOutputTemplate: "{{last_output}}",
      endOutputVariables: [],
    };
    nodes = [...nodes, created];
    return created;
  };

  // 1. Prune broken edges first
  const brokenEdgeErrors = input.errors.filter(
    (e) =>
      e.code === "WF_GRAPH_EDGE_SOURCE_NOT_FOUND" ||
      e.code === "WF_GRAPH_EDGE_TARGET_NOT_FOUND" ||
      e.code === "WF_GRAPH_EDGE_ENDPOINT_MISSING",
  );
  if (brokenEdgeErrors.length > 0) {
    const nodeIds = new Set(nodes.map((n) => n.id));
    const before = edges.length;
    edges = edges.filter((e) => e.source && e.target && nodeIds.has(e.source) && nodeIds.has(e.target));
    const removed = before - edges.length;
    if (removed > 0) {
      fixedCount += removed;
      actions.push(`清理 ${removed} 条损坏连线`);
    }
  }

  // 2. Missing Start node
  if (input.errors.some((e) => e.code === "WF_GRAPH_START_MISSING") && !nodes.some((n) => n.kind === "start")) {
    const minX = nodes.reduce((acc, n) => Math.min(acc, n.x), 240);
    const avgY =
      nodes.length > 0 ? Math.round(nodes.reduce((acc, n) => acc + n.y, 0) / nodes.length) : 160;
    const startNode: CanvasNodeItem = {
      id: `start-${crypto.randomUUID().slice(0, 8)}`,
      kind: "start",
      title: "开始",
      x: Math.max(40, minX - 220),
      y: avgY,
      workflowVariables: [],
    };
    nodes = [startNode, ...nodes];
    const firstTarget = nodes.find((n) => n.id !== startNode.id && n.kind !== "end" && n.materialKey !== "note");
    if (firstTarget) {
      edges = [
        ...edges,
        { id: makeEdgeId(), source: startNode.id, target: firstTarget.id, sourcePort: "right", targetPort: "left" },
      ];
    }
    fixedCount += 1;
    actions.push("补充开始节点");
  }

  // 3. Missing End node
  if (input.errors.some((e) => e.code === "WF_GRAPH_END_MISSING") && !nodes.some((n) => n.kind === "end")) {
    const endNode = ensureEndNode();
    const sourcesWithOut = new Set(edges.map((e) => e.source));
    const terminalNodes = nodes.filter(
      (n) => n.id !== endNode.id && n.kind !== "start" && n.materialKey !== "note" && !sourcesWithOut.has(n.id),
    );
    for (const term of terminalNodes) {
      const { sourcePort, label } = defaultOutgoingPortForNode(term);
      edges = [
        ...edges,
        { id: makeEdgeId(), source: term.id, target: endNode.id, sourcePort, targetPort: "left", label },
      ];
    }
    fixedCount += 1;
    actions.push("补充结束节点");
  }

  // 4. Unbound Agent employee
  if (fallbackEmp) {
    const missingEmpNodeIds = new Set(
      input.errors
        .filter((e) => e.code === "WF_GRAPH_AGENT_EMPLOYEE_MISSING" && e.nodeId)
        .map((e) => e.nodeId as string),
    );
    if (missingEmpNodeIds.size > 0) {
      let bound = 0;
      nodes = nodes.map((n) => {
        if (missingEmpNodeIds.has(n.id) && n.kind === "material" && isAgentMaterialKey(n.materialKey) && !n.employeeId?.trim()) {
          bound += 1;
          return { ...n, employeeId: fallbackEmp };
        }
        return n;
      });
      if (bound > 0) {
        fixedCount += bound;
        actions.push(`为 ${bound} 个阶段绑定默认执行角色`);
      }
    }
  }

  // 5. Missing outgoing edge on Agent / Human / Notify nodes -> connect to End
  const missingOutNodeIds = new Set(
    input.errors
      .filter(
        (e) =>
          (e.code === "WF_GRAPH_APPROVAL_OUTGOING_MISSING" ||
            e.code === "WF_GRAPH_HUMAN_OUTGOING_MISSING" ||
            e.code === "WF_GRAPH_NOTIFY_OUTGOING_MISSING") &&
          e.nodeId,
      )
      .map((e) => e.nodeId as string),
  );
  if (missingOutNodeIds.size > 0) {
    const endNode = ensureEndNode();
    let connected = 0;
    for (const nodeId of missingOutNodeIds) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) continue;
      if (edges.some((e) => e.source === nodeId)) continue;
      const { sourcePort, label } = defaultOutgoingPortForNode(node);
      edges = [
        ...edges,
        { id: makeEdgeId(), source: nodeId, target: endNode.id, sourcePort, targetPort: "left", label },
      ];
      connected += 1;
    }
    if (connected > 0) {
      fixedCount += connected;
      actions.push(`为 ${connected} 个节点连接结束出口`);
    }
  }

  return {
    snapshot: { nodes, edges },
    fixedCount,
    summary: actions.length > 0 ? actions.join("、") : "暂无可自动修复的项",
  };
}
