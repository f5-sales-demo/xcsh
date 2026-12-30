import { describe, expect, it } from "bun:test";
import {
	FABLE_5_MODEL,
	FABLE_MODEL,
	OPUS_CONTROL_MODEL,
	parseFableUatArgs,
	redactFableUatOutput,
} from "../scripts/fable-uat";

describe("Fable UAT runner", () => {
	it("supports source and installed targets with both outcomes and rejects the obsolete auth option", () => {
		expect(parseFableUatArgs(["--source", "--expect", "success"])).toMatchObject({
			expected: "success",
			targets: [{ label: "source" }],
		});
		expect(parseFableUatArgs(["--installed", "/opt/xcsh", "--expect", "entitlement-failure"])).toMatchObject({
			expected: "entitlement-failure",
			targets: [{ label: "installed:/opt/xcsh" }],
		});
		expect(() => parseFableUatArgs(["--auth", "oauth"])).toThrow("Unknown argument");
		expect([FABLE_MODEL, FABLE_5_MODEL, OPUS_CONTROL_MODEL]).toEqual([
			"anthropic/claude-fable-5-1",
			"anthropic/claude-fable-5",
			"anthropic/claude-opus-5",
		]);
	});

	it("redacts OAuth and API-key artifacts", () => {
		const redacted = redactFableUatOutput(
			"https://claude.com/oauth?state=secret Authorization: Bearer token-value x-api-key: api-secret",
		);
		expect(redacted).not.toContain("secret");
		expect(redacted).not.toContain("token-value");
		expect(redacted).toContain("[REDACTED]");
	});
});
