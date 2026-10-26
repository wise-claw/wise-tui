import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { vendorImportsPlugin } from "./vite-vendor-imports.mjs";

async function bundle(source, check, { initialization = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wise-icon-imports-"));
  try {
    mkdirSync(join(root, "icons"));
    writeFileSync(join(root, "icons/index.js"), `${initialization}\nexport { default as CheckOutlined } from './CheckOutlined.js';\nexport { default as IconCheck } from './IconCheck.js';\nexport { default as Unused } from './Unused.js';`);
    writeFileSync(join(root, "icons/CheckOutlined.js"), `export default 'ant-check';`);
    writeFileSync(join(root, "icons/IconCheck.js"), `import './style.css'; export default 'semi-check';`);
    writeFileSync(join(root, "icons/style.css"), `.icon { color: red; }`);
    // Traversing the unused barrel member would fail the build.
    writeFileSync(join(root, "icons/Unused.js"), `import 'missing-unused-icon-dependency';`);
    const semi = join(root, "node_modules/@douyinfe/semi-ui/lib/es");
    mkdirSync(join(semi, "widget"), { recursive: true });
    writeFileSync(join(semi, "index.js"), `
      import './base.css';
      export { default as Widget } from './widget/index.js';
      export { token as ThemeToken } from './theme.js';
      export { default as Unused } from './missing-unused-component.js';
    `);
    writeFileSync(join(semi, "base.css"), `.semi-base { display: block; }`);
    writeFileSync(join(semi, "theme.js"), `export const token = 'theme';`);
    writeFileSync(join(semi, "widget/index.js"), `import { ThemeToken as token } from '../index'; export default token + '-widget';`);
    writeFileSync(join(root, "entry.ts"), source);
    const result = await build({
      root, configFile: false, logLevel: "silent",
      plugins: [{
        name: "fixture-icon-resolver",
        resolveId(id) {
          if (id === "@ant-design/icons/es/icons" || id === "@douyinfe/semi-icons/lib/es/icons/index.js") return join(root, "icons/index.js");
          if (id === "@douyinfe/semi-ui/lib/es/index.js") return join(semi, "index.js");
        },
      }, vendorImportsPlugin()],
      build: {
        write: false, minify: false, sourcemap: true,
        rollupOptions: {
          input: join(root, "entry.ts"),
          external: ["@ant-design/icons", "@douyinfe/semi-icons", "@douyinfe/semi-ui"],
          preserveEntrySignatures: "strict",
        },
      },
    });
    await check(result.output, root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("build resolves aliased icons directly and retains icon CSS without loading unused siblings", async () => {
  await bundle(`
    import type { IconType } from '@ant-design/icons';
    import { CheckOutlined as Check } from '@ant-design/icons';
    import { IconCheck } from '@douyinfe/semi-icons';
    export const icons = [Check, IconCheck];
  `, async (output, root) => {
    const chunk = output.find(item => item.type === "chunk");
    expect(chunk.code).not.toContain("@ant-design/icons");
    expect(chunk.code).not.toContain("@douyinfe/semi-icons");
    const path = join(root, "bundle.mjs");
    writeFileSync(path, chunk.code);
    const bundled = await import(path);
    expect(bundled.icons).toEqual(["ant-check", "semi-check"]);
    expect(output.some(item => item.type === "asset" && item.fileName.endsWith(".css") && item.source.includes(".icon"))).toBe(true);
    expect(chunk.map.sources.some(name => name.includes("entry.ts"))).toBe(true);
  });
});

test("defaults and non-icon helpers keep their public API while known icons use direct imports", async () => {
  await bundle(`
    import Icon, { CheckOutlined as Check, getTwoToneColor as color, FutureIcon } from '@ant-design/icons';
    export const values = [Icon, Check, color, FutureIcon];
  `, output => {
    const code = output.find(item => item.type === "chunk").code;
    expect(code).toContain('from "@ant-design/icons"');
    expect(code).toContain("getTwoToneColor");
    expect(code).toContain("FutureIcon");
    expect(code).toContain("ant-check");
    expect(code).not.toContain("CheckOutlined");
  });
});

test("namespace imports, side-effect imports and import-like strings are preserved", async () => {
  await bundle(`
    import * as icons from '@ant-design/icons';
    import '@douyinfe/semi-icons';
    export const text = "import { CheckOutlined } from '@ant-design/icons'";
    export { icons };
  `, output => {
    const code = output.find(item => item.type === "chunk").code;
    expect(code).toContain('import * as icons from "@ant-design/icons"');
    expect(code).toContain('import "@douyinfe/semi-icons"');
    expect(code).toContain("import { CheckOutlined } from '@ant-design/icons'");
    expect(code).not.toContain("ant-check");
  });
});

test("Semi components bypass internal relative barrels and preserve base CSS and named re-exports", async () => {
  await bundle(`
    import { Widget, ThemeToken as token } from '@douyinfe/semi-ui';
    export const values = [Widget, token];
  `, async (output, root) => {
    const chunk = output.find(item => item.type === "chunk" && item.isEntry);
    expect(chunk.code).not.toContain("@douyinfe/semi-ui");
    const path = join(root, "bundle.mjs");
    writeFileSync(path, chunk.code);
    expect((await import(path)).values).toEqual(["theme-widget", "theme"]);
    expect(output.some(item => item.type === "asset" && item.fileName.endsWith(".css") && item.source.includes(".semi-base"))).toBe(true);
  });
});

test("library initialization added in a future version disables rewriting instead of dropping side effects", async () => {
  await bundle(`import { CheckOutlined } from '@ant-design/icons'; export { CheckOutlined };`, output => {
    const code = output.find(item => item.type === "chunk" && item.isEntry).code;
    expect(code).toContain('from "@ant-design/icons"');
    expect(code).toContain("CheckOutlined");
    expect(code).not.toContain("ant-check");
  }, { initialization: "globalThis.iconInitialized = true;" });
});
