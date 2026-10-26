import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import MagicString from "magic-string";

const VENDOR_BARRELS = [
  ["@ant-design/icons", "@ant-design/icons/es/icons"],
  ["@douyinfe/semi-icons", "@douyinfe/semi-icons/lib/es/icons/index.js"],
  ["@douyinfe/semi-ui", "@douyinfe/semi-ui/lib/es/index.js"],
];

const normalize = path => path.replace(/\\/g, "/");

/** Resolve pure re-export barrels before Rollup loads their unused siblings. */
export function vendorImportsPlugin() {
  const vendors = new Map();
  const relativeBarrels = new Map();
  return {
    name: "wise-vendor-imports",
    apply: "build",
    // Vite has already removed TypeScript and JSX, so Rollup's parser is enough.
    enforce: "post",
    async buildStart() {
      vendors.clear();
      relativeBarrels.clear();
      for (const [name, entry] of VENDOR_BARRELS) {
        const resolved = await this.resolve(entry);
        if (!resolved || resolved.external) continue;
        const source = readFileSync(resolved.id, "utf8");
        this.addWatchFile(resolved.id);
        const exports = new Map();
        const effects = [];
        const statements = this.parse(source).body;
        // If a future library adds initialization, use its public entry unchanged.
        if (statements.some(statement => !(
          (statement.type === "ImportDeclaration" && !statement.specifiers.length) ||
          (statement.type === "ExportNamedDeclaration" && statement.source)
        ))) continue;
        const modulePath = path => path.startsWith(".") ? normalize(resolve(dirname(resolved.id), path)) : path;
        for (const statement of statements) {
          if (statement.type === "ImportDeclaration") {
            effects.push(modulePath(statement.source.value));
            continue;
          }
          for (const specifier of statement.specifiers) {
            exports.set(specifier.exported.name, { path: modulePath(statement.source.value), imported: specifier.local.name });
          }
        }
        const vendor = { exports, effects };
        vendors.set(name, vendor);
        relativeBarrels.set(normalize(resolved.id), vendor);
        relativeBarrels.set(normalize(realpathSync(resolved.id)), vendor);
      }
    },
    transform(code, id) {
      if (!/\.[cm]?[jt]sx?$/.test(id)) return;
      const internalSemi = normalize(id).includes("/@douyinfe/semi-ui/");
      if (!internalSemi && !VENDOR_BARRELS.some(([name]) => code.includes(name))) return;
      const source = new MagicString(code);
      for (const statement of this.parse(code).body) {
        if (statement.type !== "ImportDeclaration" || statement.attributes?.length) continue;
        const name = statement.source.value;
        let vendor = vendors.get(name);
        if (!vendor && internalSemi && name.startsWith(".")) {
          const path = normalize(resolve(dirname(id), name));
          vendor = relativeBarrels.get(path) ?? relativeBarrels.get(`${path}.js`) ?? relativeBarrels.get(`${path}/index.js`);
        }
        if (!vendor) continue;
        const { exports, effects } = vendor;
        const direct = [];
        for (const specifier of statement.specifiers) {
          const target = specifier.type === "ImportSpecifier" && exports.get(specifier.imported.name);
          if (!target) continue;
          const binding = target.imported === "default" ? specifier.local.name : `{ ${target.imported} as ${specifier.local.name} }`;
          direct.push(`import ${binding} from ${JSON.stringify(target.path)};`);
        }
        // Leave defaults, namespace imports and unknown exports on the public API.
        if (!direct.length) continue;
        const named = statement.specifiers.filter(s => s.type === "ImportSpecifier" && !exports.has(s.imported.name));
        const other = statement.specifiers.filter(s => s.type !== "ImportSpecifier");
        const clauses = other.map(s => code.slice(s.start, s.end));
        if (named.length) clauses.push(`{ ${named.map(s => code.slice(s.start, s.end)).join(", ")} }`);
        if (clauses.length) {
          direct.unshift(`import ${clauses.join(", ")} from ${JSON.stringify(statement.source.value)};`);
        }
        direct.unshift(...effects.map(path => `import ${JSON.stringify(path)};`));
        source.overwrite(statement.start, statement.end, direct.join("\n"));
      }
      if (!source.hasChanged()) return;
      return { code: source.toString(), map: source.generateMap({ hires: true, source: id, includeContent: true }) };
    },
  };
}
