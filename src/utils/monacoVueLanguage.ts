/**
 * Monaco 专用的 Vue SFC (`vue`) 语言注册：
 *
 * Monaco 内置仅把 `.vue` 映射到 `html`，而 `html.js` 只识别 `<script type="...">` 而不识别
 * `<script lang="ts">` / `<script setup lang="ts">` / `<style lang="scss">` / `<style lang="less">`，
 * 也不识别 Vue 模板指令（`v-if`、`v-for`、`v-model`、`@click`、`:prop`、`#slot`）、
 * 插值 `{{ ... }}` 与自定义组件标签（`<UserForm>` / `<el-table>`）。
 *
 * 本模块向 Monaco 注册独立的 `"vue"` 语言 ID，提供接近 VS Code (Volar) / WebStorm 的：
 * 1. `<script lang="ts" | "tsx">` → 内嵌 `text/typescript` 词法高亮；
 * 2. `<script>` / `<script lang="js" | "jsx">` → 内嵌 `text/javascript`；
 * 3. `<style lang="scss" | "sass">` → `text/x-scss`，`<style lang="less">` → `text/x-less`，默认 `text/css`；
 * 4. `<template>` 内 Vue 指令、修饰符、插值表达式与 PascalCase/kebab-case 组件标签着色；
 * 5. 自动闭合括号/引号/插值 `{{ }}`、标签回车自动缩进与区域折叠。
 */
import type * as Monaco from "monaco-editor";

export const WISE_MONACO_VUE_LANGUAGE_ID = "vue";

const registeredMonacoInstances = new WeakSet<object>();

const VOID_HTML_ELEMENTS = [
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "keygen",
  "link",
  "menuitem",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
];

