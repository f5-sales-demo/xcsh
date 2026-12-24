import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import xterm from "@xterm/headless";
import { DOCUMENT_MARKER, FULL_OUTPUT_MARKER, writeArtifactSidebarFixture } from "./fixtures/artifact-sidebar";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const ROWS = 26;
const COLS = 135;

test.skipIf(process.platform === "win32")(
	"opens artifact links in split and narrow PTY views without leaking to the transcript",
	async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "xcsh-sidebar-pty-")));
		const terminal = new xterm.Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
		const lines = () => {
			const buffer = terminal.buffer.active;
			return Array.from(
				{ length: terminal.rows },
				(_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true, 0, terminal.cols) ?? "",
			);
		};
		const until = async (marker: string, present = true) => {
			const end = Date.now() + 5500;
			do {
				const frame = lines();
				if (frame.some(line => line.includes(marker)) === present) return frame;
				await Bun.sleep(15);
			} while (Date.now() < end);
			throw new Error(`Expected ${marker} present=${present}:\n${lines().join("\n")}`);
		};
		let keyboardReady = false;
		terminal.parser.registerCsiHandler({ prefix: ">", final: "m" }, params => {
			if (params[0] === 4 && params[1] === 2) keyboardReady = true;
			return false;
		});
		try {
			const fixture = await writeArtifactSidebarFixture(root);
			const child = Bun.spawn([process.execPath, CLI, ...fixture.args], {
				cwd: root,
				env: fixture.env,
				terminal: { cols: COLS, rows: ROWS, data: (_pty, bytes) => terminal.write(bytes) },
			});
			const pty = child.terminal!;
			const send = (text: string) => pty.write(text);
			const response = terminal.onData(send);
			const click = (frame: string[], label: string) => {
				const row = frame.findIndex(line => line.includes(label));
				expect(row, label).toBeGreaterThanOrEqual(0);
				const col = visibleWidth(frame[row]!.slice(0, frame[row]!.indexOf(label))) + 1;
				send(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
			};
			try {
				await until("Connect a provider");
				for (let i = 0; i < 150 && !keyboardReady; i++) await Bun.sleep(20);
				expect(keyboardReady).toBeTrue();
				send("\x1b");
				await until("Connect a provider", false);
				click(await until("DRAFT-PRESERVE"), "Artifact notes");
				expect((await until(DOCUMENT_MARKER)).some(line => line.includes("│"))).toBeTrue();
				expect(terminal.buffer.active.type).toBe("alternate");
				send("\t\r");
				await until("export const line5");
				send("\x18w");
				await until(DOCUMENT_MARKER);
				const resize = (cols: number) => {
					terminal.resize(cols, ROWS);
					pty.resize(cols, ROWS);
				};
				const oldDivider = lines()
					.find(line => line.includes(DOCUMENT_MARKER))!
					.indexOf("│");
				send("\x18r\x1b[D\r");
				await Bun.sleep(80);
				expect(
					lines()
						.find(line => line.includes(DOCUMENT_MARKER))!
						.indexOf("│"),
				).toBe(oldDivider - 1);
				resize(88);
				await until("DRAFT-PRESERVE", false);
				await until("│", false);
				expect(lines().join("\n")).toContain(DOCUMENT_MARKER);
				resize(COLS);
				await until("DRAFT-PRESERVE");
				send("\x18o");
				await until(DOCUMENT_MARKER, false);
				expect(terminal.buffer.active.type).toBe("normal");
				send("\x18s");
				await until(DOCUMENT_MARKER);
				send("\x18w");
				await until(DOCUMENT_MARKER, false);
				send("\x1b[108;4u");
				send("\r");
				await until(DOCUMENT_MARKER);
				send("\x18w");
				await until(DOCUMENT_MARKER, false);
				send("\x0f");
				const expanded = await until("Full output");
				expect(expanded.join("\n")).not.toContain(FULL_OUTPUT_MARKER);
				click(expanded, "Full output");
				await until("Event 1");
				send("\x1b[F");
				await until("FINAL REDACTED EVENT");
				send("\x18w");
				await until("FINAL REDACTED EVENT", false);
				expect(terminal.buffer.active.type).toBe("normal");
				const normal = terminal.buffer.normal;
				expect(
					Array.from({ length: normal.length }, (_, i) => normal.getLine(i)?.translateToString(true)).join("\n"),
				).not.toContain(FULL_OUTPUT_MARKER);
				send("\x1bOR");
				send("FINAL REDACTED EVENT");
				await until("No matches");
				send("\x1b");
				await until("No matches", false);
				expect((await until("DRAFT-PRESERVE")).join("\n")).toContain("DRAFT-PRESERVE");
				const journal = await Bun.file(fixture.session).text();
				expect(journal).not.toContain(FULL_OUTPUT_MARKER);
				expect(journal).not.toContain(DOCUMENT_MARKER);
			} finally {
				response.dispose();
				if (child.exitCode === null) child.kill("SIGKILL");
				await child.exited;
				pty.close();
			}
		} finally {
			terminal.dispose();
			await rm(root, { recursive: true, force: true });
		}
	},
	35_000,
);
