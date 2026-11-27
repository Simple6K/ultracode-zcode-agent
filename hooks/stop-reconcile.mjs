#!/usr/bin/env node
// Stop 收尾对账：台账里声明过、仍未了结的 worktree，在回合结束时提醒一次（decision: block）。
// 只读 git、不自动清理。声明先过边界校验，越界的不执行任何 git；自身失效只留 stderr（已知盲区）。
// 唯一的写操作：观察到分支已合并时追加 reconciled 行——分支与目录都清掉之后 git 里不再有任何证据，
// 没有这一行就无法把「已合并并清理」与「创建失败后回退主目录」分开。
// 同一回合内合并并删掉分支的，只剩主目录 HEAD 的 reflog 还记着这次 merge，对账据此补写 reconciled 行。
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { deferredPath, readDeferredList } from "./lib/control-files.mjs";
import { runGit } from "./lib/git.mjs";
import { isTrue, runHook } from "./lib/hook-io.mjs";
import { ROW_TYPE, appendRow, latestLaunched, readLedger, sessionCwd, sessionFiles } from "./lib/ledger.mjs";
import { countActive, readEpoch, readWorkerState } from "./lib/worker-state.mjs";
import { checkDeclaration } from "./lib/worktree.mjs";

const NAME = "stop-reconcile.mjs";
const MAX_ITEMS = 10;

const GROUPS = [
  {
    category: "unmerged",
    title: "未合并：合并前逐个 diff 交用户裁决，同意后 git merge <分支>，再 git worktree remove <dir> 与 git branch -d <分支>",
  },
  { category: "merged", title: "已合并待清理：git worktree remove <dir>，再 git branch -d <分支>" },
  {
    category: "fallback",
    title: "疑似回退主目录：worker 已完成但 worktree 不存在。检查主目录 git status，向用户报告并征询处理方式",
  },
  { category: "unknown", title: "无法判断：越界声明或 git 失败，未执行清理。核对后再处理" },
];

const SETTLED = { category: "settled" };
const DEFERRED = { category: "deferred" };
const unknown = (note) => ({ category: "unknown", note });

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

/** 插件 hook 不应在 worker 会话触发；万一触发，Stop 的 sessionId 会等于台账里某条 launched 行的 childSessionId。 */
async function isWorkerSession(ledgerDir, sessionId) {
  let names;
  try {
    names = await readdir(ledgerDir);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const rows = await readLedger(join(ledgerDir, name)).catch(() => []);
    if (rows.some((row) => row.childSessionId === sessionId)) return true;
  }
  return false;
}

/** 同一 dir 的 create / enter 记录只算一条，取最早一行的声明与其 cwd；sinceMs 是该 worktree 首次声明的时刻。 */
function collectClaims(rows, fallbackCwd) {
  const byDir = new Map();
  for (const row of rows) {
    const declaration = row.worktree;
    if (!declaration || typeof declaration.dir !== "string" || typeof declaration.branch !== "string") continue;
    if (!byDir.has(declaration.dir)) {
      byDir.set(declaration.dir, {
        dir: declaration.dir,
        branch: declaration.branch,
        cwd: typeof row.cwd === "string" && row.cwd ? row.cwd : fallbackCwd,
        agents: new Set(),
        sinceMs: null,
        result: SETTLED,
      });
    }
    const claim = byDir.get(declaration.dir);
    if (typeof row.agentId === "string") claim.agents.add(row.agentId);
    const ts = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
    if (Number.isFinite(ts) && (claim.sinceMs === null || ts < claim.sinceMs)) claim.sinceMs = ts;
  }
  return [...byDir.values()];
}

/**
 * 目录与分支都已删掉时，主目录 HEAD 的 reflog 是「合并过」的唯一证据。声明之后有两种记录算数：
 * 无冲突的合并记为 `merge <branch>: …`；有冲突、解决后用 git commit 或 merge --continue 提交的，
 * 记为 `commit (merge): Merge branch '<branch>'`，分支名在信息里而不在开头。
 * 返回 true / false；reflog 读不出来为 null。squash、cherry-pick，以及冲突解决后改了提交信息的合并，识别不了。
 */
