# pi-mailbox

> **本仓已归档（2026-12-06）**：源码与 git 历史已并入 monorepo `xiaquwan1001/pi-plugins`（路径 `pi-mailbox/`），本仓只读保留。npm 包仍独立发布：`pi-mailbox`。


**给正在跑的交互式 pi 会话递一句话。** 外部脚本（夜间收尾、watchdog、微信网关、手工 nudge）把一个 JSON
落进文件信箱，插件在 4 秒内用 `pi.sendUserMessage(text, { deliverAs })` 注入 —— 等同于用户自己
敲了这句话，会真正起一轮。默认 `deliverAs="steer"`：**会话忙时在下一个窗口就插进去**
（当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前），不等 agent 正式收尾。

不需要 tmux `send-keys`，也不需要 GUI 焦点。

![mailbox-send](docs/demo.png)

*实机截图：`mailbox-send --help`（名册、投递目标、选项与实现）。*

## 机制

```
名册：~/.pi/agent/mailbox/presence/<pid>.json     pid / sessionId / sessionFile / cwd / mode / boot / busy / heartbeatAt
                 ▲ 每 15s 刷新，退出即删
投递：~/.pi/agent/mailbox/inbox/<pid>/*.json      { text, from, ts, expiresAt?, deliverAs? }
                 │ 每 4s 扫描 → 先改名认领（.delivering）再注入，失败放回，不重复投递
                 ▼
            该会话上下文（steer：下一个窗口；跟 followUp 才等收尾）
```

- **信箱根只有一个解析口径**（`mailboxRoot(env)`）：`PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` /
  `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`。默认不跟 `PI_CODING_AGENT_DIR`（不迁移已有数据）。
  字段表、5 个写方清单、时间戳口径见 [`contract.md`](contract.md)（`contractVersion: 1`）。
- 只在**有 UI** 的会话注册（`tui` 与 `rpc`；pi-web 就是 rpc）；`pi -p` / `json` 模式不留名册。
- 子代理进程默认不加载 ambient 扩展，因此天然收不到外部消息。
- 自动化托管会话（tmux 里的 `boot-*`）照样留名册（`boot: true`），但发送方默认跳过（它们走 `nudge.sh`，避免重复投递）。
- 任何异常都吞掉并写 `~/.pi/agent/mailbox/logs/{error,expired,teardown,delivered}.log`：绝不因为信箱坏了影响会话本身。

## 同批合并：一次只起一轮（0.2.0 起）

同一批扫描到的 **`from: "pi-auto"`** 消息（计时器/轻推/交接）合并成一条注入：

```
【pi-auto 汇总 3 条】同一批到达（多半是同一轮里排的几个到点唤起），按顺序处理：
1) 【pi-auto 计时器】到点（19:07）：…
2) 【pi-auto 计时器】到点（19:07）：…
```

其他来源（微信网关、`mailbox-send` 手工投递）**一律原样单发**，不合并、不改写。
`dedupeKey` 相同的 pi-auto 消息只留最新一条（其余记 `logs/dropped.log`）。

理由（2026-12-05 实测）：y700-elden 一轮忙完后信箱里躺着 6 条计时器消息，同一件收口活被叫 4 次、
每次都从 `git status` 重核一遍。消息没写错，错在一次投递拆成 N 轮。

## `expiresAt`：过期件不注入

发送方可以给消息写一个有效期。过期的消息**直接扣下**，改名留证并记 `logs/expired.log`，不注入上下文。

为什么需要：进程被杀的会话会把消息留在 `inbox/<pid>/`；pid 一旦被新会话复用，这条旧指令就会像「刚收到」
一样注入。微信网关据此给入站消息写 12 小时有效期（`PI_WECHAT_INBOX_TTL_MS`，`0` = 不过期）。
不带 `expiresAt` 的消息（如 `mailbox-send` 手工投递）照旧投递。

## 投递时机：默认「下一个窗口」（`steer`）

