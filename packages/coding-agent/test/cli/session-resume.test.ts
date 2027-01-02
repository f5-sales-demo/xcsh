import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import xterm from "@xterm/headless";
import { liteLLMGateway } from "../../src/config/litellm-audit";
import { RpcClient } from "../../src/modes/rpc/rpc-client";
import { seedLiteLLMQualifications } from "../helpers/litellm-qualification";

const cli = resolve(import.meta.dir, "../../src/cli.ts");
const flags = ["--no-skills", "--no-lsp", "--no-tools", "--no-memories"];
const title = "Restore cache jobs";

async function fixture() {
	const home = await realpath(await mkdtemp(join(tmpdir(), "xcsh-resume-cli-")));
	const agent = join(home, "agent");
	const cwd = join(home, "project");
	const sibling = join(home, "project-next");
	const custom = join(home, "custom store's journals");
	const provider = join(home, "fixture-provider.ts");
	await Promise.all([agent, cwd, sibling, custom].map(dir => mkdir(dir)));
	await Bun.write(
		join(agent, "config.yml"),
		'autoResume: true\nmarketplace:\n  autoUpdate: "off"\nstartup:\n  checkUpdate: false\nrouting:\n  defaultModelFamily: litellm/openai\n',
	);
	await Bun.write(
		provider,
		`export default function (pi) {
	pi.registerProvider("resume-fixture", {
		baseUrl: "http://127.0.0.1/unused", apiKey: "fixture-key", api: "resume-fixture",
		models: [{ id: "model", name: "Resume fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024 }],
		streamSimple(model, context) {
			const request = JSON.stringify(context.messages);
			const isTitle = request.includes("<user-message>");
			const text = isTitle && request.includes("Repair the worker") && request.includes("The cache worker is paused")
				? JSON.stringify({ title: ${JSON.stringify(title)}, provisional: false })
				: "The cache worker is paused";
			const message = { role: "assistant", content: [{ type: "text", text }],
				api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
			return { async *[Symbol.asyncIterator]() { yield { type: "done", reason: "stop", message }; },
				result: () => Promise.resolve(message) };
		}
	});
	pi.on("session_start", (_event, ctx) => Bun.write(${JSON.stringify(join(home, "runtime-cwd"))}, ctx.cwd));
}
`,
	);
	const modelIds = ["gpt-6-luna", "gpt-5.6-terra", "gpt-6.2-sol"];
	const dispatches: Array<{ model: string; title: boolean }> = [];
	const gateway = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/v1/models") return Response.json({ data: modelIds.map(id => ({ id })) });
			if (path !== "/v1/responses") return new Response(null, { status: 404 });
			const { input, model } = (await request.json()) as { input: unknown[]; model: string };
			const history = JSON.stringify(input);
			const isTitle = history.includes("<user-message>");
			dispatches.push({ model, title: isTitle });
			const text =
				isTitle && history.includes("Repair the worker") && history.includes("The cache worker is paused")
					? JSON.stringify({ title, provisional: false })
					: "The cache worker is paused";
			const output = { type: "message", id: "resume-output", role: "assistant" };
			const events = [
				{ type: "response.output_item.added", output_index: 0, item: { ...output, content: [] } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...output, content: [{ type: "output_text", text }] },
				},
				{ type: "response.completed", response: { id: "resume-response", status: "completed" } },
			];
			return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const baseUrl = new URL("/v1", gateway.url).href;
	const apiKey = "synthetic-resume-key";
	seedLiteLLMQualifications(agent, liteLLMGateway(baseUrl, apiKey, { catalog: baseUrl }), modelIds, {
		transport: "openai-responses",
	});
	await Bun.write(
		join(agent, "models.yml"),
		JSON.stringify({
			configVersion: 2,
			providers: {
				litellm: { baseUrl, api: "openai-completions", apiKey, discovery: { type: "openai-compat", baseUrl } },
			},
		}),
	);
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		USERPROFILE: home,
		TERM: "xterm-256color",
		PI_CODING_AGENT_DIR: agent,
		XCSH_PROFILE_DISCOVERY: "0",
		TMUX_PANE: "resume-fixture",
	};
	const argv = (...args: string[]) => [process.execPath, cli, ...args, ...flags, "--extension", provider];
	return { agent, argv, cwd, custom, dispatches, env, home, provider, sibling, stop: () => gateway.stop(true) };
}

