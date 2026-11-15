/** 语音听写：将 ASR 口语转写「智能整理」为可发送的清晰表达（纯函数 + prompt）。
 *
 * 设计：整理 = 纠正错字、去口头语、补标点、规整表达，但**保留全部语义与细节，不做压缩总结**。
 * LLM 走 {@link buildComposerSpeechPolishPrompt}；无 LLM 时退化为 {@link applyLocalSpeechPolishFallback}
 * 的纯本地清理，两条路径都保证落到输入框的文本已被整理过（绝不直接写入原始转写）。
 */

/** 单字口头语（语气词），任何位置出现都可安全去除。 */
const SPEECH_FILLER_SINGLE = "嗯|呃|额|诶|唉|哦|喔|噢";

/** 仅在小句开头出现时才视作口头语去除的多字迟疑语（句中可能是实义词，保守处理）。 */
const SPEECH_FILLER_LEADING = [
  "那个",
  "这个",
  "就是说",
  "就是",
  "然后呢",
  "然后就是",
  "怎么说呢",
  "这样的话",
  "对对对",
  "对对",
];

const CLAUSE_BOUNDARY = "，。！？、,.!?;:：；…\\s";

/** 句首/小句首的迟疑语：`(^|<标点>)(那个|就是…)(、，)?`。 */
const SPEECH_FILLER_LEADING_PATTERN = new RegExp(
  `(^|[${CLAUSE_BOUNDARY}])(?:${SPEECH_FILLER_LEADING.join("|")})(?=[${CLAUSE_BOUNDARY}]|$)[，、,]?`,
  "gu",
);

/** 任意位置的单字语气词：`(^|<标点/空白>)(嗯|呃…)(?=<标点/空白>|$)`。 */
const SPEECH_FILLER_SINGLE_PATTERN = new RegExp(
  `(^|[${CLAUSE_BOUNDARY}])(?:${SPEECH_FILLER_SINGLE})(?=[${CLAUSE_BOUNDARY}]|$)`,
  "gu",
);

/** 连续重复语气词（如「嗯嗯嗯」「啊啊」）压缩。 */
const SPEECH_FILLER_RUN_PATTERN = /([嗯啊呃额诶哦喔噢])\1{1,}/gu;

/** 多字迟疑语叠用（「那个那个」「就是就是」）压缩；仅折叠纯迟疑语重复，不动实义词。 */
const SPEECH_FILLER_PHRASE_RUN_PATTERN = /(那个|这个|就是|然后)(?:[，、]?\1)+/gu;

/** 模型偶尔带入的「整理后：」「以下是整理后的正文：」等标签前缀。 */
const POLISH_LABEL_PATTERN =
  /^(?:(?:以下|下面)是)?(?:整理后|整理结果|润色后|输出|结果)(?:的)?(?:内容|正文|文本)?[：:]\s*/u;

/** 模型复述原始转写的整行（「原文：……」），不属于整理结果。 */
const ECHO_LINE_PATTERN = /^\s*(?:原文|原始转写|原转写)[：:]/u;

export function buildComposerSpeechPolishPrompt(
  rawTranscript: string,
  contextText = "",
): string {
  const raw = rawTranscript.trim();
  const lines = [
    "你是语音转写整理助手。用户正在对着电脑说话，下面的文本是语音转写，整理后将作为消息发送给 AI 编码助手。",
    "请把它整理成一条自然、清晰、可直接发送的中文消息。",
    "要求：",
    "1. 纠正明显的 ASR 错字、同音字与断句错误；结合上下文恢复正确的专有名词、文件名、命令与术语，无法确定的保留原样；",
    "2. 只去掉无意义的口头语与迟疑词（嗯、啊、呃、那个、就是、然后等），保留说话人的语气与强调；不要改写成正式书面腔，不要添加「请」「您」等客套字；",
    "3. 补全必要的标点，让句子读起来自然流畅；口述的排版指令（如「换行」「逗号」「句号」）在明显是指令时转为对应符号；",
    "4. 必须完整保留原文表达的全部信息与细节：数字与单位按书面习惯规范书写（如「二零二六」写作「2026」）但不得改变数值，文件路径与命令原样保留；不要压缩、不要总结、不要扩写、不要添加原文没有的内容；",
    "5. 不要使用 Markdown，不要加任何前后说明或引号包裹。",
    "若原文已足够清晰，只做最少改动。只输出整理后的正文。",
  ];

  const context = contextText.trim();
  if (context) {
    lines.push(
      "",
      "上文（输入框中已有内容，仅用于衔接语气、保持术语与指代一致，不要重复输出上文）：",
      context.slice(-200),
    );
  }

  lines.push(
    "",
    "示例：",
    "原文：嗯 那个 帮我把登录页的按钮改成蓝色 然后 加个 loading",
    "整理后：帮我把登录页的按钮改成蓝色，然后加个 loading。",
    "",
    "原文：",
    raw,
  );
  return lines.join("\n");
}

