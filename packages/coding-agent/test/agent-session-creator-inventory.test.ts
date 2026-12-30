import { expect, it } from "bun:test";
import { Agent, type AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type AssistantMessage, getBundledModel } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { ContextService } from "../src/services/xcsh-context";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { XcshApiTool } from "../src/tools/xcsh-api";
import { authenticatedFixtureStatus } from "./context-fixture";

it("replays creator-filtered inventory through an agent session and follows scoped page evidence", async () => {
	const tmp = TempDir.createSync("xcsh-creator-replay-");
	const auth = await AuthStorage.create(":memory:");
	auth.setRuntimeApiKey("anthropic", "synthetic-model-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"xcsh.contextAuthority": "context",
		"bash.environment": {
			XCSH_API_URL: "https://synthetic.example.test",
			XCSH_API_TOKEN: "synthetic-standard-credential",
			XCSH_NAMESPACE: "example-namespace",
			XCSH_CONTEXT_NAME: "fixture",
			XCSH_TENANT: "synthetic",
		},
	});
	const tool = new XcshApiTool(
		{ cwd: tmp.path(), settings } as ConstructorParameters<typeof XcshApiTool>[0],
		tmp.path(),
	);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const whoami = "/api/web/custom/namespaces/system/whoami";
	const inventory = "/api/config/namespaces/{namespace}/http_loadbalancers";
	const collection = inventory.replace("{namespace}", "example-namespace");
	const requests: string[] = [];
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const url = new URL(input);
		expect(url.origin).toBe("https://synthetic.example.test");
		expect(new Headers(init?.headers).get("Authorization")).toBe("APIToken synthetic-standard-credential");
		if (init?.method === "HEAD") return new Response(null);
		requests.push(url.pathname + url.search);
		if (url.pathname === whoami) return Response.json({ email: "person@example.com", user_uuid: "creator-1" });
		if (url.pathname === collection && !url.search)
			return Response.json({
				items: [
					{ name: "owned-first", namespace: "example-namespace", creator_id: "creator-1" },
					{ name: "another-creator", namespace: "example-namespace", creator_id: "creator-2" },
				],
				next_page_token: "second",
			});
		if (url.pathname === collection && url.search === "?page_token=second")
			return Response.json({
				items: [
					{ name: "owned-second", namespace: "example-namespace", system_metadata: { creator_id: "creator-1" } },
					{ name: "unknown-creator", namespace: "example-namespace" },
				],
			});
		if (url.pathname === `${collection}/unknown-creator`)
			return Response.json({ metadata: { name: "unknown-creator" } });
		return new Response(null, { status: 404 });
	}) as typeof fetch;
	const agent = new Agent({
		getApiKey: () => "synthetic-model-key",
		initialState: { model, systemPrompt: "Replay the inventory fixture.", tools: [tool], messages: [] },
		convertToLlm,
		streamFn: (_model, context) => {
			const results = context.messages.filter(message => message.role === "toolResult");
			const step = results.length;
			const last = results.at(-1)?.content[0];
			const body = last?.type === "text" ? JSON.parse(last.text.split("\n\n")[1] ?? "null") : null;
			const path = [
				whoami,
				inventory,
				`${inventory}?page_token=${body?.next_page_token}`,
				`${inventory}/${body?.items?.find((item: { creator_id?: string; system_metadata?: unknown }) => !item.creator_id && !item.system_metadata)?.name}`,
			][step];
			if (step === 0)
				expect(context.tools?.find(entry => entry.name === "xcsh_api")?.description).toMatch(/follow.*pagination/i);
			if (step === 1) expect(body).toEqual({ email: "person@example.com", user_uuid: "creator-1" });
			const report = () => {
				const evidence = results.map(result => {
					const content = result.content[0];
					return content?.type === "text" ? JSON.parse(content.text.split("\n\n")[1]!) : {};
				});
				const principal = evidence[0];
				const items = evidence.slice(1, 3).flatMap(response => response.items ?? []);
				const creatorId = (item: { creator_id?: string; system_metadata?: { creator_id?: string } }) =>
					item.creator_id ?? item.system_metadata?.creator_id;
				const matching = items.filter(item => creatorId(item) === principal.user_uuid).map(item => item.name);
				const unknown = items.filter(item => !creatorId(item) && !creatorId(evidence[3])).length;
				return `${matching.join(" and ")} in example-namespace. Unknown attribution: ${unknown}.`;
			};
			const content: AssistantMessage["content"] = path
				? [
						{
							type: "toolCall",
							id: `fixture-${step}`,
							name: tool.name,
							arguments: { method: "GET", path, expandDiscovery: false },
						},
					]
				: [{ type: "text", text: report() }];
			const stopReason = path ? "toolUse" : "stop";
			const message: AssistantMessage = {
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason,
				timestamp: Date.now(),
			};
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: stopReason, message });
			return stream;
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: new ModelRegistry(auth),
		toolRegistry: new Map([[tool.name, tool as unknown as AgentTool]]),
		contextService: {
			getStatus: () => authenticatedFixtureStatus("fixture", "synthetic", "example-namespace"),
			onContextChange() {},
			offContextChange() {},
		} as unknown as ContextService,
	});
	try {
		await session.prompt("show me me my load balancers. I am person@example.com. Only HTTP.");
		expect(requests).toEqual([
			whoami,
			collection,
			`${collection}?page_token=second`,
			`${collection}/unknown-creator`,
		]);
		const transcript = JSON.stringify(session.messages.filter(message => message.role === "toolResult"));
		for (const fixture of ["owned-first", "owned-second", "another-creator", "unknown-creator"]) {
			expect(transcript).toContain(fixture);
		}
		expect(JSON.stringify(session.messages.at(-1))).toContain(
			"owned-first and owned-second in example-namespace. Unknown attribution: 1.",
		);
	} finally {
		await session.dispose();
		auth.close();
		globalThis.fetch = originalFetch;
		tmp.removeSync();
	}
});