`followUp` 要等 agent「本轮所有工具调用跑完、正式收尾」才注入 —— 一条「后台命令结束」的通知会
排在一整轮长活后面，信箱里积压一串、时效性全丢（2026-12-05 实测：通知等了一整轮 40 分钟）。
所以默认改成 `steer`：当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前就进上下文，
即「下一个窗口」；会话空闲时两种模式都是立即起一轮，没区别。

| 谁 | 怎么写 |
|---|---|
| 默认（微信、`mailbox-send`、pi-auto 的 timer/nudge/bg-done） | 不写，用 `steer` |
| 必须等这一轮干完（pi-auto 的 `handoff`） | 消息里 `"deliverAs": "followUp"`（或 `mailbox-send --follow-up`） |
| 整个进程回退旧口径 | `PI_MAILBOX_DELIVER=followUp` |

同一批合并的 pi-auto 消息取**最新一条**的时机；写错的值当没写（不吞消息）。

## 发送端

```bash
mailbox-send --list                 # 谁在线、忙闲、cwd、是否自动化托管
mailbox-send --all "消息…"           # 所有在线的手开会话（默认跳过自动化托管会话）
mailbox-send -C ~/some/repo "消息"    # cwd 等于/位于该目录下的会话
mailbox-send --pid 12345 "消息"       # 指定进程
mailbox-send --follow-up "消息…"      # 等这一轮收尾再插（默认下一个窗口就插）
mailbox-send -n …                   # 干跑，只打印会投给谁
```

也可以自己写文件（协议就是这个目录约定），例如微信网关的 `src/mailbox.ts`：
`inbox/<pid>/<ts>-<seq>-<rand>.json` —— 文件名即投递顺序（插件按文件名排序投放）。

## 安装

```bash
pi install npm:pi-mailbox
# 或本机开发：软链进扩展目录
ln -s ~/pi-plugins/pi-mailbox ~/.pi/agent/extensions/pi-mailbox
```

## 边界

- 只在交互会话工作；一次投递等于一句「用户插话」，不会自动回滚、不会替代会话自己的续轮（那是 `grow_loop` 的事）。
- 名册里的 `busy` 只是提示，投递不排队等待空闲（`steer`/`followUp` 本身就是排队语义）。

## 测试

```bash
npm test   # node --test 'test/*.test.mjs'
```

覆盖：rpc 会话必须进名册、无 UI 会话不进名册、旧 ctx 失效不刷错误日志、过期件不注入且留痕、
投递时机（默认 `steer` / 消息自带 `deliverAs` / `PI_MAILBOX_DELIVER`）、防丢消息与收件箱卫生、同批合并与去重。

## 跨仓契约怎么跑（`bin/contract-check.mjs`）

`contract.md` 里的 5 份 `mailboxRoot()`、`pi-auto` 状态根、`plan.json` 版本闸、wechat vendor 版本/探针、
handoff auto 前置判据、write-guard 截断兜底 —— 13 条跨仓不变量由一条脚本机检（只读源码/import 模块做行为
断言，不联网、不改产品代码，临时目录一律 `mkdtemp`）：

```bash
node pi-mailbox/bin/contract-check.mjs     # 0 全 PASS / 1 有 FAIL / 77 诚实 SKIP
```

- **必须在 pi-plugins 检出里跑**：脚本从自身位置向上找同时含 `registry.tsv` 与 `pi-agent-handoff/` 的目录当根，
  找到才做真检查；单仓 clone / CI 里找不到 ⇒ 打印 `SKIP` 并 `exit 77`，**不是假 PASS**。
- 5 个写方仓（本仓 / pi-auto / pi-session-lock / pi-session-follow / pi-wechat-gateway）的 CI 各带一步
  `node … || [ $? -eq 77 ]`：CI 是单仓 checkout、没有兄弟目录，所以那里恒为 77 SKIP，本机才真跑。
- 阴性对照（证明它会红）：临时把任一写方 `mailboxRoot()` 的优先级改坏（例如把 `PI_WECHAT_MAILBOX` 提到
  `PI_MAILBOX_DIR` 前面）⇒ `FAIL C1 五方 mailboxRoot 行为同式` + 退出码 1；还原后回到 `pass=13 fail=0`。
