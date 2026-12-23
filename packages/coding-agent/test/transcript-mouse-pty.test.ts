import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import xterm, { type Terminal } from "@xterm/headless";
import { liteLLMGateway } from "../src/config/litellm-audit";
import { seedLiteLLMQualifications } from "./helpers/litellm-qualification";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const TRANSCRIPT_MARKER = "Saved transcript mouse fixture";
const ROWS = 24;
const COLS = 100;

async function withTranscript(run: (terminal: Terminal, send: (data: string) => void) => Promise<void>, long = false) {
	const root = await mkdtemp(join(tmpdir(), "xcsh-transcript-mouse-"));
	const terminal = new xterm.Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
	let keyboardReady = false;
	let gateway: Bun.Server<undefined> | undefined;
	// The CLI enables the xterm fallback after its initial input-probe window.
	terminal.parser.registerCsiHandler({ prefix: ">", final: "m" }, params => {
		if (params[0] === 4 && params[1] === 2) keyboardReady = true;
		return false;
	});
	try {
		const agentDir = join(root, "agent");
		const sessionFile = join(root, "session.jsonl");
		const id = crypto.randomUUID();
		const timestamp = new Date().toISOString();
		const image = { type: "image", mimeType: "image/png", data: PNG };
		const entries: Array<{ [key: string]: unknown }> = [
			{ type: "session", version: 3, id, cwd: root, timestamp },
			{
				type: "message",
				id: "00000001",
				parentId: null,
				timestamp,
				message: {
					role: "user",
					timestamp: Date.now(),
					content: [{ type: "text", text: TRANSCRIPT_MARKER }, image, image],
				},
			},
		];
		if (long) {
			let parentId = "00000001";
			for (let i = 2; i < 35; i++) {
				const id = i.toString(16).padStart(8, "0");
				entries.push({
					type: "message",
					id,
					parentId,
					timestamp,
					message: {
						role: "user",
						timestamp: Date.now(),
						content: [{ type: "text", text: `Follow-up prompt ${i}` }],
					},
				});
				parentId = id;
			}
		}
		await mkdir(agentDir);
		await Bun.write(
			join(agentDir, "config.yml"),
			'marketplace:\n  autoUpdate: "off"\nstartup:\n  checkUpdate: false\n',
		);
		const modelIds = ["gpt-6-luna", "gpt-5.6-terra", "gpt-6.2-sol"];
		gateway = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				if (new URL(request.url).pathname === "/v1/models") {
					return Response.json({ data: modelIds.map(id => ({ id })) });
				}
				return new Response(null, { status: 404 });
			},
		});
		const baseUrl = new URL("/v1", gateway.url).href;
		const apiKey = "synthetic-transcript-key";
		seedLiteLLMQualifications(agentDir, liteLLMGateway(baseUrl, apiKey, { catalog: baseUrl }), modelIds, {
			transport: "openai-completions",
		});
		await Bun.write(
			join(agentDir, "models.yml"),
			JSON.stringify({
				configVersion: 2,
				providers: {
					litellm: { baseUrl, api: "openai-completions", apiKey, discovery: { type: "openai-compat", baseUrl } },
				},
			}),
		);
		await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		const child = Bun.spawn(
			[
				process.execPath,
				CLI,
				"--session",
				sessionFile,
				"--model-family",
				"litellm/openai",
				"--no-extensions",
				"--no-skills",
				"--no-lsp",
				"--no-tools",
				"--no-memories",
			],
			{
				cwd: root,
				env: {
					PATH: process.env.PATH,
					HOME: root,
					XDG_CONFIG_HOME: join(root, "config"),
					XDG_CACHE_HOME: join(root, "cache"),
					XDG_DATA_HOME: join(root, "data"),
					XDG_STATE_HOME: join(root, "state"),
					XDG_RUNTIME_DIR: root,
					TERM: "xterm-256color",
					PI_CODING_AGENT_DIR: agentDir,
					XCSH_PROFILE_DISCOVERY: "0",
				},
				terminal: { cols: COLS, rows: ROWS, data: (_pty, bytes) => terminal.write(bytes) },
			},
		);
		try {
			const pty = child.terminal;
			if (!pty) throw new Error("xcsh did not start with a PTY");
			const send = (data: string) => {
				pty.write(data);
			};
			const replies = terminal.onData(send);
			try {
				await waitFor(
					terminal,
					lines =>
						keyboardReady && lines.some(line => line.includes(long ? "Follow-up prompt 34" : TRANSCRIPT_MARKER)),
				);
				await run(terminal, send);
			} finally {
				replies.dispose();
			}
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
			await child.exited;
			child.terminal?.close();
		}
	} finally {
		await gateway?.stop(true);
		terminal.dispose();
		await rm(root, { recursive: true, force: true });
	}
}

