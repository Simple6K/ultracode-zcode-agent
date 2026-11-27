// 只读 git 调用：参数数组、不经 shell、带超时；仓库目录由调用方经边界校验后给出。
import { execFile } from "node:child_process";
import { HookFailure } from "./hook-io.mjs";

// 宿主环境里的这些变量会改写 -C 的语义，一律剔除。
const HIJACKING_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"];

/**
 * 返回 { code, stdout }。git 不存在、无法执行或被超时杀死时抛 HookFailure（整个 hook fail-open），
 * 与「单个 git 命令失败只影响该条」区分开。
 */
export async function runGit(cwd, args, { timeoutMs = 5_000 } = {}) {
  const env = { ...process.env };
  for (const name of HIJACKING_ENV) delete env[name];
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, env },
      (error, stdout) => {
        if (!error) resolve({ code: 0, stdout });
        else if (typeof error.code === "number") resolve({ code: error.code, stdout });
        else reject(new HookFailure(`无法执行 git（${error.code ?? error.message ?? error})`));
      },
    );
  });
}
