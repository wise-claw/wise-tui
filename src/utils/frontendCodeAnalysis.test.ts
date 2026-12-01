import { describe, expect, test } from "bun:test";
import {
  analyzeFrontendSource,
  findFrontendSymbolInSource,
  toCamelCase,
  toKebabCase,
  toPascalCase,
} from "./frontendCodeAnalysis";
import {
  buildVueLanguageConfiguration,
  buildVueMonarchTokensProvider,
  ensureWiseMonacoVueLanguage,
  WISE_MONACO_VUE_LANGUAGE_ID,
} from "./monacoVueLanguage";

describe("monacoVueLanguage", () => {
  test("registers vue language idempotently with TS/SCSS embedded rules", () => {
    const registered: string[] = [];
    let monarchRegistered = false;
    let configRegistered = false;

    const fakeMonaco = {
      languages: {
        getLanguages: () => [],
        register: (lang: { id: string }) => registered.push(lang.id),
        setMonarchTokensProvider: () => {
          monarchRegistered = true;
        },
        setLanguageConfiguration: () => {
          configRegistered = true;
        },
        IndentAction: { Indent: 1, IndentOutdent: 2 },
      },
    };

    ensureWiseMonacoVueLanguage(fakeMonaco);
    ensureWiseMonacoVueLanguage(fakeMonaco);

    expect(registered).toEqual([WISE_MONACO_VUE_LANGUAGE_ID]);
    expect(monarchRegistered).toBe(true);
    expect(configRegistered).toBe(true);

    const monarch = buildVueMonarchTokensProvider();
    expect(monarch.tokenizer.scriptAfterLangEquals).toBeDefined();
    expect(monarch.tokenizer.styleAfterLangEquals).toBeDefined();
    expect(monarch.tokenizer.mustache).toBeDefined();

    const conf = buildVueLanguageConfiguration();
    expect(conf.autoClosingPairs?.some((p) => p.open === "{{")).toBe(true);
  });
});

describe("frontendCodeAnalysis — Vue SFC", () => {
  const sampleVue = `<template>
  <div class="user-page">
    <UserForm
      ref="formRef"
      :user-id="currentUserId"
      @success="getList"
    />
    <user-card v-if="showCard" :title="pageTitle" />
    <span>{{ formatUserName(userName) }}</span>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import * as UserApi from '@/api/system/user'
import {
  type UserVO,
  formatUserName
} from '@/utils/user'
import UserForm from './UserForm.vue'
import UserCard from './UserCard.vue'

const props = defineProps<{
  deptId?: number
  readonly?: boolean
}>()

const emit = defineEmits<{
  (e: 'refresh', id: number): void
  (e: 'close'): void
}>()

const currentUserId = ref<number>(1)
const showCard = ref(true)
const userName = ref('Alice')
const formRef = ref<InstanceType<typeof UserForm>>()
const pageTitle = computed(() => \`Dept \${props.deptId}\`)

const getList = async () => {
  await UserApi.getUserPage({ id: currentUserId.value })
  emit('refresh', currentUserId.value)
}
</script>

<style lang="scss" scoped>
@import '@/styles/variables.scss';

.user-page {
  padding: 12px;
}
</style>`;

  test("extracts SFC blocks, multiline imports, props, emits, template tags, bindings, and style classes", () => {
    const analysis = analyzeFrontendSource(sampleVue, "src/views/system/user/index.vue");

    expect(analysis.fileKind).toBe("vue");
    expect(analysis.sfcBlocks.map((b) => `${b.tag}:${b.lang}:${b.isSetup}`)).toEqual([
      "template:html:false",
      "script:ts:true",
      "style:scss:false",
    ]);

    // Imports (including multiline + @import in style)
    expect(analysis.importByLocalName.get("UserApi")?.isNamespace).toBe(true);
    expect(analysis.importByLocalName.get("UserApi")?.specifier).toBe("@/api/system/user");
    expect(analysis.importByLocalName.get("UserVO")?.isTypeOnly).toBe(true);
    expect(analysis.importByLocalName.get("formatUserName")?.specifier).toBe("@/utils/user");
    expect(analysis.importByLocalName.get("UserForm")?.isDefault).toBe(true);
    expect(
      analysis.imports.some(
        (imp) => imp.kind === "style-import" && imp.specifier === "@/styles/variables.scss",
      ),
    ).toBe(true);

    // Declarations: refs, computed, function, props, emits, style class
    expect(analysis.declarationByName.get("currentUserId")?.kind).toBe("ref");
    expect(analysis.declarationByName.get("pageTitle")?.kind).toBe("computed");
    expect(analysis.declarationByName.get("getList")?.kind).toBe("function");
    expect(analysis.declarationByName.get("formRef")?.typeAnnotationName).toBe("UserForm");
    expect(analysis.declarations.some((d) => d.kind === "prop" && d.name === "deptId")).toBe(true);
    expect(analysis.declarations.some((d) => d.kind === "emit" && d.name === "refresh")).toBe(true);
    expect(
      analysis.declarations.some((d) => d.kind === "style-class" && d.name === "user-page"),
    ).toBe(true);

    // Template component tags (PascalCase & kebab-case)
    const compTags = analysis.templateTags.filter((t) => t.isComponent);
    expect(compTags.map((t) => `${t.tagName}->${t.pascalName}`)).toEqual([
      "UserForm->UserForm",
      "user-card->UserCard",
    ]);

    // Template props & events
    expect(
      analysis.templateAttrs.some(
        (a) =>
          a.ownerPascalName === "UserForm" && a.kind === "prop" && a.normalizedName === "userId",
      ),
    ).toBe(true);
    expect(
      analysis.templateAttrs.some(
        (a) =>
          a.ownerPascalName === "UserForm" && a.kind === "event" && a.normalizedName === "success",
      ),
    ).toBe(true);

    // Template expressions & class refs
    expect(
      analysis.identifierRefs.some(
        (r) => r.context === "template-expr" && r.name === "getList",
      ),
    ).toBe(true);
    expect(
      analysis.identifierRefs.some(
        (r) => r.context === "template-expr" && r.name === "formatUserName",
      ),
    ).toBe(true);
    expect(
      analysis.identifierRefs.some(
        (r) => r.context === "template-class" && r.name === "user-page",
      ),
    ).toBe(true);

    // Member call `UserApi.getUserPage`
    expect(
      analysis.memberAccesses.some(
        (m) => m.receiverName === "UserApi" && m.memberName === "getUserPage" && m.isCall,
      ),
    ).toBe(true);
  });

  test("locates props, emits, and style classes in target Vue source", () => {
    const propHit = findFrontendSymbolInSource(sampleVue, "index.vue", "dept-id", { kind: "prop" });
    expect(propHit?.kind).toBe("prop");
    expect(propHit?.line).toBe(24);

    const emitHit = findFrontendSymbolInSource(sampleVue, "index.vue", "refresh", { kind: "emit" });
    expect(emitHit?.kind).toBe("emit");
    expect(emitHit?.line).toBe(29);

    const styleHit = findFrontendSymbolInSource(sampleVue, "index.vue", "user-page", {
      kind: "style-class",
    });
    expect(styleHit?.kind).toBe("style-class");
    expect(styleHit?.line).toBe(48);
  });
});

