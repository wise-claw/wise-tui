import type { WorkflowGraph, WorkflowGraphNode } from "../types";
import type { AcceptanceDecision } from "./workflow/acceptanceVerdict";
import {
  advanceWorkflowGraph,
  createWorkflowRuntimeState,
  workflowVariablesFromGraph,
  type WorkflowGraphRuntimeState,
  type WorkflowNodeDispatch,
} from "./workflowGraphRuntime";
import { humanConfigFromNodeData } from "./workflowHumanApproval";

export type DryRunStatus = "idle" | "waiting_input" | "completed" | "error";

export interface DryRunStepRecord {
  stepIndex: number;
  nodeId: string;
  nodeTitle: string;
  nodeType: WorkflowGraphNode["type"];
  requiresDecision: boolean;
  renderedInput: string;
  simulatedOutput?: string;
  decision?: AcceptanceDecision;
  traversedNodeIds: string[];
  variablesSnapshot: Record<string, string>;
  loopIteration?: number;
  status: "waiting" | "done" | "completed" | "error";
  error?: string;
  timestamp: number;
}

export interface WorkflowDryRunSession {
  status: DryRunStatus;
  startContent: string;
  runtimeState: WorkflowGraphRuntimeState | null;
  pendingDispatch: WorkflowNodeDispatch | null;
  pendingRequiresDecision: boolean;
  steps: DryRunStepRecord[];
  visitedNodeIds: string[];
  activeNodeId: string | null;
  endOutput?: string;
  error?: string;
}

export const MAX_DRY_RUN_AUTO_STEPS = 40;

function nodeRequiresDecision(node: WorkflowGraphNode | undefined): boolean {
  if (!node) return false;
  if (node.type === "approval") {
    return node.data.conditionElsePrompt?.trim() === "acceptance_enabled";
  }
  if (node.type === "human") {
    return humanConfigFromNodeData(node.data).approvalMode === "approve_reject";
  }
  return false;
}

function makeNodeTitle(graph: WorkflowGraph, nodeId: string): string {
  const node = graph.nodes.find((n) => n.id === nodeId);
  return node?.data.label?.trim() || nodeId;
}

function makeNodeType(graph: WorkflowGraph, nodeId: string): WorkflowGraphNode["type"] {
  return graph.nodes.find((n) => n.id === nodeId)?.type ?? "task";
}

function currentLoopIteration(state: WorkflowGraphRuntimeState): number | undefined {
  const stack = state.loopStack;
  if (!stack || stack.length === 0) return undefined;
  return stack[stack.length - 1]?.iteration;
}

function dedupeIds(base: string[], extra: string[]): string[] {
  const set = new Set(base);
  for (const id of extra) set.add(id);
  return Array.from(set);
}

/**
 * 启动一次工作流沙箱试运行：从开始节点推进到第一个可执行/等待决策的节点或直接结束。
 */
