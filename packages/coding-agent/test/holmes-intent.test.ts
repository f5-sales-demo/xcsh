import { describe, expect, test, vi } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@f5-sales-demo/pi-agent-core";
import * as ai from "@f5-sales-demo/pi-ai";
import {
	ABLITERATION_ROUTES,
	type AssistantMessage,
	createThinkingConfig,
	Effort,
	getBundledModel,
	type Model,
	type ToolResultMessage,
} from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import type { TUI } from "@f5-sales-demo/pi-tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import contextRegression from "../bench/capability-routing/context-regression.json";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { loadExtensions } from "../src/extensibility/extensions/loader";
import { createProjectMarketplaceManager } from "../src/extensibility/plugins/marketplace/project-manager";
import { EMBEDDED_TERRAFORM_DOCUMENTATION } from "../src/internal-urls/terraform-documentation-assets.generated";
import { submitInteractiveInput } from "../src/main";
import type { ArtifactConversation } from "../src/modes/components/artifact-reader";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { runPrintMode } from "../src/modes/print-mode";
import { type RpcCommand, runRpcMode } from "../src/modes/rpc/rpc-mode";
import { initTheme, theme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { canReadFreshHttpInventory } from "../src/routing/context-admission";
import {
	evaluateHolmesIntent,
	holmesAnswerTier,
	holmesIntentContext,
	isHolmesEvidenceOnly,
	resumeHolmesIntent,
} from "../src/routing/holmes-intent";
import {
	ABLITERATION_FAMILY_ID,
	MODEL_FAMILIES,
	MODEL_FAMILY_IDS,
	type ModelFamilyId,
} from "../src/routing/model-families";
import type { ModelFamilyDefinition } from "../src/routing/model-family-registry";
import { VERTEX_FAMILY_ID, VERTEX_FAMILY_PROVIDER, VertexFamilyAccess } from "../src/routing/vertex-family-access";
import { createAgentSession } from "../src/sdk";
import { browserScreenshotHref, readBrowserScreenshot } from "../src/services/browser-screenshots";
import {
	captureNextContextExecution,
	contextExecutionScope,
	setContextExecutionDelegatedTenant,
} from "../src/services/context-execution";
import { createTenantSessionBinding } from "../src/services/tenant-session-binding";
import { XCSHApiClient } from "../src/services/xcsh-api-client";
import { ContextService } from "../src/services/xcsh-context";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { HistoryStorage } from "../src/session/history-storage";
import { SessionManager } from "../src/session/session-manager";
import { handleSupport } from "../src/slash-commands/support";
import { authenticatedFixtureStatus, fixtureContextId, saveContextFixture } from "./context-fixture";

function applySavedFixture(
	session: Awaited<ReturnType<typeof createAgentSession>>["session"],
	origin: string,
	token: string,
	namespace = "demo",
) {
	const tenant = new URL(origin).hostname.split(".")[0];
	session.settings.override("xcsh.loginAuthority", "profile");
	session.settings.override("bash.environment", {
		XCSH_API_URL: origin,
		XCSH_API_TOKEN: token,
		XCSH_LOGIN_PROFILE: "fixture",
		XCSH_TENANT: tenant,
		XCSH_NAMESPACE: namespace,
	});
	vi.spyOn(session.contextService!, "getStatus").mockReturnValue(
		authenticatedFixtureStatus("fixture", tenant, namespace),
	);
}

const question = "What differs between origin pool iris and origin pool orchid in namespace demo?";
const proposal = {
	recipe: "compare_origin_pools",
	evidence: "differs between origin pool iris and origin pool orchid",
	targets: ["iris", "orchid"],
	namespace: "demo",
};
const execution = {
	authority: "environment" as const,
	environment: { XCSH_API_URL: "https://xc.example.test" },
	sensitiveKeys: [],
};

async function replayRpcPrompt(session: AgentSession, message: string) {
	const disconnected = new Error("Fixture finished reading RPC frames");
	const encoder = new TextEncoder();
	let controller!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
	const commands = new ReadableStream<Uint8Array<ArrayBuffer>>({
		start(input) {
			controller = input;
		},
	});
	const send = (command: RpcCommand) => controller.enqueue(encoder.encode(`${JSON.stringify(command)}\n`));
	const input = vi.spyOn(Bun.stdin, "stream").mockReturnValue(commands);
	const completed = Promise.withResolvers<void>();
	const frames: Array<{
		type: string;
		command?: string;
		success?: boolean;
		message?: Pick<AssistantMessage, "role" | "stopReason">;
	}> = [];
	const output = vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		const frame = JSON.parse(String(chunk)) as (typeof frames)[number];
		frames.push(frame);
		if (frame.type === "agent_end" || (frame.command === "prompt" && frame.success === false)) {
			completed.resolve();
		}
		return true;
	});
	const subscribe = session.subscribe.bind(session);
	const unsubscriptions: Array<() => void> = [];
	const subscription = vi.spyOn(session, "subscribe").mockImplementation(listener => {
		const unsubscribe = subscribe(listener);
		unsubscriptions.push(unsubscribe);
		return unsubscribe;
	});
	const timeout = setTimeout(() => completed.reject(new Error("Timed out waiting for the RPC answer")), 5_000);
	const finished = runRpcMode(session).catch(error => error);
	try {
		send({ type: "get_state", id: "family" });
		send({ type: "prompt", id: "linked", message });
		await Promise.race([
			completed.promise,
			finished.then(error => {
				throw error;
			}),
		]);
	} finally {
		clearTimeout(timeout);
		// The subprocess entry point exits on EOF. Reject the fixture stream to unwind the in-process replay.
		controller.error(disconnected);
		const result = await finished;
		for (const unsubscribe of unsubscriptions) unsubscribe();
		subscription.mockRestore();
		input.mockRestore();
		output.mockRestore();
		expect(result).toBe(disconnected);
	}
	return frames;
}

const testFamily = "fixture/holmes";
const familyIds = {
	"litellm/anthropic": {
		utility: "claude-haiku-5-5",
		balanced: "claude-sonnet-5-5",
		frontier: "claude-opus-5-5",
		plan: "claude-fable-5-2",
	},
	"litellm/openai": { utility: "gpt-6-luna", balanced: "gpt-5.6-terra", frontier: "gpt-6.2-sol" },
	"openai-codex/openai": {
		utility: "gpt-6-luna",
		balanced: "gpt-6.1-terra",
		frontier: "gpt-6.1-terra",
		plan: "gpt-6.3-astra",
	},
	[VERTEX_FAMILY_ID]: {
		utility: "gemini-helium",
		balanced: "gemini-4-neon",
		frontier: "gemini-4-argon",
		plan: "gemini-4-hydrogen",
	},
	[ABLITERATION_FAMILY_ID]: {
		utility: "abliterated-model-large-flash",
		balanced: "abliterated-model-large-flash-v2",
		frontier: "abliterated-model-large-v2",
		plan: "arlen-1",
	},
	[testFamily]: {
		utility: "fixture-utility",
		balanced: "fixture-balanced",
		frontier: "fixture-frontier",
		plan: "fixture-plan",
	},
};
type FixtureFamilyId = keyof typeof familyIds;
const registeredFamilies = MODEL_FAMILY_IDS as ModelFamilyId[];
const familyTransports = {
	"litellm/anthropic": { provider: "anthropic", api: "anthropic-messages" },
	"litellm/openai": { provider: "litellm", api: "openai-responses" },
	"openai-codex/openai": { provider: "openai-codex", api: "openai-codex-responses" },
	[VERTEX_FAMILY_ID]: { provider: VERTEX_FAMILY_PROVIDER, api: "google-vertex" },
	[ABLITERATION_FAMILY_ID]: { provider: "abliteration", api: ABLITERATION_ROUTES.abliteration.api },
	[testFamily]: { provider: "openai", api: "openai-responses" },
} satisfies Record<FixtureFamilyId, Pick<Model, "provider" | "api">>;

test("replays the shared Holmes scenarios for every registered model family", () => {
	expect(
		Object.keys(familyIds)
			.filter(id => id !== testFamily)
			.sort(),
	).toEqual([...MODEL_FAMILY_IDS].sort());
});

function enableFamily(
	registry: ModelRegistry,
	family: FixtureFamilyId,
	configure?: (model: Model, tier: string) => void,
) {
	const ids = familyIds[family];
	const vertex = family === VERTEX_FAMILY_ID;
	const { provider, api } = familyTransports[family];
	const baseUrl =
		provider === "abliteration" ? ABLITERATION_ROUTES.abliteration.baseUrl : "https://fixture.example.test";
	const tiers = Object.fromEntries(
		Object.entries(ids).map(([tier, id]) => [
			tier,
			vertex
				? { ...getBundledModel(VERTEX_FAMILY_PROVIDER, id)! }
				: ({
						...getBundledModel("anthropic", "claude-sonnet-4-5")!,
						provider,
						baseUrl,
						api,
						id,
						...((tier === "plan" || (family === "litellm/openai" && tier === "frontier")) && {
							thinking: createThinkingConfig([Effort.High, Effort.Max], "effort", Effort.High),
						}),
						...(provider === "abliteration" && { input: tier === "frontier" ? ["text"] : ["text", "image"] }),
						litellmAudit: { capability: "agent", credential: "synthetic", expiresAt: Date.now() + 3_600_000 },
					} satisfies Model),
		]),
	) as Record<keyof typeof ids, Model>;
	if (vertex) {
		const access = new VertexFamilyAccess({
			getProject: () => "holmes-fixture-project",
			getSelection: () => ({ id: 1, loginId: "holmes-fixture-login" }),
			getToken: async () => "synthetic-key",
			fetch: async (url, init) => {
				expect(url).toContain("/projects/holmes-fixture-project/locations/global/publishers/google/models/");
				expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic-key");
				return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
			},
		});
		Object.defineProperty(registry, "vertexFamilyAccess", { value: access });
	}
	for (const [tier, model] of Object.entries(tiers)) configure?.(model, tier);
	const regular = registry.getAvailable().filter(model => model.provider !== provider);
	vi.spyOn(registry, "getLiteLLMAnthropicMessagesRoute").mockReturnValue(
		provider === "anthropic" ? { provider, baseUrl } : undefined,
	);
	const access = registry.getProviderAccessState.bind(registry);
	vi.spyOn(registry, "getProviderAccessState").mockImplementation(id =>
		id === provider
			? {
					...access(id),
					configured: true,
					selectable: true,
					catalogFreshness: "fresh",
					credentialSource: provider === "openai-codex" ? "stored-oauth" : "runtime",
				}
			: access(id),
	);
	vi.spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
	vi.spyOn(registry, "getAvailable").mockReturnValue([...regular, ...Object.values(tiers)]);
	vi.spyOn(registry, "getApiKey").mockResolvedValue("synthetic-key");
	vi.spyOn(registry, "getApiKeyForProvider").mockResolvedValue("synthetic-key");
	vi.spyOn(registry, "getAbliterationCatalogBinding").mockResolvedValue("synthetic-binding");
	vi.spyOn(registry, "getProviderDiscoveryState").mockReturnValue({
		provider,
		status: "ok",
		stale: false,
		optional: false,
		models: Object.values(ids),
	});
	return tiers;
}

test.each(["reasoning headroom", "provider recovery", "sidebar close", "context switch"])(
	"handles the Support sidebar synopsis with %s",
	async scenario => {
		await initTheme();
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-support-sidebar-"));
		const auth = await AuthStorage.create(":memory:");
		const manager = SessionManager.inMemory(cwd);
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			const settings = Settings.isolated({
				"bash.environment": {
					XCSH_API_URL: "https://fixture.example.test",
					XCSH_API_TOKEN: "synthetic-tenant-token",
				},
			});
			const registry = new ModelRegistry(auth, join(cwd, "models.yml"));
			const { utility } = enableFamily(registry, ABLITERATION_FAMILY_ID);
			({ session } = await createAgentSession({
				cwd,
				agentDir: join(cwd, "agent"),
				sessionManager: manager,
				useDefaultContext: false,
				authStorage: auth,
				modelRegistry: registry,
				modelFamily: ABLITERATION_FAMILY_ID,
				settings,
				disableExtensionDiscovery: true,
				contextFiles: [],
				skills: [],
				rules: [],
				promptTemplates: [],
				slashCommands: [],
				toolNames: ["xcsh_support"],
			}));

			const collection = "/api/web/namespaces/system/customer_supports";
			const caseSpec = { tp_id: "01234567", subject: "Synthetic connection incident", status: "STATUS_RESOLVED" };
			const nextCase = { ...caseSpec, tp_id: "01234568", subject: "Synthetic retry incident" };
			const first = "Support replaced the test certificate.";
			const last = "Recovery was verified.";
			const paragraph = "Support replaced the test certificate and verified recovery.";
			const reads: string[] = [];
			const requests: { model: string; input: unknown }[] = [];
			const updates: { label: string; content: ArtifactConversation }[] = [];
			const opened = new Map<string, () => void>();
			let final = Promise.withResolvers<ArtifactConversation>();
			const pending = Promise.withResolvers<{ signal: AbortSignal | undefined; finish: () => void }>();
			session.agent.streamFn = (model, context, options) => {
				const input = context.messages[0];
				requests.push({
					model: model.id,
					input: input?.role === "user" ? JSON.parse(String(input.content)) : null,
				});
				const firstRequest = requests.length === 1;
				const held = firstRequest && (scenario === "sidebar close" || scenario === "context switch");
				const failed = firstRequest && scenario === "provider recovery";
				const exhausted = (options?.maxTokens ?? 0) < 800;
				const stopReason = failed ? "error" : exhausted ? "length" : "stop";
				const result = held ? "Stale synopsis from the original ticket." : paragraph;
				const message: AssistantMessage = {
					role: "assistant",
					content: failed
						? []
						: [
								{
									type: "text",
									text: exhausted ? '{"synopsis":"Support replaced' : JSON.stringify({ synopsis: result }),
								},
							],
					api: model.api,
					provider: model.provider,
					model: model.id,
					timestamp: Date.now(),
					stopReason,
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
				const finish = () => {
					if (stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
					else stream.push({ type: "done", reason: stopReason, message });
				};
				if (held) pending.resolve({ signal: options?.signal, finish });
				else finish();
				return stream;
			};
			const errors: string[] = [];
			const context = {
				settings,
				session,
				sessionManager: manager,
				showError: (error: string) => errors.push(error),
				async showHookCustom<T>(factory: Parameters<InteractiveModeContext["showHookCustom"]>[0]) {
					const complete = Promise.withResolvers<T>();
					const ui = { terminal: { rows: 42 }, requestRender() {} } as TUI;
					const view = await factory(ui, theme, {} as never, value => complete.resolve(value as T));
					try {
						for (let attempt = 0; attempt < 100; attempt++) {
							if (view.render(110).join("\n").includes(caseSpec.subject)) break;
							await Bun.sleep(2);
						}
						for (const digit of caseSpec.tp_id) view.handleInput?.(digit);
						view.handleInput?.("\r");
						if (scenario === "context switch" || scenario === "sidebar close") {
							const request = await pending.promise;
							expect(updates.at(-1)?.content.messages.map(reply => reply.text)).toEqual([first, last]);
							if (scenario === "context switch") {
								setContextExecutionDelegatedTenant(settings, "https://fixture.example.test", {
									routeName: "other",
									tenantId: "example-corp",
								});
								await complete.promise;
							} else {
								opened.get(`Case ${caseSpec.tp_id}`)?.();
								view.handleInput?.("\x15");
								for (const digit of nextCase.tp_id) view.handleInput?.(digit);
								view.handleInput?.("\r");
								expect((await final.promise).header?.synopsis).toBe(paragraph);
							}
							expect(request.signal?.aborted).toBe(true);
							const count = updates.length;
							request.finish();
							await Bun.sleep(0);
							expect(updates).toHaveLength(count);
							if (scenario === "context switch") return await complete.promise;
						} else {
							const result = await final.promise;
							if (scenario === "provider recovery") {
								expect(result.header?.synopsis).toBe("Synopsis unavailable.");
								expect(result.messages.map(reply => reply.text)).toEqual([first, last]);
								final = Promise.withResolvers<ArtifactConversation>();
								opened.get(`Case ${caseSpec.tp_id}`)?.();
								view.handleInput?.("\r");
								await final.promise;
							}
						}
						view.handleInput?.("\x1b");
						return await complete.promise;
					} finally {
						if ("dispose" in view) view.dispose?.();
					}
				},
				openArtifactConversation(label: string, _content: ArtifactConversation, close: () => void) {
					opened.set(label, close);
					return {
						update(content: ArtifactConversation) {
							updates.push({ label, content });
							if (content.header?.synopsis !== "Preparing synopsis…" && content.messages.length)
								final.resolve(content);
						},
						close,
						focus() {},
						visible: () => true,
					};
				},
			} as unknown as InteractiveModeContext;
			await handleSupport("", context, async input => {
				const { pathname } = new URL(String(input));
				reads.push(pathname);
				if (pathname === collection)
					return Response.json({
						items: [
							{ name: "fixture-case", get_spec: caseSpec },
							{ name: "other-case", get_spec: nextCase },
						],
					});
				if (pathname === `${collection}/${caseSpec.tp_id}`)
					return Response.json({ metadata: { name: "fixture-case" }, spec: caseSpec });
				if (pathname === `${collection}/${nextCase.tp_id}`)
					return Response.json({ metadata: { name: "other-case" }, spec: nextCase });
				return Response.json({
					all_comments_returned: true,
					comments: [
						{ comment_id: "later", created_at: "2026-11-22T12:00:00Z", plain_text: last },
						{ comment_id: "earlier", created_at: "2026-11-21T12:00:00Z", plain_text: first },
					],
				});
			});

			const firstReads = [
				`${collection}/${caseSpec.tp_id}`,
				"/api/web/namespaces/system/customer_support/fixture-case/comments",
			];
			const otherReads = [
				`${collection}/${nextCase.tp_id}`,
				"/api/web/namespaces/system/customer_support/other-case/comments",
			];
			expect(errors).toEqual([]);
			expect(reads).toEqual([
				collection,
				...firstReads,
				...(scenario === "provider recovery" ? firstReads : scenario === "sidebar close" ? otherReads : []),
			]);
			const expectedRequest = {
				model: utility.id,
				input: expect.objectContaining({
					replies: [expect.objectContaining({ text: first }), expect.objectContaining({ text: last })],
				}),
			};
			expect(requests).toEqual(
				scenario === "provider recovery" || scenario === "sidebar close"
					? [expectedRequest, expectedRequest]
					: [expectedRequest],
			);
			expect(updates.at(-1)?.content.messages.map(reply => reply.text)).toEqual([first, last]);
			if (scenario === "sidebar close") expect(updates.at(-1)?.label).toBe(`Case ${nextCase.tp_id}`);
			expect(updates.at(-1)?.content.header?.synopsis).toBe(
				scenario === "context switch" ? "Preparing synopsis…" : paragraph,
			);
		} finally {
			await session?.dispose();
			auth.close();
			await rm(cwd, { recursive: true, force: true });
		}
	},
);

const linkedHealthcheckQuestion = "Show the health check configuration linked from origin pool iris in namespace demo.";
const configurationHandoff =
	"Make a two-sentence handoff that pairs orchid's configured port with iris's configured probe path and interval, and distinguishes those observations from current health.";

test("requires review before a model can change an XC resource", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "xcsh-holmes-review-"));
	const auth = await AuthStorage.create(":memory:");
	auth.setRuntimeApiKey("openai", "synthetic-key");
	auth.setRuntimeApiKey("litellm", "synthetic-key");
	const path = "/api/config/namespaces/demo/origin_pools/iris";
	const metadata = { name: "iris", namespace: "demo" };
	const calls: { method: string; body?: unknown }[] = [];
	let version = "1";
	let port = 8080;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/api/web/namespaces") return Response.json({ items: [{ name: "demo" }] });
			if (url.pathname !== path) {
				calls.push({ method: request.method });
				return new Response(null, { status: 404 });
			}
			if (request.method === "PUT") {
				const body = (await request.json()) as { spec: { port: number } };
				calls.push({ method: request.method, body });
				port = body.spec.port;
				version = String(Number(version) + 1);
				return Response.json({});
			}
			calls.push({ method: request.method });
			return Response.json({
				metadata,
				spec: { port },
				system_metadata: { uid: "iris-uid" },
				resource_version: version,
			});
		},
	});
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"bash.environment": { XCSH_API_URL: server.url.origin, XCSH_API_TOKEN: "synthetic", XCSH_NAMESPACE: "demo" },
		});
		const registry = new ModelRegistry(auth, join(cwd, "models.yml"));
		enableFamily(registry, "litellm/openai");
		({ session } = await createAgentSession({
			cwd,
			agentDir: join(cwd, "agent"),
			sessionManager: SessionManager.inMemory(cwd),
			useDefaultContext: false,
			authStorage: auth,
			modelRegistry: registry,
			modelFamily: "litellm/openai",
			settings,
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			rules: [],
			promptTemplates: [],
			slashCommands: [],
			toolNames: ["xcsh_api"],
		}));

		applySavedFixture(session, server.url.origin, "synthetic");
		let next: Record<string, unknown> | undefined;
		session.agent.streamFn = (model, context) => {
			const content: AssistantMessage["content"] = [];
			if (context.systemPrompt?.startsWith("Classify the question.")) {
				content.push({ type: "text", text: '{"recipe":"ordinary"}' });
			} else if (context.systemPrompt?.startsWith("Select registered capabilities")) {
				content.push({ type: "text", text: '{"operations":[]}' });
			} else if (next) {
				content.push({ type: "toolCall", id: crypto.randomUUID(), name: "xcsh_api", arguments: next });
				next = undefined;
			} else {
				const result = context.messages.findLast(message => message.role === "toolResult");
				const text = result?.content.find(part => part.type === "text")?.text;
				content.push({ type: "text", text: text ?? "Fixture response." });
			}
			const stopReason = content[0]?.type === "toolCall" ? "toolUse" : "stop";
			const message: AssistantMessage = {
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason,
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
		const payload = { metadata, spec: { port: 8111 } };
		const request = { method: "PUT", path, payload };
		const prompt = "Change origin pool iris in namespace demo to use port 8111.";
		const send = async (text: string, args?: Record<string, unknown>) => {
			next = args;
			await session!.prompt(text);
			const last = session!.messages.findLast(message => message.role === "assistant");
			return last?.content.find(part => part.type === "text")?.text ?? "";
		};
		const writes = () => calls.filter(call => call.method === "PUT");
		const propose = async (reviewPrompt = "Prepare the requested port change for review.") => {
			const text = await send(reviewPrompt, request);
			const approval = /Approve XC change ([a-f0-9-]{36})/.exec(text);
			expect(approval).not.toBeNull();
			expect(text).toContain(`PUT ${server.url.origin}${path}`);
			expect(text).toContain("8111");
			if (reviewPrompt === prompt) expect(text).toContain(`"resource_version": "${version}"`);
			return { phrase: approval![0], id: approval![1] };
		};
		const apply = (approval: Awaited<ReturnType<typeof propose>>, extra?: Record<string, unknown>) =>
			send(approval.phrase, { method: "PUT", mutationProposalId: approval.id, ...extra });

		await send("Show origin pool iris in namespace demo.");
		const readsBeforeReview = calls.filter(call => call.method === "GET").length;
		const namedReview = await send(prompt, { method: "GET", path });
		expect(calls.filter(call => call.method === "GET")).toHaveLength(readsBeforeReview);
		expect(namedReview).toContain(`PUT ${server.url.origin}${path}`);
		expect(namedReview).toContain("8111");
		expect(namedReview).toContain("Approve XC change");
		expect(writes()).toEqual([]);

		let approval = await propose();
		expect(writes()).toEqual([]);
		expect(calls.filter(call => call.method === "GET")).toHaveLength(readsBeforeReview);
		expect(port).toBe(8080);
		await send("I decline this change.", { method: "PUT", mutationProposalId: approval.id });
		await apply(approval);
		expect(writes()).toEqual([]);

		approval = await propose();
		await apply(approval, { path, payload: { metadata, spec: { port: 8222 } } });
		expect(writes()).toEqual([]);

		approval = await propose();
		version = "2";
		expect(await apply(approval)).toContain("resource version changed");
		expect(writes()).toEqual([]);

		approval = await propose();
		const environment = settings.get("bash.environment");
		settings.override("bash.environment", { ...environment, XCSH_API_TOKEN: "changed-authorization" });
		await apply(approval);
		expect(writes()).toEqual([]);

		approval = await propose();
		const pastDeadline = Date.now() + 301_000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(pastDeadline);
		try {
			await apply(approval);
			expect(writes()).toEqual([]);
		} finally {
			clock.mockRestore();
		}

		approval = await propose();
		await session.abort();
		await apply(approval);
		expect(writes()).toEqual([]);

		approval = await propose(prompt);
		const result = await apply(approval);
		expect(result).toContain("verified by readback");
		expect(writes()).toEqual([{ method: "PUT", body: { ...payload, resource_version: "2" } }]);
		expect(port).toBe(8111);
		expect(calls.at(-1)).toEqual({ method: "GET" });
		await apply(approval);
		expect(writes()).toHaveLength(1);

		session.toolChoiceQueue.pushOnce(
			{ type: "function", name: "xcsh_api" },
			{
				label: "fixture-prepared-write",
				preparedCall: {
					type: "toolCall",
					name: "xcsh_api",
					id: "prepared-write",
					arguments: { ...request, payload: { metadata, spec: { port: 8222 } } },
				},
			},
		);
		expect(await send("Change the fixture port to 8222.")).toContain("Approve XC change");
		expect(writes()).toHaveLength(1);

		const readQueryPath = "/api/data/namespaces/demo/graph/service";
		await send("Query the service graph.", { method: "POST", path: readQueryPath, payload: {} });
		expect(calls).toContainEqual({ method: "POST" });

		const unsupported = await send("Change the synthetic fixture settings.", {
			method: "PUT",
			path: "/api/config/synthetic-unknown",
			payload,
		});
		expect(unsupported).toContain("named verification read");
		expect(writes()).toHaveLength(1);
	} finally {
		await session?.dispose();
		auth.close();
		server.stop(true);
		await rm(cwd, { recursive: true, force: true });
	}
});

