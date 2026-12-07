import { describe, expect, it } from "bun:test";
import { ChatHandler } from "../../src/browser/chat-handler";
import type { BridgeServer } from "../../src/browser/extension-bridge";
import type { AgentSession } from "../../src/session/agent-session";

/**
 * `configure` frame wiring tests for `ChatHandler` (runtime provider configuration,
 * mirroring the `set_host_tools` precedent #2046).
 *
 * A fake `BridgeServer` captures every `send()` frame and drives the inbound
 * `onMessage` path. A stub `AgentSession` exposes a fake `modelRegistry`
 * (registerProvider / getAll / find / authStorage.setRuntimeApiKey) plus `setModel`, so the
 * test can assert the session-only, non-persistent provider swap and the ack/nack.
 */
class FakeBridgeServer {
	readonly serveKind: "browser" | "office";
	readonly clientHost: "excel" | null;
	sent: Array<Record<string, unknown>> = [];
	#onMessage: Array<(m: Record<string, unknown>) => void> = [];
	#onDisconnected: Array<() => void> = [];

	constructor(serveKind: "browser" | "office" = "office") {
		this.serveKind = serveKind;
		this.clientHost = serveKind === "office" ? "excel" : null;
	}

	send(payload: unknown): void {
		this.sent.push(payload as Record<string, unknown>);
	}
	onMessage(cb: (m: Record<string, unknown>) => void): void {
		this.#onMessage.push(cb);
	}
	onDisconnected(cb: () => void): void {
		this.#onDisconnected.push(cb);
	}

	emit(msg: Record<string, unknown>): void {
		for (const cb of this.#onMessage) cb(msg);
	}
	ofType(type: string): Array<Record<string, unknown>> {
		return this.sent.filter(frame => frame.type === type);
	}
}

interface RegisterProviderCall {
	providerName: string;
	config: Record<string, unknown>;
	sourceId?: string;
}

class FakeModelRegistry {
	registerProviderCalls: RegisterProviderCall[] = [];
	runtimeApiKeys: Array<{ provider: string; apiKey: string }> = [];
	// The models this registry can resolve, including current and legacy internal routes.
	models: Array<{ provider: string; id: string; api?: string }> = [
		{ provider: "litellm", id: "gpt-6-luna" },
		{ provider: "litellm", id: "gpt-6-sol" },
		{ provider: "litellm", id: "gpt-6-astra" },
		{ provider: "litellm", id: "gpt-5.6-sol", api: "openai-completions" },
		{ provider: "litellm", id: "gpt-6.1-sol", api: "openai-responses" },
		{ provider: "litellm", id: "gpt-6.2-sol", api: "openai-responses" },
		{ provider: "anthropic", id: "claude-haiku-4-5" },
		{ provider: "anthropic", id: "claude-sonnet-5" },
		{ provider: "anthropic", id: "claude-opus-5-5" },
		{ provider: "anthropic", id: "claude-opus-5" },
	];

	authStorage = {
		setRuntimeApiKey: (provider: string, apiKey: string): void => {
			this.runtimeApiKeys.push({ provider, apiKey });
		},
	};

	registerProvider(providerName: string, config: Record<string, unknown>, sourceId?: string): void {
		this.registerProviderCalls.push({ providerName, config, sourceId });
	}

	getAll(): typeof this.models {
		return this.models;
	}

	find(provider: string, modelId: string): { provider: string; id: string; api?: string } | undefined {
		return this.models.find(m => m.provider === provider && m.id === modelId);
	}
}

class FakeAgentSession {
	setModelCalls: Array<{ provider: string; id: string }> = [];
	setThinkingLevelCalls: string[] = [];
	isStreaming = false;
	// Read by the handler to expand a `/name` before composing; the `as unknown as
	// AgentSession` cast means tsc cannot flag its absence.
	readonly slashCommands = [];
	modelRegistry = new FakeModelRegistry();
	// Model active before the Office client sends its configuration.
	model = { provider: "litellm", id: "gpt-6.1-sol" };
	agent = {
		abort(): void {},
		replaceMessages(): void {},
	};
	/** When set, setModel rejects — simulates a missing/invalid API key. */
	setModelError: Error | null = null;
	/** Simulates a fresh process where model resolution requires the runtime key first. */
	requireRuntimeApiKeyBeforeSetModel = false;

