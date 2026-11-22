import { describe, expect, mock, test } from "bun:test";
import { App as AntApp } from "antd";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkflowExecutorSelector } from "./WorkflowExecutorSelector";

describe("WorkflowExecutorSelector", () => {
  test("always renders 智能体/助手/终端 category entries, management links, and 新增 action even when empty", () => {
    const html = renderToStaticMarkup(
      <AntApp>
        <WorkflowExecutorSelector
          employees={[]}
          collabAgents={[]}
          assistants={[]}
          onQuickAction={mock(() => {})}
        />
      </AntApp>,
    );

    expect(html).toContain("执行角色（智能体 / 助手 / 终端）");
    expect(html).toContain("智能体(0)");
    expect(html).toContain("助手(0)");
    expect(html).toContain("终端(0)");
    expect(html).toContain("助手管理 (0)");
    expect(html).toContain("终端管理 (0)");
    expect(html).toContain("新增");
  });
});
