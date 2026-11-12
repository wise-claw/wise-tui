import { lazyWithRetry } from "../../utils/lazyWithRetry";


export const ClaudeModelTopbarPanelLazy = lazyWithRetry(() =>
  import("./ClaudeModelTopbarPanel").then((module) => ({ default: module.ClaudeModelTopbarPanel })),
);
