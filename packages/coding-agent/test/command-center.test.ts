import { expect, spyOn, test } from "bun:test";
import { getKeybindings, setKeybindings } from "@f5-sales-demo/pi-tui";
import { KeybindingsManager } from "../src/config/keybindings";
import { CommandCenter } from "../src/modes/components/command-center";
import { initTheme, theme } from "../src/modes/theme/theme";

test("reverses slide motion from the displayed divider and preserves the chosen width", async () => {
	await initTheme(false, "unicode");
	let now = 0;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	const center = new CommandCenter({
		focus: focused => {
			center.focused = focused;
		},
		requestRender() {},
	});
	const measure = () => {
		const width = center.width(120);
		if (width) center.render(width, 20);
		return width;
	};
	try {
		expect(measure()).toBe(0);
		center.open();
		now = 45;
		const openingWidth = measure();
		expect(openingWidth).toBeGreaterThan(1);
		expect(openingWidth).toBeLessThan(36);
		now = 60;
		center.close();
		expect(measure()).toBe(openingWidth);
		now = 85;
		const closingWidth = measure();
		expect(closingWidth).toBeLessThan(openingWidth);
		now = 100;
		center.open();
		expect(measure()).toBe(closingWidth);
		now = 280;
		expect(measure()).toBe(36);

		expect(center.width(85)).toBe(85);
		center.focused = false;
		expect(center.width(85)).toBe(0);
		expect(measure()).toBe(36);
		now = 300;
		center.close();
		now = 480;
		expect(measure()).toBe(0);
	} finally {
		clock.mockRestore();
	}
});

test("renders the parent sections in order and preserves their independent expansion state", async () => {
	await initTheme(false, "unicode");
	const center = new CommandCenter({ focus() {}, requestRender() {} });
	const titles = ["Statistics", "DNS", "Sites", "Load Balancers", "Shared Objects", "Security", "Network", "System"];
	const rows = (height = 20) =>
		center
			.render(36, height)
			.map(line => Bun.stripANSI(line).trim())
			.filter(line => line.startsWith(theme.nav.expand) || line.startsWith(theme.nav.collapse));
	const collapsed = (title: string) => `${theme.nav.expand} ${title}`;
	const expanded = (title: string) => `${theme.nav.collapse} ${title}`;

	expect(rows()).toEqual(titles.map(collapsed));
	center.open();
	center.handleInput("\r");
	center.handleInput("\x1b[B");
	center.handleInput(" ");
	expect(rows().slice(0, 2)).toEqual([expanded("Statistics"), expanded("DNS")]);
	center.handleInput("\x1b[A");
	center.handleInput("\r");
	center.close();
	center.open();
	expect(rows().slice(0, 2)).toEqual([collapsed("Statistics"), expanded("DNS")]);

	for (let i = 0; i < titles.length - 2; i++) center.handleInput("\x1b[B");
	center.handleInput("\r");
	center.handleInput("\x1b[B");
	expect(rows(4)).toEqual([collapsed("Security"), expanded("Network"), collapsed("System")]);
	center.handleInput("\x1b[A");
	center.handleInput("\r");
	expect(rows(4)).toEqual([collapsed("Security"), collapsed("Network"), collapsed("System")]);
	center.handleInput("\x1b[A");
	center.handleInput(" ");
	expect(rows(4)).toEqual([expanded("Security"), collapsed("Network"), collapsed("System")]);
});

test("highlights keyboard focus without adding a glyph and shows remapped controls", async () => {
	await initTheme(false, "ascii");
	const original = getKeybindings();
	setKeybindings(
		KeybindingsManager.inMemory({
			"tui.select.down": "ctrl+n",
			"tui.select.confirm": "ctrl+y",
			"tui.select.cancel": "alt+x",
		}),
	);
	try {
		const center = new CommandCenter({ focus() {}, requestRender() {} });
		center.focused = true;
		const frame = () => center.render(36, 20);
		const selected = frame().find(line => Bun.stripANSI(line).trim() === "+ Statistics");
		expect(selected).toBeDefined();
		expect(selected).toStartWith(theme.getBgAnsi("selectedBg") + theme.getFgAnsi("selectedText"));
		expect(selected).toContain(theme.underline("Statistics"));
		expect(Bun.stripANSI(frame().join("\n"))).toContain("Alt+X Close");
		expect(Bun.stripANSI(frame().join("\n"))).toContain("Ctrl+Y Toggle");
		center.handleInput("\x0e");
		center.handleInput("\x19");
		expect(
			frame().some(line => Bun.stripANSI(line).trim() === "- DNS" && line.startsWith(theme.getBgAnsi("selectedBg"))),
		).toBeTrue();
		expect(center.dividerGlyph).toBe("|");
	} finally {
		setKeybindings(original);
		await initTheme(false, "unicode");
	}
});

test("discloses System entries, keeps their labels readable, and returns focus to System", async () => {
	await initTheme(false, "unicode");
	const center = new CommandCenter({
		focus: focused => {
			center.focused = focused;
		},
		requestRender() {},
	});
	const items = [
		"File Management",
		"Certificate Management",
		"Platform",
		"Quotas",
		"Alert Receivers",
		"Tenant Overview",
		"Service Credentials",
	];
	const frame = (width = 36, height = 20) => center.render(width, height).map(line => Bun.stripANSI(line).trimEnd());
	const focused = (label: string, width = 36, height = 20) =>
		center
			.render(width, height)
			.some(line => line.startsWith(theme.getBgAnsi("selectedBg")) && Bun.stripANSI(line).trimEnd().endsWith(label));
	center.open();
	expect(frame().some(line => items.some(item => line.includes(item)))).toBeFalse();
	for (let i = 0; i < 7; i++) center.handleInput("\x1b[B");
	center.handleInput("\r");
	const shown = frame();
	const parentRow = shown.findIndex(line => line.includes(theme.nav.collapse) && line.endsWith("System"));
	expect(parentRow).toBeGreaterThanOrEqual(0);
	const children = shown.slice(parentRow + 1, parentRow + 1 + items.length);
	expect(children.map(line => line.trim())).toEqual(items);
	expect(children[0]!.indexOf(items[0]!)).toBeGreaterThan(shown[parentRow]!.indexOf("System"));

	center.handleInput("\x1b[B");
	center.handleInput("\r");
	expect(focused("File Management")).toBeTrue();

	center.width(24);
	const continuation = frame(24).findIndex(line => line.trim() === "Management");
	expect(continuation).toBeGreaterThanOrEqual(0);
	const press = { button: 0, row: continuation, col: 9, release: false, wheel: null, motion: false, leftClick: true };
	center.routeMouse(press, continuation, 9);
	center.routeMouse({ ...press, release: true, leftClick: false }, continuation, 9);

	const narrow = frame(24, 6);
	expect(focused("Certificate", 24, 6)).toBeTrue();
	expect(narrow.some(line => line.trim() === "Management")).toBeTrue();
	center.handleInput("\x1b[D");
	expect(focused("System")).toBeTrue();
	center.handleInput(" ");
	expect(frame().some(line => items.some(item => line.includes(item)))).toBeFalse();
});
