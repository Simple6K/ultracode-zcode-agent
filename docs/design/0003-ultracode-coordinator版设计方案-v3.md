# 设计方案 0003：/ultracode on ZCode——coordinator 版（v3.0）

> 产出日期：2026-11-25，11-26、12-08 修订（12-08 依据桌面校准结论，见 §1.4 S12、S13 与 0004「C 系列结果」）。评审与审查：2026-11-25 三视角对抗评审（ccb 保真度 / ZCode 可行性 / 裁决与自洽性）26 条，修入 23 条；2026-11-26 架构审查（设计文档与宿主机制）7 项，全部处理，见 §1.4 S7–S9、§1.5、§1.6 与 §3.7。
> **supersedes**：`0001-ultracode-dwf引擎版设计方案.md`（v2.0）与 `0002-桌面实测与验收协议-v2.md`；本文是同名基线稿的完整替代。验收协议拆分至 `0004-桌面实测与验收协议-v3.md`（C 系列桌面校准 + V 系列功能验收）。
> 状态：v3.0 已发布到 main，自动化测试与独立验证通过；**0004 的 C 系列桌面校准已完成（2026-12-01 至 12-08，宿主 4.0.0 / 4.1.2 / 4.2.0），V 系列功能验收尚未做**。3.0.1 按校准结论修订手册与护栏（S12、S13）。需要回退时用标签 v2.0.0，步骤见 §6.2。
> 事实来源标注：【码】= ZCode 源码一手证据（v4.0.0，commit a4b44451）；【ccb】= claude-code 仓库（commit d2a2805b）；【待测】= 源码或设计文档推断，未在桌面实测。
> 路径缩写：**ZP** = `apps/zcode-cli/packages/`；**ZD** = `apps/zcode-cli/docs/design/v2/tool/07-subagent.md`；**ZR** = `apps/zcode-cli/docs/design/v2/rewind-compact.md`；**C** = claude-code 仓库根；**U** = 插件仓库根。
> 裁决 D1–D5 见 §1.3；矩阵行号 A1…D8 是能力编号，与裁决编号无关。

---

## 0. 结论摘要

v3.0 把 /ultracode 的编排控制流从 dwf 脚本搬回主会话对话，主干对齐 ccb 的 coordinator 模式【ccb】`src/coordinator/coordinatorMode.ts:111-368`：

- **主会话是协调者**：内联侦察、写任务书、派发后台 worker、读完成通知、综合、合并；只在用户要求或任务有歧义时先确认（S12）。无脚本、无编译、无确认窗。
- **worker 是插件定义的后台 Agent 子代理 `ultracode:worker`**：每次调用立即返回 `async_launched`，完成通知事件驱动，失败带部分报告，可用 SendMessage 续接【码】ZP`core/src/runtime/helpers/tool-allowlist.ts:147`；`contracts/src/tools/agent.ts:65-76`；ZD:94。
- **同一时刻有两个以上写 worker 在跑才建 worktree**（D2 原文语义）：各自用 Bash 建 worktree、各自分支提交，主会话合并前逐个 diff 交用户裁决；创建失败即停，不退回主目录。
- **三个 hook 护栏只作用于主会话**：并发闸门、台账、收尾对账；另有一个会话启动 hook 记纪元，用来识别崩溃前的死 worker。worker 会话内没有插件 hook，worktree 协议在 worker 侧只能靠 worker 定义约束【码】ZP`core/src/runtime/methods/subagent.ts:309-376`；`bootstrap/src/app/runtime-config.ts:228-253`。
- **dwf 路径彻底删除**，旧设计文档只标 superseded。

对齐结果：矩阵 54 项能力中，对齐 17、等价替代 20、降级 10、不做 7（§2）。与 v2.0 相比消失的能力：现场写脚本、提交前确认窗、技能门、确定性恢复、SaveWorkflow / 留白 / 进度面板；其中恢复、留白、提交裁决改由对话承担。最大的三个缺口见 §6.1：隔离是纪律级、worker 回合上限未证实、手册随压缩流失。

## 1. 背景与裁决

### 1.1 为什么重做

v2.0 的两个痛点在引擎侧无解：每次 CreateWorkflow / AmendWorkflow / FillWorkflowHole 同步跑一次完整 `ts.Program`（沿用 0001 §1.1 的记录）；确认窗由 `alwaysAsk: true` 弹出，PreToolUse 的 allow 不能越过它【码】ZP`core/src/tool/executor/hook-flow.ts:203-210`。v2.0 手册 172 行里约 120 行是 dwf 脚本写法（U`skills/ultracode/SKILL.md:15-158`）；v3.0 只留下与引擎无关的判断层。

### 1.2 ZCode v4.0.0 提供的基础

| 能力 | 事实 | 证据 |
|---|---|---|
| worker 缺省后台 | 每次 Agent 调用返回 `async_launched`，含 agentId / childSessionId / outputFile / backgroundTaskId | 【码】ZP`core/src/runtime/helpers/tool-allowlist.ts:147`；`contracts/src/tools/agent.ts:65-76` |
| Agent 输入面 | 只有 description / prompt / subagent_type；无 cwd / isolation / model / schema | 【码】ZP`contracts/src/tools/agent.ts:20-29` |
| 完成通知 | `<task-notification>`：completed 带全文与 usage，failed 带部分报告，killed 不带 `<result>`；整条超 120000 字符截断；无 worktree 段 | 【码】ZD:90-97；ZP`core/src/runtime-task/notification.ts:18` |
| 运行态真相源 | `dirname(outputFile)/metadata.json` 的 status（running / completed / failed / stopped）；输出根在系统临时目录 | 【码】ZP`core/src/subagent/runner.ts:2577-2600` |
| 续接、插话、等待、停止 | SendMessage 冷恢复按 outputFile 找回，`to` 只收 agentId，成功只表示已接受；主会话没有 TaskOutput（宿主 4.1.2 起，S13）；TaskStop 可停已后台的 Agent（C-1 实测填 agentId） | 【码】ZP`core/src/subagent/runner.ts:1448-1522`；ZD:685,693-709,715-716；ZP`core/src/tool/handlers/task-stop.ts` |
| worker 上行通道 | RespondToCoordinator 进父会话模型历史、用户不可见；AskUserQuestion 经父会话端口路由到当前对话（上报链路 C-9 已实测；worker 主动提问未出现，未测） | 【码】ZP`core/src/tool/handlers/respond-to-coordinator.ts:14,58-65`；ZD:721-726；ZP`core/src/runtime/helpers/child-client-ports.ts:1-14,42-59` |
| worker 工具面 | 结构性剔除 Agent / Task 派生工具、EnterPlanMode / ExitPlanMode；可用 Skill 与父会话 MCP | 【码】ZP`core/src/subagent/tool-policy.ts:7-31`；`core/src/runtime/methods/subagent.ts:686-698,721-728` |
| 运行期信号 | 无进展：15 分钟首报，之后间隔加倍，上限 4 小时，只报告不停止。压缩后补回运行中与结束不到 30 秒的 agent，带「不要重复派发」，不带输出路径。重启后：被进程退出打断的后台 Agent 以 status=failed 通知送达，正常关闭写 stopped | 【码】ZP`core/src/subagent/background-stall.ts:1-24`；ZR:149-153；ZD:89（桌面表现未测，C-15）；ZP`core/src/runtime/methods/background-notifications.ts:375-380,439-479` |
| 插件 agent 与 hook | 调用名 `<插件名>:<名字>`，默认目录 `agents/`，权限只能收紧；hook 只有 7 个事件，合并后恒为 enabled；PreToolUse 退出码 2 即 deny；hook 配置的 onError 缺省 allow、可省略 | 【码】ZP`bootstrap/src/subagents.ts:133-237`；`adapters/src/plugins/plugin-components.ts:47-51`；`contracts/src/hooks/index.ts:7-15,30-33`；`core/src/hooks/configured-runner-callback.ts:128-130` |
| hook stdin 字段 | PreToolUse / PostToolUse / PostToolUseFailure 均含 toolCallId / toolInput / sessionId / cwd / turnId，**均不含 agentName**；Stop 含 agentName（主会话取值未核实） | 【码】ZP`core/src/tool/executor/hook-flow.ts:28-42,137-188`；`core/src/runtime/methods/hooks.ts:99-115` |
| Stop 与 worktree | Stop 在无工具调用的模型步结束触发，block 须带非空 reason，每回合最多 3 次；worktree 只有界面入口，`remove --force` 受守卫 | 【码】ZP`core/src/runtime/methods/turn-stop.ts:169-235`；`core/src/hooks/output.ts:37-46`；`docs/git/worktree.md:40`；`core/src/tool/handlers/guarded/git.ts:73-84` |

### 1.3 裁决记录（用户已裁决，本稿只做忠实落地）

| # | 决策 | 落地位置 |
|---|---|---|
| D1 | 主干按 ccb coordinator 模式；无脚本、无编译、无确认窗 | 手册全篇、`agents/worker.md` |
| D2 | 并行写才建 worktree：多个写 worker 同时跑时各自建、各自分支提交；单个写 worker 或按文件集串行时不建 | 手册 §派发与并发、§worktree 协议；worker 定义 |
| D3 | 技能手册承载协调者提示词 + 插件 agent 定义专用 worker | `skills/ultracode/SKILL.md`、`agents/worker.md` |
| D4 | dwf 路径彻底删除；旧设计文档只标 superseded 不删 | §4 |
| D5 | hook 护栏三件全要：并发闸门、台账（补 PostToolUseFailure）、收尾对账（Stop hook） | `hooks/*.mjs`，§3.7 |
| — | 不纳入：extension 面板、session-control 路线、token budget。嵌套被引擎结构性禁止，双方接受；交互确认的最小集合见 S12 | §1.4 S12 |

### 1.4 补充裁决（用户 2026-11-25 至 12-08 裁决）

「工作目录」指协调者会话所在的项目目录，不是插件仓库。

| # | 事项 | 裁决 | 落地位置 |
|---|---|---|---|
| S1 | agent 类型 | 只提供一个 `ultracode:worker`（全工具面）。只读与验证的区分靠任务书约束；实测中出现调研 worker 误改文件，或确需按角色配模型时再拆只读类型 | `agents/worker.md` |
| S2 | worktree 位置 | `<工作目录>/.zcode/u-worktrees/wt-<id>`，与 ZCode 自己的项目级目录同处；不另设 `~/.ultracode/` | §3.2、§3.6 |
| S3 | git 状态 | 该目录会显示为未跟踪文件：协调者首次在某项目建 worktree 前，把它写进该项目的 `.gitignore`（会改动受版本控制的文件；确认方式见 S12） | 手册 §worktree 协议、§3.6 |
| S4 | 台账与控制文件 | 台账按会话放 `${ZCODE_PLUGIN_DATA}/ledger/`；并发上限与暂缓清单放 `<工作目录>/.zcode/`，与 worktree 同处。项目里不再有 `.ultracode/` | §3.2、§3.7 |
| S5 | README「方式二：直接复制」 | 删除。回滚时的复制安装命令取自 `v2.0.0` 标签内的旧 README | §4.2、§6.2 |
| S6 | 并发上限的全局层 | 全局是缺省值，项目可覆盖：取第一个存在且合法的值，顺序为 `<工作目录>/.zcode/u-max-parallel.txt` → `~/.zcode/u-max-parallel.txt` → 内置缺省 8。多个会话仍各自计数，不设跨会话总上限。暂缓清单只有项目一级 | §3.2、§3.7 |
| S7 | 闸门的并发竞态 | 加文件锁：同批并发派发时，闸门在锁内完成读台账、计数、写行；等锁有上限，过期锁用原子改名回收。备选的「预留改成原子创建文件」更简单、不需要锁，用户选了判定精确的做法 | §3.7 H1 |
| S8 | 崩溃后的死 worker | 增加第四个 hook：SessionStart 记纪元；早于纪元且仍显示运行中的 worker 视为已死 | §3.7 H0、H4 |
| S9 | 架构审查的其余五项 | 全部采纳：护栏失效对协调者可见、坏文件按未知处理、对账 hook 的路径边界校验、台账行类型表与版本号、量化约束与决策代价与宿主契约三张清单 | §1.5、§1.6、§3.7；宿主契约表在 0004 |
| S10 | 收尾对账的退出条件 | 只看真正在跑的 worker，不再把「120 秒内的 reserved 行」当作还有 worker 在启动。派发被权限弹窗拒绝时宿主不触发失败事件，reserved 行会留成孤儿，原条件会让对账在此后 120 秒内每次静默跳过。正在启动的 worker 不受影响，reserved 行不带 worktree 声明 | §3.7 H3 |
| S11 | reconciled 行由谁写 | 保持现状：对账观察到合并证据时自动写；没有证据的情况（压缩合并、疑似回退主目录、拒绝合并后删分支）由用户确认后写进暂缓清单。不为协调者增加写台账的路径 | §3.6、§3.7 H3 |
| S12 | 交互确认的最小集合（2026-12-07） | 明确任务不逐次对齐方案，并行写按规则直接建 worktree；只有用户点名要先讨论，或任务有歧义、缺关键信息、改动不可逆时才先问。写 `.gitignore` 改为派发时声明一句、不单独问。合并仍由用户裁决，但多个 worktree 攒成一次问，每个选项一句话 | 手册 §3、§7 |
| S13 | 校准补充（2026-12-08） | worker 状态 `parked`（等后台任务，宿主 4.1.2 起）明确识别、不占并发名额；该分支改动小（新增与删除行合计不超过 10；有分支看 `git diff --stat <base>..<branch>`，没有分支看工作区 diff）且实现 worker 自测通过的，合并前不另派验证 worker；worker 遇指代不明先问而不穷举，探查限于工作目录；手册不再依赖 TaskOutput（宿主 4.1.2 起主会话不提供） | 手册、§3.5、§3.7 H0 |

