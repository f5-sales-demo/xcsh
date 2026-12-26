import { expect, it } from "bun:test";
import { Markdown, parseSgrMouse } from "@f5-sales-demo/pi-tui";
import { InventoryCardComponent } from "../src/modes/components/inventory-card";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import {
	getMarkdownTheme,
	getResolvedThemeColors,
	initTheme,
	setThemeInstance,
	Theme,
	type ThemeBg,
	type ThemeColor,
	theme,
} from "../src/modes/theme/theme";

it("keeps wrapped virtual-site links clickable and confines their styling to each fragment", async () => {
	await initTheme(false, "unicode");
	let opened = 0;
	const inventory = new InventoryCardComponent(
		{
			version: 1,
			id: "fixture",
			scope: "fixture",
			tenant: "example-corp",
			title: "Public IP Addresses",
			breadcrumbs: [],
			query: { namespace: "", columns: ["name", "virtualSite", "namespace"], filters: {} },
			rows: [["fixture-ip", "shared/fixture-virtual-site-with-a-long-name", "shared"]],
			matched: 1,
			examined: 1,
			unclassified: 0,
			incomplete: false,
		},
		{
			rowAction: () => ({
				column: "virtualSite",
				label: "Virtual site",
				open: () => {
					opened++;
				},
			}),
		},
	);
	const viewport = new TranscriptViewport(
		() => "fixture",
		() => "ctrl+o",
		{ copyOnRelease: false, copy: async () => ({ ok: false, error: "fixture" }), requestRender: () => {} },
	);
	viewport.addChild(inventory);
	const width = 32;
	const frame = viewport.paint(viewport.project(viewport.render(width), 24), 0, width, 24);
	expect(inventory.rowActions.length).toBeGreaterThan(1);
	const fragment = inventory.rowActions.at(-1)!;
	expect(frame[fragment.row]).toContain("\x1b[24m\x1b[39m");
	expect(frame.find(line => /namespace: shared/i.test(Bun.stripANSI(line)))).not.toContain("\x1b[4m");
	const mouse = "\x1b[<0;" + (fragment.start + 1) + ";" + (fragment.row + 1);
	viewport.routeMouse(parseSgrMouse(mouse + "M")!, fragment.row, fragment.start);
	viewport.routeMouse(parseSgrMouse(mouse + "m")!, fragment.row, fragment.start);
	expect(opened).toBe(1);
	expect(viewport.focusLink()).toBeTrue();
	expect(viewport.handleLinkKey("\r")).toBeTrue();
	expect(opened).toBe(2);
});

it("uses a custom theme link color for inventory actions and sidebar Markdown", async () => {
	await initTheme(false, "unicode");
	const original = theme;
	const colors = await getResolvedThemeColors("xcsh-dark");
	delete colors.mdLinkHover;
	const fg = { ...colors, mdLink: "#ba4a95" } as Record<ThemeColor, string>;
	const custom = new Theme(fg, colors as Record<ThemeBg, string>, "truecolor", "unicode", {});
	setThemeInstance(custom);
	try {
		const inventory = new InventoryCardComponent(
			{
				version: 1,
				id: "fixture",
				scope: "fixture",
				tenant: "example-corp",
				title: "Public IP Addresses",
				breadcrumbs: [],
				query: { namespace: "", columns: ["name", "virtualSite"], filters: {} },
				rows: [["fixture-ip", "shared/fixture-site"]],
				matched: 1,
				examined: 1,
				unclassified: 0,
				incomplete: false,
			},
			{ rowAction: () => ({ column: "virtualSite", label: "Virtual site", open() {} }) },
		);
		const sidebar = new Markdown(
			"[shared/fixture-site](xcsh-inventory:fixture)",
			0,
			0,
			getMarkdownTheme(),
			undefined,
			{
				interactiveLink: href => href === "xcsh-inventory:fixture",
			},
		);
		const color = custom.getFgAnsi("mdLink");
		expect(inventory.render(64).find(line => line.includes("shared/fixture-site"))).toContain(color);
		expect(sidebar.render(64).find(line => line.includes("shared/fixture-site"))).toContain(color);
		expect(custom.getFgAnsi("mdLinkHover")).toBe(color);
	} finally {
		setThemeInstance(original);
	}
});
