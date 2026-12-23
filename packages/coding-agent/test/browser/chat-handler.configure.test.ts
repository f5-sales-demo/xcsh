import { describe, expect, it } from "bun:test";
import { ChatHandler } from "../../src/browser/chat-handler";
import type { BridgeServer } from "../../src/browser/extension-bridge";
import type { ModelFamilyId } from "../../src/routing/model-families";
import type { AgentSession } from "../../src/session/agent-session";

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

class FakeAgentSession {
	calls: ModelFamilyId[] = [];
	credentials = new Map<string, string>();
	modelFamily: ModelFamilyId | undefined;
	failure?: Error;
	readonly slashCommands = [];
	readonly modelRegistry = {
		getLiteLLMAnthropicMessagesRoute: () => ({ provider: "anthropic", baseUrl: "https://gateway.example/anthropic" }),
		getProviderBaseUrl: () => "https://gateway.example/api/v1",
		authStorage: {
			setRuntimeApiKey: (provider: string, key: string) => {
				const previous = this.credentials.get(provider);
				this.credentials.set(provider, key);
				return previous;
			},
			removeRuntimeApiKey: (provider: string) => this.credentials.delete(provider),
		},
	};

	subscribe(): () => void {
		return () => {};
	}

	getAvailableModelFamilies() {
		return [
			{ id: "litellm/openai", label: "OpenAI · LiteLLM" },
			{ id: "litellm/anthropic", label: "Anthropic · LiteLLM" },
		];
	}

	async setModelFamily(id: ModelFamilyId): Promise<void> {
		this.calls.push(id);
		if (this.failure) throw this.failure;
		this.modelFamily = id;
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

describe("Office bridge model families", () => {
	it("lists family choices before a family is active", () => {
		const { server } = makeHandler();
		server.emit({ type: "list_models" });
		expect(server.ofType("models")).toEqual([
			{
				type: "models",
				current: null,
				models: [
					{ id: "litellm/openai", label: "OpenAI · LiteLLM" },
					{ id: "litellm/anthropic", label: "Anthropic · LiteLLM" },
				],
			},
		]);
	});

	it.each(["litellm/openai", "litellm/anthropic"] as const)(
		"applies the family and its gateway credential for %s",
		async family => {
			const { server, session } = makeHandler();
			server.emit({ type: "configure", model: family, token: "fixture-key", baseUrl: "https://gateway.example/v1" });
			await flush();
			expect(session.calls).toEqual([family]);
			expect(session.credentials.get(family === "litellm/openai" ? "litellm" : "anthropic")).toBe("fixture-key");
			expect(server.ofType("configure_ack")).toEqual([{ type: "configure_ack", model: family }]);
		},
	);

	it.each(["gpt-6-luna", "litellm/gpt-6-luna"])("rejects the concrete selector %s", async model => {
		const { server, session } = makeHandler();
		server.emit({ type: "configure", model, token: "fixture-key" });
		await flush();
		expect(session.calls).toEqual([]);
		expect(session.credentials.size).toBe(0);
		expect(server.ofType("configure_error")).toEqual([{ type: "configure_error", reason: "configuration-rejected" }]);
	});

	it.each(["http://gateway.example", "https://unconfigured.example", "not-a-url"])(
		"rejects an unqualified gateway before changing credentials (%s)",
		async baseUrl => {
			const { server, session } = makeHandler();
			server.emit({ type: "configure", model: "litellm/openai", token: "fixture-key", baseUrl });
			await flush();
			expect(session.calls).toEqual([]);
			expect(session.credentials.size).toBe(0);
			expect(server.ofType("configure_error")).toHaveLength(1);
		},
	);

	it("restores the prior in-memory credential when family review fails", async () => {
		const { server, session } = makeHandler();
		session.credentials.set("litellm", "previous-fixture-key");
		session.failure = new Error("Private provider error");
		server.emit({ type: "configure", model: "litellm/openai", token: "invalid-key" });
		await flush();
		expect(session.credentials.get("litellm")).toBe("previous-fixture-key");
		expect(server.ofType("configure_ack")).toEqual([]);
		expect(server.ofType("configure_error")).toEqual([{ type: "configure_error", reason: "configuration-rejected" }]);
	});

	it("ignores configure frames on the browser extension bridge", async () => {
		const { server, session } = makeHandler("browser");
		server.emit({ type: "configure", model: "litellm/openai", token: "fixture-key" });
		await flush();
		expect(session.calls).toEqual([]);
		expect(server.sent).toEqual([]);
	});
});
