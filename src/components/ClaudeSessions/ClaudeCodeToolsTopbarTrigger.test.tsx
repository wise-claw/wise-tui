import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SESSION_EXECUTION_ENGINES, SESSION_EXECUTION_ENGINE_LABELS } from "../../constants/sessionExecutionEngine";
import { ClaudeCodeToolsTopbarTrigger } from "./ClaudeCodeToolsTopbarTrigger";

describe("execution environment tools trigger", () => {
  test("labels the sidebar configuration entry for every supported environment", () => {
    for (const engine of SESSION_EXECUTION_ENGINES) {
      const html = renderToStaticMarkup(<ClaudeCodeToolsTopbarTrigger variant="sidebar" engine={engine} />);
      expect(html).toContain(`aria-label="${SESSION_EXECUTION_ENGINE_LABELS[engine].title} 配置"`);
      expect(html).toContain('aria-expanded="false"');
    }
  });

  test("keeps Claude as the default for existing callers", () => {
    expect(renderToStaticMarkup(<ClaudeCodeToolsTopbarTrigger />)).toContain('aria-label="Claude Code 配置"');
  });
});