function viewport(terminal: Terminal): string[] {
	const buffer = terminal.buffer.active;
	return Array.from(
		{ length: ROWS },
		(_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
	);
}

async function waitFor(terminal: Terminal, predicate: (lines: string[]) => boolean) {
	const end = Date.now() + 15_000;
	while (!predicate(viewport(terminal))) {
		if (Date.now() >= end)
			throw new Error(`Expected terminal state was not reached:\n${viewport(terminal).join("\n")}`);
		await Bun.sleep(20);
	}
}

// Bun's PTY support is POSIX-only.
const ptyTest = test.skipIf(process.platform === "win32");

ptyTest(
	"the interactive transcript accepts a selection before the first tool card",
	async () => {
		await withTranscript(async (terminal, send) => {
			expect(terminal.buffer.active.type).toBe("normal");
			expect(terminal.modes.mouseTrackingMode).toBe("any");
			const row = viewport(terminal).findIndex(line => line.includes(TRANSCRIPT_MARKER));
			const col = viewport(terminal)[row]!.indexOf(TRANSCRIPT_MARKER);
			const copies: string[] = [];
			const handler = terminal.parser.registerOscHandler(52, data => {
				copies.push(Buffer.from(data.slice(2), "base64").toString());
				return true;
			});
			try {
				send(`\x1b[<0;${col + 1};${row + 1}M\x1b[<32;${col + 5};${row + 1}M\x1b[<0;${col + 5};${row + 1}m`);
				await waitFor(terminal, () => copies.length > 0);
				expect(copies).toEqual(["Saved"]);
			} finally {
				handler.dispose();
			}
		});
	},
	30_000,
);

ptyTest(
	"the image inspector owns mouse reporting until Escape returns to the transcript",
	async () => {
		await withTranscript(async (terminal, send) => {
			send("\x1bi");
			await waitFor(terminal, lines => lines.some(line => line.includes("› Image 1")));
			expect(terminal.buffer.active.type).toBe("alternate");
			expect(terminal.modes.mouseTrackingMode).toBe("any");

			send("\x1b[<65;3;3M");
			await waitFor(terminal, lines => lines.some(line => line.includes("› Image 2")));
			send("\x1b[<0;3;3M");
			await waitFor(terminal, lines => lines[0] === "Image 1");

			send("\x1b");
			await waitFor(terminal, lines => lines.some(line => line.includes("› Image 1")));
			expect(terminal.modes.mouseTrackingMode).toBe("any");

			send("\x1b");
			await waitFor(terminal, lines => lines.some(line => line.includes(TRANSCRIPT_MARKER)));
			expect(terminal.buffer.active.type).toBe("normal");
			expect(terminal.modes.mouseTrackingMode).toBe("any");
		});
	},
	30_000,
);

ptyTest(
	"finds an older prompt in place and returns through the painted control with the draft intact",
	async () => {
		await withTranscript(async (terminal, send) => {
			send("unsent draft");
			await waitFor(terminal, lines => lines.some(line => line.includes("unsent draft")));
			send("\x1bOR");
			await waitFor(terminal, lines => lines.some(line => line.includes("Find")));
			send("saved transcript mouse fixture");
			await waitFor(terminal, lines => lines.some(line => line.includes(TRANSCRIPT_MARKER)));
			send("\r");
			await waitFor(terminal, lines => lines.some(line => line.includes("Back to bottom")));
			const lines = viewport(terminal);
			const row = lines.findIndex(line => line.includes("Back to bottom"));
			const col = lines[row]!.indexOf("Back to bottom");
			send(`\x1b[<35;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`);
			await waitFor(terminal, lines => lines.some(line => line.includes("Follow-up prompt 34")));
			expect(viewport(terminal).some(line => line.includes("unsent draft"))).toBe(true);
			expect(terminal.buffer.active.type).toBe("normal");
		}, true);
	},
	30_000,
);

ptyTest(
	"double-clicks a word in an older prompt after accepting Find",
	async () => {
		await withTranscript(async (terminal, send) => {
			send("\x1bOR");
			await waitFor(terminal, lines => lines.some(line => line.includes("Find")));
			send("saved transcript mouse fixture");
			await waitFor(terminal, lines => lines.some(line => line.includes(TRANSCRIPT_MARKER)));
			send("\r");
			await waitFor(terminal, lines => lines.some(line => line.includes("Back to bottom")));

			const lines = viewport(terminal);
			const row = lines.findIndex(line => line.includes(TRANSCRIPT_MARKER));
			const col = lines[row]!.indexOf("transcript") + 1;
			const copies: string[] = [];
			const handler = terminal.parser.registerOscHandler(52, data => {
				copies.push(Buffer.from(data.slice(2), "base64").toString());
				return true;
			});
			try {
				const cell = `${col + 1};${row + 1}`;
				send(`\x1b[<0;${cell}M\x1b[<0;${cell}m\x1b[<0;${cell}M\x1b[<32;${cell}M\x1b[<0;${cell}m`);
				await waitFor(terminal, () => copies.length > 0);
				expect(copies).toEqual(["transcript"]);
				expect(viewport(terminal).some(line => line.includes("Back to bottom"))).toBe(true);
			} finally {
				handler.dispose();
			}
		}, true);
	},
	30_000,
);
