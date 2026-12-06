#!/usr/bin/env node
// 跨仓契约 gate（唯一机检真源，不含产品逻辑）——「同一条判据下次自动红」。
//
// 用法：node pi-mailbox/bin/contract-check.mjs
// 输出：PASS|FAIL <id> <证据>，末行 `SUMMARY pass=N fail=N`
// 退出码：0 全过 / 1 有 FAIL / 77 诚实 SKIP（脚本自身位置向上找不到 pi-plugins 根，如 CI 单仓 checkout）
//
// 纪律：
//   - 每条检查只读源码或 import 模块做**行为**断言，不改任何产品代码；
//   - 不联网、不依赖本机历史数据，临时目录一律 mkdtemp 并在 finally 里删；
//   - 拿不到前提（文件/函数不存在）一律 FAIL，不许 SKIP 冒充通过；唯一 SKIP 是「不在 pi-plugins 检出里」。
//
// 检查项以 2026-12-05 `.pi/plans/plugin-interface-remediation-20261205/contract-check.mjs` 的 C1–C13 为底，
// 删掉 4 个退役插件（sub-view / sessions-index / undo / review-chain）的 7 条：
//   C1 5 份 mailboxRoot 行为同式 · C2 contract.md 与读方版本一致 · C3 读方无多处硬编码信箱根
//   C4 core.mjs CORE_API_VERSION 冻结面 · C5 autoRoot() 行为 · C6 bash↔TS 路径逐字一致
//   C7 plan.json v>2 拒写 · C8 plan v2 写回保留未知顶层键 · C9 wechat 依赖精确版本
//   C10 wechat vendor 探针 · C11 handoff auto 前置判据 · C12 handoff validate 接 --check
//   C13 write-guard 缺 truncation 按截断
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const home = os.homedir();
const AGENT_DIR = path.join(home, ".pi", "agent");

/**
 * pi-plugins 根 = 从脚本自身位置向上第一个同时含 `registry.tsv` 与 `pi-agent-handoff/` 的目录。
 * 单仓 CI checkout 里没有兄弟目录 ⇒ 返回 undefined，调用方走 77 诚实 SKIP（不是假 PASS）。
 */
function findPluginsRoot(start) {
	let dir = path.resolve(start);
	for (;;) {
		if (fs.existsSync(path.join(dir, "registry.tsv")) && fs.existsSync(path.join(dir, "pi-agent-handoff"))) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

const ROOT = findPluginsRoot(HERE);
if (!ROOT) {
	console.log(`SKIP contract-check 从 ${HERE} 向上找不到 pi-plugins 根（需同时含 registry.tsv 与 pi-agent-handoff）`);
	console.log("SUMMARY pass=0 fail=0");
	process.exit(77);
}

let pass = 0;
let fail = 0;
const ok = (id, evidence = "") => {
	pass += 1;
	console.log(`PASS ${id} ${evidence}`.trimEnd());
};
const bad = (id, evidence = "") => {
	fail += 1;
	console.log(`FAIL ${id} ${evidence}`.trimEnd());
};
const short = (error) => String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 140);
const read = (rel) => {
	try {
		return fs.readFileSync(path.join(ROOT, rel), "utf8");
	} catch {
		return undefined;
	}
};
const importTs = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const json = (rel) => {
	try {
		return JSON.parse(read(rel));
	} catch {
		return undefined;
	}
};

/** 临时改 process.env 跑一段，跑完恢复。 */
function withEnv(patch, fn) {
	const saved = new Map();
	for (const [k, v] of Object.entries(patch)) {
		saved.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return fn();
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

/** 跑一节 bash（source pi-auto/lib.sh）拿路径口径；undefined 的环境变量真的不传。 */
function bashProbe(script, env) {
	const merged = Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, v]) => v !== undefined));
	return execFileSync("bash", ["-c", `source ./lib.sh\n${script}`], {
		cwd: path.join(ROOT, "pi-auto"),
		env: merged,
		encoding: "utf8",
		timeout: 20_000,
	}).trim();
}

// ───────────────────────────── C1–C4：信箱根单一真源 ─────────────────────────────

