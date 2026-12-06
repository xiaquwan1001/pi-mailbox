# Changelog

## Unreleased

- 新增 `bin/contract-check.mjs`：**跨仓契约 gate**（13 条，源自 2026-12-05 的 C1–C13，删掉退役插件
  pi-sub-view / pi-sessions-index / pi-undo / pi-review-chain 的 7 条）。检查 5 份 `mailboxRoot()` 行为同式、
  `contract.md` 与读方 `CONTRACT_VERSION` 一致、`core.mjs` 的 `CORE_API_VERSION`、`pi-auto` 的 `autoRoot()`
  与 bash↔TS 三路径逐字一致、`plan.json` v>2 拒写与未知顶层键保留、wechat vendor 精确版本+探针、
  handoff auto 前置判据、write-guard 缺 `truncation` 按截断。从脚本自身位置向上找 `pi-plugins` 根，
  找不到（单仓 clone / CI）打印 `SKIP` 并 `exit 77`，不假 PASS；阴性对照：改坏一份 `mailboxRoot()` 优先级即 `FAIL`。
- 5 个写方仓（本仓 / pi-auto / pi-session-lock / pi-session-follow / pi-wechat-gateway）CI 各加一步
  `node … || [ $? -eq 77 ]`：CI 单仓 checkout 恒为 77 SKIP，本机 `~/pi-plugins` 下才是真检查。
- README 新增「跨仓契约怎么跑」一节。

## 0.4.1 — 2026-12-06

- 新增 `.github/workflows/ci.yml`（单独 clone 时跨包契约用例诚实 SKIP，其余照跑）。
- **跨包契约测试修复**：写方 #4 在 2026-12-06 从 `pi-session-lock/follow.mjs` 拆到 `pi-session-follow/lib/mailbox.js`，`test/contract.test.mjs` 仍 import 旧路径 ⇒ `npm test` 直接 `ERR_MODULE_NOT_FOUND`、整份「4 写方 → 读方」对拍不再运行。现改为「先按包名 `pi-session-follow/mailbox` 解析、退回同 checkout 兄弟目录」；写方模块缺失时该条用例**诚实 SKIP**（不假红、不拿桩数据假绿）。`contract.md` 的写方表同步改到新位置。测试 17 → 26 条全绿。
- 仓库卫生：`bin/__pycache__/*.pyc` 已从版本库移除，`.gitignore` 补 `__pycache__/`、`*.pyc`（此前每跑一次 Python 就产生二进制 diff）。

## 0.4.0 — 2026-12-05

- **投递时机修正：`followUp` → 默认 `steer`**（用户反馈）。`followUp` 要等 agent「本轮所有工具调用
  跑完、正式收尾」才注入，于是「后台命令结束」这类通知会排在一整轮长活后面 —— 信箱里越堆越多，
  时效性全丢（实测一条 bg-done 通知等了一整轮）。现在忙时在**下一个窗口**（当前 assistant turn 的
  工具调用跑完、下一次 LLM 调用之前）就进上下文；会话空闲时两种模式都是立即起一轮，没区别。
- 新增可选字段 `deliverAs`（`"steer"` / `"followUp"`）+ 环境变量 `PI_MAILBOX_DELIVER`：
  优先级「消息 > env > steer」，写错的值当没写（不丢消息）。同批合并的 pi-auto 消息取最新一条的时机。
  `contract.md` §2 新增字段与读方语义 6，`contractVersion` 不变（加字段 = 兼容变更）。
- `bin/mailbox-send`：新增 `--follow-up` / `--steer`（不写则不落字段，跟读方默认）。
- 新增导出 `resolveDeliverAs(message, env)`（纯函数），`test/presence.test.mjs` 断言三种优先级 +
  `delivered.log` 里记上了 `deliverAs`。

## 0.3.0 — 2026-12-05