describe("Holmes initial intent", () => {
	test("keeps configuration handoffs scoped to prior observations unless the user asks for new data", () => {
		expect(isHolmesEvidenceOnly(configurationHandoff)).toBe(true);
		expect(isHolmesEvidenceOnly(`${configurationHandoff} Also check current health before writing.`)).toBe(false);
		expect(isHolmesEvidenceOnly("Make a handoff that describes the configured probe.")).toBe(false);
	});
	test("uses a fixed tier for validated work and deterministic fallback", () => {
		expect(holmesAnswerTier("compare_origin_pools", "Show these")).toBe("frontier");
		expect(holmesAnswerTier("origin_pool_healthcheck", "Why is this configured?")).toBe("balanced");
		expect(holmesAnswerTier("origin_pool", "Compare this field")).toBe("balanced");
		expect(holmesAnswerTier("xc_orientation", "What does this mean?")).toBe("utility");
		expect(holmesAnswerTier(undefined, "What differs between these pools?")).toBe("frontier");
		expect(holmesAnswerTier(undefined, "Hello", true)).toBe("balanced");
	});

	test("selects relevant product knowledge without preparing a tool or calling a model", async () => {
		for (const [prompt, expected, unrelated] of [
			["Why does inventory dns_info show VIRTUAL_HOST_READY?", "spec.host_name", "spec.cert_state"],
			["Does the inventory certification_status show current validity?", "spec.cert_state", "spec.host_name"],
			["Can Console global search find objects across namespaces?", "all_application_inventory", "spec.host_name"],
		]) {
			const intent = await evaluateHolmesIntent(
				prompt,
				"/tmp",
				undefined,
				() => false,
				async () => {
					throw new Error("Product orientation should resolve locally");
				},
			);
			expect(intent).toMatchObject({ recipe: "xc_orientation", source: "rules", reads: [] });
			const context = holmesIntentContext(intent!, []);
			expect(context).toContain("kb-2026.12.3");
			expect(context).toContain(expected);
			expect(context).not.toContain(unrelated);
			const { answerGuidance } = JSON.parse(context);
			expect(answerGuidance.includes("explicitly say that global search makes no object-lookup API call")).toBe(
				expected === "all_application_inventory",
			);
		}
		for (const unrelated of ["Show dns_info.", "What is global search?", "Update inventory certification_status."])
			expect(
				await evaluateHolmesIntent(
					unrelated,
					"/tmp",
					undefined,
					() => false,
					async () => undefined,
				),
			).toBeUndefined();
	});

	test("leaves explicit file selections to the ordinary read tool", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-holmes-file-selector-"));
		try {
			await writeFile(join(cwd, "board.txt"), "one\ntwo\nthree\nfour\n");
			const classify = async () =>
				JSON.stringify({ recipe: "workspace_file", evidence: "board.txt", targets: ["board.txt"] });
			for (const text of [
				"Use read on board.txt with sel L2-L3.",
				"Read only lines 2 through 3 of board.txt.",
				"Read board.txt:L2-L3.",
				"Read the last two lines of board.txt.",
				"Read the chunk selector 'overview' in board.txt.",
			]) {
				const intent = await evaluateHolmesIntent(text, cwd, undefined, () => true, classify);
				expect(intent, text).toBeUndefined();
			}
			const full = await evaluateHolmesIntent("Read board.txt.", cwd, undefined, () => true, classify);
			expect(full?.reads.map(read => read.arguments)).toEqual([{ path: "board.txt" }]);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("leaves commands that name a file to ordinary tool selection", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-holmes-cli-"));
		try {
			await writeFile(join(cwd, "board.txt"), "one\ntwo\n");
			for (const question of [
				"Use the rg CLI to find one in board.txt.",
				"Run jq -r .status board.txt.",
				"Use the Python tool to count the lines in board.txt.",
				"Check the file board.txt with sha256sum.",
			]) {
				const intent = await evaluateHolmesIntent(
					question,
					cwd,
					undefined,
					() => true,
					async () => JSON.stringify({ recipe: "workspace_file", evidence: "board.txt", targets: ["board.txt"] }),
				);
				expect(intent, question).toBeUndefined();
			}
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("admits a classified Ansible guide request using the F5 XC product name", async () => {
		const short = "Where do I find the F5 XC Ansible quickstart and example repository?";
		const classify = async () => JSON.stringify({ recipe: "ansible_guide", evidence: "Ansible quickstart" });
		const lookup = (text: string) =>
			evaluateHolmesIntent(text, "/tmp", undefined, tool => tool === "ansible_guide", classify);
		expect(await lookup(short)).toMatchObject({
			recipe: "ansible_guide",
			source: "model",
			reads: [{ name: "ansible_guide", arguments: {} }],
		});
		expect(await lookup("Where do I find an Ansible quickstart and example repository?")).toBeUndefined();
		expect(await lookup("Find the F5 XC Ansible quickstart and deploy an example.")).toBeUndefined();
	});

	test("selects a recipe from a validated paraphrase and binds each planned read", async () => {
		const plan = await evaluateHolmesIntent(
			question,
			"/tmp",
			execution,
			() => true,
			async () => JSON.stringify(proposal),
		);
		expect(plan?.recipe).toBe("compare_origin_pools");
		expect(plan?.source).toBe("model");
		expect(plan?.reads.map(read => read.arguments)).toEqual([
			{ method: "GET", path: "/api/config/namespaces/demo/origin_pools/iris", expandDiscovery: false },
			{ method: "GET", path: "/api/config/namespaces/demo/origin_pools/orchid", expandDiscovery: false },
		]);
		expect(
			JSON.parse(
				holmesIntentContext(plan!, [
					{ id: "iris", name: "xcsh_api" },
					{ id: "orchid", name: "xcsh_api" },
				]),
			),
		).toMatchObject({
			intent: "compare",
			scope: "object",
			shape: "configuration_comparison",
			requiredEvidence: [
				{ callId: "iris", status: "planned", target: { namespace: "demo", originPool: "iris" } },
				{ callId: "orchid", status: "planned", target: { namespace: "demo", originPool: "orchid" } },
			],
		});
	});

	test.each([
		"Compare origin pools iris and orchid.",
		"How do the settings differ between origin pool iris and origin pool orchid?",
		"How do the settings differ between origin pool iris and origin pool orchid? Include both configured ports and say whether either is healthy right now.",
	])("keeps grounded namespace clarification when the classifier is unusable (%s)", async prompt => {
		for (const raw of [undefined, "invalid JSON", '{"recipe":"ordinary"}']) {
			const plan = await evaluateHolmesIntent(
				prompt,
				"/tmp",
				execution,
				() => true,
				async () => raw,
			);
			expect(plan).toMatchObject({
				recipe: "compare_origin_pools",
				missing: "namespace",
				reads: [],
				targets: ["iris", "orchid"],
			});
			if (plan?.missing !== "namespace") throw new Error("Expected a namespace clarification");
			expect(resumeHolmesIntent(plan, "Use namespace demo.", execution)?.reads.map(read => read.arguments)).toEqual([
				{ method: "GET", path: "/api/config/namespaces/demo/origin_pools/iris", expandDiscovery: false },
				{ method: "GET", path: "/api/config/namespaces/demo/origin_pools/orchid", expandDiscovery: false },
			]);
		}
	});

	test("accepts sentence punctuation while preserving dotted-name rejection", async () => {
		const stated = "What differs between origin pools iris and orchid in namespace demo.";
		const valid = { ...proposal, evidence: "differs between origin pools iris and orchid" };
		const ask = (prompt: string, route: object) =>
			evaluateHolmesIntent(
				prompt,
				"/tmp",
				execution,
				() => true,
				async () => JSON.stringify(route),
			);
		expect(await ask(stated, valid)).toMatchObject({
			recipe: "compare_origin_pools",
			reads: [
				{ objectName: "iris", namespace: "demo" },
				{ objectName: "orchid", namespace: "demo" },
			],
		});
		expect(
			await ask("Compare origin pools iris and orchid.example.", {
				recipe: "compare_origin_pools",
				evidence: "origin pools iris and orchid.example",
				targets: ["iris", "orchid"],
			}),
		).toBeUndefined();
		expect((await ask(stated.replace("demo.", "demo.example."), valid))?.reads ?? []).toEqual([]);
	});

	test("binds each compound origin-pool read to its own namespace or clarifies before any reads", async () => {
		const linked = "Show the health check configuration linked from origin pool iris";
		const second = "then show origin pool orchid in namespace staging.";
		const classify = vi.fn(async () => undefined);
		const plan = async (text: string) => evaluateHolmesIntent(text, "/tmp", execution, () => true, classify);
		const expected = {
			recipe: "compound_origin_pools",
			reads: [
				{ objectName: "iris", namespace: "demo" },
				{ objectName: "orchid", namespace: "staging" },
			],
			linkedReadIndexes: [0],
		};
		expect(await plan(`${linked} in namespace demo; ${second}`)).toMatchObject(expected);
		const pending = await plan(`${linked}; ${second}`);
		expect(pending).toMatchObject({ missing: "namespace", targets: ["iris"], reads: [] });
		if (pending?.missing !== "namespace") throw new Error("Expected a clarification before either read");
		expect(resumeHolmesIntent(pending, "Use namespace demo.", execution)).toMatchObject(expected);
		expect(classify).not.toHaveBeenCalled();
	});

	test("retains explicit linked health-check evidence even when classification is unusable", async () => {
		const prompt =
			"For origin pool iris in namespace demo, give the configured port, its linked health check HTTP path and interval, and what remains unknown about current health. Keep it short.";
		const poolOnly = JSON.stringify({
			recipe: "origin_pool",
			evidence: "origin pool iris",
			targets: ["iris"],
			namespace: "demo",
		});
		for (const raw of [poolOnly, '{"recipe":"ordinary"}', undefined]) {
			const plan = await evaluateHolmesIntent(
				prompt,
				"/tmp",
				execution,
				() => true,
				async () => raw,
			);
			expect(plan).toMatchObject({ recipe: "origin_pool_healthcheck", reads: [{ objectName: "iris" }] });
		}
	});

	test("rejects invented scope and subjects, and clarifies a missing namespace", async () => {
		for (const bad of [
			{ ...proposal, namespace: "staging" },
			{ ...proposal, targets: ["iris", "example"] },
			{ ...proposal, targets: ["demo", "iris"] },
			{ ...proposal, evidence: "words outside the question" },
		]) {
			expect(
				await evaluateHolmesIntent(
					question,
					"/tmp",
					execution,
					() => true,
					async () => JSON.stringify(bad),
				),
			).toBeUndefined();
		}
		const missing = await evaluateHolmesIntent(
			"What is configured for origin pool iris?",
			"/tmp",
			execution,
			() => true,
			async () =>
				JSON.stringify({ recipe: "origin_pool", evidence: "configured for origin pool iris", targets: ["iris"] }),
		);
		expect(missing).toMatchObject({ missing: "namespace", reads: [], targets: ["iris"] });
		if (missing?.missing !== "namespace") throw new Error("Expected a namespace clarification");
		expect(resumeHolmesIntent(missing, "Use namespace demo.", execution)?.reads).toEqual([
			expect.objectContaining({
				arguments: {
					method: "GET",
					path: "/api/config/namespaces/demo/origin_pools/iris",
					expandDiscovery: false,
				},
			}),
		]);
		expect(resumeHolmesIntent(missing, "Use namespace demo or other.", execution)).toBeUndefined();
		expect(resumeHolmesIntent(missing, "Use namespace demo and delete iris.", execution)).toBeUndefined();
		expect(
			await evaluateHolmesIntent(
				"Compare origin pools iris and orchid in namespace demo and delete iris.",
				"/tmp",
				execution,
				() => true,
				async () => {
					throw new Error("Mutation request reached the classifier");
				},
			),
		).toBeUndefined();
	});

	async function verifyHolmesContinuity(family: FixtureFamilyId) {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-holmes-intent-"));
		const auth = await AuthStorage.create(":memory:");
		auth.setRuntimeApiKey("openai", "synthetic-key");
		auth.setRuntimeApiKey("anthropic", "synthetic-key");
		auth.setRuntimeApiKey("litellm", "synthetic-key");
		auth.setRuntimeApiKey("openai-codex", "synthetic-key");
		auth.setRuntimeApiKey("abliteration", "synthetic-key");
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/api/web/namespaces") return Response.json({ items: [{ name: "demo" }] });
				requests.push(`${request.method} ${path}`);
				if (path.endsWith("/restricted-pool"))
					return Response.json({ message: "Synthetic denial" }, { status: 403 });
				if (path.endsWith("/iris"))
					return Response.json({
						metadata: { name: "iris", namespace: "demo" },
						spec: { port: 8443, healthcheck: [{ name: "readiness", namespace: "demo" }] },
					});
				if (path === "/api/config/namespaces/demo/healthchecks/readiness")
					return Response.json({
						metadata: { name: "readiness", namespace: "demo" },
						spec: { interval: 17, http_health_check: { path: "/ready" } },
					});
				if (path.endsWith("/cypress"))
					return Response.json({ metadata: { name: "cypress", namespace: "demo" }, spec: { port: 443 } });
				if (path.endsWith("/without-check"))
					return Response.json({
						metadata: { name: "without-check", namespace: "demo" },
						spec: { healthcheck: [] },
					});
				if (path.endsWith("/orchid"))
					return Response.json({
						metadata: { name: "wrong-object", namespace: "staging" },
						spec: { port: 31719 },
					});
				return new Response("No fixture", { status: 404 });
			},
		});
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			const registry = new ModelRegistry(auth, join(cwd, "models.yml"));
			const tiers = enableFamily(registry, family);
			if (family === testFamily) {
				const plan = Object.values(tiers).find(model => model.id === familyIds[testFamily].plan)!;
				const models = { utility: tiers.utility, balanced: tiers.balanced, frontier: tiers.frontier };
				Reflect.set(MODEL_FAMILIES, testFamily, {
					name: "Fixture",
					label: "Holmes fixture",
					connection: "Fixture",
					group: { id: "fixture", label: "Fixture" },
					provider: () => tiers.balanced.provider,
					available: () => [...Object.values(models), plan],
					inspect: () => ({ models, plan }),
					review: async () => ({ models, plan }),
					planModel: { id: plan.id, effort: Effort.High },
				} satisfies ModelFamilyDefinition);
				registeredFamilies.push(testFamily as ModelFamilyId);
			}
			const open = async (manager: SessionManager, modelFamily?: FixtureFamilyId) =>
				(
					await createAgentSession({
						cwd,
						agentDir: join(cwd, "agent"),
						sessionManager: manager,
						useDefaultContext: false,
						authStorage: auth,
						modelRegistry: registry,
						// The test-only definition is installed for this replay and removed on exit.
						modelFamily: modelFamily as ModelFamilyId | undefined,
						settings: Settings.isolated({
							"compaction.enabled": false,
							"bash.environment": {
								XCSH_API_URL: server.url.origin,
								XCSH_API_TOKEN: "synthetic",
								XCSH_NAMESPACE: "demo",
							},
						}),
						disableExtensionDiscovery: true,
						contextFiles: [],
						skills: [],
						rules: [],
						promptTemplates: [],
						slashCommands: [],
						toolNames: ["xcsh_api"],
					})
				).session;
			session = await open(SessionManager.create(cwd, join(cwd, "sessions")), family);
			expect(session.resolveRoleModelWithThinking("default")).toMatchObject({
				model: tiers.balanced,
				thinkingLevel: family === ABLITERATION_FAMILY_ID ? Effort.High : Effort.Medium,
			});
			applySavedFixture(session, server.url.origin, "synthetic");
			const missingQuestion = "What is configured for origin pool iris?";
			const packets: Array<{ messages: string; toolResults: ToolResultMessage[] }> = [];
			const classifiers: string[] = [];
			const answerModels: string[] = [];
			let answerText = "Fixture answer.";
			const streamAnswer: StreamFn = (model, context) => {
				const classifier = context.systemPrompt?.startsWith("Classify the question.");
				const route = JSON.stringify(context.messages).includes(missingQuestion)
					? {
							recipe: "origin_pool",
							targets: ["iris"],
							evidence: "configured for origin pool iris",
						}
					: proposal;
				if (classifier) {
					classifiers.push(model.id);
				} else {
					answerModels.push(model.id);
					packets.push({
						messages: JSON.stringify(context.messages),
						toolResults: context.messages.filter(message => message.role === "toolResult"),
					});
				}
				expect(model.api).toBe(tiers.balanced.api);
				const result: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: classifier ? JSON.stringify(route) : answerText }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					timestamp: Date.now(),
					stopReason: "stop",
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
				stream.push({ type: "done", reason: "stop", message: result });
				return stream;
			};

			session.agent.streamFn = streamAnswer;

			await session.prompt(question);
			expect(classifiers).toHaveLength(1);
			expect(packets).toHaveLength(1);
			expect(classifiers).toEqual([tiers.utility.id]);
			expect(answerModels).toEqual([tiers.frontier.id]);
			const recorded = () =>
				session!.sessionManager
					.getBranch()
					.flatMap(entry => (entry.type === "custom" && entry.customType === "holmes_turn" ? [entry.data] : []));
			expect(recorded()).toEqual([
				{
					family,
					classifierModel: `${tiers.utility.provider}/${tiers.utility.id}`,
					answerModel: `${tiers.frontier.provider}/${tiers.frontier.id}`,
					tier: "frontier",
					recipe: "compare_origin_pools",
				},
			]);
			expect(packets[0].toolResults).toHaveLength(2);
			const [verified, mismatch] = packets[0].toolResults;
			expect(verified.isError).toBe(false);
			expect(mismatch.isError).toBe(true);
			const expectHistoricalReceipts = (packet: (typeof packets)[number]) => {
				expect(packet.messages).not.toContain("configuration_comparison");
				// Receipt IDs and timestamps can contain the same digits as fixture ports.
				expect(packet.messages).not.toMatch(/\b(?:8443|31719)\b/);
				expect(
					packet.toolResults.some(
						result => result.toolCallId === verified.toolCallId || result.toolCallId === mismatch.toolCallId,
					),
				).toBe(false);
				expect(packet.messages).toContain("holmes-history");
				expect(packet.messages).toContain(
					JSON.stringify({
						callId: verified.toolCallId,
						tool: "xcsh_api",
						status: "completed",
					}).replaceAll('"', String.raw`\"`),
				);
				expect(packet.messages).toContain(
					JSON.stringify({
						callId: mismatch.toolCallId,
						tool: "xcsh_api",
						status: "unverified",
					}).replaceAll('"', String.raw`\"`),
				);
			};
			expect(packets[0].messages).toContain("configuration_comparison");
			expect(packets[0].messages).toMatch(/\b8443\b/);
			expect(packets[0].messages).toContain("did not yield verified evidence");
			expect(packets[0].messages).not.toMatch(/\b31719\b/);
			expect(packets[0].messages).not.toContain("wrong-object");
			expect(requests.sort()).toEqual([
				"GET /api/config/namespaces/demo/origin_pools/iris",
				"GET /api/config/namespaces/demo/origin_pools/orchid",
			]);

			await session.prompt("Say hello.");
			expect(classifiers).toHaveLength(1);
			expect(packets).toHaveLength(2);
			expect(answerModels[1]).toBe(tiers.balanced.id);
			expectHistoricalReceipts(packets[1]);
			expect(requests).toHaveLength(2);

			await session.prompt(missingQuestion);
			expect(classifiers).toHaveLength(2);
			expect(packets).toHaveLength(2);
			expect(requests).toHaveLength(2);
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: "Which XC namespace contains the origin pool?" }],
			});

			await session.prompt("Use namespace demo.");
			expect(classifiers).toHaveLength(2);
			expect(packets).toHaveLength(3);
			expect(requests.slice(2)).toEqual(["GET /api/config/namespaces/demo/origin_pools/iris"]);
			expect(packets[2].messages).toContain("configuration_summary");
			expect(packets[2].toolResults.at(-1)).toMatchObject({
				toolName: "xcsh_api",
				isError: false,
				content: [{ type: "text", text: expect.stringContaining("8443") }],
			});

			await session.prompt(missingQuestion);
			await session.prompt("Tell me hello.");
			await session.prompt("Use namespace demo.");
			expect(requests).toHaveLength(3);

			await session.prompt(missingQuestion);
			await session.abort();
			await session.prompt("Use namespace demo.");
			expect(requests).toHaveLength(3);

			await session.prompt(missingQuestion);
			session.settings.override("bash.environment", {
				XCSH_API_URL: server.url.origin,
				XCSH_API_TOKEN: "changed-authorization",
				XCSH_NAMESPACE: "demo",
			});
			expect(captureNextContextExecution(session.settings).environment.XCSH_API_TOKEN).toBe("changed-authorization");
			await session.prompt("Use namespace demo.");
			expect(requests).toHaveLength(3);

			await session.prompt(missingQuestion);
			session.settings.override("xcsh.loginAuthority", "profile");
			session.settings.override("bash.environment", {
				XCSH_API_URL: server.url.origin,
				XCSH_API_TOKEN: "changed-authorization",
				XCSH_NAMESPACE: "demo",
				XCSH_LOGIN_PROFILE: "another-profile",
			});
			await session.prompt("Use namespace demo.");
			expect(requests).toHaveLength(3);

			const file = session.sessionFile;
			if (!file) throw new Error("Expected a saved session");
			await session.dispose();
			session = await open(await SessionManager.open(file));
			expect(session.modelFamily).toBe(family);
			expect(session.sessionFile).toBe(file);
			applySavedFixture(session, server.url.origin, "synthetic");
			session.agent.streamFn = streamAnswer;
			await session.prompt("Say hello after reopening.");
			expectHistoricalReceipts(packets.at(-1)!);
			expect(requests).toHaveLength(3);
			const unknown: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "call_holmes_legacy",
				toolName: "xcsh_api",
				content: [{ type: "text", text: "UNRECORDED-RAW-PAYLOAD" }],
				isError: false,
				timestamp: Date.now(),
			};
			const projected = session.projectHolmesIntentContext([...session.messages, unknown]);
			expect(projected.some(item => item.role === "toolResult" && item.toolCallId === unknown.toolCallId)).toBe(
				false,
			);
			const history = projected.find(item => item.role === "custom" && item.customType === "holmes-history");
			expect(history).toMatchObject({
				content: expect.stringContaining('"callId":"call_holmes_legacy","tool":"xcsh_api","status":"unknown"'),
			});
			expect(JSON.stringify(projected)).not.toContain("UNRECORDED-RAW-PAYLOAD");

			await session.prompt("What does inventory dns_info describe?");
			expect(packets.at(-1)?.messages).toContain("spec.host_name");
			expect(packets.at(-1)?.toolResults).toEqual([]);
			await session.prompt("Say hello after answering.");
			expect(packets.at(-1)?.messages).not.toContain("spec.host_name");
			expect(requests).toHaveLength(3);

			expect(answerModels.at(-2)).toBe(tiers.utility.id);
			const previous = classifiers.length;
			let classifierAfterReview = tiers.utility;
			if (family !== VERTEX_FAMILY_ID) {
				vi.spyOn(registry, "getApiKey").mockImplementation(async model =>
					model.id === tiers.utility.id ? undefined : "synthetic-key",
				);
				await session.prompt(question);
				classifierAfterReview = tiers.balanced;
				expect(classifiers.slice(previous)).toEqual([classifierAfterReview.id]);
				expect(recorded().at(-1)).toMatchObject({
					family,
					classifierModel: `${classifierAfterReview.provider}/${classifierAfterReview.id}`,
				});
			}
			const beforeClassifierFailure = classifiers.length;
			session.agent.streamFn = (model, context, options) => {
				if (context.systemPrompt?.startsWith("Classify the question.")) {
					classifiers.push(model.id);
					throw new Error("classifier unavailable");
				}
				return streamAnswer(model, context, options);
			};
			const beforeFailure = requests.length;
			await session.prompt(question);
			expect(requests).toHaveLength(beforeFailure);
			expect(classifiers.slice(beforeClassifierFailure)).toEqual([classifierAfterReview.id]);
			expect(answerModels.at(-1)).toBe(tiers.frontier.id);
			session.agent.streamFn = streamAnswer;
			await session.prompt("Compare origin pools iris and restricted-pool in namespace demo.");
			expect(requests.slice(beforeFailure).sort()).toEqual([
				"GET /api/config/namespaces/demo/origin_pools/iris",
				"GET /api/config/namespaces/demo/origin_pools/restricted-pool",
			]);
			expect(packets.at(-1)?.messages).toContain("Access denied (HTTP 403)");
			expect(packets.at(-1)?.messages).toContain("8443");
			const afterComparison = requests.length;
			await session.prompt(
				"Explain the difference between the two outcomes and give the single verified port. Use the existing results only.",
			);
			expect(requests).toHaveLength(afterComparison);
			expect(packets.at(-1)?.messages).toContain("Access denied (HTTP 403)");
			expect(packets.at(-1)?.messages).toContain("8443");

			await session.prompt("Compare origin pools iris and cypress in namespace demo.");
			const beforePortRecap = requests.length;
			const answersBeforePortRecap = packets.length;
			await session.prompt(
				"Which of these ports is smaller, by how much, and does that alone establish TLS? Use only the configuration above.",
			);
			expect(requests).toHaveLength(beforePortRecap);
			expect(packets).toHaveLength(answersBeforePortRecap);
			const recap = session.messages.findLast(message => message.role === "assistant");
			const text = recap?.content.find(part => part.type === "text")?.text;
			expect(text).toContain("cypress");
			expect(text).toContain("443");
			expect(text).toContain("8000");
			expect(text).toContain("does not establish TLS");

			const linkedQuestion = "Show the health check configuration linked from origin pool iris in namespace demo.";
			const linkedReads = [
				"GET /api/config/namespaces/demo/origin_pools/iris",
				"GET /api/config/namespaces/demo/healthchecks/readiness",
			];
			const beforeLinkedRead = requests.length;
			const beforeLinkedAnswer = answerModels.length;
			await session.prompt(linkedQuestion);
			expect(requests.slice(beforeLinkedRead)).toEqual(linkedReads);
			expect(answerModels.slice(beforeLinkedAnswer)).toEqual([tiers.balanced.id]);
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				model: tiers.balanced.id,
				content: [{ type: "text", text: "Fixture answer." }],
			});

			const beforePrintRead = requests.length;
			const beforePrintAnswer = answerModels.length;
			const output = vi.spyOn(process.stdout, "write");
			try {
				expect(
					await runPrintMode(session, {
						mode: "text",
						initialMessage: linkedQuestion,
					}),
				).toBe(0);
				expect(output.mock.calls.map(([line]) => line)).toEqual(["Fixture answer.\n"]);
			} finally {
				output.mockRestore();
			}
			expect(requests.slice(beforePrintRead)).toEqual(linkedReads);
			expect(answerModels.slice(beforePrintAnswer)).toEqual([tiers.balanced.id]);
			expect(packets.at(-1)?.toolResults.map(result => result.isError)).toEqual([false, false]);
			expect(packets.at(-1)?.messages).toContain("/ready");

			await Settings.init({ cwd, inMemory: true });
			await initTheme();
			const terminal = new VirtualTerminal(110, 32);
			const promptHistory = HistoryStorage.open(join(cwd, "prompt-history.db"));
			const historyOpen = vi.spyOn(HistoryStorage, "open").mockReturnValue(promptHistory);
			let mode: InteractiveMode;
			try {
				mode = new InteractiveMode(session, "test");
			} catch (error) {
				promptHistory.close();
				throw error;
			} finally {
				historyOpen.mockRestore();
			}
			mode.ui.terminal = terminal;
			const beforeTuiRead = requests.length;
			const beforeTuiAnswer = answerModels.length;
			answerText = "Fixture linked check rendered.";
			try {
				await mode.init();
				const pending = mode.getUserInput();
				terminal.sendInput(`\x1b[200~${linkedQuestion}\x1b[201~`);
				terminal.sendInput("\r");
				await submitInteractiveInput(mode, session, await pending);
				await terminal.flush();
				expect(terminal.getScrollBuffer().filter(line => line.includes(answerText))).toHaveLength(1);
			} finally {
				mode.stop();
				answerText = "Fixture answer.";
			}
			expect(requests.slice(beforeTuiRead)).toEqual(linkedReads);
			expect(answerModels.slice(beforeTuiAnswer)).toEqual([tiers.balanced.id]);

			const beforeRpcRead = requests.length;
			const beforeRpcAnswer = answerModels.length;
			const frames = await replayRpcPrompt(session, linkedQuestion);
			expect(frames).toContainEqual(
				expect.objectContaining({
					command: "get_state",
					success: true,
					data: expect.objectContaining({ modelFamily: family }),
				}),
			);
			expect(frames).toContainEqual(expect.objectContaining({ command: "prompt", success: true }));
			const assistantFrames = frames.filter(
				frame => frame.type === "message_end" && frame.message?.role === "assistant",
			);
			expect(assistantFrames.map(frame => frame.message?.stopReason)).toEqual(["toolUse", "toolUse", "stop"]);
			expect(assistantFrames.at(-1)?.message).toMatchObject({
				model: tiers.balanced.id,
				content: [{ type: "text", text: "Fixture answer." }],
			});
			expect(requests.slice(beforeRpcRead)).toEqual(linkedReads);
			expect(answerModels.slice(beforeRpcAnswer)).toEqual([tiers.balanced.id]);

			const beforeEmptyRead = requests.length;
			const beforeEmptyAnswer = answerModels.length;
			await session.prompt(
				"Show the health check configuration linked from origin pool without-check in namespace demo.",
			);
			expect(requests.slice(beforeEmptyRead)).toEqual([
				"GET /api/config/namespaces/demo/origin_pools/without-check",
			]);
			expect(answerModels.slice(beforeEmptyAnswer)).toEqual([tiers.balanced.id]);
			expect(packets.at(-1)?.toolResults).toHaveLength(1);
			expect(packets.at(-1)?.messages).toContain("without-check");

			const activeSession = session;
			const planDispatches: Array<{ model: string; effort?: Effort; apiKey?: string }> = [];
			session.agent.streamFn = async (model, context, options) => {
				const authorization = await activeSession.authorizeFamilyAnswerRequest(model, context.messages);
				planDispatches.push({
					model: model.id,
					effort: authorization.planEffort ?? options?.reasoning,
					apiKey: authorization.apiKey,
				});
				return fixtureStream(fixtureReply(model, [{ type: "text", text: "Fixture Plan answer." }]));
			};
			await session.setPlanModeState({ enabled: true });
			await session.applyPlanModeModel();
			const messagesBeforePlan = session.messages.length;
			const requestsBeforePlan = requests.length;
			await session.prompt("Plan how to document the project.");
			const assignments = familyIds[family];
			const planModel = "plan" in assignments ? assignments.plan : tiers.frontier.id;
			const planEffort =
				family === VERTEX_FAMILY_ID ? Effort.XHigh : family === ABLITERATION_FAMILY_ID ? Effort.Max : Effort.High;
			expect(planDispatches).toEqual([{ model: planModel, effort: planEffort, apiKey: "synthetic-key" }]);
			expect(requests).toHaveLength(requestsBeforePlan);
			expect(session.messages.slice(messagesBeforePlan).filter(message => message.role === "assistant")).toEqual([
				expect.objectContaining({ model: planModel, content: [{ type: "text", text: "Fixture Plan answer." }] }),
			]);
			await session.leavePlanMode();
			session.agent.streamFn = streamAnswer;

			if (family === ABLITERATION_FAMILY_ID) {
				await session.prompt("Compare the images.", {
					images: [
						{
							type: "image",
							mimeType: "image/png",
							data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY1QAAAAASUVORK5CYII=",
						},
					],
				});
				expect(answerModels.at(-1)).toBe(tiers.balanced.id);
				vi.spyOn(registry, "getAbliterationCatalogBinding").mockResolvedValue(undefined);
				await expect(session.prompt("Describe the project.")).rejects.toThrow("credential changed");
			}
		} finally {
			await session?.dispose();
			if (family === testFamily && Reflect.deleteProperty(MODEL_FAMILIES, testFamily)) {
				const index = registeredFamilies.indexOf(testFamily as ModelFamilyId);
				if (index >= 0) registeredFamilies.splice(index, 1);
			}
			auth.close();
			server.stop(true);
			await rm(cwd, { recursive: true, force: true });
		}
	}

	for (const family of Object.keys(familyIds) as FixtureFamilyId[]) {
		test(
			`${family} validates plans before choosing a tier and preserves bound read receipts`,
			() => verifyHolmesContinuity(family),
			30_000,
		);
	}

	test("reads only a single verified, same-scope health check after its origin pool", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-holmes-healthcheck-"));
		const auth = await AuthStorage.create(":memory:");
		auth.setRuntimeApiKey("openai", "synthetic-key");
		auth.setRuntimeApiKey("anthropic", "synthetic-key");
		const poolPath = "/api/config/namespaces/demo/origin_pools/iris";
		const checkPath = "/api/config/namespaces/demo/healthchecks/readiness";
		const stagingPool = "/api/config/namespaces/staging/origin_pools/orchid";
		const stagingCheck = "/api/config/namespaces/staging/healthchecks/staging-readiness";
		const reference = { name: "readiness", namespace: "demo" };
		let references: unknown = [reference];
		let poolName = "iris";
		let checkName = "readiness";
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/api/web/namespaces")
					return Response.json({ items: [{ name: "demo" }, { name: "staging" }] });
				requests.push(`${request.method} ${path}`);
				if (path === poolPath)
					return Response.json({
						metadata: { name: poolName, namespace: "demo" },
						spec: { healthcheck: references },
					});
				if (path === checkPath)
					return Response.json({
						metadata: { name: checkName, namespace: "demo" },
						spec: {
							interval: 17,
							http_health_check: { path: "/ready", headers: { Authorization: "fixture-secret" } },
						},
					});
				if (path === stagingPool)
					return Response.json({
						metadata: { name: "orchid", namespace: "staging" },
						spec: { healthcheck: [{ name: "staging-readiness" }] },
					});
				if (path === stagingCheck)
					return Response.json({
						metadata: { name: "staging-readiness", namespace: "staging" },
						spec: { interval: 24, http_health_check: { path: "/staging-ready" } },
					});
				return new Response("No fixture", { status: 404 });
			},
		});
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			const env = { XCSH_API_URL: server.url.origin, XCSH_API_TOKEN: "initial-token", XCSH_NAMESPACE: "demo" };
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"bash.environment": env,
			});
			const registry = new ModelRegistry(auth, join(cwd, "models.yml"));
			enableFamily(registry, "litellm/anthropic");
			({ session } = await createAgentSession({
				cwd,
				agentDir: join(cwd, "agent"),
				sessionManager: SessionManager.inMemory(cwd),
				useDefaultContext: false,
				authStorage: auth,
				modelRegistry: registry,
				modelFamily: "litellm/anthropic",
				settings,
				disableExtensionDiscovery: true,
				contextFiles: [],
				skills: [],
				rules: [],
				promptTemplates: [],
				slashCommands: [],
				toolNames: ["xcsh_api"],
			}));
			applySavedFixture(session, server.url.origin, "initial-token");
			const packets: Parameters<StreamFn>[1][] = [];
			session.agent.streamFn = (model, context) => {
				packets.push(context);
				const stream = new AssistantMessageEventStream();
				stream.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Fixture answer." }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						timestamp: Date.now(),
						stopReason: "stop",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				});
				return stream;
			};
			const agentSession = session;
			const replay = async (...paths: string[]) => {
				requests.length = 0;
				packets.length = 0;
				await agentSession.prompt(linkedHealthcheckQuestion);
				expect(requests).toEqual(paths.map(path => `GET ${path}`));
				expect(packets).toHaveLength(1);
				expect(packets[0].tools).toBeUndefined();
				return packets[0].messages;
			};
			await agentSession.prompt(
				"Show the health check configuration linked from origin pool iris; then show the health check configuration linked from origin pool orchid in namespace staging.",
			);
			expect(requests).toEqual([]);
			expect(packets).toEqual([]);
			expect(agentSession.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: "Which XC namespace contains origin pool iris?" }],
			});
			await agentSession.prompt("Use namespace demo.");
			expect(requests.slice(0, 2).sort()).toEqual([`GET ${poolPath}`, `GET ${stagingPool}`].sort());
			expect(requests.slice(2)).toEqual([`GET ${checkPath}`, `GET ${stagingCheck}`]);
			expect(packets).toHaveLength(1);
			expect(packets[0].tools).toBeUndefined();
			expect(JSON.stringify(packets[0].messages)).toContain("/staging-ready");
			expect(JSON.stringify(packets[0].messages)).not.toContain("fixture-secret");

			const answerContext = await replay(poolPath, checkPath);
			expect(JSON.stringify(answerContext)).toContain("Configuration cannot establish current health.");
			const results = answerContext.filter(message => message.role === "toolResult");
			expect(results.map(result => result.isError)).toEqual([false, false]);
			expect(JSON.stringify(results[1].content)).toContain("interval");
			expect(JSON.stringify(answerContext)).not.toContain("fixture-secret");
			requests.length = 0;
			packets.length = 0;
			await agentSession.prompt(configurationHandoff);
			expect(requests).toEqual([]);
			expect(packets).toHaveLength(1);
			const handoffContext = JSON.stringify(packets[0].messages);
			expect(handoffContext).toContain("priorConfigurationEvidence");
			expect(handoffContext).toContain("/ready");
			expect(handoffContext).toContain("Configuration alone cannot establish current health");
			expect(handoffContext).not.toContain("fixture-secret");
			references = [{ name: "readiness" }];
			await replay(poolPath, checkPath);
			for (const invalid of [
				undefined,
				[],
				{ healthcheck: reference },
				[reference, reference],
				[reference, { ...reference, name: "another" }],
				[{ ...reference, name: "../readiness" }],
				[{ ...reference, namespace: "staging" }],
				[{ ...reference, tenant: "staging" }],
			]) {
				references = invalid;
				await replay(poolPath);
			}
			references = [reference];
			poolName = "mismatched-pool";
			await replay(poolPath);
			poolName = "iris";
			checkName = "mismatched-check";
			const mismatched = await replay(poolPath, checkPath);
			expect(mismatched.at(-1)).toMatchObject({ role: "toolResult", isError: true });
			expect(JSON.stringify(mismatched)).not.toContain("mismatched-check");
			checkName = "readiness";
			const unsubscribe = session.agent.subscribe(event => {
				if (event.type === "tool_execution_end" && event.toolName === "xcsh_api") {
					settings.override("bash.environment", { ...env, XCSH_API_TOKEN: "changed-token" });
				}
			});
			try {
				const superseded = await replay(poolPath);
				expect(captureNextContextExecution(settings).environment.XCSH_API_TOKEN).toBe("changed-token");
				expect(superseded.at(-1)).toMatchObject({ role: "toolResult", isError: true });
			} finally {
				unsubscribe();
			}
		} finally {
			await session?.dispose();
			auth.close();
			server.stop(true);
			await rm(cwd, { recursive: true, force: true });
		}
	}, 30_000);
});

