// 四个 hook 共用的外壳：读 stdin、校验会话标识、定位台账目录、fail-open 输出。
import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";

/** 预期内的失效（输入不合法、目录不可写、等锁超时），message 直接进入提示文字。 */
export class HookFailure extends Error {}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) throw new HookFailure("stdin 为空");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HookFailure("stdin 不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HookFailure("stdin 不是 JSON 对象");
  }
  return parsed;
}

/** 宿主同时给 camelCase 与 snake_case 别名；取第一个是字符串的。 */
export function text(...values) {
  for (const value of values) if (typeof value === "string") return value;
  return null;
}

export function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function isTrue(value) {
  return value === true || value === "true";
}

export function describeError(error) {
  if (error instanceof HookFailure) return error.message;
  if (error instanceof Error) return error.message || String(error);
  return String(error);
}

export function isValidSessionId(sessionId) {
  return typeof sessionId === "string" && SESSION_ID_RE.test(sessionId);
}

export async function createHookContext(input, sessionId) {
  if (!isValidSessionId(sessionId)) throw new HookFailure("stdin 缺少合法的 sessionId");
  const pluginData = process.env.ZCODE_PLUGIN_DATA;
  if (!pluginData) throw new HookFailure("环境变量 ZCODE_PLUGIN_DATA 缺席");
  const ledgerDir = join(pluginData, "ledger");
  try {
    await mkdir(ledgerDir, { recursive: true });
    await access(ledgerDir, constants.W_OK);
  } catch (error) {
    throw new HookFailure(`台账目录不可写（${ledgerDir}）：${describeError(error)}`);
  }
  const cwd = text(input.cwd, process.env.ZCODE_PROJECT_DIR) ?? process.cwd();
  return { input, sessionId, ledgerDir, cwd };
}

/**
 * fail-open 外壳：预期事件之外一律静默退出 0；自身异常退出 0，stderr 留一行带 sessionId 的日志。
 * visible 为真时另向 stdout 输出对模型可见的 additionalContext（Stop hook 没有稳定的可见通道，只留 stderr）。
 */
export async function runHook({ name, events, visible, main }) {
  let sessionId = process.env.ZCODE_SESSION_ID ?? "";
  let event = events[0];
  try {
    const input = await readStdinJson();
    sessionId = text(input.sessionId, input.session_id) ?? sessionId;
    event = text(input.hookEventName, input.hook_event_name) ?? "";
    if (!events.includes(event)) return;
    const context = await createHookContext(input, sessionId);
    context.event = event;
    const exitCode = await main(context);
    if (exitCode) process.exitCode = exitCode;
  } catch (error) {
    const reason = describeError(error);
    process.stderr.write(`[ultracode] ${name} sessionId=${sessionId || "-"} 未生效：${reason}\n`);
    if (visible) {
      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: events.includes(event) ? event : events[0],
            additionalContext: `[ultracode] ${name} 未生效：${reason}，请告知用户`,
          },
        })}\n`,
      );
    }
  }
}
