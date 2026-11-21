import type {
  ArticleGenre,
  DraftQualityReport,
  ParsedStep2Output,
  ParsedStep4Output,
  WritingArticle,
  WritingStepId,
  WritingStyleConfig,
} from "./writingStudioTypes";

export interface GenreMeta {
  id: ArticleGenre;
  label: string;
  shortLabel: string;
  tagColor: string;
  openingHook: string;
  hardEvidence: string;
  aiPitfall: string;
  recommendedModels: string;
  draftPlugin: string;
}

export const ARTICLE_GENRE_LIST: readonly GenreMeta[] = [
  {
    id: "tech_deep",
    label: "技术深度文",
    shortLabel: "技术深度",
    tagColor: "blue",
    openingHook: "直接抛线上故障、性能瓶颈或反常识实测结果",
    hardEvidence: "架构图、关键源码/配置片段、压测对比数据、Trade-off",
    aiPitfall: "教科书式名词解释、只讲原理不讲踩坑与边界",
    recommendedModels: "GPT 搭框架 + Claude 写正文与代码解析",
    draftPlugin:
      "先说清楚问题上下文与约束条件；每个方案必须交代为什么不选替代方案（Trade-off）以及适用边界与踩坑点；代码或配置只贴关键片段并解释“为什么这样写”，不堆基础 API 介绍。",
  },
  {
    id: "wechat_opinion",
    label: "公众号观点文",
    shortLabel: "公众号观点",
    tagColor: "purple",
    openingHook: "抛一个具体生活/行业切片或反直觉判断",
    hardEvidence: "鲜明立场、一手经历、精准类比、情绪共鸣",
    aiPitfall: "端水式“一方面…另一方面…”、空喊宏观口号",
    recommendedModels: "Claude 主笔与润色（最像人话）",
    draftPlugin:
      "采用第一人称或贴近读者的对话感；每 300–500 字给一个具体场景或金句锚点；避免学术腔和教科书分点，用自然段落推进观点；结尾落在能引发思考或行动的切口上，不喊口号。",
  },
  {
    id: "product_business",
    label: "产品/商业分析",
    shortLabel: "产品商业",
    tagColor: "gold",
    openingHook: "抛一个关键商业动作、财报或用户数据反差",
    hardEvidence: "拆解框架、财务/留存/转化数据、竞品横向对比",
    aiPitfall: "罗列公开新闻、用“赋能/闭环/抓手”掩盖没结论",
    recommendedModels: "Gemini 吃研报/长资料 + GPT 压测逻辑 + Claude 成文",
    draftPlugin:
      "按“现象 → 机制拆解 → 商业账/利益方动机 → 结论与推演”的链路写；明确区分已验证事实与个人推演；尽量用横向对比（竞品或历史阶段）说明差异，不复述公关稿。",
  },
] as const;

export const ARTICLE_GENRE_MAP: Record<ArticleGenre, GenreMeta> = {
  tech_deep: ARTICLE_GENRE_LIST[0]!,
  wechat_opinion: ARTICLE_GENRE_LIST[1]!,
  product_business: ARTICLE_GENRE_LIST[2]!,
};

export interface WritingStepMeta {
  id: WritingStepId;
  title: string;
  subtitle: string;
  modelHint: string;
  actionLabel: string;
}

export const WRITING_STEPS: readonly WritingStepMeta[] = [
  {
    id: 1,
    title: "素材倾倒",
    subtitle: "先丢原始思考、案例与数据，让 AI 提炼论点与缺口",
    modelHint: "推荐 Gemini / GPT",
    actionLabel: "提炼论点与缺口",
  },
  {
    id: 2,
    title: "大纲压测",
    subtitle: "搭二级大纲并扮演苛刻同行挑逻辑漏洞",
    modelHint: "推荐 Codex / GPT",
    actionLabel: "生成大纲并反方压测",
  },
  {
    id: 3,
    title: "种子句起草",
    subtitle: "人写核心判断与案例，AI 分节扩写并标记 [CHECK]",
    modelHint: "推荐 Claude",
    actionLabel: "扩写本节正文",
  },
  {
    id: 4,
    title: "独立审校",
    subtitle: "自动开干净会话去 AI 味、砍废话、重写开头钩子",
    modelHint: "推荐 Claude（干净会话）",
    actionLabel: "独立去 AI 味审校",
  },
  {
    id: 5,
    title: "终审定稿",
    subtitle: "核验 [CHECK]、排查禁用词、预览并导出成稿",
    modelHint: "人工终审 · 个人印记",
    actionLabel: "完成定稿",
  },
] as const;

