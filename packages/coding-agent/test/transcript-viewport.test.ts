import { expect, test } from "bun:test";
import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import { forwardsTerminalCopyShortcut, Text, TUI } from "@f5-sales-demo/pi-tui";
import { ImageProtocol, setTerminalImageProtocol, TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { KeybindingsManager } from "../src/config/keybindings";
import { Settings } from "../src/config/settings";
import { paintLinkDestination } from "../src/modes/components/artifact-destination";
import { AssistantMessageComponent } from "../src/modes/components/assistant-message";
import { createToolGutter } from "../src/modes/components/gutter-block";
import { TenantOverviewComponent } from "../src/modes/components/tenant-overview";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { UserMessageComponent } from "../src/modes/components/user-message";
import { initTheme, setTheme, theme } from "../src/modes/theme/theme";
import { TenantOverview } from "../src/services/tenant-overview";
import type { SupportTicketSelection } from "../src/services/xcsh-support";
import type { ToolSession } from "../src/tools";
import { XcshSupportTool } from "../src/tools/xcsh-support";
import { assistantMsg } from "./utilities";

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
		expect(copies).toEqual([]);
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

test("keeps the heading and disclosure control together after collapsing at the top edge", async () => {
	await initTheme(false, "ascii");
	const width = 110;
	const height = 46;
	const ui = new TUI(new VirtualTerminal(width, height));
	const viewport = new TranscriptViewport(
		() => "fixture",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => ui.requestRender(),
		},
	);
	const path = "/api/config/namespaces/lab/healthchecks/edge-healthcheck";
	const component = new ToolExecutionComponent("xcsh_api", { method: "GET", path }, {}, undefined, ui, "/tmp", "edge");
	const card = createToolGutter(ui, component);
	card.setDone("success");
	component.updateResult(
		{
			content: [
				{
					type: "text",
					text: JSON.stringify({ rows: Array.from({ length: 130 }, (_, i) => `fixture-row-${i}`) }),
				},
			],
		},
		false,
	);
	viewport.addChild(new Text("Earlier transcript\n".repeat(50), 0, 0));
	viewport.addChild(card);
	viewport.addChild(new Text("Following reply", 0, 0));
	const view = (rows = height) => viewport.project(viewport.render(width), rows).map(line => Bun.stripANSI(line));
	expect(view()[height - 2]).toContain("Show details");
	expect(viewport.toggleFocused()).toBe(true);
	expect(view()[height - 2]).toContain("Hide details");
	expect(viewport.navigate("\x1b[6~")).toBe(true);
	expect(view()[0]).toContain("Hide details");

	expect(viewport.toggleFocused()).toBe(true);
	const collapsed = view();
	expect(collapsed[0]).toContain("edge-healthcheck");
	expect(collapsed[1]).toContain("Show details");
	expect(view(1)).toEqual([expect.stringContaining("Show details")]);
	viewport.clear();
});

test("gives composer text precedence over passive card focus on Enter", async () => {
	await initTheme(false, "ascii");
	const ui = new TUI(new VirtualTerminal(80, 24));
	const viewport = new TranscriptViewport(
		() => "fixture",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => ui.requestRender(),
		},
	);
	const component = new ToolExecutionComponent(
		"bash",
		{ command: "printf fixture" },
		{},
		undefined,
		ui,
		"/tmp",
		"card",
	);
	const card = createToolGutter(ui, component);
	card.setDone("success");
	viewport.addChild(card);
	viewport.render(80);
	expect(viewport.focusActivity()).toBe(true);
	expect(viewport.navigate("\r", false)).toBe(false);
	expect(viewport.navigate("\r", true)).toBe(true);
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

test("returns to the live tail after a completed click and preserves the reading position through appends", async () => {
	await initTheme();
	const terminal = new VirtualTerminal(60, 10);
	const ui = new TUI(terminal);
	const viewport = new TranscriptViewport(
		() => "session",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "requested" }),
			requestRender: () => ui.requestRender(),
		},
	);
	viewport.addChild({ invalidate() {}, render: () => Array.from({ length: 25 }, (_, i) => `Message ${i}`) });
	const composer = new Text("Unsent composer draft", 0, 0);
	ui.addChild(viewport);
	ui.addChild(composer);
	ui.setInlineViewport(viewport, () => true);
	const snapshot = async () => {
		await new Promise(resolve => setImmediate(resolve));
		return terminal.flushAndGetViewport();
	};
	const mouse = (button: number, row: number, col: number, release = false) =>
		terminal.sendInput(`\x1b[<${button};${col + 1};${row + 1}${release ? "m" : "M"}`);
	ui.start();
	try {
		let rows = await snapshot();
		expect(rows.join("\n")).toContain("Message 24");
		mouse(64, 2, 1);
		rows = await snapshot();
		const start = rows[0];
		const control = rows.findIndex(row => row.includes("Back to bottom"));
		expect(control).toBeGreaterThan(0);
		viewport.addChild(new Text("Live output arrives", 0, 0));
		ui.requestRender();
		rows = await snapshot();
		expect(rows[0]).toBe(start);
		expect(rows[control]).toContain("New activity");
		const col = rows[control]!.indexOf("Back to bottom");
		mouse(0, control, col);
		mouse(0, control + 1, col, true);
		expect((await snapshot())[control]).toContain("Back to bottom");
		mouse(0, control, col);
		mouse(0, control, col, true);
		rows = await snapshot();
		expect(rows.join("\n")).toContain("Live output arrives");
		expect(rows.join("\n")).toContain("Unsent composer draft");
		expect(rows.join("\n")).not.toContain("Back to bottom");
	} finally {
		ui.stop();
	}
});

