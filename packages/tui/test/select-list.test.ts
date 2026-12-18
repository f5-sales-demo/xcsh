import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { visibleWidth } from "@f5-sales-demo/pi-tui/utils";
import { SelectList } from "../src/components/select-list";
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings";
import type { SgrMouseEvent } from "../src/mouse";

const testTheme = {
	selectedPrefix: (text: string) => text,
	selectedText: (text: string) => text,
	description: (text: string) => text,
	scrollInfo: (text: string) => text,
	noMatch: (text: string) => text,
	symbols: {
		cursor: "→",
		inputCursor: "|",
		hrChar: "─",
		quoteBorder: "│",
		boxRound: { topLeft: "╭", topRight: "╮", bottomLeft: "╰", bottomRight: "╯", horizontal: "─", vertical: "│" },
		boxSharp: {
			topLeft: "┌",
			topRight: "┐",
			bottomLeft: "└",
			bottomRight: "┘",
			horizontal: "─",
			vertical: "│",
			teeDown: "┬",
			teeUp: "┴",
			teeLeft: "┤",
			teeRight: "├",
			cross: "┼",
		},
		table: {
			topLeft: "┌",
			topRight: "┐",
			bottomLeft: "└",
			bottomRight: "┘",
			horizontal: "─",
			vertical: "│",
			teeDown: "┬",
			teeUp: "┴",
			teeLeft: "┤",
			teeRight: "├",
			cross: "┼",
		},
		spinnerFrames: ["|"],
	},
};

const visibleIndexOf = (line: string, text: string): number => {
	const index = line.indexOf(text);
	expect(index).not.toBe(-1);
	return visibleWidth(line.slice(0, index));
};

const mouseEvent: SgrMouseEvent = {
	button: 0,
	col: 0,
	row: 0,
	release: false,
	wheel: null,
	motion: false,
	leftClick: false,
};

const compactLayout = { presentation: "compact-with-selected-detail" } as const;

