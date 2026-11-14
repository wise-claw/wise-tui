import { invoke } from "@tauri-apps/api/core";

export interface SearxngProbeResult {
  ok: boolean;
  url: string;
  resultCount: number;
  unresponsiveEngineCount: number;
  elapsedMs: number;
  message: string;
}

/** Probe the public SearXNG JSON API before installing the MCP adapter. */
export async function testSearxngInstance(url: string): Promise<SearxngProbeResult> {
  return invoke<SearxngProbeResult>("test_searxng_instance", { url });
}
