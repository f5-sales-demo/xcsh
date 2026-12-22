/** Herdr rendered-state acceptance. Run only against a dedicated, idle shell pane.
 * bun packages/coding-agent/scripts/model-selection-uat.ts --target dev --pane <returned-id> --report /tmp/uat.json
 * Targets: installed, dev, compiled. --live uses the existing profile for read-only navigation.
 */

import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createThinkingConfig, Effort, getBundledProviders } from "@f5-sales-demo/pi-ai";
import { CURRENT_CONFIG_VERSION } from "../src/config/auto-config";

if (process.env.HERDR_ENV !== "1") throw new Error("Run inside Herdr");
const { values } = parseArgs({
	options: {
		target: { type: "string", default: "dev" },
		executable: { type: "string" },
		pane: { type: "string" },
		report: { type: "string" },
		live: { type: "boolean", default: false },
	},
});
if (!values.pane || !values.report) throw new Error("--pane (dedicated idle shell) and --report are required");
const pane = values.pane;
const root = resolve(import.meta.dir, "../../..");
const launches: Record<string, string> = {
	installed: "xcsh",
	dev: "bun run dev",
	compiled: "packages/coding-agent/dist/xcsh",
};
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const launch = values.executable ? quote(resolve(values.executable)) : launches[values.target!];
if (!launch) throw new Error("Unknown target");
const receipts: { provider: string; model: string; turns: number; reasoning?: string }[] = [];
const snapshots: { step: string; text: string }[] = [];
const discoveryRequests: Record<string, number> = {};
const profile = await mkdtemp(join(tmpdir(), "xcsh-model-uat-"));
const models = ["uat-cloud-a", "uat-cloud-b", "ollama"];
let fail = false;
let empty = false;
let discoveryDelayMs = 0;
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const url = new URL(request.url);
		const provider = url.pathname.split("/")[1];
		if (url.pathname.endsWith("/models")) {
			discoveryRequests[provider] = (discoveryRequests[provider] ?? 0) + 1;
			await Bun.sleep(discoveryDelayMs);
			return fail
				? new Response("Controlled outage", { status: 503 })
				: Response.json({ data: empty ? [] : [{ id: "uat-model" }] });
		}
		if (url.pathname.endsWith("/chat/completions")) {
			const body = (await request.json()) as {
				model: string;
				messages: { role: string }[];
				reasoning_effort?: string;
			};
			receipts.push({
				provider,
				model: body.model,
				turns: body.messages.filter(message => message.role === "user").length,
				reasoning: body.reasoning_effort,
			});
			const chunk = {
				id: "uat",
				object: "chat.completion.chunk",
				created: 1,
				model: body.model,
				choices: [{ index: 0, delta: { role: "assistant", content: "UAT_OK" }, finish_reason: null }],
			};
			return new Response(
				`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		}
		return new Response("Not found", { status: 404 });
	},
});
await mkdir(join(profile, "agent"));
const agentDir = join(profile, "agent");
await Bun.write(
	join(agentDir, "models.yml"),
	Bun.YAML.stringify({
		version: CURRENT_CONFIG_VERSION,
		providers: Object.fromEntries(
			models.map(provider => [
				provider,
				{
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${server.port}/${provider}/v1`,
					auth: "none",
					discovery: { type: "openai-compat" },
					compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
					models: [
						{
							id: "uat-model",
							contextWindow: 32000,
							maxTokens: 1024,
							reasoning: true,
							thinking: createThinkingConfig([Effort.Low, Effort.Medium, Effort.High]),
						},
					],
				},
			]),
		),
	}),
);
await Bun.write(
	join(agentDir, "config.yml"),
	Bun.YAML.stringify({
		modelRoles: {
			default: "uat-cloud-a/uat-model",
			smol: "uat-cloud-b/uat-model",
			plan: "uat-cloud-b/uat-model",
			"custom-review": "uat-cloud-b/uat-model",
		},
		disabledProviders: [...getBundledProviders(), "llama.cpp", "lm-studio"].filter(
			provider => !models.includes(provider),
		),
		routing: { mode: "auto" },
		compaction: { enabled: false },
		checkForUpdates: false,
	}),
);
async function herdr(...args: string[]): Promise<string> {
	const child = Bun.spawn(["herdr", ...args], { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code) throw new Error(`herdr ${args[0]} ${args[1]}: ${stderr}`);
	return stdout;
}
async function keys(...input: string[]) {
	for (const key of input) {
		await herdr("pane", "send-keys", pane, key);
		// Let each dialog transition settle before sending a key to the next view.
		await Bun.sleep(150);
	}
}
async function frameAnsi() {
	return herdr("pane", "read", pane, "--source", "visible", "--ansi", "--raw");
}
async function rendered() {
	return Bun.stripANSI(await frameAnsi());
}
async function providerTabRow() {
	return (await frameAnsi()).split("\n").find(line => Bun.stripANSI(line).includes("Models:"));
}
async function wait(step: string, predicate: (text: string) => boolean, timeout = 20000) {
	const until = Date.now() + timeout;
	let text = "";
	do {
		text = await rendered();
		if (predicate(text)) {
			snapshots.push({ step, text: sanitize(text) });
			return text;
		}
		await Bun.sleep(150);
	} while (Date.now() < until);
	snapshots.push({ step, text: sanitize(text) });
	throw new Error(`Rendered assertion failed: ${step}`);
}
function sanitize(text: string) {
	return text
		.replace(/(?:sk-|ghp_|gho_)[\w-]+/g, "[REDACTED]")
		.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
		.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[EMAIL]");
}
async function command(text: string) {
	await herdr("pane", "send-text", pane, text);
	await Bun.sleep(150);
	await keys("Enter");
}
async function openPicker() {
	for (let attempt = 0; attempt < 3 && (await rendered()).includes("Choose a model"); attempt++) {
		await keys("Escape");
		await Bun.sleep(150);
	}
	await command("/model");
	await wait("family choices", text => text.includes("Browse individual models…"));
	for (let attempt = 0; attempt < 2 && !/[❯>] Browse individual models/.test(await rendered()); attempt++) {
		await keys("Down");
	}
	await keys("Enter");
	await wait("open picker", text => text.includes("Models:") && text.includes("Actions") && text.includes("Ctrl+R:"));
}
async function assertRefreshGeometry(label: string) {
	const idle = await rendered();
	const modelLine = idle.split("\n").find(line => line.includes("uat-model") && /[❯>] /.test(line));
	if (!modelLine) throw new Error("Expected a fixture model before geometry check");
	const row = idle.split("\n").indexOf(modelLine);
	discoveryDelayMs = 900;
	try {
		await keys("ctrl+r");
		const first = await wait(`${label} spinner start`, text => text.includes("Refreshing "));
		const next = await wait(`${label} spinner advances`, text => text.includes("Refreshing ") && text !== first);
		for (const text of [first, next]) {
			if (text.split("\n").findIndex(line => line.includes("uat-model") && /[❯>] /.test(line)) !== row) {
				throw new Error(`${label}: refresh moved model row`);
			}
		}
		const settled = await wait(`${label} spinner settles`, text => !text.includes("Refreshing "));
		if (settled !== idle) throw new Error(`${label}: refresh changed established layout`);
	} finally {
		discoveryDelayMs = 0;
	}
}
let outcome = "failed";
let error: string | undefined;
try {
	const environment = values.live
		? ""
		: `env -i PATH=${quote([...new Set([resolve(Bun.which("bun")!, ".."), ...(Bun.which("xcsh") ? [resolve(Bun.which("xcsh")!, "..")] : []), "/usr/local/bin", "/usr/bin", "/bin"])].join(":"))} HOME=${quote(profile)} TERM=xterm-256color HERDR_ENV=1 PI_CODING_AGENT_DIR=${quote(agentDir)} `;
	const launchCommand = `cd ${quote(root)} && ${environment}${launch} --no-lsp --no-extensions --no-skills --no-memories --no-title`;
	await herdr(
		"pane",
		"run",
		pane,
		launchCommand +
			(values.live ? " --no-session" : " --model uat-cloud-a/uat-model") +
			"; printf '\nXCSH_MODEL_UAT_EXITED\n'",
	);

	await Bun.sleep(1500);
	await wait("ready", text => text.includes("0%"), 45000);
	await Bun.sleep(2500);
	await openPicker();
	const providerTabs = (await rendered()).split("\n").find(line => line.includes("Models:"));
	if (!providerTabs) throw new Error("Provider navigation missing");
	async function assertHealthyPicker(step: string, timeout = 20000) {
		const text = await wait(step, text => text.includes(providerTabs!) && !text.includes("Refreshing "), timeout);
		if (
			/Unable to connect|Provider unavailable|authentication required|availability unverified|Ctrl\+R: retry/i.test(
				text,
			)
		) {
			throw new Error(`Unresolved provider state at ${step}; inspect the captured screen`);
		}
		if (!values.live && /llama\.cpp:|LM Studio:/.test(text)) {
			throw new Error(`Unconfigured local runtime advertised at ${step}`);
		}
	}
	await assertHealthyPicker("initial provider health", 60000);
	for (let i = 0; i < 9; i++) {
		await keys("Tab");
		await Bun.sleep(200);
		await wait(`cycle ${i}`, text => text.includes("Models:") && text.includes(providerTabs!));
		await assertHealthyPicker(`provider health ${i}`);
	}
	await keys("Shift+Tab");
	if (!values.live) {
		await Bun.sleep(200);
		await assertHealthyPicker("geometry ready");
		await assertRefreshGeometry("normal layout");
		const split = JSON.parse(
			await herdr("pane", "split", pane, "--direction", "right", "--ratio", "0.33", "--cwd", root, "--no-focus"),
		);
		const sibling = split.result.pane.pane_id as string;
		try {
			await wait("narrow navigation", text => text.includes("Models:") && text.includes("Ctrl+R:"));
			await assertRefreshGeometry("narrow layout");
		} finally {
			await herdr("pane", "close", sibling);
		}
		const reasoning = (text: string) => text.includes("Reasoning") && text.includes("Low");
		const chooseLow = async () => {
			await wait("reasoning", reasoning);
			for (let attempt = 0; attempt < 8 && !(await rendered()).match(/[❯>] Low/); attempt++) {
				await keys("Down");
			}
			await wait("selected reasoning", text => /[❯>] Low/.test(text));
			await keys("Enter");
			await wait("scope", text => text.includes("Scope") && text.includes("Pin this model for this conversation"));
		};
		for (const provider of ["uat-cloud-a", "uat-cloud-b", "ollama", "uat-cloud-a"]) {
			const selector = `${provider}/uat-model`;
			await herdr("pane", "send-text", pane, selector);
			await wait(`search ${provider}`, text => text.includes(`Search all providers: ${selector}`));
			const previousTab = await providerTabRow();
			await keys("Tab");
			if ((await providerTabRow()) === previousTab) throw new Error("Tab did not move providers during search");
			await wait("global query survives Tab", text => text.includes(`Search all providers: ${selector}`));
			await keys("Shift+Tab", "Enter");
			await wait("reasoning before Back", reasoning);
			await keys("Escape");
			await wait(
				"Back restores global search",
				text => text.includes(`Search all providers: ${selector}`) && /[❯>] uat-model/.test(text),
			);
			await keys("Enter");
			await chooseLow();
			await keys("Enter");
			await wait("applied", text => text.includes(`This conversation: ${selector} · reasoning low`));
			const before = receipts.length;
			await command("Say UAT_OK.");
			await wait(`response ${provider}`, text => text.includes("UAT_OK") && receipts.length > before);
			if (receipts.at(-1)?.provider !== provider || receipts.at(-1)?.model !== "uat-model")
				throw new Error("Request routed to the wrong connection or model");
			if (receipts.at(-1)?.reasoning !== "low") throw new Error("Request lost the selected reasoning level");
			await openPicker();
		}
		for (const [role, name] of [
			["smol", "SMOL"],
			["slow", "SLOW"],
			["plan", "PLAN"],
			["custom-review", "custom-review"],
		] as const) {
			await herdr("pane", "send-text", pane, "uat-cloud-b/uat-model");
			await keys("Enter");
			await chooseLow();
			await keys("Down", "Down", "Enter");
			await wait("role list", text => text.includes("Roles"));
			for (let attempt = 0; attempt < 16; attempt++) {
				if (
					(await rendered())
						.split("\n")
						.some(line => /[❯>] /.test(line) && line.toLowerCase().includes(name.toLowerCase()))
				)
					break;
				await keys("Down");
			}
			await wait(`selected role ${role}`, text =>
				text.split("\n").some(line => /[❯>] /.test(line) && line.toLowerCase().includes(name.toLowerCase())),
			);
			await keys("Enter");
			await wait(`saved ${role}`, text => text.includes(`Role ${role}: uat-cloud-b/uat-model · reasoning low`));
			const roles = (
				Bun.YAML.parse(await Bun.file(join(agentDir, "config.yml")).text()) as {
					modelRoles: Record<string, string>;
				}
			).modelRoles;
			if (!roles[role]?.startsWith("uat-cloud-b/uat-model") || !roles[role].endsWith(":low"))
				throw new Error(`Role ${role} and its reasoning level were not saved`);
			await openPicker();
		}
		await keys("Escape");
		const planActive = (text: string) => text.split("\n").some(line => /^╭─.*\bPlan\b/.test(line));
		await command("/plan");
		await wait("plan enabled", planActive);
		const beforePlan = receipts.length;
		await command("Say UAT_OK in planning mode.");
		await wait("plan response", text => text.includes("UAT_OK") && receipts.length > beforePlan);
		if (receipts.at(-1)?.provider !== "uat-cloud-b") throw new Error("Plan request used the wrong provider");
		await keys("Shift+Tab");
		await wait("plan restored", text => !planActive(text));
		const beforeRestore = receipts.length;
		await command("Say UAT_OK after planning.");
		await wait("restored response", text => text.includes("UAT_OK") && receipts.length > beforeRestore);
		if (receipts.at(-1)?.provider !== "uat-cloud-a")
			throw new Error("Plan exit did not restore conversation provider");
		await openPicker();
		// Cancellation and reopening must leave saved default unchanged.
		await keys("Enter");
		await keys("Escape");
		await keys("Escape");
		await openPicker();
		fail = true;
		await keys("ctrl+r");
		await wait("outage", text => text.includes("Ctrl+R: retry") || text.includes("Cached model list"));
		fail = false;
		empty = true;
		await keys("ctrl+r");
		await wait("empty", text => /empty catalog|provider reported no models/i.test(text));
		empty = false;
		await keys("ctrl+r");
		await wait(
			"recovery",
			text => text.includes("uat-model") && !/empty catalog|provider reported no models|Refreshing /i.test(text),
		);
		const persisted = Bun.YAML.parse(await Bun.file(join(agentDir, "config.yml")).text()) as {
			modelRoles: { default: string };
		};
		if (persisted.modelRoles.default !== "uat-cloud-a/uat-model")
			throw new Error("Conversation selection changed the default");
		await keys("Escape");
		const beforeRecoveryProbe = receipts.length;
		await command("Say UAT_OK after the cancelled choice and failed refresh.");
		await wait(
			"active model after recovery",
			text => text.includes("UAT_OK") && receipts.length > beforeRecoveryProbe,
		);
		if (receipts.at(-1)?.provider !== "uat-cloud-a" || receipts.at(-1)?.reasoning !== "low")
			throw new Error("Cancellation or failed refresh changed the active model or reasoning");
		await openPicker();
		// Resume a conversation choice which differs from the saved default.
		await herdr("pane", "send-text", pane, "uat-cloud-b/uat-model");
		await keys("Enter");
		await chooseLow();
		await keys("Enter");
		await wait("resume selection", text => text.includes("0%") && !reasoning(text));
		await command("/exit");
		await wait("shell after exit", text => text.split("\n").some(line => line.trim() === "XCSH_MODEL_UAT_EXITED"));
		await herdr("pane", "run", pane, `${launchCommand} --continue; printf '\nXCSH_MODEL_UAT_EXITED\n'`);
		await Bun.sleep(4000);
		await wait("resumed", text => text.includes("0%"));
		const beforeResume = receipts.length;
		const previousTurns = receipts.at(-1)!.turns;
		await command("Say UAT_OK after resume.");
		await wait("resumed response", text => text.includes("UAT_OK") && receipts.length > beforeResume);
		if (receipts.at(-1)?.provider !== "uat-cloud-b" || receipts.at(-1)!.turns <= previousTurns)
			throw new Error("Resume lost conversation selection or history");
		await openPicker();
		await herdr("pane", "send-text", pane, "uat-cloud-b/uat-model");
		await keys("Enter");
		await chooseLow();
		await keys("Down", "Enter");
		await wait("default saved", text => text.includes("0%") && !reasoning(text));
		const afterDefault = Bun.YAML.parse(await Bun.file(join(agentDir, "config.yml")).text()) as {
			modelRoles: { default: string };
		};
		if (afterDefault.modelRoles.default !== "uat-cloud-b/uat-model:low") throw new Error("Default not persisted");
		await openPicker();
		await herdr("pane", "send-text", pane, "uat-cloud-a/uat-model");
		await keys("Enter");
		await chooseLow();
		await keys("Down");
		const configPath = join(agentDir, "config.yml");
		await rename(configPath, `${configPath}.backup`);
		await mkdir(configPath);
		try {
			await keys("Enter");
			await wait(
				"persistence failure",
				text =>
					(text.includes("EISDIR") || text.includes("directory")) &&
					text.includes("Could not apply:") &&
					text.includes("Enter to retry."),
			);
		} finally {
			await rm(configPath, { recursive: true });
			await rename(`${configPath}.backup`, configPath);
		}
		for (let i = 0; i < 6; i++) {
			const text = await rendered();
			if (
				!text.includes("Choose a model") &&
				!reasoning(text) &&
				!text.includes("Pin this model for this conversation")
			)
				break;
			await keys("Escape");
		}
		const beforeFailureProbe = receipts.length;
		await command("Say UAT_OK after the failed default write.");
		await wait(
			"failed write preserves active model",
			text => text.includes("UAT_OK") && receipts.length > beforeFailureProbe,
		);
		if (receipts.at(-1)?.provider !== "uat-cloud-b") throw new Error("Failed default write changed the active model");
		await command("/login");
		const login = await wait(
			"login management",
			text => text.includes("Your providers") && text.includes("Add provider…"),
		);
		for (const expected of ["uat-cloud-a", "uat-cloud-b", "Ollama", "Add provider…"]) {
			if (!login.includes(expected)) throw new Error(`Login management omitted ${expected}`);
		}
		for (const absent of ["LM Studio", "llama.cpp"]) {
			if (login.includes(absent)) throw new Error(`Login management advertised absent ${absent}`);
		}
		await keys("Down", "Down", "Right");
		await wait("login details", text => text.includes("Manage uat-cloud-a") && text.includes("Choose model"));
		await keys("Escape", "Home", "Enter");
		await wait("provider catalog", text => text.includes("Connect a provider") && !text.includes("Add provider…"));
		await herdr("pane", "send-text", pane, "lm-studio");
		await wait("provider catalog search", text => text.includes("LM Studio") && text.includes("Local / proxy"));
		await keys("Escape", "Escape", "Escape");
		await command("/logout");
		await wait("empty logout", text => text.includes("No stored provider credentials to remove"));
	}
	await keys("Escape");
	await command("/exit");
	await wait("shell after replay", text => text.split("\n").some(line => line.trim() === "XCSH_MODEL_UAT_EXITED"));
	outcome = "passed";
} catch (cause) {
	error = String(cause);
} finally {
	server.stop(true);
	if (outcome === "passed" || values.live) await rm(profile, { recursive: true, force: true });
	await Bun.write(
		values.report,
		JSON.stringify(
			{
				target: values.target,
				pane,
				cwd: root,
				live: values.live,
				profile: values.live || outcome === "passed" ? undefined : profile,
				outcome,
				error,
				receipts,
				discoveryRequests,
				snapshots,
			},
			null,
			2,
		),
	);
}
console.log(JSON.stringify({ target: values.target, pane, outcome, error, report: values.report }));
if (outcome !== "passed") process.exitCode = 1;