export const DEFAULT_BANNED_WORDS: string[] = [
  "深入探讨",
  "总而言之",
  "值得注意的是",
  "不可否认",
  "毋庸置疑",
  "深度赋能",
  "底层逻辑",
  "闭环",
  "抓手",
  "双刃剑",
  "不仅如此",
  "综上所述",
  "由此可见",
];

export const DEFAULT_STYLE_RULES = `# 写作风格与硬约束
1. 事实隔离：严格基于我提供的素材、数据与代码写作；遇到缺失的数据、年份、版本或案例，一律标注 [CHECK]，禁止自行编造。
2. 表达方式：短段落（每段 2–4 句），先给结论再展开；优先用具体动词、真实数字和场景，少用抽象名词。
3. 句式节奏：长短句交替，允许适度口语化转折，禁止每节都用完全对称的三段式排比或“总-分-总”机械结尾。
4. 拒绝端水：遇到有争议的问题必须明确站队并说明成立前提，不要用“各有利弊，视情况而定”糊弄。`;

export const DEFAULT_STYLE_CONFIG: WritingStyleConfig = {
  styleRules: DEFAULT_STYLE_RULES,
  bannedWords: [...DEFAULT_BANNED_WORDS],
  referenceSamples: "",
};

function buildStyleBlock(style: WritingStyleConfig): string {
  const parts: string[] = [];
  if (style.styleRules.trim()) {
    parts.push(style.styleRules.trim());
  }
  if (style.bannedWords.length > 0) {
    parts.push(`禁用词清单（严禁出现）：${style.bannedWords.join("、")}。`);
  }
  if (style.referenceSamples.trim()) {
    parts.push(
      `【我的个人文风样文参考（学习语气、句长与节奏，不要照抄内容）】：\n${style.referenceSamples.trim()}`,
    );
  }
  return parts.join("\n\n");
}

function appendExtraInstruction(lines: string[], extraInstruction?: string): string {
  const extra = extraInstruction?.trim();
  if (extra) {
    lines.push("", `【本次额外要求】：${extra}`);
  }
  return lines.join("\n");
}

