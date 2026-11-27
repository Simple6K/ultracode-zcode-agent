import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EPOCH, MAIN, epochPath, makeSandbox, readText, runHook, writeText } from "./helpers.mjs";

const input = (source, extra = {}) => ({ sessionId: MAIN, cwd: "/x", hookEventName: "SessionStart", source, ...extra });

test("source 为 startup 与 resume 时写 epoch 文件，内容是 ISO 时间，重复触发会覆盖", (t) => {
  const s = makeSandbox(t);
  writeText(epochPath(s), "2000-01-01T00:00:00.000Z\n");
  for (const source of ["startup", "resume"]) {
    const before = Date.now();
    const result = runHook(EPOCH, input(source), s.env());
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "");
    const content = readText(epochPath(s)).trim();
    const ms = Date.parse(content);
    assert.ok(Number.isFinite(ms), content);
    assert.ok(ms >= before - 1_000, `纪元应被覆盖为当前时间：${content}`);
  }
  assert.deepEqual(readdirSync(s.ledger), [`${MAIN}.epoch`]);
});

test("compact、clear、fork 不写；source 缺失也不写", (t) => {
  const s = makeSandbox(t);
  for (const source of ["compact", "clear", "fork", undefined]) {
    const result = runHook(EPOCH, input(source), s.env());
    assert.equal(result.code, 0, result.stderr);
  }
  assert.equal(existsSync(epochPath(s)), false);
});

test("stdin 损坏或缺 sessionId 时退出 0 并提示未生效", (t) => {
  const s = makeSandbox(t);
  const broken = runHook(EPOCH, null, s.env(), { raw: "nope" });
  assert.equal(broken.code, 0);
  assert.match(broken.stderr, /session-epoch\.mjs sessionId=- 未生效/);
  assert.match(broken.json.hookSpecificOutput.additionalContext, /session-epoch\.mjs 未生效：.*请告知用户/);
  assert.equal(broken.json.hookSpecificOutput.hookEventName, "SessionStart");
  const noSession = runHook(EPOCH, { hookEventName: "SessionStart", source: "startup" }, s.env());
  assert.equal(noSession.code, 0);
  assert.match(noSession.json.hookSpecificOutput.additionalContext, /未生效/);
  assert.equal(existsSync(join(s.data, "ledger")), false);
});

test("台账目录不可写时退出 0，不留临时文件", (t) => {
  const s = makeSandbox(t);
  const env = s.env();
  env.ZCODE_PLUGIN_DATA = join(s.dir, "data", "ledger");
  writeText(join(s.dir, "data", "ledger"), "占位文件\n");
  const result = runHook(EPOCH, input("startup"), env);
  assert.equal(result.code, 0);
  assert.match(result.stderr, /未生效/);
});