test("paints mode controls when the transcript fits", async () => {
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme();
	const terminal = new VirtualTerminal(76, 24);
	const ui = new TUI(terminal);
	const viewport = new TranscriptViewport(
		() => "session",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "requested" }),
			requestRender: () => ui.requestRender(),
		},
	);
	viewport.addChild(new UserMessageComponent("A saved prompt"));
	viewport.addChild(new AssistantMessageComponent(assistantMsg("A short answer")));
	ui.addChild(viewport);
	ui.addChild(new Text("Unsent draft", 0, 0));
	ui.setInlineViewport(viewport, () => true);

	const frame = async () => {
		ui.requestRender();
		await new Promise(resolve => setImmediate(resolve));
		return (await terminal.flushAndGetViewport()).join("\n");
	};

	ui.start();
	try {
		expect(await frame()).toContain("A short answer");
		expect(viewport.openBrowser()).toBe(true);
		expect(await frame()).toContain("Transcript · compact");
		viewport.handleModeKey("\t");
		expect(await frame()).toContain("Transcript · detailed");
		viewport.handleModeKey("\x1b");
		const restored = await frame();
		expect(restored).toContain("A short answer");
		expect(restored).toContain("Unsent draft");
		expect(restored).not.toContain("Transcript ·");

		viewport.openFind();
		expect(await frame()).toContain("Find >");
		viewport.handleModeKey("\x1b");
		expect(viewport.openCopy()).toBe(true);
		expect(await frame()).toContain("Response · ↑/↓ choose");
	} finally {
		ui.stop();
	}
});

test("finds folded tool evidence without changing persistent disclosure", async () => {
	await initTheme();
	const ui = new TUI(new VirtualTerminal(75, 12));
	const viewport = new TranscriptViewport(
		() => "session",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "requested" }),
			requestRender: () => ui.requestRender(),
		},
	);
	const tool = new ToolExecutionComponent(
		"xcsh_api",
		{ method: "GET", path: "/example" },
		{},
		undefined,
		ui,
		"/tmp",
		"one",
	);
	tool.updateResult(
		{ content: [{ type: "text", text: '{ "description": "unique detail", "token": "synthetic-fixture" }' }] },
		false,
	);
	viewport.addChild(tool);
	const draw = () => {
		const lines = viewport.project(viewport.render(75), 11);
		return viewport.paint(lines, 0, 75, 12);
	};
	expect(draw().map(Bun.stripANSI).join("\n")).not.toContain("unique detail");
	viewport.openFind();
	for (const character of "UNIQUE DETAIL") viewport.handleModeKey(character);
	const found = draw().map(Bun.stripANSI).join("\n");
	expect(found).toContain("unique detail");
	expect(found).not.toContain("synthetic-fixture");
	viewport.handleModeKey("\x1b");
	expect(draw().map(Bun.stripANSI).join("\n")).not.toContain("unique detail");
});

