import { describe, expect, test } from "bun:test";
import { RECOMMENDED_MCP_SERVERS } from "./recommendedMcps";

describe("SearXNG recommended MCP", () => {
  const searxng = RECOMMENDED_MCP_SERVERS.find((mcp) => mcp.name === "searxng");

  test("uses the community mcp-searxng adapter", () => {
    expect(searxng).toBeDefined();
    expect(searxng!.command).toBe("npx");
    expect(searxng!.args).toEqual(["-y", "mcp-searxng"]);
    expect(searxng!.label).toBe("SearXNG 联网搜索");
  });

  test("exposes the current mcp-searxng tool names", () => {
    expect(searxng!.tools).toEqual([
      "searxng_web_search",
      "searxng_search_suggestions",
      "searxng_instance_info",
      "web_url_read",
    ]);
  });

  test("defaults to the local self-hosted instance", () => {
    const url = searxng!.envVars?.find((env) => env.name === "SEARXNG_URL");
    expect(url?.defaultValue).toBe("http://localhost:8888");
    expect(url?.required).toBe(true);
  });
});
