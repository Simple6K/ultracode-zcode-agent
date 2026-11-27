import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GATE, LEDGER, MAIN, gateInput, ledgerPath, makeSandbox, readRows, readText, runHook, worktreeDir, writeRows, writeText } from "./helpers.mjs";

const HASH = "a".repeat(40);

function declaration(dir, mode = "create", branch = "ultracode/wt-abc123") {
  return `[ultracode:worktree]\nmode: ${mode}\ndir: ${dir}\nbranch: ${branch}\nbase: ${HASH}\n\n在 worktree 里实现登录页。`;
}

function launchedInput(s, extra = {}) {
  return {
    sessionId: MAIN,
    cwd: s.project,
    hookEventName: "PostToolUse",
    toolName: "Agent",
    toolCallId: "call_1",
    turnId: "turn_1",
    toolInput: { description: "实现登录页", prompt: "实现登录页并跑测试", subagent_type: "ultracode:worker" },
    toolResponse: {
      status: "async_launched",
      isAsync: true,
      agentId: "a1",
      agentType: "ultracode:worker",
      childSessionId: "sess_sub_a1",
      backgroundTaskId: "bg_1",
      outputFile: "/tmp/zcode-agents/sess_main/a1/output.txt",
    },
    ...extra,
  };
}

function failureInput(s, extra = {}) {
  return {
    sessionId: MAIN,
    cwd: s.project,
    hookEventName: "PostToolUseFailure",
    toolName: "Agent",
    toolCallId: "call_1",
    turnId: "turn_1",
    isInterrupt: false,
    error: "Agent launch failed",
    error_details: { message: "Agent launch failed", type: "ToolExecutionFailed" },
    toolInput: { description: "实现登录页", prompt: "实现登录页", subagent_type: "ultracode:worker" },
    ...extra,
  };
}

function context(result) {
  return result.json?.hookSpecificOutput.additionalContext ?? "";
}

test("PostToolUse 且 status 为 async_launched：写 launched 行，字段齐全", (t) => {
  const s = makeSandbox(t);
  const result = runHook(LEDGER, launchedInput(s), s.env());
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "");
  const rows = readRows(s);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    v: 1,
    type: "launched",
    ts: rows[0].ts,
    sessionId: MAIN,
    cwd: s.project,
    toolCallId: "call_1",
    turnId: "turn_1",
    description: "实现登录页",
    subagent_type: "ultracode:worker",
    agentId: "a1",
    agentType: "ultracode:worker",
    childSessionId: "sess_sub_a1",
    outputFile: "/tmp/zcode-agents/sess_main/a1/output.txt",
    backgroundTaskId: "bg_1",
  });
  assert.ok(Number.isFinite(Date.parse(rows[0].ts)));
});

test("任务书带声明块时解析出 mode、dir、branch、base；也认 snake_case 别名", (t) => {
  const s = makeSandbox(t);
  const dir = join(s.project, ".zcode", "u-worktrees", "wt-abc123");
  const first = runHook(LEDGER, launchedInput(s, { toolInput: { description: "d", prompt: declaration(dir), subagent_type: "ultracode:worker" } }), s.env());
  assert.equal(first.code, 0, first.stderr);
  const snake = launchedInput(s, { toolCallId: "call_2" });
  // 只留宿主的 snake_case 别名，确认台账也认它。
  const alias = {
    session_id: snake.sessionId,
    cwd: snake.cwd,
    hook_event_name: snake.hookEventName,
    tool_name: snake.toolName,
    turn_id: snake.turnId,
    tool_use_id: snake.toolCallId,
    tool_input: { description: "d", prompt: declaration(dir, "enter", "ultracode/wt-def456"), subagent_type: "ultracode:worker" },
    tool_response: snake.toolResponse,
  };
  const second = runHook(LEDGER, alias, s.env());
  assert.equal(second.code, 0, second.stderr);
  const rows = readRows(s);
  assert.deepEqual(rows[0].worktree, { mode: "create", dir, branch: "ultracode/wt-abc123", base: HASH });
  assert.deepEqual(rows[1].worktree, { mode: "enter", dir, branch: "ultracode/wt-def456", base: HASH });
  assert.equal(rows[1].toolCallId, "call_2");
});

test("声明块不在任务书开头或字段不全时不记录", (t) => {
  const s = makeSandbox(t);
  const dir = join(s.project, ".zcode", "u-worktrees", "wt-abc123");
  const inMiddle = `先读 README。\n\n${declaration(dir)}`;
  const missingBase = `[ultracode:worktree]\nmode: create\ndir: ${dir}\nbranch: ultracode/wt-abc123\n`;
  for (const [i, prompt] of [inMiddle, missingBase, "", 42].entries()) {
    const result = runHook(LEDGER, launchedInput(s, { toolCallId: `call_${i}`, toolInput: { prompt } }), s.env());
    assert.equal(result.code, 0, result.stderr);
  }
  const rows = readRows(s);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((row) => !("worktree" in row)));
});

// 回归（评审复现）：dir 被截断后写进台账，对账会永远按越界点名，协调者无法销项。路径与分支名要原样往返。
test("声明块的值超过 300 字符时不记录，而不是截断后记录", (t) => {
  const s = makeSandbox(t);
  const leaf = `${worktreeDir(s, "abc123")}/${"d".repeat(340)}`;
  const longDir = declaration(leaf);
  const longBranch = declaration(worktreeDir(s, "abc123"), "create", `ultracode/wt-abc123${"b".repeat(300)}`);
  const longBase = `[ultracode:worktree]\nmode: create\ndir: ${worktreeDir(s, "abc123")}\nbranch: ultracode/wt-abc123\nbase: ${"a".repeat(40)}${"0".repeat(300)}\n`;
  for (const [i, prompt] of [longDir, longBranch, longBase].entries()) {
    const result = runHook(LEDGER, launchedInput(s, { toolCallId: `call_long_${i}`, toolInput: { prompt } }), s.env());
    assert.equal(result.code, 0, result.stderr);
  }
  const rows = readRows(s);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => !("worktree" in row)), JSON.stringify(rows));
});

