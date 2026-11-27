#!/usr/bin/env node
// PreToolUse 并发闸门（matcher: Agent）：按台账 reserved 行 + metadata.json 计数，持锁判定。
// 放行追加 reserved 行并退出 0；超限追加 denied 行、退出 2。自身失效一律退出 0 放行并向协调者提示。
import { resolveMaxParallel } from "./lib/control-files.mjs";
import { asObject, runHook, text } from "./lib/hook-io.mjs";
import { ROW_TYPE, appendRow, readLedger, sessionCwd, sessionFiles } from "./lib/ledger.mjs";
import { withLock } from "./lib/lock.mjs";
import { countActive } from "./lib/worker-state.mjs";

const NAME = "agent-concurrency-gate.mjs";

await runHook({
  name: NAME,
  events: ["PreToolUse"],
  visible: true,
  async main({ input, sessionId, ledgerDir, cwd }) {
    const files = sessionFiles(ledgerDir, sessionId);
    const toolInput = asObject(input.toolInput ?? input.tool_input);
    const base = {
      ts: new Date().toISOString(),
      sessionId,
      cwd,
      toolCallId: text(input.toolCallId, input.tool_use_id) ?? "",
      turnId: text(input.turnId) ?? null,
      description: text(toolInput.description)?.slice(0, 200) ?? "",
      subagent_type: text(toolInput.subagent_type) ?? null,
    };

    // 读台账、算运行数、写行必须在锁内完成，否则同批派发各自读到旧计数。
    return withLock(files.lock, async () => {
      const rows = await readLedger(files.ledger);
      const limit = await resolveMaxParallel({ projectDir: sessionCwd(rows, cwd) });
      const active = await countActive(rows, files.epoch);
      const running = active.running + active.reserved;
      if (running < limit.value) {
        await appendRow(files.ledger, { type: ROW_TYPE.reserved, ...base });
        return 0;
      }
      await appendRow(files.ledger, {
        type: ROW_TYPE.denied,
        ...base,
        running,
        limit: limit.value,
        limitSource: limit.source,
      });
      process.stderr.write(
        `[ultracode-gate] 已有 ${running} 个 worker 在跑（上限 ${limit.value}，取自 ${limit.source}）：` +
          "等完成通知或降低并发\n",
      );
      return 2;
    });
  },
});