### 1.5 量化约束与假设

| 约束 | 值 | 依据 |
|---|---|---|
| 单任务并行规模 | 缺省 3–4；预计超过 12 个 worker 先向用户报价 | 每份报告全文进主会话（C 组 C4） |
| 并发硬上限 | 闸门缺省 8；同批派发时宿主每组最多并发 10 个调用 | 闸门缺省值；【码】ZP`core/src/tool/executor/impl.ts:106` |
| 回流体量 | worker 最终报告不超过 30 行；完成通知单条不超过 120000 字符 | 【码】ZP`core/src/runtime-task/notification.ts:18` |
| 主会话上下文占用 | 每次派发回执约 0.3 KB，每份报告约 1.5 KB，12 个 worker 一轮约 20–30 KB（估算） | 量级估算：远小于上下文窗口，瓶颈是协调者的综合质量而不是容量（推断） |
| 时限 | 预留 120 秒过期；hook 超时 10 秒（对账 20 秒）；等锁最多 2 秒；无进展 15 分钟首报、最长 4 小时 | 【码】ZP`core/src/subagent/background-stall.ts:1-24` |
| 手册体量 | 正文目标 350 行以内（v3.0 实测 356 行，超出部分来自评审要求的补充）；description 与 when_to_use 合计不超过 250 字符 | 【码】ZP`core/src/context/sections/skills.ts:8,34-46` |
| 台账一致性 | 最终一致的追加日志：单行追加，读方丢弃损坏行 | §3.7 H0 |
| 运行态一致性 | 弱一致读：以 `metadata.json` 为准；宿主非原子写，崩溃后停在 running；4.1.2 起另有 parked（等后台任务） | 【码】ZP`core/src/subagent/runner.ts:2626-2629,2939` |
| 护栏可用性 | 四个 hook 全部 fail-open，护栏失效不阻塞编排，失效时向协调者提示 | §3.7 H0 |

显式砍掉的语义：强一致的运行态、跨会话的并发总上限、确定性的恢复重放、机制级的 worker 隔离。替代做法见 §6.1。

### 1.6 决策的下游代价

| 决策 | 收益 | 下游代价 |
|---|---|---|
| D1 主干用 coordinator 模式 | 无脚本、无编译、无确认窗 | 没有确定性恢复与逐节点缓存；控制流靠模型遵循手册；手册随压缩流失 |
| D2 并行写才建 worktree | 隔离范围最小 | 每次并行写都要建目录、装依赖、逐个合并 |
| D3 手册承载提示词；S1 单一 agent 类型 | 组件最少，维护面小 | 无法替换系统提示词，无法收窄协调者工具面；调研 worker 能改文件；不能按角色配模型 |
| D4 删除 dwf 路径 | 只留一条路径 | 大规模确定性扇出与零重算恢复不可用，需要时回到 2.0.0 |
| D5 三件护栏；S8 纪元 hook | 机制兜底 | 闸门对所有会话生效；hook 解析宿主内部格式，升级后可能失效；多一个要维护和验收的 hook |
| S7 闸门用文件锁 | 同批派发时判定精确 | 多一套锁生命周期（等待、过期回收、释放）；锁自身出错时闸门失效 |
| S2、S3 worktree 放项目 `.zcode/` 下并写进 `.gitignore` | 与 ZCode 惯例一致，git 状态干净 | 改动受版本控制的文件，派发时声明一句（S12）；搜索可能扫到副本；`git clean -fdx` 会删掉整个目录 |
| S4、S6 台账进插件数据目录；上限分三层 | 不污染 diff，一处设置全局生效 | 路径不直观，目录不可写要回落；多一层读取与非法值回落规则；卸载后有残留 |
| S5 删除直接复制安装 | 不留半成品安装路径 | 回滚时要到标签里的旧 README 取命令 |

## 2. 功能对齐总表

由对齐矩阵导出，共 54 项。处置四类：**对齐**（行为一致）、**等价替代**（换载体，行为一致）、**降级**（能力变弱，如实写明）、**不做**（无对应物）。细节展开见 §3 对应小节。

### 2.1 A 组：协调者本体（8 项）

| # | 能力 | ccb 基线 | ZCode v4 现状 | 处置 | v3.0 做法 | 证据 |
|---|---|---|---|---|---|---|
| A1 | 模式启用、切换、会话恢复 | feature 开关 + 环境变量，`/coordinator` 即时切换；模式写入会话元数据，恢复时自动匹配 | 无模式概念；skill 正文经 Skill 工具进入上下文，压缩后可能丢失 | 等价替代 | `commands/ultracode.md` 保留显式入口，`skills: ultracode` 保持内联写法（列表写法解析成空数组）。手册 §门控 沿用 v2.0：敲 /ultracode、消息含 ultracode、原话要求多代理编排才进入，开启后视为本会话常驻授权。无持久化模式：手册 §恢复 写明「处于编排中途但看不到手册时，先重新加载 `ultracode:ultracode` 再继续」 | 【ccb】`src/coordinator/coordinatorMode.ts:36-78`；`src/utils/sessionRestore.ts:429-434,528`；U`skills/ultracode/SKILL.md:11-13`；【码】ZP`adapters/src/commands/index.ts:222,358-366` |
| A2 | 协调者工具面收窄 | 只保留 Agent / SendMessage / TaskStop / SyntheticOutput 及 PR 订阅类 MCP 工具 | 无按模式过滤主会话工具的插件机制 | 不做 | 改为纪律。插件拿不到「本会话已开启编排」的信号，拦 Bash 会误伤；ZCode 没有合并原语，逐个 diff、合并、清理必须由主会话用 Bash 完成。手册 §协调者职责：主会话只做侦察（Grep / Glob / Read）、综合与写任务书、git diff / 合并 / 清理、向用户汇报；实现类改动一律派 worker | 【ccb】`src/constants/tools.ts:124-131`；`src/utils/toolPool.ts:35-41` |
| A3 | 协调者系统提示词整体替换 | `getCoordinatorSystemPrompt()` 完全替代默认系统提示 | 插件无法替换系统提示词 | 等价替代 | 手册承载（D3），章节见 §3.4。description + when_to_use 控制在 250 字符内（列表行超长被截断）。差异：手册是工具结果，会随压缩流失（A1） | 【ccb】`src/utils/systemPrompt.ts:62-76`；【码】ZP`core/src/context/sections/skills.ts:7-8,34-46` |
| A4 | 注入 worker 可用工具清单 | userContext 注入「Workers spawned via the Agent tool have access to these tools: …」及 MCP 服务器名 | 无注入点；可用 subagent_type 目录由引擎写在 system-reminder 里 | 等价替代 | 手册 §worker 能力 静态列出：Read / Edit / Write / Grep / Glob / Bash / Skill / AskUserQuestion / RespondToCoordinator / 父会话已连接的 MCP；没有 Agent、EnterPlanMode、ExitPlanMode、TaskOutput、TaskStop。附「工具面随 ZCode 版本变化，以 Agent 工具目录为准」 | 【ccb】`src/coordinator/coordinatorMode.ts:88-102`；【码】ZP`core/src/tool/handlers/agent.ts:106-108` |
| A5 | scratchpad（跨 worker 共享的免确认目录） | 门开时注入 `/tmp/claude-{uid}/…/scratchpad`，读写免权限提示，通用跨 worker 持久知识；默认不开 | 无 | 降级 | 不设机制。只有需要跨 worker 汇总的大范围扫查才由主会话先建 `${TMPDIR:-/tmp}/ultracode/<会话标识>/scratch/`，路径写进任务书，worker 写 `scratch/<worker-slug>.json`，报告只给结论与路径；会话内有效。差异：无免权限提示保证（需确认模式下写 scratch 会产生确认，派发前告知）；用途收窄为汇总类中间结果 | 【ccb】`src/coordinator/coordinatorMode.ts:19-27,104-106`；U`docs/设计方案-ultracode-Agent引擎版.md:284` |
| A6 | Agent 的 model 参数（协调者模式下被忽略） | model 参数被强制忽略 | Agent 输入没有 model；用户可按 agent 在设置里覆盖模型 | 对齐 | `agents/worker.md` 不写 model，worker 继承主会话模型；手册不出现按任务选模型的指引 | 【ccb】`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:341`；【码】ZP`bootstrap/src/subagents.ts:254-288` |
| A7 | 协调者调 Skill 只得摘要并委派给 worker | 只收到名称 / 描述 / 授权工具，被指示把「Use the /xxx skill」写进 worker 提示词 | 主会话调 Skill 得到全文；worker 也有 Skill，可见父会话全部技能 | 等价替代 | 纪律级：实现类技能由 worker 执行，任务书写「先加载技能 X 再做」。worker 定义加优先级规则：任务书优先于技能里的通用建议；技能要求回退到当前目录继续时，若任务书指定了 worktree，以任务书为准 | 【ccb】`src/utils/processUserInput/processSlashCommand.tsx:1093-1125`；【码】ZP`core/src/runtime/methods/subagent.ts:242-246,902-978`；`superpowers-plugin/skills/using-git-worktrees/SKILL.md:112` |
| A8 | 与协调者互斥的相邻能力（fork、Workflow、Team、proactive、PR 订阅） | coordinator 模式下 `/fork` 被禁、Workflow 与 Team 不在白名单 | Agent 没有 fork；dwf 按 D4 删除 | 不做 | 不设对应物。手册、命令、README、plugin.json、marketplace.json 中全部 dwf / workflow 绑定内容删除（§4） | 【ccb】`src/constants/tools.ts:52-53,124-131`；U`README.md:30-36`；U`marketplace.json:9`；U`.zcode-plugin/plugin.json:4,14` |

### 2.2 B 组：worker 与隔离（32 项）

