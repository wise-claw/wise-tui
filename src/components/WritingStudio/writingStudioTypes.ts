import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";

export type ArticleGenre = "tech_deep" | "wechat_opinion" | "product_business";

export type WritingStepId = 1 | 2 | 3 | 4 | 5;

export type WritingAiStepId = 1 | 2 | 3 | 4;

export type WritingStepEngines = Partial<Record<WritingAiStepId, SessionExecutionEngine>>;

export type WritingRunKind =
  | "step1"
  | "step2"
  | "step3_section"
  | "step3_full"
  | "step4"
  | "micro_remove_banned"
  | "micro_sharpen_hook";

export interface WritingChecklist {
  checkedFacts: boolean;
  readAloud: boolean;
  personalVoice: boolean;
}

export interface DraftVersionSnapshot {
  id: string;
  label: string;
  content: string;
  createdAt: number;
}

export interface WritingArticle {
  id: string;
  title: string;
  genre: ArticleGenre;
  audience: string;
  coreThesis: string;
  currentStep: WritingStepId;
  /** 第 1 步：原始碎片笔记、语音转写、案例、数据与参考链接 */
  rawMaterials: string;
  /** 第 1 步：AI 提炼的核心论点、证据与缺口 */
  materialInsights: string;
  /** 第 2 步：带每节核心结论的二级大纲 */
  outline: string;
  /** 第 2 步：反方压测发现的逻辑漏洞与修改记录 */
  critiqueNotes: string;
  /** 第 3 步：本节种子句与关键案例 */
  seedNotes: string;
  /** 第 3 步：当前准备扩写的章节名称 */
  draftSectionLabel: string;
  /** 第 3 步：目标字数 */
  draftTargetWords: number;
  /** 第 3 / 4 / 5 步共用的正文 Markdown 草稿 */
  draftMarkdown: string;
  /** 上一次 AI 自动改写前的正文快照，用于一键撤销 */
  previousDraftMarkdown?: string;
  /** 正文历史版本快照列表（最多保留最近 10 个） */
  draftHistory?: DraftVersionSnapshot[];
  /** 第 4 步：独立审校意见与开头改写备选 */
  reviewNotes: string;
  /** 第 5 步：人工终审检查清单 */
  checklist: WritingChecklist;
  createdAt: number;
  updatedAt: number;
}

export interface WritingStyleConfig {
  /** 常驻风格规范 */
  styleRules: string;
  /** 禁用词清单（高频 AI 套话） */
  bannedWords: string[];
  /** 个人代表作片段（Few-shot 风格参考） */
  referenceSamples: string;
  /** 1→4 步分步绑定的默认执行引擎 */
  stepEngines?: WritingStepEngines;
}

export interface DraftQualityReport {
  charCount: number;
  paragraphCount: number;
  readingMinutes: number;
  checkMarkerCount: number;
  bannedHits: Array<{ word: string; count: number }>;
}

export interface ParsedStep2Output {
  outline: string;
  critique: string;
}

export interface ParsedStep4Output {
  review: string;
  revised: string;
}
