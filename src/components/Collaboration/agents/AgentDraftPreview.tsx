import { Tag, Typography } from "antd";
import { executionEngineDisplayName } from "../../../constants/sessionExecutionEngine";
import type { AgentDraft, AgentDraftCandidates } from "../../../services/collaboration/agentDraftChat";

interface Props {
  draft: AgentDraft;
  candidates: AgentDraftCandidates;
  /** 智能体已存在时展示说明差异，创建时提示下一步。 */
  footer?: string;
}

function mdChars(text: string): string {
  return `${text.replace(/\s+/g, "").length} 字`;
}

const MODE_LABEL = { execute: "执行需求", plan: "先规划", discuss: "讨论" } as const;

/** 对话草稿的实时预览：对话回填后立刻能看出「它现在是什么样子」。 */
export function AgentDraftPreview({ draft, candidates, footer }: Props) {
  const skillLabel = (id: string) => candidates.skills.find((s) => s.id === id)?.label ?? id;
  const mcpLabel = (id: string) => candidates.mcps.find((m) => m.serverId === id)?.label ?? id;
  const knowledgeLabel = (id: string) => candidates.knowledge.find((k) => k.resourceId === id)?.label ?? id;
  const empty =
    !draft.name && !draft.description && !draft.skillIds.length && !draft.soulMd && !draft.agentsMd;

  return (
    <div className="agent-draft-preview" aria-label="智能体草稿预览">
      <div className="agent-draft-preview__head">
        <span className="agent-draft-preview__name">{draft.name || "未命名智能体"}</span>
        <Tag variant="filled" color={draft.scope === "global" ? "blue" : "geekblue"}>
          {draft.scope === "global" ? "全局 · 无需仓库" : "仓库协作"}
        </Tag>
      </div>
      {empty ? (
        <Typography.Paragraph type="secondary" className="agent-draft-preview__empty">
          还没有内容。在左侧说一句话，名称、职责、执行环境、技能与运行策略会实时填到这里，也可随时切到表单逐项微调。
        </Typography.Paragraph>
      ) : (
        <>
          <Typography.Paragraph className="agent-draft-preview__desc" type={draft.description ? undefined : "secondary"}>
            {draft.description || "还没有职责说明"}
          </Typography.Paragraph>
          <div className="agent-draft-preview__row">
            <span>执行环境</span>
            <strong>{executionEngineDisplayName(draft.engineId)}</strong>
            <span>模型</span>
            <strong>{draft.model ?? "跟随默认"}</strong>
          </div>
          <div className="agent-draft-preview__row">
            <span>灵魂设定</span>
            <strong>{draft.soulMd ? mdChars(draft.soulMd) : "空"}</strong>
            <span>工作规则</span>
            <strong>{draft.agentsMd ? mdChars(draft.agentsMd) : "空"}</strong>
          </div>
          <div className="agent-draft-preview__group">
            <span>技能</span>
            <div>
              {draft.skillIds.length ? (
                draft.skillIds.map((id) => (
                  <Tag key={id} variant="filled">
                    {skillLabel(id)}
                  </Tag>
                ))
              ) : (
                <em>未挂载</em>
              )}
            </div>
          </div>
          <div className="agent-draft-preview__group">
            <span>MCP</span>
            <div>
              {draft.mcpServerIds.length ? (
                draft.mcpServerIds.map((id) => (
                  <Tag key={id} variant="filled">
                    {mcpLabel(id)}
                  </Tag>
                ))
              ) : (
                <em>未接入</em>
              )}
            </div>
          </div>
          <div className="agent-draft-preview__group">
            <span>订阅知识</span>
            <div>
              {draft.knowledgeIds.length ? (
                draft.knowledgeIds.map((id) => (
                  <Tag key={id} variant="filled">
                    {knowledgeLabel(id)}
                  </Tag>
                ))
              ) : (
                <em>未订阅</em>
              )}
            </div>
          </div>
          <div className="agent-draft-preview__row">
            <span>长期记忆</span>
            <strong>
              {draft.memory.enabled ? `开启 · 最多 ${draft.memory.maxItems} 条` : "关闭"}
              {draft.memory.enabled && draft.memory.autoSaveVerified ? " · 自动沉淀" : ""}
            </strong>
          </div>
          <div className="agent-draft-preview__row">
            <span>运行策略</span>
            <strong>
              {MODE_LABEL[draft.run.defaultMode]} · 并发 {draft.run.maxConcurrentAttempts} ·{" "}
              {draft.run.budgetMs == null ? "不限时" : `${Math.round(draft.run.budgetMs / 60_000)} 分钟`} ·{" "}
              {draft.run.acceptancePolicy === "machine" ? "机器验收" : "人工验收"}
            </strong>
          </div>
        </>
      )}
      {footer ? <div className="agent-draft-preview__footer">{footer}</div> : null}
    </div>
  );
}
