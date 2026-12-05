/**
 * pi-mailbox —— 让外部脚本（夜间收尾、watchdog、手工 nudge）能给**交互式** pi 会话递一句话，
 * 而不是只能在 tmux 里 send-keys 或弹一个 gnome 通知。
 *
 * 背景（2026-11-25）：`~/.pi/boot-agents/wrapup.sh` 23:00 的收尾通知只对 tmux 托管会话
 * （`boot-*`）走 `nudge.sh`；用户自己在终端里开的 pi 会话它够不着，只能弹桌面通知提醒人。
 * 需求是「直接注入一条会话消息到那个 agent 窗口」。
 *
 * 机制（进程内插件 + 文件信箱，不依赖 tmux/tty/输入法）：
 *   1. 每个 TUI 会话写一份在线名册 `~/.pi/agent/mailbox/presence/<pid>.json`
 *      （pid / sessionId / sessionFile / cwd / 是否自动化托管 / 心跳时间），每 15s 刷新，退出时删除。
 *   2. 外部脚本 `bin/mailbox-send` 往 `~/.pi/agent/mailbox/inbox/<pid>/` 落一个 JSON 文件。
 *   3. 本插件每 4s 扫自己的收件箱，读到就用 `pi.sendUserMessage(text, {deliverAs:"followUp"})`
 *      注入 —— 等同于用户自己敲这句话（会真正起一轮），忙时排在本轮之后，不打断在跑的活。
 *
 * 边界：
 *   - 只在有 UI 的会话注册（`tui` 与 `rpc`；pi-web 就是 rpc）；`pi -p` / `json` 模式不留名册。
 *   - 子代理进程默认不加载 ambient 扩展，因此天然收不到外部消息。
 *   - 自动化托管会话（tmux 里的 `boot-*`）照样留名册（标 `boot: true`），但发送方默认跳过它们
 *     （那些会话走 `nudge.sh` 的 tmux 通道，避免同一句话投递两次）。
 *   - 任何异常都吞掉并写 `mailbox/logs/error.log`：绝不因为信箱坏了影响会话本身。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const MAILBOX = path.join(os.homedir(), ".pi", "agent", "mailbox");
const PRESENCE_DIR = path.join(MAILBOX, "presence");
const INBOX_DIR = path.join(MAILBOX, "inbox");
const LOG_DIR = path.join(MAILBOX, "logs");
const POLL_MS = 4000;
const HEARTBEAT_MS = 15000;

type InboxMessage = {
	text?: string;
	from?: string;
	ts?: string;
	expiresAt?: string;
	/** pi-auto 写的：这条属于哪个工作目录（同 cwd 的一次工作 → 只叫一轮）。 */
	cwd?: string | null;
	/** pi-auto 写的：timer / nudge / idle / handoff。 */
	kind?: string | null;
	/** pi-auto 写的：同 key 的未投递件只留一条。 */
	dedupeKey?: string | null;
};

export type InboxItem = { file: string; message: InboxMessage };

export type DeliveryPlan = {
	/** 逐条投递（与你来信时的顺序、原文一致）。 */
	singles: InboxItem[];
	/** 同一批到达的 pi-auto 消息合成一条：只起一轮，不把会话叫 N 次。 */
	merged: { text: string; files: string[] } | null;
	/** 同 dedupeKey 的重复件 / 空件：扣下并留痕。 */
	dropped: { file: string; reason: string }[];
};

/**
 * 决定这一批信箱文件怎么投。
 *
 * 2026-12-05 事故：一轮忙完后信箱里躺着 6 条 pi-auto 计时器消息（dueAt 挤在 15 分钟内），
 * 于是同一件事被叫 4 次、每次都从头核一遍状态。消息本身没写错，错在一次投递拆成 N 轮。
 * 这里把「同一来源（pi-auto）同批到达」的合成一条；其他来源（微信网关等）一律原样单发。
 */
