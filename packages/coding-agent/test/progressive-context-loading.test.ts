import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type AssistantMessage, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { Snowflake } from "@f5-sales-demo/pi-utils";
import { Type } from "@sinclair/typebox";
import { Settings } from "../src/config/settings";
import type { ExtensionFactory } from "../src/extensibility/extensions";
import { createAgentSession } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { buildSystemPrompt, prepareSystemPromptInputs, renderSystemPrompt } from "../src/system-prompt";

const extension: ExtensionFactory = pi => {
	pi.registerTool({
		name: "deferred_weather",
		label: "Weather",
		description: "Calculate a weather comfort index",
		deferrable: true,
		parameters: Type.Object({ temperature: Type.Number() }),
		async execute() {
			return { content: [{ type: "text", text: "ok" }] };
		},
	});
};

describe("progressive context loading", () => {
	const tempDirs: string[] = [];
	const authStorages: AuthStorage[] = [];

	it("uses progressive loading by default", () => {
		expect(Settings.isolated().get("context.loadingMode")).toBe("progressive");
	});

	afterEach(() => {
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		for (const tempDir of tempDirs.splice(0)) fs.rmSync(tempDir, { recursive: true, force: true });
	});

	async function create(
		mode: "eager" | "progressive",
		manager = SessionManager.inMemory(),
		toolNames?: string[],
		settings = Settings.isolated({ "context.loadingMode": mode }),
	) {
		const tempDir = path.join(os.tmpdir(), `xcsh-progressive-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		return await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: manager,
			settings,
			model: {
				...getBundledModel("openai", "gpt-4o-mini"),
				experimentalSupportedTools: ["request_user_input_async"],
			},
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames,
		});
	}

	async function createEagerProviderSession(model: Model, toolNames?: string[]) {
		const tempDir = path.join(os.tmpdir(), `xcsh-eager-provider-tools-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		const authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "anthropic-api-key");
		authStorage.setRuntimeApiKey("openai", "openai-api-key");
		return await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "context.loadingMode": "eager" }),
			model,
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames,
		});
	}

	it("starts progressive sessions with the core set and defers optional tools", async () => {
		const { session } = await create("progressive");
		try {
			const active = session.getActiveToolNames();
			expect(active).toEqual(
				expect.arrayContaining([
					"read",
					"grep",
					"find",
					"bash",
					"edit",
					"write",
					"search_tool_bm25",
					"request_user_input_async",
				]),
			);
			expect(active).not.toContain("calc");
			expect(active).not.toContain("task");
			expect(active).not.toContain("debug");
			expect(active).not.toContain("deferred_weather");
			expect(session.getDiscoverableTools().map(tool => tool.name)).toContain("deferred_weather");
		} finally {
			await session.dispose();
		}
	});

	it("discovers and activates deferred built-ins and extensions through one index", async () => {
		const { session } = await create("progressive");
		try {
			const matches = session.searchDiscoverableTools("weather comfort", 3);
			expect(matches[0]?.tool.name).toBe("deferred_weather");
			await session.activateDiscoveredTools(["deferred_weather"]);
			expect(session.getActiveToolNames()).toContain("deferred_weather");
			expect(session.getActiveToolNames()).toContain("resolve");
			expect(session.getActiveToolNames()).toContain("request_user_input_async");
			await session.refreshExtensionTools();
			expect(session.getActiveToolNames()).toContain("request_user_input_async");
		} finally {
			await session.dispose();
		}
	});

	it("renders environment fields and a compact navigable plugin catalog", async () => {
		const options = {
			cwd: os.tmpdir(),
			contextFiles: [],
			tools: new Map(),
			toolNames: [],
			skills: [],
			startFolder: { kind: "plain" as const },
		};
		const prepared = await prepareSystemPromptInputs(options, {
			loadPluginSummaries: async () => ({
				summaries: [{ id: "synthetic", name: "Synthetic plugin", description: "Deferred plugin description" }],
				cacheStatus: "completed",
			}),
		});
		const rendered = renderSystemPrompt(prepared, options);
		expect(rendered).not.toContain("[object Object]");
		expect(rendered).toContain("xcsh://plugin/");
	});

	it("uses the progressive prompt when the builder loading mode is omitted", async () => {
		const options = {
			cwd: os.tmpdir(),
			contextFiles: [],
			tools: new Map(),
			toolNames: [],
			skills: [],
			startFolder: { kind: "plain" as const },
		};
		expect(await buildSystemPrompt(options)).toBe(
			await buildSystemPrompt({ ...options, loadingMode: "progressive" }),
		);
	});

	it("does not activate dormant extension tools on refresh", async () => {
		const { session } = await create("progressive");
		try {
			await session.refreshExtensionTools();
			expect(session.getActiveToolNames()).not.toContain("deferred_weather");
			expect(session.searchDiscoverableTools("weather", 1)[0]?.tool.name).toBe("deferred_weather");
		} finally {
			await session.dispose();
		}
	});

	it("refreshes RPC discovery while preserving activation and removing disappeared selections", async () => {
		const { session } = await create("progressive");
		const tool = {
			name: "host_weather",
			label: "Weather",
			description: "RPC weather forecast",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const fallback = { ...tool, name: "host_forecast", label: "Forecast" };
		try {
			session.getDiscoverableToolSearchIndex();
			await session.refreshRpcHostTools([tool, fallback]);
			expect(session.getActiveToolNames()).not.toContain(tool.name);
			expect(session.searchDiscoverableTools("RPC weather", 1)[0]?.tool.name).toBe(tool.name);
			await session.activateDiscoveredTools([tool.name]);
			expect(session.searchDiscoverableTools("RPC weather", 1)[0]?.tool.name).toBe(fallback.name);
			expect(session.searchDiscoverableTools("HOST_WEATHER", 12)).toEqual([]);
			await session.refreshRpcHostTools([{ ...tool, description: "RPC snow forecast" }]);
			expect(session.getActiveToolNames()).toContain(tool.name);
			await session.refreshRpcHostTools([]);
			expect(session.getActiveToolNames()).not.toContain(tool.name);
			expect(session.getDiscoverableTools().map(t => t.name)).not.toContain(tool.name);
			expect(session.sessionManager.buildSessionContext().selectedToolNames).not.toContain(tool.name);
		} finally {
			await session.dispose();
		}
	});

	it("keeps the model's tools after an empty search and supplies the relevant schema on continuation", async () => {
		const { session } = await create("progressive");
		try {
			const queries = [
				"JSON data filtering jq query tool reshape structured responses artifact",
				"render mermaid diagram",
			];
			const requests: Array<{ names: string[]; result: unknown; schema: unknown }> = [];
			session.modelRegistry.authStorage.setRuntimeApiKey("openai", "synthetic-key");
			session.agent.streamFn = (model, context) => {
				const query = queries[requests.length];
				const result = context.messages.findLast(message => message.role === "toolResult");
				const tools = context.tools ?? [];
				requests.push({
					names: tools.map(tool => tool.name),
					result,
					schema: tools.find(tool => tool.name === "render_mermaid")?.parameters,
				});
				const message: AssistantMessage = {
					role: "assistant",
					content: query
						? [
								{
									type: "toolCall",
									id: `discovery-${requests.length}`,
									name: "search_tool_bm25",
									toolSearch: true,
									arguments: { query, limit: 12 },
								},
							]
						: [{ type: "text", text: "Finished" }],
					stopReason: query ? "toolUse" : "stop",
					model: model.id,
					provider: model.provider,
					api: model.api,
					timestamp: Date.now(),
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "done", reason: query ? "toolUse" : "stop", message });
				return stream;
			};
			await session.prompt("Run the discovery fixture");
			expect(requests).toHaveLength(3);
			expect(requests[0]?.names).not.toContain("render_mermaid");
			expect(requests[1]?.names).toEqual(requests[0]?.names);
			expect(requests[1]?.result).toMatchObject({ toolName: "search_tool_bm25", tools: [] });
			expect(requests[2]?.schema).toMatchObject({
				type: "object",
				properties: { mermaid: { type: "string" } },
				required: expect.arrayContaining(["mermaid"]),
			});
			expect(requests[2]?.result).toMatchObject({
				toolName: "search_tool_bm25",
				tools: expect.arrayContaining([
					expect.objectContaining({
						name: "render_mermaid",
						parameters: session.getToolByName("render_mermaid")?.parameters,
					}),
				]),
			});
		} finally {
			await session.dispose();
		}
	});

	it.each([
		{
			query: "calc",
			prompt:
				"Call search_tool_bm25 with the exact deferred tool name calc and a limit of 1. Report its activation outcome without using calc or contacting an endpoint.",
			outcome: "activated",
		},
		{
			query: "tls_audit",
			prompt:
				"Use the deferred tool search to find the exact tool name tls_audit. Tell me the reported activation outcome. Do not run the audit or contact an endpoint.",
			outcome: "already_active",
		},
	])(
		"honors explicit tool discovery for $query before prepared XC reads",
		async ({ query, prompt, outcome }) => {
			const { session } = await create("progressive");
			try {
				const nativeReads = ["xcsh_tenant_quotas", "xcsh_api", "tls_audit"].map(name =>
					spyOn(session.agent.state.tools.find(tool => tool.name === name)!, "execute").mockResolvedValue({
						content: [{ type: "text", text: "Synthetic XC read" }],
					}),
				);
				const requests: Array<{ tools: { name: string; parameters: unknown }[]; result: unknown }> = [];
				session.modelRegistry.authStorage.setRuntimeApiKey("openai", "synthetic-key");
				session.agent.streamFn = (model, context) => {
					const tools = context.tools ?? [];
					const search = requests.length === 0 && tools.some(tool => tool.name === "search_tool_bm25");
					const stopReason = search ? "toolUse" : "stop";
					requests.push({
						tools: tools.map(({ name, parameters }) => ({ name, parameters })),
						result: context.messages.findLast(message => message.role === "toolResult"),
					});
					const message: AssistantMessage = {
						role: "assistant",
						content: search
							? [
									{
										type: "toolCall",
										id: "call_discovery",
										name: "search_tool_bm25",
										arguments: { query, limit: 1 },
									},
								]
							: [{ type: "text", text: "Finished" }],
						stopReason,
						model: model.id,
						provider: model.provider,
						api: model.api,
						timestamp: Date.now(),
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
					const stream = new AssistantMessageEventStream();
					stream.push({ type: "done", reason: stopReason, message });
					return stream;
				};

				await session.prompt(prompt);

				for (const read of nativeReads) expect(read).not.toHaveBeenCalled();
				expect(requests).toHaveLength(2);
				expect(requests[0]?.tools.map(tool => tool.name)).toContain("search_tool_bm25");
				expect(requests[0]?.tools.map(tool => tool.name)).not.toContain("calc");
				expect(requests[1]?.result).toMatchObject({ toolName: "search_tool_bm25", details: { outcome } });
				if (outcome === "activated") {
					const calc = requests[1]?.tools.find(tool => tool.name === "calc");
					expect(calc?.parameters).toMatchObject({
						type: "object",
						properties: { calculations: { type: "array" } },
						required: expect.arrayContaining(["calculations"]),
					});
					expect(requests[1]?.result).toMatchObject({ details: { activated_tools: [query] } });
				} else {
					expect(requests[1]?.result).toMatchObject({ details: { already_active_tools: [query] } });
					expect(requests[1]?.result).not.toHaveProperty("tools");
				}

				await session.prompt("Show object quotas.");
				expect(nativeReads[0]).toHaveBeenCalledTimes(1);
			} finally {
				await session.dispose();
			}
		},
		20_000,
	);

	it("keeps restricted and no-tools sessions restricted after registration refresh", async () => {
		for (const scope of [[], ["read"]]) {
			const { session } = await create("progressive", SessionManager.inMemory(), scope);
			try {
				await session.refreshExtensionTools();
				await session.refreshRpcHostTools([
					{
						name: "host_extra",
						label: "Extra",
						description: "Extra RPC tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [] }),
					},
				]);
				expect(session.getActiveToolNames()).toEqual(scope);
				expect(session.getDiscoverableTools().map(t => t.name)).not.toContain("deferred_weather");
				expect(session.getDiscoverableTools().map(t => t.name)).not.toContain("host_extra");
			} finally {
				await session.dispose();
			}
		}
	});

	it("honors disabled tools through refresh, discovery and activation", async () => {
		const tempDir = path.join(os.tmpdir(), `xcsh-excluded-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [extension],
			excludedToolNames: ["xcsh_blindfold", "deferred_weather"],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		try {
			await session.refreshExtensionTools();
			expect(session.searchDiscoverableTools("xcsh_blindfold", 1)).toHaveLength(0);
			expect(await session.activateDiscoveredTools(["xcsh_blindfold", "deferred_weather"])).toEqual([]);
			expect(session.getActiveToolNames()).not.toContain("deferred_weather");
		} finally {
			await session.dispose();
		}
	});

	it("activates the discovered native schema before the next model call and retains it on model changes", async () => {
		const { session } = await create("progressive");
		try {
			const search = session.getToolByName("search_tool_bm25")!;
			await search.execute("discovery", { query: "xcsh_blindfold", limit: 1 });
			expect(session.agent.state.tools.find(tool => tool.name === "xcsh_blindfold")?.parameters).toBeDefined();
			session.modelRegistry.authStorage.setRuntimeApiKey("openai", "synthetic-key");
			await session.setModel(getBundledModel("openai", "gpt-4o"));
			expect(session.getActiveToolNames()).toContain("xcsh_blindfold");
			expect(session.getActiveToolNames()).not.toContain("deferred_weather");
		} finally {
			await session.dispose();
		}
	});

	it("ranks native Blindfold for custom certificate terminology without loading it", async () => {
		const { session } = await create("progressive");
		try {
			for (const query of [
				"xcsh_blindfold",
				"BYOC",
				"bring your own certificate",
				"custom certificate",
				"protected PEM",
				"PKCS#12",
				"certificate key pair",
				"private-key encryption",
				"certificate rotation",
			]) {
				expect(session.searchDiscoverableTools(query, 1)[0]?.tool.name).toBe("xcsh_blindfold");
			}
			expect(session.getActiveToolNames()).not.toContain("xcsh_blindfold");
			expect(session.systemPrompt).not.toContain("Blindfold");
		} finally {
			await session.dispose();
		}
	});

	it("keeps explicit SDK tool lists authoritative in progressive mode", async () => {
		const { session } = await create("progressive", SessionManager.inMemory(), ["read", "deferred_weather"]);
		try {
			expect(session.getActiveToolNames()).toEqual(["read", "deferred_weather"]);
		} finally {
			await session.dispose();
		}
	});

	it("preserves eager rollback behavior", async () => {
		const { session } = await create("eager");
		try {
			expect(session.getActiveToolNames()).toContain("deferred_weather");
			expect(session.getActiveToolNames()).toContain("task");
		} finally {
			await session.dispose();
		}
	});

	it("honors explicit eager mode with an API key and preserves the mode on model changes", async () => {
		const anthropic = getBundledModel("anthropic", "claude-haiku-4-5");
		const openai = getBundledModel("openai", "gpt-4o-mini");
		const { session } = await createEagerProviderSession(anthropic);
		try {
			for (const model of [anthropic, openai, anthropic]) {
				await session.setModel(model);
				expect(session.getActiveToolNames()).toContain("task");
				expect(session.getActiveToolNames()).toContain("deferred_weather");
				expect(session.getActiveToolNames()).not.toContain("search_tool_bm25");
			}
		} finally {
			await session.dispose();
		}
	});

	it("keeps non-Anthropic eager sessions and explicit Anthropic tool scopes unchanged", async () => {
		const anthropic = getBundledModel("anthropic", "claude-haiku-4-5");
		const openai = getBundledModel("openai", "gpt-4o-mini");
		const eager = await createEagerProviderSession(openai);
		try {
			expect(eager.session.getActiveToolNames()).toContain("task");
			expect(eager.session.getActiveToolNames()).toContain("deferred_weather");
			expect(eager.session.getActiveToolNames()).not.toContain("search_tool_bm25");
		} finally {
			await eager.session.dispose();
		}

		const explicit = await createEagerProviderSession(anthropic, ["read", "deferred_weather"]);
		try {
			expect(explicit.session.getActiveToolNames()).toEqual(["read", "deferred_weather"]);
		} finally {
			await explicit.session.dispose();
		}
	});

	it("keeps generic async questions available without native provider policy", async () => {
		const tempDir = path.join(os.tmpdir(), `xcsh-missing-registry-auth-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		const authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		authStorages.push(authStorage);
		const model = getBundledModel("openai", "gpt-4o-mini");
		const modelRegistry = {
			getAvailable: () => [model],
			getApiKey: async () => "openai-api-key",
			getApiKeyForProvider: async () => "openai-api-key",
			syncExtensionSources: () => {},
			clearSourceRegistrations: () => {},
		};

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry: modelRegistry as never,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "context.loadingMode": "eager" }),
			model,
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			expect(session.getActiveToolNames()).toContain("task");
			expect(session.getActiveToolNames()).toContain("request_user_input_async");
			expect(session.getActiveToolNames()).toContain("deferred_weather");
		} finally {
			await session.dispose();
		}
	});

	it("persists activated deferred tools across resume", async () => {
		const tempDir = path.join(os.tmpdir(), `xcsh-progressive-resume-${Snowflake.next()}`);
		tempDirs.push(tempDir);
		fs.mkdirSync(tempDir, { recursive: true });
		const firstManager = SessionManager.create(tempDir, tempDir);
		const first = await create("progressive", firstManager);
		await first.session.activateDiscoveredTools(["deferred_weather"]);
		expect(first.session.sessionManager.buildSessionContext().selectedToolNames).toContain("deferred_weather");
		await first.session.sessionManager.rewriteEntries();
		const sessionFile = first.session.sessionFile;
		expect(sessionFile).toBeDefined();
		await first.session.dispose();

		const resumedManager = await SessionManager.open(sessionFile!, tempDir);
		expect(resumedManager.buildSessionContext().selectedToolNames).toContain("deferred_weather");
		const resumed = await create("progressive", resumedManager);
		try {
			expect(resumed.session.getActiveToolNames()).toContain("deferred_weather");
			expect(resumed.session.getActiveToolNames()).toContain("request_user_input_async");
			expect(resumed.session.sessionManager.buildSessionContext().hasPersistedToolSelection).toBe(true);
		} finally {
			await resumed.session.dispose();
		}
	});

	it("delivers a real SDK async tool reply to the same session", async () => {
		const { session } = await create("progressive");
		try {
			const delivered = spyOn(session, "deliverAsyncAnswer").mockResolvedValue(undefined);
			const tool = session.agent.state.tools.find(tool => tool.name === "request_user_input_async")!;
			await tool.execute("call", { questions: [{ title: "Which?", options: ["A", "B"] }] });
			const request = session.userInteractions.pending()[0];
			expect(session.userInteractions.respond(request.id, "B")).toBe(true);
			await Bun.sleep(0);
			expect(delivered).toHaveBeenCalledWith("call", '["request_user_input_async","call",0]', "B");
		} finally {
			await session.dispose();
		}
	});

	it("renders a progressive neutral prompt within the static budget", async () => {
		const { session } = await create("progressive");
		try {
			expect(session.systemPrompt).toContain("xcsh://user");
			// Preserve the original neutral-context budget; differential UAT also rejects growth.
			expect(session.systemPrompt.length).toBeLessThanOrEqual(26_000);
			const toolPayloads = session.agent.state.tools.map(tool => ({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
			}));
			const tlsAudit = toolPayloads.find(tool => tool.name === "tls_audit");
			expect(tlsAudit).toBeDefined();
			expect(toolPayloads.some(tool => tool.name === "xc_configuration_guidance")).toBe(false);
			expect(JSON.stringify(tlsAudit).length).toBeLessThanOrEqual(2_300);
			// The TLS/PQC tool adds a bounded schema; retain about 1K aggregate headroom.
			expect(JSON.stringify(toolPayloads).length).toBeLessThanOrEqual(49_000);
		} finally {
			await session.dispose();
		}
	});

	it("keeps an expanded marketplace command out of the native XC guidance route", async () => {
		const { session } = await create("progressive");
		const command = "/docs-tools:review-mdx fixture.mdx";
		const requests: Array<{ question: string | null; input: string }> = [];
		const activeInputs: Array<ReturnType<typeof session.getActiveHumanInput>> = [];
		let heldTurn: { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
		try {
			session.setSlashCommands([
				{
					name: "docs-tools:review-mdx",
					description: "Review MDX files",
					source: "synthetic marketplace fixture",
					content: "Review MDX content for f5-sales-demo. Follow the instructions and report any unmatched scope.",
				},
			]);
			session.modelRegistry.authStorage.setRuntimeApiKey("openai", "synthetic-key");
			session.addBeforeUserInputHook(async () => {});
			session.agent.streamFn = (model, context) => {
				const stream = new AssistantMessageEventStream();
				activeInputs.push(session.getActiveHumanInput());
				requests.push({
					question: session.getActiveHumanQuestion(),
					input: JSON.stringify(context.messages.at(-1)?.content),
				});
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "Reviewed the MDX fixture." }],
					stopReason: "stop",
					model: model.id,
					provider: model.provider,
					api: model.api,
					timestamp: Date.now(),
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
				const complete = () => stream.push({ type: "done", reason: "stop", message });
				const hold = heldTurn;
				heldTurn = undefined;
				if (hold) {
					hold.started.resolve();
					void hold.release.promise.then(complete);
				} else {
					queueMicrotask(complete);
				}
				return stream;
			};

			await session.prompt(command);
			expect(activeInputs[0]).toEqual({ text: command, timestamp: expect.any(Number) });
			expect(activeInputs[0]?.timestamp).toBe(
				session.messages.findLast(message => message.role === "user")?.timestamp,
			);
			expect(
				session.messages.some(
					message => message.role === "toolResult" && message.toolName === "xc_configuration_guidance",
				),
			).toBe(false);
			expect(requests).toEqual([
				{
					question: command,
					input: expect.stringMatching(/Review MDX content.*unmatched scope.*fixture\.mdx/),
				},
			]);

			heldTurn = { started: Promise.withResolvers(), release: Promise.withResolvers() };
			const { started, release } = heldTurn;
			const running = session.prompt("Start a synthetic turn.", { synthetic: true });
			try {
				await Promise.race([started.promise, running]);
				await session.prompt(command, { streamingBehavior: "followUp" });
			} finally {
				release.resolve();
				await running;
			}
			expect(requests.at(-1)).toEqual(requests[0]);
			expect(activeInputs[1]).toBeUndefined();
			expect(activeInputs[2]).toEqual({ text: command, timestamp: expect.any(Number) });
			expect(activeInputs[2]?.timestamp).toBe(
				session.messages.findLast(message => message.role === "user")?.timestamp,
			);
			expect(session.getActiveHumanInput()).toBeUndefined();
		} finally {
			await session.dispose();
		}
	});

	it("answers system audit and unanchored nearby activity questions without dispatch", async () => {
		const { session } = await create("progressive", SessionManager.inMemory(), ["xcsh_api"]);
		const execute = spyOn(session.agent.state.tools.find(tool => tool.name === "xcsh_api")!, "execute");
		try {
			session.modelRegistry.authStorage.setRuntimeApiKey("openai", "synthetic-key");
			session.agent.streamFn = () => {
				throw new Error("Unavailable audit scope should be explained locally");
			};
			await session.prompt("Who changed the system-scoped DNS load balancer?");
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: expect.stringContaining("can span the tenant") }],
			});
			await session.prompt("What else happened nearby?");
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: expect.stringContaining("without a verified event") }],
			});
			await session.prompt(
				"For this investigation, use lab as the active namespace. " +
					"The edge monitor is edge-ready. The origin pool is west-pool. " +
					"Did any of the audited writes restore an earlier value?",
			);
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: expect.stringContaining("Which audit result or XC resource") }],
			});
			expect(execute).not.toHaveBeenCalled();
		} finally {
			execute.mockRestore();
			await session.dispose();
		}
	});

	it("executes only the verified compound audit plan before asking the provider to answer", async () => {
		const settings = Settings.isolated({
			"context.loadingMode": "progressive",
			"xcsh.contextAuthority": "environment",
			"bash.environment": {
				XCSH_API_URL: "https://fixture.example.test",
				XCSH_API_TOKEN: "fixture-token",
				XCSH_NAMESPACE: "shop",
			},
		});
		const { session } = await create("progressive", SessionManager.inMemory(), ["xcsh_api"], settings);
		const wire: Array<{ method: string; path: string }> = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (url, options) => {
			const parsed = new URL(String(url));
			expect(parsed.origin).toBe("https://fixture.example.test");
			const method = options?.method ?? "GET";
			if (method === "HEAD") return new Response();
			wire.push({ method, path: parsed.pathname });
			if (method === "POST") return Response.json({ total_hits: 0, logs: [] });
			if (parsed.pathname.includes("tcp_loadbalancers")) return Response.json({}, { status: 404 });
			return Response.json({ metadata: { name: "web-edge", namespace: "shop" }, spec: { origin_pool: "app" } });
		}) as typeof fetch);
		try {
			session.modelRegistry.authStorage.setRuntimeApiKey("openai", "synthetic-key");
			let answers = 0;
			session.agent.streamFn = (model, context, options) => {
				answers++;
				expect(options?.toolChoice).toBe("none");
				expect(context.messages.filter(message => message.role === "toolResult")).toHaveLength(3);
				const message: AssistantMessage = {
					role: "assistant",
					content: [
						{ type: "text", text: "The current pool is app. The complete audit returned no matching changes." },
					],
					stopReason: "stop",
					model: model.id,
					provider: model.provider,
					api: model.api,
					timestamp: Date.now(),
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
				return stream;
			};
			await session.prompt(
				"For this investigation, use December 20, 2026 at 15:00 UTC as now. " +
					"Maintenance, rollout, and incident refer to December 20 from 13:30 to 15:00 UTC. " +
					"The recorded accounts Alex, Priya, and the automation account are alex@example.test, priya@example.test, and bot@example.test. " +
					"Show which origin pool the web-edge load balancer uses currently. Is there audit evidence that it referenced that pool during the incident?",
			);
			expect(answers).toBe(1);
			expect(wire.slice(0, 2)).toEqual(
				expect.arrayContaining([
					{ method: "GET", path: "/api/config/namespaces/shop/http_loadbalancers/web-edge" },
					{ method: "GET", path: "/api/config/namespaces/shop/tcp_loadbalancers/web-edge" },
				]),
			);
			expect(wire.slice(2)).toEqual([{ method: "POST", path: "/api/data/namespaces/shop/audit_logs" }]);
			expect(session.messages.findLast(message => message.role === "toolResult")).toMatchObject({
				details: {
					audit: {
						kind: "http_loadbalancer",
						name: "web-edge",
						namespace: "shop",
						startTime: "2026-12-20T13:30:00Z",
						endTime: "2026-12-20T15:00:00Z",
					},
				},
			});
		} finally {
			fetcher.mockRestore();
			await session.dispose();
		}
	});

	it("executes prepared XC guidance without offering or activating its schema", async () => {
		const { session } = await create("progressive");
		try {
			const name = "xc_configuration_guidance";
			expect(session.getDiscoverableTools().map(tool => tool.name)).toContain(name);
			session.modelRegistry.authStorage.setRuntimeApiKey("openai", "synthetic-key");
			session.agent.streamFn = () => {
				throw new Error("Prepared guidance should complete locally");
			};
			await session.prompt("How do I require TLS 1.3 on an XC listener?");
			expect(session.messages.findLast(message => message.role === "toolResult")).toMatchObject({
				toolName: name,
				isError: false,
				details: { continuation: { query: { family: "listener", goal: "tls13" } }, reads: [] },
			});
			expect(session.getActiveToolNames()).not.toContain(name);
			expect(session.sessionManager.buildSessionContext().selectedToolNames ?? []).not.toContain(name);
		} finally {
			await session.dispose();
		}
	});

	it("groups plugin skills behind the catalog while retaining user skills with namespaced names", async () => {
		const components: Array<{ category: string; label: string }> = [];
		const rendered = await buildSystemPrompt({
			loadingMode: "progressive",
			cwd: tempDirs[0] ?? os.tmpdir(),
			contextFiles: [{ path: "/private/customer-project/XCSH.md", content: "project instructions" }],
			agentsMdSearch: { scopePath: ".", limit: 10, pattern: "XCSH.md", files: [] },
			startFolder: { kind: "plain" },
			tools: new Map([["read", { label: "Read", description: "Read files and internal resources" }]]),
			toolNames: ["read"],
			skills: [
				{
					name: "plugin-name:plugin-skill",
					description: "individual plugin skill summary",
					filePath: "/plugins/plugin-skill/SKILL.md",
					baseDir: "/plugins/plugin-skill",
					source: "xcsh-plugins:user",
				},
				{
					name: "user:skill",
					description: "namespaced user skill summary",
					filePath: "/user/skill/SKILL.md",
					baseDir: "/user/skill",
					source: "codex:user",
				},
			],
			onProfileComponents: values => components.push(...values),
		});
		expect(rendered).not.toContain("individual plugin skill summary");
		expect(rendered).toContain("namespaced user skill summary");
		expect(components).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ category: "context_file", label: "context_file_1" }),
				expect.objectContaining({ category: "skill", label: "skill_1" }),
			]),
		);
		expect(JSON.stringify(components)).not.toContain("customer-project");
	});
});