/** 5 份实现（读方 1 + 写方 4）必须同式：同一组 env 下算出同一个绝对路径。 */
const MAILBOX_IMPLS = [
	["pi-mailbox/index.ts", "读方 mailbox"],
	["pi-session-lock/core.mjs", "写方 session-lock"],
	["pi-session-follow/lib/mailbox.js", "写方 session-follow"],
	["pi-auto/src/contract/mailbox.ts", "写方 auto"],
	["pi-wechat-gateway/src/config.ts", "写方 wechat"],
];

async function checkMailboxRoots() {
	const id = "C1 五方 mailboxRoot 行为同式";
	const loaded = [];
	const failed = [];
	for (const [rel, label] of MAILBOX_IMPLS) {
		try {
			const mod = await importTs(rel);
			if (typeof mod.mailboxRoot !== "function") failed.push(`${label} 未导出 mailboxRoot`);
			else loaded.push([label, mod.mailboxRoot]);
		} catch (error) {
			failed.push(`${label} import 失败: ${short(error)}`);
		}
	}
	if (failed.length > 0) {
		bad(id, failed.join(" | "));
		return;
	}
	const cases = [
		[{ PI_MAILBOX_DIR: "/tmp/mbx-main" }, "/tmp/mbx-main", "PI_MAILBOX_DIR"],
		[{ PI_AUTO_MAILBOX_DIR: "/tmp/mbx-auto" }, "/tmp/mbx-auto", "旧名 PI_AUTO_MAILBOX_DIR"],
		[{ PI_WECHAT_MAILBOX: "/tmp/mbx-wechat" }, "/tmp/mbx-wechat", "旧名 PI_WECHAT_MAILBOX"],
		[
			{ PI_MAILBOX_DIR: "/tmp/mbx-1", PI_AUTO_MAILBOX_DIR: "/tmp/mbx-2", PI_WECHAT_MAILBOX: "/tmp/mbx-3" },
			"/tmp/mbx-1",
			"PI_MAILBOX_DIR 优先级最高",
		],
		[{ PI_MAILBOX_DIR: "   ", PI_AUTO_MAILBOX_DIR: "/tmp/mbx-blank" }, "/tmp/mbx-blank", "空白按未设"],
		[{ PI_MAILBOX_DIR: "~/mbox" }, path.join(home, "mbox"), "~ 前缀两侧都展开"],
		[{ PI_CODING_AGENT_DIR: "/tmp/agent-elsewhere" }, path.join(AGENT_DIR, "mailbox"), "默认不跟 PI_CODING_AGENT_DIR"],
		[{}, path.join(AGENT_DIR, "mailbox"), "默认 <home>/.pi/agent/mailbox"],
	];
	const drift = [];
	for (const [env, want, label] of cases) {
		for (const [impl, fn] of loaded) {
			let got;
			try {
				got = fn({ ...env });
			} catch (error) {
				drift.push(`${impl} ${label} 抛异常: ${short(error)}`);
				continue;
			}
			if (path.resolve(got) !== path.resolve(want)) drift.push(`${impl} ${label}: got=${got} want=${want}`);
		}
	}
	if (drift.length === 0) ok(id, `${loaded.length} 份 × ${cases.length} 例（含 ~ 展开/空值/优先级/默认根）`);
	else bad(id, drift.slice(0, 4).join(" | "));
}

async function checkContractDoc() {
	const id = "C2 contract.md 与读方版本一致";
	const doc = read("pi-mailbox/contract.md");
	if (!doc) {
		bad(id, "pi-mailbox/contract.md 不存在");
		return;
	}
	let readerVersion;
	try {
		readerVersion = (await importTs("pi-mailbox/index.ts")).CONTRACT_VERSION;
	} catch (error) {
		bad(id, `import pi-mailbox/index.ts 失败: ${short(error)}`);
		return;
	}
	const declared = Number(/contractVersion\s*[:：]\s*(\d+)/.exec(doc)?.[1]);
	const missingDirs = ["presence", "inbox", "logs"].filter((d) => !doc.includes(`${d}/`));
	const problems = [];
	if (!Number.isInteger(declared)) problems.push("contract.md 缺 contractVersion 数字");
	else if (declared !== readerVersion) problems.push(`contract.md=v${declared} 读方 CONTRACT_VERSION=${readerVersion}`);
	if (!/mailboxRoot/.test(doc)) problems.push("contract.md 未提 mailboxRoot");
	if (missingDirs.length > 0) problems.push(`缺子目录: ${missingDirs.join(",")}`);
	if (problems.length === 0) ok(id, `contractVersion=${readerVersion} + presence/inbox/logs + mailboxRoot`);
	else bad(id, problems.join(" | "));
}

