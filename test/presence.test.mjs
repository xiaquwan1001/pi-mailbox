// pi-mailbox 名册门禁：pi-web 走 `--mode rpc`，若只在 tui 注册，网关就永远找不到会话（2026-12-04 微信入站停在 pending 的原因）。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function boot({ mode, hasUI, throwStale = false }) {
	const home = mkdtempSync(join(tmpdir(), "pi-mailbox-test-"));
	process.env.HOME = home;
	const mod = await import(`../index.ts?t=${Math.random()}`); // 拿一份全新模块实例（PRESENCE_DIR 在加载时确定）
	const handlers = {};
	const sent = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendUserMessage: (text) => sent.push(text),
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
		ui: { notify: () => undefined },
	};
	mod.default(pi);
	await handlers.session_start?.({}, ctx);
	const presenceDir = join(home, ".pi", "agent", "mailbox", "presence");
	const presence = join(presenceDir, `${process.pid}.json`);
	return { home, handlers, presence, presenceDir, sent };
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
