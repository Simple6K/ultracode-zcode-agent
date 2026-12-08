# ultracode-zcode-agent

把 claude-code 的 `/ultracode`（多代理编排模式）移植到 **ZCode 桌面端**（v4.0.0 起；已在 4.0.0、4.1.2、4.2.0 上验证）。v3.0 是 **coordinator 版**：主会话做协调者，派发后台 Agent 子代理 worker，读完成通知、综合、合并。无脚本、无编译、无确认窗；零宿主改动，不含自研服务进程。

> 设计权威依据：[docs/design/0003-ultracode-coordinator版设计方案-v3.md](docs/design/0003-ultracode-coordinator版设计方案-v3.md)；验收协议：[docs/design/0004-桌面实测与验收协议-v3.md](docs/design/0004-桌面实测与验收协议-v3.md)。
> v1.x 与 v2.0 的旧设计文档已标 superseded，只作历史记录保留（`docs/design/0001`、`0002` 与 `docs/设计方案-ultracode-Agent引擎版.md`）。旧版的工作流脚本路径在 v3.0 已彻底删除。

## 形态

与 ccb /ultracode 的 coordinator 模式同构：**1 个技能 + 1 个命令 + 1 个 agent + 4 个 hook**。技能是纯知识的协调者手册，不自研运行时代码、不自维护 API 表。

| 文件 | 作用 |
|---|---|
| `skills/ultracode/SKILL.md` | 协调者手册（唯一知识载荷）：门控、协调者职责与工具、派发与并发纪律、任务书规范、阶段与验证、续接·停止·纠偏、worktree 协议、质量模式、规模纪律、汇报、恢复与护栏 |
| `commands/ultracode.md` | `/ultracode` 入口：`skills: ultracode` 挂载手册 + `$ARGUMENTS` 注入任务；开头的 shell 步骤输出本会话台账文件路径（主会话的 Bash 环境里没有 `ZCODE_PLUGIN_DATA`） |
| `agents/worker.md` | worker 定义，调用名 `ultracode:worker`：正文即子代理系统提示词（准则、任务书优先级、worktree 纪律、上行通道、最终报告契约） |
| `hooks/*.mjs` | 主会话护栏，见下表 |

### hook 职责

四个 hook 只在主会话触发（worker 会话内没有插件 hook），全部 fail-open：脚本自身出错时放行，stderr 留日志，工具类 hook 另向协调者提示护栏未生效。

| 脚本 | 事件 | 职责 |
|---|---|---|
| `hooks/agent-concurrency-gate.mjs` | PreToolUse（matcher `Agent`） | 并发闸门：持锁按台账与 worker 运行态计运行数（驻留的 worker 不计），未超限写 reserved 行放行，超限退出 2 拒绝并自写 denied 行 |
| `hooks/agent-ledger.mjs` | PostToolUse、PostToolUseFailure（matcher `Agent`） | 台账：按会话分键记 launched / best_effort / cancelled / launch_failed 行、被拒时兜底的 denied 行，及任务书里的 worktree 声明，只追加不改写 |
| `hooks/stop-reconcile.mjs` | Stop（无 matcher） | 收尾对账：回合结束时对账未处理的 worktree，有则 block 一次并说明处理方式；看到分支已合并时追加 reconciled 行 |
| `hooks/session-epoch.mjs` | SessionStart（无 matcher） | 会话纪元：会话启动或恢复时写纪元文件，早于纪元仍显示运行中的 worker 视为已死 |

`hooks/lib/` 是 hook 的共用库，不是 hook 条目。运行期数据（台账、锁、纪元、并发上限文件、worktree）不随插件分发，位置见设计文档 §3.2。

本地测试（零依赖）：在仓库根执行 `node --test tests/hooks/*.test.mjs`，覆盖四个 hook 与闸门的文件锁。

## 安装

```bash
zcode plugins marketplace add Simple6K/ultracode-zcode-agent
zcode plugins install ultracode@simple6k-zcode-plugins
```

更新：`zcode plugins update ultracode@simple6k-zcode-plugins`（同版本号不重拷，需卸载重装或等版本号升级）。

发版约定：`marketplace.json` 条目的 `version` 必须与 `.zcode-plugin/plugin.json` 同步。ZCode 判断已安装插件有没有更新，只拿市场条目里的 `version`（或 `source.sha`）与已安装版本比较，不会去仓库读插件版本；条目两者都没有时，已安装的用户刷新市场后永远看不到「更新」。v1 与 v2.0 的条目就缺这个字段，当时只能卸载重装。
回滚到 v2.0：复制安装的命令取自 `v2.0.0` 标签内的旧 README，步骤与残留清理见设计文档 §6.2。

### 从本地目录加载（开发与验收）