/** 构建 Vue SFC 的 Monaco LanguageConfiguration。 */
export function buildVueLanguageConfiguration(
  indentAction: { Indent: number; IndentOutdent: number } = { Indent: 1, IndentOutdent: 2 },
): Monaco.languages.LanguageConfiguration {
  return {
    wordPattern: /(-?\d*\.\d\w*)|([^`~!@#$%^&*()=+[{\]}\\|;:'",.<>/?\s]+)/g,
    comments: {
      blockComment: ["<!--", "-->"],
    },
    brackets: [
      ["<!--", "-->"],
      ["<", ">"],
      ["{{", "}}"],
      ["{", "}"],
      ["[", "]"],
      ["(", ")"],
    ],
    autoClosingPairs: [
      { open: "{{", close: "}}" },
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: '"', close: '"', notIn: ["string"] },
      { open: "'", close: "'", notIn: ["string"] },
      { open: "`", close: "`", notIn: ["string"] },
      { open: "<!--", close: "-->", notIn: ["comment", "string"] },
    ],
    surroundingPairs: [
      { open: '"', close: '"' },
      { open: "'", close: "'" },
      { open: "`", close: "`" },
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: "<", close: ">" },
    ],
    onEnterRules: [
      {
        beforeText: new RegExp(
          `<(?!(?:${VOID_HTML_ELEMENTS.join("|")})\\b)([_:\\w][_:\\w-.\\d]*)([^/>]*(?!/)>)[^<]*$`,
          "i",
        ),
        afterText: /^<\/([_:\w][_:\w-.\d]*)\s*>$/i,
        action: {
          indentAction: indentAction.IndentOutdent,
        },
      },
      {
        beforeText: new RegExp(
          `<(?!(?:${VOID_HTML_ELEMENTS.join("|")})\\b)([_:\\w][_:\\w-.\\d]*)([^/>]*(?!/)>)[^<]*$`,
          "i",
        ),
        action: {
          indentAction: indentAction.Indent,
        },
      },
    ],
    folding: {
      markers: {
        start: /^\s*<!--\s*#region\b.*-->/,
        end: /^\s*<!--\s*#endregion\b.*-->/,
      },
    },
  };
}

/** 构建 Vue SFC 的 Monaco Monarch 词法规则（导出供单测验证）。 */
export function buildVueMonarchTokensProvider(): Monaco.languages.IMonarchLanguage {
  return {
    defaultToken: "",
    tokenPostfix: ".vue",
    ignoreCase: false,
    tokenizer: {
      root: [
        [/<!DOCTYPE/i, "metatag", "@doctype"],
        [/<!--/, "comment", "@comment"],
        [/\{\{/, { token: "delimiter.mustache", next: "@mustache" }],

        // 顶层 <script> 与 <style> 块（识别 lang="ts"/"tsx"/"scss"/"less"）
        [/(<)(script)(?=[\s/>])/i, ["delimiter", { token: "tag.sfc", next: "@scriptOpenTag" }]],
        [/(<)(style)(?=[\s/>])/i, ["delimiter", { token: "tag.sfc", next: "@styleOpenTag" }]],
        [/(<)(template)(?=[\s/>])/i, ["delimiter", { token: "tag.sfc", next: "@templateTag" }]],
        [/(<\/)(template)(\s*)(>)/i, ["delimiter", "tag.sfc", "", "delimiter"]],

        // PascalCase 自定义组件标签（<UserForm /> / <UserForm> / </UserForm>）
        [/(<)([A-Z][\w.-]*)(\s*)(\/>)/, ["delimiter", "type.identifier.tag", "", "delimiter"]],
        [/(<)([A-Z][\w.-]*)(?=[\s/>])/, ["delimiter", { token: "type.identifier.tag", next: "@vueTag" }]],
        [/(<\/)([A-Z][\w.-]*)(?=[\s>])/, ["delimiter", { token: "type.identifier.tag", next: "@vueTag" }]],

        // kebab-case 自定义组件标签（至少含一个连字符，如 <el-table> / <user-form>）
        [/(<)([a-z][\w]*-[\w.-]*)(\s*)(\/>)/, ["delimiter", "type.identifier.tag", "", "delimiter"]],
        [/(<)([a-z][\w]*-[\w.-]*)(?=[\s/>])/, ["delimiter", { token: "type.identifier.tag", next: "@vueTag" }]],
        [/(<\/)([a-z][\w]*-[\w.-]*)(?=[\s>])/, ["delimiter", { token: "type.identifier.tag", next: "@vueTag" }]],

        // 普通 HTML 标签
        [/(<)((?:[\w-]+:)?[\w-]+)(\s*)(\/>)/, ["delimiter", "tag", "", "delimiter"]],
        [/(<)((?:[\w-]+:)?[\w-]+)(?=[\s/>])/, ["delimiter", { token: "tag", next: "@vueTag" }]],
        [/(<\/)((?:[\w-]+:)?[\w-]+)(?=[\s>])/, ["delimiter", { token: "tag", next: "@vueTag" }]],

        [/</, "delimiter"],
        [/[^<{]+/, ""],
        [/\{/, ""],
      ],

      doctype: [
        [/[^>]+/, "metatag.content"],
        [/>/, "metatag", "@pop"],
      ],

      comment: [
        [/-->/, "comment", "@pop"],
        [/[^-]+/, "comment.content"],
        [/./, "comment.content"],
      ],

      // {{ expression }} 模板插值
      mustache: [
        [/\}\}/, { token: "delimiter.mustache", next: "@pop" }],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/`([^`\\]|\\.)*`/, "string"],
        [/\b(?:true|false|null|undefined|typeof|instanceof|new|in|of)\b/, "keyword"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/[A-Za-z_$][\w$]*/, "identifier"],
        [/[()[\]{}.,?:!+\-*/%&|^~=<>]+/, "delimiter"],
        [/\s+/, ""],
      ],

      // <template ...> 开始标签
      templateTag: [
        [/\/?>/, "delimiter", "@pop"],
        [/(#[A-Za-z0-9_.-]+|v-[A-Za-z0-9_.:-]+)/, "keyword.directive"],
        [/"([^"]*)"/, "attribute.value"],
        [/'([^']*)'/, "attribute.value"],
        [/[\w-]+/, "attribute.name"],
        [/=/, "delimiter"],
        [/[ \t\r\n]+/, ""],
      ],

      // 模板内元素标签属性（支持 v-if / @click.prevent / :prop / #slot）
      vueTag: [
        [/\/?>/, "delimiter", "@pop"],
        // Vue 指令与缩写：v-if / v-model.trim / @click.stop / :disabled / #default
        [/(v-[A-Za-z0-9_-]+(?::[A-Za-z0-9_[\]-]+)?(?:\.[A-Za-z0-9_-]+)*)/, "keyword.directive"],
        [/(@[A-Za-z0-9_:[\]-]+(?:\.[A-Za-z0-9_-]+)*)/, "keyword.directive.event"],
        [/(:[A-Za-z0-9_[\]-]+(?:\.[A-Za-z0-9_-]+)*)/, "keyword.directive.bind"],
        [/(#[A-Za-z0-9_[\]-]+)/, "keyword.directive.slot"],
        [/"([^"]*)"/, "attribute.value"],
        [/'([^']*)'/, "attribute.value"],
        [/[\w-]+/, "attribute.name"],
        [/=/, "delimiter"],
        [/[ \t\r\n]+/, ""],
      ],

      // ── <script> 块（检测 lang="ts" / "tsx"） ──
      scriptOpenTag: [
        [/\blang\b(?=\s*=)/, "attribute.name", "@scriptAfterLang"],
        [/\bsetup\b/, "keyword.directive"],
        [/"([^"]*)"/, "attribute.value"],
        [/'([^']*)'/, "attribute.value"],
        [/[\w-]+/, "attribute.name"],
        [/=/, "delimiter"],
        [
          />/,
          {
            token: "delimiter",
            next: "@scriptEmbedded",
            nextEmbedded: "text/javascript",
          },
        ],
        [/[ \t\r\n]+/, ""],
        [/(<\/)(script\s*)(>)/i, ["delimiter", "tag.sfc", { token: "delimiter", next: "@pop" }]],
      ],

      scriptAfterLang: [
        [/=/, "delimiter", "@scriptAfterLangEquals"],
        [
          />/,
          {
            token: "delimiter",
            next: "@scriptEmbedded",
            nextEmbedded: "text/javascript",
          },
        ],
        [/[ \t\r\n]+/, ""],
        [/<\/script\s*>/i, { token: "@rematch", next: "@pop" }],
      ],

      scriptAfterLangEquals: [
        [
          /["'](?:ts|tsx|typescript)["']/i,
          {
            token: "attribute.value",
            switchTo: "@scriptWithCustomLang.text/typescript",
          },
        ],
        [
          /["'](?:js|jsx|javascript)["']/i,
          {
            token: "attribute.value",
            switchTo: "@scriptWithCustomLang.text/javascript",
          },
        ],
        [
          /"([^"]*)"/,
          {
            token: "attribute.value",
            switchTo: "@scriptWithCustomLang.text/javascript",
          },
        ],
        [
          /'([^']*)'/,
          {
            token: "attribute.value",
            switchTo: "@scriptWithCustomLang.text/javascript",
          },
        ],
        [
          />/,
          {
            token: "delimiter",
            next: "@scriptEmbedded",
            nextEmbedded: "text/javascript",
          },
        ],
        [/[ \t\r\n]+/, ""],
        [/<\/script\s*>/i, { token: "@rematch", next: "@pop" }],
      ],

      scriptWithCustomLang: [
        [
          />/,
          {
            token: "delimiter",
            next: "@scriptEmbedded.$S2",
            nextEmbedded: "$S2",
          },
        ],
        [/\bsetup\b/, "keyword.directive"],
        [/"([^"]*)"/, "attribute.value"],
        [/'([^']*)'/, "attribute.value"],
        [/[\w-]+/, "attribute.name"],
        [/=/, "delimiter"],
        [/[ \t\r\n]+/, ""],
        [/<\/script\s*>/i, { token: "@rematch", next: "@pop" }],
      ],

      scriptEmbedded: [
        [/<\/script/i, { token: "@rematch", next: "@pop", nextEmbedded: "@pop" }],
        [/[^<]+/, ""],
      ],

      // ── <style> 块（检测 lang="scss" / "less"） ──
      styleOpenTag: [
        [/\blang\b(?=\s*=)/, "attribute.name", "@styleAfterLang"],
        [/\bscoped\b|\bmodule\b/, "keyword.directive"],
        [/"([^"]*)"/, "attribute.value"],
        [/'([^']*)'/, "attribute.value"],
        [/[\w-]+/, "attribute.name"],
        [/=/, "delimiter"],
        [
          />/,
          {
            token: "delimiter",
            next: "@styleEmbedded",
            nextEmbedded: "text/css",
          },
        ],
        [/[ \t\r\n]+/, ""],
        [/(<\/)(style\s*)(>)/i, ["delimiter", "tag.sfc", { token: "delimiter", next: "@pop" }]],
      ],

      styleAfterLang: [
        [/=/, "delimiter", "@styleAfterLangEquals"],
        [
          />/,
          {
            token: "delimiter",
            next: "@styleEmbedded",
            nextEmbedded: "text/css",
          },
        ],
        [/[ \t\r\n]+/, ""],
        [/<\/style\s*>/i, { token: "@rematch", next: "@pop" }],
      ],

      styleAfterLangEquals: [
        [
          /["'](?:scss|sass)["']/i,
          {
            token: "attribute.value",
            switchTo: "@styleWithCustomLang.text/x-scss",
          },
        ],
        [
          /["']less["']/i,
          {
            token: "attribute.value",
            switchTo: "@styleWithCustomLang.text/x-less",
          },
        ],
        [
          /["']css["']/i,
          {
            token: "attribute.value",
            switchTo: "@styleWithCustomLang.text/css",
          },
        ],
        [
          /"([^"]*)"/,
          {
            token: "attribute.value",
            switchTo: "@styleWithCustomLang.text/css",
          },
        ],
        [
          /'([^']*)'/,
          {
            token: "attribute.value",
            switchTo: "@styleWithCustomLang.text/css",
          },
        ],
        [
          />/,
          {
            token: "delimiter",
            next: "@styleEmbedded",
            nextEmbedded: "text/css",
          },
        ],
        [/[ \t\r\n]+/, ""],
        [/<\/style\s*>/i, { token: "@rematch", next: "@pop" }],
      ],

      styleWithCustomLang: [
        [
          />/,
          {
            token: "delimiter",
            next: "@styleEmbedded.$S2",
            nextEmbedded: "$S2",
          },
        ],
        [/\bscoped\b|\bmodule\b/, "keyword.directive"],
        [/"([^"]*)"/, "attribute.value"],
        [/'([^']*)'/, "attribute.value"],
        [/[\w-]+/, "attribute.name"],
        [/=/, "delimiter"],
        [/[ \t\r\n]+/, ""],
        [/<\/style\s*>/i, { token: "@rematch", next: "@pop" }],
      ],

      styleEmbedded: [
        [/<\/style/i, { token: "@rematch", next: "@pop", nextEmbedded: "@pop" }],
        [/[^<]+/, ""],
      ],
    },
  };
}

