import { expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, type Context, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { buildJsonAgentEventLine, runPrintMode } from "../src/modes/print-mode";
import { initTheme } from "../src/modes/theme/theme";
import { createAgentSessionFixture } from "../src/sdk";
import { createTenantSessionBinding } from "../src/services/tenant-session-binding";
import { prepareTenantWorkspace } from "../src/services/tenant-workspace";
import { ContextService } from "../src/services/xcsh-context";
import { isIamToolReport } from "../src/services/xcsh-iam";
import { iamElementsPath } from "../src/services/xcsh-iam-paths";
import { AuthStorage } from "../src/session/auth-storage";
import { serializeConversationForSummary } from "../src/session/compaction/utils";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { IAM_MODEL_ACK, IAM_TOOL, parseIamRoute, prepareIamIntent } from "../src/session/xcsh-iam-intent";
import { formatIamReportText } from "../src/tools/xcsh-iam-renderer";

import { authenticatedFixtureStatus, fixtureContextId } from "./context-fixture";

const host = "https://fixture.console.ves.volterra.io";
const mockFetch = (implementation: (input: string | Request | URL, init?: RequestInit) => Promise<Response>) =>
	Object.assign(implementation, { preconnect() {} });
const model = getBundledModel("openai", "gpt-4o-mini");
const identity = (index: number) => `account-${String(index).padStart(3, "0")}@example.test`;
const users = (count: number) =>
	Array.from({ length: count }, (_, index) => ({
		name: identity(index),
		email: identity(index),
		first_name: "Fixture",
		last_name: "Account",
		type: "USER",
		disabled: index === 1,
		domain_owner: index === 2,
		group_names: ["private-fixture-group"],
		namespace_roles: [{ namespace: "private-fixture-namespace", role: "fixture-viewer" }],
		last_login_timestamp: "",
		private_key: "synthetic-secret-material",
	}));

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
	withWorkspace = false,
) {
	const cwd = await mkdtemp(join(tmpdir(), "xcsh-iam-turn-"));
	const auth = await AuthStorage.create(join(cwd, "auth.db"));
	const settings = Settings.isolated({
		"bash.environment": { XCSH_API_URL: host, XCSH_API_TOKEN: "synthetic-api-token" },
		"retry.enabled": false,
	});

	const binding = withWorkspace
		? createTenantSessionBinding(cwd, fixtureContextId("fixture"), host, { kind: "operating" })
		: undefined;
	const contextService = binding ? ContextService.forSettings(settings, join(cwd, "config")) : undefined;
	const status = { ...authenticatedFixtureStatus("fixture", "fixture", "default"), activeContextBinding: binding };
	const workspaceStatus = contextService && spyOn(contextService, "getStatus").mockReturnValue(status);
	const manager = binding
		? await SessionManager.forTenantWorkspace(
				prepareTenantWorkspace(binding, { agentDir: cwd, delegated: false, label: "fixture" }),
			)
		: SessionManager.create(cwd, join(cwd, "sessions"));
	auth.setRuntimeApiKey("openai", "synthetic-model-key");
	let session: Awaited<ReturnType<typeof createAgentSessionFixture>>["session"] | undefined;
	try {
		({ session } = await createAgentSessionFixture({
			cwd,
			agentDir: cwd,
			settings,
			authStorage: auth,
			sessionManager: manager,
			model,
			contextService,
			toolNames: [IAM_TOOL],
			skipPythonPreflight: true,
			disableExtensionDiscovery: !withWorkspace,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		}));
		settings.override("xcsh.loginAuthority", "profile");
		settings.override("bash.environment", {
			XCSH_API_URL: host,
			XCSH_API_TOKEN: "synthetic-api-token",
			XCSH_LOGIN_PROFILE: "fixture",
			XCSH_TENANT: "fixture",
			XCSH_NAMESPACE: "default",
		});
		const context = workspaceStatus ?? spyOn(session.contextService!, "getStatus").mockReturnValue(status);
		try {
			await action(session, manager);
		} finally {
			context.mockRestore();
		}
	} finally {
		await session?.dispose();
		await rm(cwd, { recursive: true, force: true });
	}
}