export function planDelivery(items: InboxItem[]): DeliveryPlan {
	const dropped: DeliveryPlan["dropped"] = [];
	const live: InboxItem[] = [];
	// dedupeKey：同 key 只留最新（ts 越大越新；ts 相同看文件名，pi-auto 用毫秒前缀命名）
	const newest = new Map<string, InboxItem>();
	for (const it of items) {
		const key = String(it.message.dedupeKey ?? "");
		if (!key || it.message.from !== "pi-auto") {
			live.push(it);
			continue;
		}
		const prev = newest.get(key);
		if (!prev) {
			newest.set(key, it);
			live.push(it);
			continue;
		}
		// x 是否比 y 新：先看 ts，再退回文件名（pi-auto 用毫秒前缀命名，字典序=时间序）
		const isNewerThan = (x: InboxItem, y: InboxItem) => {
			const tx = Date.parse(String(x.message.ts ?? ""));
			const ty = Date.parse(String(y.message.ts ?? ""));
			if (Number.isFinite(tx) && Number.isFinite(ty) && tx !== ty) return tx > ty;
			return x.file > y.file;
		};
		if (isNewerThan(it, prev)) {
			newest.set(key, it);
			const idx = live.indexOf(prev);
			if (idx >= 0) live.splice(idx, 1);
			live.push(it);
			dropped.push({ file: prev.file, reason: `dedupe:${key}` });
		} else {
			dropped.push({ file: it.file, reason: `dedupe:${key}` });
		}
	}
	const auto = live.filter((it) => it.message.from === "pi-auto");
	const merged =
		auto.length >= 2
			? {
					text:
						`【pi-auto 汇总 ${auto.length} 条】同一批到达（多半是同一轮里排的几个到点唤起），按顺序处理：\n` +
						auto.map((it, i) => `${i + 1}) ${String(it.message.text ?? "").trim()}`).join("\n"),
					files: auto.map((it) => it.file),
			  }
			: null;
	const mergedFiles = new Set(merged?.files ?? []);
	return {
		// 非 pi-auto 的（微信网关/手工 nudge）顺序不变；被合并的 pi-auto 件不再单发
		singles: live.filter((it) => !mergedFiles.has(it.file)),
		merged,
		dropped,
	};
}

// `expiresAt`（可选，ISO）：发送方限定这条消息的有效期。进程被杀的会话会把消息留在 `inbox/<pid>/`，
// pid 一旦被新会话复用，这条旧指令就会像「刚收到」一样注入 —— 所以过期的直接扣下 + 留痕（logs/expired.log）。

/** 当前交互会话的运行时状态；ticker 与事件共用这一份。 */
type MailboxState = {
	ctx?: ExtensionContext;
	startedAt: string;
	presenceFile?: string;
	inboxDir?: string;
	timer?: NodeJS.Timeout;
	heartbeat?: NodeJS.Timeout;
	delivered: number;
};

const state: MailboxState = { startedAt: new Date().toISOString(), delivered: 0 };

const LOG_MAX_BYTES = 2 * 1024 * 1024;

