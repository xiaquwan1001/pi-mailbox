/**
 * pi-mailbox —— 让外部脚本（夜间收尾、watchdog、手工 nudge）能给**交互式** pi 会话递一句话，
 * 而不是只能在 tmux 里 send-keys 或弹一个 gnome 通知。
 *
 * 背景（2026-11-25）：`~/.pi/boot-agents/wrapup.sh` 23:00 的收尾通知只对 tmux 托管会话
 * （`boot-*`）走 `nudge.sh`；用户自己在终端里开的 pi 会话它够不着，只能弹桌面通知提醒人。
 * 需求是「直接注入一条会话消息到那个 agent 窗口」。
 *
 * 机制（进程内插件 + 文件信箱，不依赖 tmux/tty/输入法）：
 *   1. 每个 TUI 会话写一份在线名册 `<mailboxRoot()>/presence/<pid>.json`
 *      （pid / sessionId / sessionFile / cwd / 是否自动化托管 / 心跳时间），每 15s 刷新，退出时删除。
 *   2. 外部脚本 `bin/mailbox-send` 往 `<mailboxRoot()>/inbox/<pid>/` 落一个 JSON 文件。
 *   3. 本插件每 4s 扫自己的收件箱，读到就用 `pi.sendUserMessage(text, { deliverAs })` 注入 ——
 *      等同于用户自己敲这句话（会真正起一轮）。`deliverAs` 默认 `"steer"`：忙时在**下一个窗口**
 *      （当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前）就进上下文，不等 agent 收尾；
 *      需要「等这轮干完再说」的发送方写 `deliverAs: "followUp"`（见 `resolveDeliverAs()`）。
 *
 * 边界：
 *   - 只在有 UI 的会话注册（`tui` 与 `rpc`；pi-web 就是 rpc）；`pi -p` / `json` 模式不留名册。
 *   - 子代理进程默认不加载 ambient 扩展，因此天然收不到外部消息。
 *   - 自动化托管会话（tmux 里的 `boot-*`）照样留名册（标 `boot: true`），但发送方默认跳过它们
 *     （那些会话走 `nudge.sh` 的 tmux 通道，避免同一句话投递两次）。
 *   - 任何异常都吞掉并写 `mailbox/logs/error.log`：绝不因为信箱坏了影响会话本身。
 *
 * 目录根与两类文件的字段表在本仓 `contract.md`（contractVersion: 1）：根只由 `mailboxRoot()` 解析，
 * 5 个写方（mailbox-send / pi-auto / pi-wechat-gateway / pi-session-lock / 外部脚本）都指向它。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * 契约版本（真源是 `contract.md`）。读方在 session_start 拿它与磁盘上的 presence 比对：
 * 真失败（见 `SelfCheckResult.problems`）只 notify 一次 + 记日志，版本漂移只记提示，绝不抛异常。
 */
export const CONTRACT_VERSION = 1;

/**
 * `~` / `~/x` 展开成 `<home>/x`（与 `bin/mailbox-send` 的 `os.path.expanduser` 同式；`~user` 不支持，原样返回）。
 * 不展开的话 `PI_MAILBOX_DIR=~/mbox` 在 TS 侧是字面量目录 `<cwd>/~/mbox`，与 Python 写方算的不是一个地方。
 */
function expandHomeTilde(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

/**
 * 信箱根 —— 唯一的解析口径（契约 D1）：
 *   `PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`
 * 两个旧名只作**只读别名**（写方历史上各设一个，读方不认它们 ⇒「发了没反应」）。
 * 默认**不跟** `PI_CODING_AGENT_DIR`：保持现状，不迁移任何已有数据。
 * `~` 前缀两侧都展开（Python `expanduser` / TS `os.homedir()`），否则同一个变量两边落点不同。
 */
export function mailboxRoot(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
	return expandHomeTilde(
		env.PI_MAILBOX_DIR?.trim() ||
			env.PI_AUTO_MAILBOX_DIR?.trim() ||
			env.PI_WECHAT_MAILBOX?.trim() ||
			path.join(os.homedir(), ".pi", "agent", "mailbox"),
	);
}

const MAILBOX = mailboxRoot();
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
	/** 发送方指定的投递时机：`"steer"`（下一个窗口，默认）/ `"followUp"`（等本轮收尾）。 */
	deliverAs?: string | null;
};

export type DeliverAs = "steer" | "followUp";

