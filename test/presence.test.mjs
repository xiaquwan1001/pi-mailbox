// pi-mailbox 名册门禁：pi-web 走 `--mode rpc`，若只在 tui 注册，网关就永远找不到会话（2026-12-04 微信入站停在 pending 的原因）。
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function boot({ mode, hasUI, throwStale = false, send, seedPresence }) {
	const home = mkdtempSync(join(tmpdir(), "pi-mailbox-test-"));
	process.env.HOME = home;
	const mod = await import(`../index.ts?t=${Math.random()}`); // 拿一份全新模块实例（PRESENCE_DIR 在加载时确定）
	const handlers = {};
	const sent = [];
	const sentOptions = [];
	const notified = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendUserMessage: (text, options) => {
			sentOptions.push(options);
			if (send) return send(text, sent);
			sent.push(text);
		},
		registerCommand: () => undefined,
	};
	const ctx = {
		mode,
		hasUI,
		cwd: "/tmp/project",
		sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
		isIdle: () => {
			if (throwStale) throw new Error("This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx");
			return true;
		},
		ui: { notify: (text) => notified.push(text) },
	};
	mod.default(pi);
	// 契约自检在 session_start 里跑，预置的名册必须在这之前落盘
	if (seedPresence) {
		mkdirSync(join(home, ".pi", "agent", "mailbox", "presence"), { recursive: true });
		writeFileSync(join(home, ".pi", "agent", "mailbox", "presence", `${seedPresence.pid ?? process.pid}.json`), JSON.stringify(seedPresence));
	}
	await handlers.session_start?.({}, ctx);
	const presenceDir = join(home, ".pi", "agent", "mailbox", "presence");
	const presence = join(presenceDir, `${process.pid}.json`);
	return { home, handlers, presence, presenceDir, sent, sentOptions, notified };
}

test("rpc 会话（pi-web）必须进名册：网关的 presence 路由依赖它", async () => {
	const { home, presence, handlers } = await boot({ mode: "rpc", hasUI: true });
	assert.equal(existsSync(presence), true, "rpc 会话应写入 presence");
	const p = JSON.parse(readFileSync(presence, "utf8"));
	assert.equal(p.mode, "rpc");
	assert.equal(p.cwd, "/tmp/project");
	handlers.session_shutdown();
	assert.equal(existsSync(presence), false, "退出时要删名册");
	rmSync(home, { recursive: true, force: true });
});

test("无 UI 的会话（print/json）不进名册", async () => {
	const { home, presence } = await boot({ mode: "print", hasUI: false });
	assert.equal(existsSync(presence), false);
	rmSync(home, { recursive: true, force: true });
});