test("copies literal code and Markdown table content with in-place navigation", async () => {
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme();
	const copies: string[] = [];
	const viewport = new TranscriptViewport(
		() => "session",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async text => {
				copies.push(text);
				return { ok: true, delivery: "copied" };
			},
			requestRender() {},
		},
	);
	const code = "\tconst text = 'e\u0301 東京';\n\n  return text;  ";
	const table = "| Alphabet | City |\n| :--- | ---: |\n| α | 東京 |";
	viewport.addChild(
		new AssistantMessageComponent(assistantMsg(["Example response", "", "```ts", code, "```", "", table].join("\n"))),
	);
	const draw = () => {
		const lines = viewport.project(viewport.render(76), 20);
		return viewport.paint(lines, 0, 76, 21);
	};
	draw();
	expect(viewport.openCopy()).toBe(true);
	expect(draw().map(Bun.stripANSI).at(-1)).toContain("Response ·");
	viewport.handleModeKey("\x1b[B");
	expect(draw().map(Bun.stripANSI).at(-1)).toContain("Code ·");
	viewport.handleModeKey("\r");
	await new Promise(resolve => setImmediate(resolve));
	expect(copies).toEqual([code]);

	draw();
	expect(viewport.openCopy()).toBe(true);
	viewport.handleModeKey("j");
	viewport.handleModeKey("j");
	expect(draw().map(Bun.stripANSI).at(-1)).toContain("Table ·");
	viewport.handleModeKey("\r");
	await new Promise(resolve => setImmediate(resolve));
	expect(copies).toEqual([code, table]);
});

test("copies a cell range with plain text and escaped native HTML", async () => {
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme();
	const copies: { text: string; html?: string }[] = [];
	const viewport = new TranscriptViewport(
		() => "session",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async (text, html) => {
				copies.push({ text, html });
				return { ok: true, delivery: "copied" };
			},
			requestRender() {},
		},
	);
	viewport.addChild(new AssistantMessageComponent(assistantMsg("| Name | Value |\n| --- | --- |\n| 1 < 2 | 東京 |")));
	const lines = viewport.project(viewport.render(76), 16);
	const painted = viewport.paint(lines, 0, 76, 17).map(Bun.stripANSI);
	const row = painted.findIndex(line => line.includes("1 < 2"));
	const start = painted[row]!.indexOf("1 < 2");
	const end = painted[row]!.indexOf("東京");
	for (const [col, button, release] of [
		[start, 0, false],
		[end, 32, false],
		[end, 0, true],
	] as const) {
		viewport.routeMouse(
			{ row, col, button, release, wheel: null, motion: button === 32, leftClick: button === 0 && !release },
			row,
			col,
		);
	}
	expect(viewport.handleSelectionKey("\x03")).toBe(true);
	await new Promise(resolve => setImmediate(resolve));
	expect(copies).toEqual([
		{
			text: "1 < 2\t東京",
			html: "<table><tr><td>1 &lt; 2</td><td>東京</td></tr></table>",
		},
	]);
});

test.each([
	["two stationary clicks", 0, false],
	["button-held motion within the same cell", 0, true],
	["a one-cell shift within the same word", 1, false],
] as const)("double-click selects a word with %s", async (_name, secondClickOffset, motion) => {
	await initTheme();
	const copies: string[] = [];
	const viewport = new TranscriptViewport(
		() => "session",
		() => "ctrl+o",
		{
			copyOnRelease: true,
			copy: async text => {
				copies.push(text);
				return { ok: true, delivery: "copied" };
			},
			requestRender() {},
		},
	);
	const text = "alpha café omega";
	viewport.addChild(new Text(text, 0, 0));
	const draw = () => viewport.paint(viewport.project(viewport.render(64), 10), 0, 64, 11);
	const send = (col: number, button = 0, release = false) => {
		viewport.routeMouse(
			{ row: 0, col, button, release, wheel: null, motion: button === 32, leftClick: button === 0 && !release },
			0,
			col,
		);
		return draw();
	};

	draw();
	const col = text.indexOf("café") + 1;
	send(col);
	send(col, 0, true);
	expect(copies).toEqual([]);
	const secondCol = col + secondClickOffset;
	send(secondCol);
	if (motion) send(secondCol, 32);
	const painted = send(secondCol, 0, true);
	expect(painted[0]).toContain("\x1b[7mcafé");
	await new Promise(resolve => setImmediate(resolve));
	expect(copies).toEqual(["café"]);

	send(secondCol);
	send(secondCol, 0, true);
	await new Promise(resolve => setImmediate(resolve));
	expect(copies).toEqual(["café", text]);
});

