import { describe, expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import { DEFAULT_MODEL_ROLE } from "../src/config/settings-schema";

describe("xcsh production model defaults", () => {
	test("uses the latest eligible Terra at medium effort by default", () => {
		expect(DEFAULT_MODEL_ROLE).toBe("litellm/latest-terra:medium");
		const settings = Settings.isolated();
		expect(settings.getModelRole("default")).toBe(DEFAULT_MODEL_ROLE);
	});

	test("uses the latest Luna for fast work and Sol for slow work and planning", () => {
		const settings = Settings.isolated();
		expect(settings.getModelRole("smol")).toBe("litellm/latest-luna:low");
		expect(settings.getModelRole("slow")).toBe("litellm/latest-sol:high");
		expect(settings.getModelRole("plan")).toBe("litellm/latest-sol:high");
	});
});
