import { expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	auditLiteLLM,
	fetchLiteLLMCatalog,
	liteLLMGateway,
	loadQualifiedLiteLLMModels,
} from "../src/config/litellm-audit";

it("reports unknown lifecycle and distinguishes text-only routes from agent routes", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "xcsh-gateway-audit-"));
	const gateway = liteLLMGateway("https://example.test/v1", "synthetic-key");
	let entries = [
		{ id: "deepseek-agent", mode: "chat", status: "active", owned_by: "openai" },
		{ id: "deepseek-text", mode: "chat", status: "active" },
		{ id: "deepseek-prose", mode: "chat", status: "active" },
		{ id: "kimi-pending", mode: "chat" },
		{ id: "retired", mode: "chat", deprecated: true },
		{ id: "embedding", mode: "embedding" },
	];
	const request: typeof fetch = Object.assign(
		async (input: Request | URL | string, init?: RequestInit) => {
			const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
			if (url.endsWith("/models")) return Response.json({ data: entries });
			expect(url).toBe("https://example.test/v1/chat/completions");
			const body = JSON.parse(String(init?.body));
			const last = body.messages.at(-1);
			const text = typeof last.content === "string" ? last.content : last.content?.[0]?.text;
			const codeAnswers: Record<string, string> = {
				"deepseek-agent": '"3,5"',
				"deepseek-text": "`3,5`",
				"deepseek-prose": "The answer is 3,5.",
			};
			const answer =
				last.role === "tool"
					? "WILLOW_83"
					: text.includes("MODEL_OK")
						? "MODEL_OK"
						: text.includes("Passage:")
							? "June 13"
							: text.includes("filter(")
								? (codeAnswers[body.model] ?? "3,5")
								: "No tools";
			const invoke = body.model === "deepseek-agent" && last.role === "user" && !!body.tools;
			const delta = invoke
				? {
						tool_calls: [
							{
								id: "call_1",
								index: 0,
								type: "function",
								function: { name: "audit_lookup", arguments: '{"code":"AZURE-17"}' },
							},
						],
					}
				: { content: answer };
			const chunk = (delta: unknown, reason: string | null) => ({
				id: "synthetic",
				object: "chat.completion.chunk",
				created: 1,
				model: body.model,
				choices: [{ index: 0, delta, finish_reason: reason }],
			});
			return new Response(
				`${[chunk(delta, null), chunk({}, invoke ? "tool_calls" : "stop")]
					.map(event => `data: ${JSON.stringify(event)}\n\n`)
					.join("")}data: [DONE]\n\n`,
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		},
		{ preconnect: fetch.preconnect },
	);
	const fetchMock = spyOn(globalThis, "fetch").mockImplementation(request);
	try {
		const results = await auditLiteLLM(dir, gateway);
		expect(results.map(({ id, lifecycle, status }) => [id, lifecycle, status])).toEqual([
			["deepseek-agent", "active", "agent"],
			["deepseek-prose", "active", "failed"],
			["deepseek-text", "active", "chat"],
			["embedding", "unconfirmed", "non-chat"],
			["kimi-pending", "unconfirmed", "chat"],
			["retired", "deprecated", "skipped"],
		]);
		expect(results.find(result => result.id === "deepseek-prose")?.failedCheck).toBe("code reading");
		const catalog = await fetchLiteLLMCatalog(gateway);
		const qualified = await loadQualifiedLiteLLMModels(dir, gateway, catalog);
		expect(qualified.map(model => [model.id, model.litellmAudit?.capability])).toEqual([
			["deepseek-agent", "agent"],
			["deepseek-text", "chat"],
			["kimi-pending", "chat"],
		]);
		expect(await loadQualifiedLiteLLMModels(dir, { ...gateway, apiKey: "another-key" }, catalog)).toEqual([]);
		entries = entries.filter(row => row.id !== "deepseek-agent");
		expect(
			(await loadQualifiedLiteLLMModels(dir, gateway, await fetchLiteLLMCatalog(gateway))).map(model => model.id),
		).toEqual(["deepseek-text", "kimi-pending"]);
	} finally {
		fetchMock.mockRestore();
		await rm(dir, { recursive: true, force: true });
	}
});
