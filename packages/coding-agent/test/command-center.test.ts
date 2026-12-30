import { expect, spyOn, test } from "bun:test";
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
	const titles = ["Statistics", "Sites", "Load Balancers", "Shared", "Network", "System"];
	const rows = (height = 20) =>
		center
			.render(36, height)
			.slice(2)
			.map(line => Bun.stripANSI(line).trim());
	const collapsed = (title: string) => `${theme.nav.expand} ${title}`;
	const expanded = (title: string) => `${theme.nav.collapse} ${title}`;

	expect(rows()).toEqual(titles.map(collapsed));
	center.open();
	center.handleInput("\r");
	center.handleInput("\x1b[B");
	center.handleInput(" ");
	expect(rows().slice(0, 2)).toEqual([expanded("Statistics"), expanded("Sites")]);
	center.handleInput("\x1b[A");
	center.handleInput("\r");
	center.close();
	center.open();
	expect(rows().slice(0, 2)).toEqual([collapsed("Statistics"), expanded("Sites")]);

	for (let i = 0; i < 5; i++) center.handleInput("\x1b[B");
	expect(rows(4)).toEqual([collapsed("Network"), collapsed("System")]);
});
