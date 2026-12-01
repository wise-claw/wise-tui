import { describe, expect, test } from "bun:test";
import { analyzeFrontendSource } from "../utils/frontendCodeAnalysis";
import {
  findFrontendImplementations,
  inferFrontendProjectRoot,
  listFrontendImportCompletions,
  resolveFrontendComponentInfo,
  resolveFrontendNavigationAtPosition,
  type FrontendNavigationIo,
} from "./monacoFrontendNavigation";

function createMockIo(files: Record<string, string>): FrontendNavigationIo {
  const normFiles = new Map<string, string>();
  for (const [k, v] of Object.entries(files)) {
    normFiles.set(k.replace(/\\/g, "/").replace(/^\/+/, ""), v);
  }
  return {
    readFile: async (_repo, rel) => {
      const hit = normFiles.get(rel.replace(/\\/g, "/").replace(/^\/+/, ""));
      if (hit === undefined) throw new Error(`ENOENT: ${rel}`);
      return hit;
    },
    searchFiles: async (_repo, query) => {
      const q = query.toLowerCase();
      return Array.from(normFiles.keys())
        .filter((p) => p.toLowerCase().includes(q))
        .map((path) => ({ path, isDir: false }));
    },
    searchContents: async (_repo, query) => {
      const out: Array<{ path: string; line: number; preview: string }> = [];
      for (const [path, content] of normFiles.entries()) {
        const lines = content.split(/\r?\n/);
        lines.forEach((lineText, idx) => {
          if (lineText.includes(query)) {
            out.push({ path, line: idx + 1, preview: lineText });
          }
        });
      }
      return out;
    },
    listDir: async (_repo, relDir) => {
      const prefix = relDir ? `${relDir.replace(/\/+$/, "")}/` : "";
      const names = new Set<string>();
      for (const p of normFiles.keys()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const first = rest.split("/")[0];
        if (first) names.add(first);
      }
      return Array.from(names);
    },
    loadTsProfile: async () => ({
      compilerOptions: {
        baseUrl: ".",
        paths: {
          "@/*": ["src/*"],
        },
      },
    }),
  };
}