/** 多余空白与标点的规整：折叠空白、压缩重复标点、去掉中文标点前的多余空格。 */
function tidySpeechPunctuationAndSpace(input: string): string {
  let text = input.replace(/\s+/g, " ").trim();
  if (!text) return "";
  // 折叠重复的中文/英文标点（保留省略号「……」与英文「...」语义）
  text = text.replace(/([，。！？、；：])\1+/gu, "$1");
  // 去掉中文标点前的空格、闭引号/括号前空格
  text = text.replace(/\s+([，。！？、；：）」』】])/gu, "$1");
  // 去掉开引号/括号后的空格
  text = text.replace(/([（「『【])\s+/gu, "$1");
  // 小句开头遗留的孤立标点（口头语被去掉后常见）
  text = text.replace(/(^|[。！？\n])[，、；：]+/gu, "$1");
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 无 LLM 时的本地智能整理：去语气词 / 句首迟疑语、压缩重复、规整标点与空白。
 * 保守：句中的多字词不动，只清理句首迟疑语，避免破坏语义。
 */
export function applyLocalSpeechPolishFallback(rawTranscript: string): string {
  let text = rawTranscript.replace(/\s+/g, " ").trim();
  if (!text) return "";

  // 反复清理直到稳定（去掉一个句首迟疑语后可能暴露下一个）。
  for (let i = 0; i < 4; i += 1) {
    const before = text;
    text = text.replace(SPEECH_FILLER_RUN_PATTERN, "$1");
    text = text.replace(SPEECH_FILLER_PHRASE_RUN_PATTERN, "$1");
    text = text.replace(SPEECH_FILLER_SINGLE_PATTERN, "$1");
    text = text.replace(SPEECH_FILLER_LEADING_PATTERN, "$1");
    text = tidySpeechPunctuationAndSpace(text);
    if (text === before) break;
  }

  return tidySpeechPunctuationAndSpace(text);
}

export function sanitizePolishedSpeechOutput(output: string, fallback: string): string {
  const fb = fallback.trim();
  let text = output.trim();
  if (!text) return fb;

  const fenced = /^```[\w-]*\n?([\s\S]*?)\n?```$/u.exec(text);
  if (fenced) {
    text = fenced[1]!.trim();
  }
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("「") && text.endsWith("」")) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }

  if (!text) return fb;

  // 剥离模型偶尔带入的提示词痕迹：整行「原文：」复述与首行「整理后：」类标签。
  const lines = text.split("\n").filter((line) => !ECHO_LINE_PATTERN.test(line));
  text = lines.join("\n").trim().replace(POLISH_LABEL_PATTERN, "").trim();

  if (!text) return fb;
  // 整理（非总结）不应显著变长；超长视为模型跑飞，退回本地整理结果。
  const maxLen = Math.max(fb.length * 4, fb.length + 800);
  if (text.length > maxLen) return fb;
  // 本地兜底已去过口头语，整理结果不应再比它短一半以上；过短视为过度压缩/总结。
  if (fb.length > 24 && text.length < fb.length * 0.5) return fb;
  return text;
}
