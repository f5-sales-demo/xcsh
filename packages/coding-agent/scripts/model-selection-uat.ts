/** Herdr rendered-state acceptance. Run only against a dedicated, idle shell pane.
 * bun packages/coding-agent/scripts/model-selection-uat.ts --target dev --pane <returned-id> --report /tmp/uat.json
 * Targets: installed, dev, compiled. --live uses the existing profile for read-only navigation.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
const fail = false;
const empty = false;
const discoveryDelayMs = 0;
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
	await command("/model");
	return wait(
		"provider choices",
		text =>
			text.includes("Model providers") &&
			text.includes("Saved for new conversations") &&
			text.includes("Open /login"),
	);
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
	await wait("ready", text => text.includes("0%"), 45000);
	const screen = await openPicker();
	if (values.live) {
		await keys("Escape");
	} else {
		if (!screen.includes("This conversation · uat-cloud-a/uat-model") || !screen.includes("--model"))
			throw new Error("The exact launch override is missing");
		if (/LiteLLM|ChatGPT Plus\/Pro|LM Studio/.test(screen))
			throw new Error("The family picker advertised an unconfigured provider");
		await keys("Enter");
		await wait("provider management", text => text.includes("Your providers") && text.includes("Add provider…"));
		await keys("Escape");
		await wait("back to family picker", text => text.includes("Model providers"));
		await keys("Escape");
		await command("Reply with the fixture marker.");
		await wait("exact launch model reply", text => text.includes("UAT_OK") && receipts.length > 0);
		if (receipts.at(-1)?.provider !== "uat-cloud-a")
			throw new Error("Opening the family picker changed the explicit launch route");
	}
	await command("/exit");
	await wait("shell after replay", text => text.split("\n").some(line => line.trim() === "XCSH_MODEL_UAT_EXITED"));
	outcome = "passed";
} catch (cause) {
	error = String(cause);
} finally {
	server.stop(true);
	await rm(profile, { recursive: true, force: true });
	await Bun.write(
		values.report,
		JSON.stringify(
			{
				target: values.target,
				pane,
				cwd: root,
				live: values.live,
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
