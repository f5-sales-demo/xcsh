import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import xterm from "@xterm/headless";
import {
	BROWSER_SCREENSHOT_ENTRY,
	type BrowserScreenshotRecord,
	BrowserScreenshotRun,
	browserScreenshotHref,
} from "../src/services/browser-screenshots";
import { writeArtifactSidebarFixture } from "./fixtures/artifact-sidebar";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1sAAAAASUVORK5CYII=",
	"base64",
);

test.skipIf(process.platform === "win32")(
	"reopens screenshot links in both the answer and tool cards from a resumed journal",
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "xcsh-screenshot-pty-")));
		const terminal = new xterm.Terminal({ cols: 152, rows: 32, allowProposedApi: true });
		const lines = () => {
			const buffer = terminal.buffer.active;
			return Array.from(
				{ length: terminal.rows },
				(_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
			);
		};
		const until = async (label: string, present = true, timeout = 6000) => {
			const deadline = Date.now() + timeout;
			do {
				const frame = lines();
				if (frame.some(line => line.includes(label)) === present) return frame;
				await Bun.sleep(20);
			} while (Date.now() < deadline);
			throw new Error("Expected " + label + " in screenshot test frame:\n" + lines().join("\n"));
		};
		let child: ReturnType<typeof Bun.spawn> | undefined;
		try {
			const fixture = await writeArtifactSidebarFixture(root);
			const original = (await Bun.file(fixture.session).text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			const captures: BrowserScreenshotRecord[] = [];
			const run = new BrowserScreenshotRun(root, new AbortController().signal, record => captures.push(record));
			for (const id of ["first", "second", "missing"]) await run.capture(id, async () => png);
			await run.close();
			await rm(join(root, captures[2]!.path!));
			const timestamp = new Date().toISOString();
			const assistant = original[2].message;
			const entries: unknown[] = [original[0]];
			let parentId: string | null = null;
			const append = (data: object) => {
				const id = String(entries.length).padStart(8, "0");
				entries.push({ ...data, id, parentId, timestamp });
				parentId = id;
			};
			append({ type: "message", message: original[1].message });
			for (const [index, record] of captures.entries()) {
				const name = index === 0 ? "puppeteer" : "chrome_console";
				append({
					type: "message",
					message: {
						...assistant,
						content: [{ type: "toolCall", id: record.callId, name, arguments: { action: "open" } }],
					},
				});
				append({ type: "custom", customType: BROWSER_SCREENSHOT_ENTRY, data: record });
				append({
					type: "message",
					message: {
						role: "toolResult",
						toolCallId: record.callId,
						toolName: name,
						isError: false,
						content: [{ type: "text", text: "Opened fixture" }],
						details: index === 1 ? { title: "Audit Logs overview", timeRange: "Last 7 days" } : undefined,
						timestamp: Date.now(),
					},
				});
			}
			append({
				type: "message",
				message: {
					...assistant,
					stopReason: "stop",
					content: [
						{
							type: "text",
							text: `The second page shows Audit Logs ([audit screenshot](${browserScreenshotHref(captures[1]!)})).`,
						},
					],
				},
			});
			await Bun.write(fixture.session, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
			child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/cli.ts"), ...fixture.args], {
				cwd: root,
				env: fixture.env,
				terminal: { cols: 152, rows: 32, data: (_pty, bytes) => terminal.write(bytes) },
			});
			const pty = child.terminal!;
			const send = (text: string) => pty.write(text);
			const response = terminal.onData(send);
			terminal.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
				send("\x1b[?0u");
				return true;
			});
			const click = (frame: string[], label: string, fromRight = false) => {
				const row = frame.findIndex(line => line.includes(label));
				expect(row).toBeGreaterThanOrEqual(0);
				const column = fromRight ? frame[row]!.lastIndexOf(label) : frame[row]!.indexOf(label);
				const col = visibleWidth(frame[row]!.slice(0, column)) + 1;
				send("\x1b[<0;" + col + ";" + (row + 1) + "M\x1b[<0;" + col + ";" + (row + 1) + "m");
			};
			try {
				await until("Add Model Provider", true, 30_000);
				send("\x1b[27;1u\x1b[27;1u");
				await until("Add Model Provider", false);
				await until("Audit Logs overview · Last 7 days");
				await until("Screenshot 2");
				click(await until("The second page shows Audit Logs"), "audit screenshot");
				await until("› Screenshot 2");
				await until("002.png");
				send("\x1b[A");
				await until("› Screenshot 1");
				await until("001.png");
				click(await until("001.png"), "Screenshot 2", true);
				await until("› Screenshot 2");
				send("\x1b[27;1u");
				await until("Screenshots", false);
				terminal.resize(84, 32);
				pty.resize(84, 32);
				await until("Screenshot 1");
				send("\x1b[108;4u\r");
				await until("› Screenshot 1");
				send("\x1b[B\x1b[B");
				await until("Screenshot unavailable.");
				await until("003.png");
				send("\x1b[27;1u");
				await until("Screenshots", false);
				await until("DRAFT-PRESERVE");
			} finally {
				response.dispose();
				pty.close();
			}
		} finally {
			if (child?.exitCode === null) child.kill("SIGKILL");
			await child?.exited;
			terminal.dispose();
			await rm(root, { recursive: true, force: true });
		}
	},
	45_000,
);