async function mergedByReflog(claim) {
  // 时间取 %gd 而不是 %ct：后者是提交自己的时间，不是这次 merge 发生的时间。
  const reflog = await runGit(claim.cwd, ["reflog", "HEAD", "--date=unix", "--format=%gs|%gd"]);
  if (reflog.code !== 0) return null;
  const cleanPrefix = `merge ${claim.branch}:`;
  // 只认 git 的默认信息 `Merge branch '<branch>'`（并入非默认分支时后面多一段 ` into <branch>`）。
  // 不能只看信息里有没有出现分支名：合并别的分支时，手写信息里引用了这个分支也会被当成它已合并。
  const conflictedPrefix = `commit (merge): Merge branch '${claim.branch}'`;
  for (const line of reflog.stdout.split("\n")) {
    const [message, selector] = line.split("|");
    const cleanMerge = message.startsWith(cleanPrefix);
    const conflictTail = message.startsWith(conflictedPrefix) ? message.slice(conflictedPrefix.length) : null;
    const mergeAfterConflict = conflictTail !== null && (conflictTail === "" || conflictTail.startsWith(" into "));
    if (!cleanMerge && !mergeAfterConflict) continue;
    const second = Number(/^HEAD@\{(\d+)\}$/.exec(selector ?? "")?.[1]);
    // 只认本会话声明之后的记录（按秒比较，reflog 只精确到秒）：别的会话用过同名分支时，旧记录不能替这次作证。
    if (claim.sinceMs === null || !Number.isFinite(second) || second >= Math.floor(claim.sinceMs / 1000)) return true;
  }
  return false;
}

async function classify(claim, rows, deferred) {
  const check = await checkDeclaration(claim, claim.cwd);
  if (!check.ok) return unknown(`越界：${check.reason}`);
  if (deferred.has(claim.dir)) return DEFERRED;
  const exists = await isDirectory(claim.dir);
  if (!exists && rows.some((row) => row.type === ROW_TYPE.reconciled && row.dir === claim.dir)) return SETTLED;
  const ref = `refs/heads/${claim.branch}`;
  const tip = await runGit(claim.cwd, ["rev-parse", "--verify", "--quiet", ref]);
  if (tip.code === 1) {
    return exists ? unknown(`分支 ${claim.branch} 不存在，但目录仍在`) : { category: "gone" };
  }
  if (tip.code !== 0) return unknown(`git rev-parse 失败（退出码 ${tip.code ?? "无"}）`);
  const merged = await runGit(claim.cwd, ["merge-base", "--is-ancestor", ref, "HEAD"]);
  if (merged.code === 0) return exists ? { category: "merged", merged: true } : { ...SETTLED, merged: true };
  if (merged.code !== 1) return unknown(`git merge-base 失败（退出码 ${merged.code ?? "无"}）`);
  const ahead = await runGit(claim.cwd, ["rev-list", "--count", `HEAD..${ref}`]);
  return {
    category: "unmerged",
    ahead: ahead.code === 0 ? Number(ahead.stdout.trim()) : null,
    note: exists ? null : "目录已不存在，分支上仍有提交",
  };
}

/**
 * 事后核对：目录与分支都不存在的声明，先按 reflog 找合并证据，
 * 再按 metadata 区分「创建失败后回退主目录」与「创建失败即停」。
 */
async function postCheckGone(claims, rows, epochPath) {
  const gone = claims.filter((claim) => claim.result.category === "gone");
  if (gone.length === 0) return;
  const launched = new Map(latestLaunched(rows).map((row) => [row.agentId, row.outputFile]));
  const epochMs = await readEpoch(epochPath);
  // 台账按行记 cwd，各声明的仓库可能不同：登记要按各自的仓库查，不能拿第一条的仓库代表全部。
  const listings = new Map();
  for (const claim of gone) {
    if (!listings.has(claim.cwd)) {
      const listing = await runGit(claim.cwd, ["worktree", "list", "--porcelain"]);
      listings.set(claim.cwd, listing.code === 0 ? registeredPaths(listing.stdout) : null);
    }
    const registered = listings.get(claim.cwd);
    if (!registered) {
      claim.result = unknown(`git worktree list 失败（${claim.cwd}）`);
      continue;
    }
    const expected = await realpathOrNull(dirname(claim.dir)).then((parent) =>
      parent ? join(parent, basename(claim.dir)) : resolve(claim.dir),
    );
    if (registered.has(expected)) {
      claim.result = unknown("目录不存在但 git 仍登记该 worktree：git worktree prune");
      continue;
    }
    const states = [];
    for (const agentId of claim.agents) {
      const outputFile = launched.get(agentId);
      if (outputFile) states.push(await readWorkerState(outputFile, epochMs));
    }
    if (states.includes("completed")) {
      const merged = await mergedByReflog(claim);
      // 合并与删分支发生在同一回合时看不到「分支仍是 HEAD 祖先」，只能在这里补写 reconciled 行。
      if (merged === true) claim.result = { ...SETTLED, merged: true };
      else if (merged === null) claim.result = unknown(`目录与分支都不存在，且 reflog 不可读（${claim.cwd}）`);
      else claim.result = { category: "fallback" };
    } else if (states.length > 0 && states.every((state) => state === "failed" || state === "stopped")) claim.result = SETTLED;
    else claim.result = unknown(`目录与分支都不存在，metadata 为 ${states.join("/") || "无"}`);
  }
}

