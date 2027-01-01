import { describe, expect, it } from "bun:test";
import { Editor } from "../src/components/editor";
import type { SgrMouseEvent } from "../src/mouse";
import type { Terminal, TerminalAppearance } from "../src/terminal";
import { type Component, Container, TUI } from "../src/tui";
import { defaultEditorTheme } from "./test-themes";
import { VirtualTerminal } from "./virtual-terminal";

class RecordingTerminal implements Terminal {
	columns = 40;
	rows = 8;
	kittyProtocolActive = false;
	appearance: TerminalAppearance | undefined;
	writes: string[] = [];
	input?: (data: string) => void;
	resize?: () => void;
	start(input: (data: string) => void, resize: () => void): void {
		this.input = input;
		this.resize = resize;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	onAppearanceChange(): void {}
}

class MouseComponent implements Component {
	events: SgrMouseEvent[] = [];
	render(): string[] {
		return ["FULLSCREEN"];
	}
	invalidate(): void {}
	routeMouse(event: SgrMouseEvent): void {
		this.events.push(event);
	}
}

describe("fullscreen overlay lifecycle", () => {
	it("returns input focus to the unchanged editor when inspection closes", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		const editor = new Editor(defaultEditorTheme);
		editor.setText("original prompt");
		editor.handleInput("\x1b[D");
		const before = editor.getSnapshot();
		tui.addChild(editor);
		tui.setFocus(editor);
		tui.start();
		try {
			const overlay = tui.showOverlay(new MouseComponent(), { fullscreen: true });
			await Bun.sleep(0);
			overlay.hide();
			expect(editor.getSnapshot()).toEqual(before);
			terminal.input?.("X");
			expect(editor.getText()).toBe("original prompXt");
		} finally {
			tui.stop();
		}
	});
	it("owns alternate screen and mouse modes until hidden", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		const component = new MouseComponent();
		const handle = tui.showOverlay(component, { fullscreen: true });
		tui.start();
		await Bun.sleep(0);
		expect(terminal.writes.join("")).toContain("\x1b[?1049h");
		expect(terminal.writes.join("")).toContain("\x1b[?1006h");

		terminal.input?.("\x1b[<0;3;4M");
		expect(component.events[0]).toMatchObject({ col: 2, row: 3, leftClick: true });

		handle.hide();
		await Bun.sleep(0);
		const output = terminal.writes.join("");
		expect(output).toContain("\x1b[?1006l\x1b[?1003l\x1b[?1000l");
		expect(output).toContain("\x1b[?1049l");
	});

