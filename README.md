# pi-mailbox

**给正在跑的交互式 pi 会话递一句话。** 外部脚本（夜间收尾、watchdog、微信网关、手工 nudge）把一个 JSON
落进文件信箱，插件在 4 秒内用 `pi.sendUserMessage(text, { deliverAs: "followUp" })` 注入 —— 等同于用户自己
敲了这句话，会真正起一轮；会话忙时排在本轮之后，不打断正在跑的活。

不需要 tmux `send-keys`，也不需要 GUI 焦点。

![mailbox-send](docs/demo.png)

*实机截图：`mailbox-send --help`（名册、投递目标、选项与实现）。*

## 机制

```
名册：~/.pi/agent/mailbox/presence/<pid>.json     pid / sessionId / sessionFile / cwd / mode / boot / busy / heartbeatAt
                 ▲ 每 15s 刷新，退出即删
投递：~/.pi/agent/mailbox/inbox/<pid>/*.json      { text, from, ts, expiresAt? }
                 │ 每 4s 扫描 → 先改名认领（.delivering）再注入，失败放回，不重复投递
                 ▼
            该会话上下文（followUp）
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

## 发送端

```bash
mailbox-send --list                 # 谁在线、忙闲、cwd、是否自动化托管
mailbox-send --all "消息…"           # 所有在线的手开会话（默认跳过自动化托管会话）
mailbox-send -C ~/some/repo "消息"    # cwd 等于/位于该目录下的会话
mailbox-send --pid 12345 "消息"       # 指定进程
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
- 名册里的 `busy` 只是提示，投递不排队等待空闲（`followUp` 本身就是排队语义）。

## 测试

```bash
npm test   # node --test 'test/*.test.mjs'
```

覆盖：rpc 会话必须进名册、无 UI 会话不进名册、旧 ctx 失效不刷错误日志、过期件不注入且留痕。
