import { describe, expect, test } from "bun:test";
import { App } from "antd";
import { renderToStaticMarkup } from "react-dom/server";
import type { DetectedAgent } from "../../types/detectedAgent";
import { AgentRegistryRow } from "./AgentRegistryRow";

function makeAgent(overrides: Partial<DetectedAgent> & { id: string; kind: DetectedAgent["kind"]; name: string }): DetectedAgent {
  return {
    available: true,
    backend: overrides.kind,
    command: overrides.kind,
    args: [],
    env: {},
    detectedAt: "2026-12-13T00:00:00.000Z",
    ...overrides,
  };
}

const noop = () => {};

describe("AgentRegistryRow startup auto-update switch", () => {
  test("renders startup auto-update switch for builtin installable agents", () => {
    const claude = makeAgent({ id: "claude", kind: "claude", name: "Claude Code", installedVersion: "2.1.331" });
    const html = renderToStaticMarkup(
      <App>
        <AgentRegistryRow
          agent={claude}
          busy={false}
          installing={false}
          updating={false}
          uninstalling={false}
          autoUpdateEnabled
          onToggleAutoUpdate={noop}
          onEdit={noop}
          onDelete={noop}
          onInstall={noop}
          onUpdate={noop}
          onUninstall={noop}
          onConfigureCursor={noop}
        />
      </App>,
    );

    expect(html).toContain('aria-label="Claude Code 启动 Wise 自动更新"');
    expect(html).toContain('aria-checked="true"');
  });

  test("renders dash placeholder for cursor agent instead of switch", () => {
    const cursor = makeAgent({ id: "cursor", kind: "cursor", name: "Cursor CLI" });
    const html = renderToStaticMarkup(
      <App>
        <AgentRegistryRow
          agent={cursor}
          busy={false}
          installing={false}
          updating={false}
          uninstalling={false}
          onEdit={noop}
          onDelete={noop}
          onInstall={noop}
          onUpdate={noop}
          onUninstall={noop}
          onConfigureCursor={noop}
        />
      </App>,
    );

    expect(html).not.toContain("启动 Wise 自动更新");
    expect(html).toContain("app-agent-runtime__auto-update-na");
  });
});
