import { describe, expect, mock, test } from "bun:test";
import { App as AntApp } from "antd";
import { renderToStaticMarkup } from "react-dom/server";
import type { CanvasSnapshot } from "../workflowGraph/workflowX6CanvasShared";
import { WorkflowConfigModal } from "./index";

mock.module("./WorkflowCanvasEditor", () => ({
  WorkflowCanvasEditor: ({ value }: { value: CanvasSnapshot }) => (
    <section data-stub="workflow-canvas">画布节点:{value.nodes.length}</section>
  ),
}));

const employee = {
  id: "agent-1",
  name: "实现智能体",
  agentType: "executor",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
  displayOrder: 1,
  repositoryIds: [],
  projectIds: ["workspace-1"],
};

const template = {
  id: "workflow-1",
  name: "需求交付工作流",
  isDefault: true,
  stages: [
    {
      id: "stage-1",
      name: "实现",
      stageOrder: 0,
      assignees: [{ employeeId: "agent-1", requiredCount: 1, isRequired: true }],
    },
  ],
  createdAt: 1,
  updatedAt: 1,
};

describe("WorkflowConfigModal", () => {
  test("renders library table layout without the legacy dashboard hero", () => {
    const html = renderToStaticMarkup(
      <AntApp>
        <WorkflowConfigModal
          open
          inline
          loading={false}
          employees={[employee]}
          templates={[template]}
          projects={[{ id: "workspace-1", name: "Wise 工作区" }]}
          workflowProjectIds={{ "workflow-1": ["workspace-1"] }}
          repositoryPath="/repo/wise"
          selectableEmployeeIds={["agent-1"]}
          onClose={mock(() => {})}
          onSaveTemplate={mock(async () => template)}
          onLoadGraphItem={mock(async () => null)}
          onSaveGraph={mock(async () => {})}
          onValidateGraph={mock(async () => ({ ok: true, errors: [] }))}
          onDeleteTemplate={mock(async () => {})}
        />
      </AntApp>,
    );

    expect(html).toContain("搜索工作流");
    expect(html).toContain("新建工作流");
    expect(html).toContain("预设模板");
    expect(html).toContain("导入 JSON");
    expect(html).toContain("发布");
    expect(html).toContain("编辑");
    expect(html).toContain('aria-label="更多操作"');
    expect(html).toContain("Wise 工作区");
    expect(html).toContain("app-workflow-config-library-table");
    expect(html).toContain("需求交付工作流");
    expect(html).not.toContain("委派协议控制台");
    expect(html).not.toContain("工作流库");
    expect(html).not.toContain('data-stub="workflow-canvas"');
  });

  test("renders empty library shell with create action when no templates", () => {
    const html = renderToStaticMarkup(
      <AntApp>
        <WorkflowConfigModal
          open
          inline
          loading={false}
          employees={[employee]}
          templates={[]}
          onClose={mock(() => {})}
          onSaveTemplate={mock(async () => template)}
          onLoadGraphItem={mock(async () => null)}
          onSaveGraph={mock(async () => {})}
          onValidateGraph={mock(async () => ({ ok: true, errors: [] }))}
          onDeleteTemplate={mock(async () => {})}
        />
      </AntApp>,
    );

    expect(html).toContain("app-workflow-config-library-empty");
    expect(html).toContain("暂无工作流");
    expect(html).toContain("新建工作流");
    expect(html).toContain("一键启用");
    expect(html).toContain("编排定制");
    expect(html).toContain("标准单阶段起步流");
    expect(html).not.toContain("全部模板");
  });
});
