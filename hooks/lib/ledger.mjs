// 台账：按会话分键的 jsonl 追加日志。单行追加，读方丢弃损坏行与不认识的版本。
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";

export const LEDGER_VERSION = 1;

export const ROW_TYPE = Object.freeze({
  reserved: "reserved",
  launched: "launched",
  best_effort: "best_effort",
  denied: "denied",
  cancelled: "cancelled",
  launch_failed: "launch_failed",
  reconciled: "reconciled",
});

/** reserved 的后续行：出现即了结这次预留。 */
const FOLLOW_UP = new Set([
  ROW_TYPE.launched,
  ROW_TYPE.best_effort,
  ROW_TYPE.denied,
  ROW_TYPE.cancelled,
  ROW_TYPE.launch_failed,
]);

export const RESERVED_TTL_MS = 120_000;

export function sessionFiles(ledgerDir, sessionId) {
  return {
    ledger: join(ledgerDir, `${sessionId}.jsonl`),
    lock: join(ledgerDir, `${sessionId}.lock`),
    epoch: join(ledgerDir, `${sessionId}.epoch`),
  };
}

export function parseRows(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    if (row.v !== LEDGER_VERSION || typeof row.type !== "string") continue;
    if (!Object.values(ROW_TYPE).includes(row.type)) continue;
    rows.push(row);
  }
  return rows;
}

export async function readLedger(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return parseRows(text);
}

export async function appendRow(path, row) {
  await appendFile(path, `${JSON.stringify({ v: LEDGER_VERSION, ...row })}\n`, "utf8");
}

/** 尚未有后续行、且未超过 120 秒的 reserved 行数。ts 无法解析的行按损坏处理。 */
export function countOutstandingReserved(rows, now) {
  const settled = new Set(
    rows
      .filter((row) => FOLLOW_UP.has(row.type) && typeof row.toolCallId === "string")
      .map((row) => row.toolCallId),
  );
  let count = 0;
  for (const row of rows) {
    if (row.type !== ROW_TYPE.reserved || settled.has(row.toolCallId)) continue;
    const ts = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
    if (!Number.isFinite(ts) || now - ts > RESERVED_TTL_MS) continue;
    count += 1;
  }
  return count;
}

/** launched 行按 agentId 去重，后出现的覆盖先出现的；没有 outputFile 的无法判定，丢弃。 */
export function latestLaunched(rows) {
  const byAgent = new Map();
  for (const row of rows) {
    if (row.type !== ROW_TYPE.launched) continue;
    if (typeof row.agentId !== "string" || typeof row.outputFile !== "string") continue;
    byAgent.set(row.agentId, row);
  }
  return [...byAgent.values()];
}

/**
 * 控制文件的定位目录：取台账最早一行记的 cwd，没有行时回落到 hook 输入的 cwd。
 * 不直接用 hook 输入的 cwd：它是会话当前目录，Bash cd 之后会变，而控制文件属于会话所在项目。
 */
export function sessionCwd(rows, fallback) {
  for (const row of rows) {
    if (typeof row.cwd === "string" && row.cwd) return row.cwd;
  }
  return fallback;
}
