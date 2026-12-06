// 跨包契约用例（contract.md, contractVersion: 1）：4 个真实写方的 payload 形状
// 喂给读方已导出的纯函数 planDelivery() / isExpired()，断言三条投递语义：
//   全额投递（非 pi-auto 来源原样逐条）/ 去重（同 dedupeKey 只留最新）/ 过期扣下。
// payload 不手抄：真对拍用例直接调 4 个真实写方（mailbox-send 真跑 Python，其余 import 写方函数）
// 生成文件再读回来；写方一改字段名/时间戳口径，那条用例必红。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CONTRACT_VERSION, isExpired, mailboxRoot, planDelivery, selfCheckMailbox } from "../index.ts";

// 「真对拍」需要同 checkout 的兄弟仓写方（pi-auto / pi-wechat-gateway / pi-session-follow）。
// 优先包里解析（npm i 后），退回兄弟目录；缺任何一个就把那一条用例**诚实 SKIP**——
// 包被单独 clone 时不该假红，也不该拿桩数据冒充真实写方（假绿）。
async function tryImport(specifiers) {
	for (const spec of specifiers) {
		try {
			return { ok: true, mod: await import(spec) };
		} catch {
			/* 试下一个来源 */
		}
	}
	return { ok: false, mod: null };
}
const [autoWriter, wechatWriter, followWriter] = await Promise.all([
	tryImport(["../../pi-auto/src/state.ts"]),
	tryImport(["../../pi-wechat-gateway/src/mailbox.ts"]),
	// 写方 #4 在 2026-12-06 从 pi-session-lock 拆到 pi-session-follow（lib/mailbox.js）。
	tryImport(["pi-session-follow/mailbox", "../../pi-session-follow/lib/mailbox.js"]),
]);
const missingWriters = [
	["pi-auto/src/state.ts", autoWriter.ok],
	["pi-wechat-gateway/src/mailbox.ts", wechatWriter.ok],
	["pi-session-follow/lib/mailbox.js", followWriter.ok],
]
	.filter(([, ok]) => !ok)
	.map(([name]) => name);

const DEFAULT_ROOT = path.join(os.homedir(), ".pi", "agent", "mailbox");
const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));

// 下面三个构造体只供 planDelivery() 的**语义**用例（去重/合并/过期需要可控的 ts/expiresAt）；
// 字段形状的真伪由「真对拍」用例守 —— 它调真实写方，写方改名必红。
const autoMessage = (over = {}) =>
	({
		text: "到点：把今天的 plan 收个尾",
		from: "pi-auto",
		kind: "timer",
		cwd: "/repo",
		dedupeKey: "today-abc123",
		ts: "2026-12-05T15:00:00Z",
		expiresAt: "2026-12-05T16:00:00Z",
		...over,
	});

const wechatMessage = (over = {}) =>
	({
		text: "微信：帮我看下这个报错",
		from: "wechat:repo",
		ts: "2026-12-05T15:00:05Z",
		expiresAt: "2026-12-06T03:00:05Z",
		...over,
	});

const followMessage = (over = {}) =>
	({
		text: "/follow 转发：停下来，先解释一下",
		from: "session-follow",
		ts: "2026-12-05T15:00:10Z",
		expiresAt: "2026-12-05T16:00:10Z",
		...over,
	});

/** 写一份可投递的名册（mailbox-send / sendToMailbox 都要求目标 pid 有活着的心跳）。 */
function writePresence(root, pid, cwd = "/repo") {
	mkdirSync(path.join(root, "presence"), { recursive: true });
	writeFileSync(
		path.join(root, "presence", `${pid}.json`),
		JSON.stringify({ pid, cwd, heartbeatAt: new Date().toISOString(), boot: false, busy: false, contractVersion: CONTRACT_VERSION }),
	);
}

/** 取 inbox 目录里新出现的那一条（写方自己命名，读回来即真实 payload）。 */
function newPayload(inbox, seen) {
	const fresh = readdirSync(inbox).filter((f) => f.endsWith(".json") && !seen.has(f));
	assert.equal(fresh.length, 1, `${inbox} 应恰好新增一条投递，实际 ${fresh.length}`);
	seen.add(fresh[0]);
	return JSON.parse(readFileSync(path.join(inbox, fresh[0]), "utf8"));
}

const ISO_UTC_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

