import { getAppSetting, setAppSetting } from "../services/appSettingsStore";
import { readProjectRelativeFile } from "../services/projectRelativeFiles";

const JOB_KEY = "wise.development.nativeValidationJob";
let checking = false;

/** 仅由显式 wisePerformance 开发或隔离测试构建窗口加载；只接受隔离测试目录。 */
export async function runPendingNativeValidationJob(isCurrent: () => boolean): Promise<void> {
  if (checking) return;
  checking = true;
  let job: { id: string; status: string; repositoryPaths: string[]; freshFixtures?: boolean } | undefined;
  try {
    const raw = await getAppSetting(JOB_KEY);
    if (!raw || !isCurrent()) return;
    job = JSON.parse(raw);
    if (!job || !["pending", "reload"].includes(job.status) || typeof job.id !== "string" ||
        !Array.isArray(job.repositoryPaths) || job.repositoryPaths.length !== 2 ||
        job.repositoryPaths.some((path) => typeof path !== "string" || !path.includes("/wise-30-session-") || !/\/repository-[ab]$/.test(path))) return;
    if (job.status === "reload") {
      await setAppSetting(JOB_KEY, JSON.stringify({ id: job.id, status: "finished" }));
      window.setTimeout(() => window.location.reload(), 5000);
      return;
    }
    await setAppSetting(JOB_KEY, JSON.stringify({ ...job, status: "running" }));
    const previous = JSON.parse(await readProjectRelativeFile(job.repositoryPaths[0], "validation-progress.json"));
    // The script stays outside production's module graph.
    // @ts-expect-error The opt-in test runner is JavaScript outside src.
    const runner = await import("../../scripts/run-native-validation.mjs");
    if (!isCurrent()) throw Error("Validation window changed before dispatch");
    const result = await runner.run({ repositoryPaths: job.repositoryPaths, existingFixtures: job.freshFixtures ? undefined : previous.report.fixtures });
    await setAppSetting(JOB_KEY, JSON.stringify({ id: job.id, status: "finished", performanceBudgetPassed: result.performanceBudgetPassed }));
  } catch (error) {
    if (job?.id) await setAppSetting(JOB_KEY, JSON.stringify({ id: job.id, status: "failed", error: String(error) }));
  } finally {
    checking = false;
  }
}