export function buildStepPrompt(
  article: WritingArticle,
  step: WritingStepId,
  style: WritingStyleConfig,
  extraInstruction?: string,
): string {
  const genre = ARTICLE_GENRE_MAP[article.genre];
  const titleText = article.title.trim() || "未命名主题";
  const styleBlock = buildStyleBlock(style);

  if (step === 1) {
    return appendExtraInstruction(
      [
        `下面是我关于《${titleText}》（${genre.label}）的原始笔记、案例和参考资料。`,
        "不要开始写正文，请直接用清晰的 Markdown 输出三部分内容：",
        "1. 提炼 3 个最值得讲的核心论点（只挑最有信息增量的，删掉常识）；",
        "2. 列出我素材里最有说服力的具体证据、数据或细节；",
        "3. 指出还缺少哪些关键论据或反例，列出问题供我补充。",
        "",
        "【原始素材】：",
        article.rawMaterials.trim() || "（请先在左侧补充你的原始碎片笔记、案例或参考资料）",
      ],
      extraInstruction,
    );
  }

  if (step === 2) {
    return appendExtraInstruction(
      [
        `我要写一篇【${genre.label}】，标题暂定《${titleText}》。`,
        `- 目标读者：${article.audience.trim() || "行业同行 / 目标关注者"}`,
        `- 核心结论（希望读者看完记住）：${article.coreThesis.trim() || "（待补充）"}`,
        `- 文体要求：开头抓手为「${genre.openingHook}」；硬通货为「${genre.hardEvidence}」；避免「${genre.aiPitfall}」。`,
        "",
        "请基于下方素材与提炼结果完成两件事，并严格使用 <outline> 和 <critique> 标签包裹两部分输出以便自动回填：",
        "1. 在 <outline>...</outline> 中输出一份带每节核心结论的二级大纲（每个主章节用 `## ` 标题）；",
        "2. 在 <critique>...</critique> 中扮演一个苛刻的资深同行，挑出大纲里最弱的 3 个逻辑跳跃、容易被反驳的点或信息密度低的段落，并给出修正建议。",
        "",
        article.materialInsights.trim()
          ? `【已提炼的论点与素材要点】：\n${article.materialInsights.trim()}`
          : `【原始素材】：\n${article.rawMaterials.trim() || "（待补充）"}`,
      ],
      extraInstruction,
    );
  }

  if (step === 3) {
    const section = article.draftSectionLabel.trim() || "第 1 节";
    const words = article.draftTargetWords > 0 ? article.draftTargetWords : 600;
    const lines = [
      styleBlock,
      "",
      `【当前写作任务】：现在只写《${titleText}》大纲中的【${section}】，目标约 ${words} 字。`,
      `- 文体：${genre.label}`,
      `- 目标读者：${article.audience.trim() || "行业同行"}`,
      `- 全文核心结论：${article.coreThesis.trim() || "（见大纲）"}`,
      `- 文体专属要求：${genre.draftPlugin}`,
      "",
    ];
    if (article.outline.trim()) {
      lines.push(`【全文大纲参考】：\n${article.outline.trim()}`, "");
    }
    lines.push(
      "【本节我必须保留的种子句与原始案例】：",
      article.seedNotes.trim() || "（请围绕该章节在大纲中的核心结论与原始素材展开，不编造事实）",
      "",
      `请直接输出以 \`## ${section}\` 开头的本节 Markdown 正文，不要输出寒暄或解释，严格遵守风格规范，缺失事实标注 [CHECK]。`,
    );
    return appendExtraInstruction(lines, extraInstruction);
  }

  if (step === 4) {
    return appendExtraInstruction(
      [
        "请扮演挑剔的主编，审校下面这篇草稿，不要客气。请按以下清单逐项修改：",
        "1. 删掉所有“正确但无信息量”的铺垫句、过渡套话和结尾升华；",
        `2. 检查并替换禁用词清单里的 AI 高频词（${style.bannedWords.join("、")}），打散整齐的排比句；`,
        "3. 标出所有缺少证据支撑的断言、模糊词（如“大幅提升、显著改善”）和未核实的事实（标 [CHECK]）；",
        `4. 按【${genre.label}】的标准检查开头前 150 字是否够锋利（应做到：${genre.openingHook}），如果不够直接，提供 2 个更犀利的改写版本。`,
        "",
        "请严格使用以下两个标签包裹输出，便于系统自动回填：",
        "- <review>...</review>：列出你删改的核心原因、发现的薄弱断言，以及 2 个更犀利的开头改写备选；",
        "- <revised>...</revised>：给出修订后的完整 Markdown 正文（不要包含解释性前后缀）。",
        "",
        "【草稿正文】：",
        article.draftMarkdown.trim() || "（当前还没有正文草稿，请先在第 3 步起草或粘贴草稿）",
      ],
      extraInstruction,
    );
  }

  return article.draftMarkdown.trim();
}

