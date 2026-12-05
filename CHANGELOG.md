# Changelog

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