验收尚未发布或未提交的版本时，让 ZCode 直接加载仓库目录，不要从市场安装。在用户配置文件（本机为 `~/.zcode/cli/config.json`）的 `plugins` 段里加 `dirs`，指向仓库根目录，即含 `.zcode-plugin/plugin.json` 的那一级。用户级目录插件默认启用（`enabledPlugins` 没有把它设为 `false` 时），不需要项目信任。下面只列出要改的两个键，`enabledPlugins` 里其余条目保留：

```json
{
  "plugins": {
    "dirs": ["/path/to/ultracode-zcode-agent"],
    "enabledPlugins": { "ultracode@simple6k-zcode-plugins": false }
  }
}
```

从市场安装过同名插件时建议把它停掉（如上）：两份插件同名，技能与命令会重名，具体表现尚未实测。改完重启 ZCode 或新开会话。

重启 ZCode 客户端（或新开会话）生效。验证：

```bash
zcode plugins validate .            # 开发期本地校验清单：应输出 Plugin manifest is valid
zcode plugins list --json           # 已安装条目：version 3.0.1，hookDetails 5 条，diagnostics 为空（尤其无 plugin_hook_unsupported_event / plugin_manifest_invalid）
zcode commands list --json          # 应看到 ultracode 且 skills 非空
zcode skills list --json            # 应看到 ultracode:ultracode，描述含「协调者手册」
```

桌面端再确认两件事：Agent 工具的类型目录里有 `ultracode:worker`；敲 `/ultracode` 后手册全文进入上下文。这两项与清单 loader 对五个 hook 条目的接受情况（验收协议的 C-7、C-8、C-17）已在桌面校准中通过。

## 使用

- `/ultracode <任务>`（或消息含 ultracode、原话要求多代理编排）进入编排模式，本会话此后视为常驻授权；
- 明确的任务直接派，不逐次确认；并行写按规则各建 worktree。只有你点名要先讨论，或任务有歧义、缺关键信息时，协调者才先问；
- worker 是后台 Agent 子代理 `ultracode:worker`，派发立即返回；完成通知逐条到达，每条到达即综合，不编造结果、不重复在跑 worker 的工作；
- 同一时刻有两个以上写 worker 在跑才各自建 worktree（`<工作目录>/.zcode/u-worktrees/wt-<id>`，各自分支提交）；主会话合并前逐个 diff 交用户裁决。单个写 worker 或按文件集串行时不建；
- 中途可停可改：SendMessage 续接或纠偏，TaskStop 停止；用户自己停掉的 worker 不自行重派；
- 缺省并行 3–4，预计超过 12 个 worker 先报价；并发硬上限缺省 8，由项目文件 `.zcode/u-max-parallel.txt` 或全局 `~/.zcode/u-max-parallel.txt` 覆盖。

## 验收状态

- **C 系列桌面校准已完成**（2026-12-01 至 12-08，宿主 4.0.0 / 4.1.2 / 4.2.0）：13 项通过，4 项部分通过（C-6、C-9、C-10、C-18），C-15 未测，结果见 0004「C 系列结果」。
- **V 系列功能验收（32 项）尚未做。**
- 历史版本：v1.x 与 v2.0 的桌面验收记录见各自的 superseded 文档，不代表 v3.0 的行为。

## 已知边界

- **隔离是纪律级**：worker 会话内没有插件 hook，创建 worktree 后是否真在该目录工作、失败后是否退回主目录，引擎不强制；靠 worker 定义、任务书声明块与 Stop 事后核对兜底；
- **手册随压缩流失**：手册是工具结果而非系统提示词，编排中途看不到手册时需重新加载 `ultracode:ultracode`；
- **worker 回合上限部分证实**：`maxTurns` 声明 50，实测 6 次工具调用未被截断；50 本身是否生效未测，被截断时拆小任务并续接；
- **主会话没有 TaskOutput**：ZCode 4.1.2 起不再提供，手册改为只读运行态文件的状态；
- **纪元 hook 的适用面很窄**：应用被强制退出时宿主自己会把 worker 收尾为已停止；只有后台进程本身被杀（断电、强杀）才靠纪元判死，这条路径只有自动化测试覆盖；
- **闸门常开**：插件拿不到「本会话已开启编排」的信号，任何会话的 Agent 调用都按上限计数；多个会话各自计数，无跨会话总上限；
- **worktree 在项目目录内**：`.zcode/u-worktrees/` 会出现在 git status，首次建时协调者会在派发说明里声明把该路径写进 `.gitignore`；每个 worktree 需重装依赖；合并前不要在该仓库执行 `git clean -fdx`；
- **续接不自动回 worktree**：续接消息开头须重申 enter 声明块；
- **无确定性恢复**：没有 journal，改方案后已完成的 worker 工作不能零成本沿用，台账只是事后审计来源；
- **能力降级**：无进度面板、无 token budget、worker 不能嵌套派子代理；完整降级清单见设计文档 §2 与 §6.1。
