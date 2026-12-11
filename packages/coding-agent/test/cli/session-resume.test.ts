import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
		"--model",
		"resume-fixture/model",
	];
	return { agent, argv, cwd, custom, env, home, sibling };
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
	const { agent, argv, cwd, custom, env, home, sibling } = await fixture();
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
		await rm(home, { recursive: true, force: true });
	}
}, 120_000);

test.skipIf(process.platform === "win32")(
	"a completed turn produces a title visible in the picker after restart",
	async () => {
		const { agent, argv, cwd, env, home } = await fixture();
		const dir = join(agent, "sessions", "-project");
		async function run(args: string[], waitFor: (output: () => string) => Promise<void>) {
			let output = "";
			const child = Bun.spawn(argv(...args), {
				cwd,
				env,
				terminal: { cols: 100, rows: 26, data: (_pty, bytes) => (output += Buffer.from(bytes).toString()) },
			});
			try {
				await waitFor(() => Bun.stripANSI(output));
			} finally {
				if (child.exitCode === null) child.kill("SIGKILL");
				await child.exited;
				child.terminal?.close();
			}
		}
		async function eventually(check: () => Promise<boolean>) {
			const deadline = Date.now() + 22_000;
			while (Date.now() < deadline) {
				if (await check()) return;
				await Bun.sleep(30);
			}
			throw new Error("Timed out waiting for contextual session title.");
		}
		try {
			await mkdir(dir, { recursive: true });
			await run(["resume", "--last", "Repair the worker"], async () => {
				await eventually(async () => {
					const files = await readdir(dir);
					for (const file of files.filter(file => file.endsWith(".jsonl"))) {
						const header = JSON.parse((await Bun.file(join(dir, file)).text()).split("\n")[0]);
						if (header.title === title && header.titleSource === "auto") return true;
					}
					return false;
				});
			});
			await run(["resume"], output => eventually(async () => output().includes(title)));
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	},
	50_000,
);
