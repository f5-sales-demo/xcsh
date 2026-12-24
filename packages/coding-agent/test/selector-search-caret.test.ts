import { beforeAll, expect, test } from "bun:test";
import { CURSOR_MARKER, getKeybindings, setKeybindings, visibleWidth } from "@f5-sales-demo/pi-tui";
import { KeybindingsManager } from "../src/config/keybindings";
import { ContextPicker } from "../src/modes/components/context-picker";
import { type ManagedTenantChoice, ManagedTenantPicker } from "../src/modes/components/managed-tenant-picker";
import { NamespacePicker } from "../src/modes/components/namespace-picker";
import { initTheme, theme } from "../src/modes/theme/theme";

beforeAll(() => initTheme());

const pickers = [
	[
		"Search namespaces:",
		() =>
			new NamespacePicker(
				() => ["west"],
				null,
				() => {},
				() => {},
				() => 20,
			),
	],
	[
		"Search managed tenants:",
		() => {
			const page = { kind: "available", tenants: [] } as const;
			return new ManagedTenantPicker(
				"Tenant",
				async () => ({ ...page, tenants: [] }),
				() => {},
				() => {},
				() => 20,
				{
					...page,
					tenants: [],
				},
			);
		},
	],
	[
		"Search:",
		() =>
			new ContextPicker(
				[],
				null,
				() => {},
				() => 20,
			),
	],
] as const;

for (const [label, create] of pickers) {
	test(`${label} displays each edit and positions the focused caret`, () => {
		const picker = create();
		picker.focused = true;
		const line = () => picker.render(60).find(row => row.includes(label))!;
		const cursor = (before: string, cell: string, after = "") => {
			expect(line()).toContain(`${label} ${before}${CURSOR_MARKER}\x1b[7m${cell}\x1b[27m${after}`);
			expect(visibleWidth(line().replaceAll(CURSOR_MARKER, ""))).toBe(60);
			expect(Bun.stripANSI(line().replaceAll(CURSOR_MARKER, ""))).not.toContain("…");
		};
		cursor("", " ");
		picker.handleInput("w");
		cursor("w", " ");
		picker.handleInput("e");
		cursor("we", " ");
		picker.handleInput("\x1b[D");
		cursor("w", "e");
		picker.handleInput("x");
		cursor("wx", "e");
		picker.handleInput("\x7f");
		cursor("w", "e");
		picker.handleInput("\x1b[C");
		picker.handleInput("\x1b[200~st\x1b[201~");
		cursor("west", " ");
		picker.handleInput("\x1b[200~\x1b[31m\x1b[201~");
		cursor("west[31m", " ");
		picker.focused = false;
		expect(line()).not.toContain(CURSOR_MARKER);
	});
}

test("only the highlighted managed tenant shows its wrapped full name and Enter uses its binding", () => {
	const routeName = "short-route";
	const tenantId = "FullTenantNameWithSeveralComponentsAndAnImmutableSuffix";
	let selected: ManagedTenantChoice | undefined;
	const picker = new ManagedTenantPicker(
		"Tenant",
		async () => ({ kind: "available", tenants: [] }),
		scope => {
			selected = scope;
		},
		() => {},
		() => 24,
		{ kind: "available", tenants: [{ routeName, tenantId }] },
	);
	const content = () =>
		picker
			.render(39)
			.map(line =>
				Bun.stripANSI(line)
					.replace(/^[│|]|[│|]$/g, "")
					.trim(),
			)
			.join("");
	expect(content()).toContain(routeName);
	expect(content()).not.toContain("Full name");
	picker.handleInput("\x1b[B");
	expect(picker.render(39).some(line => line.includes(tenantId))).toBe(false);
	expect(content().replace(/\s+/g, "")).toContain(`Fullname:${tenantId}`);
	picker.handleInput("\r");
	expect(selected).toEqual({ kind: "managed", routeName, tenantId });
});

