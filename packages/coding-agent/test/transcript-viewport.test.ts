import { beforeAll, expect, test } from "bun:test";
import { Text, TUI } from "@f5-sales-demo/pi-tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { KeybindingsManager } from "../src/config/keybindings";
import { createToolGutter } from "../src/modes/components/gutter-block";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme } from "../src/modes/theme/theme";

beforeAll(async () => {
	await initTheme();
});

test.each([36, 76, 120])("paints independent cards and scrolls retained evidence at %i columns", async width => {
	const terminal = new VirtualTerminal(width, 18);
	terminal.write("Previous terminal output\r\n");
	const ui = new TUI(terminal);
	const keys = KeybindingsManager.inMemory({ "app.tools.expand": "alt+o" });
	let session = "one";
	const viewport = new TranscriptViewport(
		() => session,
		() => keys.getKeys("app.tools.expand").join("/"),
	);
	const composer = {
		focused: false,
		draft: "Draft preserved",
		render: () => [composer.draft],
		invalidate() {},
		handleInput(data: string) {
			composer.draft += data;
		},
	};
	ui.addChild(new Text("Startup", 0, 0));
	ui.addChild(viewport);
	ui.addChild(composer);
	ui.setFocus(composer);
	ui.setInlineViewport(viewport, () => composer.focused && viewport.hasCards);
	ui.addInputListener(data => {
		if (!composer.focused || ui.hasOverlay()) return;
		const handled = keys.matches(data, "app.tools.expand") ? viewport.toggleFocused() : viewport.navigate(data);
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
	const arrow = (lines: string[], text: string) => lines.findIndex(line => /[▸▾]/.test(line) && line.includes(text));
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
		expect(lines.filter(line => line.includes("▸"))).toHaveLength(2);
		const first = arrow(lines, "one");
		expect(first).toBeGreaterThanOrEqual(0);
		const col = lines[first]!.indexOf("▸");
		expect(col).toBe(2);
		press(first, col + 1);
		press(first, col, 4);
		press(first, col, 0, true);
		expect((await snapshot())[first]).toContain("▸");
		press(first, col);
		lines = await snapshot();
		expect(lines[first]).toContain("▾");
		expect(lines.join("\n")).toContain("one-row-0");
		expect(lines[arrow(lines, "two")]).toContain("▸");

		update(true);
		ui.requestRender();
		expect((await snapshot())[first]).toContain("▾");
		update();
		viewport.clear();
		add("first", "one", 4);
		add("second", "two", 130);
		ui.requestRender();
		expect((await snapshot())[first]).toContain("▾");

		lines = await act("\t");
		const second = arrow(lines, "two");
		expect(second).toBeGreaterThanOrEqual(0);
		lines = await act("\x1bo");
		expect(lines[second]).toContain("▾");
		expect(lines.join("\n")).toContain("two-row-0");
		for (let count = 0; count < 16 && !lines.join("\n").includes("two-row-129"); count++) {
			lines = await act("\x1b[6~");
		}
		expect(lines.join("\n")).toContain("two-row-129");

		lines = await act("\x1b[Z");
		expect(lines[arrow(lines, "one")]).toContain("▾");
		const restored = arrow(lines, "one");
		const overlay = ui.showOverlay(new Text("Modal", 0, 0), { fullscreen: true, mouseTracking: true });
		await snapshot();
		press(restored, col);
		overlay.hide();
		lines = await snapshot();
		expect(lines[arrow(lines, "one")]).toContain("▾");

		terminal.resize(width === 36 ? 76 : 36, 18);
		lines = await snapshot();
		expect(lines[arrow(lines, "one")]).toContain("▾");
		const line = arrow(lines, "one");
		press(line, col);
		press(line, col);
		expect((await snapshot())[line]).toContain("▾");
		await act("\x1b");
		expect(composer.draft).toBe("Draft preserved");
		expect(composer.focused).toBe(true);

		session = "two";
		viewport.clear();
		add("first", "one", 4);
		ui.requestRender();
		expect((await snapshot()).find(row => row.includes("▸"))).toContain("one");
	} finally {
		viewport.clear();
		ui.stop();
	}
});