function checkNoHardcodedRoot() {
	const id = "C3 读方不再多处硬编码信箱根";
	const idx = read("pi-mailbox/index.ts") ?? "";
	const hardcoded = (idx.match(/path\.join\(os\.homedir\(\),\s*"\.pi",\s*"agent",\s*"mailbox"\)/g) ?? []).length;
	if (hardcoded <= 1 && /PI_MAILBOX_DIR/.test(idx)) ok(id, `硬编码 ${hardcoded} 次（只应在 mailboxRoot 默认分支）`);
	else bad(id, `硬编码 ${hardcoded} 次 / PI_MAILBOX_DIR 缺失`);
}

function checkCoreApiVersion() {
	const id = "C4 core.mjs CORE_API_VERSION 冻结面";
	const core = read("pi-session-lock/core.mjs") ?? "";
	const version = /export const CORE_API_VERSION\s*=\s*(\d+)/.exec(core);
	const readme = read("pi-session-lock/README.md") ?? "";
	const problems = [];
	if (!version) problems.push("core.mjs 未见 export const CORE_API_VERSION");
	if (!/CORE_API_VERSION/.test(readme)) problems.push("pi-session-lock/README.md 未列冻结面");
	if (problems.length === 0) ok(id, `CORE_API_VERSION=${version[1]} + README 已列`);
	else bad(id, problems.join(" | "));
}

// ───────────────────────────── C5–C8：pi-auto 状态根与 plan ─────────────────────────────