test("信箱根：PI_MAILBOX_DIR > 旧名 > 默认（读方与写方同一口径）", () => {
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "/tmp/mbx" }), "/tmp/mbx");
	assert.equal(mailboxRoot({ PI_AUTO_MAILBOX_DIR: "/tmp/a" }), "/tmp/a");
	assert.equal(mailboxRoot({ PI_WECHAT_MAILBOX: "/tmp/w" }), "/tmp/w");
	// 旧名只是别名，正式名赢
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "/tmp/1", PI_AUTO_MAILBOX_DIR: "/tmp/2", PI_WECHAT_MAILBOX: "/tmp/3" }), "/tmp/1");
	assert.equal(mailboxRoot({}), DEFAULT_ROOT);
	// `~` 前缀两侧都展开（Python expanduser / TS homedir），否则同一个变量两边落点不同
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~" }), os.homedir());
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~/mbox" }), path.join(os.homedir(), "mbox"));
	assert.equal(mailboxRoot({ PI_MAILBOX_DIR: "~someone/mbox" }), "~someone/mbox", "~user 形式不支持，原样返回");
	assert.equal(CONTRACT_VERSION, 1);
});

test(
	"真对拍：4 个真实写方落盘的 payload → planDelivery()（写方改字段名/ts 口径这里必红）",
	{ skip: missingWriters.length ? `缺写方模块（需同 checkout 的兄弟仓）：${missingWriters.join(", ")}` : false },
	() => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-writers-"));
	const prevEnv = process.env.PI_MAILBOX_DIR;
	const pid = process.pid;
	try {
		process.env.PI_MAILBOX_DIR = root; // enqueueMailbox / sendToMailbox 读 process.env
		writePresence(root, pid);
		const inbox = path.join(root, "inbox", String(pid));
		const seen = new Set();

		// 1) pi-mailbox/bin/mailbox-send（Python）：真跑一次投递，读它落盘的文件
		execFileSync("python3", [MAILBOX_SEND, "--pid", String(pid), "--from", "wrapup.sh", "收尾：今晚的活干完了吗？"], {
			// PYTHONDONTWRITEBYTECODE：别在仓里留下 bin/__pycache__（用例只关心落盘的 JSON）
			env: { ...process.env, PI_MAILBOX_DIR: root, MAILBOX_FROM: "wrapup.sh", PYTHONDONTWRITEBYTECODE: "1" },
			stdio: ["ignore", "ignore", "pipe"],
		});
		const fromSend = newPayload(inbox, seen);
		assert.equal(fromSend.text, "收尾：今晚的活干完了吗？");
		assert.equal(fromSend.from, "wrapup.sh");
		assert.match(String(fromSend.ts), ISO_UTC_MS, "ts 与 TS 侧同口径：ISO-8601 UTC 毫秒 + Z");
		assert.equal("expiresAt" in fromSend, false, "mailbox-send 不写 expiresAt");

		// 2) pi-auto/src/state.ts:enqueueMailbox
		autoWriter.mod.enqueueMailbox("到点：把今天的 plan 收个尾", { kind: "timer", cwd: "/repo", dedupeKey: "today-abc123" });
		const fromAuto = newPayload(inbox, seen);
		assert.equal(fromAuto.from, "pi-auto");
		assert.equal(fromAuto.kind, "timer");
		assert.equal(fromAuto.cwd, "/repo");
		assert.equal(fromAuto.dedupeKey, "today-abc123");
		assert.match(String(fromAuto.ts), ISO_UTC_MS);
		assert.match(String(fromAuto.expiresAt), ISO_UTC_MS);

		// 3) pi-wechat-gateway/src/mailbox.ts:deliverInbox（独立 pid 目录，from = `wechat:<slug>`）
		const wechatPid = pid + 1;
		wechatWriter.mod.deliverInbox(root, wechatPid, "微信：帮我看下这个报错", "wechat:repo");
		const fromWechat = newPayload(path.join(root, "inbox", String(wechatPid)), new Set());
		assert.equal(fromWechat.from, "wechat:repo");
		assert.match(String(fromWechat.ts), ISO_UTC_MS);
		assert.match(String(fromWechat.expiresAt), ISO_UTC_MS);

		// 4) pi-session-follow/lib/mailbox.js:sendToMailbox（要求目标 pid 有名册且活着）
		const follow = followWriter.mod.sendToMailbox({ pid, text: "/follow 转发：停下来，先解释一下", mailboxDir: root });
		assert.equal(follow.ok, true, follow.reason);
		const fromFollow = JSON.parse(readFileSync(follow.file, "utf8"));
		seen.add(path.basename(follow.file));
		assert.equal(fromFollow.from, "session-follow");
		assert.match(String(fromFollow.ts), ISO_UTC_MS);
		assert.match(String(fromFollow.expiresAt), ISO_UTC_MS);

		// 真实 payload → 读方纯函数：非 pi-auto 原样逐条，pi-auto 单条不合并
		const items = [
			{ file: "1-mailbox-send.json", message: fromSend },
			{ file: "2-pi-auto.json", message: fromAuto },
			{ file: "3-wechat.json", message: fromWechat },
			{ file: "4-follow.json", message: fromFollow },
		];
		const plan = planDelivery(items);
		assert.equal(plan.dropped.length, 0, "一条都不该被扣");
		assert.equal(plan.merged, null, "pi-auto 只有一条，不合并");
		assert.deepEqual(
			plan.singles.map((it) => it.file),
			items.map((it) => it.file),
			"四条原样逐条投递，顺序不变",
		);
		assert.deepEqual(
			plan.singles.map((it) => it.message),
			items.map((it) => it.message),
			"payload 不被改写",
		);
	} finally {
		if (prevEnv === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prevEnv;
		rmSync(root, { recursive: true, force: true });
	}
});