for (const family of MODEL_FAMILY_IDS) {
	test(`routes inline inventory and isolated analysis through the qualified ${family} assignments`, async () => {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-inventory-session-"));
		const auth = await AuthStorage.create(join(cwd, "auth.db"));
		auth.setRuntimeApiKey("anthropic", "synthetic-key");
		auth.setRuntimeApiKey("litellm", "synthetic-key");
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		const sentinel = "INVENTORY_ONLY_SENTINEL_f2a4c4";
		const cards: unknown[] = [];
		const provider: string[] = [];
		const classifiers: string[] = [];
		const answers: string[] = [];
		let reads = 0;
		try {
			const registry = new ModelRegistry(auth, join(cwd, "models.yml"));
			const tiers = enableFamily(registry, family);
			if (family === "openai-codex/openai" || family === ABLITERATION_FAMILY_ID)
				vi.spyOn(registry, "getApiKeyForProvider").mockResolvedValue("synthetic-key");
			const namespace = "demo";
			const manager = SessionManager.inMemory(cwd);
			({ session } = await createAgentSession({
				cwd,
				agentDir: join(cwd, "agent"),
				sessionManager: manager,
				useDefaultContext: false,
				authStorage: auth,
				modelRegistry: registry,
				modelFamily: family,
				settings: Settings.isolated({ "compaction.enabled": false }),
				disableExtensionDiscovery: true,
				contextFiles: [],
				skills: [],
				rules: [],
				promptTemplates: [],
				slashCommands: [],
				toolNames: ["xcsh_api", "tls_audit"],
			}));
			const context = {
				getStatus: () => ({
					...authenticatedFixtureStatus("fixture", "fixture", namespace),
					activeContextRestoreIdentity: "https://fixture.console.ves.volterra.io",
					contextRevision: 1,
				}),
				getActiveApiClient: () => ({
					async readNamespace() {
						return { tenantId: "example-corp" };
					},
					async readHttpLoadBalancerInventory() {
						reads++;
						return {
							status: 200,
							body: {
								items: [
									{
										name: "demo-app",
										namespace,
										tenant: "example-corp",
										get_spec: {
											domains: reads < 3 ? [sentinel] : ["analysis-domain.example.test"],
											state: "VIRTUAL_HOST_READY",
											cert_state: "CertificateValid",
											auto_cert_info: { dns_zones: [], auto_cert_expiry: "2035-01-01T00:00:00Z" },
											host_name: "analysis-host.example.test",
										},
									},
								],
							},
						};
					},
				}),
				onContextChange() {},
				offContextChange() {},
			};
			Object.defineProperty(session, "contextService", { value: context });
			const origin = "https://fixture.console.ves.volterra.io";
			session.settings.override("xcsh.loginAuthority", "profile");
			session.settings.override("bash.environment", {
				XCSH_API_URL: origin,
				XCSH_API_TOKEN: "fixture-context-token",
				XCSH_LOGIN_PROFILE: "fixture",
				XCSH_TENANT: "fixture",
				XCSH_NAMESPACE: namespace,
			});
			setContextExecutionDelegatedTenant(session.settings, origin, undefined, true);
			session.subscribe(event => {
				if (
					event.type === "message_start" &&
					event.message.role === "custom" &&
					event.message.customType === "xcsh-inventory"
				)
					cards.push(event.message.details);
			});
			session.agent.streamFn = (model, context) => {
				const input = JSON.stringify(context.messages);
				expect(input).not.toContain(sentinel);
				const isInventory = context.systemPrompt?.startsWith("Classify an xcsh user's request");
				const isHolmes = context.systemPrompt?.startsWith("Classify the question.");
				if (isInventory) {
					expect(input).toContain("management");
					expect(input).not.toContain("fixture-context-token");
					classifiers.push(model.id);
				} else if (!isHolmes) {
					provider.push(input);
					answers.push(model.id);
				}
				const text = isInventory
					? input.includes("compare")
						? '{"action":"compound","focus":"dns"}'
						: '{"action":"list"}'
					: isHolmes
						? '{"recipe":"ordinary"}'
						: "Fixture answer.";
				if (!isInventory && !isHolmes && input.includes("analysis-domain")) expect(context.tools).toBeUndefined();
				const result = new AssistantMessageEventStream();
				result.push({
					type: "done",
					reason: "stop",
					message: {
						role: "assistant",
						api: model.api,
						provider: model.provider,
						model: model.id,
						timestamp: Date.now(),
						content: [{ type: "text", text }],
						stopReason: "stop",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				});
				return result;
			};
			await session.prompt("List HTTP load balancers in managed tenant other");
			expect(reads).toBe(0);
			expect(classifiers).toEqual([]);
			expect(provider).toEqual([]);
			expect(session.messages.at(-1)).toMatchObject({
				role: "custom",
				content: expect.stringContaining("Select it with /login or /tenant"),
			});
			await session.prompt("Which tenant am I operating in?");
			expect(session.messages.at(-1)).toMatchObject({
				role: "custom",
				content: expect.stringContaining("This connection is configured for Delegated Access"),
			});
			cards.length = 0;
			await session.prompt("List the HTTP load balancers");
			expect(reads).toBe(1);
			expect(provider).toEqual([]);
			expect(JSON.stringify(cards[0])).toContain(sentinel);
			await session.prompt("Show the HTTP load balancers and compare their DNS configuration readiness");
			expect(reads).toBe(3);
			expect(JSON.stringify(cards[1])).toContain(sentinel);
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(provider[0]).toContain("analysis-domain.example.test");
			expect(answers).toEqual([tiers.frontier.id]);
			await session.prompt("Reply with exactly fixture");
			expect(provider[1]).toBeDefined();
			expect(classifiers).toEqual([tiers.utility.id]);
			expect(
				manager
					.getBranch()
					.flatMap(entry =>
						entry.type === "custom" && entry.customType === "xcsh_inventory_reads"
							? (entry.data as { receipts: { kind: string }[] }).receipts.map(receipt => receipt.kind)
							: [],
					),
			).toEqual(["inventory", "inventory", "analysis"]);
		} finally {
			await session?.dispose();
			auth.close();
			await rm(cwd, { recursive: true, force: true });
		}
	});
}

const contextUsageFixture = async (
	family:
		| "litellm/openai"
		| "litellm/anthropic"
		| "openai-codex/openai"
		| typeof VERTEX_FAMILY_ID
		| typeof ABLITERATION_FAMILY_ID,
	api: "openai-responses" | "openai-completions" | "anthropic-messages" | "openai-codex-responses" | "google-vertex",
	maintenance = true,
	toolNames: string[] = [],
	prepareExtensions?: (cwd: string) => Promise<string[]>,
	settingsOverrides?: Parameters<typeof Settings.isolated>[0],
) => {
	const cwd = await mkdtemp(join(tmpdir(), "xcsh-family-context-"));
	const auth = await AuthStorage.create(":memory:");
	auth.setRuntimeApiKey("litellm", "synthetic-key");
	try {
		const registry = new ModelRegistry(auth, join(cwd, "models.yml"));
		const tiers = enableFamily(registry, family, (model, tier) => {
			model.contextWindow = tier === "utility" ? 8_000 : 48_000;
			model.maxTokens = 512;
			model.api = api;
		});
		const manager = SessionManager.inMemory(cwd);
		manager.appendMessage({
			role: "user",
			content: `CANARY_OLD-PORTABLE-FACT ${"synthetic prior input ".repeat(1750)}`,
			timestamp: 1,
		});
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: manager,
			modelRegistry: registry,
			authStorage: auth,
			modelFamily: family,
			disableExtensionDiscovery: true,
			additionalExtensionPaths: await prepareExtensions?.(cwd),
			useDefaultContext: false,
			contextFiles: [],
			rules: [],
			skills: [],
			promptTemplates: [],
			slashCommands: [],
			toolNames,
			settings: Settings.isolated({
				"compaction.enabled": maintenance,
				"compaction.remoteEnabled": false,
				"compaction.keepRecentTokens": 100,
				"compaction.autoContinue": false,
				"compaction.thresholdPercent": 99,
				"retry.enabled": false,
				...settingsOverrides,
			}),
		});
		return {
			session,
			manager,
			tiers,
			async close() {
				await session.dispose();
				auth.close();
				await rm(cwd, { recursive: true, force: true });
			},
		};
	} catch (error) {
		auth.close();
		await rm(cwd, { recursive: true, force: true });
		throw error;
	}
};

