import { beforeAll, describe, expect, it } from "bun:test";
import { getThemeByName, initTheme } from "../src/modes/theme/theme";

beforeAll(async () => {
	await initTheme();
});

describe("theme: context_xcsh segment uses F5 brand red in xcsh themes", () => {
	for (const name of ["xcsh-light", "xcsh-dark"]) {
		it(`${name} statusLineContextXcshBg resolves to the same ANSI as the F5 frame border`, async () => {
			const theme = await getThemeByName(name);
			expect(theme).toBeDefined();
			expect(theme!.fg("statusLineContextXcshBg", "●")).toBe(theme!.fg("border", "●"));
		});
	}
});