describe("frontendCodeAnalysis — TSX / TS", () => {
  const sampleTsx = `import React, { useState } from 'react';
import { useUserStore } from '@/stores/user';
import { UserModal, type UserModalProps } from './UserModal';

export interface UserPanelProps {
  userId: string;
  onUpdated?: () => void;
}

export class UserServiceImpl implements UserPanelProps {
  userId = '1';
  loadUser() {
    return this.userId;
  }
}

export const UserApi = {
  getUserPage: async (page: number) => page,
  deleteUser(id: number) {
    return id;
  },
};

export function usePanelState(initial: boolean) {
  const [open, setOpen] = useState(initial);
  return { open, setOpen };
}

export function UserPanel({ userId, onUpdated }: UserPanelProps) {
  const userStore = useUserStore();
  const { open, setOpen } = usePanelState(false);
  const handleSave = () => {
    userStore.refresh();
    setOpen(false);
    onUpdated?.();
  };
  return <UserModal open={open} userId={userId} onSubmit={handleSave} />;
}`;

  test("extracts interfaces, classes, API object members, hooks, JSX tags/props, and destructuring", () => {
    const analysis = analyzeFrontendSource(sampleTsx, "src/components/UserPanel.tsx");

    expect(analysis.fileKind).toBe("tsx");
    expect(analysis.declarationByName.get("UserPanelProps")?.kind).toBe("interface");
    expect(analysis.declarationByName.get("UserServiceImpl")?.implementsTypes).toEqual([
      "UserPanelProps",
    ]);
    expect(analysis.declarationByName.get("usePanelState")?.kind).toBe("hook");
    expect(analysis.declarationByName.get("UserPanel")?.kind).toBe("component");
    expect(analysis.declarationByName.get("userStore")?.initializerCallName).toBe("useUserStore");
    expect(analysis.declarationByName.get("open")?.initializerCallName).toBe("useState");
    expect(
      analysis.declarations.some(
        (d) => d.name === "open" && d.initializerCallName === "usePanelState",
      ),
    ).toBe(true);

    // Object literal API members
    const apiMembers = analysis.membersByContainer.get("UserApi") ?? [];
    expect(apiMembers.map((m) => m.name)).toEqual(["getUserPage", "deleteUser"]);

    // JSX component tag & props
    expect(
      analysis.identifierRefs.some((r) => r.context === "jsx-tag" && r.name === "UserModal"),
    ).toBe(true);
    expect(
      analysis.identifierRefs.some(
        (r) => r.context === "jsx-prop" && r.ownerTagName === "UserModal" && r.name === "onSubmit",
      ),
    ).toBe(true);

    // Highlights include hook-decl, hook-call, component-tag, interface-decl
    expect(analysis.highlights.some((h) => h.kind === "hook-decl")).toBe(true);
    expect(analysis.highlights.some((h) => h.kind === "hook-call")).toBe(true);
    expect(analysis.highlights.some((h) => h.kind === "component-tag")).toBe(true);
    expect(analysis.highlights.some((h) => h.kind === "interface-decl")).toBe(true);
  });

  test("case conversion utilities", () => {
    expect(toCamelCase("user-form-id")).toBe("userFormId");
    expect(toPascalCase("user-form")).toBe("UserForm");
    expect(toKebabCase("UserFormModal")).toBe("user-form-modal");
  });
});
