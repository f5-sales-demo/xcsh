import { expect, spyOn, test } from "bun:test";
import { ACTIVITY_PANELS, ActivityRail, CommandCenter } from "../src/modes/components/command-center";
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

test("uses ASCII destinations and highlights the active icon", async () => {
	await initTheme(false, "ascii");
	try {
		const center = new CommandCenter({ focus() {}, requestRender() {} });
		const rail = new ActivityRail(center);
		const inactive = rail.render(4, 3);
		expect(inactive.map(line => Bun.stripANSI(line))).toEqual([" 1  ", " 2  ", " 3  "]);
		center.toggle(ACTIVITY_PANELS[1]);
		const active = rail.render(4, 3);
		expect(active.map(line => Bun.stripANSI(line))).toEqual([" 1  ", ">2  ", " 3  "]);
		expect(Bun.stripANSI(center.render(30).join("\n"))).toContain("Features are coming soon.");
		center.toggle(ACTIVITY_PANELS[1]);
		expect(rail.render(4, 3)).toEqual(inactive);
	} finally {
		await initTheme(false, "unicode");
	}
});
