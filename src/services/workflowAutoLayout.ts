import type { CanvasNodeItem, CanvasSnapshot } from "../components/workflowGraph/workflowX6CanvasShared";
import {
  FLOW_NODE_HEIGHT,
  FLOW_NODE_WIDTH,
  LOOP_NODE_HEIGHT,
  LOOP_NODE_WIDTH,
  MATERIAL_NODE_HEIGHT,
  MATERIAL_NODE_WIDTH,
  NOTE_NODE_HEIGHT,
  NOTE_NODE_WIDTH,
  getEmployeeNodeHeight,
  isAgentMaterialKey,
} from "../components/workflowGraph/workflowX6CanvasShared";

export type WorkflowLayoutDirection = "LR" | "TB";

export interface WorkflowAutoLayoutOptions {
  direction?: WorkflowLayoutDirection;
  rankGap?: number;
  nodeGap?: number;
  originX?: number;
  originY?: number;
}

export function getCanvasNodeSize(node: CanvasNodeItem): { width: number; height: number } {
  if (node.kind === "start" || node.kind === "end") {
    return { width: FLOW_NODE_WIDTH, height: FLOW_NODE_HEIGHT };
  }
  if (node.kind === "loop") {
    return { width: LOOP_NODE_WIDTH, height: LOOP_NODE_HEIGHT };
  }
  if (node.kind === "material" && node.materialKey === "note") {
    return { width: NOTE_NODE_WIDTH, height: NOTE_NODE_HEIGHT };
  }
  if (node.kind === "material" && isAgentMaterialKey(node.materialKey)) {
    return { width: MATERIAL_NODE_WIDTH, height: getEmployeeNodeHeight(node) };
  }
  return { width: MATERIAL_NODE_WIDTH, height: MATERIAL_NODE_HEIGHT };
}

/**
 * 拓扑分层自动布局（支持水平 LR 与垂直 TB）。
 * - 自动忽略回环边（loop-back / loop-back-in / 环路回退边）防止死循环；
 * - 便签节点（note）不参与主流程排布，整齐放置在主画布下方；
 * - 根据各节点真实宽高计算间距，避免卡片重叠。
 */
