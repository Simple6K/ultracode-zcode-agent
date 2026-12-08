import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  GATE,
  MAIN,
  epochPath,
  gateInput,
  launchedRow,
  lockPath,
  makeSandbox,
  readRows,
  runHook,
  setMtimeAge,
  spawnHook,
  writeEpoch,
  writeMetadata,
  writeRows,
  writeText,
} from "./helpers.mjs";
import { readWorkerState } from "../../hooks/lib/worker-state.mjs";

const projectLimit = (s, value) => writeText(join(s.project, ".zcode", "u-max-parallel.txt"), `${value}\n`);
const globalLimit = (s, value) => writeText(join(s.home, ".zcode", "u-max-parallel.txt"), `${value}\n`);
function writeReserved(s, count, { ageMs = 0, sessionId = MAIN } = {}) {
  writeRows(
    s,
    Array.from({ length: count }, (_, i) => ({
      type: "reserved",
      ts: new Date(Date.now() - ageMs).toISOString(),
      toolCallId: `old_${i}`,
    })),
    sessionId,
  );
}

function context(result) {
  assert.ok(result.json, `stdout 应为 JSON：${result.stdout}`);
  return result.json.hookSpecificOutput.additionalContext;
}

test("缺省上限 8：前 8 次放行各写一条 reserved 行，第 9 次退出 2 并写 denied 行", (t) => {
  const s = makeSandbox(t);
  for (let i = 1; i <= 8; i += 1) {
    const result = runHook(GATE, gateInput(s, i), s.env());
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  }
  const rows = readRows(s);
  assert.equal(rows.length, 8);
  rows.forEach((row, i) => {
    assert.equal(row.v, 1);
    assert.equal(row.type, "reserved");
    assert.equal(row.sessionId, MAIN);
    assert.equal(row.cwd, s.project);
    assert.equal(row.toolCallId, `call_${i + 1}`);
    assert.equal(row.turnId, "turn_1");
    assert.equal(row.description, `任务 ${i + 1}`);
    assert.equal(row.subagent_type, "ultracode:worker");
    assert.ok(Number.isFinite(Date.parse(row.ts)));
  });

  const denied = runHook(GATE, gateInput(s, 9), s.env());
  assert.equal(denied.code, 2);
  assert.ok(denied.stderr.trim().startsWith("[ultracode-gate]"), denied.stderr);
  assert.match(denied.stderr, /已有 8 个 worker 在跑/);
  assert.match(denied.stderr, /上限 8/);
  assert.equal(denied.stdout, "");
  const after = readRows(s);
  assert.equal(after.length, 9);
  assert.equal(after.at(-1).type, "denied");
  assert.equal(after.at(-1).toolCallId, "call_9");
  assert.equal(after.at(-1).running, 8);
  assert.equal(after.at(-1).limit, 8);
  assert.equal(existsSync(lockPath(s)), false);
});

