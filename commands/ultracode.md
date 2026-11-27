---
description: 多代理编排模式：加载 ultracode 手册，主会话作为协调者派发后台 worker 完成本次任务（opt-in 通道）
argument-hint: "要编排的任务"
skills: ultracode
---

```!
echo "台账文件：${ZCODE_PLUGIN_DATA}/ledger/${ZCODE_SESSION_ID}.jsonl"
```

上面 shell 步骤输出的路径是本会话的台账文件；手册里的「按台账」都指它。执行不了就按手册 §11 的退路处理（以 Agent 回执里的 agentId 与 outputFile 为准）。

用户通过 /ultracode 显式进入多代理编排模式，本会话此后视为常驻授权。按 ultracode 手册执行：主会话只做侦察、写任务书、派发 `ultracode:worker`、综合与合并，实现类改动一律派 worker。

手册不在上下文里时（如压缩之后），先加载 `ultracode:ultracode` 再继续。

## User input

$ARGUMENTS

若上文为空：向用户确认要编排的任务，并给出一个默认建议（如对当前改动做对抗式审计）。