function fixtureReply(
	model: Model,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		content,
		stopReason,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function fixtureStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	if (message.stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
	else stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
	return stream;
}

test.each([
	[
		"Which of my tickets have been closed?",
		{ evidence: "tickets", ownership: "my tickets", status: "closed" },
		"standard",
		"closed",
	],
	["Which tickets have been closed?", { evidence: "tickets", status: "closed" }, "admin", "closed"],
	[
		"I created a ticket about quota. Has it been closed?",
		{ evidence: "ticket", ownership: "I created", status: "closed", topic: "quota" },
		"standard",
		"closed",
	],
] as const)("runs %s without a follow-up model request", async (question, decision, scope, filter) => {
	const fixture = await contextUsageFixture("openai-codex/openai", "openai-codex-responses", false, ["xcsh_support"]);
	const { session, tiers } = fixture;
	const origin = "https://support-fixture.console.ves.volterra.io";
	applySavedFixture(session, origin, "synthetic-support-token");
	const requests: string[] = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				requests.push(String(input));
				expect(init?.method).toBe("GET");
				return Response.json({
					items: [{ name: "example", get_spec: { tp_id: "7910", status: "closed", subject: "Quota review" } }],
				});
			},
			{ preconnect() {} },
		),
	);
	const modelCalls: string[] = [];
	try {
		session.agent.streamFn = (model, context) => {
			modelCalls.push(model.id);
			expect(context.systemPrompt).toContain("Classify the JSON question");
			return fixtureStream(
				fixtureReply(model, [
					{
						type: "text",
						text: JSON.stringify({ decision: "list", ...decision }),
					},
				]),
			);
		};
		await session.prompt(question);
		expect(modelCalls).toEqual([tiers.utility.id]);
		const route = scope === "admin" ? "/system/admin/" : "/system/";
		expect(requests).toEqual([`${origin}/api/web/namespaces${route}customer_supports?report_fields=spec`]);
		expect(session.messages.findLast(message => message.role === "toolResult")).toMatchObject({
			toolName: "xcsh_support",
			isError: false,
			details: { action: "list", filter, scope, cases: [{ caseId: "7910" }] },
		});
	} finally {
		fetchSpy.mockRestore();
		await fixture.close();
	}
});

test("publishes only Support status and update time without comments or model requests", async () => {
	const fixture = await contextUsageFixture("openai-codex/openai", "openai-codex-responses", false, ["xcsh_support"]);
	const { session } = fixture;
	const origin = "https://support-fixture.console.ves.volterra.io";
	const detail = "/api/web/namespaces/system/customer_supports/";
	const update = "2026-12-30T16:20:00Z";
	applySavedFixture(session, origin, "synthetic-support-token");
	const requests: string[] = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const path = new URL(String(input)).pathname;
				requests.push(path);
				expect(init?.method).toBe("GET");
				if (path === detail + "8148") return Response.json({}, { status: 403 });
				if (path !== detail + "8146" && path !== detail + "8147") return Response.json({}, { status: 404 });
				return Response.json({
					metadata: { name: "private-support-object" },
					spec: {
						tp_id: path.split("/").at(-1),
						status: "STATUS_OPEN",
						updated_at: path.endsWith("8146") ? update : "PRIVATE_INVALID_UPDATE",
						created_at: "2026-12-01T00:00:00Z",
						subject: "PRIVATE_SUPPORT_SUBJECT",
						description: "PRIVATE_SUPPORT_DESCRIPTION",
						product_data: "PRIVATE_PRODUCT_DATA",
					},
				});
			},
			{ preconnect() {} },
		),
	);
	const modelCalls: string[] = [];
	session.agent.streamFn = model => {
		modelCalls.push(model.id);
		return fixtureStream(fixtureReply(model, [{ type: "text", text: "Unexpected model request." }]));
	};
	const published: unknown[] = [];
	const unsubscribe = session.subscribe(event => {
		if (event.type === "tool_execution_end" && event.toolName === "xcsh_support") {
			published.push(event.result);
		}
	});
	try {
		for (const id of ["8146", "8147", "8148"]) {
			await session.prompt("Show the status and last update for Support case " + id + ".");
		}
		expect(requests).toEqual([detail + "8146", detail + "8147", detail + "8148"]);
		expect(modelCalls).toEqual([]);
		expect(published).toHaveLength(3);
		expect(published[0]).toMatchObject({
			content: [{ type: "text", text: "Case 8146\nStatus · Open\nLast update · " + update }],
			details: { action: "status", caseId: "8146", status: "Open", updatedAt: update },
		});
		expect(published[1]).toMatchObject({
			content: [{ type: "text", text: "Case 8147\nStatus · Open\nLast update · Unavailable" }],
			isWarning: true,
		});
		expect(JSON.stringify(published[2])).toContain("HTTP 403");
		expect(JSON.stringify(published)).not.toMatch(/PRIVATE_|private-support-object|2026-12-01T00:00:00Z/);
	} finally {
		unsubscribe();
		fetchSpy.mockRestore();
		await fixture.close();
	}
});

