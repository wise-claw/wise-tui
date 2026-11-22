import { memo, useRef, useState, type ComponentProps } from "react";
import { Badge, Button, Empty, Input, Segmented, Space, Typography } from "antd";
import {
  ApartmentOutlined,
  BranchesOutlined,
  BugOutlined,
  DeploymentUnitOutlined,
  InboxOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import type { Repository } from "../../types";
import { WorkflowConfigModal } from "../WorkflowConfigModal";
import { ClaudeHooksConfigPanel, type ClaudeHooksConfigPanelHandle } from "../ClaudeHooksConfigPanel";
import { WorktreeInboxPanel } from "../WorktreeInboxPanel/WorktreeInboxPanel";
import { IncidentPipelinePanel } from "../IncidentPipelinePanel/IncidentPipelinePanel";
import "./WorkflowsWorkbench.css";

export interface WorkflowsWorkbenchProps {
  workflowConfigProps: ComponentProps<typeof WorkflowConfigModal> | null;
  repositories: Repository[];
  activeRepositoryId: number | null;
  repositoryPath?: string | null;
}

type WorkflowsTabKey = "workflows" | "hooks" | "worktree-inbox" | "incident-pipeline";

export const WorkflowsWorkbench = memo(function WorkflowsWorkbench({
  workflowConfigProps,
  repositories,
  activeRepositoryId,
  repositoryPath,
}: WorkflowsWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<WorkflowsTabKey>("workflows");
  const [hooksSearch, setHooksSearch] = useState("");
  const hooksPanelRef = useRef<ClaudeHooksConfigPanelHandle | null>(null);

  const templateCount = workflowConfigProps?.templates.length ?? 0;
  const hooksRepositoryPath = repositoryPath?.trim() || undefined;

  return (
    <div className="workflows-workbench" aria-label="工作流工作台">
      <header className="workflows-workbench__header">
        <div className="workflows-workbench__header-left">
          <div className="workflows-workbench__title-row">
            <span className="workflows-workbench__title-icon">
              <BranchesOutlined />
            </span>
            <Typography.Title level={4} className="workflows-workbench__title">
              工作流
            </Typography.Title>
            <div className="workflows-workbench__stats">
              <span className="workflows-workbench__stat-pill">
                工作流模板 <strong>{templateCount}</strong>
              </span>
              <span className="workflows-workbench__stat-pill">
                关联仓库 <strong>{repositories.length}</strong>
              </span>
            </div>
          </div>
          <p className="workflows-workbench__subtitle">
            编排多阶段智能体工作流画布，集中管理事件钩子、多路 Worktree 并行验收与感知修复闭环。
          </p>
        </div>

        {activeTab === "hooks" ? (
          <div className="workflows-workbench__header-actions">
            <Space size={8} wrap>
              <Input
                allowClear
                size="small"
                className="workflows-workbench__hooks-search"
                prefix={<SearchOutlined />}
                placeholder="搜索事件、匹配器或处理器"
                value={hooksSearch}
                onChange={(event) => setHooksSearch(event.target.value)}
              />
              <Button
                size="small"
                icon={<ReloadOutlined />}
                onClick={() => void hooksPanelRef.current?.refresh()}
              >
                刷新
              </Button>
              <Button
                size="small"
                type="primary"
                icon={<PlusOutlined />}
                onClick={() => hooksPanelRef.current?.openCreateModal()}
              >
                新增触发器
              </Button>
              <Button
                size="small"
                icon={<DeploymentUnitOutlined />}
                onClick={() => window.dispatchEvent(new CustomEvent("wise:open-hooks-flow"))}
              >
                事件流程
              </Button>
            </Space>
          </div>
        ) : null}
      </header>

      <div className="workflows-workbench__nav">
        <Segmented<WorkflowsTabKey>
          value={activeTab}
          onChange={setActiveTab}
          options={[
            {
              value: "workflows",
              label: (
                <span className="workflows-workbench__tab-label">
                  <BranchesOutlined />
                  <span>工作流编排</span>
                  <Badge
                    count={templateCount}
                    showZero
                    size="small"
                    color="var(--ant-color-fill-secondary)"
                    style={{ color: "var(--ant-color-text-secondary)", boxShadow: "none" }}
                  />
                </span>
              ),
            },
            {
              value: "hooks",
              label: (
                <span className="workflows-workbench__tab-label">
                  <ApartmentOutlined />
                  <span>事件钩子</span>
                </span>
              ),
            },
            {
              value: "worktree-inbox",
              label: (
                <span className="workflows-workbench__tab-label">
                  <InboxOutlined />
                  <span>并行与验收</span>
                </span>
              ),
            },
            {
              value: "incident-pipeline",
              label: (
                <span className="workflows-workbench__tab-label">
                  <BugOutlined />
                  <span>感知修复闭环</span>
                </span>
              ),
            },
          ]}
        />
      </div>

      <main className="workflows-workbench__body">
        {activeTab === "workflows" ? (
          <section className="workflows-workbench__section" aria-label="工作流编排">
            {workflowConfigProps ? (
              <div className="workflows-workbench__panel-card">
                <WorkflowConfigModal {...workflowConfigProps} open inline />
              </div>
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="工作流配置暂不可用" />
            )}
          </section>
        ) : null}

        {activeTab === "hooks" ? (
          <section className="workflows-workbench__section" aria-label="事件钩子">
            <div className="workflows-workbench__panel-card">
              <ClaudeHooksConfigPanel
                repositoryPath={hooksRepositoryPath}
                active
                listSearch={hooksSearch}
                onBindActions={(actions) => {
                  hooksPanelRef.current = actions;
                }}
              />
            </div>
          </section>
        ) : null}

        {activeTab === "worktree-inbox" ? (
          <section className="workflows-workbench__section workflows-workbench__section--embedded" aria-label="并行与验收">
            <WorktreeInboxPanel
              repositories={repositories}
              activeRepositoryId={activeRepositoryId}
            />
          </section>
        ) : null}

        {activeTab === "incident-pipeline" ? (
          <section className="workflows-workbench__section workflows-workbench__section--embedded" aria-label="感知修复闭环">
            <IncidentPipelinePanel
              repositories={repositories}
              activeRepositoryId={activeRepositoryId}
            />
          </section>
        ) : null}
      </main>
    </div>
  );
});