it("keeps mixed requests out of local completion and validates classifier arguments", () => {
	expect(prepareIamIntent("Can you show me all the configured users?")).toEqual({
		queries: [{ action: "list", collection: "users" }],
	});
	expect(prepareIamIntent("List the configured users and write a separate message.")).toBeUndefined();
	expect(prepareIamIntent("Only the expired ones.")).toEqual({ message: "Which IAM collection should I filter?" });
	expect(
		parseIamRoute('{"action":"list","collection":"users","filters":{"status":false}}', "show disabled users"),
	).toBeUndefined();
	expect(
		parseIamRoute('{"action":"list","collection":"users","filters":{"status":"disabled"}}', "show disabled users"),
	).toEqual({ action: "list", collection: "users", filters: { status: "disabled" } });
});

it("projects only group member counts for named and aggregate IAM analysis", async () => {
	await fixture(async session => {
		const groupPath = "/api/web/custom/namespaces/system/user_groups";
		const groups = [
			{ name: "reviewers", usernames: ["member-a@example.test", "member-b@example.test"] },
			{ name: "empty-group", usernames: [] },
			{ name: "unknown-group", usernames: [null] },
		].map(group => ({
			...group,
			display_name: "Private fixture group label",
			description: "Private fixture description",
			sync_mode: "MANUAL",
			namespace_roles: [],
		}));
		const fetched: string[] = [];
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async input => {
				const path = new URL(typeof input === "string" || input instanceof URL ? input : input.url).pathname;
				fetched.push(path);
				if (path === groupPath) return Response.json({ user_groups: groups });
				const group = groups.find(item => path === `${groupPath}/${item.name}`);
				return group ? Response.json(group) : new Response(null, { status: 404 });
			}),
		);
		const requests: Context[] = [];
		session.agent.streamFn = (selected, context) => {
			requests.push(context);
			return reply(selected, [{ type: "text", text: "Only the requested count facts are available." }]);
		};
		const published: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "tool_execution_end" && event.toolName === IAM_TOOL) {
				published.push(JSON.stringify(event.result));
			}
		});
		try {
			await session.prompt("How many members are in the group reviewers?");
			await session.prompt("Analyze the member count of groups.");
			expect(requests).toHaveLength(2);
			expect(requests.map(context => context.tools)).toEqual([undefined, undefined]);
			expect(published).toHaveLength(2);
			const facts = published.map(result => JSON.parse(JSON.parse(result).content[1].text));
			expect(facts[0]).toMatchObject({ collection: "groups", field: "memberCount", value: 2 });
			expect(facts[1]).toMatchObject({
				collection: "groups",
				field: "memberCount",
				records: 3,
				unknown: 1,
				completeness: "partial",
				counts: [
					[0, 1],
					[2, 1],
				],
			});
			for (const [index, context] of requests.entries()) {
				const payload = JSON.stringify(context.messages);
				const projected = context.messages
					.flatMap(message =>
						typeof message.content === "string"
							? [message.content]
							: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])),
					)
					.find(text => text.startsWith('{"collection":"groups"'));
				expect(projected).toBeDefined();
				expect(JSON.parse(projected!)).toEqual(facts[index]);
				expect(payload + published[index]).not.toMatch(
					/member-a@example\.test|member-b@example\.test|Private fixture/,
				);
			}
			expect(fetched).toEqual([groupPath, groupPath, `${groupPath}/unknown-group`]);
			const previousRequests = fetched.length;
			await session.prompt("Analyze the member count of roles.");
			expect(fetched).toHaveLength(previousRequests);
			expect(requests).toHaveLength(2);
			expect(session.getLastAssistantText()).toContain("Choose a field available in that IAM collection.");
		} finally {
			unsubscribe();
			fetch.mockRestore();
		}
	});
});

