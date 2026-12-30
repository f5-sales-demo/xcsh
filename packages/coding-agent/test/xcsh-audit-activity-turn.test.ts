import { expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, type Context, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";
import { createAgentSessionFixture } from "../src/sdk";
import { iamCollections } from "../src/services/xcsh-iam-paths";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import type { XcshApiToolDetails } from "../src/tools/xcsh-api";
import { authenticatedFixtureContext } from "./context-fixture";

const host = "https://fixture.console.ves.volterra.io";
const model = getBundledModel("openai", "gpt-4o-mini");
const original = "can you check the audit log from the past three days and summarize which users are changing things";

function reply(selected: Model, content: AssistantMessage["content"]) {
	const stream = new AssistantMessageEventStream();
	const reason = content.some(part => part.type === "toolCall") ? "toolUse" : "stop";
	stream.push({
		type: "done",
		reason,
		message: {
			role: "assistant",
			api: selected.api,
			provider: selected.provider,
			model: selected.id,
			content,
			stopReason: reason,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		},
	});
	return stream;
}

async function fixture(
	action: (
		session: Awaited<ReturnType<typeof createAgentSessionFixture>>["session"],
		manager: SessionManager,
	) => Promise<void>,
) {
	const cwd = await mkdtemp(join(tmpdir(), "xcsh-audit-summary-turn-"));
	const auth = await AuthStorage.create(join(cwd, "auth.db"));
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	const settings = Settings.isolated({
		"xcsh.contextAuthority": "context",
		"bash.environment": {
			XCSH_API_URL: host,
			XCSH_API_TOKEN: "synthetic-api-token",
			XCSH_CONTEXT_NAME: "fixture",
			XCSH_TENANT: "fixture",
			XCSH_NAMESPACE: "fixture",
		},
		"retry.enabled": false,
	});
	auth.setRuntimeApiKey("openai", "synthetic-model-key");
	let session: Awaited<ReturnType<typeof createAgentSessionFixture>>["session"] | undefined;
	try {
		({ session } = await createAgentSessionFixture({
			cwd,
			agentDir: cwd,
			settings,
			contextService: authenticatedFixtureContext(settings, join(cwd, "contexts")),
			authStorage: auth,
			sessionManager: manager,
			model,
			toolNames: ["xcsh_api"],
			skipPythonPreflight: true,
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		}));
		await action(session, manager);
	} finally {
		await session?.dispose();
		await rm(cwd, { recursive: true, force: true });
	}
}

it.each(["active", "tenant-wide", "mixed"] as const)(
	"prepares one call for the %s audit turn and keeps attribution local",
	async mode => {
		await initTheme();
		await fixture(async session => {
			const namespace = mode === "tenant-wide" ? "system" : "fixture";
			const requests: { path: string; payload?: Record<string, unknown> }[] = [];
			const fetcher = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async (url: string | URL | Request, init?: RequestInit) => {
						const path = new URL(String(url)).pathname;
						requests.push({ path, payload: init?.body ? JSON.parse(String(init.body)) : undefined });
						if (path === iamCollections.users.path)
							return Response.json({
								items: [
									{
										name: "fixture-iam-account",
										email: "fixture-writer@example.test",
										private_key: "fixture-private-key",
									},
								],
							});
						return Response.json({
							total_hits: "1",
							logs: [
								JSON.stringify({
									"ves.io.rpc": "ves.io.schema.views.http_loadbalancer.API.Create",
									"ves.io.object_type": "http_loadbalancer",
									"ves.io.object_namespace": "fixture",
									"ves.io.object_name": "fixture-change",
									"ves.io.user": "fixture-writer@example.test",
									"ves.io.rsp_code": "201",
								}),
							],
						});
					},
					{ preconnect() {} },
				),
			);
			const modelRequests: Context[] = [];
			session.agent.streamFn = (selected, context) => {
				modelRequests.push(context);
				return reply(selected, [{ type: "text", text: "No further action." }]);
			};
			try {
				const suffix =
					mode === "tenant-wide" ? " across all namespaces" : mode === "mixed" ? "; then say hello" : "";
				await session.prompt(original + suffix);
				expect(modelRequests).toHaveLength(mode === "mixed" ? 1 : 0);
				const user = session.messages.find(message => message.role === "user")!;
				const results = session.messages.filter(message => message.role === "toolResult");
				expect(results).toHaveLength(1);
				const result = results[0]!;
				expect(result.toolName).toBe("xcsh_api");
				expect(result.toolCallId).toStartWith("call_audit_activity_");
				const details = result.details as XcshApiToolDetails;
				expect(details.auditActivity).toMatchObject({ coverage: "complete", namespace, successful: 1 });
				expect(details.scope?.tenantWide).toBe(mode === "tenant-wide");
				expect(requests.map(request => request.path)).toEqual([
					`/api/data/namespaces/${namespace}/audit_logs`,
					iamCollections.users.path,
				]);
				const payload = requests[0]?.payload;
				expect(payload?.namespace).toBe(namespace);
				expect(Date.parse(String(payload?.end_time))).toBe(Math.floor(user.timestamp / 1000) * 1000);
				expect(Date.parse(String(payload?.end_time)) - Date.parse(String(payload?.start_time))).toBe(72 * 3600_000);
				for (const messages of [
					convertToLlm(session.messages),
					...modelRequests.map(request => request.messages),
				]) {
					const projected = messages.find(message => message.role === "toolResult");
					const facts = projected?.content[0];
					expect(facts?.type === "text" && JSON.parse(facts.text)).toMatchObject({ successful: 1 });
					expect(JSON.stringify(messages)).not.toMatch(
						/fixture-writer|fixture-iam-account|fixture-change|fixture-private-key|requestId/,
					);
				}
				const card = new ToolExecutionComponent(
					"xcsh_api",
					{ method: "POST", auditActivity: {} },
					{},
					undefined,
					{ requestRender() {} } as TUI,
					"/tmp",
					"fixture",
				);
				card.updateResult(result);
				for (const width of [48, 160]) {
					const lines = card.render(width);
					expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
					const visible = Bun.stripANSI(lines.join("\n"));
					expect(visible).toContain("Scanned 1 of 1 audit records");
					expect(visible).toContain("fixture-iam-account");
					expect(visible).toContain("fixture-writer@example.test");
					expect(visible).not.toMatch(/Request evidence|fixture-private-key/);
				}
			} finally {
				fetcher.mockRestore();
			}
		});
	},
);