	it("lets an opted-in fullscreen overlay share the real sidebar and route mouse input", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		const editor = new Editor(defaultEditorTheme);
		const primary = new MouseComponent();
		const side = new MouseComponent();
		tui.addChild(editor);
		tui.setInlineSidePane(
			{
				width: () => 14,
				render: () => ["REPLIES"],
				hasMouseCapture: false,
				leaveMouse() {},
				routeMouse: (event, row, col) => side.routeMouse({ ...event, row, col }),
			},
			editor,
		);
		let show = true;
		const overlay = tui.showOverlay(primary, { fullscreen: true, showInlineSidePane: () => show });
		tui.start();
		try {
			await Bun.sleep(0);
			const output = terminal.writes.join("");
			expect(output).toMatch(/FULLSCREEN[^\r\n]*│REPLIES/);
			terminal.input?.("\x1b[<0;3;4M");
			expect(primary.events[0]).toMatchObject({ col: 2, row: 3 });
			terminal.input?.("\x1b[<0;29;4M");
			expect(side.events[0]).toMatchObject({ col: 2, row: 3 });
			show = false;
			terminal.writes.length = 0;
			tui.requestRender();
			await Bun.sleep(0);
			expect(terminal.writes.join("")).not.toContain("REPLIES");
			expect(terminal.writes.join("")).toContain("FULLSCREEN");
		} finally {
			overlay.hide();
			tui.stop();
		}
	});

	it("stacks a top pane over chat beside a left dock and routes each region independently", async () => {
		const terminal = new RecordingTerminal();
		terminal.columns = 70;
		terminal.rows = 18;
		const tui = new TUI(terminal);
		const editor = new Editor(defaultEditorTheme);
		const dock = new MouseComponent();
		const docs = new MouseComponent();
		const transcript = new MouseComponent();
		const draft = "existing composer draft";
		editor.setText(draft);
		tui.setFocus(editor);
		const viewport = {
			render: () => ["CHAT"],
			project: (lines: string[]) => lines,
			paint: (lines: string[]) => lines,
			hasMouseCapture: false,
			cancelInteraction() {},
			invalidate() {},
			routeMouse: (event: SgrMouseEvent, row: number, col: number) => transcript.routeMouse({ ...event, row, col }),
		};
		tui.addChild(viewport);
		tui.addChild(editor);
		tui.setInlineViewport(viewport, () => true);
		let docsRows = 8;
		tui.setInlineSidePane(
			{
				width: () => 18,
				minPrimaryWidth: 20,
				gutterWidth: 2,
				render: () => ["COMMAND CENTER"],
				hasMouseCapture: false,
				leaveMouse() {},
				routeMouse: (event, row, col) => dock.routeMouse({ ...event, row, col }),
			},
			editor,
			"left",
		);
		tui.setInlineTopPane({
			layout: () => ({ rows: docsRows, divider: docsRows > 0 }),
			render: () => ["PROJECT DOCS"],
			invalidate() {},
			hasMouseCapture: false,
			routeMouse: (event, row, col) => docs.routeMouse({ ...event, row, col }),
		});
		tui.start();
		try {
			await Bun.sleep(0);
			const output = terminal.writes.join("");
			expect(output).toMatch(/COMMAND CENTER[^\r\n]*PROJECT DOCS/);
			expect(output).toContain("CHAT");
			expect(output).toContain(draft);
			terminal.input?.("\x1b[<64;25;2M");
			terminal.input?.("\x1b[<65;25;10M");
			terminal.input?.("\x1b[<0;25;9M");
			terminal.input?.("\x1b[<0;2;2M");
			expect(docs.events.map(({ row, col, wheel }) => [row, col, wheel])).toEqual([
				[1, 4, -1],
				[8, 4, null],
			]);
			expect(transcript.events[0]).toMatchObject({ row: 0, col: 4, wheel: 1 });
			expect(dock.events[0]).toMatchObject({ row: 1, col: 1 });
			docsRows = 0;
			terminal.writes.length = 0;
			tui.requestRender();
			await Bun.sleep(0);
			expect(editor.getText()).toBe(draft);
			expect(terminal.writes.join("")).not.toContain("PROJECT DOCS");
		} finally {
			tui.stop();
		}
	});

	it("leaves ordinary overlays on the normal screen", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		tui.showOverlay(new MouseComponent());
		tui.start();
		await Bun.sleep(0);
		expect(terminal.writes.join("")).not.toContain("\x1b[?1049h");
		tui.stop();
	});

	it("keeps one alternate screen across nested fullscreen overlays", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		const first = tui.showOverlay(new MouseComponent(), { fullscreen: true });
		tui.start();
		await Bun.sleep(0);
		const second = tui.showOverlay(new MouseComponent(), { fullscreen: true, mouseTracking: false });
		await Bun.sleep(0);
		expect(terminal.writes.join("").match(/\x1b\[\?1049h/g)).toHaveLength(1);
		expect(terminal.writes.join("")).toContain("\x1b[?1006l\x1b[?1003l\x1b[?1000l");

		second.hide();
		await Bun.sleep(0);
		expect(terminal.writes.join("").match(/\x1b\[\?1049l/g)).toBeNull();
		expect(terminal.writes.join("").match(/\x1b\[\?1006h/g)?.length).toBe(2);

		first.hide();
		await Bun.sleep(0);
		expect(terminal.writes.join("").match(/\x1b\[\?1049l/g)).toHaveLength(1);
	});

	it("restores mouse and screen modes when stopped", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		tui.showOverlay(new MouseComponent(), { fullscreen: true });
		tui.start();
		await Bun.sleep(0);
		terminal.writes.length = 0;

		tui.stop();
		const output = terminal.writes.join("");
		expect(output).toContain("\x1b[?1006l\x1b[?1003l\x1b[?1000l\x1b[?1049l");
	});

	it("keeps mouse reporting disabled when a fullscreen overlay opts out", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		tui.showOverlay(new MouseComponent(), { fullscreen: true, mouseTracking: false });
		tui.start();
		await Bun.sleep(0);
		expect(terminal.writes.join("")).toContain("\x1b[?1049h");
		expect(terminal.writes.join("")).not.toContain("\x1b[?1006h");
		tui.stop();
	});

	it("leaves mouse reporting off when a fullscreen overlay has no mouse handler", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		tui.showOverlay(
			{
				render: () => ["KEYBOARD ONLY"],
				invalidate: () => {},
			},
			{ fullscreen: true },
		);
		tui.start();
		try {
			await Bun.sleep(0);
			const output = terminal.writes.join("");
			expect(output).toContain("\x1b[?1049h");
			expect(output).not.toContain("\x1b[?1006h");
		} finally {
			tui.stop();
		}
	});

	it("restores mouse reporting for a retained fullscreen overlay after restart only", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		const overlay = tui.showOverlay(new MouseComponent(), { fullscreen: true, mouseTracking: true });
		tui.start();
		try {
			await Bun.sleep(0);
			terminal.writes.length = 0;
			tui.stop();
			expect(terminal.writes.join("")).toContain("\x1b[?1006l\x1b[?1003l\x1b[?1000l\x1b[?1049l");

			terminal.writes.length = 0;
			tui.start();
			await Bun.sleep(0);
			expect(terminal.writes.join("")).toContain("\x1b[?1049h\x1b[?1000h\x1b[?1003h\x1b[?1006h");

			terminal.writes.length = 0;
			overlay.hide();
			await Bun.sleep(0);
			expect(terminal.writes.join("")).toContain("\x1b[?1006l\x1b[?1003l\x1b[?1000l\x1b[?1049l");

			tui.stop();
			terminal.writes.length = 0;
			tui.start();
			await Bun.sleep(0);
			expect(terminal.writes.join("")).not.toMatch(/\x1b\[\?(?:1000|1003|1006|1049)h/);
		} finally {
			tui.stop();
		}
	});

	it("repaints on width-only resize and preserves scrollback on exit", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TUI(terminal);
		tui.addChild(new MouseComponent());
		const overlay = tui.showOverlay(new MouseComponent(), { fullscreen: true });
		tui.start();
		await Bun.sleep(0);
		terminal.writes.length = 0;

		terminal.columns = 50;
		terminal.resize?.();
		await Bun.sleep(0);
		expect(terminal.writes.join("")).toContain("\x1b[H");

		terminal.writes.length = 0;
		overlay.hide();
		await Bun.sleep(0);
		const restored = terminal.writes.join("");
		expect(restored).toContain("\x1b[?1049l");
		expect(restored).not.toContain("\x1b[3J");
		tui.stop();
	});
});

