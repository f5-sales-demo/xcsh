import { expect, test } from "bun:test";
import development from "../bench/capability-routing/development.json";
import { cloudstatusIntent } from "../src/routing/cloudstatus-intent";
import { isDocsQuestion } from "../src/routing/docs-intent";
import { regionalEdgeMapIntent } from "../src/routing/regional-edge-intent";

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
	expect(regionalEdgeMapIntent("Can you map Paris Regional Edges?")).toEqual({
		operation: "regional_edges",
		query: "Paris",
	});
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

test("explicit Regional Edge maps leave the Cloudstatus route", () => {
	expect(cloudstatusIntent("Plot F5 Regional Edges across Europe.", false)).toBeUndefined();
	expect(cloudstatusIntent("Show the health of Regional Edges in Canada without a map.", false)).toEqual({
		operation: "components",
		query: "Canada",
		provider: "f5",
	});
});

test("keeps explicit status and location questions on native reads", () => {
	const health = "What is the current status of F5 Regional Edges in Canada?";
	expect(cloudstatusIntent(health, false)).toEqual({ operation: "components", query: "Canada", provider: "f5" });
	expect(isDocsQuestion(health)).toBe(false);
	expect(isDocsQuestion("Where are the Regional Edges in Canada?")).toBe(false);
	expect(isDocsQuestion("What are F5 Regional Edges?")).toBe(true);
	expect(isDocsQuestion("What does the F5 documentation say about Regional Edge health?")).toBe(true);
});

test("maps explicit Regional Edge queries and respects visual exclusions", () => {
	expect(regionalEdgeMapIntent("Plot F5 Regional Edges across Europe.")).toEqual({
		operation: "regional_edges",
		query: "Europe",
	});
	expect(regionalEdgeMapIntent("Show a map of Paris Regional Edges.")).toEqual({
		operation: "regional_edges",
		query: "Paris",
	});
	expect(regionalEdgeMapIntent("Show a map of F5 Regional Edges.")).toEqual({ operation: "regional_edges" });
	expect(regionalEdgeMapIntent("Show Germany Regional Edges without a map.")).toBeUndefined();
	expect(regionalEdgeMapIntent("Where are the Regional Edges in Canada?")).toBeUndefined();
	expect(regionalEdgeMapIntent("Show a map of Azure Regional Edges.")).toBeUndefined();
});

test.each([
	"can you show me the world map of the regional edges",
	"Show me a worldwide map of the F5 Regional Edges.",
	"Can you show me the global map of all the Regional Edges?",
	"Show me a map of all the Regional Edges.",
])("leaves a world Regional Edge map unfiltered for %s", prompt => {
	expect(regionalEdgeMapIntent(prompt)).toEqual({ operation: "regional_edges" });
});

test("retains explicit geography in a world map request", () => {
	expect(regionalEdgeMapIntent("Can you show me the world map of the regional edges in Canada?")).toEqual({
		operation: "regional_edges",
		query: "Canada",
	});
	expect(regionalEdgeMapIntent("Can you show me the world map of the Paris Regional Edges?")).toEqual({
		operation: "regional_edges",
		query: "Paris",
	});
});