async function markMerged(claim, rows, ledgerFile) {
  const already = rows.some((row) => row.type === ROW_TYPE.reconciled && row.dir === claim.dir && row.reason === "merged");
  if (already) return;
  await appendRow(ledgerFile, {
    type: ROW_TYPE.reconciled,
    ts: new Date().toISOString(),
    sessionId: rows[0]?.sessionId ?? null,
    cwd: claim.cwd,
    dir: claim.dir,
    branch: claim.branch,
    reason: "merged",
  });
}

function registeredPaths(porcelain) {
  return new Set(
    porcelain
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => resolve(line.slice("worktree ".length))),
  );
}

function realpathOrNull(path) {
  return realpath(path).catch(() => null);
}

function describeItem(claim) {
  const { result } = claim;
  const details = [];
  if (result.ahead !== null && result.ahead !== undefined) details.push(`领先 HEAD ${result.ahead} 个提交`);
  if (result.note) details.push(result.note);
  return `- ${claim.dir}（分支 ${claim.branch}${details.length ? `；${details.join("；")}` : ""}）`;
}

function buildReason(unresolved, { deferredFile, ledgerFile }) {
  const lines = [`[ultracode] 收尾对账：本会话有 ${unresolved.length} 个 worktree 尚未了结，处理后再结束。`];
  let listed = 0;
  for (const group of GROUPS) {
    // 预算用尽就不再起分组标题，否则会出现只有标题没有条目的分组。
    if (listed >= MAX_ITEMS) break;
    const items = unresolved.filter((claim) => claim.result.category === group.category);
    if (items.length === 0) continue;
    lines.push(`${group.title}：`);
    for (const item of items) {
      if (listed >= MAX_ITEMS) break;
      listed += 1;
      lines.push(describeItem(item));
    }
  }
  if (unresolved.length > MAX_ITEMS) lines.push(`其余 ${unresolved.length - MAX_ITEMS} 条未列出。`);
  lines.push(`用户明确同意暂缓的，把路径追加到 ${deferredFile}，之后不再提醒。`);
  // 对账是协调者唯一必然看到的护栏输出：台账路径只在这里给出。
  lines.push(`台账（worktree 声明、agentId 与 outputFile）：${ledgerFile}`);
  return lines.join("\n");
}

await runHook({
  name: NAME,
  events: ["Stop"],
  visible: false,
  async main({ input, sessionId, ledgerDir, cwd }) {
    if (await isWorkerSession(ledgerDir, sessionId)) return 0;
    const files = sessionFiles(ledgerDir, sessionId);
    const rows = await readLedger(files.ledger);
    const projectDir = sessionCwd(rows, cwd);
    const claims = collectClaims(rows, projectDir);
    if (claims.length === 0) return 0;
    const active = await countActive(rows, files.epoch);
    // 只看真正在跑的 worker，不看 reserved 行：派发被权限弹窗拒绝时宿主不触发 PostToolUseFailure，
    // reserved 行会留成孤儿，拿它当退出条件会让此后 120 秒内的对账每次都静默跳过。
    // 正在启动的 worker 不受影响：reserved 行不带 worktree 声明，进不了 claims。
    if (active.running > 0) return 0;
    // 本回合已经拦过一次。分类只读不写，提前退出与放在分类之后结果相同，只省掉 git 调用。
    if (isTrue(input.stopHookActive) || isTrue(input.stop_hook_active)) return 0;
    const deferred = new Set(await readDeferredList(deferredPath(projectDir)));
    for (const claim of claims) claim.result = await classify(claim, rows, deferred);
    await postCheckGone(claims, rows, files.epoch);
    for (const claim of claims) {
      if (claim.result.merged) await markMerged(claim, rows, files.ledger);
    }
    const unresolved = claims.filter((claim) => claim.result.category !== "settled" && claim.result.category !== "deferred");
    if (unresolved.length === 0) return 0;
    const reason = buildReason(unresolved, { deferredFile: deferredPath(projectDir), ledgerFile: files.ledger });
    process.stdout.write(`${JSON.stringify({ decision: "block", reason })}\n`);
    return 0;
  },
});