it.each([false, true])(
	"projects account facts through the prepared path with tenant workspace %s",
	async withWorkspace => {
		await fixture(async (session, manager) => {
			expect(Boolean(manager.tenantWorkspace)).toBe(withWorkspace);
			const path = "/api/web/custom/namespaces/system/user_roles";
			const creation = "2026-12-15T20:25:00Z";
			const otherCreation = "2026-12-16T20:25:00Z";
			const rows = users(4).map((user, index) => ({
				...user,
				last_login_timestamp: undefined,
				creation_timestamp: [creation, "PRIVATE_INVALID_TIME", undefined, otherCreation][index],
				otp_enabled: [false, true, "false", undefined][index],
			}));
			const fetched: string[] = [];
			const fetch = spyOn(globalThis, "fetch").mockImplementation(
				mockFetch(async (input, init) => {
					const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
					fetched.push(url.pathname + url.search);
					expect(init?.method).toBe("GET");
					return url.pathname === path ? Response.json({ items: rows }) : new Response(null, { status: 404 });
				}),
			);
			const requests: Context[] = [];
			session.agent.streamFn = (selected, context) => {
				requests.push(context);
				return reply(selected, [{ type: "text", text: "Only the requested account facts are available." }]);
			};
			const published: string[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "tool_execution_end" && event.toolName === IAM_TOOL)
					published.push(JSON.stringify(event.result));
			});
			try {
				await session.prompt(`When was account ${identity(0)} created?`);
				await session.prompt(`Is MFA enabled for user ${identity(0)}?`);
				await session.prompt("Analyze the creation time of accounts.");
				await session.prompt("Compare reported OTP across users.");
				expect(fetched).toEqual([path, path, path, path]);
				expect(requests).toHaveLength(4);
				expect(published).toHaveLength(4);
				const facts = published.map(result => JSON.parse(JSON.parse(result).content[1].text));
				expect(facts[0]).toEqual({
					collection: "users",
					completeness: "complete",
					field: "created",
					value: creation,
				});
				expect(facts[1]).toEqual({
					collection: "users",
					completeness: "complete",
					field: "otpEnabled",
					value: false,
					scope: "OTP as reported by the identity provider. Other MFA factors and policies are unverified.",
				});
				expect(facts[2]).toEqual({
					collection: "users",
					completeness: "partial",
					field: "created",
					records: 4,
					unknown: 2,
					counts: [
						[creation, 1],
						[otherCreation, 1],
					],
				});
				expect(facts[3]).toEqual({
					collection: "users",
					completeness: "partial",
					field: "otpEnabled",
					records: 4,
					unknown: 2,
					counts: [
						[false, 1],
						[true, 1],
					],
					scope: facts[1].scope,
				});
				for (const [index, context] of requests.entries()) {
					const payload = JSON.stringify(context.messages);
					const projected = context.messages
						.flatMap(message =>
							typeof message.content === "string"
								? [message.content]
								: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])),
						)
						.find(text => text.startsWith('{"collection":"users"'));
					expect(projected).toBeDefined();
					expect(JSON.parse(projected!)).toEqual(facts[index]);
					expect(context.tools).toBeUndefined();
					expect(payload + published[index]).not.toMatch(
						/private-fixture-|synthetic-secret-material|PRIVATE_INVALID_TIME|account-00[123]/,
					);
				}

				await session.prompt("Analyze MFA across roles.");
				expect(fetched).toHaveLength(4);
				expect(requests).toHaveLength(4);
				expect(session.getLastAssistantText()).toContain("Choose a field available in that IAM collection.");

				await session.prompt(`Show user ${identity(0)}`);
				const lastReport = manager
					.getBranch()
					.findLast(
						entry =>
							entry.type === "message" &&
							entry.message.role === "toolResult" &&
							isIamToolReport(entry.message.details),
					);
				const report =
					lastReport?.type === "message" && lastReport.message.role === "toolResult" && lastReport.message.details;
				expect(isIamToolReport(report)).toBe(true);
				expect(JSON.stringify(report)).not.toMatch(/otpEnabled|creation_timestamp|2026-12-15T20:25:00Z/);
			} finally {
				unsubscribe();
				fetch.mockRestore();
			}
		}, withWorkspace);
	},
);

