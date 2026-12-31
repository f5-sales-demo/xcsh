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

test.skipIf(process.platform === "win32").each([
	["the path fallback", false],
	["Kitty graphics", true],
] as const)(
	"opens screenshot links and a full-viewport viewer with %s",
	async (_protocol, graphics) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "xcsh-screenshot-pty-")));
		const terminal = new xterm.Terminal({ cols: 152, rows: 32, allowProposedApi: true });
		const rasters: { id: number; rows: number; width: number; row: number; col: number }[] = [];
		terminal.parser.registerOscHandler(777, data => {
			const frame = /^xcsh-image-frame;(\d+);\d+;(\d+);(\d+);\d+$/.exec(data);
			if (frame && Number(frame[2]) > 1)
				rasters.push({
					id: Number(frame[1]),
					rows: Number(frame[2]),
					width: Number(frame[3]),
					row: terminal.buffer.active.cursorY + 1,
					col: terminal.buffer.active.cursorX + 1,
				});
			return false;
		});
		const waitForRaster = async (start: number, minWidth = 0) => {
			for (let attempt = 0; attempt < 300; attempt++) {
				const frame = rasters.slice(start).find(frame => frame.width > minWidth);
				if (frame) return frame;
				await Bun.sleep(20);
			}
			throw new Error("No rendered raster larger than " + minWidth + " pixels");
		};
		const waitForGalleryRasters = async (start: number) => {
			for (let attempt = 0; attempt < 300; attempt++) {
				const gallery = new Map(
					rasters
						.slice(start)
						.filter(frame => frame.rows > 4)
						.map(frame => [frame.id, frame]),
				);
				if (gallery.size >= 2) return [...gallery.values()];
				await Bun.sleep(20);
			}
			throw new Error("Expected both sidebar thumbnails to render");
		};
		const lines = () => {
			const buffer = terminal.buffer.active;
			return Array.from(
				{ length: terminal.rows },
				(_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
			);
		};
		const until = async (
			label: string,
			present = true,
			timeout = 6000,
			frameReady?: (frame: string[]) => boolean,
		) => {
			const deadline = Date.now() + timeout;
			do {
				const frame = lines();
				if (frame.some(line => line.includes(label)) === present && (!frameReady || frameReady(frame))) {
					return frame;
				}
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
			const pixels = graphics ? await new Bun.Image(png).resize(1365, 768).png().bytes() : png;
			await run.capture("first", async () => pixels, { label: "Balancer Draft" });
			for (const id of ["second", "missing"]) await run.capture(id, async () => pixels);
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
				const name = index === 0 ? "xcsh_console" : "chrome_console";
				append({
					type: "message",
					message: {
						...assistant,
						content: [
							{
								type: "toolCall",
								id: record.callId,
								name,
								arguments:
									index === 0 ? { action: "walkthrough", query: "http-load-balancer" } : { action: "open" },
							},
						],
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
						details:
							index === 0
								? { action: "goto", result: "Navigation fixture one" }
								: index === 1
									? { view: "audit-logs", title: "Audit Logs overview", timeRange: "Last 7 days" }
									: { view: "home" },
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
							text: `The draft form opens at [Balancer Draft](${browserScreenshotHref(captures[0]!)}).\n\nThe second page shows Audit Logs ([audit screenshot](${browserScreenshotHref(captures[1]!)})).`,
						},
					],
				},
			});
			await Bun.write(fixture.session, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
			child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/cli.ts"), ...fixture.args], {
				cwd: root,
				env: { ...fixture.env, ...(graphics ? { PI_FORCE_IMAGE_PROTOCOL: "kitty" } : {}) },
				terminal: { cols: 152, rows: 32, data: (_pty, bytes) => terminal.write(bytes) },
			});
			const pty = child.terminal!;
			const send = (text: string) => pty.write(text);
			const response = terminal.onData(send);
			terminal.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
				send("\x1b[?0u");
				return true;
			});
			const mouseAt = (row: number, col: number) => send(`\x1b[<0;${col};${row}M\x1b[<0;${col};${row}m`);
			const click = (frame: string[], label: string, rowText = label) => {
				const row = frame.findIndex(line => line.includes(rowText));
				expect(row).toBeGreaterThanOrEqual(0);
				const column = frame[row]!.indexOf(label);
				expect(column).toBeGreaterThanOrEqual(0);
				const col = visibleWidth(frame[row]!.slice(0, column)) + 1;
				mouseAt(row + 1, col);
			};
			try {
				await until("Add Model Provider", true, 30_000);
				send("\x1b[27;1u\x1b[27;1u");
				await until("Add Model Provider", false);
				await until("Chrome Console · Audit Logs");
				await until("Last 7 days · Audit Logs overview");
				await until("The draft form opens at Create New Load Balancer.");
				const answerText = "The second page shows Audit Logs (Weekly Audit Logs).";
				const answer = await until(answerText);
				expect(answer.some(line => line.includes("[Open gallery]"))).toBe(true);
				expect(
					answer.some(line => line.includes("[Create New Load Balancer]") || line.includes("[Weekly Audit Logs]")),
				).toBe(false);
				expect(rasters).toHaveLength(0);
				const beforeThumb = rasters.length;
				if (graphics) {
					const auditCard = answer.findIndex(line => line.includes("Chrome Console · Audit Logs"));
					const link = answer.findIndex((line, row) => row > auditCard && line.includes("[Open gallery]"));
					expect(link).toBeGreaterThan(auditCard);
					mouseAt(link + 1, visibleWidth(answer[link]!.slice(0, answer[link]!.indexOf("[Open gallery]"))) + 2);
				} else click(answer, "Weekly Audit Logs", answerText);
				await until("Enter · Weekly Audit Logs");
				if (!graphics) await until("002.png");
				await until("Open full size", false);
				const thumbnail = await until("Enter · Weekly Audit Logs");
				const actionRow = thumbnail.find(line => line.split("│").at(-1)?.trim() === "Weekly Audit Logs")!;
				const galleryStart = visibleWidth(actionRow.slice(0, actionRow.lastIndexOf("│") + 1));
				expect(terminal.cols - galleryStart).toBe(30);
				const actionStart = visibleWidth(actionRow.slice(0, actionRow.indexOf("Weekly Audit Logs")));
				expect(actionStart - galleryStart).toBe(1);
				const labelRow = thumbnail.indexOf(actionRow);
				const labelCell = terminal.buffer.active
					.getLine(terminal.buffer.active.viewportY + labelRow)
					?.getCell(actionStart);
				expect(labelCell?.isBgDefault()).toBeTrue();
				const clickColumn = actionStart + 1;
				const clickRow = labelRow + 1;
				// Drag outside the gallery, then release over the original tile.
				send(`\x1b[<0;${clickColumn};${clickRow}M\x1b[<32;1;${clickRow}M\x1b[<0;${clickColumn};${clickRow}m`);
				// A secondary click should also leave the viewer closed.
				send(`\x1b[<2;${clickColumn};${clickRow}M\x1b[<2;${clickColumn};${clickRow}m`);
				// Verify input reached the gallery with a wheel gesture that changes selection.
				send(`\x1b[<64;${clickColumn};${clickRow}M`);
				await until("↵ · Create New Load Balancer");
				send(`\x1b[<65;${clickColumn};${clickRow}M`);
				await until("Enter · Weekly Audit Logs");
				const galleryRasters = graphics ? await waitForGalleryRasters(beforeThumb) : [];
				const thumbnailRaster = galleryRasters[0];
				const beforePopup = rasters.length;
				if (graphics) {
					const action = thumbnail.findIndex(line => line.split("│").at(-1)?.trim() === "Weekly Audit Logs");
					const previous = thumbnail.findIndex(
						line => line.split("│").at(-1)?.trim() === "Create New Load Balancer",
					);
					expect(action - previous).toBe(9);
					expect(thumbnail[action - 1]!.split("│").at(-1)!.trim()).toBe("");
					const placement = galleryRasters.find(frame => frame.row === action + 2);
					expect(placement?.col).toBe(galleryStart + 3);
					mouseAt(placement!.row, placement!.col + 1);
				} else mouseAt(labelRow + 1, actionStart + 1);
				const viewer = await until("Image viewer");
				const title = viewer.find(line => line.includes("Image viewer"))!;
				expect(Math.abs(2 * title.length - title.trimStart().length - terminal.cols)).toBeLessThan(2);
				if (thumbnailRaster) {
					const popup = await waitForRaster(beforePopup, thumbnailRaster.width);
					expect(popup.rows).toBeGreaterThan(thumbnailRaster.rows);
				}
				await until("Weekly Audit Logs · 2 of 3");
				await until("Last 7 days · Audit Logs overview", false);
				expect(terminal.buffer.active.type).toBe("alternate");
				expect(terminal.modes.mouseTrackingMode).toBe("any");
				click(await until("Previous"), "Previous");
				await until("Create New Load Balancer · 1 of 3");
				send("\t\x1b[13;1u\x1b[13;1:2u\x1b[13;1:3u");
				await until("Weekly Audit Logs · 2 of 3");
				send("\x1b[Z ");
				await until("Create New Load Balancer · 1 of 3");
				send("\x1b[<65;5;5M");
				await until("Weekly Audit Logs · 2 of 3");
				terminal.resize(54, 24);
				pty.resize(54, 24);
				const resized = await until("Weekly Audit Logs · 2 of 3");
				const resizedTitle = resized.find(line => line.includes("Image viewer"))!;
				expect(Math.abs(2 * resizedTitle.length - resizedTitle.trimStart().length - terminal.cols)).toBeLessThan(2);
				click(await until("Close"), "Close");
				await until("Enter · Weekly Audit Logs");
				await until("Image viewer", false);
				send("\x1b[A");
				await until("↵ · Create New Load Balancer");
				if (!graphics) await until("001.png");
				send("\x1b[B");
				await until("Enter · Weekly Audit Logs");
				send("\x1b[27;1u");
				await until("Screenshots", false);
				terminal.resize(84, 32);
				pty.resize(84, 32);
				await until("Create New Load Balancer");
				send("\x1b[108;4u\r");
				await until("↵ · Create New Load Balancer", true, 6000, frame =>
					frame.some(line => {
						const divider = line.lastIndexOf("│");
						return (
							divider >= 0 &&
							line.slice(divider + 1).trim() === "Create New Load Balancer" &&
							terminal.cols - visibleWidth(line.slice(0, divider + 1)) === 30
						);
					}),
				);
				send("\r");
				const narrow = await until("Create New Load Balancer · 1 of 3");
				const narrowTitle = narrow.find(line => line.includes("Image viewer"))!;
				expect(Math.abs(2 * narrowTitle.length - narrowTitle.trimStart().length - terminal.cols)).toBeLessThan(2);
				send("\x1b[C");
				await until("Weekly Audit Logs · 2 of 3");
				send("VIEWER-TEXT-MUST-NOT-REACH-COMPOSER");
				send("\x1b[27;1u\x1b[27;1:2u\x1b[27;1:3u");
				await until("Enter · Weekly Audit Logs");
				send("\r");
				await until("Weekly Audit Logs · 2 of 3");
				mouseAt(3, 84);
				await until("Enter · Weekly Audit Logs");
				send("\x1b[B");
				await until("Screenshot unavailable.");
				await until("003.png");
				send("\x1b[27;1u");
				await until("Screenshots", false);
				const restored = await until("DRAFT-PRESERVE");
				expect(restored.join("\n")).not.toContain("VIEWER-TEXT-MUST-NOT-REACH-COMPOSER");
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