test("上限三层：项目文件覆盖全局文件", (t) => {
  const s = makeSandbox(t);
  globalLimit(s, 5);
  projectLimit(s, 3);
  const results = [1, 2, 3, 4].map((i) => runHook(GATE, gateInput(s, i), s.env()));
  assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 2]);
  const projectFile = join(s.project, ".zcode", "u-max-parallel.txt");
  assert.match(results[3].stderr, new RegExp(`上限 3，取自 ${projectFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("上限三层：只有全局文件时取全局值，拒绝理由写明来源", (t) => {
  const s = makeSandbox(t);
  globalLimit(s, 6);
  const results = Array.from({ length: 7 }, (_, i) => runHook(GATE, gateInput(s, i + 1), s.env()));
  assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0, 0, 0, 2]);
  assert.match(results[6].stderr, /上限 6/);
  assert.ok(results[6].stderr.includes(join(s.home, ".zcode", "u-max-parallel.txt")));
});

test("上限三层：项目文件非法时回落到全局值并在 stderr 留痕", (t) => {
  for (const invalid of ["0", "-1", "1.5", "abc", "", "3 4"]) {
    const s = makeSandbox(t);
    globalLimit(s, 5);
    projectLimit(s, invalid);
    const results = Array.from({ length: 6 }, (_, i) => runHook(GATE, gateInput(s, i + 1), s.env()));
    assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0, 0, 2], `项目文件内容 ${JSON.stringify(invalid)}`);
    assert.match(results[0].stderr, /内容非法/);
    assert.ok(results[0].stderr.includes(join(s.project, ".zcode", "u-max-parallel.txt")));
    assert.match(results[5].stderr, /上限 5/);
  }
});

test("上限三层：两层都非法时用内置缺省 8", (t) => {
  const s = makeSandbox(t);
  projectLimit(s, "x");
  globalLimit(s, "2.5");
  const first = runHook(GATE, gateInput(s, 1), s.env());
  assert.equal(first.code, 0);
  assert.equal((first.stderr.match(/内容非法/g) ?? []).length, 2);
  const results = Array.from({ length: 8 }, (_, i) => runHook(GATE, gateInput(s, i + 2), s.env()));
  assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0, 0, 0, 0, 2]);
  assert.match(results[7].stderr, /上限 8，取自 内置缺省/);
});

function runningCount(s, setup) {
  const s2 = setup(s);
  projectLimit(s, 1);
  const result = runHook(GATE, gateInput(s, 99), s.env());
  return { result, ...s2 };
}

test("运行中判定：running 且不早于纪元的 launched 行计入", (t) => {
  const s = makeSandbox(t);
  const { result } = runningCount(s, (sandbox) => {
    const outputFile = writeMetadata(sandbox, "w1", "running");
    writeRows(sandbox, [launchedRow(sandbox, "w1", outputFile)]);
  });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /已有 1 个 worker 在跑/);
});

test("运行中判定：completed、failed、stopped 都不计", (t) => {
  const s = makeSandbox(t);
  const { result } = runningCount(s, (sandbox) => {
    writeRows(
      sandbox,
      ["completed", "failed", "stopped"].map((status) => {
        const outputFile = writeMetadata(sandbox, `w_${status}`, status);
        return launchedRow(sandbox, `w_${status}`, outputFile);
      }),
    );
  });
  assert.equal(result.code, 0, result.stderr);
});

// ZCode 4.1.2 起会出现 parked：worker 在等自己启动的后台任务。用户裁决它不占并发名额，但要明确识别，不能混同 unknown。
test("运行中判定：parked（等后台任务）明确识别且不占并发名额", async (t) => {
  const s = makeSandbox(t);
  let parkedFile;
  const { result } = runningCount(s, (sandbox) => {
    parkedFile = writeMetadata(sandbox, "w_parked", "parked");
    writeRows(sandbox, [launchedRow(sandbox, "w_parked", parkedFile)]);
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readWorkerState(parkedFile, null), "parked");
});

test("运行中判定：metadata.json 不存在或内容损坏不计", (t) => {
  const s = makeSandbox(t);
  const { result } = runningCount(s, (sandbox) => {
    const corrupt = writeMetadata(sandbox, "w_corrupt", "running", { content: '{"status":"run' });
    writeRows(sandbox, [
      launchedRow(sandbox, "w_corrupt", corrupt),
      launchedRow(sandbox, "w_missing", join(sandbox.dir, "agents", "w_missing", "output.txt")),
    ]);
  });
  assert.equal(result.code, 0, result.stderr);
});

test("运行中判定：早于纪元的 running 视为 dead 不计；没有纪元文件时照常计入", (t) => {
  const dead = makeSandbox(t);
  const deadResult = runningCount(dead, (sandbox) => {
    writeEpoch(sandbox);
    const outputFile = writeMetadata(sandbox, "w_dead", "running", { ageMs: 60_000 });
    writeRows(sandbox, [launchedRow(sandbox, "w_dead", outputFile)]);
  });
  assert.equal(deadResult.result.code, 0, deadResult.result.stderr);

  const alive = makeSandbox(t);
  const aliveResult = runningCount(alive, (sandbox) => {
    const outputFile = writeMetadata(sandbox, "w_old", "running", { ageMs: 60_000 });
    writeRows(sandbox, [launchedRow(sandbox, "w_old", outputFile)]);
  });
  assert.equal(aliveResult.result.code, 2);
  assert.ok(!existsSync(epochPath(alive)));
});

test("运行中判定：纪元早于 metadata（续接后回到 running）计入", (t) => {
  const s = makeSandbox(t);
  const { result } = runningCount(s, (sandbox) => {
    writeEpoch(sandbox, { ageMs: 60_000 });
    const outputFile = writeMetadata(sandbox, "w_resumed", "running");
    writeRows(sandbox, [launchedRow(sandbox, "w_resumed", outputFile)]);
  });
  assert.equal(result.code, 2);
});

test("reserved 行：超过 120 秒且无后续行时不计", (t) => {
  const s = makeSandbox(t);
  writeReserved(s, 8, { ageMs: 130_000 });
  const result = runHook(GATE, gateInput(s, 1), s.env());
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readRows(s).filter((row) => row.type === "reserved").length, 9);
});

test("reserved 行：有后续行时不重复计", (t) => {
  const s = makeSandbox(t);
  projectLimit(s, 1);
  const finished = writeMetadata(s, "w_done", "completed");
  writeRows(s, [{ type: "reserved", toolCallId: "call_a" }, launchedRow(s, "w_done", finished, { toolCallId: "call_a" })]);
  assert.equal(runHook(GATE, gateInput(s, 1), s.env()).code, 0);

  const running = writeMetadata(s, "w_run", "running");
  writeRows(s, [
    { type: "reserved", toolCallId: "call_a" },
    launchedRow(s, "w_done", finished, { toolCallId: "call_a" }),
    { type: "reserved", toolCallId: "call_b" },
    launchedRow(s, "w_run", running, { toolCallId: "call_b" }),
  ]);
  const denied = runHook(GATE, gateInput(s, 2), s.env());
  assert.equal(denied.code, 2);
  assert.match(denied.stderr, /已有 1 个 worker 在跑/);

  writeRows(s, [{ type: "reserved", toolCallId: "call_c" }, { type: "denied", toolCallId: "call_c" }]);
  assert.equal(runHook(GATE, gateInput(s, 3), s.env()).code, 0);
});

test("损坏行与未知版本的行被读取方跳过", (t) => {
  const s = makeSandbox(t);
  projectLimit(s, 1);
  const valid = JSON.stringify({ v: 1, type: "reserved", ts: new Date().toISOString(), toolCallId: "ok_1", cwd: s.project });
  const future = JSON.stringify({ v: 2, type: "reserved", ts: new Date().toISOString(), toolCallId: "future_1" });
  const unknownType = JSON.stringify({ v: 1, type: "mystery", ts: new Date().toISOString() });
  writeText(
    join(s.ledger, `${MAIN}.jsonl`),
    `not json\n${future}\n${valid}\n${unknownType}\n[1,2,3]\n`,
  );
  const result = runHook(GATE, gateInput(s, 1), s.env());
  assert.equal(result.code, 2);
  assert.match(result.stderr, /已有 1 个 worker 在跑/);
});

test("按会话隔离：另一个会话的台账不影响本会话", (t) => {
  const s = makeSandbox(t);
  writeReserved(s, 8, { sessionId: "sess_other" });
  const result = runHook(GATE, gateInput(s, 1), s.env());
  assert.equal(result.code, 0, result.stderr);
  const mine = readRows(s);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].type, "reserved");
  assert.equal(readRows(s, "sess_other").length, 8);
});

test("互斥：上限 3、同时启动 8 个闸门进程，恰好 3 个放行", async (t) => {
  const s = makeSandbox(t);
  projectLimit(s, 3);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => spawnHook(GATE, gateInput(s, i + 1), s.env())));
  assert.equal(results.filter((r) => r.code === 0).length, 3);
  assert.equal(results.filter((r) => r.code === 2).length, 5);
  const rows = readRows(s);
  assert.equal(rows.length, 8);
  assert.equal(rows.filter((row) => row.type === "reserved").length, 3);
  assert.equal(rows.filter((row) => row.type === "denied").length, 5);
  assert.equal(new Set(rows.map((row) => row.toolCallId)).size, 8);
  assert.deepEqual(
    rows.filter((row) => row.type === "denied").map((row) => row.running),
    [3, 3, 3, 3, 3],
  );
  assert.equal(existsSync(lockPath(s)), false);
});

test("过期锁：修改时间在 20 秒前的锁被回收，判定照常进行", (t) => {
  const s = makeSandbox(t);
  writeText(lockPath(s), `${JSON.stringify({ pid: 999999, createdAt: "x", token: "stale" })}\n`);
  setMtimeAge(lockPath(s), 20_000);
  const result = runHook(GATE, gateInput(s, 1), s.env());
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readRows(s).length, 1);
  assert.equal(existsSync(lockPath(s)), false);
  assert.deepEqual(readdirSync(s.ledger).filter((name) => name.includes("reap")), []);
});

// 回归（评审复现）：台账目录里留有一把过期锁时，同批并发派发会互删对方的新锁，上限 1 却放行多个。
test("过期锁 + 同批 16 个闸门进程、上限 1：恰好放行 1 个，其余退出 2", async (t) => {
  const s = makeSandbox(t);
  projectLimit(s, 1);
  writeText(lockPath(s), `${JSON.stringify({ pid: 999999, createdAt: "x", token: "stale" })}\n`);
  setMtimeAge(lockPath(s), 60_000);
  const results = await Promise.all(Array.from({ length: 16 }, (_, i) => spawnHook(GATE, gateInput(s, i + 1), s.env())));
  assert.deepEqual(
    results.map((r) => r.code).sort(),
    [0, ...Array(15).fill(2)],
  );
  assert.ok(results.every((r) => !r.stdout.includes("未生效")), "回收权独占后不应有人等锁超时");
  const rows = readRows(s);
  assert.equal(rows.filter((row) => row.type === "reserved").length, 1);
  assert.deepEqual(
    rows.filter((row) => row.type === "denied").map((row) => row.running),
    Array(15).fill(1),
  );
  assert.equal(existsSync(lockPath(s)), false);
  assert.deepEqual(readdirSync(s.ledger).filter((name) => name.includes("reap")), []);
});

test("15 秒内的锁不会被回收：等锁 2 秒后不计数放行，锁原样保留", (t) => {
  const s = makeSandbox(t);
  const content = `${JSON.stringify({ pid: 999999, createdAt: "x", token: "fresh" })}\n`;
  writeText(lockPath(s), content);
  setMtimeAge(lockPath(s), 10_000);
  const started = Date.now();
  const result = runHook(GATE, gateInput(s, 1), s.env());
  assert.ok(Date.now() - started >= 1_900, "应等满约 2 秒");
  assert.equal(result.code, 0);
  assert.equal(existsSync(join(s.ledger, `${MAIN}.jsonl`)), false);
  assert.match(context(result), /未生效/);
  assert.ok(statSync(lockPath(s)).mtimeMs <= Date.now() - 9_000, "锁不应被改写");
});

test("等锁超时：锁被占住时退出 0、不写行、提示未生效", (t) => {
  const s = makeSandbox(t);
  writeText(lockPath(s), `${JSON.stringify({ pid: 999999, createdAt: "x", token: "held" })}\n`);
  const before = statSync(lockPath(s)).mtimeMs;
  const result = runHook(GATE, gateInput(s, 1), s.env());
  assert.equal(result.code, 0);
  assert.equal(result.json.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.match(context(result), /agent-concurrency-gate\.mjs 未生效：.*等锁/);
  assert.match(context(result), /请告知用户/);
  assert.equal(existsSync(join(s.ledger, `${MAIN}.jsonl`)), false);
  assert.equal(statSync(lockPath(s)).mtimeMs, before);
});

test("fail-open：stdin 不是 JSON、缺 sessionId、环境变量缺席都退出 0", (t) => {
  const s = makeSandbox(t);
  const broken = runHook(GATE, null, s.env(), { raw: "not json\n" });
  assert.equal(broken.code, 0);
  assert.match(broken.stderr, /sessionId=/);
  assert.match(context(broken), /未生效/);

  const noSession = runHook(GATE, { cwd: s.project, hookEventName: "PreToolUse" }, s.env({ ZCODE_SESSION_ID: "" }));
  assert.equal(noSession.code, 0);
  assert.match(context(noSession), /未生效/);

  const badSession = runHook(GATE, gateInput(s, 1, { sessionId: "../evil" }), s.env({ ZCODE_SESSION_ID: "" }));
  assert.equal(badSession.code, 0);
  assert.match(context(badSession), /未生效/);
  assert.equal(existsSync(join(s.data, "ledger")), false);

  const env = s.env();
  delete env.ZCODE_PLUGIN_DATA;
  const noData = runHook(GATE, gateInput(s, 1), env);
  assert.equal(noData.code, 0);
  assert.match(context(noData), /ZCODE_PLUGIN_DATA/);
  assert.equal(existsSync(join(s.data, "ledger")), false);
});

test("fail-open：台账目录不可写时退出 0 并提示未生效", (t) => {
  const s = makeSandbox(t);
  writeFileSync(s.ledger, "not a directory\n");
  const result = runHook(GATE, gateInput(s, 1), s.env());
  assert.equal(result.code, 0);
  assert.match(result.stderr, /台账目录不可写/);
  assert.match(context(result), /未生效/);
  assert.equal(result.json.hookSpecificOutput.hookEventName, "PreToolUse");
});

test("hookEventName 不是 PreToolUse 时退出 0 且不写行", (t) => {
  const s = makeSandbox(t);
  const result = runHook(GATE, gateInput(s, 1, { hookEventName: "PostToolUse" }), s.env());
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.equal(existsSync(join(s.ledger, `${MAIN}.jsonl`)), false);
});