/** 用于「一键自动生成 1→4 步」流水线的第 3 步全文初稿生成指令 */
export function buildFullDraftPrompt(
  article: WritingArticle,
  style: WritingStyleConfig,
): string {
  const genre = ARTICLE_GENRE_MAP[article.genre];
  const titleText = article.title.trim() || "未命名主题";
  const styleBlock = buildStyleBlock(style);
  const lines = [
    styleBlock,
    "",
    `【当前写作任务】：请根据下方大纲与反方压测结论，一次性完成《${titleText}》的完整初稿（${genre.label}）。`,
    `- 目标读者：${article.audience.trim() || "行业同行 / 目标关注者"}`,
    `- 核心结论：${article.coreThesis.trim() || "（见大纲与提炼要点）"}`,
    `- 开头抓手要求：${genre.openingHook}`,
    `- 文体专属要求：${genre.draftPlugin}`,
    "",
  ];
  if (article.outline.trim()) {
    lines.push(`【二级大纲】：\n${article.outline.trim()}`, "");
  }
  if (article.critiqueNotes.trim()) {
    lines.push(`【反方压测中必须补齐的逻辑漏洞】：\n${article.critiqueNotes.trim()}`, "");
  }
  if (article.materialInsights.trim()) {
    lines.push(`【已提炼核心论点与素材】：\n${article.materialInsights.trim()}`, "");
  } else if (article.rawMaterials.trim()) {
    lines.push(`【原始素材】：\n${article.rawMaterials.trim()}`, "");
  }
  lines.push(
    "请直接输出完整的 Markdown 正文（使用 `## ` 作为章节标题），不要加寒暄或元说明；所有缺少具体数据、年份或案例的细节必须标 [CHECK]，严禁编造。",
  );
  return lines.join("\n");
}

/** 体检卡一键定向微调指令（消除禁用词 / 优化开头钩子） */
export function buildMicroEditPrompt(
  kind: "remove_banned" | "sharpen_hook",
  article: WritingArticle,
  style: WritingStyleConfig,
  qualityReport: DraftQualityReport,
): string {
  const genre = ARTICLE_GENRE_MAP[article.genre];
  const titleText = article.title.trim() || "未命名文章";
  if (kind === "remove_banned") {
    const hitList =
      qualityReport.bannedHits.length > 0
        ? qualityReport.bannedHits.map((h) => `${h.word}（${h.count}次）`).join("、")
        : style.bannedWords.join("、");
    return [
      `请对《${titleText}》（${genre.label}）的正文做一次精准去 AI 味改写：`,
      `1. 彻底替换以下命中的禁用词与 AI 套话：${hitList}；`,
      "2. 同时打散生硬的排比和空洞过渡句，保留原文所有真实事实、数据和 [CHECK] 标记，不增删核心观点；",
      "3. 直接输出修改后的完整 Markdown 正文，不要输出任何前后解释。",
      "",
      "【当前正文】：",
      article.draftMarkdown.trim(),
    ].join("\n");
  }

  return [
    `请帮我重写《${titleText}》（${genre.label}）的开头前 2–3 段（约 150–250 字），让读者前 5 秒就被勾住：`,
    `- 文体开头抓手要求：${genre.openingHook}`,
    `- 严禁使用禁用词：${style.bannedWords.join("、")}`,
    "- 保持文章其余主体内容完整不变，只升级开头并做好与第一节的自然衔接；",
    "- 直接输出更新开头后的完整 Markdown 正文，不要输出解释性文字。",
    "",
    "【当前正文】：",
    article.draftMarkdown.trim(),
  ].join("\n");
}

function extractTaggedBlock(raw: string, tag: string): string | null {
  const regex = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = raw.match(regex);
  return match && match[1] ? match[1].trim() : null;
}