describe("monacoFrontendNavigation", () => {
  const repoFiles: Record<string, string> = {
    "yudao-ui/yudao-ui-admin-vue3/src/views/system/user/index.vue": `<template>
  <div class="user-wrapper">
    <UserForm :user-id="selectedId" @success="getList" />
    <auto-badge />
    <span>{{ pageTitle }}</span>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import * as UserApi from '@/api/system/user'
import {
  formatUserName
} from '@/utils'
import UserForm from './UserForm.vue'

const selectedId = ref(1)
const pageTitle = ref('用户管理')

const getList = async () => {
  await UserApi.getUserPage({ id: selectedId.value })
  formatUserName('admin')
}
</script>

<style lang="scss" scoped>
.user-wrapper {
  padding: 16px;
}
</style>`,
    "yudao-ui/yudao-ui-admin-vue3/src/views/system/user/UserForm.vue": `<template>
  <div>Form</div>
</template>

<script setup lang="ts">
const props = defineProps<{
  userId: number
  title?: string
}>()
const emit = defineEmits<{
  (e: 'success', id: number): void
}>()
</script>`,
    "yudao-ui/yudao-ui-admin-vue3/src/components/AutoBadge.vue": `<template><span>badge</span></template>
<script setup lang="ts">
defineProps<{ label?: string }>()
</script>`,
    "yudao-ui/yudao-ui-admin-vue3/src/api/system/user.ts": `export interface UserVO {
  id: number
  username: string
}

export const getUserPage = async (params: { id: number }) => {
  return params
}
`,
    "yudao-ui/yudao-ui-admin-vue3/src/utils/index.ts": `export * from './format'`,
    "yudao-ui/yudao-ui-admin-vue3/src/utils/format.ts": `export function formatUserName(name: string): string {
  return name.trim()
}`,
    "src/services/AuthService.ts": `export interface AuthService {
  login(user: string): Promise<void>
}
`,
    "src/services/AuthServiceImpl.ts": `import type { AuthService } from './AuthService'

export class AuthServiceImpl implements AuthService {
  async login(user: string) {
    console.log(user)
  }
}
`,
    "src/components/UserModal.tsx": `export interface UserModalProps {
  open: boolean
  onSubmit: () => void
}

export function UserModal({ open, onSubmit }: UserModalProps) {
  return <button onClick={onSubmit}>{String(open)}</button>
}
`,
    "src/pages/UsersPage.tsx": `import { UserModal } from '../components/UserModal'

export function UsersPage() {
  const handleSave = () => {}
  return <UserModal open={true} onSubmit={handleSave} />
}
`,
  };

  const io = createMockIo(repoFiles);

  test("infers monorepo sub-project root for @/ alias resolution", () => {
    expect(
      inferFrontendProjectRoot("yudao-ui/yudao-ui-admin-vue3/src/views/system/user/index.vue"),
    ).toBe("yudao-ui/yudao-ui-admin-vue3");
    expect(inferFrontendProjectRoot("src/pages/UsersPage.tsx")).toBe("");
  });

  test("Vue: jumps from template component, prop, emit, expression, and CSS class", async () => {
    const vuePath = "yudao-ui/yudao-ui-admin-vue3/src/views/system/user/index.vue";
    const vueSource = repoFiles[vuePath]!;
    const analysis = analyzeFrontendSource(vueSource, vuePath);

    // 1) `<UserForm` → UserForm.vue `<script>` line 5
    const compRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: vuePath,
      analysis,
      lineNumber: 3,
      column: 7,
      io,
    });
    expect(compRes?.targets[0]?.path).toBe(
      "yudao-ui/yudao-ui-admin-vue3/src/views/system/user/UserForm.vue",
    );
    expect(compRes?.targets[0]?.line).toBe(5);

    // 2) `:user-id` prop → UserForm.vue `userId: number` line 7
    const propRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: vuePath,
      analysis,
      lineNumber: 3,
      column: 18,
      io,
    });
    expect(propRes?.targets[0]?.path).toBe(
      "yudao-ui/yudao-ui-admin-vue3/src/views/system/user/UserForm.vue",
    );
    expect(propRes?.targets[0]?.line).toBe(7);
    expect(propRes?.targets[0]?.kind).toBe("prop");

    // 3) `@success` emit → UserForm.vue `(e: 'success'...)` line 11
    const emitRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: vuePath,
      analysis,
      lineNumber: 3,
      column: 41,
      io,
    });
    expect(emitRes?.targets[0]?.path).toBe(
      "yudao-ui/yudao-ui-admin-vue3/src/views/system/user/UserForm.vue",
    );
    expect(emitRes?.targets[0]?.line).toBe(11);
    expect(emitRes?.targets[0]?.kind).toBe("emit");

    // 4) `getList` handler in `@success="getList"` → same file line 20
    const handlerRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: vuePath,
      analysis,
      lineNumber: 3,
      column: 49,
      io,
    });
    expect(handlerRes?.targets[0]?.path).toBe(vuePath);
    expect(handlerRes?.targets[0]?.line).toBe(20);

    // 5) `<auto-badge />` auto-imported component → AutoBadge.vue
    const autoCompRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: vuePath,
      analysis,
      lineNumber: 4,
      column: 8,
      io,
    });
    expect(autoCompRes?.targets[0]?.path).toBe(
      "yudao-ui/yudao-ui-admin-vue3/src/components/AutoBadge.vue",
    );

    // 6) `class="user-wrapper"` → `<style>` `.user-wrapper` line 27
    const classRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: vuePath,
      analysis,
      lineNumber: 2,
      column: 18,
      io,
    });
    expect(classRes?.targets[0]?.path).toBe(vuePath);
    expect(classRes?.targets[0]?.line).toBe(27);
    expect(classRes?.targets[0]?.kind).toBe("style");
  });

  test("Vue/TS: follows namespace member call `UserApi.getUserPage` and barrel re-export `formatUserName`", async () => {
    const vuePath = "yudao-ui/yudao-ui-admin-vue3/src/views/system/user/index.vue";
    const analysis = analyzeFrontendSource(repoFiles[vuePath]!, vuePath);

    // `UserApi.getUserPage(...)` → user.ts line 6
    const memberRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: vuePath,
      analysis,
      lineNumber: 21,
      column: 19,
      io,
    });
    expect(memberRes?.targets[0]?.path).toBe(
      "yudao-ui/yudao-ui-admin-vue3/src/api/system/user.ts",
    );
    expect(memberRes?.targets[0]?.line).toBe(6);

    // `formatUserName('admin')` via barrel `utils/index.ts` → `utils/format.ts` line 1
    const barrelRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: vuePath,
      analysis,
      lineNumber: 22,
      column: 6,
      io,
    });
    expect(barrelRes?.targets[0]?.path).toBe(
      "yudao-ui/yudao-ui-admin-vue3/src/utils/format.ts",
    );
    expect(barrelRes?.targets[0]?.line).toBe(1);
  });

  test("TSX: jumps from JSX component tag & prop to target component and Props interface", async () => {
    const pagePath = "src/pages/UsersPage.tsx";
    const analysis = analyzeFrontendSource(repoFiles[pagePath]!, pagePath);

    // `<UserModal` → UserModal.tsx line 6
    const tagRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: pagePath,
      analysis,
      lineNumber: 5,
      column: 13,
      io,
    });
    expect(tagRes?.targets[0]?.path).toBe("src/components/UserModal.tsx");
    expect(tagRes?.targets[0]?.line).toBe(6);

    // `onSubmit` JSX prop → UserModal.tsx `UserModalProps.onSubmit` line 3
    const propRes = await resolveFrontendNavigationAtPosition({
      repositoryPath: "/repo",
      fromRelativePath: pagePath,
      analysis,
      lineNumber: 5,
      column: 36,
      io,
    });
    expect(propRes?.targets[0]?.path).toBe("src/components/UserModal.tsx");
    expect(propRes?.targets[0]?.line).toBe(3);
  });

  test("TS: finds interface implementations and resolves component props/emits + import path completions", async () => {
    const impls = await findFrontendImplementations(
      "/repo",
      "src/services/AuthService.ts",
      "AuthService",
      io,
    );
    expect(impls).toHaveLength(1);
    expect(impls[0]?.path).toBe("src/services/AuthServiceImpl.ts");
    expect(impls[0]?.line).toBe(3);

    const vuePath = "yudao-ui/yudao-ui-admin-vue3/src/views/system/user/index.vue";
    const info = await resolveFrontendComponentInfo(
      "/repo",
      vuePath,
      analyzeFrontendSource(repoFiles[vuePath]!, vuePath),
      "UserForm",
      io,
    );
    expect(info?.props.map((p) => p.name)).toEqual(["userId", "title"]);
    expect(info?.emits.map((e) => e.name)).toEqual(["success"]);

    const completions = await listFrontendImportCompletions(
      "/repo",
      vuePath,
      "@/api/system/",
      io,
    );
    expect(completions.map((c) => c.insertText)).toEqual(["user"]);
  });
});