interface MonacoVueLanguageRegistrar {
  languages?: {
    getLanguages?: () => Array<{ id: string }>;
    register?: (language: {
      id: string;
      extensions?: string[];
      aliases?: string[];
      mimetypes?: string[];
    }) => void;
    setLanguageConfiguration?: (
      languageId: string,
      configuration: Monaco.languages.LanguageConfiguration,
    ) => void;
    setMonarchTokensProvider?: (
      languageId: string,
      provider: Monaco.languages.IMonarchLanguage,
    ) => void;
    IndentAction?: { Indent: number; IndentOutdent: number };
  };
}

/**
 * 向 Monaco 实例幂等注册 `"vue"` 语言（每个 monaco 实例只执行一次）。
 * 安全兼容单测 mock（缺少 languages 方法时静默跳过）。
 */
export function ensureWiseMonacoVueLanguage(monaco: unknown): void {
  if (!monaco || typeof monaco !== "object") return;
  if (registeredMonacoInstances.has(monaco)) return;

  const languages = (monaco as MonacoVueLanguageRegistrar).languages;
  if (
    !languages ||
    typeof languages.register !== "function" ||
    typeof languages.setMonarchTokensProvider !== "function"
  ) {
    return;
  }

  const alreadyRegistered = languages
    .getLanguages?.()
    .some((lang) => lang.id === WISE_MONACO_VUE_LANGUAGE_ID);
  if (!alreadyRegistered) {
    languages.register({
      id: WISE_MONACO_VUE_LANGUAGE_ID,
      extensions: [".vue"],
      aliases: ["Vue", "vue"],
      mimetypes: ["text/x-vue"],
    });
  }

  languages.setMonarchTokensProvider(WISE_MONACO_VUE_LANGUAGE_ID, buildVueMonarchTokensProvider());
  if (typeof languages.setLanguageConfiguration === "function") {
    languages.setLanguageConfiguration(
      WISE_MONACO_VUE_LANGUAGE_ID,
      buildVueLanguageConfiguration(languages.IndentAction),
    );
  }
  registeredMonacoInstances.add(monaco);
}
