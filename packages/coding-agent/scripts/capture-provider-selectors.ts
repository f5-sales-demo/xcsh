#!/usr/bin/env bun
/** Capture the deployed provider wizard with a synthetic catalog and sign-in. */
import { resolve } from "node:path";
import { getThemeByName, setSymbolPreset, setThemeInstance } from "../src/modes/theme/theme";
import { captureProviderWizard } from "../test/helpers/provider-selector-fixture";
import { writeTerminalCapture } from "./terminal-capture";

const output = resolve(process.argv[2] ?? "/tmp/xcsh-selector-evidence");
for (const theme of ["xcsh-dark", "xcsh-light"]) {
	setThemeInstance((await getThemeByName(theme))!);
	const colors =
		theme === "xcsh-dark"
			? { foreground: "#d8dee9", background: "#1f2430" }
			: { foreground: "#2e3440", background: "#f7f7f5" };
	for (const symbols of ["unicode", "ascii"] as const) {
		await setSymbolPreset(symbols);
		for (const [columns, rows] of [
			[36, 20],
			[76, 24],
			[120, 32],
		]) {
			const screens = await captureProviderWizard(columns, rows);
			for (const [name, lines] of Object.entries(screens)) {
				await writeTerminalCapture(
					output,
					`${name}-${columns}x${rows}-${theme}-${symbols}`,
					lines,
					{ columns, rows },
					colors,
					{
						fixture: "provider-wizard",
						theme,
						symbols,
					},
				);
			}
		}
	}
}