test("去重：同 dedupeKey 的 pi-auto 件只留最新，旧件扣下并留痕", () => {
	const older = { file: "1759682400000-pi-auto-old.json", message: autoMessage({ ts: "2026-12-05T15:00:00Z" }) };
	const newer = { file: "1759682500000-pi-auto-new.json", message: autoMessage({ ts: "2026-12-05T15:01:40Z" }) };
	const plan = planDelivery([older, newer, { file: "1759682500001-wechat.json", message: wechatMessage() }]);
	assert.deepEqual(plan.dropped, [{ file: older.file, reason: "dedupe:today-abc123" }]);
	assert.deepEqual(
		plan.singles.map((it) => it.file),
		[newer.file, "1759682500001-wechat.json"],
		"留最新的 pi-auto 件 + 微信件原样",
	);
	assert.equal(plan.merged, null, "去重后只剩一条 pi-auto，不合并");
});

test("合并：同批到达的多条 pi-auto 合成一条（只起一轮），微信件仍单发", () => {
	const a = { file: "1759682400000-pi-auto-a.json", message: autoMessage({ dedupeKey: "k-a", text: "计时器 A" }) };
	const b = { file: "1759682400001-pi-auto-b.json", message: autoMessage({ dedupeKey: "k-b", text: "计时器 B" }) };
	const wx = { file: "1759682400002-wechat.json", message: wechatMessage() };
	const plan = planDelivery([a, b, wx]);
	assert.equal(plan.dropped.length, 0);
	assert.ok(plan.merged, "两条 pi-auto 应合并");
	assert.deepEqual(plan.merged.files, [a.file, b.file]);
	assert.match(plan.merged.text, /计时器 A[\s\S]*计时器 B/);
	assert.deepEqual(
		plan.singles.map((it) => it.file),
		[wx.file],
		"被合并的件不再单发；微信件不参与合并",
	);
});

test("过期扣下：expiresAt 已过 ⇒ true；缺字段/解析不出 ⇒ 不过期（老写方不能被吞消息）", () => {
	const now = Date.parse("2026-12-05T17:00:00Z");
	assert.equal(isExpired(autoMessage({ expiresAt: "2026-12-05T16:00:00Z" }), now), true);
	assert.equal(isExpired(wechatMessage({ expiresAt: "2026-12-06T03:00:05Z" }), now), false);
	assert.equal(isExpired(followMessage({ expiresAt: "2026-12-05T16:00:10Z" }), now), true);
	assert.equal(isExpired({ text: "收尾：今晚的活干完了吗？" }, now), false, "mailbox-send 不写 expiresAt ⇒ 不过期");
	assert.equal(isExpired({ text: "x", expiresAt: "not-a-date" }, now), false);
	// 无时区的历史写法按本地时间解释（契约 §3）
	const localNoTz = "2020-01-01T00:00:00";
	assert.equal(isExpired({ text: "x", expiresAt: localNoTz }, Date.now()), true);
});