describe("SelectList", () => {
	beforeEach(() => {
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
	});

	afterEach(() => {
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
	});

	it.each([75, 150])("aligns and wraps slash descriptions at %i columns without a position counter", width => {
		const items = [
			{ value: "help", label: "/help", description: "Show available commands" },
			{
				value: "review",
				label: "/review",
				description:
					"Review changes in the current branch with enough context to explain findings and recommendations",
			},
		];
		const list = new SelectList(items, 8, testTheme, { presentation: "slash-commands" });
		const rows = list.render(width);
		expect(visibleIndexOf(rows[0], "Show available commands")).toBe(visibleIndexOf(rows[1], "Review changes"));
		expect(rows.join("\n")).toContain("/help");
		expect(rows.join("\n")).toContain("recommendations");
		expect(rows.join("\n")).not.toMatch(/\(\d+\/\d+\)/);
		expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
		if (width === 75) expect(rows.length).toBeGreaterThan(2);
	});

	it("keeps a narrow slash completion to one line", () => {
		const list = new SelectList(
			[
				{
					value: "tenant-quotas",
					label: "/tenant-quotas",
					description: "Show tenant quota usage and available object capacity",
				},
			],
			8,
			testTheme,
			{ presentation: "slash-commands" },
		);
		const rows = list.render(40);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("/tenant-quotas");
		expect(visibleWidth(rows[0])).toBeLessThanOrEqual(40);
	});

	it("shows eight slash items, scrolls to selection, and fits a short viewport", () => {
		const items = Array.from({ length: 12 }, (_, index) => ({
			value: `command${index}`,
			label: `/command${index}`,
			description: `Action ${index}`,
		}));
		const list = new SelectList(items, 8, testTheme, { presentation: "slash-commands" });
		expect(list.render(75)).toHaveLength(8);
		list.setSelectedIndex(10);
		expect(list.render(75)).toHaveLength(8);
		const short = list.render(75, 3);
		expect(short.length).toBeLessThanOrEqual(3);
		expect(short.join("\n")).toContain("/command10");
		expect(short.join("\n")).not.toMatch(/\(\d+\/\d+\)/);
	});

	it("keeps selected skill context separate from its action description", () => {
		const list = new SelectList(
			[
				{
					value: "skill:review",
					label: "/skill:review",
					description: "Review this branch",
					detail: "project skill · path",
				},
			],
			8,
			testTheme,
			{ presentation: "slash-commands" },
		);
		const rows = list.render(75);
		expect(rows.join("\n")).toContain("Review this branch");
		expect(rows.join("\n")).toContain("project skill · path");
		expect(rows.join("\n")).not.toContain("Review this branch — Review this branch");
	});

	it("keeps a long command name readable instead of replacing it with an ellipsis", () => {
		const name = "/skill:very-long-name-for-a-command-that-needs-more-than-one-line-to-show";
		const list = new SelectList([{ value: name.slice(1), label: name, description: "Run the skill" }], 8, testTheme, {
			presentation: "slash-commands",
		});
		const rows = list.render(50);
		expect(rows.join("\n")).toContain("/skill:very-long-name");
		expect(rows.join("\n")).toContain("to-show");
		expect(rows.join("\n")).not.toContain("…");
		expect(rows.join("\n")).toContain("Run the skill");
	});

	it("normalizes multiline descriptions to single line", () => {
		const items = [
			{
				value: "test",
				label: "test",
				description: "Line one\nLine two\nLine three",
			},
		];

		const list = new SelectList(items, 5, testTheme, compactLayout);
		const rendered = list.render(80);

		expect(rendered.length).toBeGreaterThanOrEqual(1);
		expect(rendered[0]).not.toContain("\n");
		expect(rendered[0]).toContain("Line one Line two Line three");
	});

	it("routes hover, wheel, and click through rendered rows", () => {
		const list = new SelectList(
			[
				{ value: "a", label: "a" },
				{ value: "b", label: "b" },
				{ value: "c", label: "c" },
			],
			5,
			{ ...testTheme, hovered: text => `<hover>${text}</hover>` },
			compactLayout,
		);
		let selected: string | undefined;
		list.onSelect = item => {
			selected = item.value;
		};
		list.render(80);
		list.routeMouse({ ...mouseEvent, motion: true }, 1, 0);
		expect(list.render(80).join("\n")).toContain("<hover>");
		list.routeMouse({ ...mouseEvent, wheel: 1 }, 0, 0);
		expect(list.getSelectedItem()?.value).toBe("b");
		list.routeMouse({ ...mouseEvent, leftClick: true }, 2, 0);
		expect(selected).toBe("c");
	});

	it("keeps descriptions aligned when the primary text is truncated", () => {
		const items = [
			{ value: "short", label: "short", description: "short description" },
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "long description",
			},
		];

		const list = new SelectList(items, 5, testTheme, compactLayout);
		const rendered = list.render(80);

		expect(visibleIndexOf(rendered[0], "short description")).toBe(visibleIndexOf(rendered[1], "long description"));
	});

	it("uses the configured minimum primary column width", () => {
		const items = [
			{ value: "a", label: "a", description: "first" },
			{ value: "bb", label: "bb", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			presentation: "compact-with-selected-detail",
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		expect(rendered[0].indexOf("first")).toBe(14);
		expect(rendered[1].indexOf("second")).toBe(14);
	});

	it("uses the configured maximum primary column width", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			presentation: "compact-with-selected-detail",
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		expect(visibleIndexOf(rendered[0], "first")).toBe(22);
		expect(visibleIndexOf(rendered[1], "second")).toBe(22);
	});

	it("allows overriding primary truncation while preserving description alignment", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			presentation: "compact-with-selected-detail",
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 12,
			truncatePrimary: ({ text, maxWidth }) => {
				if (text.length <= maxWidth) {
					return text;
				}

				return `${text.slice(0, Math.max(0, maxWidth - 1))}…`;
			},
		});
		const rendered = list.render(80);

		expect(rendered[0]).toContain("…");
		expect(visibleIndexOf(rendered[0], "first")).toBe(visibleIndexOf(rendered[1], "second"));
	});

	it("confirms the selected item when Enter arrives as LF", () => {
		const items = [{ value: "run", label: "run" }];
		const list = new SelectList(items, 5, testTheme, compactLayout);
		let selectedValue: string | undefined;
		list.onSelect = item => {
			selectedValue = item.value;
		};

		list.handleInput("\n");

		expect(selectedValue).toBe("run");
	});

	it.each([30, 72])("exposes complete selected details at %i columns", width => {
		const label = "synthetic-provider/café-東京-model-with-a-complete-selector";
		const description = "Detailed \u001b[1msynthetic guidance\u001b[22m remains readable without missing words.";
		const list = new SelectList([{ value: label, label, description }], 5, testTheme, {
			presentation: "compact-with-selected-detail",
		});
		const rendered = list.render(width);
		const normalized = Bun.stripANSI(rendered.join(" ")).replace(/\s+/g, " ");

		expect(rendered.every(line => visibleWidth(line) <= width)).toBe(true);
		expect(normalized.replace(/\s+/g, "")).toContain(label);
		expect(normalized).toContain("Detailed synthetic guidance remains readable without missing words.");
		expect(normalized).not.toContain("…");
	});

	it("wraps prose items and keeps continuation rows mouse-addressable", () => {
		const list = new SelectList(
			[
				{
					value: "first",
					label: "First café 東京 option",
					description: "Synthetic explanatory prose remains complete at narrow widths.",
				},
			],
			5,
			testTheme,
			{ presentation: "wrapped-prose" },
		);
		const rendered = list.render(24);
		const normalized = Bun.stripANSI(rendered.join(" ")).replace(/\s+/g, " ");

		expect(rendered.length).toBeGreaterThan(1);
		expect(rendered.every(line => visibleWidth(line) <= 24)).toBe(true);
		expect(normalized).toContain(
			"First café 東京 option — Synthetic explanatory prose remains complete at narrow widths.",
		);
		expect(list.hitTest(1)).toBe(0);
	});

	it("renders a long presentation filename once at wide and narrow widths", () => {
		const label = "Quarterly Architecture Review for Synthetic Cloud Services and Traffic Management.pptx";
		const description = "reports/quarterly";
		const value = `@"${description}/${label}"`;
		const list = new SelectList(
			[
				{ label: "draft.md", value: "@draft.md" },
				{ label, value, description },
			],
			5,
			testTheme,
			{ presentation: "file-suggestions" },
		);
		list.setSelectedIndex(1);
		expect(list.render(112)).toEqual(["  draft.md", `→ ${label}  ${description}`]);

		const narrow = list.render(40);
		expect(narrow).toEqual(["  draft.md", expect.stringMatching(/^→ Quarterly.+….*\.pptx$/), `  ${description}`]);
		expect(narrow.every(line => visibleWidth(line) <= 40)).toBe(true);
		expect(list.hitTest(2)).toBe(1);
		let selected: string | undefined;
		list.onSelect = item => {
			selected = item.value;
		};
		list.routeMouse({ ...mouseEvent, leftClick: true }, 2, 0);
		expect(selected).toBe(value);

		list.setSelectedIndex(0);
		const unselected = list.render(40);
		expect(unselected).toHaveLength(2);
		expect(unselected[1]).toMatch(/^ {2}Quarterly.+\.pptx {2}.+….*$/);
		expect(visibleWidth(unselected[1])).toBeLessThanOrEqual(40);
	});

	it("keeps spaces and wide graphemes within file suggestion rows", () => {
		const label = "東京  👩‍💻 release notes.pptx";
		const list = new SelectList([{ label, value: `@"資料/${label}"`, description: "資料" }], 5, testTheme, {
			presentation: "file-suggestions",
		});
		expect(list.render(50)).toEqual([`→ ${label}  資料`]);
		const narrow = list.render(12);
		expect(narrow).toEqual(["→ 東京….pptx", "  資料"]);
		expect(narrow.every(line => visibleWidth(line) <= 12)).toBe(true);
		expect(list.render(1)).toEqual(["→"]);
	});

	it("requires an explicit presentation policy", () => {
		const invalidUsage = () => {
			// @ts-expect-error SelectList callers must choose a presentation policy.
			return new SelectList([], 5, testTheme);
		};
		expect(invalidUsage).toBeFunction();
		expect(() => new SelectList([], 5, testTheme, {} as never)).toThrow("explicit");
	});
});
