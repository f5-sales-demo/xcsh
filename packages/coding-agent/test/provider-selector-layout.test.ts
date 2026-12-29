import { expect, test } from "bun:test";
import { Container, Input, Text, visibleWidth } from "@f5-sales-demo/pi-tui";
import { ConnectionInputComponent } from "../src/modes/components/selector-frame";
import { getThemeByName, setSymbolPreset, setThemeInstance } from "../src/modes/theme/theme";
import { captureProviderWizard } from "./helpers/provider-selector-fixture";

for (const theme of ["xcsh-dark", "xcsh-light"]) {
	for (const symbols of ["unicode", "ascii"] as const) {
		test.each([
			[36, 20],
			[76, 24],
			[120, 32],
		])(`${theme} ${symbols} %ix%i wizard frames stay within the viewport`, async (columns, rows) => {
			setThemeInstance((await getThemeByName(theme))!);
			await setSymbolPreset(symbols);
			const frames = await captureProviderWizard(columns, rows);
			const titles = {
				addProvider: "Add Model Provider",
				signInMethod: "Sign in to ChatGPT",
				deviceSignIn: "Sign in to ChatGPT",
				connectedProviders: "Model providers",
				modelFamilies: "Model families",
				removeConfirmation: "Remove connection",
			};
			for (const name of Object.keys(frames) as (keyof typeof frames)[]) {
				const lines = frames[name];
				expect(lines.length).toBeLessThanOrEqual(rows);
				expect(lines.every(line => visibleWidth(line) === Math.min(100, columns))).toBe(true);
				expect(Bun.stripANSI(lines.join("\n"))).toContain(titles[name]);
			}
			expect(Bun.stripANSI(frames.modelFamilies.join("\n"))).toContain("Enter: select family");
			expect(Bun.stripANSI(frames.deviceSignIn.join("\n"))).toContain("ABCD-EFGH");
		});
	}
}

test("login input wraps complete ANSI and Unicode guidance at narrow width", () => {
	const width = 40;
	const longPurpose =
		"Paste the ANSI café 東京 redirect value only after the synthetic provider confirms every authentication step is complete and the browser has returned safely.";
	const longContent =
		"Read the ANSI café 東京 recovery guidance completely before continuing with this synthetic provider authentication flow.";
	const content = new Container();
	content.addChild(new Text(`\u001b[33m${longContent}\u001b[39m`, 0, 0));
	const auth = new ConnectionInputComponent(
		"Sign in to Synthetic Provider",
		longPurpose,
		new Input(),
		() => 24,
		content,
	);
	const rendered = auth.render(width);
	const reconstructed = rendered
		.map(line => Bun.stripANSI(line).slice(1, -1).trim())
		.join(" ")
		.replace(/\s+/g, " ");
	expect(rendered.every(line => visibleWidth(line) === width)).toBe(true);
	expect(reconstructed).toContain(longContent);
	expect(reconstructed).toContain(longPurpose);
	expect(reconstructed).not.toContain("…");
});
