import { expect, test } from "bun:test";
import development from "../bench/capability-routing/development.json";
import { cloudstatusIntent } from "../src/routing/cloudstatus-intent";
import { isDocsQuestion } from "../src/routing/docs-intent";

test.each(development.cloudstatus.positive)("routes %s to the typed native operation", (prompt, operation) => {
	expect(cloudstatusIntent(prompt, false)?.operation).toBe(operation);
});

test.each(development.cloudstatus.negative)("leaves %s outside Cloudstatus", prompt => {
	expect(cloudstatusIntent(prompt, false)).toBeUndefined();
});

test("requires a configured override for another provider and preserves explicit F5 scope", () => {
	expect(cloudstatusIntent("Are there any Azure service incidents today?", true)).toEqual({
		operation: "incidents",
		provider: "configured",
	});
	expect(cloudstatusIntent("Are there any F5 XC incidents today?", true)).toEqual({
		operation: "incidents",
		provider: "f5",
	});
	expect(cloudstatusIntent("Can you map Paris Regional Edges?", false)).toEqual({ operation: "map", query: "Paris" });
	expect(cloudstatusIntent("Where is b-fr4-fra? No map.", false)).toEqual({
		operation: "locations",
		query: "b-fr4-fra",
	});
});

test("ignores a follow-up sentence when resolving the location query", () => {
	expect(
		cloudstatusIntent("Where are the F5 Regional Edges around Frankfurt? Give the public evidence without a map."),
	).toEqual({ operation: "locations", query: "Frankfurt" });
});

test("keeps live Regional Edge status out of documentation routing", () => {
	const question = "What is the current status of F5 Regional Edges in Canada?";
	expect(cloudstatusIntent(question, false)).toEqual({ operation: "components", query: "Canada", provider: "f5" });
	expect(isDocsQuestion(question)).toBe(false);
	expect(isDocsQuestion("What is the F5 Regional Edge component status called in the documentation?")).toBe(true);
	expect(isDocsQuestion("What is an F5 Regional Edge?")).toBe(true);
});
