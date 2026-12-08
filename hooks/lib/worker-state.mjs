// 运行中判定（闸门与对账共用）：以 dirname(outputFile)/metadata.json 为准，纪元之前的 running 视为已死。
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { countOutstandingReserved, latestLaunched } from "./ledger.mjs";

// parked（ZCode 4.1.2 起）：worker 在等自己启动的后台任务，不占并发名额（用户裁决）；它回到 running 时才重新计入。
const STATUS = new Set(["running", "parked", "completed", "failed", "stopped"]);

/** 纪元文件内容是 ISO 时间；不存在或无法解析返回 null（没有纪元就不判死）。 */
export async function readEpoch(epochPath) {
  let raw;
  try {
    raw = await readFile(epochPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 返回 running / parked / completed / failed / stopped / missing / unknown / dead。
 * 宿主直接覆盖写 metadata.json、没有原子性，所以读到半截内容按 unknown 而不是报错。
 */
export async function readWorkerState(outputFile, epochMs) {
  const metadataPath = join(dirname(outputFile), "metadata.json");
  let raw;
  let mtimeMs;
  try {
    // 先读内容再取修改时间：宿主非原子覆盖写，这样 mtime 不会早于读到的内容。
    raw = await readFile(metadataPath, "utf8");
    mtimeMs = (await stat(metadataPath)).mtimeMs;
  } catch (error) {
    return error.code === "ENOENT" ? "missing" : "unknown";
  }
  let metadata;
  try {
    metadata = JSON.parse(raw);
  } catch {
    return "unknown";
  }
  const status = metadata?.status;
  if (typeof status !== "string" || !STATUS.has(status)) return "unknown";
  if (status === "running" && epochMs !== null && mtimeMs < epochMs) return "dead";
  return status;
}

/** 当前占用并发名额的数量：未了结的 reserved 行 + 仍为 running 的 launched 行。 */
export async function countActive(rows, epochPath) {
  const epochMs = await readEpoch(epochPath);
  let running = 0;
  for (const row of latestLaunched(rows)) {
    if ((await readWorkerState(row.outputFile, epochMs)) === "running") running += 1;
  }
  return { running, reserved: countOutstandingReserved(rows, Date.now()) };
}