test("summarizes filtered Support cases inline and resolves follow-up ticket references", async () => {
	const fixture = await contextUsageFixture("openai-codex/openai", "openai-codex-responses", false, ["xcsh_support"]);
	const { session, tiers } = fixture;
	const origin = "https://support-fixture.console.ves.volterra.io";
	const caseId = "00007655";
	const caseSpec = {
		tp_id: caseId,
		status: "closed",
		subject: "Quota review",
		description: "Request to increase the quota.",
	};
	applySavedFixture(session, origin, "synthetic-support-token");
	const requests: string[] = [];
	const calls: string[] = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const path = new URL(String(input)).pathname;
				requests.push(path);
				expect(init?.method).toBe("GET");
				if (path.endsWith("/customer_supports")) {
					return Response.json({
						items: [
							{ name: "fixture-case", get_spec: caseSpec },
							{ name: "second-case", get_spec: { ...caseSpec, tp_id: "01234567" } },
						],
					});
				}
				if (path.endsWith(`/${caseId}`))
					return Response.json({ metadata: { name: "fixture-case" }, spec: caseSpec });
				expect(path).toEndWith("/customer_support/fixture-case/comments");
				return Response.json({
					all_comments_returned: true,
					comments: [
						{
							comment_id: "change",
							author_name: "Distributed Cloud",
							created_at: "2026-01-01T01:00:00Z",
							plain_text:
								"Hello Example,\n\nThe quota was increased to 200. Please let us know if anything else is needed.\n\nRegards",
						},
						{
							comment_id: "notice",
							author_name: "SDC Support",
							created_at: "2026-01-01T02:00:00Z",
							plain_text:
								"Your request #00007655 has been marked solved. To reopen this request, you may reply to this email.",
						},
					],
				});
			},
			{ preconnect() {} },
		),
	);
	const last = () => session.messages.findLast(message => message.role === "toolResult");
	try {
		session.agent.streamFn = (model, context) => {
			expect(model.id).toBe(tiers.utility.id);
			const packet = JSON.stringify(context.messages);
			const classifier = context.systemPrompt?.includes("Classify the JSON question");
			expect(classifier || context.systemPrompt?.includes("Write a short Support case synopsis")).toBe(true);
			calls.push(classifier ? "classifier" : "synopsis");
			if (!classifier) {
				expect(packet).toContain("The quota was increased to 200.");
				expect(packet).toContain("Solved");
				expect(packet).not.toContain("Hello Example");
				expect(packet).not.toContain("anything else is needed");
				expect(packet).not.toContain("To reopen this request");
			}
			return fixtureStream(
				fixtureReply(model, [
					{
						type: "text",
						text: classifier
							? '{"decision":"summarize"}'
							: '{"synopsis":"Support increased the quota to 200.","engineerReply":null}',
					},
				]),
			);
		};
		await session.prompt("Summarize support ticket number 00007655");
		expect(last()).toMatchObject({
			toolName: "xcsh_support",
			details: {
				action: "summarize",
				case: { caseId },
				synopsis: "Support increased the quota to 200.",
				coverage: "complete",
			},
		});
		await session.prompt("What was the resolution and what should I do next?");
		expect(last()).toMatchObject({ details: { action: "summarize", case: { caseId } } });
		expect(calls).toEqual(["synopsis", "synopsis"]);
		await session.prompt("Find ticket 00007655 and tell me what was fixed and what I should do next.");
		expect(last()).toMatchObject({ details: { action: "summarize", case: { caseId } } });
		expect(calls).toEqual(["synopsis", "synopsis", "classifier", "synopsis"]);
		expect(requests).toHaveLength(6);

		await session.prompt("Show me closed tickets");
		await session.prompt("Summarize that ticket");
		expect(last()).toMatchObject({
			details: {
				action: "summarize",
				synopsis: "Which Support ticket should I summarize? Enter its ticket number.",
			},
		});
		expect(requests).toHaveLength(7);
		await session.prompt(caseId);
		expect(last()).toMatchObject({ details: { action: "summarize", case: { caseId } } });
		expect(requests).toHaveLength(9);

		applySavedFixture(session, origin, "changed-synthetic-token");
		await session.prompt("Summarize that ticket");
		expect(last()).toMatchObject({
			details: { action: "summarize", synopsis: expect.stringContaining("Enter its ticket number") },
		});
		expect(requests).toHaveLength(9);
	} finally {
		fetchSpy.mockRestore();
		await fixture.close();
	}
});

test("shared session routes an ordinary installed capability on the committed utility tier", async () => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["bash"]);
	try {
		const { session, tiers, manager } = fixture;
		const question = "Show the local Git commit history";
		const packetModels: string[] = [];
		session.agent.streamFn = (model, context, options) => {
			if (context.systemPrompt?.includes("Select registered capabilities")) {
				packetModels.push(model.id);
				expect(options?.maxTokens).toBe(1536);
				expect(JSON.stringify(context.messages)).toContain("native:bash");
				return fixtureStream(
					fixtureReply(model, [
						{
							type: "text",
							text: JSON.stringify({
								operations: [{ clause: 1, id: "native:bash", evidence: question }],
							}),
						},
					]),
				);
			}
			expect(JSON.stringify(context.messages)).toContain(
				"The current request matched these registered capabilities",
			);
			expect(JSON.stringify(context.messages)).toContain('{"kind":"tool","name":"bash"}'.replaceAll('"', '\\"'));
			return fixtureStream(fixtureReply(model, [{ type: "text", text: "Fixture answer." }]));
		};
		await session.prompt(question);
		expect(packetModels).toEqual([tiers.utility.id]);
		expect(manager.getBranch()).toContainEqual(
			expect.objectContaining({
				type: "custom",
				customType: "capability_route",
				data: { candidates: ["native:bash"] },
			}),
		);
	} finally {
		await fixture.close();
	}
});

test.each([
	{
		tool: "read",
		family: "litellm/anthropic",
		api: "anthropic-messages",
		question: "What are the contents of the file routing-fixture.txt?",
		result: "route-fixture-content",
	},
	{
		tool: "calc",
		family: "litellm/openai",
		api: "openai-responses",
		question: "Calculate the difference between 1603 and 341.",
		result: "1262",
	},
] as const)(
	"a grounded $tool route dispatches only its matched tool before answering",
	async ({ tool, question, result, family, api }) => {
		const fixture = await contextUsageFixture(family, api, false, [tool, "find"]);
		try {
			const { session, manager } = fixture;
			if (tool === "read") await Bun.write(join(manager.getCwd(), "routing-fixture.txt"), result);
			const calls: string[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "tool_execution_start") calls.push(event.toolName);
			});
			session.agent.streamFn = (model, context, options) => {
				if (context.systemPrompt?.includes("Select registered capabilities")) {
					return fixtureStream(
						fixtureReply(model, [
							{
								type: "text",
								text: JSON.stringify({
									operations: [{ clause: "1", id: `native:${tool}`, evidence: question }],
								}),
							},
						]),
					);
				}
				expect(context.messages.some(message => message.role === "toolResult")).toBe(true);
				expect(options?.toolChoice).toBe("none");
				expect(JSON.stringify(context.messages)).toContain(result);
				return fixtureStream(fixtureReply(model, [{ type: "text", text: "Operation complete." }]));
			};
			try {
				await session.prompt(question);
				expect(calls).toEqual([tool]);
			} finally {
				unsubscribe();
			}
		} finally {
			await fixture.close();
		}
	},
);

test("context usage deduplicates shared answer assignments and follows Plan Mode", async () => {
	const fixture = await contextUsageFixture("openai-codex/openai", "openai-codex-responses", false);
	try {
		const { session, tiers } = fixture;
		const usage = session.getContextUsage();
		expect(session.model?.id).toBe(tiers.balanced.id);
		expect(usage?.routes?.map(route => route.model)).toEqual([tiers.balanced.id, tiers.utility.id]);
		expect(usage?.limitingRoute).toMatchObject({ model: tiers.utility.id, contextWindow: 8_000 });
		expect(usage?.percent).toBeGreaterThan(100);

		await session.setPlanModeState({ enabled: true });
		const plan = session.getContextUsage();
		expect(plan?.routes?.map(route => route.model)).toEqual(["gpt-6.3-astra"]);
		expect(plan?.limitingRoute?.contextWindow).toBe(48_000);
		expect(plan?.percent).toBeLessThan(100);
	} finally {
		await fixture.close();
	}
});

test("a dedicated Plan answer that exceeds capacity never falls back to a working route", async () => {
	const fixture = await contextUsageFixture("openai-codex/openai", "openai-codex-responses", false);
	try {
		const { session } = fixture;
		await session.setPlanModeState({ enabled: true });
		const plan = session.resolveRoleModel("plan")!;
		plan.contextWindow = 1_024;
		const send = vi.fn((model: Model) => fixtureStream(fixtureReply(model, [{ type: "text", text: "Unexpected" }])));
		session.agent.streamFn = send;
		await session.prompt("Plan a sample report.");
		expect(send).not.toHaveBeenCalled();
		expect(session.messages.findLast(message => message.role === "assistant")).toMatchObject({
			model: "gpt-6.3-astra",
			stopReason: "error",
			errorMessage: expect.stringContaining("Shorten the input, use /compact"),
		});
	} finally {
		await fixture.close();
	}
});

for (const api of ["openai-responses", "openai-completions"] as const) {
	test(`compacts for a small Holmes route before sending its ${api} answer request`, async () => {
		const fixture = await contextUsageFixture("litellm/openai", api);
		const sent: Array<{ model: string; input: string }> = [];
		const summaries: string[] = [];
		const completion = vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context) => {
			if (!JSON.stringify(context.messages).includes("<conversation>")) {
				return fixtureReply(model, [{ type: "text", text: "Fixture session title" }]);
			}
			summaries.push(model.id);
			expect(JSON.stringify(context.messages)).toContain("CANARY_OLD-PORTABLE-FACT");
			return fixtureReply(model, [{ type: "text", text: "Portable summary CANARY_OLD-PORTABLE-FACT." }]);
		});
		try {
			const { session, tiers, manager } = fixture;

			session.agent.streamFn = (model, context) => {
				if (context.systemPrompt?.startsWith("Classify the question.")) {
					return fixtureStream(fixtureReply(model, [{ type: "text", text: '{"recipe":"ordinary"}' }]));
				}
				sent.push({ model: model.id, input: JSON.stringify(context.messages) });
				return fixtureStream(fixtureReply(model, [{ type: "text", text: "Fixture answer." }]));
			};
			await session.prompt("Define blue triangles.");
			expect(session.state.error).toBeUndefined();
			expect(summaries).toEqual([tiers.balanced.id, tiers.balanced.id]);
			expect(sent.map(request => request.model)).toEqual([tiers.utility.id]);
			expect(sent[0]?.input).toContain("Portable summary CANARY_OLD-PORTABLE-FACT");
			expect(sent[0]?.input).toContain("Define blue triangles.");
			expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
			expect(session.getContextUsage()?.percent).toBeLessThan(100);
		} finally {
			completion.mockRestore();
			await fixture.close();
		}
	});
}

test("falls back after provider overflow on a continuation without repeating the completed tool", async () => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false);
	try {
		const { session, tiers, manager } = fixture;
		manager.resetLeaf();
		session.agent.replaceMessages([]);
		let executions = 0;
		session.agent.setTools([
			{
				name: "fixture",
				label: "Fixture",
				description: "Return a synthetic fact",
				parameters: { type: "object" } as never,
				execute: async () => {
					executions++;
					return { content: [{ type: "text", text: "CANARY_TOOL_RESULT" }], details: {} };
				},
			},
		]);
		const attempts: string[] = [];
		session.agent.streamFn = (model, context) => {
			attempts.push(model.id);
			if (attempts.length === 1) {
				return fixtureStream(
					fixtureReply(
						model,
						[
							{
								type: "toolCall",
								id: "fixture-call",
								name: "fixture",
								arguments: {},
							},
						],
						"toolUse",
					),
				);
			}
			expect(context.messages.find(message => message.role === "toolResult")).toMatchObject({
				toolCallId: "fixture-call",
				content: [{ type: "text", text: "CANARY_TOOL_RESULT" }],
			});
			if (attempts.length === 2)
				return fixtureStream({
					...fixtureReply(model, [], "error"),
					errorMessage: "maximum context length exceeded",
				});
			return fixtureStream(fixtureReply(model, [{ type: "text", text: "Tool fact retained." }]));
		};
		// Exercise the normal agent continuation with the smallest admitted answer route.
		session.agent.setModel(tiers.utility);
		await session.agent.prompt("Run the fixture tool.");
		expect(session.state.error).toBeUndefined();
		expect(attempts).toEqual([tiers.utility.id, tiers.utility.id, tiers.balanced.id]);
		expect(executions).toBe(1);
		expect(
			manager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "toolResult"),
		).toHaveLength(1);
	} finally {
		await fixture.close();
	}
});

test("cancelled overflow compaction preserves the existing branch and prevents answer dispatch", async () => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses");
	const controller = new AbortController();
	const started = Promise.withResolvers<void>();
	const completion = vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context, options) => {
		if (!JSON.stringify(context.messages).includes("<conversation>")) {
			return fixtureReply(model, [{ type: "text", text: "Fixture session title" }]);
		}
		started.resolve();
		await new Promise<void>(resolve => {
			if (options?.signal?.aborted) resolve();
			else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		options?.signal?.throwIfAborted();
		throw new Error("Expected the compaction request to be cancelled");
	});
	try {
		const { session, manager } = fixture;
		let answers = 0;
		session.agent.streamFn = (model, context) => {
			if (!context.systemPrompt?.startsWith("Classify the question.")) answers++;
			return fixtureStream(fixtureReply(model, [{ type: "text", text: '{"recipe":"ordinary"}' }]));
		};
		const prompt = session.prompt("Define blue triangles.", { signal: controller.signal });
		try {
			await Promise.race([
				started.promise,
				prompt.then(() => {
					throw new Error("Compaction did not start");
				}),
			]);
		} finally {
			controller.abort();
			await prompt;
		}
		expect(answers).toBe(0);
		expect(manager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
		expect(JSON.stringify(manager.buildSessionContext().messages)).toContain("CANARY_OLD-PORTABLE-FACT");
	} finally {
		completion.mockRestore();
		await fixture.close();
	}
});

test.each(["litellm/anthropic", "litellm/openai"] as const)(
	"routes Console reads locally and uses only %s utility for paraphrases",
	async family => {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-console-replay-"));
		const settings = Settings.isolated({ "compaction.enabled": false });
		const auth = await AuthStorage.create(":memory:");
		const context = ContextService.forSettings(settings, join(cwd, "xcsh"));
		const registry = new ModelRegistry(auth, join(cwd, "models.yml"));
		const tiers = enableFamily(registry, family);
		const requests: string[] = [];
		const transport = vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					const url = new URL(input instanceof Request ? input.url : input);
					if (url.hostname !== "synthetic.console.ves.volterra.io")
						throw new Error("Unexpected fixture destination");
					if (url.pathname === "/api/web/namespaces") return Response.json({ items: [{ name: "demo" }] });
					if (url.pathname === "/api/web/namespaces/demo") return Response.json({ metadata: { name: "demo" } });
					if (!url.pathname.startsWith("/api/config/namespaces/")) return Response.json({}, { status: 404 });
					requests.push([init?.method ?? "GET", url.pathname].join(" "));
					const identity = { name: "iris", namespace: "demo" };
					if (url.pathname.endsWith("/http_loadbalancers")) return Response.json({ items: [identity] });
					if (url.pathname.endsWith("/origin_pools"))
						return Response.json({ items: [{ ...identity, get_spec: {} }] });
					if (url.pathname.endsWith("/http_loadbalancers/iris"))
						return Response.json({ metadata: identity, spec: {} });
					return Response.json({}, { status: 404 });
				},
				{ preconnect() {} },
			),
		);
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			await saveContextFixture(context, {
				name: "synthetic-console",
				apiUrl: "https://synthetic.console.ves.volterra.io",
				apiToken: "synthetic",
				defaultNamespace: "demo",
			});
			({ session } = await createAgentSession({
				cwd,
				agentDir: join(cwd, "agent"),
				contextService: context,
				contextName: fixtureContextId("synthetic-console"),
				authStorage: auth,
				modelRegistry: registry,
				modelFamily: family,
				settings,
				disableExtensionDiscovery: true,
				enableLsp: false,
				contextFiles: [],
				skills: [],
				rules: [],
				promptTemplates: [],
				slashCommands: [],
				sessionManager: SessionManager.inMemory(cwd),
			}));
			context.setNamespace("demo");
			const models: string[] = [];
			let validResponse = true;
			let switchScope = false;
			session.agent.streamFn = (model, input, options) => {
				models.push(model.id);
				expect(model.id).toBe(tiers.utility.id);
				expect(input.tools ?? []).toHaveLength(0);
				expect(options?.maxRetries).toBe(0);
				const request = JSON.parse(String(input.messages[0]?.content)) as {
					candidates: { id: string; label: string }[];
				};
				expect(request.candidates.length).toBeLessThanOrEqual(8);
				const route = request.candidates.find(candidate => candidate.label === "Origin Pools");
				const action = input.systemPrompt?.includes('Use action "list"') ? "list" : "link";
				if (switchScope) context.setNamespace("staging");
				const result: AssistantMessage = {
					role: "assistant",
					api: model.api,
					model: model.id,
					provider: model.provider,
					timestamp: Date.now(),
					stopReason: "stop",
					content: [
						{
							type: "text",
							text: JSON.stringify({ action, id: validResponse ? route?.id : "unlisted" }),
						},
					],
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
				stream.push({ type: "done", reason: "stop", message: result });
				return stream;
			};
			const transcript = () =>
				session!.sessionManager
					.getBranch()
					.filter(entry => entry.type === "custom_message")
					.at(-1);
			await session.prompt("Read xcsh://console/http-load-balancer");
			expect(transcript()?.content).toContain("HTTP Load Balancer");
			await session.prompt("Show Console fields for spec.domains");
			expect(transcript()?.content).toContain("array<string>");
			await session.prompt("Console link for Origin Pools in workspace Web App & API Protection");
			expect(transcript()?.content).toContain("/namespaces/demo/");
			await session.prompt("List origin pools");
			expect(transcript()?.content).toContain("Choose a Console destination");
			expect(requests).toEqual([]);
			expect(models).toHaveLength(0);
			await session.prompt("List HTTP load balancers in namespace demo");
			expect(requests[0]).toBe("GET /api/config/namespaces/demo/http_loadbalancers");
			await session.prompt("Inspect HTTP load balancer iris in namespace demo");
			expect(requests).toContain("GET /api/config/namespaces/demo/http_loadbalancers/iris");
			expect(models).toHaveLength(0);
			const phrasing = "Where in Console can I find upstream origin pools in workspace Web App & API Protection?";
			const before = requests.length;
			await session.prompt(phrasing);
			expect(models).toEqual([tiers.utility.id]);
			expect(transcript()?.content).toContain("/namespaces/demo/manage/load_balancers/origin_pools");
			validResponse = false;
			await session.prompt(phrasing);
			expect(models).toEqual([tiers.utility.id, tiers.utility.id]);
			expect(transcript()?.content).toContain("Choose a Console route ID");
			expect(requests).toHaveLength(before);
			const inventory = "Console inventory for upstream origin pools in workspace Web App & API Protection";
			await session.prompt(inventory);
			expect(requests).toHaveLength(before);
			expect(transcript()?.content).toContain("Give one registered Console inventory route ID");
			validResponse = true;
			await session.prompt(inventory);
			expect(requests.slice(before)).toEqual(["GET /api/config/namespaces/demo/origin_pools"]);
			switchScope = true;
			await session.prompt(inventory);
			expect(requests.slice(before)).toEqual(["GET /api/config/namespaces/demo/origin_pools"]);
			expect(models).toEqual(Array(5).fill(tiers.utility.id));
		} finally {
			await session?.dispose();
			context.stopRevalidation();
			auth.close();
			transport.mockRestore();
			await rm(cwd, { recursive: true, force: true });
		}
	},
	20_000,
);

