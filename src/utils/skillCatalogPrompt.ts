import type { RetrievedExperience, RepoSkillCatalogEntry } from "../services/harnessEvolution";

const EXPERIENCE_KIND_LABEL: Record<string, string> = {
  strategy: "策略",
  pitfall: "避坑",
  fact: "事实",
  verification_cmd: "验证",
};

const MAX_EXPERIENCE_BLOCK_CHARS = 1800;
const MAX_SKILL_CATALOG_ENTRIES = 16;
const MAX_SKILL_DESC_CHARS = 140;

function trimLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars)}…`;
}

/** 构造动态经验记忆注入块（严格预算，标明「仓库代码现状优先」防止过时经验误导）。 */
export function buildExperienceMemoryPromptBlock(
  items: readonly RetrievedExperience[],
): string | null {
  if (!items || items.length === 0) return null;
  const lines: string[] = [
    "## 仓库历史经验（仅供参考，与当前代码冲突时以仓库现状为准）",
  ];
  let charCount = lines[0].length;
  for (const item of items) {
    const label = EXPERIENCE_KIND_LABEL[item.memory.kind] ?? "经验";
    const title = trimLine(item.memory.title, 100);
    const body = trimLine(item.memory.content, 320);
    const line = `- [${label}] ${title}：${body}`;
    if (lines.length > 1 && charCount + line.length > MAX_EXPERIENCE_BLOCK_CHARS) {
      break;
    }
    lines.push(line);
    charCount += line.length + 1;
  }
  return lines.length > 1 ? lines.join("\n") : null;
}

/** 构造非 Claude 引擎的 Level-1 技能目录（只注 name + description + 相对路径，正文由 agent 按需读取）。 */
export function buildRepoSkillCatalogPromptBlock(
  entries: readonly RepoSkillCatalogEntry[],
): string | null {
  if (!entries || entries.length === 0) return null;
  const lines: string[] = [
    "## 仓库可用技能目录（仅任务匹配时按需读取对应 SKILL.md，勿预先全量读取）",
  ];
  for (const entry of entries.slice(0, MAX_SKILL_CATALOG_ENTRIES)) {
    const desc = trimLine(entry.description, MAX_SKILL_DESC_CHARS);
    lines.push(`- \`${entry.skillId}\` (\`${entry.relativePath}\`): ${desc}`);
  }
  return lines.join("\n");
}

/** 合并经验块与（可选的）技能目录块。 */
export function composeEvolvingHarnessPromptBlock(input: {
  experiences: readonly RetrievedExperience[];
  skills?: readonly RepoSkillCatalogEntry[];
  includeSkillCatalog: boolean;
}): string | null {
  const parts: string[] = [];
  const expBlock = buildExperienceMemoryPromptBlock(input.experiences);
  if (expBlock) parts.push(expBlock);
  if (input.includeSkillCatalog && input.skills && input.skills.length > 0) {
    const skillBlock = buildRepoSkillCatalogPromptBlock(input.skills);
    if (skillBlock) parts.push(skillBlock);
  }
  if (parts.length === 0) return null;
  return parts.join("\n\n");
}
