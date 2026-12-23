import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import xterm from "@xterm/headless";
import { liteLLMGateway } from "../../src/config/litellm-audit";
import { seedLiteLLMQualifications } from "../helpers/litellm-qualification";

const cli = resolve(import.meta.dir, "../../src/cli.ts");
const flags = ["--no-extensions", "--no-skills", "--no-lsp", "--no-tools", "--no-memories"];
const title = "Restore cache jobs";

async function fixture() {
	const home = await realpath(await mkdtemp(join(tmpdir(), "xcsh-resume-cli-")));
	const agent = join(home, "agent");
	const cwd = join(home, "project");
	const sibling = join(home, "project-next");
	const custom = join(home, "custom");
	const provider = join(home, "fixture-provider.ts");
	await Promise.all([agent, cwd, sibling, custom].map(dir => mkdir(dir)));
	await Bun.write(
		join(agent, "config.yml"),
		'autoResume: true\nmarketplace:\n  autoUpdate: "off"\nstartup:\n  checkUpdate: false\n',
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
	const gateway = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/v1/models") return Response.json({ data: modelIds.map(id => ({ id })) });
			if (path !== "/v1/chat/completions") return new Response(null, { status: 404 });
			const { model, messages } = (await request.json()) as { model: string; messages: unknown[] };
			const history = JSON.stringify(messages);
			const text =
				history.includes("<user-message>") &&
				history.includes("Repair the worker") &&
				history.includes("The cache worker is paused")
					? JSON.stringify({ title, provisional: false })
					: "The cache worker is paused";
			const chunk = (choices: unknown[]) => ({
				id: "fixture-completion",
				model,
				object: "chat.completion.chunk",
				created: 1,
				choices,
			});
			return new Response(
				`${[
					chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]),
					chunk([{ index: 0, delta: {}, finish_reason: "stop" }]),
				]
					.map(value => `data: ${JSON.stringify(value)}\n\n`)
					.join("")}data: [DONE]\n\n`,
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		},
	});
	const baseUrl = new URL("/v1", gateway.url).href;
	const apiKey = "synthetic-resume-key";
	seedLiteLLMQualifications(agent, liteLLMGateway(baseUrl, apiKey, { catalog: baseUrl }), modelIds, {
		transport: "openai-completions",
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
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		TERM: "xterm-256color",
		PI_CODING_AGENT_DIR: agent,
		XCSH_PROFILE_DISCOVERY: "0",
		TMUX_PANE: "resume-fixture",
	};
	const argv = (...args: string[]) => [
		process.execPath,
		cli,
		...args,
		...flags,
		"--extension",
		provider,
		...(args.includes("rpc") ? ["--model", "resume-fixture/model"] : []),
	];
	return { agent, argv, cwd, custom, env, home, sibling, stop: () => gateway.stop(true) };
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
	run: (output: () => string, send: (text: string) => void) => Promise<void>,
) {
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
					await eventually(() => output().includes("Review session resume"), "the switch review");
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