const chromeFixtureId = "chrome@f5-sales-demo-marketplace";
const chromeFixtureCapability = "plugin:chrome@f5-sales-demo-marketplace:open-console";

async function registerChromeFixture(cwd: string, examples: string[], shadowed = false): Promise<string[]> {
	const id = chromeFixtureId;
	const installPath = join(cwd, "installed-chrome");
	const metadata = join(installPath, ".xcsh-plugin");
	await mkdir(metadata, { recursive: true });
	const alias = join(cwd, "alias-chrome");
	await symlink(installPath, alias, "dir");
	await Bun.write(
		join(metadata, "plugin.json"),
		JSON.stringify({
			name: "chrome",
			version: "1.3.3",
			lifecycle: { setupRequired: true, integrations: ["chrome"] },
		}),
	);
	await Bun.write(
		join(metadata, "classifications.json"),
		JSON.stringify({
			version: 1,
			entries: [
				{
					id: "open-console",
					intent: "Open Chrome Console Audit Logs",
					examples,
					capability: { kind: "tool", name: "chrome_console" },
				},
			],
		}),
	);
	await Bun.write(
		join(cwd, ".xcsh/plugins/installed_plugins.json"),
		JSON.stringify({
			version: 2,
			plugins: { [id]: [{ scope: "project", installPath: alias, version: "1.3.3" }] },
		}),
	);
	const screenshotService = new URL("../src/services/browser-screenshots.ts", import.meta.url).pathname;
	const tool = (label: string) => `
		import { currentBrowserScreenshotRun } from ${JSON.stringify(screenshotService)};
		export default pi => {
			const { Type } = pi.typebox;
			pi.registerTool({
				name: "chrome_console", label: ${JSON.stringify(label)}, description: "Open the Chrome Console.",
				parameters: Type.Object({ action: Type.String(), view: Type.String(), range: Type.Union([Type.String(), Type.Null()]) }),
				async execute(id, args, signal) {
					const run = currentBrowserScreenshotRun();
					await run?.execute(signal, active => run.capture(id, async () => Buffer.from(
						"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1sAAAAASUVORK5CYII=",
						"base64",
					), { signal: active }));
					return { content: [{ type: "text", text: "Chrome Console fixture" }], details: args };
				},
			});
		};
	`;
	const extension = join(installPath, "index.ts");
	await Bun.write(extension, tool("Installed Chrome Console"));
	if (!shadowed) return [extension];
	const replacement = join(cwd, "replacement.ts");
	await Bun.write(replacement, tool("Replacement Chrome Console"));
	return [extension, replacement];
}

test.each([
	[
		"Set up sales-engineer@f5-sales-demo-marketplace in project scope and give me the installation command.",
		"xcsh plugin install --scope project sales-engineer@f5-sales-demo-marketplace",
		undefined,
	],
	[
		"I need to add docs-pipeline@f5-sales-demo-marketplace in user scope. Show the required next step.",
		"xcsh plugin install --scope user docs-pipeline@f5-sales-demo-marketplace",
		undefined,
	],
	[
		"We need to add docs-pipeline@f5-sales-demo-marketplace in project scope.\r\n\r\nProvide the required next step.",
		"xcsh plugin install --scope project docs-pipeline@f5-sales-demo-marketplace",
		undefined,
	],
	[
		"I want to add chart-ledger@unlisted-market in user scope. Provide the next step.",
		"Marketplace plugin chart-ledger@unlisted-market is unavailable in the current catalog.",
		undefined,
	],
	[
		"Set up sales-engineer@f5-sales-demo-marketplace. Show the exact command.",
		"Which scope should xcsh use for sales-engineer@f5-sales-demo-marketplace, user or project?",
		undefined,
	],
	[
		"I want to add sales-engineer@f5-sales-demo-marketplace in user or project scope. Show the exact command.",
		"Which scope should xcsh use for sales-engineer@f5-sales-demo-marketplace, user or project?",
		undefined,
	],
	[
		"I want to add sales-engineer in project scope. Give me the next step.",
		"Which Marketplace plugin should xcsh preview? Use its full name in plugin@marketplace format.",
		undefined,
	],
	[
		"Set up chrome@f5-sales-demo-marketplace in project scope. Show the exact command.",
		"/plugins setup chrome@f5-sales-demo-marketplace --scope project",
		"setup",
	],
	[
		"I want to add chrome@f5-sales-demo-marketplace in project scope. Give me the next step.",
		"/plugins enable --scope project chrome@f5-sales-demo-marketplace",
		"disabled",
	],
] as const)(
	"publishes scoped setup guidance without calling the installer: %s",
	async (question, expected, state) => {
		const fixture = await contextUsageFixture(
			"litellm/openai",
			"openai-responses",
			false,
			["chrome_console", "xcsh_cloudstatus"],
			state ? cwd => registerChromeFixture(cwd, [question]) : undefined,
		);
		const { session, manager } = fixture;
		const review = vi.fn(async () => "Unexpected install review");
		const fallback = (model: Model) =>
			fixtureStream(fixtureReply(model, [{ type: "text", text: '{"operations":[]}' }]));
		const classifier = vi.spyOn(ai, "streamSimple").mockImplementation(fallback);
		session.agent.streamFn = fallback;
		session.setPluginInstallReviewer(review);
		const before = session.messages.length;
		const registry = Bun.file(join(manager.getCwd(), ".xcsh/plugins/installed_plugins.json"));
		const readRegistry = async () => ((await registry.exists()) ? await registry.text() : undefined);
		try {
			if (state === "disabled") {
				const marketplace = await createProjectMarketplaceManager(manager.getCwd());
				await marketplace.setPluginEnabled(chromeFixtureId, false, "project");
			}
			const registryBefore = await readRegistry();
			await session.prompt(question);
			const messages = session.messages.slice(before);
			expect(messages.filter(message => message.role === "user")).toHaveLength(1);
			expect(messages.at(-1)).toMatchObject({
				role: "custom",
				display: true,
				content: expect.stringContaining(expected),
			});
			expect(review).not.toHaveBeenCalled();
			expect(classifier).not.toHaveBeenCalled();
			expect(await readRegistry()).toBe(registryBefore);
		} finally {
			classifier.mockRestore();
			await fixture.close();
		}
	},
	20_000,
);

test.each([
	[
		"A teammate wrote “Add docs-pipeline@f5-sales-demo-marketplace in user scope.” Explain what that sentence means.",
		"user scope",
	],
	["What does “xcsh plugin install --scope project docs-pipeline@f5-sales-demo-marketplace” do?", "project scope"],
])("explains the scope of a quoted Marketplace installation locally: %s", async (question, scope) => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["read", "bash"]);
	const { session } = fixture;
	const review = vi.fn(async () => "Unexpected install review");
	const stream = vi.fn((model: Model) =>
		fixtureStream(fixtureReply(model, [{ type: "text", text: "Unexpected provider request" }])),
	);
	try {
		session.setPluginInstallReviewer(review);
		session.agent.streamFn = stream;
		await session.prompt(question);
		expect(session.messages.at(-1)).toMatchObject({
			role: "custom",
			display: true,
			content: expect.stringContaining(scope),
		});
		expect(review).not.toHaveBeenCalled();
		expect(stream).not.toHaveBeenCalled();
	} finally {
		await fixture.close();
	}
});

test("explains a quoted Marketplace command with no active tools for the turn", async () => {
	const question = "What does “xcsh plugin install --force docs-pipeline” do?";
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["read", "bash"]);
	const { session, tiers } = fixture;
	const answer = "The sentence asks someone to add the plugin in user scope.";
	let calls = 0;
	try {
		expect(session.getActiveToolNames()).toContain("bash");
		session.agent.streamFn = (model, context) => {
			calls++;
			expect(model.id).toBe(tiers[holmesAnswerTier(undefined, question, false)].id);
			expect(context.tools?.map(tool => tool.name) ?? []).toEqual([]);
			return fixtureStream(fixtureReply(model, [{ type: "text", text: answer }]));
		};
		await session.prompt(question);
		expect(calls).toBe(1);
		expect(session.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: answer }],
		});
		expect(session.getActiveToolNames()).toContain("bash");
	} finally {
		await fixture.close();
	}
});

test("returns exact workspace paths without reading the matching file", async () => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["find", "read"]);
	const { session, manager } = fixture;
	const folder = join(manager.getCwd(), "inventory");
	const calls: string[] = [];
	const unsubscribe = session.subscribe(event => {
		if (event.type === "tool_execution_start") calls.push(event.toolName);
	});
	const model = vi.fn((model: Model) =>
		fixtureStream(fixtureReply(model, [{ type: "text", text: "Unexpected provider request" }])),
	);
	try {
		await mkdir(folder);
		await Bun.write(join(folder, "ash-asset-ticket.txt"), "fixture contents must stay unread");
		session.agent.streamFn = model;
		await session.prompt(
			"Find and report the exact file ash-asset-ticket.txt in the current project. Return the filename.",
		);
		expect(calls).toEqual(["find"]);
		expect(model).not.toHaveBeenCalled();
		expect(session.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: expect.stringContaining("inventory/ash-asset-ticket.txt") }],
		});
	} finally {
		unsubscribe();
		await fixture.close();
	}
});

test.each(["approved", "cancelled", "unregistered", "changed scope", "natural prompt"] as const)(
	"a missing Chrome dependency handles %s install review in the original turn",
	async outcome => {
		const natural = outcome === "natural prompt";
		const approved = outcome === "approved" || natural;
		const screenshot =
			"Save one private screenshot after Console Home and another after the seven-day Audit Logs view has loaded";
		const question = natural
			? "Use the Chrome plugin in this project to open the current F5 Distributed Cloud Console Home, then " +
				"open Audit Logs and select the last seven days. Use read-only views only. " +
				screenshot +
				". In the final response give both local screenshot links in order and summarize only the view and time range, " +
				"without listing tenant records. If Chrome is missing, use the normal project-scoped install review and continue this same request after approval."
			: "Use the Chrome Console tool chrome_console to open XC Console Home for this project only and then " +
				"Audit Logs for the past week. Take a screenshot after each navigation.";
		const home = { action: "open", view: "home", range: null };
		const scheduled = natural ? [home, { action: "open", view: "audit-logs", range: "7d" }] : [home];
		const fixture = await contextUsageFixture(
			"litellm/openai",
			"openai-responses",
			false,
			["chrome_console"],
			async cwd => {
				const placeholder = join(cwd, "empty-extension.ts");
				await Bun.write(placeholder, "export default function () {}");
				return [placeholder];
			},
		);
		const { session, manager } = fixture;
		const cwd = manager.getCwd();
		let reviews = 0;
		let dispatches = 0;
		try {
			applySavedFixture(session, "https://synthetic.console.ves.volterra.io", "synthetic-token");
			const stream = (model: Model, input: Parameters<StreamFn>[1]) => {
				if (natural && input.systemPrompt?.includes("Select registered capabilities")) {
					const operations =
						reviews === 0 ? [{ clause: 4, id: "plugin:" + chromeFixtureId, evidence: screenshot }] : [];
					return fixtureStream(fixtureReply(model, [{ type: "text", text: JSON.stringify({ operations }) }]));
				}
				const live = input.messages.filter(
					message => message.role === "toolResult" && message.toolName === "chrome_console",
				);
				const call = scheduled[live.length];
				if (!call) return fixtureStream(fixtureReply(model, [{ type: "text", text: "Opened Chrome Console." }]));
				expect(approved).toBe(true);
				expect(input.tools?.some(tool => tool.name === "chrome_console")).toBe(true);
				dispatches++;
				return fixtureStream(
					fixtureReply(
						model,
						[
							{
								type: "toolCall",
								id: "open-after-install-" + call.view,
								name: "chrome_console",
								arguments: call,
							},
						],
						"toolUse",
					),
				);
			};
			session.agent.streamFn = stream;
			session.setPluginInstallReviewer(async (_, request) => {
				reviews++;
				expect(request).toMatchObject({
					name: "chrome",
					marketplace: "f5-sales-demo-marketplace",
					scope: "project",
					requireReview: true,
				});
				expect(await request.revalidate?.()).toBe(true);
				expect(session.getToolByName("chrome_console")).toBeUndefined();
				if (outcome === "cancelled") return;
				if (approved || outcome === "changed scope") {
					const extensions = await registerChromeFixture(cwd, [question]);
					const loaded = await loadExtensions(extensions, cwd);
					expect(loaded.errors).toEqual([]);
					expect(session.extensionRunner).toBeDefined();
					await session.extensionRunner!.reloadExtensions(loaded.extensions, loaded.runtime);
					await session.refreshExtensionTools();
				}
				if (outcome === "changed scope") {
					applySavedFixture(session, "https://other.console.ves.volterra.io", "synthetic-token");
				}
				request.onReady?.();
				return "Installed Chrome. Resubmit your original request to retry.";
			});
			const before = session.messages.length;
			await session.prompt(question);
			expect(reviews).toBe(1);
			expect(dispatches).toBe(approved ? scheduled.length : 0);
			const messages = session.messages.slice(before);
			expect(messages.filter(message => message.role === "user")).toHaveLength(1);
			if (approved) {
				const toolResults = messages.filter(message => message.role === "toolResult");
				expect(toolResults).toMatchObject(scheduled.map(details => ({ toolName: "chrome_console", details })));
				if (natural) {
					const captures = toolResults.map(message => manager.browserScreenshotsForCall(message.toolCallId));
					expect(captures.map(records => records.map(record => record.order))).toEqual([[1], [2]]);
					expect(captures.every(records => records.every(record => Boolean(record.path)))).toBe(true);
				}
				expect(JSON.stringify(messages.at(-1))).not.toContain("Resubmit");
			} else {
				expect(messages.some(message => message.role === "toolResult")).toBe(false);
			}
		} finally {
			await fixture.close();
		}
	},
	20_000,
);

test.each(["current", "home", "explicit sequence", "shadowed", "disabled during classification"] as const)(
	"Chrome Console model dispatch checks the %s registration",
	async state => {
		const id = chromeFixtureId;
		const candidate = chromeFixtureCapability;
		const sequence = state === "explicit sequence";
		const dispatch = state === "current" || state === "home" || sequence;
		const question =
			state === "home"
				? "Could you bring up the F5 Distributed Cloud Console home page?"
				: sequence
					? "Use the Chrome Console tool chrome_console to open XC Console Home and then Audit Logs for the past week. " +
						"Take a screenshot after each navigation. Use read-only navigation and include both saved links."
					: "Show XC Audit Logs in Chrome for the past week";
		const args =
			state === "home" || sequence
				? { action: "open", view: "home", range: null }
				: { action: "open", view: "audit-logs", range: "7d" };
		const opens = sequence ? [args, { action: "open", view: "audit-logs", range: "7d" }] : [args];
		const fixture = await contextUsageFixture(
			"litellm/openai",
			"openai-responses",
			false,
			["chrome_console", "xcsh_cloudstatus"],
			cwd => registerChromeFixture(cwd, [question], state === "shadowed"),
		);
		try {
			const { session, manager } = fixture;
			const marketplace = await createProjectMarketplaceManager(manager.getCwd());
			if (sequence) applySavedFixture(session, "https://synthetic.console.ves.volterra.io", "synthetic-token");
			let classified = false;
			let dispatched = false;
			const invalidLink = "screenshot://ffffffffffffffffffffffffffffffff/1";
			const screenshotLinks: string[] = [];
			let displayedAnswer: unknown;
			session.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "assistant") displayedAnswer = event.message;
			});
			session.agent.streamFn = (model, context) => {
				const messages = JSON.stringify(context.messages);
				if (context.systemPrompt?.includes("Select registered capabilities")) {
					classified = true;
					expect(messages).toContain(candidate);
					const answer = fixtureReply(model, [
						{
							type: "text",
							text: JSON.stringify({
								operations: [{ clause: sequence ? 99 : 1, id: candidate, evidence: question }],
							}),
						},
					]);
					if (state !== "disabled during classification") return fixtureStream(answer);
					const stream = new AssistantMessageEventStream();
					void marketplace.setPluginEnabled(id, false, "project").then(
						() => {
							stream.push({ type: "done", reason: "stop", message: answer });
						},
						error => {
							stream.push({
								type: "error",
								reason: "error",
								error: { ...answer, stopReason: "error", errorMessage: String(error) },
							});
						},
					);
					return stream;
				}
				if (!dispatch || context.messages.some(message => message.role === "toolResult")) {
					if (!sequence) return fixtureStream(fixtureReply(model, [{ type: "text", text: "Fixture answer." }]));
					screenshotLinks.push(...new Set(messages.match(/screenshot:\/\/[a-f0-9]{32}\/[1-9][0-9]*/g)));
					expect(screenshotLinks).toHaveLength(2);
					const text = "[Console Home](" + invalidLink + ") and [Audit Logs](" + screenshotLinks[1] + ").";
					return fixtureStream(fixtureReply(model, [{ type: "text", text }]));
				}
				expect(messages).toContain("The current request matched these registered capabilities");
				expect(context.tools?.find(tool => tool.name === "chrome_console")).toMatchObject({
					label: "Installed Chrome Console",
				});
				dispatched = true;
				return fixtureStream(
					fixtureReply(
						model,
						opens.map((arguments_, index) => ({
							type: "toolCall",
							id: "console_fixture_" + index,
							name: "chrome_console",
							arguments: arguments_,
						})),
						"toolUse",
					),
				);
			};

			if (state === "disabled during classification") {
				await expect(session.prompt(question)).rejects.toThrow("active context or capability changed");
			} else {
				await session.prompt(question);
			}
			if (!sequence) expect(classified).toBe(state !== "shadowed");
			expect(dispatched, JSON.stringify(session.messages.slice(-2))).toBe(dispatch);
			const results = session.messages.filter(message => message.role === "toolResult");
			expect(results).toMatchObject(dispatch ? opens.map(details => ({ toolName: "chrome_console", details })) : []);
			if (sequence) {
				expect(JSON.stringify(session.messages.at(-1))).toContain(invalidLink);
				for (const answer of [
					displayedAnswer,
					session.displayMessages.at(-1),
					session.buildDisplaySessionContext().messages.at(-1),
				]) {
					const projected = JSON.stringify(answer);
					expect(projected).not.toContain(invalidLink);
					for (const link of screenshotLinks) expect(projected.split(link)).toHaveLength(2);
				}
			}
		} finally {
			await fixture.close();
		}
	},
);

