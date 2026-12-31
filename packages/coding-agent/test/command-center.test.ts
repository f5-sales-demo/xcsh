import { expect, spyOn, test } from "bun:test";
import { CommandCenter } from "../src/modes/components/command-center";
import { initTheme } from "../src/modes/theme/theme";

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

test("the Docs row opens the browser and its close button closes only Docs", async () => {
	await initTheme(false, "unicode");
	let active = false;
	let opens = 0;
	let closes = 0;
	const center = new CommandCenter({
		focus: () => {},
		requestRender: () => {},
		docs: {
			available: () => true,
			active: () => active,
			open: () => {
				active = true;
				opens++;
			},
			close: () => {
				active = false;
				closes++;
			},
		},
	});
	const click = { button: 0, row: 2, col: 3, motion: false, release: false, leftClick: true, wheel: null };
	const release = { ...click, release: true, leftClick: false };
	center.width(120);
	expect(center.render(36, 20)[2]).not.toContain("×");
	center.routeMouse(click, 2, 3);
	center.routeMouse(release, 2, 3);
	expect(opens).toBe(1);
	expect(center.render(36, 20)[2]).toContain("×");
	center.routeMouse(click, 2, 34);
	center.routeMouse(release, 2, 3);
	expect(closes).toBe(0);
	center.routeMouse(click, 2, 34);
	center.routeMouse(release, 2, 34);
	expect(closes).toBe(1);
	expect(center.render(36, 20)[2]).not.toContain("×");
});