test("namespace keeps both identities across narrow resize, refresh, and remapped navigation", () => {
	const original = getKeybindings();
	setKeybindings(KeybindingsManager.inMemory({ "tui.select.up": "ctrl+p", "tui.select.down": "ctrl+j" }));
	try {
		let inventory: string[] | null | undefined = ["app-a", "app-b"];
		let choice: unknown;
		const picker = new NamespacePicker(
			() => inventory,
			"current",
			() => {
				inventory = undefined;
			},
			value => {
				choice = value;
			},
			() => 20,
		);
		const frame = (width = 60) => Bun.stripANSI(picker.render(width).join("\n"));
		const marked = (name: string) => `${theme.nav.cursor} ${name}`;
		expect(frame()).toContain("Current: current");
		picker.handleInput("\x0a");
		expect(frame()).toContain(marked("app-b"));
		picker.handleInput("\x0a");
		expect(frame()).toContain(marked("app-b"));
		picker.handleInput("\t");
		expect(frame()).toContain(marked("Refresh namespaces"));
		expect(frame()).toContain("Ctrl+P/Ctrl+J");
		expect(frame()).toContain("Actions");
		picker.handleInput("\r");
		expect(frame()).toContain("Loading namespaces");
		inventory = null;
		expect(frame()).toContain("Namespace inventory is unavailable");
		expect(frame()).toContain(marked("Refresh namespaces"));
		inventory = ["app-b", "app-a", "another"];
		picker.handleInput("\x1b[Z");
		expect(frame(45)).toContain(marked("app-b"));
		expect(frame().split(marked("app-b"))).toHaveLength(2);
		picker.handleInput("\r");
		expect(choice).toEqual({ name: "app-b" });
	} finally {
		setKeybindings(original);
	}
});

test("tenant keeps the operating option pinned and clears search before closing", async () => {
	const tenants = Array.from({ length: 24 }, (_, index) => ({ routeName: `route-${index}`, tenantId: `id-${index}` }));
	const page = { kind: "available", tenants, next: "page-2" } as const;
	const requests: string[] = [];
	let closed = 0;
	const picker = new ManagedTenantPicker(
		"Tenant",
		async query => {
			requests.push(query);
			return { ...page, tenants: tenants.filter(tenant => tenant.routeName.includes(query)) };
		},
		() => {
			closed++;
		},
		() => {},
		() => 20,
		page,
	);
	const frame = () => Bun.stripANSI(picker.render(60).join("\n"));
	for (let index = 0; index < tenants.length; index++) picker.handleInput("\x1b[B");
	expect(frame()).toContain("Operating tenant");
	expect(frame()).toContain(`${theme.nav.cursor} route-23`);
	expect(frame()).toContain("Full name: id-23");
	picker.handleInput("\t");
	expect(frame()).toContain(`${theme.nav.cursor} Next page`);
	expect(frame()).toContain("route-23");
	picker.handleInput("\x1b[Z");
	expect(frame()).toContain(`${theme.nav.cursor} route-23`);
	picker.handleInput("route-23");
	await Bun.sleep(0);
	expect(frame()).toContain(`${theme.nav.cursor} route-23`);
	picker.handleInput("\x1b");
	await Bun.sleep(0);
	expect(requests).toEqual(["route-23", ""]);
	expect(closed).toBe(0);
	picker.handleInput("\x1b");
	expect(closed).toBe(1);
});

test("namespace keeps result, detail, and Actions rows during refresh and search", () => {
	let inventory: string[] | null | undefined = Array.from({ length: 30 }, (_, index) => `app-${index}`);
	const picker = new NamespacePicker(
		() => inventory,
		"current",
		() => {
			inventory = undefined;
		},
		() => {},
		() => 20,
	);
	const frame = () => picker.render(60).map(line => Bun.stripANSI(line));
	const geometry = (lines: string[]) => [
		lines.findIndex(line => line.includes("Details")),
		lines.findIndex(line => line.includes("Actions")),
		lines.length,
	];
	const initial = frame();
	const expected = geometry(initial);
	expect(initial[expected[1] - 1]).toMatch(/^[│|]\s+[│|]$/);
	for (let index = 0; index < 30; index++) picker.handleInput("\x1b[B");
	expect(frame().join("\n")).toContain(`${theme.nav.cursor} app-29`);
	expect(geometry(frame())).toEqual(expected);
	picker.handleInput("\t");
	picker.handleInput("\r");
	expect(frame().join("\n")).toContain("Loading namespaces");
	expect(geometry(frame())).toEqual(expected);
	inventory = null;
	expect(frame().join("\n")).toContain("Namespace inventory is unavailable");
	expect(geometry(frame())).toEqual(expected);
	inventory = ["app-29"];
	picker.handleInput("\x1b[Z");
	expect(frame().join("\n")).toContain(`${theme.nav.cursor} app-29`);
	expect(geometry(frame())).toEqual(expected);
	picker.handleInput("no-match");
	expect(frame().join("\n")).toContain("No matching namespaces");
	expect(geometry(frame())).toEqual(expected);
});
