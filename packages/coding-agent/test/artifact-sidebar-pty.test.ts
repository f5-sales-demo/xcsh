import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import xterm from "@xterm/headless";
import { DOCUMENT_MARKER, FULL_OUTPUT_MARKER, writeArtifactSidebarFixture } from "./fixtures/artifact-sidebar";
import {
	INVENTORY_HEADING,
	RESOURCE_PLACEHOLDER,
	SHARED_POOL,
	writeInventorySidebarFixture,
} from "./fixtures/inventory-sidebar";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const ROWS = 26;
const COLS = 152;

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
		const until = async (marker: string, present = true, timeout = 5500) => {
			const end = Date.now() + timeout;
			do {
				const frame = lines();
				if (frame.some(line => line.includes(marker)) === present) return frame;
				await Bun.sleep(15);
			} while (Date.now() < end);
			throw new Error(`Expected ${marker} present=${present}:\n${lines().join("\n")}`);
		};
		let keyboardReady = false;
		terminal.parser.registerCsiHandler({ prefix: ">", final: "u" }, params => {
			if (params[0] === 7) keyboardReady = true;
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
			terminal.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
				send("\x1b[?0u");
				return true;
			});
			const click = (frame: string[], label: string) => {
				const row = frame.findIndex(line => line.includes(label));
				expect(row, label).toBeGreaterThanOrEqual(0);
				const col = visibleWidth(frame[row]!.slice(0, frame[row]!.indexOf(label))) + 1;
				send(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
			};
			try {
				await until("Add Model Provider", true, 30000);
				for (let i = 0; i < 150 && !keyboardReady; i++) await Bun.sleep(20);
				expect(keyboardReady).toBeTrue();
				send("\x18a");
				await until("Add Model Provider");
				expect(lines()[0]).not.toContain("Command Center");
				send("\x1b[27;1u\x1b[27;1u");
				await until("Add Model Provider", false);
				const center = "Statistics";
				const left = "\x1b[D";
				const right = "\x1b[C";
				const chord = (key: string) => send(`\x18${key}`);
				const resize = (cols: number) => {
					terminal.resize(cols, ROWS);
					pty.resize(cols, ROWS);
				};
				const mouse = (button: number, col: number, release = false) =>
					send(`\x1b[<${button};${col + 1};1${release ? "m" : "M"}`);
				const divider = () => lines()[0]!.indexOf("│");
				const waitFor = async (predicate: () => boolean) => {
					for (let i = 0; i < 200; i++) {
						if (predicate()) return;
						await Bun.sleep(10);
					}
					throw new Error(`Unexpected Command Center frame:\n${lines().join("\n")}`);
				};
				expect(terminal.buffer.active.type).toBe("normal");
				send(left);
				send("!");
				await until("DRAFT-PRESERV!E");
				send("\x7f");
				const composer = await until("DRAFT-PRESERVE");
				expect(composer.join("\n")).not.toContain("← Command Center");
				chord("a");
				await until(center);
				await waitFor(() => divider() === 18);
				await Bun.sleep(180);
				expect(terminal.buffer.active.type as string).toBe("alternate");
				const marker = (section: string) => {
					const line = lines().find(value => value.includes(section));
					return line?.slice(0, line.indexOf(section)).trim().split(/\s+/u).at(-1);
				};
				const collapsed = marker("Statistics");
				expect(collapsed).toBeDefined();
				send("\r");
				await waitFor(() => marker("Statistics") !== collapsed);
				const expandedMarker = marker("Statistics");
				expect(expandedMarker).toBeDefined();
				click(lines(), "DNS");
				await waitFor(() => marker("DNS") === expandedMarker);
				expect(marker("Statistics")).toBe(expandedMarker);
				click(lines(), "Statistics");
				await waitFor(() => marker("Statistics") === collapsed);
				expect(marker("DNS")).toBe(expandedMarker);

				click(lines(), "System");
				await waitFor(() => divider() === 27);
				mouse(0, 27);
				mouse(32, 32);
				mouse(0, 36, true);
				await waitFor(() => divider() === 27);
				mouse(0, 27);
				mouse(32, 22);
				mouse(0, 22, true);
				await waitFor(() => divider() === 22);
				send(right);
				send("\x1b[1;1:2C\x1b[1;1:3C");
				send("!");
				await until("DRAFT-PRESERV!E");
				send("\x7f");
				chord("a");
				resize(67);
				const narrow = await until(center);
				expect(narrow.join("\n")).not.toContain("DRAFT-PRESERVE");
				send("\x1b[27;1u");
				send("\x1b[27;1:2u\x1b[27;1:3u");
				await until("DRAFT-PRESERVE");
				expect(terminal.buffer.active.type as string).toBe("normal");
				send("\x03");
				send(left);
				await until(center);
				chord("c");
				await until(center, false);
				send("/DRAFT-PRESERVE");
				resize(COLS);
				await waitFor(() => divider() === 22);
				click(await until("DRAFT-PRESERVE"), "Artifact notes");
				expect((await until(DOCUMENT_MARKER)).some(line => line.includes("│"))).toBeTrue();
				expect(terminal.buffer.active.type).toBe("alternate");
				send("\t\r");
				await until("export const line5");
				send("\x18w");
				await until(DOCUMENT_MARKER);
				click(lines(), "×");
				await waitFor(() => !lines()[0]!.includes("Command Center") && lines()[0]!.split("│").length === 2);
				chord("s");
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
				chord("a");
				const threePanes = () => divider() === 22 && lines()[0]!.split("│").length === 3;
				await waitFor(threePanes);
				send(right);
				click(lines(), "Command Center");
				chord("s");
				send("\t\r");
				await until("export const line5");
				send("\x1b[F");
				await until("export const line40");
				chord("a");
				resize(67);
				await until(center);
				expect(lines().join("\n")).not.toContain("export const");
				resize(COLS);
				await waitFor(threePanes);
				await until("export const line40");
				click(lines(), "×");
				await waitFor(() => !lines()[0]!.includes("Command Center") && lines()[0]!.split("│").length === 2);
				chord("s");
				chord("w");
				await until(DOCUMENT_MARKER);
				resize(88);
				await until("DRAFT-PRESERVE", false);
				await until("│", false);
				await until(DOCUMENT_MARKER);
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
				await Bun.write(
					join(root, "docs/index.mdx"),
					"---\ntitle: Release notes fixture\n---\n\n[Read next step](./next.mdx)\n",
				);
				await Bun.write(
					join(root, "docs/next.mdx"),
					"---\ntitle: Deployment steps\n---\n\nDeployment step body.\n",
				);
				chord("a");
				await waitFor(() => divider() === 22);
				click(await until("Docs"), "Docs");
				await until("Release notes fixture");
				send("\t");
				click(await until("Read next step"), "Read next step");
				await until("Deployment step body");
				click(await until("GSLB"), "GSLB");
				click(await until("Wide IPs"), "Wide IPs");
				const inventory = await until("DNS Load Balancers");
				expect(inventory.some(line => line.indexOf("DNS Load Balancers") > divider())).toBeTrue();
				await until("Select an XC login profile with /login");
				await until("DRAFT-PRESERVE");
				await until("Deployment step body");
				chord("d");
				await until("Deployment step body", false);
				const journal = await Bun.file(fixture.session).text();
				expect(journal).not.toContain(FULL_OUTPUT_MARKER);
				expect(journal).not.toContain(DOCUMENT_MARKER);
				send("\x03\x04");
				expect(await child.exited).toBe(0);
				await waitFor(() => terminal.modes.mouseTrackingMode === "none");
				expect(terminal.buffer.active.type).toBe("normal");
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
	55_000,
);

test.skipIf(process.platform === "win32")(
	"opens scoped Console inventory resources through the interactive transcript in wide and narrow PTYs",
	async () => {
		const inventoryColumns = 120;
		const root = await realpath(await mkdtemp(join(tmpdir(), "xcsh-inventory-sidebar-pty-")));
		const terminal = new xterm.Terminal({ cols: inventoryColumns, rows: ROWS, allowProposedApi: true });
		const lines = () => {
			const buffer = terminal.buffer.active;
			return Array.from(
				{ length: terminal.rows },
				(_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true, 0, terminal.cols) ?? "",
			);
		};
		const until = async (check: (frame: string[]) => boolean, timeout = 5500) => {
			const end = Date.now() + timeout;
			do {
				const frame = lines();
				if (check(frame)) return frame;
				await Bun.sleep(15);
			} while (Date.now() < end);
			throw new Error(lines().join("\n"));
		};
		const has = (marker: string) => (frame: string[]) => frame.some(line => line.includes(marker));
		let keyboardReady = false;
		terminal.parser.registerCsiHandler({ prefix: ">", final: "m" }, params => {
			if (params[0] === 4 && params[1] === 2) keyboardReady = true;
			return false;
		});
		try {
			const fixture = await writeInventorySidebarFixture(root);
			const child = Bun.spawn([process.execPath, CLI, ...fixture.args], {
				cwd: root,
				env: { ...fixture.env, TERM: "xterm-256color" },
				terminal: { cols: inventoryColumns, rows: ROWS, data: (_pty, bytes) => terminal.write(bytes) },
			});
			const pty = child.terminal!;
			const send = (text: string) => pty.write(text);
			const response = terminal.onData(send);
			const clickRow = (frame: string[], description: string, button = 0) => {
				const row = frame.findIndex(line => line.includes(SHARED_POOL) && line.includes(description));
				expect(row, description).toBeGreaterThanOrEqual(0);
				const line = frame[row]!;
				const col = visibleWidth(line.slice(0, line.indexOf(SHARED_POOL))) + 1;
				const point = `${button};${col};${row + 1}`;
				send(`\x1b[<${point}M\x1b[<${point}m`);
			};
			const resize = (width: number) => {
				terminal.resize(width, ROWS);
				pty.resize(width, ROWS);
			};
			try {
				await until(has("Add Model Provider"), 30000);
				await until(() => keyboardReady);
				send("\x1b");
				const report = await until(frame => has("Primary fixture")(frame) && !has("Add Model Provider")(frame));
				expect(has(RESOURCE_PLACEHOLDER)(report)).toBeFalse();
				clickRow(report, "Primary fixture");
				const split = await until(has(RESOURCE_PLACEHOLDER));
				expect(split.some(line => line.includes("│") && line.includes(RESOURCE_PLACEHOLDER))).toBeTrue();
				expect(terminal.buffer.active.type).toBe("alternate");
				clickRow(split, "Secondary fixture", 16);
				await until(frame => frame.some(line => line.includes(" · demo-a") && line.includes(" · demo-b")));

				resize(60);
				await until(frame => has(RESOURCE_PLACEHOLDER)(frame) && !has(INVENTORY_HEADING)(frame));
				send("\x18c");
				await until(frame => has(INVENTORY_HEADING)(frame) && !has(RESOURCE_PLACEHOLDER)(frame));
				send("\x1b[108;4u");
				send("\r");
				await until(frame => has(RESOURCE_PLACEHOLDER)(frame) && !has(INVENTORY_HEADING)(frame));
				resize(inventoryColumns);
				const rejoined = await until(frame => has(INVENTORY_HEADING)(frame) && has(RESOURCE_PLACEHOLDER)(frame));
				const tabs = rejoined.find(line => line.includes(" · demo-a") && line.includes(" · demo-b"));
				expect(tabs?.match(/ · demo-[ab] ×/g)).toHaveLength(2);
				const clickHeader = (line: string, glyph: string, from = 0) => {
					const offset = line.indexOf(glyph, from);
					expect(offset).toBeGreaterThanOrEqual(0);
					const col = visibleWidth(line.slice(0, offset)) + 1;
					send(`\x1b[<0;${col};1M\x1b[<0;${col};1m`);
				};
				clickHeader(rejoined[0]!, "»");
				await until(frame => has(INVENTORY_HEADING)(frame) && !has(RESOURCE_PLACEHOLDER)(frame));
				send("\x18s");
				const restored = await until(has(RESOURCE_PLACEHOLDER));
				clickHeader(restored[0]!, "×", restored[0]!.indexOf(" · demo-a"));
				const remaining = await until(frame => has(RESOURCE_PLACEHOLDER)(frame) && !has(" · demo-a")(frame));
				expect(remaining.some(line => line.includes(SHARED_POOL) && line.includes("×"))).toBeTrue();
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
	55_000,
);
