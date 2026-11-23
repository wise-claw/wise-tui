/**
 * 多仓同步开发工作区：由用户自由组织多个已添加仓库在一起，
 * 仓库数量可随时增删调整，Git / 文件树 / AI 同步开发的作用范围严格限定为成员仓库。
 */
export interface MultiRepoWorkspace {
  id: string;
  name: string;
  /** 有序成员仓库 ID 列表；第 1 个有效成员作为主锚点目录（cwd），其余通过 --add-dir / 多仓上下文挂载。 */
  repositoryIds: number[];
  createdAt: number;
  updatedAt: number;
}