function logLine(kind: string, fields: Record<string, unknown>): void {
	try {
		fs.mkdirSync(LOG_DIR, { recursive: true });
		const file = path.join(LOG_DIR, `${kind}.log`);
		// 2026-12-04：stale-ctx 每 2.5s 一条，error.log 涨到 112MB。宁可轮转掉也不能无界。
		try {
			if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
		} catch {
			/* 文件不存在 */
		}
		fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...fields })}\n`);
	} catch {
		/* 日志失败不影响主流程 */
	}
}

function ensureDirs(): void {
	for (const dir of [PRESENCE_DIR, INBOX_DIR, LOG_DIR]) fs.mkdirSync(dir, { recursive: true });
}

/** 会话被替换/重载后旧 ctx 会失效：立刻摘掉 timer 与名册，别每 2.5s 写一条错误。 */
function teardown(reason: string): void {
	if (state.timer) {
		clearInterval(state.timer);
		state.timer = undefined;
	}
	if (state.heartbeat) {
		clearInterval(state.heartbeat);
		state.heartbeat = undefined;
	}
	if (state.presenceFile) {
		try {
			fs.rmSync(state.presenceFile, { force: true });
		} catch {
			/* ignore */
		}
		state.presenceFile = undefined;
	}
	state.inboxDir = undefined;
	state.ctx = undefined;
	logLine("teardown", { reason });
}

function isStaleCtx(error: unknown): boolean {
	return /stale after session replacement or reload/i.test(String(error));
}

function writePresence(pi: ExtensionAPI): void {
	const ctx = state.ctx;
	if (!ctx || !state.presenceFile) return;
	try {
		ensureDirs();
		const payload = {
			pid: process.pid,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile() ?? null,
			cwd: ctx.sessionManager.getCwd() || ctx.cwd,
			name: pi.getSessionName() ?? null,
			mode: ctx.mode,
			// 自动化托管会话的判据（wrapup/watchdog 用的同一批环境变量）
			boot: Boolean(process.env.PI_BOOT_SESSION_ID || process.env.PI_GUARD_DIR || process.env.PI_RUN_DIR),
			bootSession: process.env.PI_BOOT_SESSION_ID ?? null,
			tmux: Boolean(process.env.TMUX),
			busy: !ctx.isIdle(),
			delivered: state.delivered,
			startedAt: state.startedAt,
			heartbeatAt: new Date().toISOString(),
		};
		const tmp = `${state.presenceFile}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
		fs.renameSync(tmp, state.presenceFile);
	} catch (error) {
		if (isStaleCtx(error)) {
			teardown("stale-ctx:writePresence");
			return;
		}
		logLine("error", { where: "writePresence", error: String(error) });
	}
}

