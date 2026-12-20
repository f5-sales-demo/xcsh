import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, getBundledModel } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { Settings } from "../src/config/settings";
import { evaluateHolmesIntent, holmesIntentContext } from "../src/routing/holmes-intent";
import { createAgentSession } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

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

describe("Holmes initial intent", () => {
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

	test("rejects invented scope and subjects, and clarifies a missing namespace", async () => {
		for (const bad of [
			{ ...proposal, namespace: "other" },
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
		expect(missing).toMatchObject({ missing: "namespace", reads: [] });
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

	test("gives the answer model the intent and verified result, withholds a mismatched result, and expires the context", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-holmes-intent-"));
		const auth = await AuthStorage.create(":memory:");
		auth.setRuntimeApiKey("openai", "synthetic-key");
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/api/web/namespaces") return Response.json({ items: [{ name: "demo" }] });
				requests.push(`${request.method} ${path}`);
				if (path.endsWith("/iris"))
					return Response.json({ metadata: { name: "iris", namespace: "demo" }, spec: { port: 8443 } });
				if (path.endsWith("/orchid"))
					return Response.json({ metadata: { name: "wrong-object", namespace: "other" }, spec: { port: 31719 } });
				return new Response("No fixture", { status: 404 });
			},
		});
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			({ session } = await createAgentSession({
				cwd,
				agentDir: join(cwd, "agent"),
				sessionManager: SessionManager.inMemory(cwd),
				useDefaultContext: false,
				authStorage: auth,
				model: getBundledModel("openai", "gpt-4o-mini"),
				settings: Settings.isolated({
					"routing.holmesReads": true,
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
			}));
			const missingQuestion = "What is configured for origin pool iris?";
			const packets: Array<{ messages: string; toolResultIds: string[] }> = [];
			let classifications = 0;
			session.agent.streamFn = (model, context) => {
				const classifier = context.systemPrompt?.startsWith("Classify the question.");
				const route = JSON.stringify(context.messages).includes(missingQuestion)
					? {
							recipe: "origin_pool",
							targets: ["iris"],
							evidence: "configured for origin pool iris",
						}
					: proposal;
				if (classifier) classifications++;
				else
					packets.push({
						messages: JSON.stringify(context.messages),
						toolResultIds: context.messages.flatMap(message =>
							message.role === "toolResult" ? [message.toolCallId] : [],
						),
					});
				const result: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: classifier ? JSON.stringify(route) : "Fixture answer." }],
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

			await session.prompt(question);
			expect(classifications).toBe(1);
			expect(packets).toHaveLength(1);
			expect(packets[0].toolResultIds).toHaveLength(2);
			expect(packets[0].messages).toContain("configuration_comparison");
			expect(packets[0].messages).toContain("8443");
			expect(packets[0].messages).toContain("did not yield verified evidence");
			expect(packets[0].messages).not.toContain("31719");
			expect(packets[0].messages).not.toContain("wrong-object");
			expect(requests.sort()).toEqual([
				"GET /api/config/namespaces/demo/origin_pools/iris",
				"GET /api/config/namespaces/demo/origin_pools/orchid",
			]);

			await session.prompt("Say hello.");
			expect(classifications).toBe(1);
			expect(packets).toHaveLength(2);
			expect(packets[1].messages).not.toContain("configuration_comparison");
			expect(packets[1].messages).not.toContain("8443");
			expect(requests).toHaveLength(2);

			await session.prompt(missingQuestion);
			expect(classifications).toBe(2);
			expect(packets).toHaveLength(2);
			expect(requests).toHaveLength(2);
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: "Which XC namespace contains the origin pool?" }],
			});
		} finally {
			await session?.dispose();
			auth.close();
			server.stop(true);
			await rm(cwd, { recursive: true, force: true });
		}
	}, 20_000);
});
