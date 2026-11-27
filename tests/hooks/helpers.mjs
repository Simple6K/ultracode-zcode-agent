// 测试夹具：每个用例一个临时沙箱（HOME / 插件数据目录 / 项目目录），hook 一律作为真实子进程运行。
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HOOKS_DIR = realpathSync(fileURLToPath(new URL("../../hooks", import.meta.url)));
export const GATE = "agent-concurrency-gate.mjs";
export const LEDGER = "agent-ledger.mjs";
export const RECONCILE = "stop-reconcile.mjs";
export const EPOCH = "session-epoch.mjs";
export const MAIN = "sess_main";

export function makeSandbox(t) {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "uc-hook-")));
  const home = join(dir, "home");
  const data = join(dir, "data");
  const project = join(dir, "project");
  for (const path of [home, data, project]) mkdirSync(path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    home,
    data,
    ledger: join(data, "ledger"),
    project,
    env: (extra = {}) => ({
      PATH: process.env.PATH,
      HOME: home,
      ZCODE_PLUGIN_DATA: data,
      ZCODE_PROJECT_DIR: project,
      ZCODE_PLUGIN_ROOT: HOOKS_DIR,
      ...extra,
    }),
  };
}

function parseStdout(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  return JSON.parse(trimmed);
}

export function runHook(script, input, env, { raw } = {}) {
  const result = spawnSync(process.execPath, [join(HOOKS_DIR, script)], {
    input: raw ?? `${JSON.stringify(input)}\n`,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", json: parseStdout(result.stdout ?? "") };
}

export function spawnHook(script, input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(HOOKS_DIR, script)], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, json: parseStdout(stdout) }));
    child.stdin.end(`${JSON.stringify(input)}\n`);
  });
}

export function writeText(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export function readText(path) {
  return readFileSync(path, "utf8");
}

export function setMtimeAge(path, ageMs) {
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
}

// ---- 台账 ----

export function ledgerPath(s, sessionId = MAIN) {
  return join(s.ledger, `${sessionId}.jsonl`);
}

export function lockPath(s, sessionId = MAIN) {
  return join(s.ledger, `${sessionId}.lock`);
}

export function epochPath(s, sessionId = MAIN) {
  return join(s.ledger, `${sessionId}.epoch`);
}

export function writeRows(s, rows, sessionId = MAIN) {
  const text = rows
    .map((row) => JSON.stringify({ v: 1, ts: new Date().toISOString(), sessionId, cwd: s.project, ...row }))
    .join("\n");
  writeText(ledgerPath(s, sessionId), `${text}\n`);
}

/** 读方严格解析：任何一行不是单行合法 JSON 都直接抛错。 */
export function readRows(s, sessionId = MAIN) {
  return readText(ledgerPath(s, sessionId))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function writeEpoch(s, { sessionId = MAIN, ageMs = 0, content } = {}) {
  writeText(epochPath(s, sessionId), content ?? `${new Date(Date.now() - ageMs).toISOString()}\n`);
}

// ---- worker 产物 ----

export function writeMetadata(s, name, status, { ageMs = 0, content } = {}) {
  const file = join(s.dir, "agents", name, "metadata.json");
  writeText(file, content ?? JSON.stringify({ agentId: name, status, childSessionId: `sess_sub_${name}` }));
  if (ageMs) setMtimeAge(file, ageMs);
  return join(dirname(file), "output.txt");
}

export function launchedRow(s, name, outputFile, extra = {}) {
  return {
    type: "launched",
    toolCallId: `call_${name}`,
    agentId: name,
    outputFile,
    childSessionId: `sess_sub_${name}`,
    ...extra,
  };
}

// ---- hook 输入 ----

export function gateInput(s, n, extra = {}) {
  return {
    sessionId: MAIN,
    cwd: s.project,
    hookEventName: "PreToolUse",
    toolName: "Agent",
    toolCallId: `call_${n}`,
    turnId: "turn_1",
    toolInput: { description: `任务 ${n}`, prompt: "做点事", subagent_type: "ultracode:worker" },
    ...extra,
  };
}

export function stopInput(s, extra = {}) {
  return {
    sessionId: MAIN,
    cwd: s.project,
    hookEventName: "Stop",
    stopHookActive: false,
    ...extra,
  };
}

export function worktreeDir(s, id = "abc123") {
  return join(s.project, ".zcode", "u-worktrees", `wt-${id}`);
}

export function worktreeBranch(id = "abc123") {
  return `ultracode/wt-${id}`;
}

export function claimRow(s, { id = "abc123", dir, branch, agentId = "a1", outputFile, extra = {} } = {}) {
  return launchedRow(s, agentId, outputFile ?? join(s.dir, "agents", agentId, "output.txt"), {
    worktree: {
      mode: "create",
      dir: dir ?? worktreeDir(s, id),
      branch: branch ?? worktreeBranch(id),
      base: "0".repeat(40),
    },
    ...extra,
  });
}

// ---- git ----

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null" };

export function gitIn(s, cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: s.home, ...GIT_ENV },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} 失败：${result.stderr}`);
  return result.stdout.trim();
}

export function git(s, args) {
  return gitIn(s, s.project, args);
}

function commitAll(s, cwd, message) {
  gitIn(s, cwd, ["add", "-A"]);
  gitIn(s, cwd, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", message]);
}

export function initRepo(s) {
  git(s, ["init", "-q", "-b", "main"]);
  writeText(join(s.project, "README.md"), "base\n");
  commitAll(s, s.project, "init");
  return git(s, ["rev-parse", "HEAD"]);
}

/** 建一个带一次提交的 worktree，返回 { dir, branch }。 */
export function addWorktree(s, { id = "abc123", base } = {}) {
  const dir = worktreeDir(s, id);
  const branch = worktreeBranch(id);
  mkdirSync(dirname(dir), { recursive: true });
  git(s, ["worktree", "add", "-q", "-b", branch, dir, base ?? "HEAD"]);
  writeText(join(dir, "feature.txt"), `${id}\n`);
  commitAll(s, dir, "wt");
  return { dir, branch };
}

/** 假的 git：只记录被调用的参数并以 99 退出，用来证明对账没有执行 git。 */
export function fakeGit(s) {
  const bin = join(s.dir, "fakebin");
  mkdirSync(bin);
  const log = join(s.dir, "git-calls.log");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit 99\n`, { mode: 0o755 });
  return { log, path: bin };
}