it("routes inline mouse reports relative to visible rows after a resize and restores normal input", async () => {
	const terminal = new RecordingTerminal();
	const tui = new TUI(terminal);
	const before = new Container();
	const after = new Container();
	const component = new (class extends MouseComponent {
		readonly inlineMouseTracking = true;
		override render(width?: number): string[] {
			return width && width >= 40 ? ["actions", "second action"] : ["actions", "second action", "wrapped detail"];
		}
	})();
	tui.addChild({ render: () => Array.from({ length: 10 }, () => "transcript"), invalidate() {} });
	before.addChild(component);
	tui.addChild(before);
	after.addChild({ render: () => ["footer"], invalidate() {} });
	tui.addChild(after);
	tui.setFocus(component);
	tui.start();
	try {
		await Bun.sleep(0);
		const output = terminal.writes.join("");
		expect(output).toContain("[?1006h");
		expect(output).not.toContain("[?1049h");
		terminal.input?.("[<0;3;5M"); // Transcript.
		terminal.input?.("[<0;3;7M"); // Second action.
		terminal.input?.("[<0;3;8M"); // Footer.
		expect(component.events.map(event => event.row)).toEqual([1]);

		terminal.columns = 32;
		terminal.rows = 6;
		terminal.resize?.();
		terminal.input?.("[<0;3;5M"); // The old map is stale.
		await Bun.sleep(0);
		terminal.input?.("[<0;3;5M"); // Wrapped detail.
		expect(component.events.map(event => event.row)).toEqual([1, 2]);

		before.removeChild(component);
		tui.setFocus(null);
		tui.requestRender();
		await Bun.sleep(0);
		expect(terminal.writes.join("")).toContain("[?1006l");
	} finally {
		tui.stop();
	}
});