export function autoLayoutCanvasSnapshot(
  snapshot: CanvasSnapshot,
  options: WorkflowAutoLayoutOptions = {},
): CanvasSnapshot {
  const direction = options.direction ?? "LR";
  const rankGap = options.rankGap ?? 96;
  const nodeGap = options.nodeGap ?? 44;
  const originX = options.originX ?? 72;
  const originY = options.originY ?? 72;

  const noteNodes = snapshot.nodes.filter((n) => n.kind === "material" && n.materialKey === "note");
  const flowNodes = snapshot.nodes.filter((n) => !(n.kind === "material" && n.materialKey === "note"));
  if (flowNodes.length === 0) {
    return { nodes: snapshot.nodes.map((n) => ({ ...n })), edges: snapshot.edges.map((e) => ({ ...e })) };
  }

  const nodeById = new Map(flowNodes.map((n) => [n.id, n] as const));
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const node of flowNodes) {
    outgoing.set(node.id, []);
    incoming.set(node.id, []);
  }

  for (const edge of snapshot.edges) {
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    if (edge.source === edge.target) continue;
    if (edge.sourcePort === "loop-back" || edge.targetPort === "loop-back-in") continue;
    outgoing.get(edge.source)!.push(edge.target);
    incoming.get(edge.target)!.push(edge.source);
  }

  const startNode = flowNodes.find((n) => n.kind === "start");
  const roots = startNode
    ? [startNode.id]
    : flowNodes.filter((n) => (incoming.get(n.id)?.length ?? 0) === 0).map((n) => n.id);
  if (roots.length === 0) {
    roots.push(flowNodes[0].id);
  }

  const dfsState = new Map<string, 0 | 1 | 2>();
  const dagEdges = new Map<string, string[]>();
  for (const node of flowNodes) dagEdges.set(node.id, []);

  function buildDag(id: string) {
    dfsState.set(id, 1);
    for (const nextId of outgoing.get(id) ?? []) {
      const state = dfsState.get(nextId) ?? 0;
      if (state === 1) continue;
      dagEdges.get(id)!.push(nextId);
      if (state === 0) buildDag(nextId);
    }
    dfsState.set(id, 2);
  }

  for (const r of roots) {
    if ((dfsState.get(r) ?? 0) === 0) buildDag(r);
  }
  for (const node of flowNodes) {
    if ((dfsState.get(node.id) ?? 0) === 0) buildDag(node.id);
  }

  const indeg = new Map<string, number>();
  for (const node of flowNodes) indeg.set(node.id, 0);
  for (const [, nexts] of dagEdges) {
    for (const target of nexts) {
      indeg.set(target, (indeg.get(target) ?? 0) + 1);
    }
  }

  const rankById = new Map<string, number>();
  const queue: string[] = [];
  for (const node of flowNodes) {
    if ((indeg.get(node.id) ?? 0) === 0) {
      rankById.set(node.id, node.kind === "start" ? 0 : 1);
      queue.push(node.id);
    }
  }
  if (startNode) rankById.set(startNode.id, 0);

  while (queue.length > 0) {
    const id = queue.shift()!;
    const currentRank = rankById.get(id) ?? 0;
    for (const nextId of dagEdges.get(id) ?? []) {
      const candidate = currentRank + 1;
      if (candidate > (rankById.get(nextId) ?? -1)) {
        rankById.set(nextId, candidate);
      }
      const remaining = (indeg.get(nextId) ?? 1) - 1;
      indeg.set(nextId, remaining);
      if (remaining === 0) queue.push(nextId);
    }
  }

  let maxRank = 0;
  for (const node of flowNodes) {
    const r = rankById.get(node.id) ?? 0;
    if (node.kind !== "end" && r > maxRank) maxRank = r;
  }
  for (const node of flowNodes) {
    if (node.kind === "end") {
      const cur = rankById.get(node.id) ?? maxRank + 1;
      rankById.set(node.id, Math.max(cur, maxRank + 1));
    } else if (!rankById.has(node.id)) {
      rankById.set(node.id, 1);
    }
  }

  const layers = new Map<number, CanvasNodeItem[]>();
  for (const node of flowNodes) {
    const r = rankById.get(node.id) ?? 0;
    const list = layers.get(r) ?? [];
    list.push(node);
    layers.set(r, list);
  }

  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
  const orderInLayer = new Map<string, number>();
  const reverseDag = new Map<string, string[]>();
  for (const [src, targets] of dagEdges) {
    for (const t of targets) {
      const arr = reverseDag.get(t) ?? [];
      arr.push(src);
      reverseDag.set(t, arr);
    }
  }

  for (const rank of sortedRanks) {
    const list = layers.get(rank)!;
    list.sort((a, b) => {
      const aParents = reverseDag.get(a.id) ?? [];
      const bParents = reverseDag.get(b.id) ?? [];
      const aScore =
        aParents.length > 0
          ? aParents.reduce((sum, p) => sum + (orderInLayer.get(p) ?? 0), 0) / aParents.length
          : a.y;
      const bScore =
        bParents.length > 0
          ? bParents.reduce((sum, p) => sum + (orderInLayer.get(p) ?? 0), 0) / bParents.length
          : b.y;
      return aScore - bScore || a.id.localeCompare(b.id);
    });
    list.forEach((node, idx) => orderInLayer.set(node.id, idx));
  }

  const posById = new Map<string, { x: number; y: number }>();
  let maxFlowBottom = originY;

  if (direction === "LR") {
    const layerStats = sortedRanks.map((rank) => {
      const list = layers.get(rank)!;
      const maxWidth = Math.max(...list.map((n) => getCanvasNodeSize(n).width));
      const totalHeight =
        list.reduce((sum, n) => sum + getCanvasNodeSize(n).height, 0) + Math.max(0, list.length - 1) * nodeGap;
      return { rank, list, maxWidth, totalHeight };
    });
    const maxTotalHeight = Math.max(...layerStats.map((s) => s.totalHeight), 160);
    let cursorX = originX;
    for (const { list, maxWidth, totalHeight } of layerStats) {
      let cursorY = originY + Math.round((maxTotalHeight - totalHeight) / 2);
      for (const node of list) {
        const size = getCanvasNodeSize(node);
        const xOffset = Math.round((maxWidth - size.width) / 2);
        posById.set(node.id, { x: cursorX + xOffset, y: cursorY });
        cursorY += size.height + nodeGap;
        maxFlowBottom = Math.max(maxFlowBottom, cursorY);
      }
      cursorX += maxWidth + rankGap;
    }
  } else {
    const layerStats = sortedRanks.map((rank) => {
      const list = layers.get(rank)!;
      const maxHeight = Math.max(...list.map((n) => getCanvasNodeSize(n).height));
      const totalWidth =
        list.reduce((sum, n) => sum + getCanvasNodeSize(n).width, 0) + Math.max(0, list.length - 1) * nodeGap;
      return { rank, list, maxHeight, totalWidth };
    });
    const maxTotalWidth = Math.max(...layerStats.map((s) => s.totalWidth), 240);
    let cursorY = originY;
    for (const { list, maxHeight, totalWidth } of layerStats) {
      let cursorX = originX + Math.round((maxTotalWidth - totalWidth) / 2);
      for (const node of list) {
        const size = getCanvasNodeSize(node);
        const yOffset = Math.round((maxHeight - size.height) / 2);
        posById.set(node.id, { x: cursorX, y: cursorY + yOffset });
        cursorX += size.width + nodeGap;
      }
      cursorY += maxHeight + rankGap;
      maxFlowBottom = Math.max(maxFlowBottom, cursorY);
    }
  }

  noteNodes.forEach((note, idx) => {
    posById.set(note.id, {
      x: originX + idx * (NOTE_NODE_WIDTH + 24),
      y: maxFlowBottom + 36,
    });
  });

  return {
    nodes: snapshot.nodes.map((node) => {
      const nextPos = posById.get(node.id);
      return nextPos ? { ...node, x: nextPos.x, y: nextPos.y } : { ...node };
    }),
    edges: snapshot.edges.map((edge) => ({ ...edge })),
  };
}
