# pi-mailbox 文件契约（contractVersion: 1）

> 真源：本文件。5 个写方 + 1 个读方（`index.ts`）都指这一份；改字段先改这里，再改写方。
> 读方在 `session_start` 会跑一次自检（`selfCheckMailbox()`）：目录可创建 + presence 可解析 +
> presence 里的 `contractVersion` 与本读方一致。**只有真失败**（目录不可创建 / presence 不可解析 /
> 缺必填字段 / 版本字段非整数）才 `ui.notify` 一次并写 `logs/error.log`；版本漂移（缺字段、旧版本、
> 更新的版本）只写 `logs/contract-selfcheck-note.log`，不弹窗、不计入失败。**绝不抛异常**。
> 自检只看**活 pid** 的名册条目（死 pid 的残留文件算垃圾，不算契约漂移）。

## 0. 信箱根（唯一解析口径）

```
PI_MAILBOX_DIR          # 唯一正式名（优先）
PI_AUTO_MAILBOX_DIR     # 旧名，只读别名（deprecated）
PI_WECHAT_MAILBOX       # 旧名，只读别名（deprecated）
~/.pi/agent/mailbox      # 默认根（前面都没设时）
```

优先级严格自上而下。默认根**不跟** `PI_CODING_AGENT_DIR`（保持现状，不迁移任何已有数据）。
取值里的 `~` / `~/…` 前缀**两侧都展开成 home**（Python `os.path.expanduser` / TS `os.homedir()`）；`~user` 形式不支持，原样返回。

各语言的实现（必须同式）：

| 侧 | 位置 | 入口 |
|---|---|---|
| 读（插件） | `pi-mailbox/index.ts` | `mailboxRoot(env = process.env)` |
| 写（CLI） | `pi-mailbox/bin/mailbox-send` | `mailbox_root(env=None)`（Python，同优先级） |
| 写 | `pi-auto/src/state.ts` | `mailboxRoot(env)` |
| 写 | `pi-wechat-gateway/src/config.ts` | `mailboxRoot(env)` / `loadConfig().mailboxDir` |
| 写 | `pi-session-follow/lib/mailbox.js`、`pi-session-lock/core.mjs` | `sendToMailbox()`（0.1.0 起从 pi-session-lock 拆出）/ `core.mjs:readPresence()` |
| 写（外部） | 任意脚本（boot-agents、watchdog、手工 nudge） | 同上优先级的目录 |

根下三个子目录：`presence/`、`inbox/`、`logs/`。

## 1. `presence/<pid>.json` —— 在线名册（一个会话一份，每 15s 刷新，退出删除）

唯一写方：`pi-mailbox/index.ts`（`writePresence()`）。

| 字段 | 必填 | 类型 / 取值 | 说明 |
|---|---|---|---|
| `pid` | ✅ | number | 写名册的进程 pid（也是文件名） |
| `contractVersion` | ✅ | `1` | 本契约版本；缺失或 ≠ `1` 见 §5（提示，不阻断） |
| `cwd` | ✅ | string | 会话工作目录（微信网关按它 + `slugFor` 路由） |
| `heartbeatAt` | ✅ | ISO-8601 UTC（`...Z`） | 心跳；超过 90s 视为僵尸（读方口径） |
| `busy` | ✅ | boolean | 是否正在跑一轮（会话锁据此判「在线且正在跑」） |
| `boot` | ✅ | boolean | 是否自动化托管（tmux `boot-*`）；`mailbox-send` 默认跳过 |
| `sessionId` | 可选 | string | |
| `sessionFile` | 可选 | string \| null | |
| `name` | 可选 | string \| null | 会话名 |
| `mode` | 可选 | `"tui"` \| `"rpc"` | 留名册的模式 |
| `bootSession` | 可选 | string \| null | `PI_BOOT_SESSION_ID` |
| `tmux` | 可选 | boolean | |
| `delivered` | 可选 | number | 本进程已投递条数 |
| `startedAt` | 可选 | ISO-8601 UTC | |

**读方必须容忍的**：只有 `pid` / `cwd` / `heartbeatAt` 是历史读方（`pi-wechat-gateway` 的
`Presence` 类型、`mailbox-send`、`core.mjs:readPresence`）真正依赖的；其余字段缺失按「未知/默认」处理，
不得因此丢弃整条名册。

## 2. `inbox/<pid>/*.json` —— 收件箱（一条一个文件，文件名排序 = 投递顺序）

一个文件 = 一条消息。文件名用 `<毫秒时间戳>…` 前缀（便于排序与去重比较），内容为 JSON 对象：

| 字段 | 必填 | 类型 / 取值 | 说明 |
|---|---|---|---|
| `text` | ✅ | string（非空） | 注入的正文；空/纯空白 ⇒ 读方直接删掉，不投 |
| `from` | ✅ | string | 来源标识；`"pi-auto"` 有特殊语义（见下） |
| `ts` | ✅ | ISO-8601 UTC | 写方声明的时间（见 §3） |
| `expiresAt` | 可选 | ISO-8601 UTC | 过期即扣下（改名 `.expired` + 记 `logs/expired.log`），不执行；缺失 = 不过期，格式写错按「不过期」 |
| `cwd` | 可选 | string \| null | pi-auto 专用：这条属于哪个工作目录 |
| `kind` | 可选 | `timer` \| `nudge` \| `idle` \| `handoff` \| null | pi-auto 专用：类别 |
| `dedupeKey` | 可选 | string \| null | pi-auto 专用：同 key 的未投递件只留一条 |
| `deliverAs` | 可选 | `"steer"` \| `"followUp"` | 投递时机（见读方语义 6）；缺失 = 跟读方默认（`steer`） |