- **信箱根单一真源**（审计 §1.1）：新增导出 `mailboxRoot(env)` —— `PI_MAILBOX_DIR` > 旧名
  `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`；默认仍不跟
  `PI_CODING_AGENT_DIR`，不迁移任何已有数据。`index.ts` 的四个路径常量与 `bin/mailbox-send`
  都改走它（此前读方硬编码 home，任一方设了覆盖名就「发了没反应」）。
- 新增 `contract.md`（`contractVersion: 1`）：presence / inbox 字段表（必填、可选、未知字段策略）、
  写方清单、时间戳口径。
- 读方在 `session_start` 做一次契约自检（`selfCheckMailbox()`）：目录可创建 + presence 可解析 +
  `contractVersion` 一致。**版本漂移与缺字段只算提示**（`SelfCheckResult.notes` → `logs/contract-selfcheck-note.log`，
  不弹窗、不计入 `ok=false`）：滚动升级期活着的旧进程会一直写旧名册，按失败处理就是每次 `reload` 弹一次且永不消失。
  `problems`（目录不可创建 / presence 不可解析 / 缺必填字段 / 版本字段非整数）才 `ui.notify` 一次 +
  写 `logs/error.log`（`where:"contract-selfcheck"`），绝不抛。presence 新增 `contractVersion` 字段。
- 新增导出 `isExpired(message, now)`：把 `drainInbox` 里原来内联的过期判据抽成纯函数，
  跟 `planDelivery` 一样可被跨包用例直接断言（语义不变）。
- `mailboxRoot()` 现在展开取值里的 `~` / `~/…` 前缀（与 `bin/mailbox-send` 的 `os.path.expanduser` 同式；
  `~user` 不支持）：此前 `PI_MAILBOX_DIR=~/mbox` 在 TS 侧是字面量 `<cwd>/~/mbox`，与 Python 写方不是同一个目录。
- `bin/mailbox-send` 的 `ts` 改写成与 TS 侧完全同口径的 ISO-8601 UTC（毫秒 + `Z`，
  `datetime.now(timezone.utc).isoformat(timespec="milliseconds")`），`contract.md` §3 只留这一种表述。
- `test/contract.test.mjs`：4 个写方**真实落盘**的 payload（mailbox-send 真跑 Python，其余直接 import 写方函数）
  → `planDelivery()`，断言全额投递 / 去重 / 过期三条语义；写方一改字段名这条就红。
  另加自检的版本漂移用例（缺字段/旧版本/新版本 ⇒ 仅 notes；不可解析/非整数 ⇒ problems）。

## 0.2.0 — 2026-12-05

- 同批到达的 pi-auto 消息**合成一条**只起一轮（`planDelivery`）；`dedupeKey` 相同的只留最新
  （2026-12-05 事故：6 条计时器消息让同一件事被叫了 4 次）。
- `bin/mailbox-send` 收进本仓（`package.json` 的 `bin`），此前它只存在于 `~/.pi/agent/bin/`，
  npm 装下来的包没有任何可用入口。
- 修**投递失败丢消息**：整批先改名 `.delivering` 认领，`singles` 循环第一次失败就 `break`，
  剩余已认领文件既不发也不放回，而扫描只认 `*.json` ⇒ 永久滞留。现在这一轮没投出去的
  一律放回收件箱，下一轮重试。
- 新增收件箱卫生 `collectInboxGarbage()`（每次 drain 顺手跑一次）：
  认领超过 10 分钟的 `.json.delivering` 放回重投；`.bad/.expired/.dropped` 证据文件留 7 天；
  死 pid 的 `inbox/<pid>/` 目录留 1 天（审计实测 576 个死目录、5.4 MB，此前零清理）。

## 0.1.0

- 首个版本：presence 名册（每 15s 心跳）+ `inbox/<pid>/*.json` 文件信箱，
  插件每 4s 扫描并用 `sendUserMessage(deliverAs="followUp")` 注入；`expiresAt` 拦住过期指令；
  `tui` 与 `rpc` 都进名册（pi-web 走 rpc）。
