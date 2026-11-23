import type { MaterialItem } from "./workflowX6CanvasShared";

export interface WorkflowMaterialCategory {
  key: string;
  title: string;
  materialKeys: string[];
}

/** 主流 AI 工作流节点分类：流程控制 / 智能体与协作 / 逻辑控制 / 数据与集成 / 辅助标注 */
export const WORKFLOW_MATERIAL_CATEGORIES: WorkflowMaterialCategory[] = [
  {
    key: "flow",
    title: "流程控制",
    materialKeys: ["start", "end"],
  },
  {
    key: "agent",
    title: "智能体与协作",
    materialKeys: ["employee", "gateway", "human"],
  },
  {
    key: "logic",
    title: "逻辑控制",
    materialKeys: ["branch", "loop"],
  },
  {
    key: "transform",
    title: "数据与集成",
    materialKeys: ["prompt", "knowledge", "code", "variable", "http", "notify"],
  },
  {
    key: "annotation",
    title: "辅助标注",
    materialKeys: ["note"],
  },
];

export const WORKFLOW_MATERIAL_CATEGORY_BY_KEY = Object.fromEntries(
  WORKFLOW_MATERIAL_CATEGORIES.flatMap((category) => category.materialKeys.map((key) => [key, category] as const)),
);

export function materialCategoryTitle(materialKey: string): string {
  return WORKFLOW_MATERIAL_CATEGORY_BY_KEY[materialKey]?.title ?? "其他";
}

export function isAgentMaterial(material: MaterialItem): boolean {
  return material.key === "employee" || material.key === "gateway";
}