export function parseStep2Output(raw: string): ParsedStep2Output {
  const trimmed = raw.trim();
  const outlineTag = extractTaggedBlock(trimmed, "outline");
  const critiqueTag = extractTaggedBlock(trimmed, "critique");
  if (outlineTag || critiqueTag) {
    return {
      outline: outlineTag ?? "",
      critique: critiqueTag ?? "",
    };
  }
  // 兜底：尝试按常见标题切分大纲与反方压测
  const splitMatch = trimmed.match(/(?:^|\n)(#{1,3}\s*.*(?:反方|压测|漏洞|挑刺|质疑).*)/);
  if (splitMatch && typeof splitMatch.index === "number") {
    const idx = splitMatch.index;
    return {
      outline: trimmed.slice(0, idx).trim(),
      critique: trimmed.slice(idx).trim(),
    };
  }
  return {
    outline: trimmed,
    critique: "",
  };
}

export function parseStep4Output(raw: string): ParsedStep4Output {
  const trimmed = raw.trim();
  const reviewTag = extractTaggedBlock(trimmed, "review");
  const revisedTag = extractTaggedBlock(trimmed, "revised");
  if (reviewTag || revisedTag) {
    return {
      review: reviewTag ?? "",
      revised: revisedTag ?? "",
    };
  }
  const splitMatch = trimmed.match(/(?:^|\n)(#{1,3}\s*.*(?:修改后|修订后|完整正文|定稿).*)/);
  if (splitMatch && typeof splitMatch.index === "number") {
    const idx = splitMatch.index;
    const afterHeading = trimmed.slice(idx).replace(/^[^\n]*\n?/, "").trim();
    return {
      review: trimmed.slice(0, idx).trim(),
      revised: afterHeading,
    };
  }
  return {
    review: trimmed,
    revised: "",
  };
}

/** 从第 2 步大纲中自动提取二级/三级章节标题，供第 3 步一键点击切节 */
export function parseOutlineSections(outline: string): string[] {
  const sections: string[] = [];
  const seen = new Set<string>();
  const lines = outline.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*#{2,3}\s+(.+?)\s*$/);
    if (!m || !m[1]) continue;
    const cleaned = m[1].replace(/\*+/g, "").replace(/`+/g, "").trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    sections.push(cleaned);
  }
  return sections;
}

/** 按步骤解析实际执行的 AI 引擎：优先使用用户配置，缺省按最佳实践自动推荐 */
export function resolveStepEngine(
  step: 1 | 2 | 3 | 4,
  style: WritingStyleConfig,
  availableEngines: readonly import("../../constants/sessionExecutionEngine").SessionExecutionEngine[],
  fallbackEngine?: import("../../constants/sessionExecutionEngine").SessionExecutionEngine,
): import("../../constants/sessionExecutionEngine").SessionExecutionEngine {
  const configured = style.stepEngines?.[step];
  if (configured && availableEngines.includes(configured)) {
    return configured;
  }
  const preferredOrder: Record<
    1 | 2 | 3 | 4,
    readonly import("../../constants/sessionExecutionEngine").SessionExecutionEngine[]
  > = {
    1: ["gemini", "codex-rpc", "claude"],
    2: ["codex-rpc", "claude", "gemini"],
    3: ["claude", "codex-rpc", "gemini"],
    4: ["claude", "codex-rpc", "gemini"],
  };
  for (const candidate of preferredOrder[step]) {
    if (availableEngines.includes(candidate)) {
      return candidate;
    }
  }
  if (fallbackEngine && availableEngines.includes(fallbackEngine)) {
    return fallbackEngine;
  }
  return availableEngines[0] ?? "claude";
}

export function analyzeDraftQuality(
  markdown: string,
  bannedWords: readonly string[],
): DraftQualityReport {
  const trimmed = markdown.trim();
  const charCount = trimmed.replace(/\s+/g, "").length;
  const paragraphCount = trimmed
    ? trimmed.split(/\n\s*\n/).filter((p) => p.trim().length > 0).length
    : 0;
  const readingMinutes = charCount === 0 ? 0 : Math.max(1, Math.round(charCount / 400));
  const checkMatches = markdown.match(/\[CHECK\]/gi);
  const checkMarkerCount = checkMatches ? checkMatches.length : 0;

  const bannedHits: Array<{ word: string; count: number }> = [];
  for (const rawWord of bannedWords) {
    const word = rawWord.trim();
    if (!word) continue;
    let count = 0;
    let idx = markdown.indexOf(word);
    while (idx !== -1) {
      count += 1;
      idx = markdown.indexOf(word, idx + word.length);
    }
    if (count > 0) {
      bannedHits.push({ word, count });
    }
  }

  return {
    charCount,
    paragraphCount,
    readingMinutes,
    checkMarkerCount,
    bannedHits,
  };
}