test("shows a complete inline Support table, sorts it, and opens the clicked ticket", async () => {
	await initTheme(false, "unicode");
	const terminal = new VirtualTerminal(120, 26);
	const ui = new TUI(terminal);
	const selections: SupportTicketSelection[] = [];
	const viewport = new TranscriptViewport(
		() => "session",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender() {},
			openSupportTicket: selection => {
				selections.push(selection);
				return true;
			},
		},
	);
	const tool = new XcshSupportTool({ settings: Settings.isolated() } as ToolSession);
	const card = new ToolExecutionComponent(
		"xcsh_support",
		{ action: "list", filter: "closed" },
		{},
		tool as unknown as AgentTool,
		ui,
		"/tmp",
		"support",
	);
	const cases = Array.from({ length: 12 }, (_, index) => ({
		caseId: String(12000000 + index),
		objectName: `fixture-${index}`,
		subject: `Example ticket ${index}`,
		status: "Closed",
		createdAt: new Date(2026, 1, 12, 0, 45).toISOString(),
		author: "Example Author",
		priority: index === 11 ? "Urgent" : "Normal",
	}));
	card.updateResult(
		{
			content: [{ type: "text", text: "Example result" }],
			details: {
				action: "list",
				tenant: "example-tenant",
				scope: "standard",
				filter: "closed",
				partial: false,
				cases,
			},
		},
		false,
	);
	viewport.addChild(createToolGutter(ui, card));
	const draw = () => viewport.paint(viewport.project(viewport.render(120), 24), 0, 120, 26).map(Bun.stripANSI);
	const click = (lines: string[], label: string) => {
		const row = lines.findIndex(line => line.includes(label));
		expect(row).toBeGreaterThanOrEqual(0);
		const col = lines[row]!.indexOf(label);
		for (const release of [false, true]) {
			viewport.routeMouse(
				{ row, col, button: 0, release, wheel: null, motion: false, leftClick: !release },
				row,
				col,
			);
		}
	};
	const initial = draw();
	const header = initial.find(line => line.includes("Subject"));
	expect(header).toMatch(/ID +Subject +Updated +Author +Priority/);
	expect(header).not.toContain("Status");
	expect(initial.join("\n")).toContain("Feb 12 12:45AM");
	expect(initial.filter(line => /\b120000\d{2}\b/.test(line))).toHaveLength(12);
	expect(initial.join("\n")).not.toMatch(/(?:Show|Hide) details|more rows/);
	expect(viewport.toggleFocused()).toBeFalse();
	click(initial, "Priority");
	const sorted = draw();
	expect(sorted.findIndex(line => line.includes("12000011"))).toBeLessThan(
		sorted.findIndex(line => line.includes("12000000")),
	);
	click(sorted, "Example ticket 11");
	expect(selections).toEqual([{ tenant: "example-tenant", item: cases[11] }]);
});

test("double-clicks a word inside a table cell", async () => {
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme();
	const copies: string[] = [];
	const viewport = new TranscriptViewport(
		() => "session",
		() => "ctrl+o",
		{
			copyOnRelease: true,
			copy: async text => {
				copies.push(text);
				return { ok: true, delivery: "copied" };
			},
			requestRender() {},
		},
	);
	viewport.addChild(
		new AssistantMessageComponent(assistantMsg("| Name | City |\n| --- | --- |\n| café au lait | Paris |")),
	);
	const draw = () => viewport.paint(viewport.project(viewport.render(70), 14), 0, 70, 15);
	const plain = draw().map(Bun.stripANSI);
	const row = plain.findIndex(line => line.includes("café au lait"));
	const col = plain[row]!.indexOf("café") + 1;
	for (const release of [false, true, false, true]) {
		viewport.routeMouse({ row, col, button: 0, release, wheel: null, motion: false, leftClick: !release }, row, col);
	}
	const selected = draw()[row]!;
	expect(selected).toContain("\x1b[7mcafé\x1b[0m");
	await new Promise(resolve => setImmediate(resolve));
	expect(copies).toEqual(["café"]);
});