it("routes the first inline click after startup output when no projection is needed", async () => {
	const terminal = new VirtualTerminal(40, 8);
	terminal.write(`Retained shell history\r\n${"Startup output\r\n".repeat(10)}\x1b[3;1H`);
	await terminal.flush();
	expect(terminal.getCursorPosition().row).toBe(2);

	const tui = new TUI(terminal);
	const viewport = Object.assign(new MouseComponent(), {
		render: () => ["+ Show details"],
		project: (lines: string[]) => lines,
		paint: (lines: string[]) => lines,
		hasMouseCapture: false,
		cancelInteraction() {},
	});
	tui.addChild(viewport);
	tui.setInlineViewport(viewport, () => true);
	tui.start(false);
	try {
		await Bun.sleep(0);
		const rows = await terminal.flushAndGetViewport();
		const row = rows.findIndex(line => line.includes("Show details"));
		expect(row).toBeGreaterThanOrEqual(0);
		terminal.sendInput(`\x1b[<0;1;${row + 1}M`);
		expect(viewport.events.map(event => event.row)).toEqual([0]);
		expect(terminal.getScrollBuffer()).toContain("Retained shell history");
	} finally {
		tui.stop();
	}
});

it("repaints when a row above the physical viewport changes after a shrink", async () => {
	const terminal = new RecordingTerminal();
	const tui = new TUI(terminal);
	tui.setClearOnShrink(false);
	let spinner = "Working";
	let bodyRows = 8;
	tui.addChild({
		render: () => [
			...Array.from({ length: 8 }, () => "transcript"),
			spinner,
			"frame top",
			...Array.from({ length: bodyRows - 1 }, () => "frame body"),
		],
		invalidate() {},
	});
	tui.start();
	try {
		await Bun.sleep(0);
		bodyRows = 4;
		tui.requestRender();
		await Bun.sleep(0);
		terminal.writes.length = 0;
		spinner = "Still working";
		tui.requestRender();
		await Bun.sleep(0);
		const repaint = terminal.writes.join("");
		expect(repaint).toContain("Still working");
		expect(repaint).toContain("frame top");
		expect(repaint).toContain("\x1b[2J");
	} finally {
		tui.stop();
	}
});

it("keeps clicks and keyboard focus on an inline picker beside an artifact", async () => {
	const terminal = new RecordingTerminal();
	const tui = new TUI(terminal);
	const editor = new Editor(defaultEditorTheme);
	const picker = new (class extends MouseComponent {
		readonly inlineMouseTracking = true;
		keys: string[] = [];
		handleInput(data: string): void {
			this.keys.push(data);
		}
	})();
	const sidebar = Object.assign(new MouseComponent(), {
		width: () => 10,
		hasMouseCapture: false,
		leaveMouse() {},
	});
	tui.addChild(picker);
	tui.setInlineSidePane(sidebar, editor);
	tui.setFocus(picker);
	tui.start();
	try {
		await Bun.sleep(0);
		terminal.input?.("\x1b[<0;3;1M");
		terminal.input?.("x");
		expect(picker.events.map(({ row, col }) => [row, col])).toEqual([[0, 2]]);
		expect(picker.keys).toEqual(["x"]);
		expect(editor.getText()).toBe("");
	} finally {
		tui.stop();
	}
});