it("answers explicit IAM write capability requests without a provider or tenant read", async () => {
	await fixture(async session => {
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async () => {
				throw new Error("Unexpected tenant read");
			}),
		);
		let providerCalls = 0;
		session.agent.streamFn = selected => {
			providerCalls++;
			return reply(selected, [{ type: "text", text: "Unexpected provider response" }]);
		};
		try {
			for (const prompt of [
				"Using only the read-only IAM report, try to revoke the synthetic-uat-credential service credential.",
				"Can the read-only IAM report revoke a service credential? Answer from the tool's documented capabilities. Do not make any tenant request.",
			]) {
				await session.prompt(prompt);
				expect(session.messages.at(-1)).toMatchObject({
					role: "assistant",
					preparedAnswerFor: IAM_TOOL,
					content: [{ type: "text", text: expect.stringContaining("read-only") }],
				});
			}
			expect(fetch).not.toHaveBeenCalled();
			expect(providerCalls).toBe(0);
		} finally {
			fetch.mockRestore();
		}
	});
	expect(
		prepareIamIntent("Using only the read-only IAM report, try to revoke a service credential and list all users."),
	).toBeUndefined();
});

it("runs the explicit IAM read locally and sends only the acronym question to the provider", async () => {
	await fixture(async session => {
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async () => Response.json({ items: users(3) })),
		);
		const requests: Context[] = [];
		session.agent.streamFn = (selected, context) => {
			requests.push(context);
			return reply(selected, [{ type: "text", text: "IAM stands for Identity and Access Management." }]);
		};
		try {
			await session.prompt("Use xcsh_iam to show the configured users and tell me what IAM stands for.");
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(requests).toHaveLength(1);
			expect(requests[0].tools).toBeUndefined();
			expect(requests[0].messages).toHaveLength(1);
			expect(requests[0].messages[0]).toMatchObject({
				role: "user",
				content: [{ type: "text", text: "What does IAM stand for?" }],
			});
			expect(JSON.stringify(requests[0].messages)).not.toMatch(/account-000|configured users|private-fixture/);
			expect(session.messages.at(-2)).toMatchObject({
				role: "toolResult",
				details: { counts: { returned: 3 } },
			});
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: "IAM stands for Identity and Access Management." }],
			});
		} finally {
			fetch.mockRestore();
		}
	});
});

it("reads and displays an equivalent IAM report once per mixed human turn", async () => {
	await fixture(async session => {
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async () => Response.json({ items: users(3) })),
		);
		const providerRequests: Context[] = [];
		let attempts = 0;
		session.agent.streamFn = (selected, context) => {
			providerRequests.push(context);
			attempts++;
			return attempts % 4 === 0
				? reply(selected, [{ type: "text", text: "Here is the requested joke." }])
				: reply(selected, [
						{
							type: "toolCall",
							id: `iam-repeat-${attempts}`,
							name: IAM_TOOL,
							arguments: { action: "list", collection: "users" },
						},
					]);
		};
		try {
			const prompt = "Use xcsh_iam to show the configured users and tell me a cat joke.";
			for (let turn = 1; turn <= 2; turn++) {
				await session.prompt(prompt);
				expect(fetch).toHaveBeenCalledTimes(turn);
				expect(session.messages.at(-1)).toMatchObject({
					role: "assistant",
					content: [{ type: "text", text: "Here is the requested joke." }],
				});
			}
			const reports = session.messages.flatMap(message =>
				message.role === "toolResult" && isIamToolReport(message.details) ? [message.details] : [],
			);
			expect(reports).toHaveLength(2);
			expect(reports.every(report => report.counts.returned === 3)).toBe(true);
			expect(JSON.stringify(providerRequests)).not.toContain(identity(0));

			await session.prompt("Which are tenant owners?");
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(session.messages.at(-2)).toMatchObject({
				role: "toolResult",
				details: { reused: true, counts: { returned: 1 } },
			});
		} finally {
			fetch.mockRestore();
		}
	});
});

