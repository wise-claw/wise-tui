import type { WorkflowGraph, WorkflowGraphNode } from "../types";
import type { BranchEvaluationContext } from "./workflowBranchEvaluation";
import { workflowVariablesFromGraph } from "./workflowGraphRuntime";
import { formatPromptPassthroughBlockFromNode } from "./workflowPromptTemplate";
import { formatCodePassthroughBlockFromNode } from "./workflowCodeExecution";
import { formatKnowledgePassthroughBlockFromNode } from "./workflowKnowledgeRetrieval";
import { formatHttpPassthroughBlockFromNode } from "./workflowHttpRequest";

function passthroughContext(
  graph: WorkflowGraph | null | undefined,
  taskContent?: string,
  loopStack?: import("../types/workflowLoop").WorkflowLoopFrame[],
): BranchEvaluationContext {
  return {
    variables: graph ? workflowVariablesFromGraph(graph, loopStack) : {},
    taskContent,
  };
}

export function formatKnowledgePassthroughBlock(node: WorkflowGraphNode, ctx: BranchEvaluationContext): string {
  return formatKnowledgePassthroughBlockFromNode(node, ctx);
}

export function formatCodePassthroughBlock(node: WorkflowGraphNode, ctx: BranchEvaluationContext): string {
  return formatCodePassthroughBlockFromNode(node, ctx);
}

export function formatPassthroughBlockForNode(
  node: WorkflowGraphNode,
  graph?: WorkflowGraph | null,
  taskContent?: string,
  loopStack?: import("../types/workflowLoop").WorkflowLoopFrame[],
  runtimeVariables?: Record<string, string>,
): string {
  const baseCtx = passthroughContext(graph, taskContent, loopStack);
  const ctx: BranchEvaluationContext = {
    ...baseCtx,
    variables: {
      ...baseCtx.variables,
      ...(runtimeVariables ?? {}),
    },
  };
  if (node.type === "prompt") {
    return formatPromptPassthroughBlockFromNode(node, ctx);
  }
  if (node.type === "knowledge") return formatKnowledgePassthroughBlock(node, ctx);
  if (node.type === "code") return formatCodePassthroughBlock(node, ctx);
  if (node.type === "http") return formatHttpPassthroughBlockFromNode(node, ctx);
  return "";
}

export function isPassthroughGraphNodeType(type: WorkflowGraphNode["type"]): boolean {
  // code（尤其 Shell）由运行时停留并真实执行；http 作为结构化调用说明透传到下游。
  return type === "prompt" || type === "knowledge" || type === "http";
}