	subscribe(): () => void {
		return () => {};
	}
	async prompt(): Promise<void> {}
	async setModel(model: { provider: string; id: string }): Promise<void> {
		if (this.setModelError) throw this.setModelError;
		if (
			this.requireRuntimeApiKeyBeforeSetModel &&
			!this.modelRegistry.runtimeApiKeys.some(({ provider }) => provider === model.provider)
		) {
			throw new Error(`No runtime API key for ${model.provider}`);
		}
		this.setModelCalls.push({ provider: model.provider, id: model.id });
		this.model = model;
	}
	setThinkingLevel(level: string): void {
		this.setThinkingLevelCalls.push(level);
	}
}

function makeHandler(serveKind: "browser" | "office" = "office"): {
	handler: ChatHandler;
	server: FakeBridgeServer;
	session: FakeAgentSession;
} {
	const server = new FakeBridgeServer(serveKind);
	const session = new FakeAgentSession();
	const handler = new ChatHandler(server as unknown as BridgeServer, session as unknown as AgentSession);
	handler.attach();
	return { handler, server, session };
}

// Flush the microtask queue so the async #handleConfigure completes.
async function flush(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("ChatHandler configure frame (#2095)", () => {
	it("ignores provider configuration from the Chrome extension profile", async () => {
		const { server, session } = makeHandler("browser");
		server.emit({ type: "configure", token: "<XC_API_TOKEN>" });
		await flush();

		expect(session.modelRegistry.runtimeApiKeys).toHaveLength(0);
		expect(session.setModelCalls).toHaveLength(0);
		expect(server.ofType("configure_ack")).toHaveLength(0);
		expect(server.ofType("configure_error")).toHaveLength(0);
	});

	it("(a) gateway root + GPT model derives the OpenAI-compatible endpoint", async () => {
		const { server, session } = makeHandler();
		server.emit({
			type: "configure",
			baseUrl: "https://f5ai.pd.f5net.com",
			token: "<XC_API_TOKEN>",
			model: "gpt-6.1-sol",
		});
		await flush();

		expect(session.modelRegistry.registerProviderCalls).toHaveLength(1);
		const call = session.modelRegistry.registerProviderCalls[0];
		expect(call.providerName).toBe("litellm");
		expect(call.config.baseUrl).toBe("https://f5ai.pd.f5net.com/openai/v1");
		expect(call.config.apiKey).toBe("<XC_API_TOKEN>");
		expect(call.config.headers).toBeUndefined();
		expect(call.sourceId).toBe("office-configure");
		// No models[] → registerProvider overrides the existing LiteLLM models, not persisted.
		expect(call.config.models).toBeUndefined();

		expect(session.setModelCalls).toEqual([{ provider: "litellm", id: "gpt-6.1-sol" }]);
		expect(session.setThinkingLevelCalls).toEqual(["medium"]);

		const acks = server.ofType("configure_ack");
		expect(acks).toHaveLength(1);
		expect(acks[0].model).toBe("gpt-6.1-sol");
		expect(server.ofType("configure_error")).toHaveLength(0);
	});

	it("gateway root + Opus model derives the Anthropic Messages endpoint", async () => {
		const { server, session } = makeHandler();
		server.emit({
			type: "configure",
			baseUrl: "https://f5ai.pd.f5net.com",
			token: "<XC_API_TOKEN>",
			model: "claude-opus-5-5",
		});
		await flush();

		expect(session.modelRegistry.runtimeApiKeys).toEqual([{ provider: "anthropic", apiKey: "<XC_API_TOKEN>" }]);
		expect(session.modelRegistry.registerProviderCalls).toEqual([
			{
				providerName: "anthropic",
				config: {
					baseUrl: "https://f5ai.pd.f5net.com/anthropic",
					apiKey: "<XC_API_TOKEN>",
				},
				sourceId: "office-configure",
			},
		]);
		expect(session.setModelCalls).toEqual([{ provider: "anthropic", id: "claude-opus-5-5" }]);
		expect(session.setThinkingLevelCalls).toEqual(["high"]);
		expect(server.ofType("configure_ack")).toEqual([{ type: "configure_ack", model: "claude-opus-5-5" }]);
	});

	it("normalizes a saved full-path URL before switching Opus → GPT → Opus", async () => {
		const { server, session } = makeHandler();
		const configure = async (model: string, baseUrl: string): Promise<void> => {
			server.emit({ type: "configure", baseUrl, token: "<XC_API_TOKEN>", model });
			await flush();
		};

		await configure("claude-opus-5", "https://f5ai.pd.f5net.com/openai/v1");
		await configure("gpt-5.6-sol", "https://f5ai.pd.f5net.com/anthropic");
		await configure("claude-opus-5", "https://f5ai.pd.f5net.com/api/v1");

		expect(session.modelRegistry.registerProviderCalls.map(call => [call.providerName, call.config.baseUrl])).toEqual(
			[
				["anthropic", "https://f5ai.pd.f5net.com/anthropic"],
				["litellm", "https://f5ai.pd.f5net.com/api/v1"],
				["anthropic", "https://f5ai.pd.f5net.com/anthropic"],
			],
		);
		expect(session.setModelCalls.map(model => `${model.provider}/${model.id}`)).toEqual([
			"anthropic/claude-opus-5",
			"litellm/gpt-5.6-sol",
			"anthropic/claude-opus-5",
		]);
	});

	it("selects Responses or Chat Completions routes after each same-provider model switch", async () => {
		const { server, session } = makeHandler();
		for (const model of ["gpt-6.1-sol", "gpt-5.6-sol", "gpt-6.1-sol"]) {
			server.emit({
				type: "configure",
				baseUrl: "https://127-0-0-1.local-ip.sh:8445/api/v1",
				token: "test-key",
				model,
			});
			await flush();
		}
		expect(session.modelRegistry.registerProviderCalls.map(call => call.config.baseUrl)).toEqual([
			"https://127-0-0-1.local-ip.sh:8445/openai/v1",
			"https://127-0-0-1.local-ip.sh:8445/api/v1",
			"https://127-0-0-1.local-ip.sh:8445/openai/v1",
		]);
		expect(server.ofType("configure_ack")).toHaveLength(3);
	});

	it("(a2) fresh baseUrl configuration installs the runtime key before selecting the default model", async () => {
		const { server, session } = makeHandler();
		session.requireRuntimeApiKeyBeforeSetModel = true;
		server.emit({
			type: "configure",
			baseUrl: "https://f5ai.pd.f5net.com",
			token: "<XC_API_TOKEN>",
		});
		await flush();

		expect(session.modelRegistry.runtimeApiKeys).toEqual([{ provider: "litellm", apiKey: "<XC_API_TOKEN>" }]);
		expect(session.modelRegistry.registerProviderCalls[0]?.config.baseUrl).toBe(
			"https://f5ai.pd.f5net.com/openai/v1",
		);
		expect(session.setModelCalls).toEqual([{ provider: "litellm", id: "gpt-6.2-sol" }]);
		expect(server.ofType("configure_ack")[0].model).toBe("gpt-6.2-sol");
		expect(server.ofType("configure_error")).toHaveLength(0);
	});

	it("model omitted after Opus was active → resolves the current Sol default", async () => {
		const { server, session } = makeHandler();
		session.model = { provider: "anthropic", id: "claude-opus-5" };
		server.emit({ type: "configure", token: "<XC_API_TOKEN>" });
		await flush();

		expect(session.modelRegistry.runtimeApiKeys).toEqual([{ provider: "litellm", apiKey: "<XC_API_TOKEN>" }]);
		expect(session.setModelCalls).toEqual([{ provider: "litellm", id: "gpt-6.2-sol" }]);
		expect(session.setThinkingLevelCalls).toEqual(["medium"]);
	});

	it("(b) key-only (no baseUrl) → setRuntimeApiKey path, no registerProvider", async () => {
		const { server, session } = makeHandler();
		server.emit({ type: "configure", token: "<XC_API_TOKEN>", model: "gpt-5.6-sol" });
		await flush();

		expect(session.modelRegistry.registerProviderCalls).toHaveLength(0);
		expect(session.modelRegistry.runtimeApiKeys).toEqual([{ provider: "litellm", apiKey: "<XC_API_TOKEN>" }]);
		expect(session.setModelCalls).toEqual([{ provider: "litellm", id: "gpt-5.6-sol" }]);
		expect(server.ofType("configure_ack")[0].model).toBe("gpt-5.6-sol");
	});

	it("model-only selection reuses xcsh's existing provider credentials", async () => {
		const { server, session } = makeHandler();
		server.emit({ type: "configure", model: "claude-opus-5" });
		await flush();

		expect(session.modelRegistry.runtimeApiKeys).toHaveLength(0);
		expect(session.modelRegistry.registerProviderCalls).toHaveLength(0);
		expect(session.setModelCalls).toEqual([{ provider: "anthropic", id: "claude-opus-5" }]);
		expect(server.ofType("configure_ack")).toEqual([{ type: "configure_ack", model: "claude-opus-5" }]);
	});

	it("(c) setModel throws (missing key) → configure_error, no throw escapes, no ack", async () => {
		const { server, session } = makeHandler();
		session.setModelError = new Error("No API key for litellm/gpt-5.6-sol");
		// Must not throw synchronously or asynchronously out of the handler.
		expect(() => server.emit({ type: "configure", token: "<XC_API_TOKEN>" })).not.toThrow();
		await flush();

		expect(server.ofType("configure_ack")).toHaveLength(0);
		const errs = server.ofType("configure_error");
		expect(errs).toHaveLength(1);
		expect(errs[0]).toEqual({ type: "configure_error", reason: "configuration-rejected" });
	});

	it("(c2) unknown model id → configure_error (find returns undefined), no throw escapes", async () => {
		const { server, session } = makeHandler();
		expect(() => server.emit({ type: "configure", token: "<XC_API_TOKEN>", model: "no-such-model" })).not.toThrow();
		await flush();

		expect(session.setModelCalls).toHaveLength(0);
		expect(server.ofType("configure_ack")).toHaveLength(0);
		const errs = server.ofType("configure_error");
		expect(errs).toHaveLength(1);
		expect(errs[0]).toEqual({ type: "configure_error", reason: "configuration-rejected" });
	});

	it("(e) non-https baseUrl → configure_error, registerProvider never called (SSRF guard)", async () => {
		const { server, session } = makeHandler();
		expect(() =>
			server.emit({
				type: "configure",
				baseUrl: "http://gateway.example.internal/v1",
				token: "<XC_API_TOKEN>",
			}),
		).not.toThrow();
		await flush();

		expect(session.modelRegistry.registerProviderCalls).toHaveLength(0);
		expect(session.modelRegistry.runtimeApiKeys).toHaveLength(0);
		expect(session.setModelCalls).toHaveLength(0);
		expect(server.ofType("configure_ack")).toHaveLength(0);
		const errs = server.ofType("configure_error");
		expect(errs).toHaveLength(1);
		expect(errs[0]).toEqual({ type: "configure_error", reason: "configuration-rejected" });
	});

	it("(e2) malformed baseUrl → configure_error, registerProvider never called", async () => {
		const { server, session } = makeHandler();
		expect(() => server.emit({ type: "configure", baseUrl: "not-a-url", token: "<XC_API_TOKEN>" })).not.toThrow();
		await flush();

		expect(session.modelRegistry.registerProviderCalls).toHaveLength(0);
		expect(server.ofType("configure_ack")).toHaveLength(0);
		expect(server.ofType("configure_error")).toHaveLength(1);
	});

	it("(e3) https loopback gateway (local-ip.sh) is allowed — registerProvider called", async () => {
		const { server, session } = makeHandler();
		// The claude-office CORS proxy is a LEGITIMATE internal target; loopback/private
		// hosts must NOT be blocked.
		server.emit({
			type: "configure",
			baseUrl: "https://127-0-0-1.local-ip.sh:8443/v1",
			token: "<XC_API_TOKEN>",
			model: "gpt-5.6-sol",
		});
		await flush();

		expect(session.modelRegistry.registerProviderCalls).toHaveLength(1);
		expect(session.modelRegistry.registerProviderCalls[0].config.baseUrl).toBe(
			"https://127-0-0-1.local-ip.sh:8443/api/v1",
		);
		expect(server.ofType("configure_ack")[0].model).toBe("gpt-5.6-sol");
	});

	it("(d) missing/empty token → frame rejected (no ack, no error, no side effects)", async () => {
		const { server, session } = makeHandler();
		server.emit({ type: "configure", baseUrl: "https://f5ai.pd.f5net.com/v1" }); // no token
		server.emit({ type: "configure", token: "" }); // empty token
		await flush();

		expect(session.modelRegistry.registerProviderCalls).toHaveLength(0);
		expect(session.modelRegistry.runtimeApiKeys).toHaveLength(0);
		expect(session.setModelCalls).toHaveLength(0);
		expect(server.ofType("configure_ack")).toHaveLength(0);
		expect(server.ofType("configure_error")).toHaveLength(0);
	});
});
