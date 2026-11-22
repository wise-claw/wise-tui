import type { WorkflowGraph, WorkflowGraphEdge, WorkflowGraphNode } from "../types";

export const WORKFLOW_DSL_SCHEMA_VERSION = 1 as const;

export interface WorkflowDslDocument {
  schemaVersion: 1;
  exportedAt: string;
  workflow: {
    name: string;
    isDefault?: boolean;
    graph: WorkflowGraph;
  };
}

export interface WorkflowDslImportResult {
  ok: true;
  name: string;
  isDefault: boolean;
  graph: WorkflowGraph;
}

export interface WorkflowDslImportError {
  ok: false;
  error: string;
}

export type ParseWorkflowDslResult = WorkflowDslImportResult | WorkflowDslImportError;

export function exportWorkflowDsl(input: {
  name: string;
  isDefault?: boolean;
  graph: WorkflowGraph;
}): string {
  const doc: WorkflowDslDocument = {
    schemaVersion: WORKFLOW_DSL_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    workflow: {
      name: input.name.trim() || "未命名工作流",
      isDefault: Boolean(input.isDefault),
      graph: input.graph,
    },
  };
  return JSON.stringify(doc, null, 2);
}

function isValidNodeObject(raw: unknown): raw is WorkflowGraphNode {
  if (!raw || typeof raw !== "object") return false;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || !rec.id.trim()) return false;
  if (typeof rec.type !== "string" || !rec.type.trim()) return false;
  if (!rec.position || typeof rec.position !== "object") return false;
  const pos = rec.position as Record<string, unknown>;
  if (typeof pos.x !== "number" || !Number.isFinite(pos.x)) return false;
  if (typeof pos.y !== "number" || !Number.isFinite(pos.y)) return false;
  if (!rec.data || typeof rec.data !== "object") return false;
  return true;
}

function isValidEdgeObject(raw: unknown): raw is WorkflowGraphEdge {
  if (!raw || typeof raw !== "object") return false;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.source !== "string" || !rec.source.trim()) return false;
  if (typeof rec.target !== "string" || !rec.target.trim()) return false;
  return true;
}

function normalizeImportedGraph(raw: unknown): WorkflowGraph | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.nodes) || !Array.isArray(rec.edges)) return null;
  const nodes: WorkflowGraphNode[] = [];
  for (const item of rec.nodes) {
    if (!isValidNodeObject(item)) return null;
    nodes.push({
      ...item,
      id: item.id.trim(),
      data: {
        ...item.data,
        label: typeof item.data.label === "string" && item.data.label.trim() ? item.data.label : item.id.trim(),
      },
    });
  }
  const edges: WorkflowGraphEdge[] = [];
  rec.edges.forEach((item, index) => {
    if (!isValidEdgeObject(item)) return;
    edges.push({
      ...item,
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `edge-import-${index + 1}`,
      source: item.source.trim(),
      target: item.target.trim(),
    });
  });
  return { nodes, edges };
}

export function parseWorkflowDslJson(rawText: string, fallbackName = "导入的工作流"): ParseWorkflowDslResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: "导入内容为空，请粘贴或选择有效的 JSON 文件。" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `JSON 解析失败：${err instanceof Error ? err.message : "格式不正确"}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "JSON 顶层必须是对象。" };
  }
  const rec = parsed as Record<string, unknown>;

  if (rec.workflow && typeof rec.workflow === "object" && !Array.isArray(rec.workflow)) {
    const wf = rec.workflow as Record<string, unknown>;
    const graph = normalizeImportedGraph(wf.graph);
    if (!graph || graph.nodes.length === 0) {
      return { ok: false, error: "DSL 中的 workflow.graph 结构无效或不包含任何节点。" };
    }
    const name = typeof wf.name === "string" && wf.name.trim() ? wf.name.trim() : fallbackName;
    return {
      ok: true,
      name,
      isDefault: Boolean(wf.isDefault),
      graph,
    };
  }

  if (Array.isArray(rec.nodes) && Array.isArray(rec.edges)) {
    const graph = normalizeImportedGraph(rec);
    if (!graph || graph.nodes.length === 0) {
      return { ok: false, error: "工作流图中的节点结构无效或为空。" };
    }
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : fallbackName;
    return {
      ok: true,
      name,
      isDefault: false,
      graph,
    };
  }

  return { ok: false, error: "无法识别的工作流 JSON 格式，需要包含 workflow.graph 或 nodes/edges 字段。" };
}