| # | 能力 | ccb 基线 | ZCode v4 现状 | 处置 | v3.0 做法 | 证据 |
|---|---|---|---|---|---|---|
| B1 | worker 一律后台并立即返回 | coordinator 模式下 Agent 一律 async；派发后协调者简述并结束回合，禁止编造结果；不重复在跑 worker 的工作、agentId 不向用户提及 | 缺省总在后台，返回 `async_launched` | 对齐 | 手册 §派发：一条消息里发多个 Agent 调用即并行；description 用用户的语言；派发后只说明「派了什么、在等什么」即结束回合；不碰在跑 worker 被分配的文件与主题（自己要看只读）；向用户提 worker 用 description，不展示 agentId（它只用于 SendMessage / TaskStop） | 【ccb】`src/coordinator/coordinatorMode.ts:135-140,166-190`；`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:1528-1532`；【码】ZP`contracts/src/tools/agent.ts:65-76` |
| B2 | 前台 worker、手动转后台、120s 自动转后台 | `run_in_background:false` 可前台，可手动或自动转后台 | 缺省后台；开关关闭时才有前台路径 | 不做 | 只用后台路径；需要等待时结束回合等完成通知（S13） | 【ccb】`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:122-132` |
| B3 | 专用 worker 类型 | 内置 agent 只剩 worker；省略类型会报类型不存在 | 插件 agent 调用名为 `ultracode:worker` | 对齐 | 新增 `agents/worker.md`。手册规定每次派发必须写 `subagent_type: ultracode:worker`。类型名写错时 Agent 调用直接报错，台账记 launch_failed，协调者更正后重派 | 【ccb】`src/coordinator/workerAgent.ts:65-67`；【码】ZP`bootstrap/src/subagents.ts:133-185,215-237` |
| B4 | worker 系统提示词 | 完整做完不镀金、主动用工具、实现后跑测试、出错先自查自修、不主动建文档 | agent 正文即子代理系统提示词，并继承 AGENTS.md | 对齐 | §3.5 草案逐条搬入，并追加：最终文本即返回值、worktree 协议（create / enter）、RespondToCoordinator 用法、技能优先级、真正阻塞才提问、没有嵌套 | 【ccb】`src/coordinator/workerAgent.ts:48-58`；【码】ZP`core/src/runtime/methods/subagent.ts:140-186` |
| B5 | worker 工具面（减法） | 剔除 Agent / TaskOutput / TaskStop / AskUserQuestion / ExitPlanMode / SendMessage | 引擎固定；额外带 RespondToCoordinator 与 AskUserQuestion | 等价替代 | `worker.md` 不写 tools / disallowedTools。差异写进手册：多了两条上行通道；少了 EnterWorktree / ExitWorktree，worktree 全靠 Bash | 【ccb】`src/constants/tools.ts:44-56,71-88`；【码】ZP`core/src/runtime/helpers/runtime-tools.ts:69-70` |
| B6 | worker 不许向用户提问 | 后台 worker 没有 AskUserQuestion | 提问经父会话端口路由到当前对话 UI（校准中 worker 未提问，此路径未测） | 不做 | 保留 ZCode 行为，契合讨论式控制。worker 遇指代无法唯一确定时先问而不穷举，能自己查清的不问（S13） | 【ccb】`src/constants/tools.ts:107-116`；【码】ZP`core/src/runtime/helpers/child-client-ports.ts:42-59` |
| B7 | worker 权限模式 | 按 agent 定义重组工具池；未声明默认 acceptEdits | 插件 profile 只能收紧；省略时继承父会话模式 | 等价替代 | `worker.md` 不写 permissionMode。worker 的权限确认会出现在主对话里；需确认模式下并行 worker 的确认同时挂起、等用户逐个处理（C-13 已实测）；手册要求派发前提醒一句 | 【ccb】`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:717-726`；【码】ZP`bootstrap/src/subagents.ts:187-230` |
| B8 | 派发自动放行、可用规则限制类型 | Agent 工具 behavior:'allow'，可用 `Agent(type)` 规则限制 | 是否需确认取决于主会话模式；插件 hook 不设逐插件信任 | 等价替代 | 不用 PermissionRequest hook 代答，派发确认交给用户；类型限制由手册纪律承担 | 【ccb】`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:1475-1489`；【码】ZP`core/src/tool/executor/hook-flow.ts:203-210` |
| B9 | 嵌套禁止 | Agent 在所有子代理禁用集里 | 结构性剔除派生工具 | 对齐 | 无需额外处理。worker 做不完时用 RespondToCoordinator 说明并给出可拆分方案，由协调者拆分后另派 | 【ccb】`src/constants/tools.ts:49-50`；【码】ZP`core/src/runtime/methods/subagent.ts:686-698` |
| B10 | worker 回合上限 | coordinator 代码不含回合上限 | frontmatter 的 maxTurns 被解析并传入子 runtime 配置（`request.maxTurns ?? config.subagents.maxTurns ?? 4`），但已读源码中未见任何代码读取该配置终止回合，缺省 4 同样未证实生效；后台启动路径是否经过 runner 传参点未证实 | 降级 | `worker.md` 显式声明 maxTurns（50 占位）。C-2 三档实测（被缺省 4 截断 / 按声明截断 / 完全不截断）后定；被截断则拆小任务并用 SendMessage 续接 | 【码】ZP`core/src/runtime/methods/subagent.ts:345`；`core/src/subagent/runner.ts:1601-1647,1632`；`core/tests/subagent-profile.test.ts:92,108` |
| B11 | 并发纪律 | 只读随意并行；写按文件集一次一个；验证可与实现并行（不同文件区）；不派琐事、不用 worker 盯 worker | 无引擎级约束；闸门只封顶总数 | 对齐 | 手册原样照搬。同一文件集的写 worker 串行；多个写 worker 同时跑则各自 worktree（§3.6）；只读验证可与 worktree 内的实现并行，限制是验证某个分支必须进入该 worktree（enter 块） | 【ccb】`src/coordinator/coordinatorMode.ts:136-137,204-218` |
| B12 | 阶段模型：研究 → 综合 → 实现 → 验证 | 四阶段表；验证是证明能跑，独立验证 | 纯手册 | 对齐 | 手册逐条照搬；实现 worker 自测是第一层 QA，独立验证 worker 是第二层；合并前的验证经 enter 块进该 worktree 做（§3.6 合并征询） | 【ccb】`src/coordinator/coordinatorMode.ts:198-227,308-335` |
| B13 | 任务书规范 | 自包含、目的声明、续接/新起判断表、3 好 4 坏例 | 纯手册 | 对齐 | 全部搬入，改三处：实现类「有 worktree 在分支上提交并报哈希；没有则不提交」；补 RespondToCoordinator 上报约定；每条通知到达即汇报 | 【ccb】`src/coordinator/coordinatorMode.ts:251-335` |
| B14 | 续接已完成 worker | SendMessage(to=agentId)，worker 保留上一轮全部上下文，且自动回到原 worktree（resume 走 cwd 覆盖） | 可向已结束的子代理发消息，按 outputFile 冷恢复；不自动回到 worktree，续接不自动回到 worktree，靠 enter 声明块（C-14 实测续接成功；进入 worktree 的行为待 V-19） | 降级 | `to` 填 agentId。续接带 worktree 的 worker 时消息开头重申 **enter** 声明块，由块保证回到原目录（§3.6）。输出目录不在时报找不到可恢复的 agent，协调者新起并补齐上下文 | 【ccb】`packages/builtin-tools/src/tools/AgentTool/resumeAgent.ts:81-97,228-229`；【码】ZP`core/src/subagent/runner.ts:1448-1522,2577-2579`；ZD:693-709 |
| B15 | 运行中 steer | ccb 对「改需求 / 方向错了」的处方是先 TaskStop 再 SendMessage 发纠正指令；排队到下一工具轮边界，不打断当前工具 | running child 在 round 边界收到带「Message from coordinator:」标识的输入 | 等价替代 | 判断规则（有意偏离 ccb，理由：steer 不打断当前工具轮）：改需求只是调整方向、不影响已完成工作时先 SendMessage，回执只表示已排队；新需求使当前工作作废、或 worker 正在往错误方向做大改动时，按 ccb 先 TaskStop 再 SendMessage 续接 | 【ccb】`packages/builtin-tools/src/tools/SendMessageTool/SendMessageTool.ts:918-929`；`src/coordinator/coordinatorMode.ts:237,239-249`；ZD:709,715-716 |
| B16 | 停止 worker | 只接受 running；被停的 worker 可续接；通知带部分报告 | TaskStop 可停已后台的 local_agent；killed 通知不带 `<result>` | 对齐 | `task_id` 填 agentId（C-1 实测：backgroundTaskId 与 agentId 同值，填 agentId 可停）。停后可续接。保留 v2.0 规则：用户自己停掉的 worker 不自行重派，先问用户 | 【ccb】`src/coordinator/coordinatorMode.ts:235-249`；ZD:92,94,168,651；【码】ZP`core/src/tool/handlers/task-stop.ts:15-16,31,50-56`；U`skills/ultracode/SKILL.md:158` |
| B17 | worker 向协调者中途上报 / v2.0 escalation | ccb worker 只有最终文本；v2.0 每 ask 上限 3 次、无超时 | 每个 worker 自带 RespondToCoordinator，用户不可见 | 对齐 | 需要用户裁决的问题用 AskUserQuestion；RespondToCoordinator 只用于「任务书前提不成立、继续做会浪费工作」的提前预警。手册：这是内部信号，不道谢；影响用户的要转述 | 【码】ZP`core/src/tool/handlers/respond-to-coordinator.ts:14,58-65`；ZD:713-726；U`skills/ultracode/SKILL.md:147` |
| B18 | 完成通知格式与字段 | task-id / status / summary / result / usage / worktree | 带报告全文，无 worktree 段 | 等价替代 | 手册按 ZCode 格式写：通知是内部信号、task-id 即 agentId、status 三种终态加 parked（非终态）。worktree 信息从台账的任务书声明取。超长报告被静默截断，所以 worker 报告要短 | 【ccb】`src/tasks/LocalAgentTask/LocalAgentTask.tsx:242-318`；ZD:90-97 |
| B19 | 通知投递时机与防重 | priority 'later'；notified 标志原子防重 | 空闲开新回合、正忙轮内插入；按 task-id 对最近一次运行去重 | 对齐 | 无需处理。多个 worker 同时完成各来一条，每条到达即处理 | 【ccb】`src/utils/messageQueueManager.ts:138-147`；ZD:90-97,235 |
| B20 | 后台无进展提醒 | 只证实压缩后的 task_status 附件 | 引擎内置：15 分钟首报，间隔加倍，上限 4 小时 | 对齐 | 手册 §停止：按证据判断，仍在合理运行就继续等，有具体证据卡住才 TaskStop，停后可续接 | 【码】ZP`core/src/subagent/background-stall.ts:1-24`；【ccb】`src/utils/messages.ts:4382-4415` |
| B21 | 压缩后「后台 worker 仍在运行」提醒 | 压缩后重新注入运行中 agent 的进度摘要 | 设计文档写明压缩后注入 task_status，带「不要重复派发」 | 对齐 | 引擎已提供，但不带输出路径与 worktree 声明。手册 §11 补一句保险：派发前先读台账里 agentId 的运行态文件 | ZR:149-153；ZD:89 |
| B22 | 整批停止、ESC 不杀后台 worker | 后台 agent 用独立 AbortController，主线程 ESC 不杀 | 正常关闭时统一停止；回合被中断不连带停止后台 worker（C-12 已实测） | 等价替代 | 用户要求全部停下时，按台账逐个确认仍在跑的 agentId，逐个 TaskStop，报已停清单；未合并的 worktree 原样保留并说明 | 【ccb】`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:836-841`；【码】ZP`core/src/subagent/runner.ts:2540-2567` |
| B23 | 单个 agent 失败自动重试一次 | Workflow 引擎重试一次；coordinator 模式无自动重试 | 无自动重试 | 降级 | 纪律级：失败首选 SendMessage 续接原 worker 纠正一次；再失败换思路或报用户；启动失败更正后重派一次。失败项必须进汇报的「失败」栏 | 【ccb】`packages/workflow-engine/src/engine/hooks.ts:106-111`；`src/coordinator/coordinatorMode.ts:229-233` |
| B24 | 重启后对账 | 任务被淘汰后仍可从磁盘 transcript 恢复 | 进程退出打断的后台 Agent 以 status=failed 通知送达 | 等价替代 | 收到进程退出类失败通知时，先读台账里该 agent 的 worktree 声明，用 `git -C <dir> status --porcelain` 与 `git log <base>..<branch>` 判断做到哪一步，再续接（enter 块）或重派并向用户说明 | 【码】ZP`core/src/runtime/methods/background-notifications.ts:375-380,439-479` |
| B25 | worktree 隔离：位置、分支、起点 | 引擎建 `<仓根>/.claude/worktrees/agent-<id8>`，起点 origin 默认分支，只带 settings.local.json 与 .worktreeinclude；已存在的 worktree 直接复用 | Agent 无 isolation / cwd；worktree 只有界面入口 | 等价替代 | 仅多个写 worker 同时跑时各自用 Bash 自建。协议写在 worker 定义，任务书只给声明块（§3.6）。起点是派发时 HEAD；不带入未提交改动与被忽略文件。与 ccb 差异：用 `-b` 不用 `-B`，不复用同名（§3.6） | 【ccb】`src/utils/worktree.ts:204-227,232-255,257-328,510-588`；【码】ZP`contracts/src/tools/agent.ts:20-29`；`docs/git/worktree.md:40` |
| B26 | worktree 创建失败即失败、不回退共享目录 | createAgentWorktree 抛错，Agent 调用失败；Workflow 后端 fail-closed | 创建由 worker 的 Bash 完成，引擎不强制 | 降级 | 纪律级 + Stop 事后核对：创建失败立即停止并报告，不得改在主目录继续；Stop 对已正常结束但 worktree 不存在的 worker 点名（§3.7 H3） | 【ccb】`src/utils/worktree.ts:926-932`；`src/workflow/backends/claudeCodeBackend.ts:221-234` |
| B27 | worktree 结束清理 | 无改动自动删、有改动保留并回传 | 无自动清理；`remove --force` 受权限守卫 | 等价替代 | 协调者清理：干净且零提交则 `git worktree remove` + `git branch -d`；有改动则 `git diff <base>..<branch>` 逐个交用户裁决。被守卫拒绝时不绕过 | 【ccb】`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:797-827`；【码】ZP`core/src/tool/handlers/guarded/git.ts:73-86` |
| B28 | 并发闸门 | coordinator 模式无上限；/ultracode 手册默认并发 3，改值先问用户 | 插件 hook 只在主会话触发；worker 真实状态以 metadata.json 为准 | 等价替代 | `hooks/agent-concurrency-gate.mjs` 挂 PreToolUse，matcher `Agent`，缺省上限 8，计数源为台账 + metadata.json，放行写 reserved 行、拒绝自写 denied 行（§3.7 H1） | 【码】ZP`core/src/runtime/helpers/runtime-tools.ts:110-141`；`core/src/subagent/runner.ts:2581-2600`；【ccb】`src/skills/bundled/ultracode.ts:77` |
| B29 | 台账 | coordinator 模式无台账；v1/v2 只记 agentId / status / outputFile | PostToolUse 与 PostToolUseFailure 都在 Agent 调用上触发；失败事件 stdin 的 error 是字符串 | 等价替代 | `hooks/agent-ledger.mjs` 挂两个事件，按会话分键，记 worktree 声明（§3.7 H2）。终态不由 hook 写；denied 主来源是闸门（PreToolUse deny 是否触发 PostToolUseFailure 未证实【码】`core/src/tool/executor/call-runner.ts:448-488`） | 【码】ZP`core/src/tool/executor/hook-flow.ts:127-158,161-195`；`core/src/tool/executor/call-runner.ts:663-684,803`；`core/src/hooks/configured-runner-input.ts:46-55` |
| B30 | 收尾对账 | 泄漏 worktree 按命名模式 + 30 天 mtime 回收，有改动一律跳过 | Stop block 须带非空 reason，每回合最多 3 次 | 等价替代 | `hooks/stop-reconcile.mjs` 挂 Stop，不设 matcher（§3.7 H3） | 【码】ZP`core/src/runtime/methods/turn-stop.ts:214-235`；【ccb】`src/utils/worktree.ts:1060-1138` |
| B31 | hook 式 worktree 与 cwd 参数 | WorktreeCreate / WorktreeRemove hook 可替换 git；cwd 覆盖 worker 全部操作目录 | 无对应 hook 事件，Agent 无 cwd | 不做 | 只支持 git。目录覆盖由任务书给绝对路径、worker 用 Bash `cd` / `git -C` 实现 | 【码】ZP`contracts/src/hooks/index.ts:7-15`；【ccb】`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:179-185` |
| B32 | worktree 的依赖与配置同步 | 软链 symlinkDirectories、复制 .worktreeinclude 匹配的忽略文件 | 无 | 降级 | 协调者派发前用 `git status --porcelain` 看未提交与未跟踪文件，在任务书列出需复制的文件与依赖安装命令；worker 自行安装后再跑测试。并行写之前向用户说明这一成本 | 【ccb】`src/utils/worktree.ts:510-588`；`src/skills/bundled/ultracode.ts:68` |

