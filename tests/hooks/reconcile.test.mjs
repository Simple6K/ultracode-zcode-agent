import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  RECONCILE,
  addWorktree,
  claimRow,
  fakeGit,
  git,
  gitIn,
  initRepo,
  MAIN,
  makeSandbox,
  readRows,
  runHook,
  setMtimeAge,
  stopInput,
  writeEpoch,
  worktreeDir,
  writeMetadata,
  writeRows,
  writeText,
} from "./helpers.mjs";

const deferredFile = (s) => join(s.project, ".zcode", "u-worktrees-deferred.txt");

/** 一个已提交一次、尚未合并的 worktree，对应 worker 已完成。 */
function unmergedScenario(t) {
  const s = makeSandbox(t);
  const head = initRepo(s);
  const { dir, branch } = addWorktree(s, { base: head });
  const outputFile = writeMetadata(s, "a1", "completed");
  writeRows(s, [claimRow(s, { dir, branch, outputFile, extra: { worktree: { mode: "create", dir, branch, base: head } } })]);
  return { s, head, dir, branch, outputFile };
}

function reconcile(s, extra = {}, env = s.env()) {
  const result = runHook(RECONCILE, stopInput(s, extra), env);
  assert.equal(result.code, 0, result.stderr);
  return result;
}

test("无台账、无 worktree 声明时退出 0", (t) => {
  const s = makeSandbox(t);
  assert.equal(reconcile(s).stdout, "");

  const outputFile = writeMetadata(s, "a1", "completed");
  writeRows(s, [claimRow(s, { outputFile, extra: { worktree: undefined } })]);
  const result = reconcile(s);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("有运行中的 worker 时退出 0；崩溃后的死 worker 不阻止对账", (t) => {
  const { s, dir, branch } = unmergedScenario(t);
  writeMetadata(s, "a1", "running");
  assert.equal(reconcile(s).stdout, "");

  // 崩溃：metadata 停在 running 且早于重开会话时写的纪元。
  writeEpoch(s);
  setMtimeAge(join(s.dir, "agents", "a1", "metadata.json"), 60_000);
  const blocked = reconcile(s);
  assert.equal(blocked.json.decision, "block");
  assert.ok(blocked.json.reason.includes(dir));
  assert.ok(blocked.json.reason.includes(branch));
});

// ZCode 4.1.2 起：worker 在等后台任务时状态为 parked。用户裁决它不占并发名额，同样不阻止收尾对账。
test("驻留（parked）的 worker 不阻止对账", (t) => {
  const { s, dir } = unmergedScenario(t);
  writeMetadata(s, "a1", "parked");
  const blocked = reconcile(s);
  assert.equal(blocked.json.decision, "block");
  assert.ok(blocked.json.reason.includes(dir));
});

// 回归（用户裁决）：派发被权限弹窗拒绝时宿主不触发 PostToolUseFailure，reserved 行会留成孤儿，
// 对账不能因为它而在 120 秒内每次都静默跳过。
test("有 reserved 行时不阻止对账，无论新旧", (t) => {
  const { s } = unmergedScenario(t);
  writeRows(s, [...readRows(s), { type: "reserved", toolCallId: "pending_1" }]);
  const fresh = reconcile(s);
  assert.equal(fresh.json.decision, "block");
  assert.match(fresh.json.reason, /未合并/);

  writeRows(s, [
    ...readRows(s).filter((row) => row.type !== "reserved"),
    { type: "reserved", toolCallId: "pending_2", ts: new Date(Date.now() - 130_000).toISOString() },
  ]);
  assert.equal(reconcile(s).json.decision, "block");
});

test("stop_hook_active 为真时退出 0", (t) => {
  const { s } = unmergedScenario(t);
  assert.equal(reconcile(s, { stopHookActive: true }).stdout, "");
  assert.equal(reconcile(s, { stopHookActive: undefined, stop_hook_active: true }).stdout, "");
  assert.equal(reconcile(s, { stopHookActive: false }).json.decision, "block");
});

test("未合并的 worktree：退出 0 且输出 block，reason 含路径、分支与领先提交数", (t) => {
  const { s, dir, branch } = unmergedScenario(t);
  const result = reconcile(s);
  assert.equal(result.stderr, "");
  assert.equal(result.json.decision, "block");
  assert.ok(result.json.reason.length > 0);
  assert.ok(result.json.reason.includes(dir));
  assert.ok(result.json.reason.includes(branch));
  assert.match(result.json.reason, /领先 HEAD 1 个提交/);
  assert.match(result.json.reason, /未合并/);
  assert.doesNotMatch(result.json.reason, /疑似回退|无法判断|已合并待清理/);
  assert.ok(result.json.reason.length < 2500);
  // 对账只读：不追加任何行，也不动 worktree。
  assert.equal(readRows(s).length, 1);
  assert.equal(existsSync(dir), true);
});

test("分支已是 HEAD 祖先：归为已合并待清理并 block；清理后不再 block", (t) => {
  const { s, dir, branch } = unmergedScenario(t);
  git(s, ["merge", "--ff-only", branch]);
  const merged = reconcile(s);
  assert.equal(merged.json.decision, "block");
  assert.match(merged.json.reason, /已合并待清理/);
  assert.ok(merged.json.reason.includes(dir));
  // reason 带台账路径：对账是协调者唯一必然看到的护栏输出，主会话的 Bash 环境里没有 ZCODE_PLUGIN_DATA。
  assert.ok(merged.json.reason.includes(join(s.ledger, `${MAIN}.jsonl`)));
  // 观察到已合并时记一条 reconciled 行，且只记一次。
  assert.equal(reconcile(s).json.decision, "block");
  const mergedRows = readRows(s).filter((row) => row.type === "reconciled");
  assert.equal(mergedRows.length, 1);
  assert.equal(mergedRows[0].dir, dir);

  // 目录与分支都清掉之后 git 里没有证据，靠 reconciled 行归为已了结。
  git(s, ["worktree", "remove", dir]);
  git(s, ["branch", "-d", branch]);
  const cleaned = reconcile(s);
  assert.equal(cleaned.stdout, "", cleaned.stdout);
});

// 回归（评审复现，V-15）：按手册顺序在同一回合内合并并清理，中间没有 Stop 把 reconciled 行记下来。
// 此时目录与分支都不在，只剩主目录 HEAD 的 reflog 记着这次 merge。
test("同一回合内 merge → worktree remove → branch -d：对账不 block，并补写 reconciled 行", (t) => {
  for (const [flag, id] of Object.entries({ "--ff-only": "abc123", "--no-ff": "def456" })) {
    const s = makeSandbox(t);
    const head = initRepo(s);
    const work = addWorktree(s, { id, base: head });
    const outputFile = writeMetadata(s, id, "completed");
    writeRows(s, [claimRow(s, { id, dir: work.dir, branch: work.branch, agentId: id, outputFile })]);
    // --no-ff 会产生合并提交，夹具禁用了全局 git 配置，身份要显式给。
    gitIn(s, s.project, ["-c", "user.name=t", "-c", "user.email=t@example.com", "merge", flag, "--no-edit", work.branch]);
    git(s, ["worktree", "remove", work.dir]);
    git(s, ["branch", "-d", work.branch]);
    const result = reconcile(s);
    assert.equal(result.stdout, "", `${flag}：${result.stdout}`);
    assert.equal(result.stderr, "", result.stderr);
    const settled = readRows(s).filter((row) => row.type === "reconciled");
    assert.equal(settled.length, 1, flag);
    assert.equal(settled[0].dir, work.dir);
    assert.equal(settled[0].reason, "merged");
    // 只记一次。
    assert.equal(reconcile(s).stdout, "");
    assert.equal(readRows(s).filter((row) => row.type === "reconciled").length, 1);
  }
});

// 回归（独立验证发现）：冲突解决后用 git commit 提交，reflog 记的是 commit (merge): Merge branch '<分支>'，
// 不是 merge <分支>: …。同回合清理后对账也要认出这次合并。
test("冲突合并解决后提交，同回合清理：对账不 block，并补写 reconciled 行", (t) => {
  const id = "c0f123";
  const s = makeSandbox(t);
  const head = initRepo(s);
  const work = addWorktree(s, { id, base: head });
  const outputFile = writeMetadata(s, id, "completed");
  writeRows(s, [claimRow(s, { id, dir: work.dir, branch: work.branch, agentId: id, outputFile })]);

  // 两边改同一个文件，合并必然冲突。
  const user = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  writeText(join(work.dir, "README.md"), "worktree\n");
  gitIn(s, work.dir, [...user, "commit", "-qam", "wt readme"]);
  writeText(join(s.project, "README.md"), "main\n");
  gitIn(s, s.project, [...user, "commit", "-qam", "main readme"]);
  try {
    gitIn(s, s.project, ["merge", "--no-edit", work.branch]);
    assert.fail("应当冲突");
  } catch {
    // 冲突是本用例的前提。
  }
  gitIn(s, s.project, ["add", "-A"]);
  gitIn(s, s.project, [...user, "commit", "-q", "--no-edit"]);
  assert.match(git(s, ["reflog", "HEAD", "-1", "--format=%gs"]), /^commit \(merge\): Merge branch/);

  git(s, ["worktree", "remove", work.dir]);
  git(s, ["branch", "-d", work.branch]);
  const result = reconcile(s);
  assert.equal(result.stdout, "", result.stdout);
  const settled = readRows(s).filter((row) => row.type === "reconciled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].dir, work.dir);
  assert.equal(settled[0].reason, "merged");
});

// 已知限制：冲突解决后改了提交信息，分支名不再出现在 reflog 里，识别不了，仍按疑似回退点名（手册 §7 已写明走 deferred 文件）。
test("冲突合并解决后改了提交信息，同回合清理：仍按疑似回退点名", (t) => {
  const id = "c0f456";
  const s = makeSandbox(t);
  const head = initRepo(s);
  const work = addWorktree(s, { id, base: head });
  const outputFile = writeMetadata(s, id, "completed");
  writeRows(s, [claimRow(s, { id, dir: work.dir, branch: work.branch, agentId: id, outputFile })]);

  const user = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  writeText(join(work.dir, "README.md"), "worktree\n");
  gitIn(s, work.dir, [...user, "commit", "-qam", "wt readme"]);
  writeText(join(s.project, "README.md"), "main\n");
  gitIn(s, s.project, [...user, "commit", "-qam", "main readme"]);
  try {
    gitIn(s, s.project, ["merge", "--no-edit", work.branch]);
    assert.fail("应当冲突");
  } catch {
    // 冲突是本用例的前提。
  }
  gitIn(s, s.project, ["add", "-A"]);
  gitIn(s, s.project, [...user, "commit", "-q", "-m", "手工解决"]);
  git(s, ["worktree", "remove", work.dir]);
  git(s, ["branch", "-d", work.branch]);

  const result = reconcile(s);
  assert.equal(result.json.decision, "block");
  assert.match(result.json.reason, /疑似回退/);
});

// 回归（复核发现）：合并的是别的分支，手写提交信息里引用了本 worktree 的分支名，不能当成它已合并。
test("冲突合并别的分支、提交信息里引用了本分支：仍按疑似回退点名", (t) => {
  const id = "abc321";
  const s = makeSandbox(t);
  const head = initRepo(s);
  // 本会话声明的 worktree：创建后没合并，目录与分支都没了，worker 正常结束。
  const mine = addWorktree(s, { id, base: head });
  const outputFile = writeMetadata(s, id, "completed");
  writeRows(s, [claimRow(s, { id, dir: mine.dir, branch: mine.branch, agentId: id, outputFile })]);
  git(s, ["worktree", "remove", mine.dir]);
  git(s, ["branch", "-D", mine.branch]);

  // 之后合并另一个分支，冲突解决后的提交信息里引用了本分支。
  const other = addWorktree(s, { id: "bbb654", base: head });
  const user = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  writeText(join(other.dir, "README.md"), "other\n");
  gitIn(s, other.dir, [...user, "commit", "-qam", "other readme"]);
  writeText(join(s.project, "README.md"), "main\n");
  gitIn(s, s.project, [...user, "commit", "-qam", "main readme"]);
  try {
    gitIn(s, s.project, ["merge", "--no-edit", other.branch]);
    assert.fail("应当冲突");
  } catch {
    // 冲突是本用例的前提。
  }
  gitIn(s, s.project, ["add", "-A"]);
  gitIn(s, s.project, [...user, "commit", "-q", "-m", `Merge branch '${other.branch}'; 参考 '${mine.branch}'`]);

  const result = reconcile(s);
  assert.equal(result.json.decision, "block");
  assert.match(result.json.reason, /疑似回退/);
  assert.equal(readRows(s).filter((row) => row.type === "reconciled").length, 0);
});

// git 并入非默认分支时，默认信息后面多一段 ` into <branch>`，也要认。
test("冲突合并的默认信息带 into 后缀：对账不 block，并补写 reconciled 行", (t) => {
  const id = "c0f789";
  const s = makeSandbox(t);
  const head = initRepo(s);
  const work = addWorktree(s, { id, base: head });
  const outputFile = writeMetadata(s, id, "completed");
  writeRows(s, [claimRow(s, { id, dir: work.dir, branch: work.branch, agentId: id, outputFile })]);

  const user = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  writeText(join(work.dir, "README.md"), "worktree\n");
  gitIn(s, work.dir, [...user, "commit", "-qam", "wt readme"]);
  writeText(join(s.project, "README.md"), "main\n");
  gitIn(s, s.project, [...user, "commit", "-qam", "main readme"]);
  try {
    gitIn(s, s.project, ["merge", "--no-edit", work.branch]);
    assert.fail("应当冲突");
  } catch {
    // 冲突是本用例的前提。
  }
  gitIn(s, s.project, ["add", "-A"]);
  gitIn(s, s.project, [...user, "commit", "-q", "-m", `Merge branch '${work.branch}' into main`]);
  git(s, ["worktree", "remove", work.dir]);
  git(s, ["branch", "-d", work.branch]);

  const result = reconcile(s);
  assert.equal(result.stdout, "", result.stdout);
  assert.equal(readRows(s).filter((row) => row.type === "reconciled").length, 1);
});

test("声明之前的同名分支 merge 记录不能替这次作证：仍按疑似回退点名", async (t) => {
  const s = makeSandbox(t);
  const head = initRepo(s);
  // 别的会话留下同名分支的 merge 记录，分支随后被删。
  const previous = addWorktree(s, { base: head });
  git(s, ["merge", "--ff-only", "-q", previous.branch]);
  git(s, ["worktree", "remove", previous.dir]);
  git(s, ["branch", "-d", previous.branch]);
  await new Promise((resolve) => setTimeout(resolve, 1_100));

  // 本会话：声明了 worktree，但创建失败后 worker 回退主目录并正常结束。
  const outputFile = writeMetadata(s, "fb", "completed");
  writeRows(s, [claimRow(s, { outputFile })]);
  const result = reconcile(s);
  assert.equal(result.json.decision, "block");
  assert.match(result.json.reason, /疑似回退主目录/);
  assert.equal(readRows(s).filter((row) => row.type === "reconciled").length, 0);
});

test("分组标题后至少跟一条条目：条目超过 10 个时不出现空分组", (t) => {
  const s = makeSandbox(t);
  initRepo(s);
  const rows = Array.from({ length: 11 }, (_, i) => {
    const id = `m${String(i).padStart(5, "0")}`;
    const work = addWorktree(s, { id });
    const outputFile = writeMetadata(s, id, "completed");
    return claimRow(s, { id, dir: work.dir, branch: work.branch, agentId: id, outputFile });
  });
  // 第 12 条越界声明排在「无法判断」组：预算在前一组用尽后不能再输出该组标题。
  rows.push(claimRow(s, { dir: join(s.project, "elsewhere", "wt-oob123"), agentId: "oob", outputFile: writeMetadata(s, "oob", "completed") }));
  writeRows(s, rows);
  const result = reconcile(s);
  assert.equal(result.json.decision, "block");
  const lines = result.json.reason.split("\n");
  assert.equal(lines.filter((line) => line.startsWith("- ")).length, 10);
  lines.forEach((line, i) => {
    if (line.endsWith("：")) assert.ok(lines[i + 1]?.startsWith("- "), `标题后没有条目：${line}`);
  });
  assert.match(result.json.reason, /其余 2 条未列出/);
  assert.doesNotMatch(result.json.reason, /无法判断/);
});

test("目录不存在且已有该 dir 的 reconciled 行：已了结、退出 0", (t) => {
  const { s, dir, branch } = unmergedScenario(t);
  git(s, ["worktree", "remove", "--force", dir]);
  const stillOpen = reconcile(s);
  assert.equal(stillOpen.json.decision, "block");
  assert.match(stillOpen.json.reason, /目录已不存在，分支上仍有提交/);

  writeRows(s, [...readRows(s), { type: "reconciled", dir, reason: "user_confirmed" }]);
  const settled = reconcile(s);
  assert.equal(settled.stdout, "");
  // 分支仍在也不该被执行 git 之外的动作：台账未被改写。
  assert.equal(git(s, ["branch", "--list", branch]), branch);
});

test("路径在暂缓清单：暂缓、不影响判定", (t) => {
  const { s, dir } = unmergedScenario(t);
  writeText(deferredFile(s), `${join(s.project, ".zcode", "u-worktrees", "wt-zzz999")}\n\n${dir}\n`);
  const result = reconcile(s);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("越界声明：不执行任何 git，在 reason 里逐条点名", async (t) => {
  const s = makeSandbox(t);
  initRepo(s);
  const elsewhere = join(s.dir, "elsewhere");
  mkdirSync(elsewhere);
  mkdirSync(join(s.project, ".zcode", "u-worktrees"), { recursive: true });
  symlinkSync(elsewhere, worktreeDir(s, "sym001"));
  const bad = [
    { id: "dir 在 u-worktrees 之外", dir: join(s.project, "elsewhere", "wt-abc123"), keyword: /直接子目录/ },
    { id: "含上级目录跳转", dir: `${join(s.project, ".zcode", "u-worktrees")}/../wt-abc123`, keyword: /上级目录跳转/ },
    { id: "符号链接指向别处", dir: worktreeDir(s, "sym001"), keyword: /符号链接/ },
    { id: "末段不合规", dir: join(s.project, ".zcode", "u-worktrees", "wt-ABCDEF"), keyword: /不匹配/ },
    { id: "嵌套子目录", dir: join(s.project, ".zcode", "u-worktrees", "wt-abc123", "sub"), keyword: /直接子目录/ },
    { id: "相对路径", dir: ".zcode/u-worktrees/wt-abc123", keyword: /绝对路径/ },
  ];
  const rows = bad.map((item, i) =>
    claimRow(s, { dir: item.dir, agentId: `bad_${i}`, outputFile: writeMetadata(s, `bad_${i}`, "completed") }),
  );
  rows.push(claimRow(s, { agentId: "bad_b", branch: "main", outputFile: writeMetadata(s, "bad_b", "completed") }));
  bad.push({ id: "分支名不合规", dir: worktreeDir(s, "abc123"), keyword: /分支名 main 不匹配/ });
  rows.push(claimRow(s, { agentId: "bad_c", dir: join(s.dir, "gone", ".zcode", "u-worktrees", "wt-abc123"), outputFile: writeMetadata(s, "bad_c", "completed"), extra: { cwd: join(s.dir, "gone") } }));
  const { log, path } = fakeGit(s);
  writeRows(s, rows);

  const result = reconcile(s, {}, s.env({ PATH: path }));
  assert.equal(existsSync(log), false, "越界声明不得触发任何 git 调用");
  assert.equal(result.json.decision, "block");
  assert.match(result.json.reason, /无法判断/);
  for (const item of bad) {
    assert.ok(result.json.reason.includes(item.dir), `reason 应点名 ${item.id}：${item.dir}`);
    assert.match(result.json.reason, item.keyword);
  }
  assert.match(result.json.reason, /cwd 不是已存在的目录/);
});

test("u-worktrees 本身被链接到别处时，所有声明都按越界处理", async (t) => {
  const s = makeSandbox(t);
  initRepo(s);
  const elsewhere = join(s.dir, "elsewhere");
  mkdirSync(elsewhere);
  mkdirSync(join(s.project, ".zcode"));
  symlinkSync(elsewhere, join(s.project, ".zcode", "u-worktrees"));
  writeRows(s, [claimRow(s, { outputFile: writeMetadata(s, "a1", "completed") })]);
  const { log, path } = fakeGit(s);
  const result = reconcile(s, {}, s.env({ PATH: path }));
  assert.equal(existsSync(log), false);
  assert.match(result.json.reason, /经符号链接指向别处/);
});

test("条目超过 10 个时 reason 只列前 10 条并写明其余条数", async (t) => {
  const s = makeSandbox(t);
  const rows = Array.from({ length: 12 }, (_, i) =>
    claimRow(s, { dir: join(s.project, "elsewhere", `wt-id${String(i).padStart(4, "0")}`), agentId: `oob_${i}`, outputFile: writeMetadata(s, `oob_${i}`, "completed") }),
  );
  writeRows(s, rows);
  const { path } = fakeGit(s);
  const result = reconcile(s, {}, s.env({ PATH: path }));
  assert.equal(result.json.reason.split("\n").filter((line) => line.startsWith("- ")).length, 10);
  assert.match(result.json.reason, /其余 2 条未列出/);
  assert.match(result.json.reason, /12 个 worktree/);
});

test("git 不存在时退出 0，只在 stderr 留日志", async (t) => {
  const s = makeSandbox(t);
  const empty = join(s.dir, "emptybin");
  mkdirSync(empty);
  writeRows(s, [claimRow(s, { outputFile: writeMetadata(s, "a1", "completed") })]);
  const result = reconcile(s, {}, s.env({ PATH: empty }));
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /stop-reconcile\.mjs sessionId=sess_main 未生效/);
});

test("事后核对：目录与分支都不存在时，已完成的 worker 标疑似回退，失败的不点名", async (t) => {
  const s = makeSandbox(t);
  initRepo(s);
  // 创建失败即停的 worker：分支从未建立。
  const fallenBack = claimRow(s, { agentId: "fb", outputFile: writeMetadata(s, "fb", "completed") });
  const stopped = claimRow(s, { id: "def456", agentId: "st", outputFile: writeMetadata(s, "st", "failed") });
  writeRows(s, [fallenBack, stopped]);
  const result = reconcile(s);
  assert.equal(result.json.decision, "block");
  assert.match(result.json.reason, /疑似回退主目录/);
  assert.ok(result.json.reason.includes(worktreeDir(s, "abc123")));
  assert.ok(!result.json.reason.includes(worktreeDir(s, "def456")));

  // 目录被手工删掉但 git 仍登记（分离头指针的 worktree，没有分支）：提示 prune，而不是当成回退。
  git(s, ["worktree", "add", "--detach", worktreeDir(s, "def456"), "HEAD"]);
  rmSync(worktreeDir(s, "def456"), { recursive: true });
  writeRows(s, [stopped]);
  const pruned = reconcile(s);
  assert.match(pruned.json.reason, /git 仍登记该 worktree/);
  assert.ok(pruned.json.reason.includes(worktreeDir(s, "def456")));
});

test("事后核对按各声明自己的仓库查 worktree 登记，不拿第一条的仓库代表全部", (t) => {
  const s = makeSandbox(t);
  initRepo(s);
  // 第二个仓库：目录被删、没有分支，但 git 仍登记该 worktree。
  const other = join(s.dir, "other");
  mkdirSync(other);
  gitIn(s, other, ["init", "-q", "-b", "main"]);
  writeText(join(other, "README.md"), "base\n");
  gitIn(s, other, ["add", "-A"]);
  gitIn(s, other, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
  const otherDir = join(other, ".zcode", "u-worktrees", "wt-bbb456");
  gitIn(s, other, ["worktree", "add", "--detach", otherDir, "HEAD"]);
  rmSync(otherDir, { recursive: true });

  writeRows(s, [
    claimRow(s, { agentId: "fb", outputFile: writeMetadata(s, "fb", "completed") }),
    claimRow(s, { dir: otherDir, agentId: "ot", outputFile: writeMetadata(s, "ot", "completed"), extra: { cwd: other } }),
  ]);
  const result = reconcile(s);
  assert.equal(result.json.decision, "block");
  assert.ok(result.json.reason.includes(worktreeDir(s, "abc123")));
  assert.ok(result.json.reason.includes(`- ${worktreeDir(s, "abc123")}（分支`));
  assert.match(result.json.reason, /git 仍登记该 worktree/);
  assert.ok(result.json.reason.includes(otherDir));
});

test("Stop 来自 worker 会话（sessionId 等于某条 launched 行的 childSessionId）时不处理", (t) => {
  const { s } = unmergedScenario(t);
  const child = "sess_sub_a1";
  writeRows(s, [claimRow(s, { agentId: "x1", outputFile: writeMetadata(s, "x1", "completed") })], child);
  assert.equal(reconcile(s, { sessionId: child }).stdout, "");
});