test("PostToolUse 且 status 不是 async_launched：写 best_effort 行", (t) => {
  const s = makeSandbox(t);
  const result = runHook(
    LEDGER,
    launchedInput(s, {
      toolResponse: { status: "completed", agentId: "a2", agentType: "ultracode:worker", description: "同步任务", content: [] },
    }),
    s.env(),
  );
  assert.equal(result.code, 0, result.stderr);
  const rows = readRows(s);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, "best_effort");
  assert.equal(rows[0].agentId, "a2");
  assert.equal(rows[0].childSessionId, null);
  assert.equal(rows[0].outputFile, null);
});

test("PostToolUseFailure：isInterrupt 为真写 cancelled", (t) => {
  const s = makeSandbox(t);
  for (const [i, extra] of [{ isInterrupt: true }, { is_interrupt: true }].entries()) {
    const result = runHook(LEDGER, failureInput(s, { toolCallId: `call_${i}`, isInterrupt: undefined, ...extra }), s.env());
    assert.equal(result.code, 0, result.stderr);
  }
  const rows = readRows(s);
  assert.deepEqual(
    rows.map((row) => row.type),
    ["cancelled", "cancelled"],
  );
  assert.equal(rows[0].subagent_type, "ultracode:worker");
});

test("PostToolUseFailure：error 含 [ultracode-gate] 写 denied，闸门已写过同一 toolCallId 时不重复", (t) => {
  const s = makeSandbox(t);
  projectLimitDenied(s);
  const gateDenied = runHook(GATE, gateInput(s, 7, { toolCallId: "call_g" }), s.env());
  assert.equal(gateDenied.code, 2);
  const duplicate = runHook(
    LEDGER,
    failureInput(s, { toolCallId: "call_g", error: "PreToolUse:Agent hook error: [command hidden]: [ultracode-gate] 已有 1 个 worker 在跑" }),
    s.env(),
  );
  assert.equal(duplicate.code, 0, duplicate.stderr);
  assert.equal(readRows(s).filter((row) => row.type === "denied").length, 1);

  const fallback = runHook(
    LEDGER,
    failureInput(s, { toolCallId: "call_h", error: "[ultracode-gate] 已有 1 个 worker 在跑（上限 1）" }),
    s.env(),
  );
  assert.equal(fallback.code, 0, fallback.stderr);
  const denied = readRows(s).filter((row) => row.type === "denied");
  assert.equal(denied.length, 2);
  assert.equal(denied[1].toolCallId, "call_h");
  assert.equal(denied[1].subagent_type, "ultracode:worker");
});

function projectLimitDenied(s) {
  writeText(join(s.project, ".zcode", "u-max-parallel.txt"), "1\n");
  writeRows(s, [{ type: "reserved", toolCallId: "taken" }]);
}

test("PostToolUseFailure：其余写 launch_failed 并带错误类型", (t) => {
  const s = makeSandbox(t);
  const result = runHook(LEDGER, failureInput(s), s.env());
  assert.equal(result.code, 0, result.stderr);
  const rows = readRows(s);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, "launch_failed");
  assert.equal(rows[0].errorType, "ToolExecutionFailed");
  assert.equal(rows[0].error, "Agent launch failed");
  assert.equal(rows[0].subagent_type, "ultracode:worker");
  assert.equal(rows[0].toolCallId, "call_1");
});

test("损坏行与未知版本的行被读取方跳过：不参与 denied 去重", (t) => {
  const s = makeSandbox(t);
  const lines = () => readText(ledgerPath(s)).split("\n").filter(Boolean);
  writeText(ledgerPath(s), `garbage\n${JSON.stringify({ v: 2, type: "denied", toolCallId: "call_1" })}\n`);
  const result = runHook(LEDGER, failureInput(s, { error: "[ultracode-gate] denied" }), s.env());
  assert.equal(result.code, 0, result.stderr);
  assert.equal(lines().length, 3);
  assert.equal(JSON.parse(lines()[2]).type, "denied");
  // 只有合法的 v1 denied 行才让同一 toolCallId 的兜底不再追加。
  const again = runHook(LEDGER, failureInput(s, { error: "[ultracode-gate] denied" }), s.env());
  assert.equal(again.code, 0, again.stderr);
  assert.equal(lines().length, 3);
});

test("台账目录不可写时退出 0 并提示未生效", (t) => {
  const s = makeSandbox(t);
  writeFileSync(s.ledger, "not a directory\n");
  const result = runHook(LEDGER, launchedInput(s), s.env());
  assert.equal(result.code, 0);
  assert.match(result.stderr, /sessionId=sess_main/);
  assert.match(context(result), /agent-ledger\.mjs 未生效：台账目录不可写.*请告知用户/);
  assert.equal(result.json.hookSpecificOutput.hookEventName, "PostToolUse");
});

test("hookEventName 不属于台账时不写行；stdin 损坏时退出 0", (t) => {
  const s = makeSandbox(t);
  const other = runHook(LEDGER, launchedInput(s, { hookEventName: "PreToolUse" }), s.env());
  assert.equal(other.code, 0);
  assert.equal(other.stdout, "");
  const broken = runHook(LEDGER, null, s.env(), { raw: "{" });
  assert.equal(broken.code, 0);
  assert.match(context(broken), /未生效/);
  assert.equal(runHook(LEDGER, null, s.env(), { raw: "" }).code, 0);
});