test.each([
	[44, true],
	[120, false],
] as const)("keeps Tenant Overview at the top while sections load at %i columns", async (width, managed) => {
	await initTheme(false, "unicode");
	const viewport = new TranscriptViewport(
		() => "tenant",
		() => "",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => {},
		},
	);
	const overview = new TenantOverview(
		{
			authority: "context",
			environment: {
				XCSH_API_URL: "https://fixture.console.ves.volterra.io",
				XCSH_API_TOKEN: "fixture-token",
			},
			sensitiveKeys: [],
			delegatedAccess: true,
			delegatedTenant: managed ? { routeName: "managed-fixture", tenantId: "fixture-id" } : undefined,
		},
		AbortSignal.abort(),
	);
	const card = new TenantOverviewComponent(overview, () => false, "support@fixture");
	viewport.addChild(new Text("Previous transcript", 0, 0));
	viewport.addChild(card);
	viewport.addChild(new Text("Public IP Addresses table detail", 0, 0));
	viewport.showFrom(card, 1);
	const visible = () => viewport.project(viewport.render(width), 12).map(line => Bun.stripANSI(line));
	const heading = "Tenant Overview · " + overview.tenant;
	const scope = managed ? "Scope · Managed · support@fixture" : "Scope · Operating";
	const initially = visible();
	expect(initially[0]).toBe(heading);
	expect(initially[1]).toBe(scope);
	expect(initially.slice(2).join("\n")).toMatch(
		/Default IPv4 VIP\s+Loading\s+Configured Public IP Addresses\s+Loading/,
	);

	card.update({ section: "publicIps", result: { status: "Access denied" } });
	const waiting = visible();
	expect(waiting[0]).toBe(heading);
	expect(waiting.slice(2).join("\n")).toMatch(
		/Default IPv4 VIP\s+Loading\s+Configured Public IP Addresses\s+Access denied/,
	);
	card.update({ section: "summary", result: { value: [["Persistent log storage region", "EU"]] } });
	const settled = visible();
	expect(settled[0]).toBe(heading);
	expect(settled.slice(2).join("\n")).toMatch(
		/Default IPv4 VIP\s+No data returned\s+Configured Public IP Addresses\s+Access denied/,
	);
	expect(settled.join("\n")).not.toContain("table detail");
	for (let page = 0; page < 3 && !visible().join("\n").includes("table detail"); page++) {
		expect(viewport.navigate("\x1b[6~")).toBe(true);
	}
	expect(visible().join("\n")).toContain("Public IP Addresses table detail");

	viewport.showFrom(card, 1);
	expect(visible()[0]).toBe(heading);
	viewport.leaveTenantOverviewPosition();
	viewport.addChild(new Text("Namespace inventory", 0, 0));
	expect(visible().join("\n")).toContain("Namespace inventory");
});

test.each([
	{ base: "https://fixture.console.ves.volterra.io", delegatedTenant: undefined },
	{
		base: "https://operator.console.ves.volterra.io/managed_tenant/fixture",
		delegatedTenant: { routeName: "fixture", tenantId: "example-corp" },
	},
])("tenant overview uses terminal navigation with $base", async ({ base, delegatedTenant }) => {
	await initTheme(false, "unicode");
	const terminal = new VirtualTerminal(100, 34);
	const writes: string[] = [];
	const write = terminal.write.bind(terminal);
	terminal.write = data => {
		writes.push(data);
		write(data);
	};
	const ui = new TUI(terminal);
	const opened: string[] = [];
	const viewport = new TranscriptViewport(
		() => "tenant",
		() => "",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => ui.requestRender(),
			openLink: href => opened.push(href),
		},
	);
	const overview = new TenantOverview(
		{
			authority: "context",
			environment: {
				XCSH_API_URL: base,
				XCSH_API_TOKEN: "fixture-token",
			},
			sensitiveKeys: [],
			delegatedTenant,
		},
		AbortSignal.abort(),
	);
	expect(overview.consoleLinks.publicIps).toBe(`${base}/web/workspaces/administration/tenant-settings/public_ip`);
	const card = new TenantOverviewComponent(overview, () => false);
	card.tenantId = "example-corp";
	card.update({ section: "logo", result: { status: "No data returned" } });
	card.update({ section: "summary", result: { value: [["Persistent log storage region", "EU"]] } });
	card.update({
		section: "settings",
		result: {
			value: [
				["SSO", "Disabled"],
				["Max API certificate expiry (days)", "90"],
			],
		},
	});
	card.update({ section: "flow", result: { value: [["Flow collection", "Enabled"]] } });
	viewport.addChild(card);
	const composer = { focused: false, render: () => ["Composer"], invalidate() {} };
	ui.addChild(viewport);
	ui.addChild(composer);
	ui.setFocus(composer);
	ui.setInlineViewport(viewport, () => composer.focused);
	ui.start();
	try {
		const before = await terminal.flushAndGetViewport();
		const route = "/web/workspaces/administration/tenant-settings/tenant-overview";
		const output = writes.join("");
		const labels = [...output.matchAll(/\x1b\]8;;(https?:[^\x07]+)\x07(.*?)\x1b\]8;;\x07/gu)].map(
			([, href, label]) => [href, Bun.stripANSI(label!)],
		);
		expect(labels).toContainEqual([base + route, "Tenant Overview · fixture"]);
		expect(labels).toContainEqual([new URL(base).href, base]);
		for (const section of [
			"Network & storage",
			"Tenant Policies",
			"Login options",
			"Credentials Expiry Policy",
			"Flow analysis",
			"Support access",
		]) {
			expect(before.some(line => line.includes(section))).toBe(true);
			expect(labels.some(([, label]) => label === section)).toBe(false);
		}
		for (const marker of ["Tenant Overview · fixture", base]) {
			const row = before.findIndex(line => line.includes(marker));
			expect(row).toBeGreaterThanOrEqual(0);
			const x = before[row]!.indexOf(marker) + 1;
			terminal.sendInput(`\x1b[<35;${x};${row + 1}M\x1b[<35;99;${row + 1}M`);
			expect(await terminal.flushAndGetViewport()).toEqual(before);
			terminal.sendInput(`\x1b[<0;${x};${row + 1}M\x1b[<0;${x};${row + 1}m`);
			expect(await terminal.flushAndGetViewport()).toEqual(before);
		}
		expect(viewport.focusLink()).toBe(false);
		expect(viewport.handleLinkKey("\r")).toBe(false);
		expect(opened).toEqual([]);
	} finally {
		ui.stop();
	}
});

