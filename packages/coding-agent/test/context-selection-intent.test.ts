import { describe, expect, test } from "bun:test";
import { voiceDelegation } from "../src/remote-control/voice-delegation";
import { requestsContextActivation } from "../src/session/context-selection-intent";

describe("F5 login profile selection intent", () => {
	test.each([
		"Apply the f5-sales-demo login profile and list its load balancers.",
		"Load login profile beta.",
		"Please use the tenant-blue login profile.",
		"Select the login profile named staging_2.",
		"Switch the xcsh login profile to demo.",
		"Switch to the demo login profile.",
		"Use the managed:operator:prod login profile.",
		"Switch to tenant:prod@fed8cc15-24c7-46fc-9661-40327977260e login profile.",
	])("recognizes an explicit activation request: %s", value => {
		expect(requestsContextActivation(value)).toBe(true);
	});

	test("uses only the current delegated input, not earlier transcript text", () => {
		expect(
			requestsContextActivation(
				voiceDelegation(
					"Tell me which load balancers are active.",
					"user: Apply the beta login profile. assistant: The beta login profile is active.",
				),
			),
		).toBe(false);
		expect(
			requestsContextActivation(voiceDelegation("Apply the beta login profile.", "user: previous request")),
		).toBe(true);
	});

	test.each([
		"What login profile is active?",
		"Use the staging Kubernetes context.",
		"Use the context window to summarize.",
		"Switch to the demo context.",
		"Do not apply the beta login profile.",
		"Please don't load login profile beta.",
		"Explain how to apply the beta login profile.",
		"How can I switch the login profile to beta?",
		"Use the login profile to answer my question.",
	])("does not turn status, negation, or instructional questions into mutations: %s", value => {
		expect(requestsContextActivation(value)).toBe(false);
	});
});
