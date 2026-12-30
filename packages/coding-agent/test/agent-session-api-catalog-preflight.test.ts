import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Agent, type AgentMessage, type AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type AssistantMessage, getBundledModel, type Message } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { Type } from "@sinclair/typebox";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { ApiCatalogPreflightIntent, ApiCatalogPreflightResult } from "../src/internal-urls/api-catalog-preflight";
import { parseInternalUrl } from "../src/internal-urls/parse";
import { InternalDocsProtocolHandler } from "../src/internal-urls/xcsh-protocol";
import { formatDocs, retrieveDocs } from "../src/services/docs";
import { ContextService } from "../src/services/xcsh-context";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { authenticatedFixtureContext } from "./context-fixture";

class MockAssistantStream extends AssistantMessageEventStream {}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

const result: ApiCatalogPreflightResult = {
	resource: "http_loadbalancer",
	domain: "virtual",
	queries: ["http load balancer"],
	catalogVersion: "6.0.2",
	searchUrls: ["xcsh://api-catalog/?search=http%20load%20balancer"],
	ranked: [
		{
			rank: 1,
			category: "http-loadbalancers",
			resource: "http_loadbalancer",
			domain: "virtual",
			catalogUrl: "xcsh://api-catalog/http-loadbalancers",
			resourceUrl: "xcsh://api-catalog/?resource=http_loadbalancer&compact=true",
			specUrl: "xcsh://api-spec/virtual?resource=http_loadbalancer",
		},
	],
	durationMs: 1.25,
};