### 2.3 C 组：编排工作法（6 项）

| # | 能力 | 基线 | ZCode v4 现状 | 处置 | v3.0 做法 | 证据 |
|---|---|---|---|---|---|---|
| C1 | 何时值得编排、先内联侦察、分阶段人在环路 | ccb /ultracode：三种动机；先内联摸清清单再扇出；大任务拆多个单阶段串行 | 纯手册 | 对齐 | 手册 §门控 与 §阶段 照搬。主会话保留 Grep / Glob / Read / Bash，恰好能做内联侦察 | 【ccb】`src/skills/bundled/ultracode.ts:17,29,31-43` |
| C2 | pipeline 优先、barrier 需理由 | 多阶段默认逐项流水 | 通知逐条到达，天然流水 | 对齐 | 每条通知到达即综合，能续接的立刻续接；只有跨项去重、总数为零早退、需要引用「其他发现」时才等齐 | 【ccb】`src/skills/bundled/ultracode.ts:69-138`；ZD:90-97 |
| C3 | 质量模式（对抗验证、多 lens、judge panel、loop-until-dry、多模态扫查、completeness critic） | ccb 六种模式；v2.0 五个骨架模式 | 纯手册 | 对齐 | 逐个搬入并改写为派发写法：验证者与实现者必须是不同 worker；loop-until-dry 的去重对象是「全部已见」，连续两轮无新发现才收敛。评审-修复循环改为多回合续接 | 【ccb】`src/skills/bundled/ultracode.ts:170-205`；U`skills/ultracode/SKILL.md:43-136` |
| C4 | 规模纪律 | 默认并发 3，改值先问用户；v2.0 报价阈值 >50 | 闸门硬顶 8；无确认窗 | 等价替代 | 缺省并行 3-4，超过先征得同意；每份 worker 报告全文都进主会话上下文，报价阈值下调为单个任务预计超过 12 个 worker | 【ccb】`src/skills/bundled/ultracode.ts:77,208`；U`skills/ultracode/SKILL.md:164-168`；【码】ZP`core/src/runtime-task/notification.ts:18` |
| C5 | 模型分层 / 按 run 选子代理模型 | 默认不设 model，能说清理由才覆盖 | Agent 无 model；用户可按 agent 覆盖 | 降级 | worker 继承主会话模型；分层只能通过「不同 agent 类型 + 设置里分别配模型」实现，拆类型的条件见 §1.4 S1 | 【ccb】`src/skills/bundled/ultracode.ts:68,79-86`；【码】ZP`bootstrap/src/subagents.ts:254-288` |
| C6 | 脚本侧能力（journal 重放、脚本文件化、确定性约束、token budget、进度面板、命名 workflow、嵌套） | ccb Workflow 引擎 | dwf 按 D4 删除 | 不做 | 不设对应物。手册不提 budget、不提脚本 | 【ccb】`src/skills/bundled/ultracode.ts:45-64,74`；`docs/features/workflow-scripts.md:75-150` |

### 2.4 D 组：v2.0 能力的去留（8 项）

| # | 能力 | v2.0 基线 | ZCode v4 现状 | 处置 | v3.0 做法 | 证据 |
|---|---|---|---|---|---|---|
| D1 | 提交前确认窗与 Refine | 确认窗内可调并发与模型、Refine 带反馈重提 | 裁决：无确认窗 | 等价替代 | 派发任何写任务之前，先用几句话向用户说明「改哪些文件、拆几个 worker、是否需要 worktree」，等用户同意再派；只读调研不必先问。无机制强制；改方案即改任务书再派 | U`skills/ultracode/SKILL.md:19,21`；U`docs/design/0001-ultracode-dwf引擎版设计方案.md:200` |
| D2 | 结构化输出与引擎校验重试 | 脚本内 interface，校验失败自动重试 3 次 | Agent 输入无 schema 参数 | 降级 | 任务书写死输出格式（字段清单 + 示例 +「大产出写文件只报路径」）。协调者自行校验，不合格用 SendMessage 让同一 worker 重出一次，仍不合格则在汇报的「失败」栏标明 | U`skills/ultracode/SKILL.md:35`；【ccb】`src/workflow/backends/claudeCodeBackend.ts:266-271` |
| D3 | journal 断点续跑与 AmendWorkflow | 已完成节点零重算 | 无 journal；有 outputFile、SendMessage 冷恢复、台账 | 等价替代 | 台账列出每个 worker 的 agentId / 状态 / 产出位置，协调者据此决定续接谁。没有逐节点缓存，改方案后的已完成工作不能零成本沿用，手册如实写明 | U`skills/ultracode/SKILL.md:156`；【码】ZP`core/src/subagent/runner.ts:1448-1522` |
| D4 | SaveWorkflow、留白、技能门、dwf 路由 | v2.0 手册相应章节 | 裁决删除 dwf；一次性编排不存档 | 不做 | 全部删除。留白的对应物是纪律：任务书缺关键信息时宁可先问用户，不猜 | U`skills/ultracode/SKILL.md:15-21,28,148` |
| D5 | report() / artifact 与上下文卫生 | 回流四道闸，通知只带 count + preview | 完成通知带报告全文，只有 120000 字符截断兜底 | 降级 | worker 最终报告上限约 30 行：结论、已完成、失败、产物路径、需人工介入；细节与大批量数据写文件只报路径 | U`docs/design/0001-ultracode-dwf引擎版设计方案.md:132-141`；ZD:90-97 |
| D6 | 不静默截断、逐项容错、汇报契约与顺序 | ccb 与 v2.0 同 | 纯手册 | 对齐 | worker 的报告与协调者给用户的汇报都用五字段结构；抽样、top-N、未重试都要写明丢了什么；验证者失败按保守处理 | 【ccb】`src/skills/bundled/ultracode.ts:206`；U`skills/ultracode/SKILL.md:36,74,96,140-142` |
| D7 | 修复不自动提交 | 落工作区不提交（ccb worker 则「合适就提交」） | 提交由 worker 的 Bash 完成 | 等价替代 | 写死在 worker 定义：在 worktree 里的写 worker 在自己的分支上提交；没有 worktree 的写 worker 改动留在工作区不提交 | U`skills/ultracode/SKILL.md:65`；【ccb】`src/coordinator/workerAgent.ts:48-58` |
| D8 | 进度可观测 | hub 页、run 快照、journal | worker 的运行态文件、outputFile、台账文件 | 降级 | 无面板。用户问进度时，协调者按台账逐个读运行态文件的 status 后口头汇报；台账 jsonl 是唯一的事后审计来源 | U`docs/design/0001-ultracode-dwf引擎版设计方案.md:129,138` |

