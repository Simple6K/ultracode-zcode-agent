// 项目级控制文件：并发上限（项目覆盖全局）与暂缓清理清单。都按台账行 cwd 定位，不按 hook 输入的 cwd。
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_MAX_PARALLEL = 8;
const CONTROL_DIR = ".zcode";
const MAX_PARALLEL_FILE = "u-max-parallel.txt";
const DEFERRED_FILE = "u-worktrees-deferred.txt";

function parseLimit(raw) {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/**
 * 取第一个存在且合法的值：项目文件 → 全局文件 → 内置缺省 8。
 * 某层存在但非法（0、负数、小数、非数字、读失败）则跳过并在 stderr 记一行。
 */
export async function resolveMaxParallel({ projectDir }) {
  const layers = [
    { path: join(projectDir, CONTROL_DIR, MAX_PARALLEL_FILE), label: "项目文件" },
    { path: join(homedir(), CONTROL_DIR, MAX_PARALLEL_FILE), label: "全局文件" },
  ];
  for (const layer of layers) {
    let raw;
    try {
      raw = await readFile(layer.path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      note(`并发上限${layer.label}读取失败（${layer.path}）：${error.code ?? error.message}，跳过`);
      continue;
    }
    const limit = parseLimit(raw);
    if (limit === null) {
      note(`并发上限${layer.label}内容非法（${layer.path}）：${JSON.stringify(raw.trim().slice(0, 40))}，跳过`);
      continue;
    }
    return { value: limit, source: layer.path };
  }
  return { value: DEFAULT_MAX_PARALLEL, source: "内置缺省" };
}

export function deferredPath(projectDir) {
  return join(projectDir, CONTROL_DIR, DEFERRED_FILE);
}

/** 每行一个路径；文件不存在视为空清单，其它读取失败向上抛。 */
export async function readDeferredList(path) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function note(message) {
  process.stderr.write(`[ultracode-gate] ${message}\n`);
}