test("旧 ctx 失效：不得每 tick 刷错误日志，且立刻摘掉名册", async () => {
	const { home, presence, presenceDir } = await boot({ mode: "tui", hasUI: true, throwStale: true });
	// session_start 时 writePresence 已经踩到 stale → 应已 teardown（无名册、无 timer 刷屏）
	assert.equal(existsSync(presence), false, "stale ctx 不能留下名册");
	const logDir = join(home, ".pi", "agent", "mailbox", "logs");
	const errorLog = join(logDir, "error.log");
	const teardown = join(logDir, "teardown.log");
	assert.equal(existsSync(errorLog), false, "stale 不应写成 error（否则 2.5s 一条，日志能涨到百 MB）");
	assert.equal(existsSync(teardown), true, "应留下 teardown 记录");
	rmSync(presenceDir, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
});

test("过期消息（expiresAt 已过）不注入：进程被杀后 pid 复用不得把旧指令当新消息", async () => {
	const { home, handlers, sent } = await boot({ mode: "tui", hasUI: true });
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const inboxDir = join(home, ".pi", "agent", "mailbox", "inbox", String(process.pid));
	mkdirSync(inboxDir, { recursive: true });
	writeFileSync(join(inboxDir, "old.json"), JSON.stringify({ text: "昨天的指令", from: "wechat:x", ts: new Date(Date.now() - 86_400_000).toISOString(), expiresAt: new Date(Date.now() - 3600_000).toISOString() }));
	writeFileSync(join(inboxDir, "fresh.json"), JSON.stringify({ text: "刚收到", from: "wechat:x", ts: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString() }));
	await handlers.session_start?.({}, {
		mode: "tui",
		hasUI: true,
		cwd: "/tmp/project",
		sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
		isIdle: () => true,
		ui: { notify: () => undefined },
	});
	assert.deepEqual(sent, ["刚收到"], "只投未过期的");
	const logs = join(home, ".pi", "agent", "mailbox", "logs", "expired.log");
	assert.equal(existsSync(logs), true, "过期必须留痕");
	assert.match(readFileSync(logs, "utf8"), /昨天的指令/);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 投递时机（2026-12-05 用户反馈）
// 全口径 followUp 会等「本轮所有工具调用跑完、agent 正式收尾」才插，一条后台命令结束的通知
// 排在一整轮长活后面 ⇒ 信箱积压 + 失去时效性。默认改成 steer（下一个窗口）。
const { resolveDeliverAs } = await import(`../index.ts?t=${Math.random()}`);

function writeOne(home, payload) {
	const inboxDir = join(home, ".pi", "agent", "mailbox", "inbox", String(process.pid));
	fs.mkdirSync(inboxDir, { recursive: true });
	fs.writeFileSync(join(inboxDir, "m.json"), JSON.stringify({ from: "pi-auto", ts: new Date().toISOString(), ...payload }));
	return inboxDir;
}

test("默认投递时机是 steer（下一个窗口），不是等收尾的 followUp", async () => {
	const { home, handlers, sent, sentOptions } = await boot({ mode: "tui", hasUI: true });
	writeOne(home, { text: "【pi-auto 后台命令结束】rc=0", kind: null });
	await handlers.session_start?.({}, ctxOf);
	assert.deepEqual(sent, ["【pi-auto 后台命令结束】rc=0"]);
	assert.equal(sentOptions[0]?.deliverAs, "steer");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("消息自带 deliverAs 优先：handoff 这类必须等本轮收尾的写 followUp", async () => {
	const { home, handlers, sentOptions } = await boot({ mode: "tui", hasUI: true });
	writeOne(home, { text: "交接提醒", kind: "handoff", deliverAs: "followUp" });
	await handlers.session_start?.({}, ctxOf);
	assert.equal(sentOptions[0]?.deliverAs, "followUp");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("PI_MAILBOX_DELIVER 可整体回退旧口径；写错的值当没写（不能因为读方升级就吞消息）", async () => {
	assert.equal(resolveDeliverAs({}, { PI_MAILBOX_DELIVER: "followUp" }), "followUp");
	assert.equal(resolveDeliverAs({}, { PI_MAILBOX_DELIVER: "followup" }), "followUp");
	assert.equal(resolveDeliverAs({}, { PI_MAILBOX_DELIVER: "steer" }), "steer");
	assert.equal(resolveDeliverAs({}, { PI_MAILBOX_DELIVER: "乱写" }), "steer");
	assert.equal(resolveDeliverAs({ deliverAs: "steer" }, { PI_MAILBOX_DELIVER: "followUp" }), "steer", "消息自带优先于环境变量");
	assert.equal(resolveDeliverAs({ deliverAs: "？？" }, { PI_MAILBOX_DELIVER: "followUp" }), "followUp", "写错就落到下一级");
});

// ---------------------------------------------------------------- 防丢消息 / 收件箱卫生（2026-12-05 审计）
const { collectInboxGarbage } = await import(`../index.ts?t=${Math.random()}`);

const ctxOf = { mode: "tui", hasUI: true, cwd: "/tmp/project", sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" }, isIdle: () => true, ui: { notify: () => undefined } };

/** 两只「微信」单发件（不同来源 ⇒ 不合并，逐条投） */
function writeSingles(home) {
	const { mkdirSync, writeFileSync } = fs;
	const inboxDir = join(home, ".pi", "agent", "mailbox", "inbox", String(process.pid));
	mkdirSync(inboxDir, { recursive: true });
	for (const [name, text] of [
		["1-a.json", "A"],
		["2-b.json", "B"],
	]) {
		writeFileSync(join(inboxDir, name), JSON.stringify({ text, from: "wechat:x", ts: new Date().toISOString() }));
	}
	return inboxDir;
}

test("一条投递失败不得让同批其它消息卡死：剩余件必须放回收件箱，下一轮还能投", async () => {
	let failA = true;
	const { home, handlers, sent } = await boot({
		mode: "tui",
		hasUI: true,
		send: (text) => {
			if (text === "A" && failA) throw new Error("host refused followUp");
			sent.push(text);
		},
	});
	const inboxDir = writeSingles(home);
	await handlers.session_start?.({}, ctxOf); // 第一轮：A 抛错 ⇒ break
	assert.deepEqual(sent, [], "A 失败时同批不应有其他投递");
	const left = fs.readdirSync(inboxDir).sort();
	assert.deepEqual(left, ["1-a.json", "2-b.json"], "A/B 都必须放回收件箱（不得留成 .delivering）");
	failA = false;
	await handlers.session_start?.({}, ctxOf); // 第二轮：都投出去
	assert.deepEqual(sent, ["A", "B"]);
	assert.deepEqual(fs.readdirSync(inboxDir), [], "投完不留文件");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("认领后进程被杀：过期 .delivering 放回重投，证据文件与死 pid 目录按保留期清理", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-gc-"));
	const live = join(root, String(process.pid));
	const dead = join(root, "999999");
	for (const d of [live, dead]) fs.mkdirSync(d, { recursive: true });
	const stale = join(live, "m.json.delivering");
	const fresh = join(live, "n.json.delivering");
	fs.writeFileSync(stale, JSON.stringify({ text: "被杀前的件", from: "wechat:x" }));
	fs.writeFileSync(fresh, JSON.stringify({ text: "别的进程正在投", from: "wechat:x" }));
	const old = Date.now() - 3600_000; // 1h 前：超过 DELIVERING_STALE_MS(10m)，不到 7 天
	fs.utimesSync(stale, old / 1000, old / 1000);
	fs.writeFileSync(join(live, "x.json.bad"), "{}");
	fs.writeFileSync(join(live, "y.json.expired"), "{}");
	fs.writeFileSync(join(dead, "z.json.dropped"), "{}");
	const weekAgo = (Date.now() - 8 * 86_400_000) / 1000;
	for (const f of [join(live, "x.json.bad"), join(live, "y.json.expired"), join(dead, "z.json.dropped")]) fs.utimesSync(f, weekAgo, weekAgo);
	const oldDir = (Date.now() - 8 * 86_400_000) / 1000;
	fs.utimesSync(dead, oldDir, oldDir);
	const r = collectInboxGarbage(root, Date.now(), (pid) => pid === process.pid);
	assert.equal(r.requeued, 1, "只放回超时的那个");
	assert.equal(existsSync(join(live, "m.json")), true, "过期认领要变回可投的 .json");
	assert.equal(existsSync(fresh), true, "新鲜认领不能被抢");
	assert.equal(r.removedFiles, 3, "超过保留期的证据文件都清掉（含随后整个删掉的死 pid 目录里的那份）");
	assert.equal(r.removedDirs, 1, "死 pid 目录整体清掉");
	assert.equal(existsSync(dead), false);
	rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 投递计划（planDelivery）
// 2026-12-05：一轮忙完信箱里躺着 6 条 pi-auto 计时器消息 ⇒ 同一件事被叫 4 次。
// 规则：同批到达的 pi-auto 消息合成一条；其他来源原样单发；同 dedupeKey 只留最新。
const { planDelivery } = await import(`../index.ts?t=${Math.random()}`);

test("同批 3 条 pi-auto 消息合成一条（只起一轮），原文按序保留", () => {
	const items = [1, 2, 3].map((i) => ({
		file: `17000000000${i}-pi-auto-aa.json`,
		message: { from: "pi-auto", kind: "timer", cwd: "/tmp/project", text: `到点事项 ${i}`, ts: `2026-12-05T11:0${i}:00.000Z` },
	}));
	const plan = planDelivery(items);
	assert.equal(plan.singles.length, 0);
	assert.ok(plan.merged);
	assert.equal(plan.merged.files.length, 3);
	assert.match(plan.merged.text, /【pi-auto 汇总 3 条】/);
	assert.match(plan.merged.text, /1\) 到点事项 1[\s\S]*2\) 到点事项 2[\s\S]*3\) 到点事项 3/);
});

test("单条 pi-auto 消息不包装：原文直投（兼容老断言/老日志）", () => {
	const plan = planDelivery([{ file: "a.json", message: { from: "pi-auto", text: "到点看读数", kind: "timer" } }]);
	assert.equal(plan.merged, null);
	assert.deepEqual(plan.singles.map((i) => i.message.text), ["到点看读数"]);
});

test("微信网关消息不被合并：与 pi-auto 混在同一批也各投各的", () => {
	const plan = planDelivery([
		{ file: "1-pi-auto.json", message: { from: "pi-auto", text: "auto-A" } },
		{ file: "2-wechat.json", message: { from: "wechat-gateway", text: "微信问题" } },
		{ file: "3-pi-auto.json", message: { from: "pi-auto", text: "auto-B" } },
	]);
	assert.deepEqual(plan.singles.map((i) => i.message.text), ["微信问题"]);
	assert.equal(plan.merged.files.length, 2);
});

test("同 dedupeKey 只留最新，其余扣下并留痕", () => {
	const plan = planDelivery([
		{ file: "100-pi-auto.json", message: { from: "pi-auto", dedupeKey: "timer:/tmp/project", text: "旧", ts: "2026-12-05T11:00:00.000Z" } },
		{ file: "200-pi-auto.json", message: { from: "pi-auto", dedupeKey: "timer:/tmp/project", text: "新", ts: "2026-12-05T11:05:00.000Z" } },
	]);
	assert.equal(plan.merged, null);
	assert.deepEqual(plan.singles.map((i) => i.message.text), ["新"]);
	assert.deepEqual(plan.dropped, [{ file: "100-pi-auto.json", reason: "dedupe:timer:/tmp/project" }]);
});

// ---------------------------------------------------------------- 契约自检（contract.md，contractVersion: 1）
// 版本漂移不是失败：滚动升级期活着的旧/新进程会一直写版本不同的名册（每 15s 重写），
// 按失败处理就是每次 reload 弹一次且永不消失 —— 只记 note 日志，不打扰用户。
test("契约自检：presence 版本漂移（v=2）⇒ 不弹窗、只记 note 日志，绝不抛", async () => {
	const { home, handlers, notified, presence } = await boot({
		mode: "tui",
		hasUI: true,
		seedPresence: { pid: process.pid, cwd: "/tmp/project", heartbeatAt: new Date().toISOString(), contractVersion: 2 },
	});
	assert.deepEqual(notified, [], "版本漂移不弹窗（响亮失败不能退化成噪声）");
	const logs = join(home, ".pi", "agent", "mailbox", "logs");
	assert.match(readFileSync(join(logs, "contract-selfcheck-note.log"), "utf8"), /更新版本的插件/, "提示要留档");
	assert.equal(existsSync(join(logs, "error.log")), false, "版本漂移不得写 error.log");
	assert.equal(JSON.parse(readFileSync(presence, "utf8")).contractVersion, 1, "本进程名册用当前版本覆盖");
	assert.ok(handlers.session_shutdown, "session_start 没有抛（否则连处理器都注册不上）");
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

// P1 现场：本机 3 个活着的旧 pi 进程写的名册没有 contractVersion —— 每次启动都误报过。
test("契约自检：活着的旧进程名册缺 contractVersion ⇒ 不弹窗、不写 error.log", async () => {
	const { home, handlers, notified } = await boot({
		mode: "tui",
		hasUI: true,
		seedPresence: { pid: process.pid, cwd: "/tmp/project", heartbeatAt: new Date().toISOString() },
	});
	assert.deepEqual(notified, [], "兼容期旧名册不是失败");
	assert.equal(existsSync(join(home, ".pi", "agent", "mailbox", "logs", "error.log")), false);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});

test("契约自检：名册干净 ⇒ 一次都不打扰", async () => {
	const { home, handlers, notified } = await boot({ mode: "tui", hasUI: true });
	assert.deepEqual(notified, []);
	handlers.session_shutdown();
	rmSync(home, { recursive: true, force: true });
});
