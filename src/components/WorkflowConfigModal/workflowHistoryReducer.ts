import type { CanvasSnapshot } from "../workflowGraph/workflowX6CanvasShared";

export const MAX_WORKFLOW_HISTORY_STEPS = 50;
export const COALESCE_WINDOW_MS = 800;

export interface WorkflowHistoryState {
  past: CanvasSnapshot[];
  present: CanvasSnapshot;
  future: CanvasSnapshot[];
  lastCommitTime: number;
  lastTopologyKey: string;
  /** Monotonic version incremented on undo/redo/reset/external replace to distinguish from local canvas edits */
  revision: number;
}

export type WorkflowHistoryAction =
  | { type: "reset"; snapshot: CanvasSnapshot }
  | { type: "commit"; snapshot: CanvasSnapshot; now?: number; forceNewStep?: boolean }
  | { type: "undo" }
  | { type: "redo" };

function cloneSnapshot(snapshot: CanvasSnapshot): CanvasSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as CanvasSnapshot;
}

export function snapshotFingerprint(snapshot: CanvasSnapshot): string {
  return JSON.stringify(snapshot);
}

function topologyKeyOf(snapshot: CanvasSnapshot): string {
  return `${snapshot.nodes.map((n) => n.id).join(",")}|${snapshot.edges.map((e) => e.id).join(",")}`;
}

export function createWorkflowHistoryState(initial: CanvasSnapshot): WorkflowHistoryState {
  const cloned = cloneSnapshot(initial);
  return {
    past: [],
    present: cloned,
    future: [],
    lastCommitTime: 0,
    lastTopologyKey: topologyKeyOf(cloned),
    revision: 0,
  };
}

export function workflowHistoryReducer(
  state: WorkflowHistoryState,
  action: WorkflowHistoryAction,
): WorkflowHistoryState {
  switch (action.type) {
    case "reset": {
      const cloned = cloneSnapshot(action.snapshot);
      return {
        past: [],
        present: cloned,
        future: [],
        lastCommitTime: 0,
        lastTopologyKey: topologyKeyOf(cloned),
        revision: state.revision + 1,
      };
    }

    case "commit": {
      const cloned = cloneSnapshot(action.snapshot);
      // Skip no-op commits (e.g. clicking a node without dragging or editing)
      if (snapshotFingerprint(cloned) === snapshotFingerprint(state.present)) {
        return state;
      }
      const now = action.now ?? Date.now();
      const topologyKey = topologyKeyOf(cloned);
      const shouldCoalesce =
        !action.forceNewStep &&
        state.past.length > 0 &&
        state.lastTopologyKey === topologyKey &&
        now - state.lastCommitTime < COALESCE_WINDOW_MS;

      const nextPast = shouldCoalesce
        ? state.past
        : [...state.past.slice(-(MAX_WORKFLOW_HISTORY_STEPS - 1)), state.present];

      return {
        past: nextPast,
        present: cloned,
        future: [],
        lastCommitTime: now,
        lastTopologyKey: topologyKey,
        revision: state.revision + 1,
      };
    }

    case "undo": {
      if (state.past.length === 0) return state;
      const previous = state.past[state.past.length - 1];
      return {
        past: state.past.slice(0, -1),
        present: cloneSnapshot(previous),
        future: [...state.future.slice(-(MAX_WORKFLOW_HISTORY_STEPS - 1)), state.present],
        lastCommitTime: 0,
        lastTopologyKey: topologyKeyOf(previous),
        revision: state.revision + 1,
      };
    }

    case "redo": {
      if (state.future.length === 0) return state;
      const next = state.future[state.future.length - 1];
      return {
        past: [...state.past.slice(-(MAX_WORKFLOW_HISTORY_STEPS - 1)), state.present],
        present: cloneSnapshot(next),
        future: state.future.slice(0, -1),
        lastCommitTime: 0,
        lastTopologyKey: topologyKeyOf(next),
        revision: state.revision + 1,
      };
    }
  }
}
