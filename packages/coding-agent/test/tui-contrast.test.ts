import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { getAgentDir, setAgentDir } from "@f5-sales-demo/pi-utils";
import { ansiPalette, createCaptureTerminal } from "../scripts/terminal-capture";
import { selectorFrame, selectorRow } from "../src/modes/components/selector-frame";
import { CONTEXT_GRADIENT } from "../src/modes/components/status-line/context-gradient";
import { SEGMENTS } from "../src/modes/components/status-line/segments";
import type { SegmentContext } from "../src/modes/components/status-line/types";
import darkTheme from "../src/modes/theme/defaults/xcsh-dark.json";
import { getThemeByName, setThemeInstance, theme } from "../src/modes/theme/theme";

function luminance(hex: string): number {
	const [r, g, b] = Bun.color(hex, "[rgb]")!.map(channel => {
		const value = channel / 255;
		return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg: string, bg: string): number {
	const a = luminance(fg);
	const b = luminance(bg);
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function emitted(ansi: string): string {
	const codes = ansi.slice(2, -1).split(";").map(Number);
	expect(codes[1]).toBeOneOf([2, 5]);
	if (codes[1] === 5) return ansiPalette(codes[2]);
	return (
		"#" +
		codes
			.slice(2)
			.map(n => n.toString(16).padStart(2, "0"))
			.join("")
	);
}

const profiles = [
	{ name: "xcsh-dark", foreground: "#d8dee9", background: "#1f2430" },
	{ name: "xcsh-light", foreground: "#2e3440", background: "#f7f7f5" },
] as const;

describe.each(profiles)("$name", profile => {
	for (const mode of ["truecolor", "256color"] as const) {
		test(`renders readable status badges and text in ${mode}`, async () => {
			const previous = theme;
			setThemeInstance((await getThemeByName(profile.name, { mode }))!);
			try {
				const strip = emitted(theme.getBgAnsi("statusLineBg"));
				for (const role of [
					"statusLineText",
					"statusLineContext",
					"statusLineModel",
					"statusLineOutput",
					"statusLineSubagents",
					"statusLineCost",
					"statusLineSpend",
				] as const) {
					expect(contrast(emitted(theme.getFgAnsi(role)), strip), role).toBeGreaterThanOrEqual(4.5);
				}
				const model = SEGMENTS.model.render({
					options: {},
					session: {
						state: { model: { name: "Example", thinking: true }, thinkingLevel: ThinkingLevel.Minimal },
						isFastModeEnabled: () => false,
					},
				} as unknown as SegmentContext);
				expect(model.content).toBe(theme.fg("statusLineText", Bun.stripANSI(model.content)));
				expect(model.content).toContain("Example");
				expect(model.content).toContain("min");
				for (const badge of [
					"OsIcon",
					"Path",
					"GitClean",
					"GitDirty",
					"GitStaged",
					"GitUntracked",
					"GitConflict",
					"PlanMode",
					"ContextXcsh",
				] as const) {
					const fg = theme.getFgAnsi(`statusLine${badge}Fg`);
					const bg = theme.fgColorAsBg(`statusLine${badge}Bg`);
					expect(contrast(emitted(fg), emitted(bg)), badge).toBeGreaterThanOrEqual(4.5);
				}
				for (const { pct } of CONTEXT_GRADIENT) {
					const ctx = {
						contextPercent: pct,
						contextWindow: 100_000,
						options: { context_pct: { compact: true } },
					} as SegmentContext;
					const badge = SEGMENTS.context_pct.render(ctx);
					expect(badge.bg).toStartWith(mode === "truecolor" ? "\x1b[48;2;" : "\x1b[48;5;");
					const bg = emitted(badge.bg!);
					const fg = emitted(badge.fg!);
					const ratio = contrast(fg, bg);
					expect(ratio, String(pct)).toBeGreaterThanOrEqual(4.5);
					expect(ratio).toBe(Math.max(contrast("#000000", bg), contrast("#ffffff", bg)));
				}
				for (const role of [
					"dim",
					"muted",
					"mdLink",
					"mdLinkUrl",
					"accent",
					"chromeAccent",
					"success",
					"error",
				] as const) {
					expect(contrast(emitted(theme.getFgAnsi(role)), profile.background), role).toBeGreaterThanOrEqual(4.5);
				}
				if (profile.name === "xcsh-light") {
					const hover = emitted(theme.getFgAnsi("mdLinkHover"));
					expect(contrast(hover, profile.background)).toBeGreaterThanOrEqual(4.5);
				}
			} finally {
				setThemeInstance(previous);
			}
		});

		for (const symbols of ["unicode", "ascii"] as const) {
			test(`keeps compact text and selection visible in ${mode} with ${symbols}`, async () => {
				const previous = theme;
				setThemeInstance((await getThemeByName(profile.name, { mode, symbolPresetOverride: symbols }))!);
				const terminal = createCaptureTerminal(60, 12);
				try {
					const lines = selectorFrame(
						60,
						12,
						"Choose model",
						"",
						[],
						[selectorRow(["Example"], [12], true, "muted")],
						[],
						["Esc: back"],
						{ fixedBrowse: {}, actions: [selectorRow(["Cancel"], [12])] },
					);
					await new Promise<void>(resolve => terminal.write(lines.join("\r\n"), resolve));
					const rows = terminal.buffer.active;
					const check = (label: string, minimum: number) => {
						for (let row = 0; row < terminal.rows; row++) {
							const line = rows.getLine(row);
							const col = line?.translateToString(false).indexOf(label) ?? -1;
							if (col < 0) continue;
							const cell = line!.getCell(col)!;
							const cellHex = (rgb: boolean, color: number) =>
								rgb ? `#${color.toString(16).padStart(6, "0")}` : ansiPalette(color);
							const fg = cell.isFgDefault() ? profile.foreground : cellHex(cell.isFgRGB(), cell.getFgColor());
							const bg = cell.isBgDefault() ? profile.background : cellHex(cell.isBgRGB(), cell.getBgColor());
							expect(contrast(fg, bg), label).toBeGreaterThanOrEqual(minimum);
							return cell;
						}
						throw new Error(`Missing rendered text ${label}`);
					};
					expect(check("Choose model", 4.5).isFgDefault()).toBe(true);
					expect(check("Actions", 4.5).isFgDefault()).toBe(true);
					expect(check("Example", 4.5).isBgDefault()).toBe(false);
					expect(check(theme.nav.cursor, 3).isBgDefault()).toBe(false);
					check("Esc: back", 4.5);
				} finally {
					terminal.dispose();
					setThemeInstance(previous);
				}
			});
		}
	}
});

test("loads a custom theme that omits the optional foregrounds", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-theme-compat-"));
	const prior = getAgentDir();
	const priorEnv = Bun.env.PI_CODING_AGENT_DIR;
	setAgentDir(root);
	try {
		await mkdir(join(root, "themes"));
		const custom = { ...darkTheme, name: "legacy", colors: { ...darkTheme.colors, text: "#456789" } };
		const colors: Record<string, unknown> = custom.colors;
		delete colors.selectedText;
		delete colors.statusLineText;
		await Bun.write(join(root, "themes", "legacy.json"), JSON.stringify(custom));
		const loaded = await getThemeByName("legacy", { mode: "truecolor" });
		expect(loaded).toBeDefined();
		expect(loaded!.getFgAnsi("statusLineText")).toBe(loaded!.getFgAnsi("text"));
		const original = loaded!.fg("muted", "row");
		expect(loaded!.selected(original, "text")).toBe(loaded!.bg("selectedBg", loaded!.fg("text", original)));
		expect(loaded!.statusText("model", original)).toBe(original);
	} finally {
		setAgentDir(prior);
		if (priorEnv === undefined) delete Bun.env.PI_CODING_AGENT_DIR;
		await rm(root, { recursive: true, force: true });
	}
});
