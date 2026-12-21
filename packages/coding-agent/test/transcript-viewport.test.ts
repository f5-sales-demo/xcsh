import { expect, test } from "bun:test";
import { forwardsTerminalCopyShortcut, Text, TUI } from "@f5-sales-demo/pi-tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { KeybindingsManager } from "../src/config/keybindings";
import { createToolGutter } from "../src/modes/components/gutter-block";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme, setTheme, theme } from "../src/modes/theme/theme";

test.each([
	[36, 12, "ascii"],
	[76, 18, "unicode"],
	[120, 18, "nerd"],
] as const)("paints independent cards at %i columns, %i rows, %s", async (width, height, symbols) => {
	await initTheme(false, symbols);
	const { expand, collapse } = theme.nav;
	const terminal = new VirtualTerminal(width, height);
	terminal.write("Previous terminal output\r\n");
	const ui = new TUI(terminal);
	const keys = KeybindingsManager.inMemory({ "app.tools.expand": "alt+o" });
	let session = "one";
	const copies: string[] = [];
	const viewport = new TranscriptViewport(
		() => session,
		() => keys.getKeys("app.tools.expand").join("/"),
		{
			copyOnRelease: true,
			copy: async text => {
				copies.push(text);
				return { ok: true, delivery: "copied" };
			},
			requestRender: () => ui.requestRender(),
		},
	);
	let modeSwitches = 0;
	const composer = {
		focused: false,
		draft: "Draft preserved",
		render: () => [composer.draft],
		invalidate() {},
		handleInput(data: string) {
			if (data === "\x1b[Z") modeSwitches++;
			else composer.draft += data;
		},
	};
	ui.addChild(new Text("Startup", 0, 0));
	ui.addChild(viewport);
	ui.addChild(composer);
	ui.setFocus(composer);
	ui.setInlineViewport(viewport, () => composer.focused);
	ui.addInputListener(data => {
		if (!composer.focused || ui.hasOverlay()) return;
		const handled =
			viewport.handleSelectionKey(data) ||
			(keys.matches(data, "app.tools.expand") ? viewport.toggleFocused() : viewport.navigate(data));
		if (handled) {
			ui.requestRender();
			return { consume: true };
		}
	});

	function add(id: string, prefix: string, length: number) {
		const path = `/api/config/namespaces/lab/healthchecks/${prefix}`;
		const component = new ToolExecutionComponent("xcsh_api", { method: "GET", path }, {}, undefined, ui, "/tmp", id);
		const gutter = createToolGutter(ui, component);
		gutter.setDone("success");
		viewport.addChild(gutter);
		const update = (isPartial = false) =>
			component.updateResult(
				{
					content: [
						{
							type: "text",
							text: JSON.stringify({ rows: Array.from({ length }, (_, i) => `${prefix}-row-${i}`) }),
						},
					],
				},
				isPartial,
			);
		update();
		return update;
	}

	const snapshot = async () => {
		await new Promise(resolve => setImmediate(resolve));
		return terminal.flushAndGetViewport();
	};
	const arrow = (lines: string[], text: string) =>
		lines.findIndex((line, index) => /(?:Show|Hide) details/.test(line) && lines[index - 1]?.includes(text));
	const press = (row: number, col: number, button = 0, release = false) =>
		terminal.sendInput(`\x1b[<${button};${col + 1};${row + 1}${release ? "m" : "M"}`);
	const act = async (data: string) => {
		terminal.sendInput(data);
		return snapshot();
	};
	const update = add("first", "one", 4);
	add("second", "two", 130);
	ui.start();
	try {
		let lines = await snapshot();
		expect(lines.filter(line => line.includes("Show details"))).toHaveLength(2);
		const first = arrow(lines, "one");
		expect(first).toBeGreaterThanOrEqual(0);
		const col = lines[first]!.indexOf(expand);
		expect(col).toBe(2);
		press(first - 1, col);
		press(first - 1, col, 0, true);
		press(first, col + 1);
		press(first, col + 1, 0, true);
		press(first, col, 4);
		press(first, col, 4, true);
		expect((await snapshot())[first]).toContain(expand);
		press(first, col);
		press(first, col + 5, 32);
		await snapshot();
		expect(terminal.isInverse(first, col)).toBe(true);
		press(first, col, 32);
		press(first, col, 0, true);
		expect((await snapshot())[first]).toContain(expand);
		expect(copies).toEqual([expand]);
		expect(terminal.isInverse(first, col)).toBe(true);
		await act("\x1b");
		expect(terminal.isInverse(first, col)).toBe(false);
		press(first, col);
		expect((await snapshot())[first]).toContain(expand);
		press(first, col, 0, true);
		lines = await snapshot();
		expect(lines[first]).toContain(collapse);
		expect(lines.join("\n")).toContain("one-row-0");
		expect(lines.join("\n")).not.toContain("two-row-0");
		const evidence = lines.findIndex(line => line.includes("one-row-0"));
		const evidenceCol = lines[evidence]!.indexOf("one-row-0");
		press(evidence, evidenceCol + 8);
		press(evidence, evidenceCol, 32);
		press(evidence, evidenceCol, 0, true);
		await snapshot();
		expect(copies.at(-1)).toBe("one-row-0");

		update(true);
		ui.requestRender();
		expect((await snapshot())[first]).toContain(collapse);
		update();
		viewport.clear();
		add("first", "one", 4);
		add("second", "two", 130);
		ui.requestRender();
		expect((await snapshot())[first]).toContain(collapse);

		lines = await act("\x1b[B");
		const second = arrow(lines, "two");
		expect(second).toBeGreaterThanOrEqual(0);
		expect(lines[second]).toContain(expand);
		lines = await act("\x1bo");
		expect(lines[second]).toContain(collapse);
		expect(lines.join("\n")).toContain("two-row-0");
		for (let count = 0; count < 32 && !lines.join("\n").includes("two-row-129"); count++) {
			lines = await act("\x1b[6~");
		}
		expect(lines.join("\n")).toContain("two-row-129");

		lines = await act("\x1b[A");
		await act("\x1b[Z");
		expect(modeSwitches).toBe(1);
		expect(lines[arrow(lines, "one")]).toContain(collapse);
		const restored = arrow(lines, "one");
		const overlay = ui.showOverlay(new Text("Modal", 0, 0), { fullscreen: true, mouseTracking: true });
		await snapshot();
		press(restored, col);
		overlay.hide();
		lines = await snapshot();
		expect(lines[arrow(lines, "one")]).toContain(collapse);

		await setTheme("xcsh-light");
		terminal.resize(width === 36 ? 76 : 36, height + 1);
		lines = await snapshot();
		expect(lines[arrow(lines, "one")]).toContain(collapse);
		const line = arrow(lines, "one");
		press(line, col);
		press(line, col, 0, true);
		await snapshot();
		press(line, col);
		press(line, col, 0, true);
		expect((await snapshot())[line]).toContain(collapse);
		await act("\x1b");
		expect(composer.draft).toBe("Draft preserved");
		expect(composer.focused).toBe(true);

		session = "two";
		viewport.clear();
		add("first", "one", 4);
		ui.requestRender();
		lines = await snapshot();
		expect(lines[arrow(lines, "one")]).toContain(expand);
		session = "one";
		viewport.clear();
		add("first", "one", 4);
		ui.requestRender();
		lines = await snapshot();
		expect(lines[arrow(lines, "one")]).toContain(collapse);
	} finally {
		viewport.clear();
		ui.stop();
	}
});

