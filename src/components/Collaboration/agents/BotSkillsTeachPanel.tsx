import { useCallback, useEffect, useState } from "react";
import { App as AntApp, Button, Empty, Popconfirm, Space, Tag, Tooltip, Typography } from "antd";
import {
  BookOutlined,
  DeleteOutlined,
  EditOutlined,
  ExportOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import type { BotLocalSkill, CollabSkillBinding } from "../../../types/collaboration";
import {
  buildRoutinePresetFromSkill,
  deleteBotLocalSkill,
  exportBotSkillToLibrary,
  formatCollabError,
  listBotLocalSkills,
} from "../../../services/collaboration";

export function BotSkillsTeachPanel({
  agentId,
  mountedSkills,
  refreshKey = 0,
  canTeachFromThread,
  onTeachFromThread,
  onCreateBlankSkill,
  onEditSkill,
  onConvertSkillToRoutine,
}: {
  agentId: string;
  mountedSkills: CollabSkillBinding[];
  refreshKey?: number;
  canTeachFromThread: boolean;
  onTeachFromThread: () => void;
  onCreateBlankSkill: () => void;
  onEditSkill: (skill: BotLocalSkill) => void;
  onConvertSkillToRoutine: (preset: ReturnType<typeof buildRoutinePresetFromSkill>) => void;
}) {
  const { message } = AntApp.useApp();
  const [localSkills, setLocalSkills] = useState<BotLocalSkill[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await listBotLocalSkills(agentId);
      setLocalSkills(rows);
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setLoading(false);
    }
  }, [agentId, message]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const handlePublishToLibrary = async (skill: BotLocalSkill) => {
    try {
      const dest = await exportBotSkillToLibrary(agentId, skill.slug);
      message.success(`已发布到 Wise 技能库：${dest}`);
    } catch (e) {
      message.error(formatCollabError(e));
    }
  };

  return (
    <div className="bot-inspector-section">
      <div className="bot-inspector-toolbar">
        <Space size={6} wrap>
          <Button
            size="small"
            type="primary"
            icon={<BookOutlined />}
            disabled={!canTeachFromThread}
            onClick={onTeachFromThread}
          >
            从当前对话沉淀技能
          </Button>
          <Button size="small" icon={<PlusOutlined />} onClick={onCreateBlankSkill}>
            新建技能
          </Button>
        </Space>
      </div>

      <Typography.Text type="secondary" style={{ display: "block", fontSize: 12, marginBottom: 10 }}>
        智能体专属技能（自动从工作区 <code>skills/*/SKILL.md</code> 发现，并可一键转为定时 Routine）
      </Typography.Text>

      {localSkills.length === 0 && !loading ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="尚未沉淀专属技能，完成一次任务后可点击上方按钮教给它"
        />
      ) : (
        <div className="bot-skill-cards">
          {localSkills.map((skill) => (
            <article key={skill.slug} className="bot-skill-card">
              <div className="bot-skill-card__head">
                <div>
                  <strong>{skill.name}</strong>
                  <Typography.Text type="secondary" style={{ fontSize: 11, marginLeft: 6 }}>
                    {skill.slug}
                  </Typography.Text>
                </div>
                <Space size={2}>
                  <Tooltip title="转为自动化 Routine">
                    <Button
                      size="small"
                      type="text"
                      icon={<ThunderboltOutlined />}
                      onClick={() => onConvertSkillToRoutine(buildRoutinePresetFromSkill(skill))}
                    />
                  </Tooltip>
                  <Tooltip title="编辑 SKILL.md">
                    <Button
                      size="small"
                      type="text"
                      icon={<EditOutlined />}
                      onClick={() => onEditSkill(skill)}
                    />
                  </Tooltip>
                  <Tooltip title="发布到 Wise 全局技能库供其他智能体复用">
                    <Button
                      size="small"
                      type="text"
                      icon={<ExportOutlined />}
                      onClick={() => void handlePublishToLibrary(skill)}
                    />
                  </Tooltip>
                  <Popconfirm
                    title={`删除技能「${skill.name}」？`}
                    okText="删除"
                    cancelText="取消"
                    onConfirm={async () => {
                      try {
                        await deleteBotLocalSkill(agentId, skill.slug);
                        message.success("已删除技能");
                        void load();
                      } catch (e) {
                        message.error(formatCollabError(e));
                      }
                    }}
                  >
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                  </Popconfirm>
                </Space>
              </div>
              {skill.description && (
                <div className="bot-skill-card__desc">{skill.description}</div>
              )}
              <div className="bot-skill-card__footer">
                <Tag>{skill.relativePath}</Tag>
                <Button
                  size="small"
                  type="link"
                  style={{ paddingInline: 4 }}
                  onClick={() => onConvertSkillToRoutine(buildRoutinePresetFromSkill(skill))}
                >
                  设为 Routine →
                </Button>
              </div>
            </article>
          ))}
        </div>
      )}

      {mountedSkills.length > 0 && (
        <>
          <Typography.Text
            type="secondary"
            style={{ display: "block", fontSize: 12, marginTop: 16, marginBottom: 8 }}
          >
            已挂载的 Wise 技能库（{mountedSkills.length}）
          </Typography.Text>
          <Space size={6} wrap>
            {mountedSkills.map((s) => (
              <Tag key={s.id} color={s.required ? "blue" : undefined}>
                {s.label || s.id}
              </Tag>
            ))}
          </Space>
        </>
      )}
    </div>
  );
}