describe("AgentSession API catalog preflight", () => {
	let auth: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		auth = await AuthStorage.create(":memory:");
		auth.setRuntimeApiKey("anthropic", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		auth.close();
	});

	function createSession(
		preflight: (
			prompt: string,
			options: { toolsEnabled: boolean; previousResource?: ApiCatalogPreflightIntent },
		) => Promise<ApiCatalogPreflightResult | null>,
		onMessages?: (messages: Message[]) => void,
		xcshApi?: AgentTool,
		tlsAudit?: AgentTool,
		withSchemaDocs = false,
	) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("fixture model unavailable");
		const handler = withSchemaDocs ? new InternalDocsProtocolHandler() : undefined;
		const resolve = (uri: string) => handler!.resolve(parseInternalUrl(uri));
		const read: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read",
			parameters: Type.Object({ path: Type.String() }),
			execute: async (_id, args) => ({
				content: [
					{
						type: "text" as const,
						text: handler ? (await resolve((args as { path: string }).path)).content : "ok",
					},
				],
			}),
		};
		const docs: AgentTool = {
			name: "xcsh_docs",
			label: "Documentation",
			description: "Read bundled documentation.",
			parameters: Type.Object({ query: Type.String() }),
			async execute(_id, args) {
				const result = await retrieveDocs(args as { query: string }, { fetchEnabled: false, resolve });
				return { content: [{ type: "text", text: formatDocs(result) }], details: result };
			},
		};
		const tools = [read, ...(handler ? [docs] : []), ...(xcshApi ? [xcshApi] : []), ...(tlsAudit ? [tlsAudit] : [])];
		const agent = new Agent({
			getApiKey: () => "test-key",
			getToolChoice: () => session?.nextToolChoice(),
			getPreparedToolCall: () => session?.toolChoiceQueue.peekPreparedToolCall(),
			initialState: { model, systemPrompt: "Test", tools, messages: [] },
			convertToLlm,
			streamFn: (_model, context) => {
				onMessages?.([...context.messages]);
				const stream = new MockAssistantStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: assistant("") });
					const user = context.messages.findLastIndex(message => message.role === "user");
					const turn = context.messages.slice(user + 1);
					const requests = withSchemaDocs ? turn : context.messages;
					const needsConfiguration =
						xcshApi &&
						!requests.some(
							message => message.role === "toolResult" && (!withSchemaDocs || message.toolName === "xcsh_api"),
						);
					const seconds = turn.some(
						message =>
							message.role === "toolResult" &&
							/spec\.interval[\s\S]+seconds/i.test(JSON.stringify(message.content)),
					);
					const response = assistant(seconds ? "The interval is measured in seconds." : "done");
					const input = context.messages[user];
					const question =
						input?.role === "user"
							? typeof input.content === "string"
								? input.content
								: input.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n")
							: "";
					if (
						withSchemaDocs &&
						!turn.some(message => message.role === "toolResult" && message.toolName === "xcsh_docs") &&
						question.includes("Separately,")
					) {
						response.content.push({
							type: "toolCall",
							id: "xcsh-docs-read",
							name: "xcsh_docs",
							arguments: { query: question.split(" Separately,")[0]! },
						});
					}
					if (needsConfiguration) {
						response.content.push({
							type: "toolCall",
							id: `xcsh-config-read-${input?.timestamp}`,
							name: xcshApi.name,
							arguments: { path: "/api/config/namespaces/example/http_loadbalancers/example-lb" },
						});
					}
					response.stopReason = response.content.some(part => part.type === "toolCall") ? "toolUse" : "stop";
					stream.push({ type: "done", reason: response.stopReason, message: response });
				});
				return stream;
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			...(xcshApi && {
				"xcsh.contextAuthority": "context",
				"bash.environment": {
					XCSH_API_URL: "https://fixture.example.test",
					XCSH_API_TOKEN: "synthetic",
					XCSH_CONTEXT_NAME: "fixture",
					XCSH_TENANT: "fixture",
					XCSH_NAMESPACE: tlsAudit ? "same-name" : "example",
				},
			}),
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			contextService: xcshApi ? authenticatedFixtureContext(settings) : undefined,
			modelRegistry: new ModelRegistry(auth),
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			apiCatalogPreflight: async (prompt, options) => preflight(prompt, options),
		});
		return session;
	}

	it("injects api-catalog-preflight before the user prompt and first model inference", async () => {
		let providerMessages: Message[] = [];
		const current = createSession(
			async () => result,
			messages => {
				providerMessages = messages;
			},
		);
		await current.prompt("What is the F5 XC HTTP-LB route limit?");

		const transcript = current.messages as AgentMessage[];
		const preflightIndex = transcript.findIndex(
			message => message.role === "custom" && message.customType === "api-catalog-preflight",
		);
		const userIndex = transcript.findIndex(message => message.role === "user");
		expect(preflightIndex).toBeGreaterThanOrEqual(0);
		expect(preflightIndex).toBeLessThan(userIndex);
		expect(
			providerMessages.some(message => JSON.stringify(message).includes("xcsh://api-catalog/http-loadbalancers")),
		).toBe(true);
	});

	it("executes the primary XC API tool for the reported configuration prompt", async () => {
		const calls: unknown[] = [];
		const xcshApi: AgentTool = {
			name: "xcsh_api",
			label: "XC API",
			description: "Read XC configuration.",
			parameters: Type.Object({ path: Type.String() }),
			async execute(_id, args) {
				calls.push(args);
				return { content: [{ type: "text", text: "Fixture load balancer listener uses HTTPS." }] };
			},
		};
		const current = createSession(async () => null, undefined, xcshApi);
		await current.prompt("show me the load balancer configurations");

		expect(calls).toEqual([{ path: "/api/config/namespaces/example/http_loadbalancers/example-lb" }]);
		expect(current.messages.some(message => message.role === "toolResult" && message.toolName === "xcsh_api")).toBe(
			true,
		);
		expect(
			current.messages.some(message => message.role === "custom" && message.customType === "f5-xc-ai-assistant"),
		).toBe(false);
	});

	it("keeps both released schema prompts off the tenant and preserves a separate explicit GET", async () => {
		const calls: unknown[] = [];
		const xcshApi: AgentTool = {
			name: "xcsh_api",
			label: "XC API",
			description: "Read XC configuration.",
			parameters: Type.Object({ path: Type.String() }),
			async execute(_id, args) {
				calls.push(args);
				return { content: [{ type: "text", text: "Fixture load balancer." }] };
			},
		};
		const current = createSession(async () => null, undefined, xcshApi, undefined, true);
		const schemaPrompts = [
			[
				"What does the interval field in the F5 XC healthcheck schema control? Use product documentation and state the unit. Do not query the live tenant.",
				"xcsh_docs",
			],
			[
				"Use the read tool to open xcsh://api-spec/?resource=healthcheck&field=spec.interval. Explain the configured interval and its unit using that schema. Do not query a tenant.",
				"read",
			],
		] as const;
		for (const [request, tool] of schemaPrompts) {
			const start = current.messages.length;
			await current.prompt(request);
			expect(calls).toHaveLength(0);
			const turn = current.messages.slice(start);
			const evidence = turn.find(message => message.role === "toolResult" && message.toolName === tool);
			expect(JSON.stringify(evidence)).toMatch(/spec\.interval[\s\S]+seconds/i);
			expect(JSON.stringify(turn.at(-1))).toContain("The interval is measured in seconds.");
		}
		const path = "/api/config/namespaces/example/http_loadbalancers/example-lb";
		await current.prompt(`Use xcsh_api to GET ${path}.`);
		expect(calls).toEqual([{ path }]);

		const start = current.messages.length;
		await current.prompt(
			`What does the interval field in the F5 XC healthcheck schema control? Separately, use xcsh_api to GET ${path}.`,
		);
		expect(calls).toEqual([{ path }, { path }]);
		const mixed = current.messages.slice(start);
		expect(mixed.some(message => message.role === "toolResult" && message.toolName === "xcsh_docs")).toBe(true);
		expect(JSON.stringify(mixed.at(-1))).toContain("The interval is measured in seconds.");
	});

	it("binds inventory and the named PQC follow-up before API catalog discovery", async () => {
		const calls: { name: string; args: unknown }[] = [];
		const tool = (name: string): AgentTool => ({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			async execute(_id, args) {
				calls.push({ name, args });
				return { content: [{ type: "text", text: "Fixture evidence." }] };
			},
		});
		const current = createSession(
			async () => {
				throw new Error("Typed audit must not depend on catalog discovery");
			},
			undefined,
			tool("xcsh_api"),
			tool("tls_audit"),
		);
		await current.prompt("List the load balancers");
		await current.prompt("Is the load balancer `same-name` PQC compliant?");
		expect(calls).toEqual([
			{
				name: "xcsh_api",
				args: {
					method: "GET",
					fresh: true,
					paths: [
						"/api/config/namespaces/same-name/http_loadbalancers",
						"/api/config/namespaces/same-name/tcp_loadbalancers",
					],
				},
			},
			{ name: "tls_audit", args: { loadBalancer: "same-name", namespace: "same-name", verifyListener: true } },
		]);
	});

	it("requires per-turn human delegation after an Assistant answer", async () => {
		let modelTurns = 0;
		const current = createSession(
			async () => null,
			() => modelTurns++,
		);
		const requests: Array<{ current_query: string; namespace: string }> = [];
		const context = {
			getStatus: () => ({
				activeContextName: "example",

				activeContextUrl: "https://fixture.example.test",
				activeContextTenant: "example",
				activeContextNamespace: "example",
				activationGeneration: 1,
				contextRevision: 1,
			}),
			getActiveApiClient: () => ({
				postJsonOnce: async (_path: string, body: (typeof requests)[number]) => {
					requests.push(body);
					return { status: 200, body: { generic_response: { summary: "The fixture request was blocked." } } };
				},
			}),
		};
		const descriptor = Object.getOwnPropertyDescriptor(Settings, "instance")!;
		Object.defineProperty(Settings, "instance", { ...descriptor, get: () => current.settings });
		const contextStub = spyOn(ContextService, "getOrInit").mockResolvedValue(context as unknown as ContextService);
		try {
			const first = "Explain security event 00000000-0000-4000-8000-000000000001.";
			await current.prompt(`Ask the F5 XC AI Assistant: ${first}`);
			expect(requests).toEqual([{ current_query: first, namespace: "example" }]);

			await current.prompt("Why was it blocked?");
			expect(modelTurns).toBe(1);
			expect(requests).toHaveLength(1);

			const followUp = "Ask the AI Assistant why it was blocked.";
			await current.prompt(followUp);
			expect(modelTurns).toBe(1);
			expect(requests).toHaveLength(2);
			expect(requests[1]?.current_query).toContain(`Previous question: ${first}`);
			expect(requests[1]?.current_query).toContain("Current question: why it was blocked.");

			for (const prompt of [
				'Find the WAF request in the example "Find a blocked request and ask the AI Assistant why it was blocked."',
				"Do not find a blocked request and ask the AI Assistant why it was blocked.",
			]) {
				await current.prompt(prompt);
				expect(requests).toHaveLength(2);
			}
			await current.prompt(followUp, { synthetic: true });
			await current.prompt(followUp, { attribution: "agent" });
			expect(requests).toHaveLength(2);
			expect(modelTurns).toBe(5);
		} finally {
			contextStub.mockRestore();
			Object.defineProperty(Settings, "instance", descriptor);
		}
	});

	it("does not start model inference when classified preflight fails", async () => {
		let inferenceCalls = 0;
		const current = createSession(
			async () => {
				throw new Error("Local API catalog discovery failed: corrupt index");
			},
			() => {
				inferenceCalls++;
			},
		);
		await expect(current.prompt("What is the F5 XC HTTP-LB route limit?")).rejects.toThrow(
			"Local API catalog discovery failed: corrupt index",
		);
		expect(inferenceCalls).toBe(0);
	});

	it("offers only the immediately preceding recognized resource to the next turn", async () => {
		const observed: Array<string | undefined> = [];
		const current = createSession(async (prompt, options) => {
			observed.push(options.previousResource?.resource);
			return prompt.startsWith("First") ? result : null;
		});

		await current.prompt("First, inspect the F5 XC HTTP load balancer schema.");
		await current.prompt("Now discuss something unrelated.");
		await current.prompt("What is its maximum?");

		expect(observed).toEqual([undefined, "http_loadbalancer", undefined]);
	});

	it("clears the immediately preceding resource when a new session starts", async () => {
		const observed: Array<string | undefined> = [];
		const current = createSession(async (prompt, options) => {
			observed.push(options.previousResource?.resource);
			return prompt.startsWith("First") ? result : null;
		});

		await current.prompt("First, inspect the F5 XC HTTP load balancer schema.");
		expect(await current.newSession()).toBe(true);
		await current.prompt("What is its maximum?");

		expect(observed).toEqual([undefined, undefined]);
	});
});
