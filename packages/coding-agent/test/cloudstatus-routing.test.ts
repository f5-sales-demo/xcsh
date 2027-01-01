import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import matrix from "../bench/capability-routing/cloudstatus-conversations.json";
import development from "../bench/capability-routing/development.json";
import {
	analyzeCapabilityRequest,
	prepareCapabilityNativeCall,
	retrieveCapabilities,
	validateCapabilitySelection,
} from "../src/routing/capability-classification";
import { recentCloudstatusRequest } from "../src/routing/cloudstatus-conversation";
import type { CloudstatusRequest } from "../src/routing/cloudstatus-intent";
import { cloudstatusIntent } from "../src/routing/cloudstatus-intent";
import { isDocsQuestion } from "../src/routing/docs-intent";
import { nativeClassifications } from "../src/routing/native-classifications";
import { regionalEdgeMapIntent } from "../src/routing/regional-edge-intent";
import type { CloudstatusTopic } from "../src/services/cloudstatus/anomalies";
import { assistantMsg } from "./utilities";

test.each(development.cloudstatus.positive)("routes %s to the typed native operation", (prompt, operation) => {
	expect(cloudstatusIntent(prompt, false)?.operation).toBe(operation);
});

test.each(development.cloudstatus.negative)("leaves %s outside Cloudstatus", prompt => {
	expect(cloudstatusIntent(prompt, false)).toBeUndefined();
});

test.each([
	"What type and constraints does the F5 XC health check interval field have?",
	"What is the default F5 XC health-check interval?",
	"How does F5 Distributed Cloud use HTTP health checks for origins?",
])("leaves the health-check configuration question %s on the documentation route", prompt => {
	expect(cloudstatusIntent(prompt, false)).toBeUndefined();
	expect(isDocsQuestion(prompt)).toBe(true);
});

test("keeps provider operational health questions on Cloudstatus", () => {
	expect(cloudstatusIntent("What is the current health of F5 XC?", false)).toEqual({
		operation: "briefing",
		provider: "f5",
	});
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

describe("Cloudstatus classifier matrix", () => {
	const candidates = (["xcsh_cloudstatus", "xcsh_docs", "xcsh_map", "calc"] as const).map(nativeTool => {
		const [intent, ...anchors] = nativeClassifications[nativeTool]!;
		return { id: `native:${nativeTool}`, nativeTool, intent, anchors };
	});
	type Route = [string, string] | [string, string, readonly CloudstatusTopic[]];
	type Turn = [string, Route[], string[]?, boolean?];

	function check([question, expected, adjacent = []]: Turn, encounter: string, prior?: CloudstatusRequest) {
		const request = analyzeCapabilityRequest(question, false, false, { cloudstatus: prior });
		const result = retrieveCapabilities(request, candidates);
		const choices = result.clauses.flatMap(({ clause }) => {
			const tool = clause.cloudstatus
				? "xcsh_cloudstatus"
				: clause.documentation
					? "xcsh_docs"
					: regionalEdgeMapIntent(clause.text)
						? "xcsh_map"
						: /^calculate\b/i.test(clause.text)
							? "calc"
							: undefined;
			return tool ? [{ id: `native:${tool}`, clause: clause.id, evidence: clause.text }] : [];
		});
		const matched = validateCapabilitySelection(result, JSON.stringify({ operations: choices }));
		const calls = matched.reason === "accepted" ? matched.operations.map(prepareCapabilityNativeCall) : [];
		const prepared = request.clauses.flatMap(clause => (clause.cloudstatus ? [clause.cloudstatus] : []));
		const routes = prepared.map(
			({ intent, topics }): Route =>
				topics ? [intent.operation, intent.query ?? "", topics] : [intent.operation, intent.query ?? ""],
		);
		expect(routes, encounter).toEqual(expected);
		const statusCalls = calls.filter(call => call?.name === "xcsh_cloudstatus");
		expect(
			statusCalls.map(call => [call?.arguments.operation, call?.arguments.query ?? ""]),
			encounter,
		).toEqual(expected.map(([operation, query]) => [operation, query]));
		expect(
			calls.filter(call => call?.name !== "xcsh_cloudstatus").map(call => call?.name.replace(/^xcsh_/, "")),
			encounter,
		).toEqual(adjacent);
	}

	test.each((matrix.cases as [string, ...Turn][]).map(([id, ...turn]) => ({ id, turn })))("$id", ({ id, turn }) => {
		check(turn, id);
	});
	test.each(matrix.conversations as { id: string; turns: Turn[] }[])("$id", ({ id, turns }) => {
		const history: AgentMessage[] = [];
		for (const [index, turn] of turns.entries()) {
			const [question, expected, , succeeded = true] = turn;
			check(turn, `${id} turn ${index + 1}`, recentCloudstatusRequest(history));
			history.push({ role: "user", content: question, timestamp: index });
			for (const [position, [operation, query]] of expected.entries()) {
				const toolCallId = `fixture-${index}-${position}`;
				const toolName = "xcsh_cloudstatus";
				const args = { operation, ...(query && { query }), provider: "f5" };
				history.push(
					{
						...assistantMsg(""),
						content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
					},
					{
						role: "toolResult",
						toolCallId,
						toolName,
						content: [],
						isError: !succeeded,
						timestamp: index,
						details: {
							type: "cloudstatus-briefing",
							operation,
							query,
							...(operation === "history" ? { historySources: ["F5"] } : { briefing: { page: "F5" } }),
						},
					},
				);
			}
		}
	});
});