test.each(["auto", "off"] as const)(
	"Cloudstatus summary citations respect %s without opening on the host",
	async mode => {
		await initTheme(false, "unicode");
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		const displaySettings = Settings.isolated({ "tui.hyperlinks": mode });
		const terminal = new VirtualTerminal(72, 18);
		const writes: string[] = [];
		const write = terminal.write.bind(terminal);
		terminal.write = data => {
			writes.push(data);
			write(data);
		};
		const ui = new TUI(terminal);
		const opened: string[] = [];
		const viewport = new TranscriptViewport(
			() => "cloudstatus",
			() => "",
			{
				copyOnRelease: false,
				copy: async () => ({ ok: true, delivery: "copied" }),
				requestRender: () => ui.requestRender(),
				openLink: href => opened.push(href),
			},
		);
		const url = "https://stspg.io/5glf79s142j6";
		viewport.addChild(
			new AssistantMessageComponent(
				{
					...assistantMsg(`An upcoming operational change. [F5 source](<${url}>)`),
					preparedAnswerFor: "xcsh_cloudstatus",
				},
				displaySettings,
			),
		);
		const composer = { focused: false, render: () => ["Composer"], invalidate() {} };
		ui.addChild(viewport);
		ui.addChild(composer);
		ui.setFocus(composer);
		ui.setInlineViewport(viewport, () => composer.focused);
		ui.start();
		try {
			const before = await terminal.flushAndGetViewport();
			const row = before.findIndex(line => line.includes("F5 source"));
			expect(row).toBeGreaterThanOrEqual(0);
			const emitted = writes.join("").includes(`\x1b]8;;${url}\x07`);
			expect(emitted).toBe(mode === "auto");
			if (mode === "off") expect(before.join("\n")).toContain(url);
			const x = before[row]!.indexOf("F5 source") + 1;
			terminal.sendInput(`\x1b[<0;${x};${row + 1}M\x1b[<0;${x};${row + 1}m`);
			await terminal.flushAndGetViewport();
			expect(viewport.focusLink()).toBe(false);
			expect(opened).toEqual([]);
		} finally {
			ui.stop();
		}
	},
);

test("link destination painting preserves an adjacent image command", () => {
	const protocol = TERMINAL.imageProtocol;
	try {
		setTerminalImageProtocol(ImageProtocol.Kitty);
		const logo = "\x1b[1A\x1b_Ga=T,r=2;AAAA\x1b\\";
		const lines = ["Tenant Console", logo, "Other settings"];
		paintLinkDestination(lines, 0, 100, "https://fixture.example/console");
		expect(lines).toEqual(["Tenant Console", logo, "Other settings"]);
	} finally {
		setTerminalImageProtocol(protocol);
	}
});
