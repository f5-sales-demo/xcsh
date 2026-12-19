import { describe, expect, it } from "bun:test";
import { Type } from "@sinclair/typebox";
import { Settings } from "../../src/config/settings";
import { classifyBlindfoldIntent } from "../../src/internal-urls/blindfold-intent";
import {
	buildDiscoverableToolSearchIndex,
	type DiscoverableTool,
	searchDiscoverableTools,
} from "../../src/tools/discoverable-tool-metadata";
import type { ToolSession } from "../../src/tools/index";
import { renderSearchToolBm25Description, SearchToolBm25Tool } from "../../src/tools/search-tool-bm25";

function modelResult(result: Awaited<ReturnType<SearchToolBm25Tool["execute"]>>) {
	const block = result.content.find(part => part.type === "text");
	if (block?.type !== "text") throw new Error("Missing discovery response");
	return JSON.parse(block.text);
}

type DiscoverySession = ToolSession & { getSelected(): string[] };

const discoverableTools: DiscoverableTool[] = [
	{
		name: "github_create_issue",
		label: "GitHub create issue",
		description: "Create a GitHub issue in the selected repository",
		schemaKeys: ["owner", "repo", "title", "body"],
	},
	{
		name: "github_list_pull_requests",
		label: "GitHub list pull requests",
		description: "List pull requests for a repository",
		schemaKeys: ["owner", "repo", "state"],
	},
	{
		name: "slack_post_message",
		label: "Slack post message",
		description: "Post a message to a Slack channel",
		schemaKeys: ["channel", "text"],
	},
];

function createSession(
	tools: DiscoverableTool[] = discoverableTools,
	loadingMode: "eager" | "progressive" = "progressive",
): DiscoverySession {
	const selected: string[] = [];
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "context.loadingMode": loadingMode }),
		getDiscoverableTools: () => tools,
		getDiscoverableToolSearchIndex: () => buildDiscoverableToolSearchIndex(tools),
		getActiveTools: () => [...selected],
		getToolDefinition: name => {
			const tool = tools.find(tool => tool.name === name);
			return tool && { ...tool, parameters: Type.Object({}), execute: async () => ({ content: [] }) };
		},
		activateDiscoveredTools: async names => {
			for (const name of names) {
				if (!selected.includes(name)) selected.push(name);
			}
			return names;
		},
		getSelected: () => [...selected],
	} as DiscoverySession;
}

