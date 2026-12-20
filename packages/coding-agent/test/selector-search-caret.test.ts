import { beforeAll, expect, test } from "bun:test";
import { CURSOR_MARKER, visibleWidth } from "@f5-sales-demo/pi-tui";
import { ContextPicker } from "../src/modes/components/context-picker";
import { ManagedTenantPicker } from "../src/modes/components/managed-tenant-picker";
import { NamespacePicker } from "../src/modes/components/namespace-picker";
import { initTheme } from "../src/modes/theme/theme";
import type { XcTenantScope } from "../src/services/tenant-session-binding";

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
	let selected: XcTenantScope | undefined;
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