async function writeSession(dir: string, cwd: string, id: string, title: string, mtime: number) {
	const file = join(dir, `${id}.jsonl`);
	const timestamp = "2026-01-01T00:00:00.000Z";
	await Bun.write(
		file,
		`${JSON.stringify({ type: "session", version: 3, id, cwd, title, timestamp })}\n${JSON.stringify({
			type: "message",
			id: "abcdef01",
			parentId: null,
			timestamp,
			message: { role: "user", content: `History for ${id}`, timestamp: Date.parse(timestamp) },
		})}\n`,
	);
	await utimes(file, mtime, mtime);
	return file;
}

test("startup resume aliases, last, and exact paths activate the expected history", async () => {
	const { agent, argv, cwd, custom, env, home, sibling, stop } = await fixture();
	try {
		const local = join(agent, "sessions", "-project");
		const other = join(agent, "sessions", "-project-next");
		const old = await writeSession(local, cwd, "local-old", "Old local", 100);
		const recent = await writeSession(local, cwd, "local-recent", "Recent local", 200);
		const otherRecent = await writeSession(other, sibling, "other-recent", "Recent sibling", 300);
		const customLocal = await writeSession(custom, cwd, "custom-local", "Custom local", 150);
		await writeSession(custom, sibling, "custom-remote", "Custom remote", 250);
		const alias = join(home, "symlink");
		await symlink(cwd, alias, "dir");
		const breadcrumb = join(agent, "terminal-sessions", "tmux-resume-fixture");
		const runtimePath = (dir: string) => (process.platform === "darwin" ? dir.replace(/^\/private\//, "/") : dir);

		async function state(args: string[], from = cwd) {
			const child = Bun.spawn(argv(...args, "--mode", "rpc"), {
				cwd: from,
				env,
				stdin: new Blob(['{"type":"get_state"}\n{"type":"get_messages"}\n']),
				stdout: "pipe",
				stderr: "pipe",
			});
			const timer = setTimeout(() => child.kill(), 25_000);
			try {
				const [code, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				expect({ code, stderr }).toMatchObject({ code: 0 });
				const responses = stdout
					.trim()
					.split("\n")
					.map(line => JSON.parse(line));
				return {
					state: responses.find(item => item.command === "get_state")?.data,
					messages: responses.find(item => item.command === "get_messages")?.data.messages,
				};
			} finally {
				clearTimeout(timer);
			}
		}

		await Bun.write(breadcrumb, `${runtimePath(cwd)}\n${old}\n`);
		expect((await state(["--continue"])).state.sessionId).toBe("local-old");
		await Bun.write(breadcrumb, `${runtimePath(cwd)}\n${old}\n`);
		await utimes(old, 100, 100);
		expect((await state(["resume", "--last"], alias)).state.sessionId).toBe("local-recent");

		for (const args of [
			["resume", "Recent local"],
			["--resume", "local-rec"],
			["-r", "local-recent"],
			["--session", recent],
		]) {
			const resumed = await state(args);
			expect(resumed.state).toMatchObject({ sessionId: "local-recent", sessionFile: recent, messageCount: 1 });
			expect(resumed.messages).toEqual([expect.objectContaining({ content: "History for local-recent" })]);
		}
		await Promise.all([utimes(old, 100, 100), utimes(recent, 200, 200), utimes(otherRecent, 300, 300)]);
		expect((await state(["-C", cwd, "resume", "--last", "--all"])).state.sessionId).toBe("other-recent");
		expect(await Bun.file(join(home, "runtime-cwd")).text()).toBe(runtimePath(cwd));
		expect((await state(["resume", "Recent sibling", "--cd", "../project-next"])).state.sessionId).toBe(
			"other-recent",
		);
		expect(await Bun.file(join(home, "runtime-cwd")).text()).toBe(runtimePath(sibling));
		expect((await state(["resume", "--last", "--session-dir", custom])).state.sessionId).toBe("custom-local");
		await utimes(customLocal, 150, 150);
		expect((await state(["resume", "--last", "--all", "--session-dir", custom, "-C", cwd])).state.sessionId).toBe(
			"custom-remote",
		);
		const empty = join(home, "empty");
		await mkdir(empty);
		expect((await state(["resume", "--last"], empty)).state).toMatchObject({ messageCount: 0 });
	} finally {
		stop();
		await rm(home, { recursive: true, force: true });
	}
}, 120_000);

async function runTerminal(
	profile: Awaited<ReturnType<typeof fixture>>,
	args: string[],
	run: (
		output: () => string,
		send: (text: string) => void,
		child: { exited: Promise<number>; rawOutput: () => string; waitForInput: (context?: string) => Promise<void> },
	) => Promise<void>,
) {
	const runtimeCwdFile = join(profile.home, "runtime-cwd");
	await rm(runtimeCwdFile, { force: true });
	let output = "";
	let keyboardReady = false;
	const screen = new xterm.Terminal({ cols: 100, rows: 26, allowProposedApi: true });
	screen.parser.registerCsiHandler({ prefix: ">", final: "m" }, params => {
		if (params[0] === 4 && params[1] === 2) keyboardReady = true;
		return false;
	});
	const child = Bun.spawn(profile.argv(...args), {
		cwd: profile.cwd,
		env: profile.env,
		terminal: {
			cols: 100,
			rows: 26,
			data: (_pty, bytes) => {
				output += Buffer.from(bytes).toString();
				screen.write(bytes);
			},
		},
	});
	try {
		const terminal = child.terminal;
		if (!terminal) throw new Error("xcsh did not start with a PTY");
		const replies = screen.onData(text => terminal.write(text));
		try {
			await eventually(() => keyboardReady, "keyboard negotiation");
			await run(
				() => Bun.stripANSI(output),
				text => terminal.write(text),
				{
					exited: child.exited,
					rawOutput: () => output,
					waitForInput: context =>
						eventually(
							async () => {
								const text = Bun.stripANSI(output);
								const idleComposer = text
									.split("\n")
									.some(
										line =>
											line.trimStart().startsWith("╭─") &&
											line.includes(" idle ") &&
											(!context || line.includes(context)),
									);
								return (
									idleComposer &&
									text.includes("OpenAI · LiteLLM") &&
									(context !== undefined || (await Bun.file(runtimeCwdFile).exists()))
								);
							},
							context ? `the idle editor bound to ${context}` : "the session_start hook and idle editor",
						),
				},
			);
		} finally {
			replies.dispose();
		}
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		child.terminal?.close();
		screen.dispose();
	}
}

async function eventually(check: () => boolean | Promise<boolean>, description: string) {
	const deadline = Date.now() + 22_000;
	while (Date.now() < deadline) {
		if (await check()) return;
		await Bun.sleep(30);
	}
	throw new Error(`Timed out waiting for ${description}.`);
}

test.skipIf(process.platform === "win32")(
	"a completed turn produces a title visible in the picker after restart",
	async () => {
		const profile = await fixture();
		const dir = join(profile.agent, "sessions", "-project");
		try {
			await mkdir(dir, { recursive: true });
			await runTerminal(profile, ["resume", "--last", "Repair the worker"], async () => {
				await eventually(async () => {
					const files = await readdir(dir);
					for (const file of files.filter(file => file.endsWith(".jsonl"))) {
						const header = JSON.parse((await Bun.file(join(dir, file)).text()).split("\n")[0]);
						if (header.title === title && header.titleSource === "auto") return true;
					}
					return false;
				}, "the persisted contextual title");
			});
			await runTerminal(profile, ["resume"], output =>
				eventually(() => output().includes(title), "the picker title after restart"),
			);
		} finally {
			profile.stop();
			await rm(profile.home, { recursive: true, force: true });
		}
	},
	50_000,
);

test.skipIf(process.platform === "win32")(
	"in-session All scope follows the default or explicit storage boundary",
	async () => {
		const profile = await fixture();
		try {
			const configFile = join(profile.agent, "config.yml");
			await Bun.write(
				configFile,
				(await Bun.file(configFile).text()).replace("autoResume: true", "autoResume: false"),
			);
			await writeSession(
				join(profile.agent, "sessions", "-project-next"),
				profile.sibling,
				"other",
				"Sibling history",
				100,
			);
			await writeSession(profile.custom, profile.sibling, "custom", "Private store history", 100);

			for (const [args, expected, unexpected] of [
				[[], "Sibling history", "Private store history"],
				[["--session-dir", profile.custom], "Private store history", "Sibling history"],
			] as const) {
				await runTerminal(profile, [...args], async (output, send) => {
					await eventually(() => output().includes("idle"), "the interactive editor");
					send("\x1b[200~/resume\x1b[201~");
					await eventually(() => output().includes("/resume"), "the typed slash command");
					send("\r");
					await eventually(() => output().includes("Resume a previous session"), "the in-session picker");
					send("\x1b[C");
					await eventually(() => output().includes(expected), "the session from the All scope");
					send(`\x1b[200~${expected}\x1b[201~`);
					send("\r");
					await eventually(() => output().includes("Resumed session"), "the completed switch");
					expect(output()).toContain(args.length ? "History for custom" : "History for other");
					expect(output()).not.toContain(unexpected);
				});
			}
		} finally {
			profile.stop();
			await rm(profile.home, { recursive: true, force: true });
		}
	},
	105_000,
);

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

async function executePrintedResume(profile: Awaited<ReturnType<typeof fixture>>, command: string) {
	const argv = profile.argv();
	const entryEnd = argv.indexOf(cli) + 1;
	const invocation = argv.slice(0, entryEnd).map(shellQuote).join(" ");
	const fixtureFlags = argv.slice(entryEnd).map(shellQuote).join(" ");
	const child = Bun.spawn(["sh", "-c", `xcsh() { ${invocation} "$@"; }; ${command} --mode rpc ${fixtureFlags}`], {
		cwd: profile.cwd,
		env: profile.env,
		stdin: new Blob(['{"type":"get_state"}\n{"type":"get_messages"}\n']),
		stdout: "pipe",
		stderr: "pipe",
	});
	const timer = setTimeout(() => child.kill(), 25_000);
	try {
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({ code, stderr }).toMatchObject({ code: 0 });
		const replies = stdout
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		return {
			state: replies.find(reply => reply.command === "get_state")?.data,
			messages: replies.find(reply => reply.command === "get_messages")?.data.messages,
		};
	} finally {
		clearTimeout(timer);
	}
}

function printedResume(output: string): string {
	const command = output.match(/To continue this session, run:\r?\n *(xcsh resume .*?)\r?\n/)?.[1];
	if (!command) throw new Error("No resume command was printed");
	return command;
}

test.skipIf(process.platform === "win32")(
	"the terminal, print CLI, and RPC settle one answer each on the same resumed family",
	async () => {
		const profile = await fixture();
		const answer = "The cache worker is paused";
		const family = "litellm/openai";
		const model = "gpt-5.6-terra";
		try {
			let resume = "";
			await runTerminal(profile, [], async (output, send, child) => {
				await child.waitForInput();
				send("Show the worker status.\r");
				await eventually(() => output().includes(answer), "the terminal answer");
				send("/exit\r");
				await eventually(() => output().includes("To continue this session, run:"), "the resume command");
				expect(await child.exited).toBe(0);
				resume = printedResume(output());
			});

			const resumed = await executePrintedResume(profile, resume);
			expect(resumed.state).toMatchObject({ modelFamily: family, model: { id: model } });
			const sessionFile = resumed.state.sessionFile as string;
			const assistant = expect.objectContaining({
				role: "assistant",
				model,
				content: [expect.objectContaining({ type: "text", phase: "final_answer", text: answer })],
			});
			expect(resumed.messages.filter((message: { role: string }) => message.role === "assistant")).toEqual([
				assistant,
			]);

			const print = Bun.spawn(profile.argv("--session", sessionFile, "-p", "Show the worker status again."), {
				cwd: profile.cwd,
				env: profile.env,
				stdout: "pipe",
				stderr: "pipe",
				stdin: "ignore",
			});
			const timeout = setTimeout(() => print.kill(), 25_000);
			try {
				const [code, stdout, stderr] = await Promise.all([
					print.exited,
					new Response(print.stdout).text(),
					new Response(print.stderr).text(),
				]);
				expect({ code, stderr }).toMatchObject({ code: 0 });
				expect(stdout.trim()).toBe(answer);
			} finally {
				clearTimeout(timeout);
			}

			using rpc = new RpcClient({
				cliPath: cli,
				cwd: profile.cwd,
				env: profile.env,
				args: ["--session", sessionFile, ...flags, "--extension", profile.provider],
			});
			await rpc.start();
			const state = await rpc.getState();
			expect(state).toMatchObject({ modelFamily: family, model: { id: model }, sessionFile });
			expect(state.sessionId).toBe(resumed.state.sessionId);
			expect((await rpc.getMessages()).filter(message => message.role === "assistant")).toEqual([
				assistant,
				assistant,
			]);
			const events = await rpc.promptAndWait("Confirm the worker status.", undefined, 15_000);
			expect(events.filter(event => event.type === "message_end" && event.message.role === "assistant")).toEqual([
				expect.objectContaining({ message: assistant }),
			]);
			expect(await rpc.getLastAssistantText()).toBe(answer);
			expect(profile.dispatches.filter(dispatch => !dispatch.title).map(dispatch => dispatch.model)).toEqual([
				model,
				model,
				model,
			]);
		} finally {
			profile.stop();
			await rm(profile.home, { recursive: true, force: true });
		}
	},
	90_000,
);

test.skipIf(process.platform === "win32")(
	"/exit prints one executable resume command for the exact saved conversation after restoring the terminal",
	async () => {
		const profile = await fixture();
		try {
			const local = join(profile.agent, "sessions", "-project");
			const defaultFile = await writeSession(local, profile.cwd, "catalog-target", "Default history", 100);
			const ambiguousFile = await writeSession(local, profile.cwd, "ambiguous-target", "Local history", 100);
			await writeSession(
				join(profile.agent, "sessions", "-project-next"),
				profile.sibling,
				"ambiguous-target",
				"Other history",
				200,
			);
			const customFile = await writeSession(profile.custom, profile.cwd, "custom-target", "Custom history", 200);
			const external = join(profile.home, "external journals");
			const externalFile = await writeSession(external, profile.cwd, "external-target", "External history", 300);
			for (const [args, id, file, expectedCommand] of [
				[["resume", "catalog-target"], "catalog-target", defaultFile, "xcsh resume catalog-target"],
				[["resume", ambiguousFile], "ambiguous-target", ambiguousFile, `xcsh resume ${shellQuote(ambiguousFile)}`],
				[
					["resume", "custom-target", "--session-dir", profile.custom],
					"custom-target",
					customFile,
					`xcsh resume ${shellQuote(customFile)}`,
				],
				[["resume", externalFile], "external-target", externalFile, `xcsh resume ${shellQuote(externalFile)}`],
			] as const) {
				let command = "";
				await runTerminal(profile, [...args], async (output, send, child) => {
					await child.waitForInput();
					if (id === "custom-target") {
						const image = join(profile.cwd, "small.png");
						await Bun.write(
							image,
							Buffer.from(
								"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
								"base64",
							),
						);
						send(`\x1b[200~${image}\x1b[201~`);
						await eventually(() => output().includes("Image1"), "finished image attachment");
					}
					send("/exit\r");
					await eventually(() => output().includes(expectedCommand), `printed resume command for ${id}`);
					expect(await child.exited).toBe(0);
					const raw = child.rawOutput();
					const hint = "To continue this session, run:";
					const position = raw.indexOf(hint);
					expect(position).toBeGreaterThan(raw.lastIndexOf("\x1b[?2004l"));
					expect(raw.lastIndexOf("\x1b[?2004l")).toBeGreaterThanOrEqual(0);
					const notice = Bun.stripANSI(raw.slice(0, raw.lastIndexOf("\x1b[?2004l")));
					expect(notice).toContain("Exiting…");
					expect(raw.match(/To continue this session, run:/g)).toHaveLength(1);
					command = printedResume(output());
					expect(command).toBe(expectedCommand);
				});
				const result = await executePrintedResume(profile, command);
				expect(result.state).toMatchObject({ sessionId: id, sessionFile: file });
				expect(result.messages).toEqual([expect.objectContaining({ content: `History for ${id}` })]);
				if (id === "custom-target") {
					const draft = await Bun.file(join(file.slice(0, -6), "draft.json")).json();
					expect(draft.attachments).toHaveLength(1);
					expect(Object.values(draft.sources)).toEqual([expect.objectContaining({ mimeType: "image/png" })]);
					expect(JSON.stringify(draft.editor)).not.toContain("/exit");
					await runTerminal(profile, ["resume", file], async output => {
						await eventually(() => output().includes("[Image #1]"), "the recovered image in the resumed draft");
					});
				}
			}
		} finally {
			profile.stop();
			await rm(profile.home, { recursive: true, force: true });
		}
	},
	110_000,
);

test.skipIf(process.platform === "win32")(
	"/exit offers a saved startup journal, stays quiet in memory, and reports save failures after terminal restoration",
	async () => {
		const profile = await fixture();
		try {
			await runTerminal(profile, [], async (output, send, child) => {
				await child.waitForInput();
				send("/exit\r");
				expect(await child.exited).toBe(0);
				expect(printedResume(output())).toMatch(/^xcsh resume [a-zA-Z0-9_-]+$/);
				expect(output()).not.toContain("Or run xcsh resume");
			});
			await runTerminal(profile, ["--no-session"], async (output, send, child) => {
				await child.waitForInput();
				send("/exit\r");
				expect(await child.exited).toBe(0);
				expect(output()).not.toContain("xcsh resume");
				expect(output()).not.toContain("Session ID: ");
			});
			await runTerminal(profile, ["--session-dir", profile.custom], async (output, send, child) => {
				await child.waitForInput();
				await rename(profile.custom, `${profile.custom}.original`);
				await Bun.write(profile.custom, "block journal writes");
				send("/exit\r");
				await eventually(() => output().includes("Failed to save session during shutdown:"), "save failure");
				expect(await child.exited).toBe(1);
				const raw = child.rawOutput();
				expect(raw.lastIndexOf("\x1b[?2004l")).toBeGreaterThanOrEqual(0);
				expect(raw.indexOf("Failed to save session during shutdown:")).toBeGreaterThan(
					raw.lastIndexOf("\x1b[?2004l"),
				);
				expect(Bun.stripANSI(raw.slice(0, raw.lastIndexOf("\x1b[?2004l")))).toContain("Exiting…");
				expect(output()).not.toContain("xcsh resume");
			});
		} finally {
			profile.stop();
			await rm(profile.home, { recursive: true, force: true });
		}
	},
	75_000,
);

test.skipIf(process.platform === "win32")(
	"the printed tenant resume commands reopen a settings-only journal under its saved binding",
	async () => {
		const profile = await fixture();
		try {
			const origin = "https://xcsh-exit-fixture.example.test";
			const composerContext = "xcsh-exit-fixture:default";
			const preload = join(profile.home, "tenant-fetch.ts");
			const seed = join(profile.home, "seed-tenant.ts");
			await Bun.write(
				preload,
				`const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
	const url = new URL(input instanceof Request ? input.url : input);
	if (url.origin !== ${JSON.stringify(origin)}) return realFetch(input, init);
	return Promise.resolve(url.pathname.endsWith("/whoami")
		? Response.json({ type: "USER", name: "dana@example.com" })
		: Response.json({ items: [{ name: "default" }] }));
};
`,
			);
			const source = new URL("../../src/", import.meta.url);
			const fromSource = (relativePath: string) => JSON.stringify(new URL(relativePath, source).pathname);
			await Bun.write(
				seed,
				`import { getAgentDir, getXCSHConfigDir } from ${JSON.stringify(import.meta.resolve("@f5-sales-demo/pi-utils"))};
import { ContextService } from ${fromSource("services/xcsh-context.ts")};
import { createTenantSessionBinding } from ${fromSource("services/tenant-session-binding.ts")};
import { prepareTenantWorkspace } from ${fromSource("services/tenant-workspace.ts")};
import { SessionManager } from ${fromSource("session/session-manager.ts")};
const origin = ${JSON.stringify(origin)};
const service = ContextService.init(getXCSHConfigDir());
const saved = await service.createContext({ apiUrl: origin, apiToken: "synthetic-tenant-token", defaultNamespace: "default" });
const binding = createTenantSessionBinding(process.cwd(), saved.name, origin, { kind: "operating" });
const workspace = prepareTenantWorkspace(binding, { agentDir: getAgentDir(), delegated: false, label: "fixture" });
const journal = await SessionManager.forTenantWorkspace(workspace, false);
await journal.ensureOnDisk();
await journal.close();
console.log(JSON.stringify({ id: journal.getSessionId(), file: journal.getSessionFile(), binding }));
`,
			);
			const seeded = Bun.spawnSync([process.execPath, "--preload", preload, seed], {
				env: profile.env,
				cwd: profile.cwd,
				stderr: "pipe",
				stdout: "pipe",
			});
			expect({ exitCode: seeded.exitCode, stderr: seeded.stderr.toString() }).toMatchObject({ exitCode: 0 });
			const saved = JSON.parse(seeded.stdout.toString());
			const argv = profile.argv;
			profile.argv = (...args: string[]) => [process.execPath, "--preload", preload, ...argv(...args).slice(1)];
			let command = "";
			await runTerminal(profile, ["resume", saved.file], async (output, send, child) => {
				await child.waitForInput(composerContext);
				send("/exit\r");
				await eventually(
					() => output().includes("To continue this session, run:"),
					"the resume command after opening by file",
				);
				expect(await child.exited).toBe(0);
				command = printedResume(output());
				expect(command).toBe(`xcsh resume ${saved.id}`);
				expect(output()).not.toContain("Or run xcsh resume");
			});
			const result = await executePrintedResume(profile, command);
			expect(result.state).toMatchObject({ sessionId: saved.id, sessionFile: saved.file });
			expect(result.messages).toEqual([]);
			await runTerminal(profile, ["resume", saved.id], async (output, send, child) => {
				await child.waitForInput(composerContext);
				send("/rename Settings journal\r");
				await eventually(() => output().includes("Review session rename"), "rename review");
				send("\x1b[B\r");
				await eventually(
					async () => (await Bun.file(saved.file).text()).includes('"title":"Settings journal"'),
					"saved tenant title",
				);
				send("/exit\r");
				await eventually(
					() => output().includes("To continue this session, run:"),
					"the resume command after renaming",
				);
				expect(await child.exited).toBe(0);
				expect(printedResume(output())).toBe(command);
				expect(output()).toContain("Or run xcsh resume --all and select Settings journal.");
			});
			await runTerminal(profile, ["resume", "--all"], async (output, send, child) => {
				await eventually(() => output().includes("Settings journal"), "named tenant in picker");
				send("\r");
				await child.waitForInput(composerContext);
				send("/exit\r");
				await eventually(
					() => output().includes("To continue this session, run:"),
					"the resume command after picker selection",
				);
				expect(await child.exited).toBe(0);
				expect(printedResume(output())).toBe(command);
			});
			const header = JSON.parse((await Bun.file(saved.file).text()).split("\n")[0]);
			expect(header.loginBinding).toEqual(saved.binding);
			expect(header.title).toBe("Settings journal");
		} finally {
			profile.stop();
			await rm(profile.home, { recursive: true, force: true });
		}
	},
	55_000,
);

test.skipIf(process.platform === "win32")(
	"saved /fork, /resume, and /new each complete on the selected Enter",
	async () => {
		const profile = await fixture();
		try {
			const dir = join(profile.agent, "sessions", "-project");
			const source = await writeSession(dir, profile.cwd, "fork-source", "Original history", 100);
			const journals = async () => (await readdir(dir)).filter(file => file.endsWith(".jsonl"));
			await runTerminal(profile, ["resume", "fork-source"], async (output, send, child) => {
				await child.waitForInput();
				send("/fork\r");
				await eventually(() => output().includes("Session forked to"), "fork created on submission");
				const forked = (await journals()).filter(file => file !== "fork-source.jsonl");
				expect(forked).toHaveLength(1);
				const forkHeader = JSON.parse((await Bun.file(join(dir, forked[0])).text()).split("\n")[0]);
				expect(forkHeader.parentSession).toBe("fork-source");
				expect(
					(await Bun.file(source).text()).split("\n").filter(line => line.includes("History for fork-source")),
				).toHaveLength(1);

				send("/resume\r");
				await eventually(() => output().includes("Resume a previous session"), "session picker");
				send("\x1b[200~fork-source.jsonl\x1b[201~");
				await eventually(() => output().includes("Search: fork-source.jsonl"), "exact session search");
				send("\r");
				await eventually(() => output().includes("Resumed session fork-source"), "resume selected with one Enter");

				send("/new\r");
				await eventually(() => output().includes("New session"), "new session created on submission");
				expect(await journals()).toHaveLength(3);
				send("/exit\r");
				expect(await child.exited).toBe(0);
			});
		} finally {
			profile.stop();
			await rm(profile.home, { recursive: true, force: true });
		}
	},
	55_000,
);