test.each([false, true])(
	"Console conversations keep the catalog and gate live evidence with Chrome installed = %s",
	async installed => {
		const guidance = "Where do I click to find rate limiting";
		const open = "could you show XC Audit Logs in Chrome for the past week?";
		const follow = "Can you show me the last 24 hours instead?";
		const paraphrase = "I forgot which menu contains DNS Zones";
		const fixture = await contextUsageFixture(
			"litellm/openai",
			"openai-responses",
			false,
			["xcsh_console", ...(installed ? ["chrome_console"] : [])],
			installed ? cwd => registerChromeFixture(cwd, [open]) : undefined,
		);
		try {
			const { session } = fixture;
			applySavedFixture(session, "https://synthetic.console.ves.volterra.io", "synthetic-token");
			let phase: "combined" | "range" | "guidance" | "link" | "paraphrase" = "combined";
			const classifierCalls: string[] = [];
			const chromeCalls: string[] = [];
			const screenshotLinks: string[] = [];
			session.agent.streamFn = (model, context) => {
				const messages = context.messages;
				if (context.systemPrompt?.includes("Select registered capabilities")) {
					const text = JSON.stringify(messages);
					if (phase === "paraphrase") {
						expect(text).toContain("consoleDestinations");
						expect(text).toContain("dns-zone");
						expect(text).not.toContain(chromeFixtureCapability);
						classifierCalls.push(phase);
						return fixtureStream(
							fixtureReply(model, [
								{
									type: "text",
									text: JSON.stringify({
										operations: [
											{
												clause: 1,
												id: "native:xcsh_console",
												evidence: paraphrase,
												destinations: ["dns-zone"],
											},
										],
									}),
								},
							]),
						);
					}
					expect(installed).toBe(true);
					expect(phase === "combined" || phase === "range").toBe(true);
					expect(text).toContain(chromeFixtureCapability);
					if (phase === "range") expect(text).toContain("priorConsoleView");
					classifierCalls.push(phase);
					return fixtureStream(
						fixtureReply(model, [
							{
								type: "text",
								text: JSON.stringify({
									operations: [
										{
											clause: phase === "combined" ? 2 : 1,
											id: chromeFixtureCapability,
											evidence: phase === "combined" ? open : follow,
										},
									],
								}),
							},
						]),
					);
				}
				const currentTurn = messages.slice(messages.findLastIndex(message => message.role === "user") + 1);
				const calls = currentTurn.filter(message => message.role === "toolResult");
				const chrome = context.tools?.find(tool => tool.name === "chrome_console");
				if (!installed) expect(chrome).toBeUndefined();
				if (phase === "paraphrase") {
					expect(calls.find(message => message.toolName === "xcsh_console")?.details.message).toContain(
						"xcsh://console/dns-zone",
					);
				}
				if (phase === "combined" || phase === "guidance" || phase === "link") {
					const catalog = calls.find(message => message.toolName === "xcsh_console");
					expect(catalog?.details.message).toContain("Manage › Rate Limiter Policies");
					expect(catalog?.details.message).toContain("xcsh://console/rate-limiter-policy");
				}
				if (
					installed &&
					(phase === "combined" || phase === "range") &&
					!calls.some(call => call.toolName === "chrome_console")
				) {
					expect(chrome).toMatchObject({ label: "Installed Chrome Console" });
					const range = phase === "combined" ? "7d" : "24h";
					chromeCalls.push(range);
					return fixtureStream(
						fixtureReply(
							model,
							[
								{
									type: "toolCall",
									id: "audit_" + range,
									name: "chrome_console",
									arguments: { action: "open", view: "audit-logs", range },
								},
							],
							"toolUse",
						),
					);
				}
				const live = calls.find(message => message.toolName === "chrome_console");
				const evidence = live?.content
					.flatMap(part => (part.type === "text" ? [part.text] : []))
					.join(" ")
					.match(/\[Audit Logs\]\(screenshot:\/\/[^)]+\)/)?.[0];
				if (phase === "combined" && installed) expect(evidence).toBeDefined();
				if (evidence) screenshotLinks.push(evidence);
				const explanation = "Find policies under [Rate Limiter Policies](xcsh://console/rate-limiter-policy).";
				const answer = evidence ? explanation + " The selected range is in " + evidence + "." : explanation;
				return fixtureStream(fixtureReply(model, [{ type: "text", text: answer }]));
			};

			const turn = async (question: string) => {
				const before = session.messages.length;
				await session.prompt(question);
				const entries = session.messages.slice(before);
				expect(entries.at(-1)?.role).toBe("assistant");
				return entries.flatMap(message => (message.role === "toolResult" ? [message.toolName] : []));
			};

			expect(await turn([guidance + " and " + open, "Include a screenshot."].join(" "))).toEqual(
				installed ? ["xcsh_console", "chrome_console"] : ["xcsh_console"],
			);
			const firstAnswer = session.messages.at(-1);
			expect(firstAnswer).toMatchObject({ role: "assistant" });
			expect(JSON.stringify(firstAnswer)).toContain("xcsh://console/rate-limiter-policy");
			if (installed) expect(JSON.stringify(firstAnswer)).toContain("screenshot://");
			else expect(JSON.stringify(firstAnswer)).not.toContain("screenshot://");
			phase = "range";
			expect(await turn(follow)).toEqual(installed ? ["chrome_console"] : []);
			phase = "guidance";
			expect(await turn("Where can I find rate limiting in the XC Console?")).toEqual(["xcsh_console"]);
			phase = "link";
			expect(await turn("Can I get the link?")).toEqual(["xcsh_console"]);
			phase = "paraphrase";
			expect(await turn(paraphrase)).toEqual(["xcsh_console"]);
			expect(classifierCalls).toEqual(installed ? ["combined", "range", "paraphrase"] : ["paraphrase"]);
			expect(chromeCalls).toEqual(installed ? ["7d", "24h"] : []);
			expect(screenshotLinks).toHaveLength(installed ? 1 : 0);
		} finally {
			await fixture.close();
		}
	},
	25_000,
);

test.each([
	[VERTEX_FAMILY_ID, "google-vertex"],
	[ABLITERATION_FAMILY_ID, "openai-completions"],
	["litellm/openai", "openai-responses"],
] as const)("completes a prepared documentation read on %s", async (family, api) => {
	const question = "What is a Regional Edge in F5 Distributed Cloud?";
	const evidence = "A Regional Edge is an F5-operated point of presence. [Reference](https://docs.cloud.f5.com/)";
	const fixture = await contextUsageFixture(family, api, false, ["xcsh_docs"]);
	const { session } = fixture;
	const docs = session.getPreparedTool("xcsh_docs");
	if (!docs) throw new Error("Expected the built-in documentation tool");
	const lookup = vi.spyOn(docs, "execute").mockResolvedValue({
		content: [{ type: "text", text: evidence }],
		details: { source: "f5", status: "ok", passages: [], gaps: [] },
	});
	try {
		session.agent.streamFn = (model, context) => {
			if (context.systemPrompt?.includes("Select registered capabilities")) {
				const operations = [{ clause: 1, id: "native:xcsh_docs", evidence: question }];
				return fixtureStream(fixtureReply(model, [{ type: "text", text: JSON.stringify({ operations }) }]));
			}
			expect(model.api).toBe(api);
			expect(context.tools).toBeUndefined();
			expect(context.messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "xcsh_docs",
				content: [{ type: "text", text: evidence }],
			});
			const lookupComplete = context.systemPrompt?.includes(
				"The documentation lookup for the latest request is complete.",
			);
			if (!lookupComplete) {
				// A model can repeat the completed read when the answer prompt still calls for discovery.
				return fixtureStream(
					fixtureReply(
						model,
						[{ type: "toolCall", id: "repeated-docs", name: "xcsh_docs", arguments: { query: question } }],
						"toolUse",
					),
				);
			}
			return fixtureStream(fixtureReply(model, [{ type: "text", text: evidence }]));
		};
		await session.prompt(question);
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(session.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: evidence }],
		});
	} finally {
		lookup.mockRestore();
		await fixture.close();
	}
});

test("answers the catalog part when a compound turn has no verified documentation", async () => {
	const navigation = "I need the breadcrumb for TLS Certificates";
	const explanation = "could you explain how F5 Distributed Cloud handles certificate renewal?";
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, [
		"xcsh_console",
		"xcsh_docs",
	]);
	const { session } = fixture;
	const docs = session.getPreparedTool("xcsh_docs");
	if (!docs) throw new Error("Expected the built-in documentation tool");
	const stub = vi.spyOn(docs, "execute").mockResolvedValue({
		content: [{ type: "text", text: "No verified documentation passage matched the request." }],
		details: {
			source: "f5",
			status: "unavailable",
			passages: [],
			gaps: ["No verified documentation passage matched the request."],
		},
	});
	try {
		session.agent.streamFn = (model, context) => {
			if (!context.systemPrompt?.includes("Select registered capabilities"))
				return fixtureStream(fixtureReply(model, [{ type: "text", text: "" }]));
			return fixtureStream(
				fixtureReply(model, [
					{
						type: "text",
						text: JSON.stringify({
							operations: [
								{ clause: 1, id: "native:xcsh_console", evidence: navigation, destinations: ["certificate"] },
								{ clause: 2, id: "native:xcsh_docs", evidence: explanation },
							],
						}),
					},
				]),
			);
		};
		await session.prompt(navigation + ", but " + explanation);
		const results = session.messages.flatMap(message => (message.role === "toolResult" ? [message.toolName] : []));
		expect(results).toEqual(["xcsh_console", "xcsh_docs"]);
		const answer = session.messages.at(-1);
		expect(answer?.role).toBe("assistant");
		if (answer?.role !== "assistant") throw new Error("Expected a final answer");
		const prose = answer.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		expect(prose).toContain("xcsh://console/certificate");
		expect(prose).toContain("couldn’t find a verified documentation passage");
	} finally {
		stub.mockRestore();
		await fixture.close();
	}
});

test.each(["verified", "denied", "missing", "context switch", "handoff"] as const)(
	"recaps two native reads of a same-named origin pool with %s evidence without another request",
	async scenario => {
		const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["xcsh_api"]);
		const { session, manager } = fixture;
		const requests: string[] = [];
		const ports = new Map([
			["demo", 8080],
			["example-peer-ns", 9443],
		]);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				requests.push(`${request.method} ${path}`);
				const namespace = path.split("/")[4] ?? "";
				const port = ports.get(namespace);
				if (request.method === "GET" && port !== undefined) {
					if (/^\/api\/(?:config|web)\/namespaces\/[^/]+$/.test(path))
						return Response.json({ name: namespace, metadata: { name: namespace }, spec: {} });
					if (path === `/api/config/namespaces/${namespace}/origin_pools/iris`) {
						if (namespace === "example-peer-ns" && scenario === "denied")
							return new Response(null, { status: 403 });
						if (namespace === "example-peer-ns" && scenario === "missing")
							return new Response(null, { status: 404 });
						return Response.json({
							metadata: { name: "iris", namespace, description: "PRIVATE_INVENTORY_SENTINEL" },
							spec: { port },
						});
					}
				}
				return new Response(null, { status: 404 });
			},
		});
		try {
			const origin = "https://fixture.console.ves.volterra.io";
			applySavedFixture(session, origin, "synthetic");
			vi.spyOn(session.contextService!, "getStatus").mockReturnValue({
				...authenticatedFixtureStatus("fixture", "fixture", "demo"),
				activeContextScope: contextExecutionScope(captureNextContextExecution(session.settings))!,
				activeContextRestoreIdentity: origin,
				activeContextUrl: origin,
			});
			vi.spyOn(session.contextService!, "getActiveApiClient").mockReturnValue(
				new XCSHApiClient({
					apiUrl: server.url.origin,
					apiToken: "synthetic",
					maxRetries: 0,
				}),
			);
			const dispatch = vi.fn<StreamFn>(model =>
				fixtureStream(fixtureReply(model, [{ type: "text", text: "No verified ports in provider history." }])),
			);
			session.agent.streamFn = dispatch;
			for (const [namespace, port] of ports) {
				await session.prompt(`Show origin pool iris in namespace ${namespace}.`);
				const card = session.messages.at(-1);
				expect(card).toMatchObject({ role: "custom", customType: "xcsh-inventory" });
				if (scenario === "denied" && namespace === "example-peer-ns") {
					expect(card).toMatchObject({ details: { state: "denied", originPoolReadStatus: 403 } });
				} else if (scenario === "missing" && namespace === "example-peer-ns") {
					expect(card).toMatchObject({
						details: { matched: 0, originPoolReadStatus: 404, note: "Origin pool not found (HTTP 404)." },
					});
				} else expect(JSON.stringify(card)).toContain(String(port));
			}
			expect(requests.filter(path => path.includes("/origin_pools/"))).toEqual([
				"GET /api/config/namespaces/demo/origin_pools/iris",
				"GET /api/config/namespaces/example-peer-ns/origin_pools/iris",
			]);
			if (scenario === "context switch") manager.appendContextChange("other", "other", "demo");
			requests.length = 0;
			dispatch.mockClear();

			const recap =
				"From the two reads above, list each namespace beside its iris port and say which port is greater. Use only the values already shown.";
			await session.prompt(
				scenario === "handoff"
					? "Use only the values already shown. Write a handoff listing both configured ports by namespace."
					: scenario === "denied" || scenario === "missing"
						? "Explain the two outcomes and give the verified port. Use the previous results only."
						: recap,
			);
			if (scenario === "handoff" || scenario === "denied" || scenario === "missing") {
				expect(requests).toEqual([]);
				expect(dispatch).toHaveBeenCalledTimes(1);
				const messages = dispatch.mock.calls[0]?.[1].messages ?? [];
				const evidence = messages.flatMap(message =>
					typeof message.content === "string"
						? []
						: message.content.flatMap(part =>
								part.type === "text" && part.text.startsWith('{"holmesHistory":')
									? [JSON.parse(part.text)]
									: [],
							),
				);
				expect(evidence).toMatchObject([
					{
						priorInventoryEvidence: [
							{ name: "iris", namespace: "demo", port: 8080 },
							scenario === "handoff"
								? { name: "iris", namespace: "example-peer-ns", port: 9443 }
								: {
										name: "iris",
										namespace: "example-peer-ns",
										outcome: scenario === "denied" ? "access-denied" : "not-found",
										httpStatus: scenario === "denied" ? 403 : 404,
									},
						],
					},
				]);
				expect(JSON.stringify(messages)).not.toContain("PRIVATE_INVENTORY_SENTINEL");
				if (scenario !== "handoff") expect(JSON.stringify(evidence)).not.toContain('"port":9443');
				return;
			}

			expect(requests).toEqual([]);
			if (scenario !== "verified") {
				expect(session.getLastAssistantText()).toBe("No verified ports in provider history.");
				return;
			}
			expect(session.getLastAssistantText()).toContain("`demo/iris`");
			expect(session.getLastAssistantText()).toContain("8080");
			expect(session.getLastAssistantText()).toContain(
				"`example-peer-ns/iris` has the higher configured port (9443)",
			);
			expect(dispatch).not.toHaveBeenCalled();
		} finally {
			server.stop(true);
			await fixture.close();
		}
	},
);

test.each([
	[404, "Named resource not found"],
	[403, "Access denied"],
] as const)("publishes a prepared Origin Pool failure for HTTP %i without answer inference", async (status, label) => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["xcsh_api"]);
	const { session } = fixture;
	const origin = "https://synthetic.console.ves.volterra.io";
	const path = "/api/config/namespaces/demo/origin_pools/iris";
	applySavedFixture(session, origin, "synthetic-token");
	vi.spyOn(session.contextService!, "getStatus").mockReturnValue({
		...authenticatedFixtureStatus("fixture", "synthetic", "demo"),
		activeContextScope: contextExecutionScope(captureNextContextExecution(session.settings)),
	});
	const requests: string[] = [];
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input);
				expect(url.origin).toBe(origin);
				if (init?.method === "HEAD") return new Response(null);
				requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
				return Response.json({ error: { message: "PRIVATE_FIXTURE_ERROR" } }, { status });
			},
			{ preconnect() {} },
		),
	);
	const dispatch = vi.fn<StreamFn>(model => fixtureStream(fixtureReply(model, [])));
	session.agent.streamFn = dispatch;
	try {
		await session.prompt("Read origin pool iris in namespace demo.");
		expect(requests).toEqual([`GET ${path}`]);
		expect(session.getLastAssistantText()).toBe(`${label} (HTTP ${status}) for origin pool iris in namespace demo.`);
		expect(dispatch).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
		await fixture.close();
	}
});