describe("generic progressive tool discovery", () => {
	it("selects only an exact registered name and skips it after activation", async () => {
		const tools: DiscoverableTool[] = [
			{ name: "sf_query", label: "Salesforce query", description: "query ".repeat(2000), schemaKeys: ["query"] },
			{ name: "sf_help", label: "Salesforce help", description: "sf_query ".repeat(100), schemaKeys: ["command"] },
		];
		const index = buildDiscoverableToolSearchIndex(tools);
		expect(searchDiscoverableTools(index, " SF_QUERY ", 12).map(match => match.tool.name)).toEqual(["sf_query"]);
		const tool = new SearchToolBm25Tool(createSession(tools));
		const result = await tool.execute("named", { query: "sf_query", limit: 12 });
		expect(modelResult(result)).toEqual({
			query: "sf_query",
			activated_tools: ["sf_query"],
			match_count: 1,
			total_tools: 2,
			outcome: "activated",
			matches: [{ name: "sf_query", match_kind: "exact_name", activated: true }],
			already_active_tools: [],
		});
		const repeated = await tool.execute("repeated", { query: "SF_QUERY", limit: 12 });
		expect(repeated.details?.tools).toEqual([]);
		expect(repeated.details?.activated_tools).toEqual([]);
		expect(repeated.details?.active_selected_tools).toEqual(["sf_query"]);
		expect(repeated.tools).toEqual([]);
		expect(repeated.isWarning).toBeUndefined();
		expect(modelResult(repeated)).toEqual({
			query: "SF_QUERY",
			activated_tools: [],
			match_count: 0,
			total_tools: 2,
			outcome: "already_active",
			matches: [],
			already_active_tools: ["sf_query"],
		});
	});

	it("does not substitute another tool for an ineligible registered name or a Blindfold alias", () => {
		const index = buildDiscoverableToolSearchIndex([
			{ name: "sf_help", label: "Query help", description: "Use sf_query or protected PEM", schemaKeys: [] },
		]);
		expect(searchDiscoverableTools(index, "sf_query", 12, [], name => name === "sf_query")).toEqual([]);
		expect(searchDiscoverableTools(index, "protected PEM", 12)).toEqual([]);
	});

	it("leaves explicit Blindfold discovery queries to the user", () => {
		expect(classifyBlindfoldIntent("Use search_tool_bm25 once with query BYOC.", false)).toBe(false);
		expect(classifyBlindfoldIntent("Call `search_tool_bm25` for private-key encryption.", true)).toBe(false);
		expect(classifyBlindfoldIntent("Explain BYOC.", false)).toBe(true);
	});
	it("classifies an alias without offering its executable schema on a repeat", async () => {
		const session = createSession([
			{ name: "xcsh_blindfold", label: "Blindfold", description: "Protect private keys", schemaKeys: [] },
		]);
		const tool = new SearchToolBm25Tool(session);
		const first = await tool.execute("byoc", { query: "BYOC" });
		expect(modelResult(first).matches).toEqual([{ name: "xcsh_blindfold", match_kind: "alias", activated: true }]);
		const repeated = await tool.execute("alias-repeat", { query: "private-key encryption" });
		expect(modelResult(repeated)).toMatchObject({
			outcome: "already_active",
			already_active_tools: ["xcsh_blindfold"],
		});
		expect(repeated.tools).toEqual([]);
	});

	it("does not expose an active tool absent from the eligible index", async () => {
		const session = createSession([]);
		session.getActiveTools = () => ["restricted_tool"];
		const result = await new SearchToolBm25Tool(session).execute("excluded", { query: "restricted_tool" });
		expect(modelResult(result)).toMatchObject({ outcome: "no_match", matches: [], already_active_tools: [] });
	});

	it("reports failed activations alongside successful ranked matches and their schemas", async () => {
		const session = createSession();
		const activate = session.activateDiscoveredTools!;
		session.activateDiscoveredTools = names => activate(names.slice(1));
		const result = await new SearchToolBm25Tool(session).execute("partial", { query: "github", limit: 2 });
		expect(modelResult(result)).toMatchObject({
			outcome: "activation_incomplete",
			match_count: 2,
			activated_tools: ["github_list_pull_requests"],
			matches: [
				{ name: "github_create_issue", match_kind: "relevance", activated: false },
				{ name: "github_list_pull_requests", match_kind: "relevance", activated: true },
			],
		});
		expect(result.tools?.map(tool => tool.name)).toEqual(["github_list_pull_requests"]);
		expect(result.isWarning).toBe(true);
	});

	it("reports a rejected activation as incomplete", async () => {
		const session = createSession();
		session.activateDiscoveredTools = async () => {
			throw new Error("Selection changed");
		};
		const result = await new SearchToolBm25Tool(session).execute("rejected", { query: "github_create_issue" });
		expect(modelResult(result)).toMatchObject({
			outcome: "activation_incomplete",
			activated_tools: [],
			matches: [{ name: "github_create_issue", match_kind: "exact_name", activated: false }],
		});
		expect(result.tools).toEqual([]);
	});

	it("returns trusted activated schemas for client-executed tool search", async () => {
		const session = createSession();
		const result = await new SearchToolBm25Tool(session).execute("search", { query: "github issue", limit: 1 });
		expect(result.tools).toMatchObject([
			{ name: "github_create_issue", parameters: { type: "object", properties: {} } },
		]);
	});
	it("ignores duplicate terms and filler words in eligibility and scoring", () => {
		const index = buildDiscoverableToolSearchIndex(discoverableTools);
		const matches = searchDiscoverableTools(index, "github issue", 12);
		expect(matches.map(result => result.tool.name)).toEqual(["github_create_issue"]);
		expect(searchDiscoverableTools(index, "Which tool can you use to please github github issue issue", 12)).toEqual(
			matches,
		);
		expect(searchDiscoverableTools(index, "what tools can you use", 12)).toEqual([]);
		expect(Object.keys(discoverableTools[0]!).sort()).toEqual(["description", "label", "name", "schemaKeys"]);
	});

	it("requires metadata coverage and a name, label, or adjacent description match", () => {
		const index = buildDiscoverableToolSearchIndex([
			{
				name: "schema_only",
				label: "Schema",
				description: "Unrelated",
				schemaKeys: ["render", "mermaid", "diagram"],
			},
			{
				name: "scattered",
				label: "Scattered",
				description: "Render the Mermaid source as a diagram",
				schemaKeys: [],
			},
			{ name: "diagram", label: "Diagram", description: "Sketch", schemaKeys: ["render", "mermaid"] },
			{ name: "format_graph", label: "Format graph", description: "Format a Mermaid diagram", schemaKeys: [] },
			{
				name: "render_mermaid",
				label: "RenderMermaid",
				description: "Convert Mermaid source to an ASCII diagram",
				schemaKeys: [],
			},
		]);
		expect(searchDiscoverableTools(index, "render mermaid diagram", 12).map(match => match.tool.name)).toEqual([
			"render_mermaid",
			"format_graph",
		]);
	});

	it("ranks by coverage, name and label coverage, BM25, and canonical name in order", () => {
		const index = buildDiscoverableToolSearchIndex([
			{ name: "fewer", label: "Render Mermaid", description: "", schemaKeys: ["diagram"] },
			{ name: "description", label: "Description", description: "Render Mermaid diagram", schemaKeys: [] },
			{ name: "z_named", label: "Render Mermaid", description: "Diagram", schemaKeys: [] },
			{ name: "a_named", label: "Render Mermaid", description: "Diagram", schemaKeys: [] },
			{ name: "schema_bonus", label: "Render Mermaid", description: "Diagram", schemaKeys: ["diagram"] },
		]);
		expect(searchDiscoverableTools(index, "render mermaid diagram", 12).map(match => match.tool.name)).toEqual([
			"schema_bonus",
			"a_named",
			"z_named",
			"description",
			"fewer",
		]);
	});

	it("advertises only generic deferred tool metadata", () => {
		const description = renderSearchToolBm25Description(discoverableTools);
		expect(description).toContain("Total discoverable tools loaded: 3.");
		expect(description).toContain("schema_keys");
		expect(description).toContain("activated_tools");
		expect(description).not.toContain("server");
	});

	it("keeps discovery guidance compact while preserving the tool contract", () => {
		const description = renderSearchToolBm25Description(discoverableTools);
		expect(description.length).toBeLessThanOrEqual(1_000);
		for (const contract of ["query", "limit", "schema_keys", "activated_tools", "match_count", "total_tools"]) {
			expect(description).toContain(contract);
		}
		expect(description).toContain("before the next model call");
		expect(description).toContain("Search only deferred tool metadata");
		expect(description).toContain("Use repository search for code and files.");
	});

	it("is available only for progressive sessions with activation support", () => {
		expect(SearchToolBm25Tool.createIf(createSession())).toBeInstanceOf(SearchToolBm25Tool);
		expect(SearchToolBm25Tool.createIf(createSession(discoverableTools, "eager"))).toBeNull();
	});

	it("activates ranked tools additively and skips already-active matches", async () => {
		const session = createSession();
		const tool = new SearchToolBm25Tool(session);
		const first = await tool.execute("call-1", { query: "github issue", limit: 1 });
		expect(first.details?.activated_tools).toEqual(["github_create_issue"]);
		expect(session.getSelected()).toEqual(["github_create_issue"]);
		const second = await tool.execute("call-2", { query: "github", limit: 1 });
		expect(modelResult(second)).toMatchObject({
			outcome: "activated",
			match_count: 1,
			activated_tools: ["github_list_pull_requests"],
			already_active_tools: ["github_create_issue"],
			matches: [{ name: "github_list_pull_requests", match_kind: "relevance", activated: true }],
		});
		expect(second.details?.active_selected_tools).toEqual(["github_create_issue", "github_list_pull_requests"]);
	});

	it("fails closed for invalid queries and warns when no tool matches", async () => {
		const tool = new SearchToolBm25Tool(createSession());
		await expect(tool.execute("empty", { query: "   " })).rejects.toThrow("Query is required");
		await expect(tool.execute("limit", { query: "github", limit: 0 as never })).rejects.toThrow(
			"Limit must be a positive integer",
		);
		const missing = await tool.execute("missing", { query: "quantumflux" });
		expect(missing.details?.tools).toEqual([]);
		expect(modelResult(missing)).toEqual({
			query: "quantumflux",
			activated_tools: [],
			match_count: 0,
			total_tools: 3,
			outcome: "no_match",
			matches: [],
			already_active_tools: [],
			message: "No matching tools. You can retry with a more specific capability or tool name.",
		});
		expect(missing.isWarning).toBe(true);
	});

	it("leaves active tools in place and adds no schemas for weak matches at limit 12", async () => {
		const session = createSession([
			...discoverableTools,
			{
				name: "reshape_data",
				label: "Reshape data",
				description: "Reshape structured responses",
				schemaKeys: ["json", "filtering", "jq", "query", "artifact"],
			},
		]);
		await session.activateDiscoveredTools!(["github_create_issue"]);
		const result = await new SearchToolBm25Tool(session).execute("weak", {
			query: "JSON data filtering jq query tool reshape structured responses artifact",
			limit: 12,
		});
		expect(result.details).toMatchObject({
			activated_tools: [],
			active_selected_tools: ["github_create_issue"],
			tools: [],
		});
		expect(result.tools).toEqual([]);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("retry with a more specific capability or tool name"),
		});
		expect(result.isWarning).toBe(true);
	});
});