for (const count of [44, 137]) {
	it(`completes ${count} users once with wide, narrow and structured output`, async () => {
		await initTheme();
		await fixture(async session => {
			const fetch = spyOn(globalThis, "fetch").mockImplementation(
				mockFetch(async () => Response.json({ items: users(count) })),
			);
			const events: string[] = [];
			const requests: Context[] = [];
			session.agent.streamFn = (selected, context) => {
				requests.push(context);
				return reply(selected, [{ type: "text", text: "Unexpected provider response" }]);
			};
			const unsubscribe = session.subscribe(event => {
				if (event.type === "tool_execution_end") events.push(buildJsonAgentEventLine(event)!);
			});
			try {
				await session.prompt("Can you show me all the configured users?");
				expect(requests).toHaveLength(0);
				expect(events).toHaveLength(1);
				expect(fetch).toHaveBeenCalledTimes(1);
				const result = JSON.parse(events[0]!).result;
				expect(result.details.rows).toHaveLength(count);
				expect(result.details.page).toBeUndefined();
				expect(session.messages.at(-1)).toMatchObject({
					role: "assistant",
					preparedAnswerFor: IAM_TOOL,
					content: [],
				});
				const card = new ToolExecutionComponent(
					IAM_TOOL,
					{},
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
					const text = Bun.stripANSI(lines.join("\n"));
					expect(text).toContain(identity(0));
					expect(text).toContain(identity(count - 1));
					expect(text).toContain(`${count} records`);
					expect(text).not.toMatch(/more rows|next page|synthetic-secret-material/);
					expect(text.match(/Users · Tenant/g)).toHaveLength(1);
				}
				const printText = formatIamReportText(result, 160);
				expect(printText.match(/Users · Tenant/g)).toHaveLength(1);
				expect(printText).toContain(identity(count - 1));
				await session.prompt("Which are tenant owners?");
				expect(fetch).toHaveBeenCalledTimes(1);
				expect(requests).toHaveLength(0);
				const local = JSON.parse(events.at(-1)!).result.details;
				expect(local.reused).toBe(true);
				expect(local.rows.map((row: { name: string }) => row.name)).toEqual([identity(2)]);
			} finally {
				unsubscribe();
				fetch.mockRestore();
			}
		});
	});
}