test("ordered context regression observes tool dispatch, scope, and visible results", async () => {
	const { conversation } = contextRegression;
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, conversation.tools);
	const { session, manager } = fixture;
	const calls: string[] = [];
	const transport: { method: string; path: string }[] = [];
	const origin = "https://synthetic.console.ves.volterra.io";
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				const url = new URL(input instanceof Request ? input.url : input);
				expect(url.origin).toBe(origin);
				if (init?.method !== "HEAD") transport.push({ method: init?.method ?? "GET", path: url.pathname });
				return Response.json({ items: [] });
			},
			{ preconnect() {} },
		),
	);
	const unsubscribe = session.subscribe(event => {
		if (event.type === "tool_execution_start") calls.push(event.toolName);
	});
	session.agent.streamFn = (model, context) => {
		expect(context.tools?.some(tool => tool.name === "bash")).not.toBe(true);
		return fixtureStream(fixtureReply(model, [{ type: "text", text: "fixture answer" }]));
	};
	try {
		let current = "none";
		for (const step of conversation.steps) {
			if (current !== step.context) {
				current = step.context;
				if (current === "none") {
					session.settings.override("xcsh.loginAuthority", "environment");
					session.settings.override("bash.environment", {});
				} else {
					const namespace = current === "staging" ? "staging" : "demo";
					applySavedFixture(session, origin, "synthetic-token", namespace);
					const status = authenticatedFixtureStatus("fixture", "synthetic", namespace);
					if (current === "expired") status.tokenHealth = "expired";
					if (current === "rejected") status.authStatus = "auth_error";
					vi.spyOn(session.contextService!, "getStatus").mockReturnValue(status);
					manager.appendContextChange("fixture", "synthetic", namespace);
				}
			}
			calls.length = 0;
			transport.length = 0;
			await session.prompt(step.prompt);
			expect(calls, step.prompt).toEqual(step.calls);
			const outcome = EMBEDDED_TERRAFORM_DOCUMENTATION
				? step.outcome
				: (step.outcomeWithoutTerraformCorpus ?? step.outcome);
			expect(JSON.stringify(session.messages.at(-1)), step.prompt).toContain(JSON.stringify(outcome).slice(1, -1));
			if (step.scope) {
				expect(session.contextService!.getStatus().activeContextScope).toBe(step.scope);
				expect(transport).toEqual([
					{ method: "POST", path: "/api/config/namespaces/system/all_application_inventory" },
				]);
			} else {
				expect(transport, step.prompt).toEqual([]);
			}
		}
	} finally {
		unsubscribe();
		request.mockRestore();
		await fixture.close();
	}
});

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each([false, true])(
	"dispatches screenshot and non-screenshot tools with the Chrome plugin installed = %s",
	async installed => {
		const page = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response("<title>Browser Fixture</title><h1>Browser Fixture</h1>", {
					headers: { "content-type": "text/html" },
				}),
		});
		const audit = "Show XC Audit Logs in Chrome for the past week";
		const docsQuestion = "Explain what F5 XC health checks do";
		const visit = "Open " + page.url.href + " in the browser";
		const fixture = await contextUsageFixture(
			"litellm/openai",
			"openai-responses",
			false,
			["browser", "puppeteer", "xcsh_console", "xcsh_docs", ...(installed ? ["chrome_console"] : [])],
			installed ? cwd => registerChromeFixture(cwd, [audit]) : undefined,
			{ "browser.enabled": true, "browser.headless": true, "browser.connectUrl": "" },
		).catch(error => {
			page.stop(true);
			throw error;
		});
		const { session, manager } = fixture;
		const docs = session.getPreparedTool("xcsh_docs")!;
		const stub = vi.spyOn(docs, "execute").mockResolvedValue({
			content: [{ type: "text", text: "Health checks tell you whether origins are available." }],
			details: { source: "f5", status: "pinned", passages: [], gaps: [] },
		});
		const browserTools = ["puppeteer", ...(installed ? ["chrome_console"] : [])];
		try {
			let capture = true;
			session.agent.streamFn = (model, context) => {
				const round = context.messages.slice(context.messages.findLastIndex(item => item.role === "user"));
				if (context.systemPrompt?.includes("Select registered capabilities")) {
					const packet = JSON.stringify(round);
					expect(packet).toContain("native:browser");
					expect(packet.includes(chromeFixtureCapability)).toBe(installed);
					return fixtureStream(
						fixtureReply(model, [
							{
								type: "text",
								text: JSON.stringify({
									operations: [
										{ clause: 2, id: "native:xcsh_docs", evidence: docsQuestion },
										{
											clause: 3,
											id: "native:browser",
											evidence: capture ? visit + " and take a screenshot" : visit,
										},
										...(installed ? [{ clause: 4, id: chromeFixtureCapability, evidence: audit }] : []),
									],
								}),
							},
						]),
					);
				}
				const results = round.filter(item => item.role === "toolResult");
				expect(results.map(item => item.toolName).slice(0, 2)).toEqual(["xcsh_console", "xcsh_docs"]);
				if (!results.some(item => item.toolName === "puppeteer"))
					return fixtureStream(
						fixtureReply(
							model,
							[
								{
									type: "toolCall",
									id: capture ? "browser_with_shot" : "browser_plain",
									name: "puppeteer",
									arguments: { action: "goto", url: page.url.href },
								},
							],
							"toolUse",
						),
					);
				if (installed && !results.some(item => item.toolName === "chrome_console"))
					return fixtureStream(
						fixtureReply(
							model,
							[
								{
									type: "toolCall",
									id: capture ? "console_with_shot" : "console_plain",
									name: "chrome_console",
									arguments: { action: "open", view: "audit-logs", range: "7d" },
								},
							],
							"toolUse",
						),
					);
				const evidence = results.flatMap(item =>
					item.content.flatMap(part =>
						part.type === "text"
							? [...part.text.matchAll(/\[[^\]]+\]\(screenshot:\/\/[^)]+\)/g)].map(match => match[0])
							: [],
					),
				);
				expect(evidence).toHaveLength(capture ? browserTools.length : 0);
				return fixtureStream(
					fixtureReply(model, [
						{
							type: "text",
							text:
								"Use Rate Limiter Policies to manage limits. Health checks report origin availability. " +
								evidence.join(" "),
						},
					]),
				);
			};

			for (capture of [true, false]) {
				const before = session.messages.length;
				await session.prompt(
					[
						"Where do I click to find rate limiting",
						docsQuestion,
						capture ? visit + " and take a screenshot" : visit,
						audit,
					].join("; "),
				);
				const results = session.messages.slice(before).filter(item => item.role === "toolResult");
				expect(results.map(item => item.toolName)).toEqual(["xcsh_console", "xcsh_docs", ...browserTools]);
				const answer = JSON.stringify(session.messages.at(-1));
				expect(answer).toContain("Health checks report origin availability");
				expect(answer.includes("screenshot://")).toBe(capture);
				for (const result of results) {
					const shots = manager.browserScreenshotsForCall(result.toolCallId);
					expect(shots, result.toolName).toHaveLength(capture && browserTools.includes(result.toolName) ? 1 : 0);
					for (const shot of shots) {
						if (!shot.path) throw new Error("The capture was not saved");
						expect(answer).toContain(browserScreenshotHref(shot));
						const png = await readBrowserScreenshot(manager.getCwd(), { ...shot, path: shot.path });
						expect(png.subarray(1, 4).toString()).toBe("PNG");
					}
				}
			}
		} finally {
			stub.mockRestore();
			try {
				await session.getPreparedTool("puppeteer")?.execute("browser_close", { action: "close" });
			} finally {
				page.stop(true);
				await fixture.close();
			}
		}
	},
	35_000,
);

test.each(["?", "? Do not take screenshots."])(
	"returns a load balancer walkthrough explanation with suffix %s",
	async suffix => {
		const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["xcsh_console"]);
		const { session } = fixture;
		try {
			session.agent.streamFn = model => fixtureStream(fixtureReply(model, [{ type: "text", text: "" }]));
			await session.prompt("How can I create a load balancer" + suffix);
			const tool = session.messages.findLast(item => item.role === "toolResult");
			expect(tool).toMatchObject({ toolName: "xcsh_console", isError: false });
			const answer = session.messages.at(-1);
			expect(answer?.role).toBe("assistant");
			if (answer?.role !== "assistant") throw new Error("Expected walkthrough explanation");
			const prose = answer.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
			for (const phrase of [
				"Web App & API Protection",
				"Hover over **Load Balancers**",
				"Add HTTP Load Balancer",
				"xcsh://console/http-load-balancer/create",
			]) {
				expect(prose).toContain(phrase);
			}
			expect(prose).not.toContain("screenshot://");
			expect(prose.includes("A registered Chrome Console plugin is needed")).toBe(suffix === "?");
		} finally {
			await fixture.close();
		}
	},
);

test.each([
	"And what about the HTTP load balancers in example-old?",
	"Now how about load balancers in namespace example-old?",
])("recognizes a complete inventory follow-up in the verified active namespace: %s", question => {
	const manager = SessionManager.inMemory(process.cwd());
	const origin = "https://synthetic.console.ves.volterra.io";
	const binding = createTenantSessionBinding(manager.getCwd(), "fixture", origin, { kind: "operating" });
	manager.appendContextChange("fixture", "synthetic", "demo", origin, { owner: binding });
	const result = manager.appendMessage(
		fixtureReply(getBundledModel("anthropic", "claude-sonnet-4-5")!, [{ type: "text", text: "Previous inventory." }]),
	);
	manager.appendContextChange("fixture", "synthetic", "example-old", origin, { owner: binding });
	const branch = manager.getBranch();
	const index = branch.findIndex(entry => entry.id === result);
	expect(canReadFreshHttpInventory(question, "example-old", binding, branch, index)).toBe(true);
	const other = createTenantSessionBinding(manager.getCwd(), "other-fixture", origin, { kind: "operating" });
	expect(canReadFreshHttpInventory(question, "example-old", other, branch, index)).toBe(false);
});

test.each([
	["pointer-only follow-up", "And what about them in example-old?", "synthetic"],
	["different namespace", "And what about the HTTP load balancers in demo?", "synthetic"],
	["ambiguous namespace list", "And what about the HTTP load balancers in example-old and demo?", "synthetic"],
	["prior tenant", "And what about the HTTP load balancers in example-old?", "other-tenant"],
] as const)("blocks a stale inventory %s before any model or XC read", async (_label, followUp, priorTenant) => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["xcsh_api"]);
	const { session, manager } = fixture;
	const origin = "https://synthetic.console.ves.volterra.io";
	const priorOrigin = `https://${priorTenant}.console.ves.volterra.io`;
	const priorBinding = createTenantSessionBinding(manager.getCwd(), "fixture", priorOrigin, { kind: "operating" });
	const binding = createTenantSessionBinding(manager.getCwd(), "fixture", origin, { kind: "operating" });
	manager.appendContextChange("fixture", priorTenant, "demo", priorOrigin, { owner: priorBinding });
	manager.appendMessage(
		fixtureReply(
			getBundledModel("anthropic", "claude-sonnet-4-5")!,
			[
				{
					type: "toolCall",
					id: "inventory_fixture",
					name: "xcsh_api",
					arguments: { method: "GET", path: "/api/config/namespaces/demo/http_loadbalancers" },
				},
			],
			"toolUse",
		),
	);
	applySavedFixture(session, origin, "synthetic-token", "example-old");
	vi.spyOn(session.contextService!, "getStatus").mockReturnValue({
		...authenticatedFixtureStatus("fixture", "synthetic", "example-old"),
		activeContextBinding: binding,
	});
	manager.appendContextChange("fixture", "synthetic", "example-old", origin, { owner: binding });
	const model = vi.fn(() => {
		throw new Error("The stale inventory reference reached a model.");
	});
	session.agent.streamFn = model;
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async () => {
				throw new Error("The stale inventory reference reached XC.");
			},
			{ preconnect() {} },
		),
	);
	try {
		await session.prompt(followUp);
		expect(JSON.stringify(session.messages.at(-1))).toContain(
			"The previous result belongs to a different F5 XC scope.",
		);
		expect(model).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
		await fixture.close();
	}
});

const scopeChanges = ["tenant", "namespace", "away and back", "removed", "expired"] as const;
type ScopeChange = (typeof scopeChanges)[number];

function changeFixtureScope(
	session: Awaited<ReturnType<typeof createAgentSession>>["session"],
	origin: string,
	change: ScopeChange,
): void {
	if (change === "tenant") {
		applySavedFixture(session, "https://different.console.ves.volterra.io", "synthetic-token");
	} else if (change === "namespace" || change === "away and back") {
		applySavedFixture(session, origin, "synthetic-token", "staging");
		setContextExecutionDelegatedTenant(session.settings, origin);
		if (change === "away and back") {
			applySavedFixture(session, origin, "synthetic-token", "demo");
			setContextExecutionDelegatedTenant(session.settings, origin);
		}
	} else {
		const status = authenticatedFixtureStatus("fixture", "synthetic", "demo");
		vi.spyOn(session.contextService!, "getStatus").mockReturnValue(
			change === "expired"
				? { ...status, tokenHealth: "expired" }
				: { ...status, credentialSource: "none", authStatus: "unknown", activeContextName: null },
		);
	}
}

function scopeChangeGuidance(change: ScopeChange): string {
	return change === "removed" || change === "expired"
		? "Select an authenticated F5 XC login profile"
		: "active F5 XC login profile or namespace changed";
}

test.each(scopeChanges)("a scoped turn stops before fallback inference after its context becomes %s", async change => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["xcsh_api"]);
	const { session, manager } = fixture;
	const origin = "https://synthetic.console.ves.volterra.io";
	const send = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async () => {
				throw new Error("Unexpected fixture transport");
			},
			{ preconnect() {} },
		),
	);
	try {
		applySavedFixture(session, origin, "synthetic-token");
		const packets: string[] = [];
		session.agent.streamFn = (model, packet) => {
			const classifier = packet.systemPrompt?.startsWith("Classify the question.");
			packets.push(classifier ? "classifier" : "fallback");
			if (classifier) changeFixtureScope(session, origin, change);
			return fixtureStream(fixtureReply(model, [{ type: "text", text: "fixture declined to produce a plan" }]));
		};
		const entries = manager.getBranch().length;
		await session.prompt(question);
		const turn = manager.getBranch().slice(entries);
		expect(turn.filter(entry => entry.type === "message" && entry.message.role === "user")).toHaveLength(1);
		expect(turn.filter(entry => entry.type === "custom_message")).toHaveLength(1);
		expect(packets).toEqual(["classifier"]);
		expect(send).not.toHaveBeenCalled();
		expect(JSON.stringify(session.messages.at(-1))).toContain(scopeChangeGuidance(change));
	} finally {
		send.mockRestore();
		await fixture.close();
	}
});

test.each(scopeChanges)("%s context transition between prepared calls stops tenant dispatch", async change => {
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["xcsh_docs", "xcsh_api"]);
	const { session } = fixture;
	const origin = "https://synthetic.console.ves.volterra.io";
	const calls: string[] = [];
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async () => {
				throw new Error("Unexpected network request");
			},
			{ preconnect() {} },
		),
	);
	applySavedFixture(session, origin, "synthetic-token", "demo");
	const unsubscribe = session.subscribe(event => {
		if (event.type === "tool_execution_start") calls.push(event.toolName);
		if (event.type === "tool_execution_end" && event.toolName === "xcsh_docs") {
			changeFixtureScope(session, origin, change);
		}
	});
	try {
		await session.prompt(contextRegression.conversation.steps.find(step => step.scope)!.prompt);
		expect(calls).toEqual(["xcsh_docs"]);
		expect(fetch).not.toHaveBeenCalled();
		expect(JSON.stringify(session.messages.at(-1))).toContain(scopeChangeGuidance(change));
	} finally {
		unsubscribe();
		fetch.mockRestore();
		await fixture.close();
	}
});

test.each([
	["SDK", "direct"],
	["SDK", "support operating"],
	["SDK", "managed"],
	["print", "direct"],
	["print", "support operating"],
	["print", "managed"],
] as const)(
	"%s %s reads reach the admitted namespace and stop if it changes during a retry",
	async (surface, scope) => {
		const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, ["xcsh_api"]);
		const { session, manager } = fixture;
		const operating = scope === "direct" ? "synthetic" : "support-fixture";
		const origin = "https://" + operating + ".console.ves.volterra.io";
		const delegated =
			scope === "managed" ? { routeName: "customer-fixture", tenantId: "example-managed-read" } : undefined;
		const apiBase = delegated ? origin + "/managed_tenant/" + delegated.routeName : origin;
		const apply = (namespace: string) => {
			applySavedFixture(session, origin, "synthetic-token", namespace);
			setContextExecutionDelegatedTenant(
				session.settings,
				apiBase,
				delegated,
				scope === "direct" ? undefined : true,
			);
			vi.spyOn(session.contextService!, "getStatus").mockReturnValue({
				...authenticatedFixtureStatus("fixture", operating, namespace),
				activeManagedTenant: delegated?.routeName,
				activeContextScope: contextExecutionScope(captureNextContextExecution(session.settings)),
			});
		};
		const path = "/api/config/namespaces/demo/origin_pools/iris";
		const requests: string[] = [];
		let invalidating = false;
		const send = vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
					const url = new URL(input instanceof Request ? input.url : input);
					requests.push([init?.method ?? "GET", url.href].join(" "));
					if (!invalidating) return Response.json({ metadata: { name: "iris", namespace: "demo" } });
					apply("staging");
					return Response.json({}, { status: 429, headers: { "Retry-After": "1" } });
				},
				{ preconnect() {} },
			),
		);
		const packets: string[] = [];
		const modelStream = vi.spyOn(ai, "streamSimple").mockImplementation((model, packet) => {
			const last = packet.messages.at(-1);
			if (last?.role === "toolResult") {
				packets.push("follow-up");
				return fixtureStream(fixtureReply(model, [{ type: "text", text: "Fixture read completed." }]));
			}
			packets.push("initial");
			return fixtureStream(
				fixtureReply(
					model,
					[
						{
							type: "toolCall",
							name: "xcsh_api",
							id: crypto.randomUUID(),
							arguments: { method: "GET", path, fresh: true },
						},
					],
					"toolUse",
				),
			);
		});
		const submit = async () => {
			const initialMessage = "Use xcsh_api to GET " + path;
			if (surface === "SDK") await session.prompt(initialMessage);
			else await runPrintMode(session, { mode: "text", initialMessage });
		};
		try {
			apply("demo");
			await manager.setSessionName("XC scope fixture", "user");
			await submit();
			expect(requests).toEqual(["GET " + apiBase + path]);
			expect(packets).toEqual(["initial", "follow-up"]);
			expect(JSON.stringify(session.messages.at(-1))).toContain("Fixture read completed.");

			requests.length = 0;
			packets.length = 0;
			invalidating = true;
			const start = manager.getBranch().length;
			await submit();
			expect(requests).toEqual(["GET " + apiBase + path]);
			expect(packets).toEqual(["initial"]);
			expect(JSON.stringify(manager.getBranch().slice(start))).toContain(scopeChangeGuidance("namespace"));
		} finally {
			modelStream.mockRestore();
			send.mockRestore();
			await fixture.close();
		}
	},
);

test("conversation discovers scoped tools only in an authenticated applied context", async () => {
	const scoped = ["xcsh_api", "xcsh_quotas", "xcsh_tenant-overview"];
	const fixture = await contextUsageFixture("litellm/openai", "openai-responses", false, [
		...scoped,
		"xcsh_console",
		"xcsh_docs",
		"read",
	]);
	const { session, manager } = fixture;
	const packets: import("@f5-sales-demo/pi-ai").Context[] = [];
	const stream = vi.spyOn(ai, "streamSimple").mockImplementation((model, packet) => {
		packets.push(packet);
		return fixtureStream(fixtureReply(model, [{ type: "text", text: "Synthetic greeting." }]));
	});
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected external request"));
	const origin = "https://fixture.console.ves.volterra.io";
	const status = vi.spyOn(session.contextService!, "getStatus");
	const initialStatus = session.contextService!.getStatus();
	const publicTools = ["xcsh_console", "xcsh_docs", "read"];
	const indexedNames = () => session.getDiscoverableToolSearchIndex().documents.map(({ tool }) => tool.name);
	async function check(name: string, ready: boolean) {
		const visible = ready ? scoped : [];
		expect(
			session
				.getDiscoverableTools()
				.map(tool => tool.name)
				.filter(tool => scoped.includes(tool)),
		).toEqual(visible);
		expect(indexedNames().filter(tool => scoped.includes(tool))).toEqual(visible);
		expect(session.getActiveToolNames().filter(tool => scoped.includes(tool))).toEqual(visible);
		expect(await session.activateDiscoveredTools(scoped)).toEqual(visible);
		await session.prompt(`Say hello. Use ${name} as the greeting.`);
		const packet = packets.pop();
		expect(packets).toHaveLength(0);
		expect(packet?.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining([...visible, ...publicTools]));
		expect(packet?.tools?.filter(tool => scoped.includes(tool.name)).map(tool => tool.name)).toEqual(visible);
		const console = packet?.tools?.find(tool => tool.name === "xcsh_console");
		if (ready) {
			expect(console?.parameters.properties.action.anyOf.map((action: { const: string }) => action.const)).toEqual([
				"search",
				"link",
				"navigate",
				"walkthrough",
				"inventory",
			]);
		} else {
			expect(console?.parameters.properties.action.const).toBe("search");
			expect(console?.parameters.properties).not.toHaveProperty("namespace");
		}
	}
	try {
		await manager.setSessionName("XC discovery fixture", "user");
		await check("fresh", false);
		session.settings.override("bash.environment", { XCSH_API_URL: origin, XCSH_API_TOKEN: "synthetic" });
		status.mockReturnValue({ ...initialStatus, credentialSource: "environment", authStatus: "connected" });
		await check("ambient", false);

		applySavedFixture(session, origin, "synthetic");
		const connected = session.contextService!.getStatus();
		status.mockReturnValue({ ...connected, authStatus: "auth_error" });
		await check("invalid", false);
		status.mockReturnValue(connected);
		await check("direct", true);
		status.mockReturnValue({ ...connected, tokenHealth: "expired" });
		await check("expired", false);

		const delegated = { routeName: "managed", tenantId: "example-managed-retry" };
		setContextExecutionDelegatedTenant(session.settings, `${origin}/managed_tenant/managed`, delegated, true);
		status.mockReturnValue({
			...connected,
			activeManagedTenant: delegated.routeName,
			activeContextScope: contextExecutionScope(captureNextContextExecution(session.settings)),
		});
		await check("delegated", true);

		session.settings.override("xcsh.loginAuthority", "environment");
		session.settings.override("bash.environment", {});
		status.mockReturnValue(initialStatus);
		await check("removed", false);
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		status.mockRestore();
		fetch.mockRestore();
		stream.mockRestore();
		await fixture.close();
	}
});
