import { Cron } from "react-js-cron";
import { CronExpressionParser } from "cron-parser";
import { Input, Tag } from "antd";
import { CalendarOutlined } from "@ant-design/icons";
import { useMemo } from "react";
import { CRON_PRESETS, describeCronExpression, validateCronSyntax } from "../../services/collaboration/cronPresets";
import { computeUpcomingRunTimestamps, formatRelativeTimeFromNow } from "../ScheduledTasksWorkbench/scheduledTaskTemplates";
import { SCHEDULE_CRON_LOCALE_ZH } from "./cronLocaleZh";
import "react-js-cron/styles.css";

const FALLBACK_CRON = "0 9 * * *";

/** 仅使用 5 段编辑；若历史数据为 6 段则去掉首段「秒」再展示与回写。 */
function toFiveFieldCron(expression: string): string {
  const parts = expression.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 6) {
    return parts.slice(1).join(" ");
  }
  if (parts.length === 5) {
    return parts.join(" ");
  }
  return FALLBACK_CRON;
}

interface Props {
  value?: string;
  onChange?: (v: string) => void;
}

/**
 * 供 Ant Design `Form.Item` 使用：
 * 集成常用周期预设、`react-js-cron` 可视化选择、5 段 Cron 直接输入以及未来 3 次触发时间预览。
 */
export function ScheduledTaskCronField({ value, onChange }: Props) {
  const raw = value ?? "";
  const trimmed = raw.trim();

  const { visualValue, errorText, upcomingRuns, humanDesc } = useMemo(() => {
    const candidate = trimmed || FALLBACK_CRON;
    const five = toFiveFieldCron(candidate);
    const syntaxErr = trimmed ? validateCronSyntax(trimmed) : null;
    let parserValid = false;
    try {
      CronExpressionParser.parse(trimmed || FALLBACK_CRON, { currentDate: new Date() });
      parserValid = true;
    } catch {
      parserValid = false;
    }
    const err = syntaxErr ?? (parserValid ? null : "Cron 表达式无效，请输入 5 段格式（分 时 日 月 周）");
    const runs = !err ? computeUpcomingRunTimestamps(trimmed || FALLBACK_CRON, 3) : [];
    const desc = !err ? describeCronExpression(trimmed || FALLBACK_CRON) : "";
    return {
      visualValue: parserValid ? five : FALLBACK_CRON,
      errorText: err,
      upcomingRuns: runs,
      humanDesc: desc,
    };
  }, [trimmed]);

  return (
    <div className="app-scheduled-tasks-drawer__cron">
      <div className="app-scheduled-tasks-cron__presets" role="group" aria-label="常用周期预设">
        {CRON_PRESETS.map((preset) => {
          const active = trimmed === preset.expr;
          return (
            <Tag
              key={preset.expr}
              color={active ? "blue" : undefined}
              className={`app-scheduled-tasks-cron__preset-tag${active ? " is-active" : ""}`}
              onClick={() => onChange?.(preset.expr)}
            >
              {preset.label}
            </Tag>
          );
        })}
      </div>

      <Cron
        className="app-scheduled-tasks-cron-editor"
        value={visualValue}
        setValue={(next: string) => onChange?.(next)}
        clockFormat="24-hour-clock"
        locale={SCHEDULE_CRON_LOCALE_ZH}
        leadingZero={["month-days", "hours", "minutes"]}
        shortcuts={false}
        humanizeLabels
        humanizeValue={false}
        clearButton={false}
        allowEmpty="never"
        displayError={Boolean(errorText)}
      />

      <div className="app-scheduled-tasks-cron__expr-row">
        <Input
          size="small"
          aria-label="Cron 表达式"
          className="app-scheduled-tasks-cron__expr-input"
          status={errorText ? "error" : undefined}
          value={raw}
          placeholder="分 时 日 月 周，例如：0 9 * * 1-5"
          onChange={(e) => onChange?.(e.target.value)}
        />
        {humanDesc ? (
          <span className="app-scheduled-tasks-cron__human-badge" title={humanDesc}>
            {humanDesc}
          </span>
        ) : null}
      </div>

      {errorText ? (
        <div className="app-scheduled-tasks-cron__error" role="alert">
          {errorText}
        </div>
      ) : upcomingRuns.length > 0 ? (
        <div className="app-scheduled-tasks-cron__preview" aria-label="未来触发预览">
          <span className="app-scheduled-tasks-cron__preview-label">
            <CalendarOutlined /> 近期触发：
          </span>
          <div className="app-scheduled-tasks-cron__preview-list">
            {upcomingRuns.map((ts, idx) => (
              <span key={ts} className="app-scheduled-tasks-cron__preview-item">
                {new Date(ts).toLocaleString("zh-CN", {
                  month: "2-digit",
                  day: "2-digit",
                  hour: "2-digit",
                  minute: "2-digit",
                  hour12: false,
                })}
                {idx === 0 ? <em>（{formatRelativeTimeFromNow(ts)}）</em> : null}
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