export function startWorkflowDryRun(params: {
  graph: WorkflowGraph;
  startContent: string;
  initialVariables?: Record<string, string>;
}): WorkflowDryRunSession {
  const { graph, startContent, initialVariables } = params;
  try {
    const initialState = createWorkflowRuntimeState(graph, initialVariables);
    const result = advanceWorkflowGraph({
      graph,
      state: initialState,
      startContent,
    });
    const visitedNodeIds = dedupeIds(initialState.trace, result.state.trace);
    const vars = workflowVariablesFromGraph(graph, result.state.loopStack, result.state.runtimeVariables);

    if (result.completed) {
      return {
        status: "completed",
        startContent,
        runtimeState: result.state,
        pendingDispatch: null,
        pendingRequiresDecision: false,
        steps: [
          {
            stepIndex: 1,
            nodeId: result.state.currentNodeId,
            nodeTitle: makeNodeTitle(graph, result.state.currentNodeId),
            nodeType: "end",
            requiresDecision: false,
            renderedInput: startContent,
            simulatedOutput: result.endOutput ?? "",
            traversedNodeIds: result.state.trace,
            variablesSnapshot: vars,
            status: "completed",
            timestamp: Date.now(),
          },
        ],
        visitedNodeIds,
        activeNodeId: result.state.currentNodeId,
        endOutput: result.endOutput ?? "",
      };
    }

    const dispatch = result.dispatch!;
    const targetNode = graph.nodes.find((n) => n.id === dispatch.nodeId);
    const requiresDecision = nodeRequiresDecision(targetNode);

    return {
      status: "waiting_input",
      startContent,
      runtimeState: result.state,
      pendingDispatch: dispatch,
      pendingRequiresDecision: requiresDecision,
      steps: [
        {
          stepIndex: 1,
          nodeId: dispatch.nodeId,
          nodeTitle: makeNodeTitle(graph, dispatch.nodeId),
          nodeType: makeNodeType(graph, dispatch.nodeId),
          requiresDecision,
          renderedInput: dispatch.input,
          traversedNodeIds: result.state.trace,
          variablesSnapshot: vars,
          loopIteration: currentLoopIteration(result.state),
          status: "waiting",
          timestamp: Date.now(),
        },
      ],
      visitedNodeIds,
      activeNodeId: dispatch.nodeId,
    };
  } catch (err) {
    return {
      status: "error",
      startContent,
      runtimeState: null,
      pendingDispatch: null,
      pendingRequiresDecision: false,
      steps: [],
      visitedNodeIds: [],
      activeNodeId: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 为当前等待节点提交模拟输出（及可选验收/审批结论），单步推进到下一节点。
 */
export function stepWorkflowDryRun(params: {
  graph: WorkflowGraph;
  session: WorkflowDryRunSession;
  simulatedOutput: string;
  acceptanceDecision?: AcceptanceDecision;
}): WorkflowDryRunSession {
  const { graph, session, simulatedOutput, acceptanceDecision } = params;
  if (session.status !== "waiting_input" || !session.runtimeState) {
    return session;
  }

  const prevTraceLen = session.runtimeState.trace.length;
  const finalizedSteps = session.steps.map((step, idx) =>
    idx === session.steps.length - 1
      ? {
          ...step,
          simulatedOutput,
          decision: acceptanceDecision,
          status: "done" as const,
        }
      : step,
  );

  try {
    const result = advanceWorkflowGraph({
      graph,
      state: session.runtimeState,
      startContent: session.startContent,
      lastOutput: simulatedOutput,
      acceptanceDecision,
    });
    const newTrace = result.state.trace.slice(prevTraceLen);
    const visitedNodeIds = dedupeIds(session.visitedNodeIds, result.state.trace);
    const vars = workflowVariablesFromGraph(graph, result.state.loopStack, result.state.runtimeVariables);

    if (result.completed) {
      return {
        ...session,
        status: "completed",
        runtimeState: result.state,
        pendingDispatch: null,
        pendingRequiresDecision: false,
        steps: [
          ...finalizedSteps,
          {
            stepIndex: finalizedSteps.length + 1,
            nodeId: result.state.currentNodeId,
            nodeTitle: makeNodeTitle(graph, result.state.currentNodeId),
            nodeType: "end",
            requiresDecision: false,
            renderedInput: simulatedOutput,
            simulatedOutput: result.endOutput ?? "",
            traversedNodeIds: newTrace.length > 0 ? newTrace : [result.state.currentNodeId],
            variablesSnapshot: vars,
            status: "completed",
            timestamp: Date.now(),
          },
        ],
        visitedNodeIds,
        activeNodeId: result.state.currentNodeId,
        endOutput: result.endOutput ?? "",
      };
    }

    const dispatch = result.dispatch!;
    const targetNode = graph.nodes.find((n) => n.id === dispatch.nodeId);
    const requiresDecision = nodeRequiresDecision(targetNode);

    return {
      ...session,
      status: "waiting_input",
      runtimeState: result.state,
      pendingDispatch: dispatch,
      pendingRequiresDecision: requiresDecision,
      steps: [
        ...finalizedSteps,
        {
          stepIndex: finalizedSteps.length + 1,
          nodeId: dispatch.nodeId,
          nodeTitle: makeNodeTitle(graph, dispatch.nodeId),
          nodeType: makeNodeType(graph, dispatch.nodeId),
          requiresDecision,
          renderedInput: dispatch.input,
          traversedNodeIds: newTrace.length > 0 ? newTrace : [dispatch.nodeId],
          variablesSnapshot: vars,
          loopIteration: currentLoopIteration(result.state),
          status: "waiting",
          timestamp: Date.now(),
        },
      ],
      visitedNodeIds,
      activeNodeId: dispatch.nodeId,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ...session,
      status: "error",
      steps: finalizedSteps.map((step, idx) =>
        idx === finalizedSteps.length - 1 ? { ...step, status: "error" as const, error: msg } : step,
      ),
      pendingDispatch: null,
      pendingRequiresDecision: false,
      error: msg,
    };
  }
}

/**
 * 一键自动模拟执行到底（带安全步数上限，防止循环死锁）。
 */
export function runWorkflowDryRunToCompletion(params: {
  graph: WorkflowGraph;
  startContent: string;
  initialVariables?: Record<string, string>;
  defaultDecision?: AcceptanceDecision;
  mockOutputBuilder?: (dispatch: WorkflowNodeDispatch, stepIndex: number) => string;
  maxSteps?: number;
}): WorkflowDryRunSession {
  const maxSteps = Math.max(1, Math.min(100, params.maxSteps ?? MAX_DRY_RUN_AUTO_STEPS));
  let session = startWorkflowDryRun({
    graph: params.graph,
    startContent: params.startContent,
    initialVariables: params.initialVariables,
  });
  let count = 0;
  while (session.status === "waiting_input" && session.pendingDispatch && count < maxSteps) {
    count += 1;
    const output = params.mockOutputBuilder
      ? params.mockOutputBuilder(session.pendingDispatch, count)
      : `[模拟产出 #${count}] ${session.pendingDispatch.employeeName || session.pendingDispatch.nodeId} 已完成执行`;
    session = stepWorkflowDryRun({
      graph: params.graph,
      session,
      simulatedOutput: output,
      acceptanceDecision: session.pendingRequiresDecision ? (params.defaultDecision ?? "pass") : undefined,
    });
  }
  if (session.status === "waiting_input" && count >= maxSteps) {
    return {
      ...session,
      status: "error",
      error: `已达到自动模拟最大步数上限（${maxSteps} 步），请检查循环终止条件或驳回回路。`,
    };
  }
  return session;
}
