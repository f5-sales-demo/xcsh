import { expect, spyOn, test } from "bun:test";
import * as dns from "node:dns/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, type Context, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import * as natives from "@f5-sales-demo/pi-natives";
import { Settings } from "../src/config/settings";
import { createAgentSessionFixture } from "../src/sdk";
import { prepareTlsAuditStatus, requestsTlsAuditReview } from "../src/services/tls-audit-review";
import { clarifyTlsAuditTarget, preparedTlsAuditArguments } from "../src/services/tls-audit-target";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { auditSummaryText } from "../src/tools/tls-audit";
import { authenticatedFixtureContext } from "./context-fixture";
import { namedReport, report, targets } from "./fixtures/tls-readiness-report";

function assistant(
	model: Model,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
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
		timestamp: Date.now(),
	};
}

test("explicit conversation review is distinct from routine status and live verification", () => {
	for (const question of [
		"Review the conversation above.",
		"Compare the recorded audit results.",
		"Please explain the findings.",
		"Can you verify this conversation?",
	])
		expect(requestsTlsAuditReview(question), question).toBe(true);
	for (const question of [
		"What remains?",
		"Verify the load balancer edge.",
		"Verify the load balancer's readiness.",
		"Review the deployment report.",
		"Verify live whether the report is still accurate.",
		"Review the results and then run a probe.",
	])
		expect(requestsTlsAuditReview(question), question).toBe(false);
});

test("name-first configuration requests resolve only an unambiguous current HTTP inventory match", () => {
	const manager = SessionManager.inMemory();
	const namespace = "demo-app";
	const request =
		"For the edge load balancer, check configured TLS 1.3, PQC, HSTS, and HTTP redirect using configuration only.";
	manager.appendContextChange("example-corp", "example-corp", namespace);
	manager.appendMessage({ role: "user", content: "Assess configured TLS and PQC.", timestamp: Date.now() });
	manager.appendMessage({
		role: "toolResult",
		toolName: "tls_audit",
		toolCallId: "configuration-inventory",
		isError: false,
		timestamp: Date.now(),
		content: [],
		details: {
			...report,
			inventory: {
				...report.inventory!,
				entries: [
					...report.inventory!.entries,
					{ ...report.inventory!.entries[0]!, name: "tcp-edge", kind: "tcp_loadbalancer" },
				],
			},
			live: [],
		},
	});

	const branch = manager.getBranch();
	const target = { loadBalancer: "edge", namespace };
	expect(preparedTlsAuditArguments(request, branch, namespace)).toEqual(target);
	expect(
		preparedTlsAuditArguments(
			"Check the edge load balancer for configured TLS 1.3 using configuration only.",
			branch,
			namespace,
		),
	).toEqual(target);
	for (const phrase of [
		"the missing load balancer",
		"the tcp-edge load balancer",
		"the edge load balancer or the portal load balancer",
	]) {
		expect(preparedTlsAuditArguments(request.replace("the edge load balancer", phrase), branch, namespace)).toEqual(
			{},
		);
	}

	manager.appendMessage({ role: "user", content: request, timestamp: Date.now() });
	expect(preparedTlsAuditArguments(request, manager.getBranch(), namespace)).toEqual(target);
	manager.appendContextChange("other-connection", "other-tenant", namespace);
	expect(preparedTlsAuditArguments(request, manager.getBranch(), namespace)).toEqual({});
	expect(preparedTlsAuditArguments(request, branch, "other-namespace")).toEqual({});
});

test("name-first configuration requests never reuse a different previously audited load balancer", () => {
	const manager = SessionManager.inMemory();
	const namespace = "demo-app";
	manager.appendContextChange("example-corp", "example-corp", namespace);
	manager.appendMessage({ role: "user", content: "Assess configured TLS and PQC.", timestamp: Date.now() });
	manager.appendMessage({
		role: "toolResult",
		toolName: "tls_audit",
		toolCallId: "configuration-inventory",
		isError: false,
		timestamp: Date.now(),
		content: [],
		details: { ...report, live: [] },
	});
	const question =
		"For the edge load balancer, check configured TLS 1.3, hybrid PQC, HSTS, and HTTP redirect using configuration only.";
	const target = { loadBalancer: "edge", namespace };
	expect(preparedTlsAuditArguments(question, manager.getBranch(), namespace)).toEqual(target);
	manager.appendMessage({ role: "user", content: question, timestamp: Date.now() });
	manager.appendMessage({
		role: "toolResult",
		toolName: "tls_audit",
		toolCallId: "configured-edge",
		isError: false,
		timestamp: Date.now(),
		content: [],
		details: namedReport,
	});

	const branch = manager.getBranch();
	const missing = question.replace("the edge load balancer", "the missing load balancer");
	expect(preparedTlsAuditArguments(missing, branch, namespace)).toEqual({});
	expect(
		clarifyTlsAuditTarget(missing, branch, { ...target, activeNamespace: namespace, mode: "configuration" }),
	).toBe("Which XC load balancer should I audit?");
	for (const followUp of [question, "Check the same load balancer."]) {
		expect(preparedTlsAuditArguments(followUp, branch, namespace)).toEqual(target);
		expect(
			clarifyTlsAuditTarget(followUp, branch, { ...target, activeNamespace: namespace, mode: "configuration" }),
		).toBeUndefined();
	}
});