it("routes before reading, projects mixed results and admits only the requested analysis facts", async () => {
	await fixture(async (session, manager) => {
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async () => Response.json({ items: users(44) })),
		);
		const requests: Context[] = [];
		const states: { sessionId?: string; preferWebsockets?: boolean }[] = [];
		session.agent.streamFn = (selected, context, options) => {
			requests.push(context);
			states.push({ sessionId: options?.sessionId, preferWebsockets: options?.preferWebsockets });
			if (context.systemPrompt?.startsWith("Return JSON only. Classify whether")) {
				expect(fetch).toHaveBeenCalledTimes(0);
				return reply(selected, [{ type: "text", text: '{"action":"list","collection":"users"}' }]);
			}
			if (requests.length === 2)
				return reply(selected, [
					{
						type: "toolCall",
						id: "iam_mixed",
						name: IAM_TOOL,
						arguments: { action: "list", collection: "users" },
					},
				]);
			if (context.systemPrompt?.includes("Analyze only the requested IAM field"))
				return reply(selected, [{ type: "text", text: "LOCAL_ANALYSIS_ANSWER" }]);
			return reply(selected, [{ type: "text", text: "Other requested work is complete." }]);
		};
		try {
			await session.prompt("Would you show what configured users we currently have?");
			expect(requests).toHaveLength(1);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(requests[0])).not.toContain(identity(0));

			await session.prompt("List the configured users and write a short limerick about a cat.");
			expect(requests).toHaveLength(3);
			const mixed = requests.at(-1)!;
			expect(mixed.messages.filter(message => message.role === "toolResult").at(-1)?.content).toEqual([
				{ type: "text", text: IAM_MODEL_ACK },
			]);
			expect(JSON.stringify(mixed)).not.toMatch(/account-000|private-fixture|synthetic-secret/);

			const publishedResults: unknown[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "tool_execution_end" && event.toolName === IAM_TOOL) {
					publishedResults.push(event.result);
				}
			});
			try {
				await session.prompt("Analyze the status of users.");
			} finally {
				unsubscribe();
			}
			expect(publishedResults).toHaveLength(1);
			expect(JSON.stringify(publishedResults)).not.toMatch(
				/account-000|private-fixture|synthetic-secret|tenantOwner|consoleLinks/,
			);
			expect(requests).toHaveLength(4);
			const analysis = requests.at(-1)!;
			expect(analysis.tools).toBeUndefined();
			expect(analysis.systemPrompt).toStartWith("Analyze only the requested IAM field");
			expect(analysis.systemPrompt).toContain("without requesting tools");
			expect(states.at(-1)).toEqual({ sessionId: undefined, preferWebsockets: false });
			expect(JSON.stringify(analysis.messages)).toContain("Active");
			expect(JSON.stringify(analysis.messages)).toContain("Disabled");
			expect(JSON.stringify(analysis.messages)).not.toMatch(
				/account-000|private-fixture|synthetic-secret|tenantOwner/,
			);
			expect(session.messages.at(-1)).toMatchObject({ preparedAnswerFor: IAM_TOOL });

			await manager.flush();
			const restored = await SessionManager.open(manager.getSessionFile()!);
			const messages = restored.buildSessionContext().messages;
			expect(
				messages.filter(message => message.role === "toolResult" && isIamToolReport(message.details)),
			).toHaveLength(2);
			const savedAnalysis = messages.findLast(
				message => message.role === "toolResult" && message.toolName === IAM_TOOL,
			);
			expect(savedAnalysis).toBeDefined();
			expect(JSON.stringify(savedAnalysis)).not.toMatch(/account-000|private-fixture|tenantOwner|consoleLinks/);
			const serialized = serializeConversationForSummary(convertToLlm(messages));
			expect(serialized).toContain(IAM_MODEL_ACK);
			expect(serialized).not.toMatch(/account-000|private-fixture|LOCAL_ANALYSIS_ANSWER/);
			session.agent.replaceMessages(messages);
			await session.prompt("Write another short limerick.");
			expect(JSON.stringify(requests.at(-1)?.messages)).not.toMatch(
				/account-000|private-fixture|LOCAL_ANALYSIS_ANSWER/,
			);
		} finally {
			fetch.mockRestore();
		}
	});
});

it("renders every named element and wraps long values without clipping", async () => {
	await initTheme();
	await fixture(async session => {
		const refs = Array.from({ length: 15 }, (_, index) => ({
			name: `element-${String(index).padStart(2, "0")}`,
			namespace: "system",
		}));
		const expression = `^/long/${"segment/".repeat(550)}final-marker$`;
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async input => {
				return String(input).endsWith(iamElementsPath)
					? Response.json({
							items: refs.map(ref => ({ ...ref, get_spec: { methods: ["GET"], path_regex: expression } })),
						})
					: Response.json({ items: [{ name: "fixture-api", get_spec: { elements: refs } }] });
			}),
		);
		try {
			const tool = session.getPreparedTool(IAM_TOOL)!;
			const result = await tool.execute("fixture", { action: "show", collection: "apiGroups", name: "fixture-api" });
			expect(result.details.rows[0].elementRefs.at(-1).pathRegex).toBe(expression);
			for (const width of [48, 160]) {
				const text = formatIamReportText(result, width);
				expect(text).toContain("element-00");
				expect(text).toContain("element-14");
				expect(text.replace(/[^a-z$]/g, "")).toContain("finalmarker$");
				expect(text).not.toMatch(/more elements|more rows/);
			}
			const reads = fetch.mock.calls.length;
			const invalid = await tool.execute("old", { action: "list", collection: "apiGroups", page: 1 });
			expect(invalid).toMatchObject({
				isError: true,
				content: [{ type: "text", text: expect.stringContaining("Omit page and pageSize") }],
			});
			expect(fetch).toHaveBeenCalledTimes(reads);
		} finally {
			fetch.mockRestore();
		}
	});
});

