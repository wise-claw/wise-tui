import { invoke } from "@tauri-apps/api/core";
import { isImagePath } from "../utils/collectClipboardImageFiles";
import type { ImageAttachmentPart } from "../types";

export type ComposerFileAttachment = { path: string } | { image: ImageAttachmentPart };

function imageAttachment(filename: string, dataUrl: string): ComposerFileAttachment {
  let mime = dataUrl.slice(5, dataUrl.indexOf(";"));
  if (!mime.startsWith("image/")) {
    mime = imageMime(filename);
    dataUrl = `data:${mime};base64,${dataUrl.slice(dataUrl.indexOf(",") + 1)}`;
  }
  return {
    image: { type: "image", id: crypto.randomUUID(), filename, mime, dataUrl },
  };
}

function imageMime(filename: string): string {
  const ext = filename.split(".").pop()!.toLowerCase();
  const subtype = ({ jpg: "jpeg", svg: "svg+xml", ico: "x-icon" } as Record<string, string>)[ext] ?? ext;
  return `image/${subtype}`;
}

/** 原生选择器提供真实路径，普通文件可直接交给 Agent；图片继续使用缩略图链路。 */
export async function prepareComposerFilePath(path: string): Promise<ComposerFileAttachment> {
  if (!isImagePath(path)) return { path };
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const filename = path.slice(index + 1);
  const base64 = await invoke<string>("read_project_relative_file_base64", {
    projectPath: path.slice(0, index + 1), relativePath: filename,
  });
  return imageAttachment(filename, `data:${imageMime(filename)};base64,${base64}`);
}

/** WebView 的 File 不包含绝对路径，必须保存字节，不能把 basename 当成仓库文件。 */
export async function prepareComposerBrowserFile(repositoryPath: string, file: File): Promise<ComposerFileAttachment> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`));
    reader.onabort = () => reject(new Error(`读取文件已取消：${file.name}`));
    reader.readAsDataURL(file);
  });
  if (file.type.startsWith("image/") || isImagePath(file.name)) return imageAttachment(file.name, dataUrl);
  const path = await invoke<string>("save_composer_file", {
    projectPath: repositoryPath, filename: file.name,
    base64Data: dataUrl.slice(dataUrl.indexOf(",") + 1),
  });
  if (!path) throw new Error(`保存附件失败：${file.name}`);
  return { path };
}
