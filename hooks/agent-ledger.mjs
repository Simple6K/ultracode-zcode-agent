#!/usr/bin/env node
// PostToolUse / PostToolUseFailure 台账（matcher: Agent）：按会话分键记账，只追加不改写。
// PostToolUse 记的是启动（async_launched → launched，否则 best_effort）；终态不由这里写，读方现查 metadata.json。
import { asObject, isTrue, runHook, text } from "./lib/hook-io.mjs";
import { ROW_TYPE, appendRow, readLedger, sessionFiles } from "./lib/ledger.mjs";
import { parseDeclaration } from "./lib/worktree.mjs";

const NAME = "agent-ledger.mjs";
const GATE_MARK = "[ultracode-gate]";
const MAX_ERROR = 300;

await runHook({
  name: NAME,
  events: ["PostToolUse", "PostToolUseFailure"],
  visible: true,
  async main({ input, event, sessionId, ledgerDir, cwd }) {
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

    if (event === "PostToolUse") {
      const response = asObject(input.toolResponse ?? input.tool_response);
      const row = {
        type: response.status === "async_launched" ? ROW_TYPE.launched : ROW_TYPE.best_effort,
        ...base,
        agentId: text(response.agentId) ?? null,
        agentType: text(response.agentType) ?? null,
        childSessionId: text(response.childSessionId) ?? null,
        outputFile: text(response.outputFile) ?? null,
        backgroundTaskId: text(response.backgroundTaskId) ?? null,
      };
      const declaration = parseDeclaration(toolInput.prompt);
      if (declaration) row.worktree = declaration;
      await appendRow(files.ledger, row);
      return 0;
    }

    const errorMessage = text(input.error) ?? "";
    const errorDetails = asObject(input.error_details);
    if (isTrue(input.isInterrupt) || isTrue(input.is_interrupt)) {
      await appendRow(files.ledger, { type: ROW_TYPE.cancelled, ...base });
      return 0;
    }
    if (errorMessage.includes(GATE_MARK)) {
      // 兜底：闸门被拒后宿主是否补跑 PostToolUseFailure 未证实，同一 toolCallId 只留一条 denied。
      const rows = await readLedger(files.ledger);
      const alreadyDenied = rows.some((row) => row.type === ROW_TYPE.denied && row.toolCallId === base.toolCallId);
      if (alreadyDenied) return 0;
      await appendRow(files.ledger, {
        type: ROW_TYPE.denied,
        ...base,
        error: errorMessage.slice(0, MAX_ERROR),
      });
      return 0;
    }
    await appendRow(files.ledger, {
      type: ROW_TYPE.launch_failed,
      ...base,
      errorType: text(errorDetails.type) ?? null,
      error: errorMessage.slice(0, MAX_ERROR),
    });
    return 0;
  },
});