for (const capability of ["agent", "chat"] as const) {
	test(`TLS conversation review uses one disabled provider phase on ${capability} routes`, async () => {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-tls-review-"));
		const auth = await AuthStorage.create(join(cwd, "auth.db"));
		const manager = SessionManager.create(cwd, join(cwd, "sessions"));
		const environment = {
			XCSH_API_URL: "https://example-corp.example.test",
			XCSH_API_TOKEN: "synthetic-token",
			XCSH_CONTEXT_NAME: "example-corp",
			XCSH_TENANT: "example-corp",
			XCSH_NAMESPACE: "demo-app",
		};
		const settings = Settings.isolated({
			"xcsh.contextAuthority": "context",
			"bash.environment": environment,
			"retry.enabled": false,
		});
		const contextService = authenticatedFixtureContext(settings, join(cwd, "contexts"));
		const model = {
			...getBundledModel("openai", "gpt-4o-mini"),
			litellmAudit: { capability, credential: "synthetic", expiresAt: Date.now() + 120_000 },
		};
		auth.setRuntimeApiKey("openai", "synthetic-model-key");
		const appendAudit = (details: typeof report, id: string) => {
			manager.appendMessage({ role: "user", content: "Verify TLS for the listeners.", timestamp: Date.now() });
			manager.appendMessage(
				assistant(
					model,
					[{ type: "toolCall", id, name: "tls_audit", arguments: { inventory: "verify-all" } }],
					"toolUse",
				),
			);
			manager.appendMessage({
				role: "toolResult",
				toolName: "tls_audit",
				toolCallId: id,
				isError: false,
				timestamp: Date.now(),
				content: [{ type: "text", text: "Stale compact text" }],
				details,
			});
		};

		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: Parameters<typeof globalThis.fetch>[0]) => {
					const path = new URL(typeof input === "string" || input instanceof URL ? input : input.url).pathname;
					if (
						path === "/api/config/namespaces/demo-app/http_loadbalancers" ||
						path === "/api/config/namespaces/demo-app/tcp_loadbalancers"
					)
						return Response.json({ items: [] });
					throw new Error("Unexpected XC request");
				},
				{ preconnect: () => {} },
			),
		);
		const resolve = spyOn(dns, "lookup").mockImplementation(async () => {
			throw new Error("Unexpected DNS request");
		});
		const probe = spyOn(natives, "tlsAuditAddress").mockImplementation(async () => {
			throw new Error("Unexpected TLS probe");
		});
		let session: Awaited<ReturnType<typeof createAgentSessionFixture>>["session"] | undefined;
		try {
			({ session } = await createAgentSessionFixture({
				cwd,
				agentDir: cwd,
				settings,
				contextService,
				authStorage: auth,
				sessionManager: manager,
				model,
				skipPythonPreflight: true,
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
			}));
			const requests: Context[] = [];
			let fail = false;
			session.agent.streamFn = (selected, context, options) => {
				expect(selected.id).toBe(model.id);
				expect(options?.toolChoice).toBeUndefined();
				requests.push(context);
				const stream = new AssistantMessageEventStream();
				if (fail) {
					const message = assistant(selected, [], "error");
					message.errorMessage = "Synthetic provider failure";
					stream.push({ type: "error", reason: "error", error: message });
				} else {
					// A misbehaving provider cannot use this phase to launch any tool.
					const message = assistant(
						selected,
						[
							{ type: "text", text: "TLS verified. The application returned HTTP 404." },
							{ type: "toolCall", id: "unexpected", name: "tls_audit", arguments: { inventory: "verify-all" } },
						],
						"toolUse",
					);
					stream.push({ type: "done", reason: "toolUse", message });
				}
				return stream;
			};
			manager.appendContextChange("example-corp", "example-corp", "demo-app");
			await session.prompt("List the load balancers.");
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", preparedAnswerFor: "xcsh_api" });
			expect(requests).toHaveLength(0);
			fetch.mockClear();

			manager.appendContextChange("example-org", "example-org", "demo-app");
			appendAudit(
				{
					...report,
					configurationScope: { ...report.configurationScope!, tenant: "example-org" },
					inventory: { ...report.inventory!, entries: [], gaps: ["private-other-context.example.test"] },
				},
				"call_other",
			);
			manager.appendContextChange("example-corp", "example-corp", "demo-app");
			appendAudit(namedReport, "call_named");
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			await session.prompt("What remains?");
			const namedStatus = session.messages.at(-1);
			expect(requests).toHaveLength(0);
			expect(namedStatus?.role === "assistant" && namedStatus.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("Live TLS"),
			});
			expect(JSON.stringify(namedStatus)).toContain("demo-app/edge");

			appendAudit(report, "call_current");
			manager.appendContextChange("example-corp", "example-corp", "demo-app");
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			for (const prompt of ["What remains?", "What’s left?"]) {
				await session.prompt(prompt);
				expect(requests).toHaveLength(0);
				const status = JSON.stringify(session.messages.at(-1));
				for (const value of ["demo-app", "Pending: 1", "Unresolved: 1"]) expect(status).toContain(value);
				expect(status).not.toContain("PQC readiness by load balancer");
				session.agent.replaceMessages(manager.buildSessionContext().messages);
			}
			expect(session.messages.filter(message => message.role === "toolResult")).toHaveLength(4);
			await manager.flush();
			const restored = await SessionManager.open(manager.getSessionFile()!);
			const savedBranch = restored.getBranch();
			expect(prepareTlsAuditStatus("What remains?", savedBranch, report.configurationScope)).toContain("Pending: 1");
			expect(preparedTlsAuditArguments("Continue.", savedBranch, "demo-app")).toEqual({ inventory: "continue" });
			const question = "Review the conversation and explain the recorded findings.";
			await session.prompt(question);
			expect(requests).toHaveLength(1);
			const context = requests[0]!;
			expect(context.tools).toBeUndefined();
			expect(context.systemPrompt).toContain("Describe HTTP status as application behavior");
			expect(context.messages.at(-1)?.role).toBe("user");
			const result = context.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "call_current",
			);
			expect(result?.role === "toolResult" ? result.toolCallId : undefined).toBe(
				capability === "agent" ? "call_current" : undefined,
			);
			const provided = JSON.stringify(capability === "agent" ? result?.content : context.messages);
			for (const target of targets) expect(provided).toContain(new URL(target.endpoint).hostname);
			for (const value of ["HTTP 400", "HTTP 404", "Unresolved", "Pending", "Namespace demo-app"])
				expect(provided).toContain(value);
			expect(provided).not.toContain("private-other-context.example.test");
			expect(provided).not.toContain("Stale compact text");
			const final = session.messages.at(-1);
			expect(final?.role === "assistant" && final.content).toEqual([
				{ type: "text", text: "TLS verified. The application returned HTTP 404." },
			]);
			expect(
				manager
					.getBranch()
					.some(entry => entry.type === "custom_message" && entry.customType === "tls-audit-review"),
			).toBe(false);

			fail = true;
			await session.prompt("Compare the recorded audit results.");
			expect(requests).toHaveLength(2);
			expect(
				session.messages.some(
					message => message.role === "assistant" && message.errorMessage === "Synthetic provider failure",
				),
			).toBe(true);
			expect(
				session.messages.some(message => message.role === "toolResult" && message.toolCallId === "call_current"),
			).toBe(true);

			manager.appendContextChange("example-corp", "example-corp", "demo-app-2");
			await session.prompt("Verify the conversation.");
			expect(requests).toHaveLength(2);
			expect(JSON.stringify(session.messages.at(-1))).toContain("no recorded TLS audit evidence");

			manager.appendContextChange("example-corp", "example-corp", "demo-app");
			appendAudit(namedReport, "call_before_switch");
			manager.appendContextChange("example-corp", "example-corp", "demo-app-2");
			session.agent.replaceMessages(manager.buildSessionContext().messages);
			await session.prompt("What remains?");
			expect(requests).toHaveLength(2);
			expect(JSON.stringify(session.messages.at(-1))).toContain("no applicable saved TLS audit");
			expect(JSON.stringify(session.messages.at(-1))).not.toContain("demo-app/edge");

			manager.appendMessage({ role: "user", content: "Discuss the release schedule.", timestamp: Date.now() });
			manager.appendMessage(assistant(model, [{ type: "text", text: "Release work is pending." }], "stop"));
			expect(prepareTlsAuditStatus("What remains?", manager.getBranch(), report.configurationScope)).toBeUndefined();

			manager.appendContextChange("example-corp", "example-corp", "demo-app");
			appendAudit({ ...report, inventoryBatch: undefined, live: [] }, "call_assessed");
			expect(prepareTlsAuditStatus("What remains?", manager.getBranch(), report.configurationScope)).toBe(
				"Namespace demo-app · Configuration only. 20 listener authorities need live TLS and hybrid PQC checks. No new checks ran.",
			);

			expect(fetch).not.toHaveBeenCalled();
			expect(resolve).not.toHaveBeenCalled();
			expect(probe).not.toHaveBeenCalled();
			const print = auditSummaryText(report);
			expect(print).toContain("portal (HTTP) · Authorities");
			expect(print).toContain("PQC readiness: Yes · TLS version: TLS 1.3");
			expect(print).toContain("Certificate: verified · HTTPS response: HTTP 404");
		} finally {
			fetch.mockRestore();
			resolve.mockRestore();
			probe.mockRestore();
			await session?.dispose();
			auth.close();
			await rm(cwd, { recursive: true, force: true });
		}
	}, 30_000);
}
