// worktree 声明块：台账从任务书解析它，对账在执行任何 git 之前校验它。
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export const WORKTREE_DIR = ".zcode/u-worktrees";
export const WORKTREE_ID_RE = /^wt-[a-z0-9]{6}$/;
export const WORKTREE_BRANCH_RE = /^ultracode\/wt-[a-z0-9]{6}$/;

const MARKER = "[ultracode:worktree]";
const KEYS = new Set(["mode", "dir", "branch", "base"]);
// 远大于合法值（路径、分支名、哈希）；超长说明任务书不是声明块，而不是要截断后使用的值。
const MAX_VALUE = 300;

/**
 * 只认任务书开头的块：首个非空行是标记，随后连续的 key: value 行；
 * 缺任一字段、mode 不合法或任一值超长视为没有声明。dir 与 branch 要原样往返，不能截断。
 */
export function parseDeclaration(prompt) {
  if (typeof prompt !== "string") return null;
  const lines = prompt.split("\n");
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;
  if (index >= lines.length || lines[index].trim() !== MARKER) return null;
  const fields = {};
  for (const line of lines.slice(index + 1)) {
    const match = /^([a-z]+):\s*(.*)$/.exec(line);
    if (!match || !KEYS.has(match[1])) break;
    const value = match[2].trim();
    if (value.length > MAX_VALUE) return null;
    fields[match[1]] = value;
  }
  const { mode, dir, branch, base } = fields;
  if ((mode !== "create" && mode !== "enter") || !dir || !branch || !base) return null;
  return { mode, dir, branch, base };
}

function segments(path) {
  return path.split(sep).filter(Boolean);
}

/**
 * 声明来自模型写的任务书，按不可信输入处理。只有全部通过才允许对它执行 git。
 * 返回 { ok: true } 或 { ok: false, reason }，reason 直接进对账提示。
 */
export async function checkDeclaration({ dir, branch }, cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return { ok: false, reason: "台账行 cwd 不是绝对路径" };
  let info;
  try {
    info = await stat(cwd);
  } catch {
    return { ok: false, reason: `cwd 不是已存在的目录（${cwd}）` };
  }
  if (!info.isDirectory()) return { ok: false, reason: `cwd 不是目录（${cwd}）` };
  if (typeof dir !== "string" || !isAbsolute(dir) || dir.includes("\0")) {
    return { ok: false, reason: "dir 不是绝对路径" };
  }
  if (segments(dir).includes("..")) return { ok: false, reason: "dir 含上级目录跳转（..）" };
  const base = join(resolve(cwd), WORKTREE_DIR);
  const resolved = resolve(dir);
  if (dirname(resolved) !== base) {
    return { ok: false, reason: `dir 必须是 ${base}/ 的直接子目录` };
  }
  const leaf = segments(resolved).at(-1);
  if (!WORKTREE_ID_RE.test(leaf)) return { ok: false, reason: `dir 末段 ${leaf} 不匹配 wt-<6 位小写字母数字>` };
  if (typeof branch !== "string" || !WORKTREE_BRANCH_RE.test(branch)) {
    return { ok: false, reason: `分支名 ${String(branch).slice(0, 60)} 不匹配 ultracode/wt-<6 位小写字母数字>` };
  }
  let leafInfo;
  try {
    leafInfo = await lstat(resolved);
  } catch (error) {
    if (error.code !== "ENOENT") return { ok: false, reason: `dir 无法访问（${error.code ?? error.message}）` };
  }
  if (leafInfo?.isSymbolicLink()) return { ok: false, reason: "dir 是符号链接" };
  // 叶子目录不存在时仍要防 .zcode/u-worktrees 本身被链接到别处。
  const [realBase, realCwd] = await Promise.all([
    realpath(base).catch(() => null),
    realpath(cwd).catch(() => null),
  ]);
  if (realBase !== null && realCwd !== null && realBase !== join(realCwd, WORKTREE_DIR)) {
    return { ok: false, reason: `${WORKTREE_DIR} 经符号链接指向别处` };
  }
  return { ok: true };
}