async function checkAutoRoot() {
	const id = "C5 autoRoot() 行为";
	let mod;
	try {
		mod = await importTs("pi-auto/src/state.ts");
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	if (typeof mod.autoRoot !== "function") {
		bad(id, "pi-auto/src/state.ts 未导出 autoRoot()");
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-autoroot-"));
	try {
		const defaultRoot = path.join(AGENT_DIR, "state", "auto");
		const cases = [
			[{ PI_AUTO_STATE_DIR: path.join(tmp, "xdg") }, defaultRoot, "PI_AUTO_STATE_DIR 不影响 autoRoot"],
			[{ PI_AUTO_AGENT_STATE: path.join(tmp, "agent-state") }, path.join(tmp, "agent-state"), "PI_AUTO_AGENT_STATE 生效"],
			[{}, defaultRoot, "默认 <agentDir>/state/auto"],
		];
		const drift = [];
		for (const [env, want, label] of cases) {
			const clean = { PI_AUTO_AGENT_STATE: undefined, PI_AUTO_STATE_DIR: undefined, PI_CODING_AGENT_DIR: undefined, ...env };
			const got = withEnv(clean, () => mod.autoRoot());
			if (path.resolve(got) !== path.resolve(want)) drift.push(`${label}: got=${got} want=${want}`);
		}
		if (drift.length === 0) ok(id, `${cases.length} 例`);
		else bad(id, drift.join(" | "));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

async function checkBashParity() {
	const id = "C6 bash↔TS 路径逐字一致";
	let mod;
	try {
		mod = await importTs("pi-auto/src/state.ts");
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-bash-"));
	try {
		// PI_AUTO_STATE_DIR 是 CLI 的运行态根，故意设上：三条契约路径都不该被它带跑。
		const env = {
			PI_AUTO_STATE_DIR: path.join(tmp, "xdg2"),
			PI_AUTO_AGENT_STATE: path.join(tmp, "agent-state-2"),
			PI_AUTO_PLAN_FILE: undefined,
			PI_AUTO_LOG_DIR: path.join(tmp, "logs"),
		};
		const bashPlan = bashProbe('printf "%s" "$PI_AUTO_PLAN_FILE"', env);
		// timers 契约是 timers/req/<pid>（lib.sh 与 timersReqDir(pid) 同口径），探针必须带 pid
		const bashTimers = bashProbe('printf "%s" "$PI_AUTO_AGENT_STATE/timers/req/123"', env);
		const bashSession = bashProbe('printf "%s/%s" "$PI_AUTO_AGENT_STATE" "session-123.json"', env);
		const tsPlan = withEnv(env, () => mod.planFile());
		const tsTimers = withEnv(env, () => mod.timersReqDir(123));
		const tsSession = withEnv(env, () => mod.statePath(123));
		const drift = [];
		if (path.resolve(tsPlan) !== path.resolve(bashPlan)) drift.push(`plan ts=${tsPlan} bash=${bashPlan}`);
		if (path.resolve(tsTimers) !== path.resolve(bashTimers)) drift.push(`timers ts=${tsTimers} bash=${bashTimers}`);
		if (path.resolve(tsSession) !== path.resolve(bashSession)) drift.push(`session ts=${tsSession} bash=${bashSession}`);
		if (drift.length === 0) ok(id, "plan/timers/session 三路径（PI_AUTO_STATE_DIR 已设）");
		else bad(id, drift.join(" | "));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

async function importPlan() {
	const mod = await importTs("pi-auto/src/contract/plan.ts");
	if (typeof mod.updatePlan !== "function") throw new Error("plan.ts 未导出 updatePlan");
	return mod;
}

function planFixture(extra) {
	return JSON.stringify({
		today: { date: "2026-12-05", prompt: "x", hash: "h", deliveredTo: [] },
		projects: [],
		schedules: [],
		...extra,
	});
}

/** 跑一次 updatePlan 并读回磁盘；返回 { threw, after }。 */
function runPlanUpdate(mod, file) {
	let threw = false;
	try {
		withEnv({ PI_AUTO_PLAN_FILE: file }, () => mod.updatePlan((plan) => {
			plan.today.prompt = "y";
		}));
	} catch {
		threw = true;
	}
	let after;
	try {
		after = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		after = undefined;
	}
	return { threw, after };
}

async function checkPlanVersionGuard() {
	const id = "C7 plan.json version>2 拒写";
	let mod;
	try {
		mod = await importPlan();
	} catch (error) {
		bad(id, short(error));
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-plan-"));
	try {
		const file = path.join(tmp, "plan.json");
		fs.writeFileSync(file, planFixture({ version: 3, extraTop: { keep: 1 } }));
		const { threw, after } = runPlanUpdate(mod, file);
		if (threw && after?.version === 3 && after?.extraTop?.keep === 1) ok(id, "updatePlan 抛出，磁盘仍是 version=3 + 未知键");
		else if (!threw && after?.version === 3 && after?.extraTop?.keep === 1) ok(id, "未抛但保留 version=3 与未知顶层键");
		else bad(id, `未拒写: threw=${threw} version=${after?.version} extraTop=${JSON.stringify(after?.extraTop)}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

async function checkPlanKeepsUnknownKeys() {
	const id = "C8 plan v2 写回保留未知顶层键";
	let mod;
	try {
		mod = await importPlan();
	} catch (error) {
		bad(id, short(error));
		return;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-plan-v2-"));
	try {
		const file = path.join(tmp, "plan.json");
		fs.writeFileSync(file, planFixture({ version: 2, extraTop: { keep: 1 } }));
		const { threw, after } = runPlanUpdate(mod, file);
		if (threw) bad(id, "updatePlan 对 version=2 抛异常");
		else if (after?.version === 2 && after?.extraTop?.keep === 1 && after?.today?.prompt === "y") ok(id, "version=2 + 未知键 extraTop 保留 + 改动落盘");
		else bad(id, `version=${after?.version} extraTop=${JSON.stringify(after?.extraTop)} prompt=${after?.today?.prompt}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

// ───────────────────────────── C9–C12：wechat / handoff ─────────────────────────────

function checkWechatVendorVersion() {
	const id = "C9 wechat 第三方依赖精确版本";
	const version = json("pi-wechat-gateway/package.json")?.dependencies?.["@tencent-weixin/openclaw-weixin"];
	if (typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)) ok(id, version);
	else bad(id, `当前=${version}（需去掉 ^/~）`);
}

function checkWechatVendorProbe() {
	const id = "C10 wechat vendor 启动探针存在";
	const probe = read("pi-wechat-gateway/src/vendor-probe.ts");
	if (probe && /getUpdates/.test(probe) && /sendMessageWeixin/.test(probe)) ok(id, "vendor-probe.ts 检查 getUpdates+sendMessageWeixin");
	else bad(id, probe ? "缺 getUpdates/sendMessageWeixin 检查" : "src/vendor-probe.ts 不存在");
}

async function checkHandoffReadiness() {
	const id = "C11 handoff auto 前置判据";
	let mod;
	try {
		mod = await importTs("pi-agent-handoff/extensions/pi-agent-handoff.ts");
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	if (typeof mod.handoffAutoReadiness !== "function") {
		bad(id, "未导出 handoffAutoReadiness(patchState)");
		return;
	}
	const blocked = mod.handoffAutoReadiness("unpatched");
	const absent = mod.handoffAutoReadiness("absent");
	const allowed = mod.handoffAutoReadiness("patched");
	const blockedOk = (r) => r && r.ok === false && typeof r.reason === "string" && r.reason.length > 0;
	if (blockedOk(blocked) && blockedOk(absent) && allowed?.ok === true) ok(id, "unpatched/absent→blocked(有原因)、patched→ok");
	else bad(id, `unpatched=${JSON.stringify(blocked)} absent=${JSON.stringify(absent)} patched=${JSON.stringify(allowed)}`);
}

function checkHandoffValidate() {
	const id = "C12 handoff validate 接上 patch --check";
	const validate = json("pi-agent-handoff/package.json")?.scripts?.validate ?? "";
	if (/--check/.test(validate)) ok(id, validate);
	else bad(id, `validate=${validate}`);
}

// ───────────────────────────── C13：write-guard fail-closed ─────────────────────────────

async function checkWriteGuardTruncation() {
	const id = "C13 write-guard 缺 truncation 按截断处理";
	let mod;
	try {
		mod = await importTs("pi-file-write-guard/src/readkind.ts");
	} catch (error) {
		bad(id, `import 失败: ${short(error)}`);
		return;
	}
	if (typeof mod.readKindOf !== "function") {
		bad(id, "src/readkind.ts 未导出 readKindOf(arguments, details)");
		return;
	}
	const cases = [
		[{}, {}, "truncated", "details 缺失（未知）⇒ 保守按截断"],
		[{}, { truncation: { truncated: true } }, "truncated", "truncation.truncated=true"],
		[{}, { truncation: { truncated: false } }, "full", "truncation.truncated=false"],
		[{ offset: 10 }, { truncation: { truncated: false } }, "ranged", "ranged read（无 content hash）"],
		[{}, { truncation: { truncated: "yes" } }, "truncated", "非布尔 truncated ⇒ 保守按截断"],
	];
	const broken = cases
		.map(([args, details, want, label]) => ({ got: mod.readKindOf(args, details), want, label }))
		.filter(({ got, want }) => got !== want)
		.map(({ got, want, label }) => `${label}: got=${got} want=${want}`);
	if (broken.length === 0) ok(id, `${cases.length} 例行为断言`);
	else bad(id, broken.slice(0, 2).join(" | "));
}

// ───────────────────────────── 跑 ─────────────────────────────
const checks = [
	["C1", checkMailboxRoots],
	["C2", checkContractDoc],
	["C3", checkNoHardcodedRoot],
	["C4", checkCoreApiVersion],
	["C5", checkAutoRoot],
	["C6", checkBashParity],
	["C7", checkPlanVersionGuard],
	["C8", checkPlanKeepsUnknownKeys],
	["C9", checkWechatVendorVersion],
	["C10", checkWechatVendorProbe],
	["C11", checkHandoffReadiness],
	["C12", checkHandoffValidate],
	["C13", checkWriteGuardTruncation],
];
for (const [id, check] of checks) {
	try {
		await check();
	} catch (error) {
		bad(`${id}-crashed`, short(error));
	}
}
console.log(`SUMMARY pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
