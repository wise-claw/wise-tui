import {
  isSessionExecutionEngine,
  normalizeSessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import type {
  ArticleGenre,
  WritingAiStepId,
  WritingArticle,
  WritingStepEngines,
  WritingStyleConfig,
} from "./writingStudioTypes";
import { DEFAULT_STYLE_CONFIG } from "./writingStudioTemplates";

const ARTICLES_STORAGE_KEY = "wise.writingStudio.articles.v1";
const STYLE_CONFIG_STORAGE_KEY = "wise.writingStudio.styleConfig.v1";
const ACTIVE_ARTICLE_STORAGE_KEY = "wise.writingStudio.activeArticleId.v1";

export function createBlankArticle(genre: ArticleGenre = "tech_deep", title = ""): WritingArticle {
  const now = Date.now();
  return {
    id: `article_${now}_${Math.random().toString(36).slice(2, 7)}`,
    title: title.trim() || "未命名文章",
    genre,
    audience: "",
    coreThesis: "",
    currentStep: 1,
    rawMaterials: "",
    materialInsights: "",
    outline: "",
    critiqueNotes: "",
    seedNotes: "",
    draftSectionLabel: "第 1 节",
    draftTargetWords: 600,
    draftMarkdown: "",
    draftHistory: [],
    reviewNotes: "",
    checklist: {
      checkedFacts: false,
      readAloud: false,
      personalVoice: false,
    },
    createdAt: now,
    updatedAt: now,
  };
}

function createStarterArticle(): WritingArticle {
  const base = createBlankArticle("tech_deep", "示例：如何设计高质量 AI 写作工作流");
  return {
    ...base,
    audience: "关注 AI 效率与内容质量的工程师、产品经理与创作者",
    coreThesis: "高质量 AI 写作的关键不是一条万能 Prompt，而是人供素材 + 五步分工 + 独立审校。",
    rawMaterials:
      "- 直接让 AI 一句话写全文，通常语法无误但空洞死板\n- 拆成 5 步：素材倾倒 → 大纲压测 → 种子句扩写 → 独立新会话审校 → 人工终审\n- 缺失事实强制标 [CHECK]，避免 AI 编造数据\n- 维护个人风格规范与禁用词清单（如赋能、闭环、总而言之）",
  };
}

export function loadWritingArticles(): WritingArticle[] {
  try {
    const raw = localStorage.getItem(ARTICLES_STORAGE_KEY);
    if (!raw) {
      return [createStarterArticle()];
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return [createStarterArticle()];
    }
    return parsed as WritingArticle[];
  } catch {
    return [createStarterArticle()];
  }
}

export function saveWritingArticles(articles: WritingArticle[]): void {
  try {
    localStorage.setItem(ARTICLES_STORAGE_KEY, JSON.stringify(articles));
  } catch {
    /* ignore storage quota errors */
  }
}

export function loadActiveArticleId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_ARTICLE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function saveActiveArticleId(id: string | null): void {
  try {
    if (id) {
      localStorage.setItem(ACTIVE_ARTICLE_STORAGE_KEY, id);
    } else {
      localStorage.removeItem(ACTIVE_ARTICLE_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
}

function parseStepEngines(raw: unknown): WritingStepEngines | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const out: WritingStepEngines = {};
  for (const step of [1, 2, 3, 4] as WritingAiStepId[]) {
    const val = record[String(step)];
    if (typeof val === "string" && isSessionExecutionEngine(val)) {
      out[step] = normalizeSessionExecutionEngine(val);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function loadWritingStyleConfig(): WritingStyleConfig {
  try {
    const raw = localStorage.getItem(STYLE_CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_STYLE_CONFIG, bannedWords: [...DEFAULT_STYLE_CONFIG.bannedWords] };
    const parsed = JSON.parse(raw) as Partial<WritingStyleConfig>;
    return {
      styleRules: typeof parsed.styleRules === "string" ? parsed.styleRules : DEFAULT_STYLE_CONFIG.styleRules,
      bannedWords: Array.isArray(parsed.bannedWords)
        ? parsed.bannedWords.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
        : [...DEFAULT_STYLE_CONFIG.bannedWords],
      referenceSamples: typeof parsed.referenceSamples === "string" ? parsed.referenceSamples : "",
      stepEngines: parseStepEngines(parsed.stepEngines),
    };
  } catch {
    return { ...DEFAULT_STYLE_CONFIG, bannedWords: [...DEFAULT_STYLE_CONFIG.bannedWords] };
  }
}

export function saveWritingStyleConfig(config: WritingStyleConfig): void {
  try {
    localStorage.setItem(STYLE_CONFIG_STORAGE_KEY, JSON.stringify(config));
  } catch {
    /* ignore */
  }
}