function normalizeDeliverAs(raw: unknown): DeliverAs | undefined {
	const value = String(raw ?? "").trim().toLowerCase();
	if (value === "steer") return "steer";
	if (value === "followup" || value === "follow-up" || value === "follow_up") return "followUp";
	return undefined;
}

/**
 * 这条消息什么时候进上下文（2026-12-05 用户反馈修正）。
 *
 * 旧口径一律 `followUp`：它要等 agent「这一轮所有工具调用跑完、正式收尾」才注入，于是
 * 「后台命令结束」这种通知会排在一整轮长活后面 —— 信箱积压、失去时效性（实测一条 bg-done 通知
 * 等了整轮 40 分钟）。`steer` 是 pi 的默认口径：当前 assistant turn 的工具调用跑完、下一次 LLM
 * 调用之前就注入，即「下一个窗口」；空闲时两者都立即起一轮，没有区别。
 *
 * 优先级：消息自带 `deliverAs` > 环境变量 `PI_MAILBOX_DELIVER` > `"steer"`。
 * 写错的值一律当没写（老写方没有这个字段，不能因为读方升级就吞消息）。
 */
export function resolveDeliverAs(
	message: InboxMessage,
	env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): DeliverAs {
	return normalizeDeliverAs(message.deliverAs) ?? normalizeDeliverAs(env.PI_MAILBOX_DELIVER) ?? "steer";
}

export type InboxItem = { file: string; message: InboxMessage };

/**
 * 过期判据（纯函数，跨包用例直接断言）：发送方写明 `expiresAt` 且已过就扣下，不自作主张执行。
 * 缺字段/解析不出 = 不过期（老写方没有这个字段，不能因为升级读方就吞消息）；
 * 无时区的历史写法按**本地时间**解释（契约「时间戳」节）。
 */
export function isExpired(message: InboxMessage, now: number = Date.now()): boolean {
	const expiresAt = Date.parse(String(message.expiresAt ?? ""));
	return Number.isFinite(expiresAt) && now > expiresAt;
}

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
/** 已认领（`.delivering`）但这么久没投出去 = 认领它的进程死了，放回收件箱重投。 */
const DELIVERING_STALE_MS = 10 * 60_000;
/** 证据文件（.bad/.expired/.dropped）的保留期。 */
const GARBAGE_AGE_MS = 7 * 86_400_000;
/** 死 pid 收件箱目录的保留期：进程没了就没人再来投它，留一天给人看现场足够。 */
const DEAD_INBOX_AGE_MS = 86_400_000;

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

/** presence 里读方真正依赖的必填字段（与 `contract.md` 的 presence 表一致）。 */
const PRESENCE_REQUIRED = ["pid", "cwd", "heartbeatAt"] as const;

/**
 * 自检结果两条通道：`problems` = 真失败（调用方 notify 一次），
 * `notes` = 非失败提示（版本漂移/兼容期旧写方，只记日志，不计入 `ok`）。
 * 分开的原因（2026-12-05）：滚动升级期活着的旧进程会一直写缺席 `contractVersion` 的名册，
 * 若算 problem，每次 `reload` 都弹一次且永远不消失 —— 响亮失败退化成噪声。
 */
export type SelfCheckResult = { ok: boolean; problems: string[]; notes: string[] };

/**
 * 契约自检（`session_start` 跑一次，见 `contract.md`）：目录可创建 + presence 可解析 + 版本一致。
 * 纯读 + mkdir，**不抛**；问题逐条返回，调用方负责 notify 与记日志。
 * 只看**活 pid** 的名册条目：死 pid 的残留文件是垃圾（`bin/mailbox-send` 会清），不算契约漂移。
 *
 * 版本判定（contract.md §5）：缺 `contractVersion`（兼容期/旧写方）与整数版本 ≠ 本读方都只是
 * **提示**；只有「有值但不是整数」算失败。
 */