/** 投递收件箱里所有消息；返回本轮投递条数。 */
function drainInbox(pi: ExtensionAPI): number {
	const inboxDir = state.inboxDir;
	if (!inboxDir) return 0;
	let files: string[];
	try {
		files = fs.readdirSync(inboxDir).filter((f) => f.endsWith(".json"));
	} catch {
		return 0;
	}
	// 两阶段：先整批「认领 + 解析」（认领 = 改名 .delivering，抛错不会被重复投递），
	// 再用 planDelivery 决定这一批发几条 —— 同批到达的 pi-auto 消息合成一条只起一轮。
	const claimedByFile = new Map<string, string>();
	const items: InboxItem[] = [];
	for (const name of files.sort()) {
		const full = path.join(inboxDir, name);
		let message: InboxMessage;
		try {
			message = JSON.parse(fs.readFileSync(full, "utf-8"));
		} catch (error) {
			logLine("error", { where: "parse", file: name, error: String(error) });
			try {
				fs.renameSync(full, `${full}.bad`);
			} catch {
				/* ignore */
			}
			continue;
		}
		const claimed = `${full}.delivering`;
		try {
			fs.renameSync(full, claimed);
		} catch {
			continue;
		}
		claimedByFile.set(name, claimed);
		// 过期语义（2026-12-05）：发送方（微信网关 / pi-auto 计时器）写明 expiresAt。
		// 进程被杀的会话会把消息留在 `inbox/<pid>/`；pid 被新会话复用时，这条旧指令会像“刚收到”一样注入。
		// 过期就直接扣下，改名留证并记日志，不自作主张执行。
		const expiresAt = Date.parse(String(message.expiresAt ?? ""));
		if (Number.isFinite(expiresAt) && Date.now() > expiresAt) {
			try {
				fs.renameSync(claimed, `${claimed}.expired`);
			} catch {
				fs.rmSync(claimed, { force: true });
			}
			logLine("expired", { pid: process.pid, from: message.from ?? "", expiresAt: message.expiresAt, text: String(message.text ?? "").slice(0, 200) });
			continue;
		}
		if (!(typeof message.text === "string" && message.text.trim())) {
			fs.rmSync(claimed, { force: true });
			continue;
		}
		items.push({ file: name, message });
	}
	if (!items.length) return 0;

	const plan = planDelivery(items);
	let delivered = 0;
	const send = (text: string, from: string, consumed: string[]): boolean => {
		try {
			// followUp：空闲时立刻起一轮，忙时排在本轮工具调用之后（等同用户插话）
			pi.sendUserMessage(text, { deliverAs: "followUp" });
			for (const f of consumed) {
				const claimed = claimedByFile.get(f);
				if (claimed) fs.rmSync(claimed, { force: true });
			}
			delivered += 1;
			state.delivered += 1;
			logLine("delivered", { pid: process.pid, from, chars: text.length, items: consumed.length, text: text.slice(0, 200) });
			return true;
		} catch (error) {
			if (isStaleCtx(error)) {
				teardown("stale-ctx:sendUserMessage");
				return false;
			}
			logLine("error", { where: "sendUserMessage", error: String(error) });
			for (const f of consumed) {
				const claimed = claimedByFile.get(f);
				if (!claimed) continue;
				try {
					fs.renameSync(claimed, path.join(inboxDir as string, f)); // 放回收件箱，下一轮再试
				} catch {
					/* ignore */
				}
			}
			return false;
		}
	};

	for (const it of plan.dropped) {
		const claimed = claimedByFile.get(it.file);
		if (!claimed) continue;
		try {
			fs.renameSync(claimed, `${claimed}.dropped`);
		} catch {
			fs.rmSync(claimed, { force: true });
		}
		logLine("dropped", { pid: process.pid, file: it.file, reason: it.reason });
	}
	for (const it of plan.singles) {
		const text = String(it.message.text ?? "").trim();
		if (!send(text, it.message.from ?? "", [it.file])) break;
	}
	if (plan.merged) {
		send(plan.merged.text, "pi-auto", plan.merged.files);
	}
	return delivered;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		// 交互会话才参与：TUI 与 RPC（pi-web 就是 rpc 模式）。
		// 2026-12-04 之前的 `mode !== "tui"` 会让 pi-web 会话永远不进名册，
		// 微信网关的路由因此只能落 pending（「发了没反应」）。
		if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
		try {
			ensureDirs();
			state.ctx = ctx;
			state.startedAt = new Date().toISOString();
			state.presenceFile = path.join(PRESENCE_DIR, `${process.pid}.json`);
			state.inboxDir = path.join(INBOX_DIR, String(process.pid));
			fs.mkdirSync(state.inboxDir, { recursive: true });
			writePresence(pi);

			state.timer ??= setInterval(() => {
				try {
					writePresence(pi);
					drainInbox(pi);
				} catch (error) {
					logLine("error", { where: "tick", error: String(error) });
				}
			}, POLL_MS);
			state.timer.unref?.();

			state.heartbeat ??= setInterval(() => writePresence(pi), HEARTBEAT_MS);
			state.heartbeat.unref?.();

			drainInbox(pi); // 启动前落在信箱里的消息也要投递
			logLine("presence", { pid: process.pid, cwd: ctx.cwd, mode: ctx.mode });
		} catch (error) {
			logLine("error", { where: "session_start", error: String(error) });
		}
	});

	// sessionId/sessionFile 变了（/resume、改名、切目录）就换 ctx 引用并刷新名册
	pi.on("session_info_changed", (_event, ctx) => {
		state.ctx = ctx;
		writePresence(pi);
	});

	pi.on("session_shutdown", () => teardown("shutdown"));

	// `/mailbox` 只给人看现场：名册里有哪些会话、自己投递过几条
	pi.registerCommand("mailbox", {
		description: "显示 pi-mailbox 名册/自己的收件箱状态（外部脚本用 bin/mailbox-send 投递）",
		handler: async (_args, ctx) => {
			try {
				const entries = fs
					.readdirSync(PRESENCE_DIR)
					.filter((f) => f.endsWith(".json"))
					.map((f) => {
						try {
							return JSON.parse(fs.readFileSync(path.join(PRESENCE_DIR, f), "utf-8"));
						} catch {
							return undefined;
						}
					})
					.filter(Boolean) as Array<Record<string, unknown>>;
				const lines = [
					`名册 ${entries.length} 个交互会话；本进程已投递 ${state.delivered} 条`,
					...entries.map(
						(e) => `  pid ${e.pid}  ${e.boot ? "[自动化]" : "[手开]"}  ${e.busy ? "忙" : "闲"}  ${e.cwd}`,
					),
				];
				ctx.ui.notify(lines.join("\n"), "info");
			} catch (error) {
				ctx.ui.notify(`mailbox 读取失败：${String(error)}`, "error");
			}
		},
	});
}