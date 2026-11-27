#!/usr/bin/env node
// SessionStart 纪元：记下本会话最近一次启动或恢复的时间，供运行中判定识别崩溃前留下的死 worker。
import { randomBytes } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { runHook, text } from "./lib/hook-io.mjs";
import { sessionFiles } from "./lib/ledger.mjs";

const NAME = "session-epoch.mjs";
const EPOCH_SOURCES = new Set(["startup", "resume"]);

await runHook({
  name: NAME,
  events: ["SessionStart"],
  visible: true,
  async main({ input, sessionId, ledgerDir }) {
    const source = text(input.source) ?? "";
    if (!EPOCH_SOURCES.has(source)) return 0;
    const target = sessionFiles(ledgerDir, sessionId).epoch;
    // 临时文件加原子改名：闸门可能正在读，不能让它读到半截时间。
    const temp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temp, `${new Date().toISOString()}\n`, "utf8");
    await rename(temp, target);
    return 0;
  },
});