## 3. 架构

### 3.1 组件清单

只有 agent / command / skill / hook 四类插件组件，不含 mcp，不含自研运行时代码。hook 只做只读检查、追加写台账、写纪元文件，以及闸门的加锁与解锁。

| 文件 | 变更 | 职责 |
|---|---|---|
| `.zcode-plugin/plugin.json` | 改 | 版本 3.0.0；描述与关键字改写；hooks 增加 PostToolUseFailure（matcher `Agent`，指向 agent-ledger）与 Stop（无 matcher，指向 stop-reconcile）与 SessionStart（无 matcher，指向 session-epoch）；`onError` 省略（缺省 allow【码】ZP`contracts/src/hooks/index.ts:30-33`）。无需 `agents` 键，默认目录自动枚举 |
| `commands/ultracode.md` | 改写 | 薄入口：`skills: ultracode` 内联写法 + `$ARGUMENTS`；删除 dwf 措辞与技能门。另含一个 ```` ```! ```` shell 步骤，输出本会话台账文件路径：主会话的 Bash 环境没有 `ZCODE_PLUGIN_DATA`【码】ZP`core/src/tool/handlers/bash.ts:512-520`，命令模板会把插件变量换成真实值再交给模型执行【码】`contracts/src/commands/index.ts:129-139`；C-8 已实测 |
| `skills/ultracode/SKILL.md` | 重写 | 协调者手册，唯一知识载荷（§3.4） |
| `agents/worker.md` | 新增 | worker 定义（§3.5） |
| `hooks/agent-concurrency-gate.mjs` | 改 | PreToolUse 并发闸门，计数源由 sqlite 改为台账 + metadata.json；持锁判定；放行写 reserved 行，拒绝自写 denied 行 |
| `hooks/agent-ledger.mjs` | 改 | PostToolUse + PostToolUseFailure 记账，按会话分键，记 worktree 声明 |
| `hooks/stop-reconcile.mjs` | 新增 | Stop 时对账未处理的 worktree |
| `hooks/session-epoch.mjs` | 新增 | SessionStart 时写纪元文件（§3.7 H4） |
| `hooks/lib/*.mjs` | 新增 | hook 共用库，不是 hook 条目：`hook-io`（stdin 与 fail-open 外壳）、`ledger`（台账读写）、`lock`（闸门文件锁）、`control-files`（并发上限与暂缓清单）、`worker-state`（运行中判定）、`worktree`（声明块解析与边界校验）、`git`（只读 git 调用） |
| `tests/hooks/*.test.mjs` | 新增 | 四个 hook 与文件锁的测试，零依赖；仓库根执行 `node --test tests/hooks/*.test.mjs` |
| `README.md`、`marketplace.json` | 重写 / 改 | 形态、安装、使用、已知边界；marketplace 第 9 行描述；README 删除「方式二」（§1.4 S5） |
| `docs/design/0001`、`0002`、`docs/设计方案-ultracode-Agent引擎版.md` | 标 superseded | 头部加指向本文的 superseded by，互链，不删除 |

### 3.2 运行期数据（不随插件分发）

| 路径 | 写入方 | 用途 | 生命周期 |
|---|---|---|---|
| `${ZCODE_PLUGIN_DATA}/ledger/<session_id>.jsonl` | 闸门（reserved / denied 行）、台账（launched 等）、对账（reconciled 行） | 运行数计数、worktree 声明、事后审计 | 跨重启保留（§1.4 S4） |
| `${ZCODE_PLUGIN_DATA}/ledger/<session_id>.lock`、`<session_id>.epoch` | 闸门（锁）；纪元 hook | 闸门互斥；本会话最近一次启动或恢复的时间 | 锁在闸门结束时删除；纪元跨重启保留（§3.7 H1、H4） |
| `<工作目录>/.zcode/u-max-parallel.txt`、`<工作目录>/.zcode/u-worktrees-deferred.txt` | 用户；协调者（经用户明确同意） | 项目级并发上限；暂缓清理的路径 | 项目级（§1.4 S4、S6） |
| `~/.zcode/u-max-parallel.txt` | 用户 | 全局缺省并发上限 | 用户级，对所有项目生效（§1.4 S6） |
| `<工作目录>/.zcode/u-worktrees/wt-<id>` | worker（git worktree add） | 并行写的隔离目录 | 合并或用户确认删除后清理（§1.4 S2、S3） |
| `${TMPDIR:-/tmp}/ultracode/<会话标识>/scratch/` | 协调者建、worker 写 | 跨 worker 汇总的中间结果 | 会话内 |

台账行带 `cwd`。控制文件按台账行的 cwd（或 `git rev-parse --show-toplevel`）定位，不用 hook 输入的 cwd——它是会话当前目录，Bash `cd` 后会变。台账不存 prompt 全文，只存 description 与解析出的声明。台账里有多行 cwd 时取最早一行记的 cwd，没有行时回落到 hook 输入的 cwd；每条 worktree 声明的边界校验用该声明所在行自己的 cwd。

### 3.3 数据流

```text
用户 ⇄ 主会话（协调者）
 ① 侦察（Grep / Glob / Read）→ 写任务书（仅用户要求或有歧义时先确认）→ ② Agent(subagent_type: ultracode:worker) × N
     PreToolUse 闸门：按台账 + metadata.json 计数；放行写 reserved 行，超限退出 2 并自写 denied 行
     PostToolUse 台账：reserved → launched，记 agentId / outputFile / worktree 声明；PostToolUseFailure：cancelled / launch_failed（兜底 denied，按 toolCallId 去重）
 ③ worker（后台）：只读者直接调研；写读者按声明块 mode=create 建 worktree → 实现 → 分支提交；mode=enter 进入已有 worktree（续接 / 验证）；创建或进入失败即停
 ④ 上行：<task-notification> 逐条 / RespondToCoordinator 预警；下行：SendMessage / TaskStop
 ⑤ 综合（结论 → 证据 → 确认情况 → 未覆盖）；写 worker 逐个：合并前验证 → diff → 用户裁决 → 合并 → 清理
 ⑥ 回合结束：Stop 对账，仍有未处理 worktree 则 block 一次并说明处理方式
```

### 3.4 手册结构（`skills/ultracode/SKILL.md`）

- frontmatter 只写 `name` / `description` / `when_to_use`；description 与 when_to_use 合计不超过 250 字符（列表行是两者拼接后截断，【码】ZP`core/src/context/sections/skills.ts:8,34-46`）。正文目标 350 行以内（v3.0 为 356 行），ccb 的两段示例会话压成一段。
- 正文开头三句：(1) 本手册优先级高于通用习惯，与用户当轮指令冲突时以用户为准；(2) 仅在门控通过时适用；(3) 发现自己处于编排中途却看不到本手册时，先重新加载 `ultracode:ultracode` 再继续。
- 示例与好坏例译成中文并保留原意，但示例会话按 3.0.1 的规则改写：明确的写任务不先确认（S12），没有 worktree 的改动留在工作区不提交（ccb 原例的「合适就提交」与 D7 冲突）；协调者可用的工具为 Agent / SendMessage / TaskStop 与只读的运行态文件，`SendMessage` 的 `to` 只收 agentId【码】ZD:685。

| 章 | 要点 | 来源 |
|---|---|---|
| 1 门控 | 进入条件、常驻授权、何时值得编排 | 【ccb】`src/skills/bundled/ultracode.ts:17-27,43`；U`skills/ultracode/SKILL.md:13,23-28` |
| 2 协调者职责与工具 | 四类职责、内部信号、Agent 调用规则、worker 能力、完成通知 | 【ccb】`src/coordinator/coordinatorMode.ts:116-164,192-196`；【码】ZD:88-97 |
| 3 派发与并发 | 并行方式、读写纪律、明确任务直接派，仅两种情况先确认（S12）、不重复在跑 worker 的文件与主题（自己要看只读）、向用户提 worker 用 description 不展示 agentId、scratch 约定（需确认模式下会产生权限确认）、闸门拒绝处理 | 【ccb】`:211-218`；`ultracode.ts:68,77`；`packages/builtin-tools/src/tools/AgentTool/AgentTool.tsx:1528-1532` |
| 4 任务书规范 | 自包含、理解不许外包、目的声明、输出格式、好坏例 | 【ccb】`:251-278,308-335` |
| 5 阶段与验证 | 阶段表、先侦察再扇出、流水优先、验证标准与合并前验证 | 【ccb】`:198-227`；`ultracode.ts:29-39,69-70,94-138` |
| 6 续接·停止·纠偏 | 续接/新起判断表、失败先续接、steer 与停止的判断规则、无进展、整批停 | 【ccb】`:229-249,280-306` |
| 7 worktree 协议 | 触发、声明块（create / enter）、合并、冲突、清理、失败即停 | §3.6；D2 |
| 8 质量模式 | 六种 ccb 模式加评审-修复循环的派发写法 | 【ccb】`ultracode.ts:170-205`；U`skills/ultracode/SKILL.md:43-136` |
| 9 规模纪律 | 缺省并行、报价阈值、按措辞定力度、不静默截断 | 【ccb】`ultracode.ts:77,206,208`；U`skills/ultracode/SKILL.md:164-168` |
| 10 汇报 | 协调者汇报顺序与五字段、worker 报告上限、进度询问 | U`skills/ultracode/SKILL.md:36,140-142`；【ccb】`ultracode.ts:88,206` |
| 11 恢复与护栏 | 手册流失、压缩后、进程退出、续接失败、无 journal；闸门、台账、Stop 提醒的配合方式 | §3.7；【ccb】`src/utils/messages.ts:4382-4415` |

矩阵行未覆盖的细则：

- 门控判定标准是用户显式意图，「任务会受益」不算；门控通过但不值得编排时直接做并说明。三种动机：要全面、要置信、规模超出单上下文【ccb】`src/skills/bundled/ultracode.ts:17-27`。
- 续接/新起判断表原样搬入：调研恰好覆盖要改的文件则续接；调研宽而实现窄、验证别人的代码、首次思路全错、完全无关则新起【ccb】`src/coordinator/coordinatorMode.ts:284-293`。
- Stop 提醒到达后的三种处理：逐个 diff 交用户；用户确认后删除；用户明确同意暂缓则把路径追加到 deferred 文件并告知之后不再提醒。deferred 文件一律只在用户明确同意后写，包括疑似回退项；用户不销项时靠台账 reconciled 行保证只提醒一次。
- 恢复时对照台账里 `metadata.json` 为 completed 的 agentId 与已综合的清单，差额用 SendMessage 续接该 worker 读报告补综合。
- 本会话没有 TaskOutput 工具（宿主 4.1.2 起不再提供，S13）：看状态只读运行态文件的 status，不读 output.txt、不轮询；要等结果就结束回合等完成通知。

### 3.5 worker 定义（`agents/worker.md`）

| 字段 | 取值 | 依据 |
|---|---|---|
| `name` / `description` | `worker`，调用名 `ultracode:worker`；description 一行，写清是 ultracode 编排的执行型 worker | 【码】ZP`bootstrap/src/subagents.ts:215-237` |
| `maxTurns` | 显式声明（50 为占位）。会被解析并传入子 runtime 配置，但已读源码未见读取者，缺省 4 同样未证实生效；后台启动路径是否带上它未证实——都待 C-2 | 【码】ZP`core/src/runtime/methods/subagent.ts:345`；`core/src/subagent/runner.ts:1601-1647,1632` |
| `tools` / `permissionMode` / `model` / `skills` | 均不写：用引擎默认面、继承主会话模式与模型、可见父会话全部技能 | 【码】ZP`core/src/subagent/tool-policy.ts:7-31`；`bootstrap/src/subagents.ts:187-230` |

草案（正文即子代理系统提示词；【码】ZP`core/src/runtime/methods/subagent.ts:140-186`）：

```markdown
---
name: worker
description: ultracode 编排的执行型 worker。由主会话（协调者）派发，自主完成调研、实现或验证任务，并按汇报契约返回结论。
maxTurns: 50
---

你是 ultracode 协调者派出的 worker。协调者只收到你的最终文本：它就是返回值，不是给人看的消息。

## 准则
- 完整做完任务书要求的事，不半途而废，也不镀金。主动用工具，不等协调者催。
- 调研多方位：在工作目录内查多个位置，考虑不同的命名约定。探查范围默认限于工作目录，不扫描用户主目录或工作目录之外，除非任务书明确要求。需要等待时用带 `run_in_background: true` 的循环命令，宿主会拦截单独的 `sleep`。
- 实现只做任务书范围内的定向修改；改完跑相关测试和类型检查。修根因，不修症状。
- 出错先自查自修，再报失败；报失败时写明已尝试的做法。
- 除非任务书明确要求，不创建文档文件。

## 优先级
用户当轮指令 > 任务书 > 本文件 > 技能里的通用建议。
任务书带 worktree 声明块时，任何技能里「创建被拒就退回当前目录继续」的说法不适用。

## worktree 纪律
任务书开头有 [ultracode:worktree] 块（mode / dir / branch / base）时：
1. mode: create —— 第一步执行 git worktree add -b <branch> <dir> <base>。创建失败立即停止，报告写明命令与报错，并声明未改动任何文件；不得改在主目录继续，也不得换路径自行创建。
2. mode: enter —— 不执行 add。先 git -C <dir> rev-parse --abbrev-ref HEAD 校验等于 <branch>，通过后继续；目录不存在或 HEAD 不在 branch 上则停止，报告区分「进入失败」与「创建失败」。续接、补提交、冲突解决、验证任务用 enter。
3. 之后所有操作都在 dir 内：Edit / Write 只用 dir 下的绝对路径，shell 用 git -C <dir> 或先 cd <dir>。任务书指定的产出文件（如 scratch 结果）除外。
4. 新 worktree 没有已安装的依赖：任务书给了安装命令就先执行；装不了则继续做不依赖它的部分，并在报告里说明哪些测试没跑。
5. 任务书注明只验证时（mode: enter）：在 dir 内跑测试与类型检查，不 Edit、不 Write、不提交，报告写明跑过的命令与结果。
6. 完成后在 branch 上提交，不合并、不 push、不开 PR，任务书写明才做。
没有这个块：改动留在工作区，不提交。任务是调研、评审或验证：不改任何文件。

## 通道
- 收到协调者的消息时用 RespondToCoordinator 简短回复，然后继续当前任务，除非协调者明确改了或结束了任务。
- RespondToCoordinator 只用于回复协调者，以及一种提前预警：任务书前提不成立、继续做会浪费大量工作。它不能替代最终报告。
- 任务书的指代无法唯一确定（如「那个文件」没有明确指向）时，用 AskUserQuestion 先问，不要靠穷举猜测；其他需要用户裁决的问题也用它，一次问清。能自己查清的不问。
- 你不能再派子代理。任务过大做不完时，用 RespondToCoordinator 说明并给出可拆分方案。

## 阻塞处理
能自己判定则自己解决；能换一条路则换路并在报告里说明；真阻塞（缺凭据或外部资源、前提不成立、需要用户选方案）则停下提问，或在报告里写清阻塞点、已尝试的做法、需要谁做什么。不要静默缩小范围。

## 最终报告
- 不超过 30 行，五段：结论、已完成、失败、产物、需人工介入；没有内容的段写「无」。
- 有 worktree 时在已完成里写分支名、HEAD 哈希、改动文件清单、跑过的测试及结果。
- 细节与大批量数据写进任务书指定的文件，报告只给路径和一句摘要。
- 只要限制了覆盖面，写明丢了什么、大约多少。失败不隐藏。
```

与 ccb worker 提示词的差异：提交措辞写死而非「合适就提交」；没有 EnterWorktree / ExitWorktree，全靠 Bash，且续接不自动回 worktree、靠 enter 块显式进入；多了两条上行通道；报告有长度上限。收到协调者消息用该工具回复，依据【码】ZP`core/src/tool/handlers/respond-to-coordinator.ts:58-65` 的模型指引。

### 3.6 worktree 协议（并行写）

| 项 | 规定 |
|---|---|
| 触发（D2） | 同一时刻有两个以上会改文件的 worker 在跑，每个写 worker 都建 worktree。不建的只有三种：单个写 worker、按文件集串行、只读 worker。主目录不是 git 仓库时不发声明，向用户说明只能串行写 |
| 不逐次对齐 | 明确任务直接派，并行写按规则建 worktree；用户点名要先讨论，或任务有歧义、缺关键信息、改动不可逆时才先问（S12） |
| 位置与命名 | `<工作目录>/.zcode/u-worktrees/wt-<id>`，分支 `ultracode/wt-<id>`；id 为 6 位小写字母数字，本会话内唯一（§1.4 S2）。不碰 `~/.zcode/worktrees/`（界面入口的受管根）。项目内路径可写；被 `.gitignore` 忽略后主会话搜索不返回 worktree 副本（C-10 已实测） |
| git 状态 | `.zcode/u-worktrees/` 会显示为未跟踪文件。协调者首次在某项目建 worktree 时，在派发说明里带一句「我会把该路径写进 `.gitignore`」，不单独问；用户打断说不写就照建，并说明它会出现在 git status 里（§1.4 S3、S12） |
| 声明块（唯一载体） | 协调者取 `git rev-parse HEAD` 为 base，在任务书开头写五行：`[ultracode:worktree]` / `mode: create` 或 `enter` / `dir: <绝对路径>` / `branch: ultracode/wt-<id>` / `base: <哈希>`。新派发用 create；续接、补提交、冲突解决、验证用 enter。完成通知与 `metadata.json` 都不带 worktree 信息【码】ZP`core/src/subagent/runner.ts:2589-2600`，台账从 prompt 解析这五行并记 mode；H3 对账按 dir 去重 |
| 续接 | 续接的 worker 不会自动回到 worktree（ccb 会【ccb】`resumeAgent.ts:81-97,228-229`，这是 v3.0 的降级点）；每条续接消息开头以 mode: enter 重复声明块 |
| 创建与起点 | worker 执行 `git worktree add -b <branch> <dir> <base>`。与 ccb 的差异：ccb 用 `-B` 复位孤儿分支并复用已存在的 worktree【ccb】`src/utils/worktree.ts:232-255,326-328`；v3.0 用 `-b`，同名即失败。协调者派发前用 `git branch --list <branch>` 与 `git worktree list --porcelain` 检查孤儿分支（目录已删、分支仍在），命中则征得用户同意清理后再派发，不让 worker 自行处理。起点是派发时 HEAD，不 fetch、不换基 |
| 依赖与配置 | 协调者派发前 `git status --porcelain`，在任务书列出需复制的文件名与依赖安装命令；文件内容与敏感配置不进任务书。需要带入的未提交改动先请用户提交或暂存 |
| 失败语义 | create 失败或 enter 校验失败即停，不执行任何 Edit / Write，报告区分两种失败。协调者告知用户原因，不自行改派到主目录。创建成功但依赖安装失败不算创建失败，报告标未验证 |
| 合并征询 | 等所有写 worker 的验证有了结论再一次性征询，不每个分支各问一次（S12）。(1) 逐个分支做合并前验证：`status --porcelain` 非空则让原 worker（enter 块）补提交；改动小（新增与删除行合计不超过 10）且实现 worker 自测通过，协调者读一遍 diff 即可（S13），否则续接原 worker 自测或新起验证 worker（enter 块）在该分支上验证。(2) 一次问清：每个分支一行摘要，选项只有「合并并清理」「先留着」。(3) 用户裁决。(4) 同意后在主目录逐个 `git merge <branch>`。验证未通过先不征询合并；主目录有重叠未提交改动被拒时不替用户 stash |
| 冲突 | `git merge --abort` 恢复主目录，列冲突文件与两侧意图交用户；需要时派一个 worker（enter 块）在该分支上合并主干、解决冲突，再重新征询。已合并的前序分支不回滚，除非用户要求 |
| 清理 | 已合并或零提交且干净：`git worktree remove <dir>` + `git branch -d <branch>`，报一句。用户拒绝合并：经确认后清理，必要时 `git branch -D`（不受守卫【码】ZP`core/src/tool/handlers/guarded/git.ts:52-86`，守卫表只有 reset / clean / push / checkout / restore / stash / worktree）。remove 被拒不加 `--force`【码】同上，报给用户手工处理 |
| 范围 | 不使用、不清理 ZCode 界面入口建的 worktree；对账只看台账里声明过的路径 |

### 3.7 hook 契约

**H0 公共约定**

- 作用域只在主会话：插件 hook 恒为 `enabled: true`【码】ZP`bootstrap/src/app/runtime-config.ts:228-253`，子 runtime 的 config 不含 hooks 键【码】`core/src/runtime/methods/subagent.ts:309-376`。没有 SubagentStop 类事件，worker 的完成与失败无 hook 可挂。
- 环境：`ZCODE_SESSION_ID` / `ZCODE_PROJECT_DIR` / `ZCODE_PLUGIN_DATA` / `ZCODE_PLUGIN_ROOT`；stdin 为 JSON，带 snake_case 别名，`error` 是字符串、对象在 `error_details`【码】`core/src/hooks/configured-runner-input.ts:14-98`。
- 防御：PreToolUse / PostToolUse / PostToolUseFailure 的 stdin 均不含 agentName【码】`core/src/tool/executor/hook-flow.ts:28-42,137-188`，不能靠它防御；闸门与台账的 matcher 为 Agent，worker 工具面无 Agent，故不在 worker 会话触发。Stop 不设 matcher，用 stdin 的 session_id 对照台账任一行的 childSessionId 防御（H3）；C-11 记录主会话 Stop 的 agent_name 实际值，确认无误伤。
- 运行中判定（H1 与 H3 共用）：launched 行按 agentId 去重后读 `dirname(outputFile)/metadata.json`。status 为 running、且该文件修改时间不早于本会话纪元文件（H4）才算运行中（parked 表示在等后台任务：明确识别、不计入，S13）；早于纪元的 running 视为 dead，因为进程意外退出时宿主不改写它【码】ZP`core/src/subagent/runner.ts:2626-2629`。dead 不计入运行数，也不阻止对账，协调者照常处理宿主的 failed 通知。文件不存在为 missing；读到无法解析的内容为 unknown，因为宿主直接覆盖写、没有原子性【码】`runner.ts:2939`。missing 与 unknown 都不计；此时该 worker 的 reserved 行通常还在，仍被计一次。
- fail-open：脚本自身异常（解析失败、不可写、git 缺失、超时、等锁超时）一律退出 0，stderr 留一行带 sessionId 的日志。工具类 hook（H1、H2、H4）失败时另输出一行 additionalContext「[ultracode] <脚本名> 未生效：<原因>，请告知用户」，该字段对模型可见【码】`docs/hooks-runtime-contract.md`「事件输出效果」。hook 进程无状态、无法去重，每次失败都提示，协调者对同一原因只告知用户一次。H3 失败时不打断回合，只有 stderr，是已知盲区。每条记录单行写入，读取方丢弃损坏行。C-17 已实测：五个条目在宿主 4.0.0、4.1.2、4.2.0 上均被接受，零诊断。

**H1 并发闸门**（`hooks/agent-concurrency-gate.mjs`）

- 挂载：PreToolUse，matcher `Agent`（Task 为别名【码】ZP`core/src/tool/compat.ts:6-10`）；输入 toolName / toolInput / toolCallId / cwd / sessionId / turnId【码】`contracts/src/hooks/index.ts:81`；清单 `timeout: 10`。
- 上限取第一个存在且合法的值，顺序为项目文件 → 全局文件 → 内置缺省 8。项目文件是台账行 cwd 下的 `.zcode/u-max-parallel.txt`（定位规则见 §3.2），全局文件是用户主目录下的 `.zcode/u-max-parallel.txt`。某一层文件存在但内容非法时跳过该层，并在 stderr 记一行。闸门常开：对任何会话的 Agent 调用都计数，按会话各自计，与 v1/v2 一致。
- 互斥：同一条消息里的多个 Agent 调用并发执行，各自的闸门进程同时运行【码】ZP`core/src/tool/handlers/agent.ts:307`；`core/src/tool/executor/batch-runner.ts:30-41`；`impl.ts:106`（同组并发，每组最多 10 个）。「读台账、算运行数、追加 reserved 或 denied 行」必须在锁内完成，否则同批派发各自读到旧计数，上限会被突破。锁是台账目录下的 `<session_id>.lock`：独占创建，内容写 pid、创建时间与随机令牌。每 50 毫秒重试、最多等 2 秒。修改时间早于 15 秒的锁视为无主（大于本 hook 的 10 秒超时），用「原子改名到唯一名字再删除」回收，只有一个等待者能成功，回收后重新竞争而不直接持有。回收权本身也要独占：等待者先独占创建 `<session_id>.lock.reap` 保护目录，拿到后才在保护下重新确认锁仍过期并改名；拿不到的继续轮询。否则两个等待者各自看到过期锁，后者会把前者刚拿到的新锁删走，两人同时进入临界区（宿主超时先 SIGTERM，Node 默认立即退出、`finally` 不运行，闸门撞过一次超时就会留下过期锁）。保护目录停留超过 2 秒视为回收者已死，由等待者用同样的改名方式回收。释放时比对令牌再删，避免删掉别人的锁。等锁超时则不计数直接放行，并按 H0 提示失效。
- 计数：运行数 = 台账中「不存在同 toolCallId 后续行（launched / best_effort / denied / cancelled / launch_failed 任一）」的 reserved 行，加上按 agentId 去重后按「运行中判定」（H0）仍为运行中的 launched 行；reserved 超 120 秒且无后续行则剔除。
- 判定顺序：(1) 解析失败或非 PreToolUse 则退出 0；(2) 读上限；(3) 取锁；(4) 算运行数 N；(5) N 小于上限则追加 reserved 行，释放锁，退出 0；(6) 否则追加 denied 行（记 sessionId / cwd / toolCallId / turnId / description / subagent_type / 命中的上限），释放锁，退出 2。denied 行由闸门自写：PreToolUse deny 在 call-runner 进入 try 之前提前返回【码】`core/src/tool/executor/call-runner.ts:448-488`，外层是否补跑 PostToolUseFailure 未证实，台账不得依赖该路径。
- 输出：拒绝时 stderr 以 `[ultracode-gate]` 开头，写明「已有 N 个 worker 在跑（上限 M，取自 <文件路径>）：等完成通知或降低并发」；退出码 2 即 deny、stderr 为理由【码】`core/src/hooks/configured-runner-callback.ts:128-130,196-213`。放行无输出。
- 失败语义：台账不可写、等锁超时或异常则退出 0 放行。手册：被拒时不立即重试、不换类型绕过；要调上限先问用户，并说明是只改当前项目还是改全局缺省。

**H2 台账**（`hooks/agent-ledger.mjs`）

- 挂载：PostToolUse 与 PostToolUseFailure，matcher `Agent`，`timeout: 10`。v4 后台化后 PostToolUse 记到的是启动；错误只跑 PostToolUseFailure【码】`core/src/tool/executor/call-runner.ts:663-684,803`。
- PostToolUse 输入：`toolResponse` 是 `async_launched` 对象本身，含 agentId / agentType / outputFile / backgroundTaskId 等【码】`core/src/tool/executor/hook-flow.ts:127-158`；`contracts/src/tools/agent.ts:65-76`。
- PostToolUse 判定：(1) 解析失败退出 0；(2) `toolResponse.status` 为 `async_launched` 则写 launched 行，否则写 best_effort 行；(3) 从 `tool_input.prompt` 解析声明块得 `{mode, dir, branch, base}`；(4) 追加 `{v: 1, type, ts, sessionId, cwd, toolCallId, turnId, agentId, agentType, childSessionId, outputFile, backgroundTaskId, description, subagent_type, worktree?}`，不改写 reserved 行；退出 0。
- PostToolUseFailure 输入：`error`（message / type）、`isInterrupt`、`toolCallId`，没有 agentId【码】`core/src/tool/executor/hook-flow.ts:161-195`。
- PostToolUseFailure 判定：(1) 解析失败退出 0；(2) `is_interrupt` 为真记 cancelled；(3) error 含 `[ultracode-gate]` 记 denied（兜底，按 toolCallId 与闸门已写的 denied 行去重）；(4) 其余记 launch_failed，并记 `subagent_type` 与 `error_details.type`。
- 终态不由 hook 写：读取方对 launched 行现查 `metadata.json`。`missing` 分两种：临时目录被清理则续接也失败，协调者新起；进程异常退出则由 ZCode 以 failed 通知告知。台账不自动清理。
- 失败语义：全部 fail-open，退出 0，stderr 留日志。

台账行类型与转换。每行首字段 `v` 是格式版本，现为 1；读取方跳过不认识的版本，台账不自动清理，所以旧版本的行会长期存在。

| 行类型 | 写入方 | 含义 | 终结或失效 |
|---|---|---|---|
| reserved | H1（持锁） | 一次已放行、尚未启动的派发 | 出现同 toolCallId 的后续行，或超过 120 秒 |
| launched | H2 | worker 已后台启动 | 行不改写；运行态由 H0 的运行中判定现查 |
| best_effort | H2 | 同步完成的派发 | 同上 |
| denied | H1（持锁）；H2 兜底并按 toolCallId 去重 | 超限被拒，未启动 | 终态 |
| cancelled | H2 | 启动前被取消 | 终态 |
| launch_failed | H2 | 启动失败，如类型名写错 | 终态 |
| reconciled | H3 | 该 worktree 不再重复点名 | 终态 |

转换只有一条：reserved → launched / best_effort / denied / cancelled / launch_failed，或超时失效。其余都是终态，只追加不改写。launched 与 best_effort 的运行态取值：running / parked / completed / failed / stopped / missing / unknown / dead。

**H3 收尾对账**（`hooks/stop-reconcile.mjs`）

- 挂载：Stop，不设 matcher，`timeout: 20`；逃逸口为台账行 cwd 下的 `.zcode/u-worktrees-deferred.txt`（定位规则见 §3.2）。
- 输入：公共字段加 `stop_hook_active`，它是布尔，本回合首次 Stop 为 false【码】`core/src/runtime/methods/hooks.ts:88-115`；`turn-stop.ts:219`。
- 判定顺序：(1) 解析失败或非 Stop 退出 0；(2) session_id 对照台账 childSessionId 防御（H0）；(3) 本会话台账不存在或没有 worktree 声明则退出 0；(4) 任一 worker 按「运行中判定」（H0）仍为运行中，退出 0。只看运行中的 worker，不看 reserved 行（§1.4 S10）；(5) `stop_hook_active` 为真退出 0（实现把它放在分类之前：分类只读不写，结果与放在最后相同，只是省掉 git 调用）；(6) 越界声明归入「无法判断」并跳过；(7) 逐条分类；(8) 事后核对（只对未解决项）；(9) 无未处理项退出 0；(10) 其余输出 block。
- 边界校验：声明来自模型写的任务书，按不可信输入处理。只处理满足全部条件的声明：dir 是绝对路径，解析后位于台账行 cwd 的 `.zcode/u-worktrees/` 之下，末段匹配 `wt-[a-z0-9]{6}`；branch 匹配 `ultracode/wt-[a-z0-9]{6}`；cwd 是已存在的目录。不满足的不执行任何 git，在 reason 里点名。
- 分类（git 命令带 `-C`，仓库路径取台账行的 cwd）：目录不存在且台账已有该 dir 的 reconciled 行为已了结；路径在 deferred 文件为暂缓；`git merge-base --is-ancestor <branch> HEAD` 成立为已合并待清理；git 失败为无法判断；其余为未合并。对账按 dir 去重（同一 worktree 的 create / enter 记录只算一条）。
- 事后核对（B26 加固）：声明了 worktree、`git worktree list --porcelain` 无该路径且目录不存在、分支也不存在的 worker，先查主目录 `HEAD` 的 reflog（`git reflog HEAD --date=unix --format=%gs|%gd`）有无该 worktree 首次声明之后的合并记录——无冲突的合并记为 `merge <branch>: …`，冲突解决后用 `git commit` 或 `git merge --continue` 提交的记为 `commit (merge): Merge branch '<branch>'`（只认默认格式，可带 ` into <分支>` 后缀）：有则视为已合并，追加 reconciled 行（reason: merged，只记一次）并归为已了结——按 §3.6 在同一回合内 `git merge` 后立刻 `git worktree remove` 与 `git branch -d` 时，分支已不在，`merge-base` 无从判断，reflog 是唯一证据；没有则按 `metadata.json` 区分：completed 标「疑似回退主目录」，提醒协调者检查主目录 `git status`，向用户报告并征询，用户同意销项则写入 deferred。squash / cherry-pick 等不留 merge 记录的合并，以及冲突解决后改了提交信息的合并，识别不了，同样走 deferred。failed / stopped 的 worker 不点名。已正常合并并清理的 worktree 会被分类为已了结，不进事后核对。
- 输出：`decision` 为 block 且 reason 非空才续跑【码】`core/src/hooks/output.ts:37-46`。reason 分四组（未合并、已合并待清理、疑似回退主目录、无法判断），与手册 §7 一一对应，附处理方式；末尾附台账文件路径——协调者的 Bash 环境没有 `ZCODE_PLUGIN_DATA`，非 `/ultracode` 入口时这是它唯一必然能拿到的台账位置。约 2000 字符内，条目多时只列前 10 条并写明其余条数，预算用尽后不再起新的分组标题。
- 上限：引擎每回合最多 3 次续跑【码】`core/src/runtime/methods/hooks.ts:14,232-241`；脚本按第 (8) 步自收敛为每回合最多 1 次。
- 失败语义：git 缺失或路径不可读则退出 0 留日志；单个 git 命令失败只影响该条。范围缺口：台账按会话分键，别的会话遗留的 worktree 不会被提醒。

**H4 纪元**（`hooks/session-epoch.mjs`，新增）

- 挂载：SessionStart，不设 matcher，`timeout: 5`。输入的 source 取 startup / resume / fork / clear / compact【码】ZP`contracts/src/hooks/index.ts:141-145`。
- 判定：source 为 startup 或 resume 时，写 `${ZCODE_PLUGIN_DATA}/ledger/<session_id>.epoch`，内容是 ISO 时间，用「临时文件加原子改名」写入；其余 source 不处理；任何异常退出 0 并按 H0 提示。
- 用途：只被 H0 的运行中判定读取。宿主冷恢复会话时也会触发 resume，但有后台任务的会话不会被回收，所以不会误杀在跑的 worker。
- C-18 实测：强制退出后重开同一会话会触发 SessionStart 并重写纪元；worktree 任务的会话未单独验证。另实测应用被强制退出时后台进程会把 worker 收尾为 stopped，「running 早于纪元判死」的路径没有被触发，只有自动化测试覆盖。

**H5 清单形状**

| 事件 | matcher | 脚本 | timeout |
|---|---|---|---|
| PreToolUse | `Agent` | `agent-concurrency-gate.mjs` | 10 |
| PostToolUse | `Agent` | `agent-ledger.mjs` | 10 |
| PostToolUseFailure | `Agent` | `agent-ledger.mjs` | 10 |
| Stop | 无 | `stop-reconcile.mjs` | 20 |
| SessionStart | 无 | `session-epoch.mjs` | 5 |

命令统一为 `node "${ZCODE_PLUGIN_ROOT}/hooks/<名字>"`，不写 `onError`（缺省 allow）。

**H6 后续候选（不在 v3.0）**

- 官方新增子代理结束类事件后，台账成对记启动与完成，闸门与对账改读台账。
- 若实测插件 hook 在 worker 会话触发：在 worker 的 PreToolUse（Write / Edit / Bash）上按台账登记的 worktree 路径拒绝越界写入。
- 跨会话的遗留 worktree 扫描；主会话派发前统一为各 worktree 软链依赖目录。

## 4. 删除清单

行号对应仓库当前 HEAD（`1e1c896`，plugin.json 版本 2.0.0）。

### 4.1 `skills/ultracode/SKILL.md`（整文件重写）

| 行 | 内容 | 去向 |
|---|---|---|
| 3、7、9 | description 与标题「dwf 引擎版」；「翻译成一段 dwf 工作流脚本」 | 删除或改写 |
| 15-21 | 技能门、CreateWorkflow 可见性、确认窗与 Refine | 删除；Refine 语义迁入讨论式对齐 |
| 27-28 | 脚本命名空间写法；SaveWorkflow | 前者改写为「能自己拿到的清单不派 worker」，后者删除 |
| 30-41 | 脚本范式（十条铁律） | 删除；「名字用用户的语言」迁入 Agent 的 description |
| 43-136 | 五个骨架模式及全部 ts 代码块 | 删除；判断层迁入质量模式与 worktree 协议 |
| 138-142 | return / report() / artifact | 删除；汇报顺序迁入 §10 |
| 144-157 | 提交后不轮询、escalation 按 qid 作答、留白、停滞告警、errored 不可 resume、ResumeWorkflowRun、AmendWorkflow、ListWorkflowRuns | 删除；worktree 收尾并入 §7，「用户停止的不自行恢复」迁入 §6 |
| 160-172 | 跨轮组合、报价阈值 >50、旧引擎遗留说明 | 改写为多回合编排；阈值改 12；遗留说明删除 |

保留并迁入新手册的判断层：门控、值得 / 不值得、提交规则（与 D7 一致：有 worktree 在分支上提交并报哈希，无 worktree 留在工作区不提交，不替用户决定合并）、汇报顺序、按措辞定力度、丢弃项显式报告。

### 4.2 其他文件

| 文件 | 位置 | 动作 |
|---|---|---|
| `commands/ultracode.md` | 第 2 行 description；第 7 行技能门前置 | 改写；删除。第 4 行 `skills: ultracode` 原样保留 |
| `.zcode-plugin/plugin.json` | 第 3-4 行版本与描述；第 14 行关键字 `workflow`；第 18-46 行 hooks；`onError` | 改写；删除；增挂 PostToolUseFailure 与 Stop；省略（缺省 allow） |
| `hooks/agent-concurrency-gate.mjs` | 第 7、10、13、23-34 行 sqlite 计数；第 60-61 行调用处；第 69-70 行放行分支 | 删除；改为台账 + metadata.json 计数；放行前写 reserved 行、拒绝时自写 denied 行 |
| `hooks/agent-ledger.mjs` | 第 2-5 行头注释、第 17-37 行主逻辑 | 重写：增失败分支、字段扩展、按会话分键 |
| `marketplace.json` | 第 9 行 description（仍是 v1 的 journal 与动态工作流描述） | 改写 |
| `README.md` | 第 3、5、10、14、16 行 | 改写：形态、设计权威指向本文、四类组件、hook 职责 |
| 同上 | 第 30-36 行「方式二：直接复制」 | 删除（§1.4 S5） |
| 同上 | 第 42、48-51、53-57、61-63 行 | 改写验证命令、使用说明、验收状态、已知边界 |

### 4.3 文档

`docs/design/0001-ultracode-dwf引擎版设计方案.md`、`docs/design/0002-桌面实测与验收协议-v2.md`、`docs/设计方案-ultracode-Agent引擎版.md` 不删除：前两者头部加 `superseded by` 指向本文；第三条已指向 0001，在 0001 的新增行里互链。按本文自定的编号规则（编号只增不复用，属项目文档约定），本文原地替代 0003 基线稿。

### 4.4 放行检查

实施完成后在仓库根执行 `git grep -n -i -E "dwf|CreateWorkflow|AmendWorkflow|SaveWorkflow|FillWorkflowHole|ResumeWorkflowRun|GetWorkflowRun|ListWorkflowRuns|ResolveWorkflowQuestion|dynamic-workflows|workflow-drafts|workflow-runs"`，命中只允许出现在 0001、0002、v1 设计文档三份 superseded 文档、本文与 0004 验收协议内。

## 5. 验收协议

见 `0004-桌面实测与验收协议-v3.md`。C 系列（桌面校准，18 项）先于依赖它的 V 项；V 系列 32 项，其中 V-15（并行 worktree 写）与 V-16（创建失败即停）为一票否决。分片交付与放行条件也见 0004。

## 6. 风险、已知限制与回滚

### 6.1 风险与已知限制

| 风险 | 说明 | 缓解 |
|---|---|---|
| 隔离是纪律级 | worker 会话内没有插件 hook，创建后是否真在该目录工作、失败后是否退回主目录，引擎不强制 | worker 定义 + 声明块（create / enter）+ Stop 事后核对；机制级加固见 §7 |
| 手册随压缩流失 | 手册是工具结果，不是系统提示词 | 手册 §恢复 写明重新加载；C-5、V-2 验证 |
| 协调者上下文膨胀 | 每份 worker 报告全文进主会话，只有 120000 字符截断兜底 | 报告约 30 行上限；大产出落文件；报价阈值降到 12 |
| 回合上限部分证实 | `maxTurns` 声明 50；C-2 实测 6 次工具调用未被缺省 4 截断，50 本身是否生效未测 | 被截断则拆小任务并续接 |
| 闸门常开 | 无法感知会话是否开启编排，任何会话的 Agent 调用都按上限 8 计数 | 与 v1/v2 行为一致；上限可由项目文件或全局文件调整（项目覆盖全局）；拒绝理由指明上限取自哪个文件 |
| 闸门对续接的盲区 | SendMessage 续接不经过 Agent 调用，台账无新行 | 若续接后 metadata.json 回到 running 则主判据天然覆盖（C-4）；否则记为已知缺口，超限方向是多跑而非少跑 |
| 台账并发写与 Stop 的打扰面 | 多个 hook 进程同时追加同一 jsonl 可能交错；每个新回合结束都会对未处理的 worktree 拦一次 | 单行追加、丢弃损坏行；reconciled 行保证同类项只点名一次；可写 deferred |
| worktree 在项目目录内 | `.zcode/u-worktrees/` 会出现在 git status；主会话的搜索可能扫到 worktree 副本；被忽略后 `git clean -fdx` 会把它连同未提交的改动一起删掉（已提交的工作在分支上不受影响） | 派发时声明写进项目 `.gitignore`（§1.4 S3、S12）；C-10 实测搜索是否受影响，受影响则手册要求搜索时排除该目录（手册已无条件写入这条规则，实测不受影响可以删）；手册与 README 写明合并前不要在该仓库执行 `git clean -fdx` |
| 闸门依赖文件锁 | 等锁超过 2 秒则不计数就放行；挂死的闸门留下的锁 15 秒后被回收，这之前互斥可能短暂失效 | 两者都是异常路径；失效时按 H0 提示协调者（C-4、V-20） |
| 依赖与权限 | 每个 worktree 需重装依赖；未提交与被忽略文件不带入；需确认模式下并行 worker 的确认同时挂起（C-13 已实测） | 派发前列出需复制文件与安装命令并说明成本；派发前提醒用户 |
| 技能冲突 | superpowers 的 using-git-worktrees 要求创建被拒时退回当前目录 | worker 定义的任务书优先规则；C-16 验证 |
| 续接不自动回 worktree | ccb 续接自动回到原 worktree，v3.0 靠 enter 块显式进入（B14 降级点） | 续接消息开头重申 enter 声明块；V-19 验证 |
| 无确定性恢复 | 改方案后续接是同会话追加指令，不是零重算 | 用户裁决接受（D1）；手册如实写明 |
| 能力降级清单 | 自动重试（B23）、依赖同步（B32）、模型分层（C5）、结构化校验（D2）、上下文卫生（D5）、进度面板（D8）、scratch 免确认（A5）、续接自动回 worktree（B14） | 均有纪律级替代，见 §2 对应行；不静默声称等价 |

### 6.2 回滚

- 前置条件：动手前在当前 HEAD（`1e1c896`）补打 `v2.0.0` 标签，仓库现有标签只有 `v1.0.0`。
- 回滚动作（两选一，均可执行）：从 `v2.0.0` 标签检出后按该标签内 README 的直接复制方式安装；或给 marketplace 条目临时加 `ref: v2.0.0` 再 install，回滚后移除 ref。复制命令取自标签内的旧 README。四个 hook 随插件卸载即失效。
- 残留：插件数据目录下的台账、`<工作目录>/.zcode/` 下的控制文件、`~/.zcode/u-max-parallel.txt`、`<工作目录>/.zcode/u-worktrees/` 下未合并的 worktree 及其分支，以及为它加进 `.gitignore` 的那一行，都不会自动清除。卸载前协调者按台账报出未合并清单；卸载后由用户用 `git worktree list` 与 `git branch` 手工核对。

## 7. 决策的移除条件

| 决策 | 移除或重评条件 |
|---|---|
| D3 手册承载协调者提示词 | ZCode 提供插件可写的系统提示词追加入口。SessionStart hook 支持 additionalContext 且 compact 后重跑【码】ZP`contracts/src/hooks/index.ts:190-192,274-277`；`core/src/runtime/methods/hooks.ts:37-41`，v3.0 仍不纳入：它在每个会话无条件触发，插件拿不到门控信号，全量注入会让未编排的会话也带上手册。留作后续候选 |
| D2 worker 经 Bash 自建 worktree | ZCode 放出模型或插件可调用的 worktree 创建路径，或 Agent 输入增加 isolation / cwd。届时删除位置约定、声明块与清理流程 |
| B26 纪律级失败即停 | 引擎在子代理 runtime 装配 hookRunner，使插件 hook 在 worker 会话触发。届时可在 worker 的 PreToolUse 上拒绝越界写入，升级为机制级 |
| D5 并发闸门 | 引擎提供子代理并发上限配置。缺省 8、全局缺省层与 120 秒 reserved 超时在 C-4、C-6、V-20 后按实测回调 |
| D5 台账 | 引擎新增子代理结束类 hook 事件，或完成通知带上 worktree 信息。届时启动与完成成对记账，闸门与对账改读台账 |
| D5 收尾对账 | 引擎内置 worktree 的创建、合并与泄漏回收。每回合至多拦一次的行为在 C-5 后复核是否过频 |
| §1.4 S1–S13 | S1：调研 worker 误改文件或确需按角色配模型时再拆只读类型。S2、S3：C-10 后定——路径不可写或搜索受扰则改位置。S4：C-6 后定，插件数据目录不可写则台账回落到 `<工作目录>/.zcode/`。S5 不设移除条件。S6：多个项目同时编排导致机器过载时，评估加跨会话总上限。S7：实测同批派发并不并发，或宿主提供子代理并发上限配置时，去掉锁。S8：宿主在进程退出时改写 metadata.json 的终态，或提供子代理结束类事件时，去掉纪元 hook。S9、S11 不设移除条件。S10：宿主开始在被拒的派发上补跑失败事件，或闸门不再写 reserved 行时重评。S12：用户重新要求逐次确认时重评。S13：宿主行为再变（parked 语义、TaskOutput 回归）时重评 |
| A5 scratch 约定；C4 报价阈值 12 | 引擎提供工作区外的免确认共享目录；V-25 后按主会话上下文实际占用回调 |
| D4 删除 dwf 路径 | 不设移除条件。仅在用户重新裁决时新开编号的设计文档重开，不改本文 |