export function selfCheckMailbox(
	root: string = MAILBOX,
	version: number = CONTRACT_VERSION,
	isAlive: (pid: number) => boolean = pidAlive,
): SelfCheckResult {
	const problems: string[] = [];
	const notes: string[] = [];
	for (const sub of ["presence", "inbox", "logs"]) {
		try {
			fs.mkdirSync(path.join(root, sub), { recursive: true });
		} catch (error) {
			problems.push(`目录不可创建 ${sub}: ${String(error)}`);
		}
	}
	let names: string[] = [];
	try {
		names = fs.readdirSync(path.join(root, "presence")).filter((f) => f.endsWith(".json"));
	} catch (error) {
		problems.push(`presence 目录不可读: ${String(error)}`);
		return { ok: false, problems, notes };
	}
	for (const name of names) {
		const pid = Number(name.replace(/\.json$/, ""));
		if (Number.isInteger(pid) && pid > 0 && !isAlive(pid)) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(fs.readFileSync(path.join(root, "presence", name), "utf-8"));
		} catch {
			problems.push(`presence 不可解析: ${name}`);
			continue;
		}
		const missing = PRESENCE_REQUIRED.filter((key) => entry[key] == null || entry[key] === "");
		if (missing.length) problems.push(`presence 缺必填字段(${missing.join("/")}): ${name}`);
		const raw = entry.contractVersion;
		if (raw == null || raw === "") {
			// 滚动升级期：活着的旧进程由旧 writePresence 写名册，天生没这个字段（且每 15s 重写）。
			notes.push(`presence 缺 contractVersion（兼容期/旧写方）: ${name}`);
		} else if (typeof raw !== "number" || !Number.isInteger(raw)) {
			problems.push(`presence 契约版本不是整数(${String(raw)}): ${name}`);
		} else if (raw > version) {
			notes.push(`有会话在跑更新版本的插件（presence 契约版本 ${raw} > 本读方 ${version}，重启它们即可消除）: ${name}`);
		} else if (raw < version) {
			notes.push(`presence 契约版本 ${raw} < 本读方 ${version}（旧写方，重启它们即可消除）: ${name}`);
		}
	}
	return { ok: problems.length === 0, problems, notes };
}

/** pid 还活着吗？EPERM 也算活着（别人的进程）。 */
function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** 文件/目录的 mtime；取不到按“现在”算（宁可晚删，不可误删）。 */
function mtimeOf(target: string): number {
	try {
		return fs.statSync(target).mtimeMs;
	} catch {
		return Date.now();
	}
}

/**
 * 收件箱卫生（2026-12-05 审计）：
 *   1. 认领后进程被杀 ⇒ `<name>.json.delivering` 永远不会被重新看到，超时放回 `.json` 重投（过期件会在投递前被扣下）；
 *   2. `.bad/.expired/.dropped` 证据文件与死 pid 的收件箱目录无界增长（实测 576 个死目录），超过保留期清理。
 */
export function collectInboxGarbage(
	inboxRoot: string = INBOX_DIR,
	now: number = Date.now(),
	isAlive: (pid: number) => boolean = pidAlive,
): { requeued: number; removedDirs: number; removedFiles: number } {
	const result = { requeued: 0, removedDirs: 0, removedFiles: 0 };
	let dirs: string[];
	try {
		dirs = fs.readdirSync(inboxRoot);
	} catch {
		return result;
	}
	for (const name of dirs) {
		const dir = path.join(inboxRoot, name);
		let entries: string[];
		try {
			if (!fs.statSync(dir).isDirectory()) continue;
			entries = fs.readdirSync(dir);
		} catch {
			continue;
		}
		const pid = Number(name);
		let newest = mtimeOf(dir);
		for (const entry of entries) {
			const full = path.join(dir, entry);
			newest = Math.max(newest, mtimeOf(full));
			if (entry.endsWith(".json.delivering")) {
				if (now - mtimeOf(full) < DELIVERING_STALE_MS) continue;
				try {
					fs.renameSync(full, full.slice(0, -".delivering".length));
					result.requeued += 1;
				} catch {
					/* 别的进程刚投掉 */
				}
				continue;
			}
			if (!/\.(bad|expired|dropped)$/.test(entry)) continue;
			if (now - mtimeOf(full) < GARBAGE_AGE_MS) continue;
			try {
				fs.rmSync(full, { force: true });
				result.removedFiles += 1;
			} catch {
				/* ignore */
			}
		}
		// 死 pid 的目录：谁也不会再来投它，过期后整个删掉
		if (!isAlive(pid) && now - newest >= DEAD_INBOX_AGE_MS) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
				result.removedDirs += 1;
			} catch {
				/* ignore */
			}
		}
	}
	return result;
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
			// 写方标自己的契约版本：读方拿它自检，对不上就报一次（契约.md 的「未知字段策略」）
			contractVersion: CONTRACT_VERSION,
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

