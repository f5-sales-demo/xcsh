/** Built-CLI recovery qualification against a disposable local provider. No account credentials. */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getBundledProviders } from "@f5-sales-demo/pi-ai";
import { PtySession } from "@f5-sales-demo/pi-natives";
import { CURRENT_CONFIG_VERSION } from "../src/config/auto-config";
import { createCaptureTerminal, terminalViewportAnsi, writeTerminalCapture } from "./terminal-capture";

const binary = resolve(process.argv[2] ?? "packages/coding-agent/dist/xcsh");
const report = resolve(process.argv[3] ?? "reconnection-qualification.json");
const profile = await mkdtemp(join(tmpdir(), "xcsh-reconnect-uat-"));
const output = dirname(report);
const captures: Array<{ name: string; screen: string; streamSha256: string; image: string }> = [];
const requests: Array<{ scenario: string; users: number }> = [];
let scenario = "ready";
let cut = false;
let fail = false;
let active = true;
let serial = 0;
let server!: ReturnType<typeof Bun.serve>;
const success = (text: string) => {
	const chunk = {
		id: `uat-${serial++}`,
		object: "chat.completion.chunk",
		created: 1,
		model: "uat-model",
		choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
	};
	return new Response(
		`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
};
function start(port: number) {
	active = true;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		async fetch(request) {
			if (new URL(request.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "uat-model" }] });
			const body = (await request.json()) as { messages: Array<{ role: string }> };
			requests.push({ scenario, users: body.messages.filter(message => message.role === "user").length });
			if (fail)
				return Response.json(
					{ error: { code: "server_error", message: "Controlled provider outage" } },
					{ status: 503 },
				);
			if (cut) {
				cut = false;
				const chunk = {
					id: "cut",
					object: "chat.completion.chunk",
					created: 1,
					model: "uat-model",
					choices: [{ index: 0, delta: { role: "assistant", content: "UNFINISHED_OUTPUT" }, finish_reason: null }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			}
			await Bun.sleep(350);
			return success(`${scenario.toUpperCase()}_RECOVERED`);
		},
	});
	return server.port!;
}
const port = start(0);
const terminal = createCaptureTerminal(110, 36);
const pty = new PtySession();
let ended = false;
let writes = Promise.resolve();
let stream = "";
let processFailure: Error | null = null;
let done: Promise<unknown> | undefined;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
terminal.onData(data => {
	if (!ended) pty.write(data);
});
const screen = () =>
	Array.from(
		{ length: terminal.rows },
		(_, row) => terminal.buffer.active.getLine(terminal.buffer.active.viewportY + row)?.translateToString(true) ?? "",
	).join("\n");
async function wait(label: string, predicate: () => boolean, timeout = 30_000) {
	const deadline = performance.now() + timeout;
	while (performance.now() < deadline) {
		await writes;
		if (processFailure) throw processFailure;
		if (predicate()) return;
		if (ended) throw new Error(`CLI exited before ${label}`);
		await Bun.sleep(25);
	}
	throw new Error(`Timed out waiting for ${label}: ${screen()}`);
}
async function capture(name: string) {
	await writes;
	const text = screen();
	if ((text.match(/Reconnecting\.\.\./g) ?? []).length > 1) throw new Error("Repeated reconnect rows");
	await writeTerminalCapture(
		output,
		name,
		terminalViewportAnsi(terminal),
		{ columns: 110, rows: 36 },
		{ foreground: "#d8dee9", background: "#101522" },
		{ kind: "actual-terminal-viewport", source: "built-cli-pty", binary },
	);
	captures.push({
		name,
		screen: text,
		streamSha256: createHash("sha256").update(stream).digest("hex"),
		image: `${name}.png`,
	});
	for (const extension of ["ansi", "txt", "pango", "json"])
		await rm(join(output, `${name}.${extension}`), { force: true });
}
let failure: string | undefined;
try {
	const agentDir = join(profile, "agent");
	await mkdir(agentDir);
	await Bun.write(
		join(agentDir, "models.yml"),
		Bun.YAML.stringify({
			version: CURRENT_CONFIG_VERSION,
			providers: {
				"reconnect-uat": {
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					auth: "none",
					discovery: { type: "openai-compat" },
					models: [{ id: "uat-model", contextWindow: 32000, maxTokens: 1024, reasoning: false }],
				},
			},
		}),
	);
	await Bun.write(
		join(agentDir, "config.yml"),
		Bun.YAML.stringify({
			modelRoles: { default: "reconnect-uat/uat-model", smol: "reconnect-uat/uat-model" },
			disabledProviders: getBundledProviders(),
			routing: { mode: "off" },
			compaction: { enabled: false },
			memories: { enabled: false },
			checkForUpdates: false,
			completion: { notify: "off" },
		}),
	);
	const command = [
		"env",
		"-i",
		`PATH=${process.env.PATH}`,
		`HOME=${profile}`,
		"TERM=xterm-256color",
		`PI_CODING_AGENT_DIR=${agentDir}`,
		binary,
		"--model",
		"reconnect-uat/uat-model",
		"--api-key",
		"synthetic",
		"--no-lsp",
		"--no-extensions",
		"--no-skills",
		"--no-memories",
		"--no-title",
		"--no-tools",
		"--no-session",
	]
		.map(quote)
		.join(" ");
	done = pty
		.start({ command, cwd: profile, cols: 110, rows: 36, timeoutMs: 120_000 }, (error, chunk) => {
			if (error) processFailure = error;
			stream += chunk ?? "";
			writes = writes.then(() => new Promise<void>(resolveWrite => terminal.write(chunk ?? "", resolveWrite)));
		})
		.finally(() => {
			ended = true;
		});
	await wait("ready editor", () => screen().includes("idle") && screen().includes("╰─"));
	scenario = "outage";
	server.stop(true);
	active = false;
	pty.write("Original outage input\r");
	await wait("request reconnect", () => screen().includes("Reconnecting..."));
	await capture("request-wait");
	await wait("unlimited network wait", () => screen().includes("Reconnecting... waiting for network"));
	await capture("network-wait");
	start(port);
	await wait("outage recovery", () => screen().includes("OUTAGE_RECOVERED") && !screen().includes("Reconnecting..."));
	await capture("outage-resumed");
	if (requests.filter(request => request.scenario === "outage").some(request => request.users !== 1))
		throw new Error("Original input duplicated");
	scenario = "stream";
	cut = true;
	pty.write("Continue after a text cut\r");
	await wait("stream reconnect", () => screen().includes("Reconnecting... 1/5"));
	await capture("stream-wait");
	await wait("stream recovery", () => screen().includes("STREAM_RECOVERED") && !screen().includes("Reconnecting..."));
	if (screen().includes("UNFINISHED_OUTPUT")) throw new Error("Unfinished output retained");
	await capture("stream-resumed");
	scenario = "cancel";
	server.stop(true);
	active = false;
	pty.write("Cancel this outage\r");
	await wait("cancellable wait", () => screen().includes("waiting for network"));
	pty.write("retained-draft");
	pty.write("\x03");
	await wait(
		"interruption",
		() => /aborted|interrupted|cancelled/i.test(screen()) && !screen().includes("Reconnecting..."),
	);
	if (!screen().includes("retained-draft")) throw new Error("Draft lost during interruption");
	await capture("cancelled-draft");
	start(port);
	scenario = "next";
	pty.write("\x15Next turn after cancellation\r");
	await wait("next turn", () => screen().includes("NEXT_RECOVERED"));
	scenario = "bounded";
	fail = true;
	pty.write("Exhaust the bounded retry budget\r");
	await wait("last bounded attempt", () => screen().includes("Reconnecting... 5/5"));
	await capture("bounded-last-wait");
	await wait(
		"bounded exhaustion",
		() => !screen().includes("Reconnecting...") && /Controlled provider outage/.test(screen()),
	);
	await capture("bounded-exhausted");
	if (requests.filter(request => request.scenario === "bounded").length !== 10)
		throw new Error("Bounded request/stream budgets multiplied");
	if ((screen().match(/Controlled provider outage/g) ?? []).length !== 1) throw new Error("Repeated terminal errors");
	scenario = "after";
	fail = false;
	pty.write("A successful turn after exhaustion\r");
	await wait("post-exhaustion turn", () => screen().includes("AFTER_RECOVERED"));
	await capture("after-exhaustion");
} catch (error) {
	failure = error instanceof Error ? error.message : String(error);
} finally {
	if (!ended && done) {
		pty.write("\x04");
		await Promise.race([done, Bun.sleep(1000)]);
		if (!ended) pty.kill();
	}
	if (done) await done.catch(() => {});
	if (active) server.stop(true);
	terminal.dispose();
	await rm(profile, { recursive: true, force: true });
	await mkdir(output, { recursive: true });
	await Bun.write(
		report,
		JSON.stringify(
			{
				owner: "xcsh issue 5353",
				purpose: "Built CLI recovery acceptance",
				releaseCondition: "Remove private captures after merge and qualification review",
				binarySha256: createHash("sha256")
					.update(await readFile(binary))
					.digest("hex"),
				result: failure ? "fail" : "pass",
				failure,
				requests,
				captures,
				cleanup: "Disposable profile, provider and PTY removed",
			},
			null,
			2,
		),
	);
}
if (failure) throw new Error(failure);
console.log(`Built CLI recovery acceptance passed: ${report}`);
