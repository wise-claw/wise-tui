/**
 * 固定计划（5 段 Cron）前端预设、可视化构建与中文可读描述。
 * 与 Rust `collaboration::cron` 语法严格一致：`分 时 日 月 周`。
 */

export interface CronPreset {
  label: string;
  expr: string;
  description: string;
}

export const CRON_PRESETS: CronPreset[] = [
  { label: "每天 09:00", expr: "0 9 * * *", description: "每日上午 9 点执行" },
  { label: "工作日 08:30", expr: "30 8 * * 1-5", description: "周一至周五上午 8:30" },
  { label: "工作日 18:00", expr: "0 18 * * 1-5", description: "周一至周五下午 6 点" },
  { label: "每周一 10:00", expr: "0 10 * * 1", description: "每周一上午 10 点" },
  { label: "每小时整点", expr: "0 * * * *", description: "每小时第 0 分钟" },
  { label: "每 30 分钟", expr: "*/30 * * * *", description: "每小时 00 分与 30 分" },
];

export type CronSimpleFrequency = "daily" | "weekdays" | "weekly" | "hourly" | "custom";

export interface ParsedCronVisual {
  frequency: CronSimpleFrequency;
  hour: number;
  minute: number;
  weekday: number; // 1=Mon .. 6=Sat, 0=Sun
}

const WEEKDAY_LABELS: Record<number, string> = {
  0: "周日",
  1: "周一",
  2: "周二",
  3: "周三",
  4: "周四",
  5: "周五",
  6: "周六",
  7: "周日",
};

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, "0");
}

export function buildCronExpression(input: {
  frequency: Exclude<CronSimpleFrequency, "custom">;
  hour: number;
  minute: number;
  weekday?: number;
}): string {
  const m = Math.max(0, Math.min(59, Math.floor(input.minute)));
  const h = Math.max(0, Math.min(23, Math.floor(input.hour)));
  switch (input.frequency) {
    case "daily":
      return `${m} ${h} * * *`;
    case "weekdays":
      return `${m} ${h} * * 1-5`;
    case "weekly": {
      const dow = Math.max(0, Math.min(6, Math.floor(input.weekday ?? 1)));
      return `${m} ${h} * * ${dow}`;
    }
    case "hourly":
      return `${m} * * * *`;
  }
}

export function parseCronForVisual(expr: string): ParsedCronVisual {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    return { frequency: "custom", hour: 9, minute: 0, weekday: 1 };
  }
  const [minStr, hourStr, domStr, monStr, dowStr] = parts;
  const min = /^\d+$/.test(minStr) ? Number(minStr) : NaN;
  const hour = /^\d+$/.test(hourStr) ? Number(hourStr) : NaN;
  if (domStr === "*" && monStr === "*") {
    if (!Number.isNaN(min) && hourStr === "*" && dowStr === "*") {
      return { frequency: "hourly", hour: 9, minute: min, weekday: 1 };
    }
    if (!Number.isNaN(min) && !Number.isNaN(hour)) {
      if (dowStr === "*") return { frequency: "daily", hour, minute: min, weekday: 1 };
      if (dowStr === "1-5") return { frequency: "weekdays", hour, minute: min, weekday: 1 };
      if (/^[0-7]$/.test(dowStr)) {
        const w = Number(dowStr) === 7 ? 0 : Number(dowStr);
        return { frequency: "weekly", hour, minute: min, weekday: w };
      }
    }
  }
  return { frequency: "custom", hour: Number.isNaN(hour) ? 9 : hour, minute: Number.isNaN(min) ? 0 : min, weekday: 1 };
}

export function validateCronSyntax(expr: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) return "请输入 5 段 Cron 表达式（分 时 日 月 周）";
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return "Cron 表达式必须包含 5 个字段：分 时 日 月 周";
  const bounds: [number, number, string][] = [
    [0, 59, "分钟"],
    [0, 23, "小时"],
    [1, 31, "日期"],
    [1, 12, "月份"],
    [0, 7, "星期"],
  ];
  for (let i = 0; i < 5; i += 1) {
    const [min, max, label] = bounds[i];
    const segs = parts[i].split(",");
    for (const seg of segs) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(seg);
      if (!m) return `Cron ${label}字段格式无效：${seg}`;
      if (m[2] !== undefined && Number(m[2]) <= 0) return `Cron ${label}步长必须大于 0`;
      if (m[1] !== "*") {
        const [aStr, bStr] = m[1].split("-");
        const a = Number(aStr);
        const b = bStr !== undefined ? Number(bStr) : a;
        if (a < min || b > max || a > b) return `Cron ${label}超出有效范围 ${min}-${max}`;
      }
    }
  }
  return null;
}

export function describeCronExpression(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed) return "未设置固定计划";
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return trimmed;
  const [minStr, hourStr, domStr, monStr, dowStr] = parts;
  if (minStr.startsWith("*/") && hourStr === "*" && domStr === "*" && monStr === "*" && dowStr === "*") {
    return `每 ${minStr.slice(2)} 分钟`;
  }
  const visual = parseCronForVisual(trimmed);
  if (visual.frequency === "daily") return `每天 ${pad2(visual.hour)}:${pad2(visual.minute)}`;
  if (visual.frequency === "weekdays") return `工作日 ${pad2(visual.hour)}:${pad2(visual.minute)}`;
  if (visual.frequency === "weekly") {
    return `每${WEEKDAY_LABELS[visual.weekday] ?? "周一"} ${pad2(visual.hour)}:${pad2(visual.minute)}`;
  }
  if (visual.frequency === "hourly") return `每小时第 ${pad2(visual.minute)} 分`;
  return `Cron · ${trimmed}`;
}

export function buildWebhookCurlSnippet(baseUrl: string | null | undefined, token: string | null | undefined): string {
  const url = baseUrl && token ? `${baseUrl}/${token}` : `http://127.0.0.1:<端口>/v1/webhooks/${token || "<保存后自动生成>"}`;
  return `curl -X POST "${url}" \\\n  -H "Content-Type: application/json" \\\n  -H "X-Webhook-Event-Id: evt-$(date +%s)" \\\n  -d '{"source":"external","message":"触发任务"}'`;
}
