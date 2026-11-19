import { homeDir } from "@tauri-apps/api/path";

/**
 * 是否为 home 目录相对路径（`~` 或 `~/…`）。
 *
 * 会话里模型写入的「全局文件」常用 `~/.claude/...`、`~/.wise/...` 这类写法，
 * 必须和仓库相对路径区分开，否则会被错误地拼到当前仓库根目录下面。
 */
export function isHomeRelativePath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed === "~" || trimmed.startsWith("~/");
}

/**
 * 把前导 `~` / `~/` 展开为当前用户 home 下的绝对路径；非 home 相对路径原样返回。
 * 使用 Tauri 的 `homeDir()`，与后端 `expand_tilde_in_path` 的口径一致。
 */
export async function expandHomeRelativePath(path: string): Promise<string> {
  const trimmed = path.trim();
  if (!isHomeRelativePath(trimmed)) return path;

  const home = (await homeDir()).replace(/[/\\]+$/, "");
  if (trimmed === "~") return home;
  return `${home}/${trimmed.slice(2)}`;
}