读方语义（`planDelivery()` + `drainInbox()`）：

1. **全额投递**：非 `from === "pi-auto"` 的来源（微信、session-lock、外部脚本）一律原样逐条投递。
2. **合并**：同一批到达（同一轮扫描）的多条 `pi-auto` 消息合成一条投递，只起一轮。
3. **去重**：`from === "pi-auto"` 且 `dedupeKey` 相同的多条，只留最新（先比 `ts`，`ts` 相同比文件名）。
4. **过期**：`expiresAt` 已过 ⇒ 扣下留证。
5. 解析失败 ⇒ 改名 `.bad` 并记 `logs/error.log`（不静默丢）。
6. **投递时机（`deliverAs`，2026-12-05 新增）**：默认 `steer` —— 会话忙时在**下一个窗口**
   （当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前）就进上下文，不等 agent 正式收尾；
   会话空闲时两种模式都立即起一轮，没有区别。发送方需要「等这一轮干完」时才写 `"followUp"`
   （pi-auto 的 `handoff` 就是这种）。优先级：消息 `deliverAs` > 环境变量 `PI_MAILBOX_DELIVER`
   > `steer`；写错的值当没写（不丢消息）。同一批合并的 pi-auto 消息取**最新一条**的时机。

为什么要区分：全口径 `followUp` 会让「后台命令结束」这类通知排在一整轮长活后面，信箱积压、通知过期
（实测等了一整轮）；`steer` 才是「下一个窗口就插」的口径。

## 3. 时间戳口径

- **写方一律写 ISO-8601 UTC，毫秒精度，带 `Z`**：
  `new Date().toISOString()`（TS）/ `datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")`（Python）。
  两种写法产出的字符串形状相同（如 `2026-12-05T15:00:00.123Z`）。
- 读方解析到**没有时区**的历史写法（`2026-12-05T23:40:00`）时，按**本地时间**解释
  （`Date.parse` 的行为；`bin/mailbox-send` 旧版这么写过）。
- 文件名里的毫秒前缀仅供排序，**不是**权威时间；权威时间是 `ts`。

## 4. 写方清单（新增写方 = 先改本文件）

| # | 写方 | 写什么 | 目录来源 |
|---|---|---|---|
| 1 | `pi-mailbox/bin/mailbox-send`（Python） | `inbox/<pid>/*.json`：`text` / `from` / `ts` | `mailbox_root()` |
| 2 | `pi-auto/src/state.ts:enqueueMailbox` | `inbox/<pid>/*.json`：`text` / `from:"pi-auto"` / `kind` / `cwd` / `dedupeKey` / `deliverAs`（仅 handoff 写） / `ts` / `expiresAt` | `mailboxRoot()` |
| 3 | `pi-wechat-gateway/src/mailbox.ts:deliverInbox` | `inbox/<pid>/*.json`：`text` / `from:"wechat:<slug>"` / `ts` / `expiresAt` | `loadConfig().mailboxDir` |
| 4 | `pi-session-follow/lib/mailbox.js:sendToMailbox` | `inbox/<pid>/*.json`：`text` / `from`（默认 `"session-follow"`；`session-lock`/`follow` 会覆盖） / `ts` / `expiresAt` | 同包 `mailboxRoot(env)` |
| 5 | 外部脚本（boot-agents、watchdog、手工 nudge） | `inbox/<pid>/*.json` 或读 `presence/` | 自行按 §0 解析 |

唯一写 presence 的是 `pi-mailbox/index.ts`；其余写方只写 inbox（+ 读 presence）。

## 5. 未知字段与版本策略

- **未知字段一律容忍、不得丢弃重建**：读方按需取字段，写回时不重写别人的文件（本协议只有「读 → 改名/删」，
  不存在原地改写的路径）。
- `contractVersion` 只出现在 presence 里。读方分两条通道（`SelfCheckResult`）：
  - `problems` = **真失败**：目录不可创建 / presence 不可解析 / 缺 `pid|cwd|heartbeatAt` / 版本字段有值但不是整数。
    一次 `ui.notify` + `logs/error.log`（`where:"contract-selfcheck"`），然后**照常工作**（不阻断投递）。
  - `notes` = **非失败提示**：缺 `contractVersion`（兼容期/旧写方）、版本是整数但 `<` 或 `>` 本读方。
    只记 `logs/contract-selfcheck-note.log`，**不弹窗、不计入 `ok=false`**。
    理由：滚动升级期活着的旧进程会一直写旧名册（每 15s 重写），按失败处理就是每次 reload 弹一次且永不消失。
- 加字段 = 兼容变更，`contractVersion` 不变；改名/改语义 = 升版本，并在本文件记一条变更。

## 6. 变更记录

| 日期 | 版本 | 变更 |
|---|---|---|
| 2026-12-05 | 1 | 首版：统一信箱根（`PI_MAILBOX_DIR` 推定，旧名降级为别名）+ 两类文件字段表 + 5 写方清单 |
| 2026-12-05 | 1 | 加可选字段 `deliverAs`（兼容变更，版本不变）：投递时机从全口径 `followUp` 改为默认 `steer`，发送方可逐条回退 |
