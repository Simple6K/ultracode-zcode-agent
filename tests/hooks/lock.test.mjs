import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { withLock } from "../../hooks/lib/lock.mjs";
import { makeSandbox, lockPath, setMtimeAge } from "./helpers.mjs";

// 直接调用 lib，没有 hook 外壳来建台账目录，这里手动建好。
const lockSandbox = (t) => {
  const s = makeSandbox(t);
  mkdirSync(s.ledger);
  return s;
};

const content = (token) => `${JSON.stringify({ pid: 999999, createdAt: "x", token })}\n`;

test("锁文件内容含 pid 与令牌；临界区结束后锁被删除", async (t) => {
  const s = lockSandbox(t);
  const path = lockPath(s);
  let seen;
  await withLock(path, async () => {
    seen = JSON.parse(readFileSync(path, "utf8"));
  });
  assert.equal(seen.pid, process.pid);
  assert.match(seen.token, /^[0-9a-f]{32}$/);
  assert.ok(Number.isFinite(Date.parse(seen.createdAt)));
  assert.equal(existsSync(path), false);
});

test("临界区抛错时锁也被释放，错误原样向上传递", async (t) => {
  const s = lockSandbox(t);
  const path = lockPath(s);
  await assert.rejects(
    withLock(path, async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(existsSync(path), false);
});

test("过期锁被回收：等待者接管后照常进入临界区，不留残片", async (t) => {
  const s = lockSandbox(t);
  const path = lockPath(s);
  writeFileSync(path, content("stale"));
  setMtimeAge(path, 20_000);
  let ran = 0;
  await withLock(path, async () => {
    ran += 1;
    assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, process.pid);
  });
  assert.equal(ran, 1);
  assert.equal(existsSync(path), false);
  assert.deepEqual(
    readdirSync(s.ledger).filter((name) => name.includes("reap")),
    [],
  );
});

// 回归：回收权不独占时，两个等待者各自 stat 到过期锁，后者把前者刚拿到的新锁改名删走，两人同时进入临界区。
test("过期锁 + 多个等待者同时竞争：临界区峰值恰为 1", async (t) => {
  const s = lockSandbox(t);
  const path = lockPath(s);
  let inside = 0;
  let peak = 0;
  const critical = async () => {
    inside += 1;
    peak = Math.max(peak, inside);
    await new Promise((resolve) => setTimeout(resolve, 15));
    inside -= 1;
  };
  for (let round = 0; round < 5; round += 1) {
    writeFileSync(path, content("stale"));
    setMtimeAge(path, 20_000);
    await Promise.all(Array.from({ length: 12 }, () => withLock(path, critical, { waitMs: 2_000 })));
    assert.equal(peak, 1, `第 ${round + 1} 轮出现 ${peak} 个进程同时在临界区`);
    assert.equal(existsSync(path), false);
    assert.deepEqual(
      readdirSync(s.ledger).filter((name) => name.includes("reap")),
      [],
    );
  }
});

test("回收保护目录：新鲜的属于别的回收者，不动它；过期的（回收者已死）被回收", async (t) => {
  const s = lockSandbox(t);
  const path = lockPath(s);
  const guard = `${path}.reap`;
  writeFileSync(path, content("stale"));
  setMtimeAge(path, 20_000);

  mkdirSync(guard);
  const fresh = await withLock(path, async () => assert.fail("保护目录被别人持有，不应进入临界区"), { waitMs: 200 }).catch((error) => error);
  assert.match(String(fresh), /等锁/);
  assert.equal(existsSync(guard), true, "新鲜的回收保护目录不得被删除");

  // 回收者死在临界区：保护目录停留超过 2 秒，等待者应回收它并照常接管。
  setMtimeAge(guard, 3_000);
  let ran = 0;
  await withLock(path, async () => {
    ran += 1;
  });
  assert.equal(ran, 1);
  assert.equal(existsSync(guard), false);
  assert.deepEqual(
    readdirSync(s.ledger).filter((name) => name.includes("reap")),
    [],
  );
});

test("15 秒内的锁不会被回收：等到超时，锁原样保留", async (t) => {
  const s = lockSandbox(t);
  const path = lockPath(s);
  writeFileSync(path, content("fresh"));
  setMtimeAge(path, 10_000);
  const started = Date.now();
  await assert.rejects(withLock(path, async () => assert.fail("不应进入临界区"), { waitMs: 150 }), /等锁/);
  assert.ok(Date.now() - started >= 140);
  assert.equal(readFileSync(path, "utf8"), content("fresh"));
});

test("多个等待者串行进入临界区；令牌不匹配时不删别人的锁", async (t) => {
  const s = lockSandbox(t);
  const path = lockPath(s);
  let inside = 0;
  let peak = 0;
  const critical = async () => {
    inside += 1;
    peak = Math.max(peak, inside);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inside -= 1;
  };
  await Promise.all(Array.from({ length: 4 }, () => withLock(path, critical, { waitMs: 2_000 })));
  assert.equal(peak, 1);
  assert.equal(existsSync(path), false);

  // 临界区内锁被别人换掉（令牌不同）时，释放不能删掉它。
  await withLock(
    path,
    async () => {
      writeFileSync(path, content("someone-else"));
    },
    { waitMs: 500 },
  );
  assert.equal(readFileSync(path, "utf8"), content("someone-else"));
});