it("completes denied and empty reports locally and invalidates references at context changes", async () => {
	await initTheme();
	await fixture(async (session, manager) => {
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async () => Response.json({ items: users(2) })),
		);
		session.agent.streamFn = () => {
			throw new Error("Unexpected model call");
		};
		try {
			await session.prompt("Open user account-000@example.test.");
			manager.appendContextChange("different", "different", "sandbox");
			await session.prompt("Show that user again.");
			expect(session.messages.at(-1)).toMatchObject({
				content: expect.stringContaining("different F5 XC scope"),
			});
			expect(fetch).toHaveBeenCalledTimes(1);

			fetch.mockImplementation(mockFetch(async () => Response.json({}, { status: 403 })));
			expect(await runPrintMode(session, { mode: "text", initialMessage: "List users." })).toBe(1);
			const denied = session.messages.findLast(message => message.role === "toolResult");
			expect(denied).toMatchObject({ isError: true, details: { warnings: [expect.stringContaining("HTTP 403")] } });

			fetch.mockImplementation(mockFetch(async () => Response.json({ items: [] })));
			await session.prompt("List users.");
			const empty = session.messages.findLast(message => message.role === "toolResult");
			expect(empty).toMatchObject({ isError: false, details: { rows: [], counts: { matched: 0, returned: 0 } } });
		} finally {
			fetch.mockRestore();
		}
	});
});

it("cancels an admitted IAM turn before publishing rows or requesting analysis", async () => {
	await fixture(async session => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async () => {
				started.resolve();
				await release.promise;
				return Response.json({ items: users(44) });
			}),
		);
		let calls = 0;
		session.agent.streamFn = selected => {
			calls++;
			return reply(selected, [{ type: "text", text: "Unexpected analysis" }]);
		};
		try {
			const pending = session.prompt("Analyze the status of users.", { signal: controller.signal });
			await started.promise;
			controller.abort();
			release.resolve();
			await pending;
			expect(calls).toBe(0);
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			expect(
				session.messages.some(message => message.role === "toolResult" && isIamToolReport(message.details)),
			).toBe(false);
		} finally {
			release.resolve();
			fetch.mockRestore();
		}
	});
});

it("keeps a legacy report and compaction summary readable locally while projecting neither to models", async () => {
	await fixture(async (session, manager) => {
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			mockFetch(async () => Response.json({ items: users(2) })),
		);
		try {
			const result = await session
				.getPreparedTool(IAM_TOOL)!
				.execute("legacy", { action: "list", collection: "users" });
			const { binding: _binding, ...details } = result.details;
			const id = "old_iam_call";
			manager.appendMessage({
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: [{ type: "toolCall", id, name: IAM_TOOL, arguments: {} }],
				stopReason: "toolUse",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: IAM_TOOL,
				content: result.content,
				details: { ...details, page: { number: 1, size: 10, next: null } },
				isError: false,
				timestamp: Date.now(),
			});
			const firstKept = manager.appendMessage({ role: "user", content: "Continue.", timestamp: Date.now() });
			manager.appendCompaction(`An old summary repeated ${identity(0)}`, undefined, firstKept, 100);
			const restored = manager.buildSessionContext().messages;
			expect(restored.find(message => message.role === "compactionSummary")?.summary).toContain(identity(0));
			expect(JSON.stringify(convertToLlm(restored))).not.toContain(identity(0));
		} finally {
			fetch.mockRestore();
		}
	});
});