/** 把已认领的文件放回收件箱（下一轮再试）；失败就留着，别让异常吃掉整批。 */
function requeueClaimed(inboxDir: string, claimed: string | undefined, name: string): void {
	if (!claimed) return;
	try {
		fs.renameSync(claimed, path.join(inboxDir, name));
	} catch {
		/* 已被释放/删掉 */
	}
}

/** 投递收件箱里所有消息；返回本轮投递条数。 */
function drainInbox(pi: ExtensionAPI): number {
	const inboxDir = state.inboxDir;
	if (!inboxDir) return 0;
	try {
		collectInboxGarbage();
	} catch {
		/* 卫生动作失败不影响投递 */
	}
	let files: string[];
	try {
		files = fs.readdirSync(inboxDir).filter((f) => f.endsWith(".json"));
	} catch {
		return 0;
	}
	// 两阶段：先整批「认领 + 解析」（认领 = 改名 .delivering，抛错不会被重复投递），
	// 再用 planDelivery 决定这一批发几条 —— 同批到达的 pi-auto 消息合成一条只起一轮。
	const claimedByFile = new Map<string, string>();
	const messageByFile = new Map<string, InboxMessage>();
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
		if (isExpired(message)) {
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
		messageByFile.set(name, message);
	}
	if (!items.length) return 0;

	const plan = planDelivery(items);
	let delivered = 0;
	const send = (text: string, from: string, consumed: string[], deliverAs: DeliverAs): boolean => {
		try {
			// steer（默认）：忙时在下一个窗口（当前 turn 的工具调用跑完后、下次 LLM 调用前）就注入，
			// 等同用户插话；空闲时直接起一轮。followUp：等本轮收尾（发送方显式要求时才用）。
			pi.sendUserMessage(text, { deliverAs });
			for (const f of consumed) {
				const claimed = claimedByFile.get(f);
				if (claimed) fs.rmSync(claimed, { force: true });
			}
			delivered += 1;
			state.delivered += 1;
			logLine("delivered", { pid: process.pid, from, deliverAs, chars: text.length, items: consumed.length, text: text.slice(0, 200) });
			return true;
		} catch (error) {
			if (isStaleCtx(error)) {
				teardown("stale-ctx:sendUserMessage");
				return false;
			}
			logLine("error", { where: "sendUserMessage", error: String(error) });
			for (const f of consumed) requeueClaimed(inboxDir as string, claimedByFile.get(f), f); // 放回收件箱，下一轮再试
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
		if (!send(text, it.message.from ?? "", [it.file], resolveDeliverAs(it.message))) break;
	}
	if (plan.merged) {
		// 合并批的时机跟「最新那一条」走：同批里若有发送方显式写的 deliverAs（如 handoff 用 followUp），
		// 以最后到达的那条为准，避免一次合并把「等收尾」抬成「插进当前轮」。
		const newest = [...plan.merged.files].reverse().map((f) => messageByFile.get(f)).find(Boolean);
		send(plan.merged.text, "pi-auto", plan.merged.files, resolveDeliverAs(newest ?? {}));
	}
	// 已经认领但这一轮没投出去（send 失败 break / 合并失败）的，一律放回：
	// 否则它们以 `.json.delivering` 留在磁盘上，扫描只看 `*.json` ⇒ 消息永久丢失。
	for (const [name, claimed] of claimedByFile) {
		if (!fs.existsSync(claimed)) continue;
		requeueClaimed(inboxDir, claimed, name);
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
			// 契约自检：只在这里报一次，绝不抛（信箱坏了不能影响会话本身）
			const check = selfCheckMailbox();
			// 版本漂移/兼容期旧写方只算提示：每次 reload 都弹窗等于把「响亮失败」降级成噪声。
			if (check.notes.length) {
				logLine("contract-selfcheck-note", { where: "contract-selfcheck", contractVersion: CONTRACT_VERSION, notes: check.notes.slice(0, 20) });
			}
			if (!check.ok) {
				logLine("error", { where: "contract-selfcheck", contractVersion: CONTRACT_VERSION, problems: check.problems.slice(0, 20) });
				try {
					const more = check.problems.length > 3 ? ` …（共 ${check.problems.length} 项，详见 ${path.join(LOG_DIR, "error.log")}）` : "";
					ctx.ui.notify(`pi-mailbox 契约自检未通过（contractVersion=${CONTRACT_VERSION}）：${check.problems.slice(0, 3).join("；")}${more}`, "warning");
				} catch {
					/* notify 本身失败也不再追 */
				}
			}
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