test("retains a painted reverse multiline selection until explicit clipboard confirmation or invalidation", async () => {
	const terminal = new VirtualTerminal(40, 10);
	let reportFocus: (focused: boolean) => void = () => {};
	const ui = new TUI(
		Object.assign(terminal, {
			onFocusChange: (callback: typeof reportFocus) => {
				reportFocus = callback;
			},
		}),
	);
	let delivery: "copied" | "requested" = "requested";
	let session = "one";
	let first = "\x1b[31mA界\x1b[0me\u0301Z";
	let unrelated = "Unrelated";
	const copies: string[] = [];
	const viewport = new TranscriptViewport(
		() => session,
		() => "",
		{
			copyOnRelease: false,
			copy: async text => {
				copies.push(text);
				return { ok: true, delivery };
			},
			requestRender: () => ui.requestRender(),
		},
	);
	viewport.addChild({
		invalidate() {},
		render: () => [
			first,
			"\x1b_Ga=T;image-payload\x1b\\",
			"\x1b]8;;https://example.invalid\x1b\\beta\x1b]8;;\x1b\\",
			unrelated,
		],
	});
	const keys: string[] = [];
	const composer = {
		focused: false,
		render: () => ["draft"],
		invalidate() {},
		handleInput: (data: string) => keys.push(data),
	};
	ui.addChild(viewport);
	ui.addChild(composer);
	ui.setFocus(composer);
	ui.setInlineViewport(viewport, () => composer.focused);
	ui.addInputListener(data => {
		if (composer.focused && !ui.hasOverlay() && viewport.handleSelectionKey(data)) {
			ui.requestRender();
			return { consume: true };
		}
	});
	const flush = async () => {
		await new Promise(resolve => setImmediate(resolve));
		await terminal.flush();
	};
	const mouse = (button: number, row: number, col: number, release = false) =>
		terminal.sendInput(`\x1b[<${button};${col + 1};${row + 1}${release ? "m" : "M"}`);
	const select = async () => {
		mouse(0, 2, 1);
		mouse(32, 0, 2);
		await flush();
		expect(terminal.isInverse(0, 0)).toBe(false);
		expect(terminal.isInverse(0, 1)).toBe(true);
		expect(terminal.isInverse(0, 4)).toBe(true);
		expect(terminal.isInverse(2, 1)).toBe(true);
		expect(terminal.isInverse(2, 2)).toBe(false);
		mouse(0, 0, 2, true);
		await flush();
	};
	ui.start();
	try {
		await flush();
		await select();
		expect(copies).toEqual([]);
		unrelated = "Changed elsewhere";
		ui.requestRender();
		await flush();
		expect(terminal.isInverse(0, 1)).toBe(true);
		terminal.sendInput("\x1b[99;9u");
		await flush();
		expect(copies).toEqual(["界e\u0301Z\n\nbe"]);
		expect(terminal.isInverse(0, 1)).toBe(true);
		delivery = "copied";
		terminal.sendInput("\x1b[99;6u");
		await flush();
		expect(copies).toEqual(["界e\u0301Z\n\nbe", "界e\u0301Z\n\nbe"]);
		expect(terminal.isInverse(0, 1)).toBe(false);
		terminal.sendInput("\x03");
		expect(keys).toEqual(["\x03"]);
		for (const invalidate of [
			() => {
				first = "A界e\u0301Q";
				ui.requestRender();
			},
			() => reportFocus(false),
			() => mouse(64, 0, 2),
			() => terminal.resize(41, 10),
			() => {
				session = "two";
				ui.requestRender();
			},
		]) {
			await select();
			invalidate();
			await flush();
			expect(terminal.isInverse(0, 1)).toBe(false);
		}
		await select();
		const overlay = ui.showOverlay(new Text("Modal", 0, 0), { fullscreen: true, mouseTracking: true });
		await flush();
		terminal.sendInput("\x1b[99;9u");
		overlay.hide();
		await flush();
		expect(terminal.isInverse(0, 1)).toBe(false);
		expect(copies).toHaveLength(2);
	} finally {
		ui.stop();
	}
});

test("only direct Ghostty with known copy forwarding uses explicit copy by default", () => {
	const ghostty = { TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.2.0" };
	expect(forwardsTerminalCopyShortcut(ghostty)).toBe(true);
	expect(forwardsTerminalCopyShortcut({ ...ghostty, TERM_PROGRAM_VERSION: "1.1.3" })).toBe(false);
	expect(forwardsTerminalCopyShortcut({ ...ghostty, TERM_PROGRAM_VERSION: undefined })).toBe(false);
	expect(forwardsTerminalCopyShortcut({ ...ghostty, HERDR_ENV: "1" })).toBe(false);
	expect(forwardsTerminalCopyShortcut({ ...ghostty, TMUX: "/tmp/socket" })).toBe(false);
	expect(forwardsTerminalCopyShortcut({ TERM: "xterm-256color" })).toBe(false);
});