test("契约自检：目录可创建 + presence 可解析 + 版本一致；坏情况只返回问题，不抛", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-contract-"));
	try {
		const allAlive = () => true; // 名册自检只关心活 pid；这里用假 pid，所以注入「都活着」
		assert.deepEqual(selfCheckMailbox(root, CONTRACT_VERSION, allAlive), { ok: true, problems: [], notes: [] }, "空信箱：目录可创建即通过");
		const presenceDir = path.join(root, "presence");
		writeFileSync(
			path.join(presenceDir, "1234.json"),
			JSON.stringify({ pid: 1234, cwd: "/repo", heartbeatAt: "2026-12-05T15:00:00Z", contractVersion: 1 }),
		);
		const clean = selfCheckMailbox(root, CONTRACT_VERSION, allAlive);
		assert.equal(clean.ok, true);
		assert.deepEqual(clean.notes, [], "版本一致：连提示都不该有");

		// 不可解析 + 缺必填
		writeFileSync(path.join(presenceDir, "3456.json"), "{not json");
		writeFileSync(path.join(presenceDir, "4567.json"), JSON.stringify({ pid: 4567 }));
		const broken = selfCheckMailbox(root, CONTRACT_VERSION, allAlive);
		assert.equal(broken.ok, false);
		assert.match(broken.problems.join("\n"), /presence 不可解析: 3456\.json/);
		assert.match(broken.problems.join("\n"), /presence 缺必填字段\(cwd\/heartbeatAt\): 4567\.json/);

		// 目录不可创建（父路径是普通文件）：必须返回问题而不是抛
		const blocker = path.join(root, "blocker");
		writeFileSync(blocker, "");
		const uncreatable = selfCheckMailbox(path.join(blocker, "nested"), CONTRACT_VERSION, allAlive);
		assert.equal(uncreatable.ok, false);
		assert.ok(uncreatable.problems.some((p) => p.includes("目录不可创建")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 版本漂移只算提示（不进 problems）
test("契约自检：缺 contractVersion（兼容期/旧写方）⇒ ok=true、problems 空、notes 有", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-oldwriter-"));
	try {
		const dir = path.join(root, "presence");
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "1826412.json"), JSON.stringify({ pid: 1826412, cwd: "/repo", heartbeatAt: new Date().toISOString() }));
		const result = selfCheckMailbox(root, CONTRACT_VERSION, () => true);
		assert.equal(result.ok, true, "滚动升级期旧进程名册不是失败");
		assert.deepEqual(result.problems, []);
		assert.match(result.notes.join("\n"), /缺 contractVersion.*1826412\.json/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("契约自检：整数版本漂移（v=2 未来写方 / v=0 旧写方）⇒ ok=true、notes 有、problems 空", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-version-skew-"));
	try {
		const dir = path.join(root, "presence");
		mkdirSync(dir, { recursive: true });
		const beat = new Date().toISOString();
		writeFileSync(path.join(dir, "2345.json"), JSON.stringify({ pid: 2345, cwd: "/repo", heartbeatAt: beat, contractVersion: 2 }));
		writeFileSync(path.join(dir, "2346.json"), JSON.stringify({ pid: 2346, cwd: "/repo", heartbeatAt: beat, contractVersion: 0 }));
		const result = selfCheckMailbox(root, CONTRACT_VERSION, () => true);
		assert.equal(result.ok, true);
		assert.deepEqual(result.problems, []);
		assert.match(result.notes.join("\n"), /更新版本的插件.*2345\.json/);
		assert.match(result.notes.join("\n"), /旧写方.*2346\.json/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("契约自检：presence 不可解析 ⇒ ok=false（这是真失败）", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-unparseable-"));
	try {
		const dir = path.join(root, "presence");
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "3456.json"), "{not json");
		const result = selfCheckMailbox(root, CONTRACT_VERSION, () => true);
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /presence 不可解析: 3456\.json/);
		assert.deepEqual(result.notes, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("契约自检：contractVersion 有值但不是整数 ⇒ ok=false（真失败）", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-mailbox-bad-version-"));
	try {
		const dir = path.join(root, "presence");
		mkdirSync(dir, { recursive: true });
		const beat = new Date().toISOString();
		writeFileSync(path.join(dir, "5678.json"), JSON.stringify({ pid: 5678, cwd: "/repo", heartbeatAt: beat, contractVersion: "1" }));
		writeFileSync(path.join(dir, "5679.json"), JSON.stringify({ pid: 5679, cwd: "/repo", heartbeatAt: beat, contractVersion: 1.5 }));
		const result = selfCheckMailbox(root, CONTRACT_VERSION, () => true);
		assert.equal(result.ok, false);
		assert.match(result.problems.join("\n"), /presence 契约版本不是整数\(1\): 5678\.json/);
		assert.match(result.problems.join("\n"), /presence 契约版本不是整数\(1\.5\): 5679\.json/);
		assert.deepEqual(result.notes, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
