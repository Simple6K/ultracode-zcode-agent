// 闸门互斥用的文件锁：独占创建、限时等待、过期回收、按令牌释放。
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HookFailure } from "./hook-io.mjs";

export const LOCK_WAIT_MS = 2_000;
export const LOCK_POLL_MS = 50;
// 大于闸门自身的 10 秒超时：持有者早已被宿主杀掉，不会再释放。
export const LOCK_STALE_MS = 15_000;
const REAP_SUFFIX = ".reap";
// 回收者的临界区只有几次文件系统调用；保护目录停留这么久说明回收者已死。
const REAP_GUARD_STALE_MS = 2_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCode(error, code) {
  return error.code === code;
}

async function tryAcquire(lockPath, token) {
  let handle;
  try {
    handle = await open(lockPath, "wx");
  } catch (error) {
    if (isCode(error, "EEXIST")) return false;
    throw new HookFailure(`无法创建锁文件（${error.code ?? error.message}）`);
  }
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), token })}\n`, "utf8");
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
    throw new HookFailure(`无法写入锁文件（${error.code ?? error.message}）`);
  }
  await handle.close();
  return true;
}

/**
 * 取回收权：独占创建保护目录并独占创建其中的 owner 文件，两者都成功才算拿到。
 * 只用 mkdir 不够——保护目录被别人过期回收又重建后，原持有者晚到的写入会落进新持有者的目录。
 */
async function takeReapGuard(guard, token) {
  try {
    await mkdir(guard);
  } catch (error) {
    if (isCode(error, "EEXIST")) return false;
    throw error;
  }
  try {
    await writeFile(join(guard, "owner"), token, { encoding: "utf8", flag: "wx" });
  } catch {
    return false;
  }
  return true;
}

/** 只释放 owner 仍是自己的保护目录；被别人回收过就不动它。 */
async function releaseReapGuard(guard, token) {
  const owner = await readFile(join(guard, "owner"), "utf8").catch(() => null);
  if (owner !== token) return;
  await rm(guard, { recursive: true, force: true }).catch(() => {});
}

/** 回收者死在临界区里时，由等待者按「原子改名到唯一名字再删除」回收保护目录。 */
async function expireReapGuard(guard, token) {
  let info;
  try {
    info = await stat(guard);
  } catch (error) {
    if (isCode(error, "ENOENT")) return;
    throw error;
  }
  if (Date.now() - info.mtimeMs < REAP_GUARD_STALE_MS) return;
  const trash = `${guard}.old-${process.pid}-${token}`;
  try {
    await rename(guard, trash);
  } catch (error) {
    if (isCode(error, "ENOENT")) return;
    throw error;
  }
  await rm(trash, { recursive: true, force: true }).catch(() => {});
}

/** 锁不存在返回 null（已释放或已回收），否则返回它的年龄。 */
async function lockAge(lockPath) {
  try {
    return Date.now() - (await stat(lockPath)).mtimeMs;
  } catch (error) {
    if (isCode(error, "ENOENT")) return null;
    throw error;
  }
}

/**
 * 返回真表示锁已不在，调用方立刻重新竞争；假表示锁仍有效或回收权在别人手里，继续轮询。
 * 回收权必须独占：否则两个等待者各自 stat 到过期锁，后者会把前者刚拿到的新锁改名删走，两人同时进入临界区。
 */
async function reclaimIfStale(lockPath, staleMs, token) {
  const age = await lockAge(lockPath);
  if (age === null) return true;
  if (age < staleMs) return false;
  const guard = `${lockPath}${REAP_SUFFIX}`;
  if (!(await takeReapGuard(guard, token))) {
    await expireReapGuard(guard, token);
    return false;
  }
  try {
    // 拿到回收权之前，原持有者可能已释放、另一个等待者已重新创建：再确认一次。
    const current = await lockAge(lockPath);
    if (current === null) return true;
    if (current < staleMs) return false;
    const trash = `${lockPath}.reap-${process.pid}-${token}`;
    try {
      await rename(lockPath, trash);
    } catch (error) {
      if (isCode(error, "ENOENT")) return true;
      throw error;
    }
    await unlink(trash).catch(() => {});
    return true;
  } finally {
    await releaseReapGuard(guard, token);
  }
}

async function release(lockPath, token) {
  let content;
  try {
    content = await readFile(lockPath, "utf8");
  } catch {
    return;
  }
  try {
    if (JSON.parse(content).token !== token) return;
  } catch {
    return;
  }
  await unlink(lockPath).catch(() => {});
}

/** 等不到锁抛 HookFailure（等锁超时），由调用方 fail-open；任何情况下都不带着别人的锁返回。 */
export async function withLock(lockPath, critical, options = {}) {
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  const pollMs = options.pollMs ?? LOCK_POLL_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await tryAcquire(lockPath, token)) break;
    if (!(await reclaimIfStale(lockPath, staleMs, token))) {
      if (Date.now() >= deadline) throw new HookFailure("等锁超过 2 秒，未计数");
      await sleep(pollMs);
    }
  }
  try {
    return await critical();
  } finally {
    await release(lockPath, token);
  }
}
