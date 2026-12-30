import { expect, test } from "bun:test";
import { Agent, type AgentTool } from "@f5-sales-demo/pi-agent-core";
import { type AssistantMessage, getBundledModel } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { Type } from "@sinclair/typebox";
import { remainingSharedReportFixtures } from "../scripts/shared-report-fixtures";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { ConsoleRoute } from "../src/internal-urls/console-link-types";
import {
	consoleInventoryDrawer,
	consoleInventoryLink,
	consoleInventoryRoute,
	consoleInventoryRoutes,
	inventoryObjectPath,
	newConsoleInventoryQuery,
	resolveInventoryScope,
} from "../src/services/console-inventory";
import { consoleInventoryIntent } from "../src/services/console-inventory-intent";
import { readConsoleInventoryRoute } from "../src/services/console-inventory-read";
import { captureNextContextExecution } from "../src/services/context-execution";
import type { InventoryCard } from "../src/services/http-load-balancer-inventory";
import { readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { XCSHApiClient } from "../src/services/xcsh-api-client";
import type { ContextService } from "../src/services/xcsh-context";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { findAdjacentInventoryCards, inventoryCard } from "../src/session/http-load-balancer-inventory";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { XcshConsoleTool } from "../src/tools/xcsh-console";

import { authenticatedFixtureStatus } from "./context-fixture";

const workspace = "shared-configuration";
const tenant = "example-corp";
const origin = "https://example-corp.console.ves.volterra.io";
const context = { base: origin, mode: "direct" as const, namespace: "demo" };
const namespace = "shared";
const secret = crypto.randomUUID();
const subject = { tenant, namespace, secrets: [secret] };
const signal = new AbortController().signal;
const settings = Settings.isolated();
const execution = captureNextContextExecution(settings);
const routes = consoleInventoryRoutes().filter(route => route.workspace === workspace);
const routeFor = (label: string) => routes.find(route => route.label === label)!;
const item = {
	name: "sample-edge",
	metadata: { name: "sample-edge", namespace, description: "Summary " + secret, annotations: { key: secret } },
	tenant,
	get_spec: {
		api_token: secret,
		blocking: {},
		http_health_check: { path: "/ready" },
		interval: 5,
		timeout: 2,
		healthy_threshold: 2,
		unhealthy_threshold: 2,
		any_server: {},
		rules: [],
	},
};
const responseFor = (body: unknown, status = 200) =>
	new XCSHApiClient({ apiUrl: origin, apiToken: secret, fetch: async () => Response.json(body, { status }) });

test("reconciles all 84 pinned Shared Configuration destinations", () => {
	const catalog = require("../src/internal-urls/console-links.generated.json") as ConsoleRoute[];
	const pinned = catalog.filter(route => route[2] === workspace);
	expect(pinned).toHaveLength(84);
	expect(routes).toHaveLength(48);
	for (const [id, template, , , , type] of pinned) {
		if (type === "object") {
			const parent = consoleInventoryDrawer(id);
			expect(parent?.detailRoute).toBe(id);
			expect(parent?.scope).toEqual({ kind: "fixed", namespace });
			expect(parent?.reader?.kind).toBe("collection");
			if (parent?.reader?.kind === "collection" && parent.reader.detail)
				expect(inventoryObjectPath(parent.id, namespace, "direct", "sample-edge")).toBe(
					parent.reader.path.replace("{namespace}", namespace) + "/sample-edge",
				);
		} else {
			const route = consoleInventoryRoute(id);
			expect(route?.breadcrumbs[0]).toBe("Shared Configuration");
			expect(route?.reader || route?.unavailable).toBeTruthy();
			if (route?.consoleLinks.direct)
				expect(consoleInventoryLink(context, route)?.url).toStartWith(origin + template);
		}
	}
});

test.each(routes.map(route => [route.label, route] as const))(
	"reads the %s fixture within its route contract",
	async (_label, route) => {
		const reader = route.reader;
		if (!reader) {
			expect(route.unavailable).toBeTruthy();
			return;
		}
		const path = ("path" in reader ? reader.path : "").replace("{namespace}", namespace);
		const body =
			reader.kind === "reports-history"
				? { reports_list: [{ metadata: item.metadata, spec: { report_generation_status: "SUCCESS" } }] }
				: reader.kind === "openapi-files"
					? {
							items: [
								{
									name: "shared/sample-edge",
									versions: [{ version: "v1", url: origin + path + "/sample-edge/v1", latest_version: true }],
								},
							],
						}
					: reader.kind === "collection" && reader.arrayField
						? { [reader.arrayField]: [{ key: "sample-edge", value: "blue", description: "Summary " + secret }] }
						: { items: [item] };
		const calls: string[] = [];
		const client = new XCSHApiClient({
			apiUrl: origin,
			apiToken: secret,
			fetch: async (input, init) => {
				const url = new URL(String(input));
				calls.push(url.pathname);
				expect(url.pathname).toBe(path);
				expect(init?.method).toBe(reader.kind === "reports-history" ? "POST" : "GET");
				if (reader.kind === "reports-history")
					expect(JSON.parse(String(init?.body))).toEqual({ namespace, include_all: true });
				return Response.json(body);
			},
		});
		const query = newConsoleInventoryQuery(route, namespace);
		const result = await readConsoleInventoryRoute(route, query, client, subject, settings, execution, signal);
		expect(calls).toEqual([path]);
		expect(result.matched).toBe(1);
		expect(result.rows[0]?.[0]).toBe("sample-edge");
		expect(JSON.stringify(result)).not.toContain(secret);
	},
);

test.each(routes.filter(route => route.reader?.kind === "collection" && route.reader.detail))(
	"verifies the named identity for $label",
	async route => {
		const client = responseFor({ ...item, spec: item.get_spec });
		const query = { ...newConsoleInventoryQuery(route, namespace), filters: { exactName: item.name } };
		const result = await readConsoleInventoryRoute(route, query, client, subject, settings, execution, signal);
		expect(result.matched).toBe(1);
		expect(JSON.stringify(result)).not.toContain(secret);

		const wrongScope = responseFor({
			...item,
			metadata: { ...item.metadata, namespace: "other" },
			spec: item.get_spec,
		});
		await expect(
			readConsoleInventoryRoute(route, query, wrongScope, subject, settings, execution, signal),
		).rejects.toThrow(/invalid|mismatched/);
	},
);

test("keeps label keys and values distinct, and signals malformed or partial results", async () => {
	const route = routeFor("Known Labels");
	const query = newConsoleInventoryQuery(route, namespace);
	const read = (body: unknown, status?: number, cancel = signal) =>
		readConsoleInventoryRoute(route, query, responseFor(body, status), subject, settings, execution, cancel);
	expect(await read({ label: [] })).toMatchObject({ matched: 0, incomplete: false });
	expect(
		await read({
			label: [
				{ key: "scope", value: "blue" },
				{ key: "scope", value: "" },
				{ key: "scope", value: "blue" },
				{ key: "scope", value: "wrong namespace", namespace: "other" },
				{ key: "scope" },
			],
			has_more: true,
		}),
	).toMatchObject({ matched: 2, incomplete: true });
	await expect(read({ items: [] })).rejects.toThrow("invalid");
	await expect(read({ label: [], tenant: "different" })).rejects.toThrow("scope");
	await expect(read({}, 403)).rejects.toThrow("denied");
	await expect(read({ label: [] }, 200, AbortSignal.abort())).rejects.toThrow();
});

test("renders a projected named sidebar and links its verified drawer without raw configuration", async () => {
	const route = routeFor("Service Policies");
	const response = { ...item, spec: { rules: [{}], algo: "FIRST_MATCH", secret_value: secret } };
	const document = await readInventoryResourceDocument(
		responseFor(response),
		route,
		item.name,
		subject,
		new Map(),
		() => {},
		signal,
		{ console: context },
	);
	expect(document?.markdown).toContain("shared/sample-edge");
	expect(document?.markdown).toContain("| Rules | 1 |");
	expect(document?.consoleLinks?.size).toBe(1);
	expect(document?.markdown).not.toContain(secret);
});

test("resolves exact, polite, filtered, compound, and conflicting Shared Configuration requests", () => {
	const cert = routeFor("Certificates");
	const labels = routeFor("Known Labels");
	const list = (prompt: string) => consoleInventoryIntent(prompt);
	expect(list("Show all certificates in Shared Configuration")).toMatchObject({
		kind: "query",
		query: { routeId: cert.id, namespace: "", filters: {} },
	});
	expect(list("Could you pull up certificates with names containing edge in Shared Configuration?")).toMatchObject({
		kind: "query",
		query: { routeId: cert.id, filters: { name: "edge" } },
	});
	expect(list("Inspect certificate named edge-cert in Shared Configuration")).toMatchObject({
		kind: "query",
		query: { routeId: cert.id, filters: { exactName: "edge-cert" } },
	});
	expect(list("List certificates and known labels in Shared Configuration")).toMatchObject({
		kind: "compound",
		reads: [{ routeId: cert.id }, { routeId: labels.id }],
	});
	expect(list("List certificates in Shared Configuration, then open the first one")).toMatchObject({
		kind: "compound",
		reads: [{ routeId: cert.id }, "first-row"],
	});
	expect(list("Show certificates in Shared Configuration and delete label keys")).toMatchObject({ kind: "clarify" });
	expect(list("Show certificates across all namespaces in Shared Configuration")).toMatchObject({ kind: "clarify" });
	expect(list("Show certificates in Shared Configuration in namespace demo")).toMatchObject({ kind: "clarify" });
	expect(list("Show certificates with name and description columns in Shared Configuration")).toMatchObject({
		kind: "query",
		query: { columns: ["name", "description"], customColumns: true },
	});
	expect(list("Show health checks in Shared Configuration")).toMatchObject({
		kind: "query",
		query: { routeId: routeFor("Health Checks").id },
	});
	expect(list("Show OpenAPI files in Shared Configuration")).toMatchObject({
		kind: "query",
		query: { routeId: routeFor("OpenAPI Files").id },
	});
});

test("grounds follow-ups in a specific adjacent card and refuses ambiguous drill-downs", () => {
	const route = routeFor("Certificates");
	const card: InventoryCard = {
		version: 1,
		id: "one",
		scope: "demo",
		tenant,
		title: route.label,
		breadcrumbs: route.breadcrumbs,
		query: newConsoleInventoryQuery(route, namespace),
		rows: [[item.name]],
		rowNames: [item.name],
		matched: 1,
		examined: 1,
		unclassified: 0,
		incomplete: false,
	};
	expect(consoleInventoryIntent("Only the ones with names containing edge", card)).toMatchObject({
		kind: "update",
		query: { filters: { name: "edge" } },
	});
	expect(consoleInventoryIntent("Open the first one", card)).toMatchObject({
		kind: "query",
		query: { namespace, filters: { exactName: item.name } },
	});
	expect(consoleInventoryIntent("Open the first one", card, undefined, [card, { ...card, id: "two" }])).toMatchObject({
		kind: "clarify",
	});
});

test("the typed Console tool dispatches the grounded query once and returns a receipt without rows", async () => {
	const route = routeFor("Certificates");
	const calls: InventoryCard["query"][] = [];
	let question = "Use xcsh_console to list certificates in Shared Configuration";
	const tool = new XcshConsoleTool({
		settings,
		getActiveHumanQuestion: () => question,
		showInventory: async (query: InventoryCard["query"]) => {
			calls.push(query);
			return "See the inventory card for the result.";
		},
	} as unknown as ToolSession);
	const result = await tool.execute("one", { action: "inventory", query: route.id }, signal);
	expect(result.details.message).toContain("inventory card");
	expect(result.details.links).toEqual([]);
	await tool.execute("two", { action: "inventory", query: routeFor("Known Keys").id }, signal);
	question = "Use xcsh_console to list certificates in Shared Configuration in namespace shared";
	await tool.execute("three", { action: "inventory", query: route.id, namespace: "other" }, signal);
	expect(calls.map(query => query.routeId)).toEqual([route.id]);
	question = "Use xcsh_console to list certificates in Shared Configuration";

	const strictProviderArgs = {
		action: "inventory" as const,
		query: route.id,
		name: "",
		nameContains: "",
		columns: ["name", "namespace", "status"],
		workspace: "",
		namespace: "",
		objectNamespace: "",
		collection: "forms" as const,
	};
	await tool.execute("strict", strictProviderArgs, signal);
	expect(calls[1]).toEqual(calls[0]);
	await tool.execute("default-scope-hint", { ...strictProviderArgs, namespace: "default" }, signal);
	expect(calls[2]).toEqual(calls[0]);
	question = "Explain what a certificate is, then list certificates in Shared Configuration.";
	await tool.execute("mixed", strictProviderArgs, signal);
	expect(calls[3]).toEqual(calls[0]);

	question = 'Explain this quotation "Read the docs, then list certificates in Shared Configuration."';
	await tool.execute("quoted", strictProviderArgs, signal);
	expect(calls).toHaveLength(4);
});

test.each([
	"Use xcsh_console inventory to list route-99d9accf98afe2366855",
	"Explain in one sentence what a Shared Configuration certificate is, then list certificates in Shared Configuration.",
])("prepares one Console call and a tool-free response for %s", async question => {
	const explain = question.startsWith("Explain");
	let modelCalls = 0;
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const auth = await AuthStorage.create(":memory:");
	auth.setRuntimeApiKey(model.provider, "test-key");
	const journal = SessionManager.inMemory();
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"xcsh.contextAuthority": "context",
		"bash.environment": {
			XCSH_API_TOKEN: secret,
			XCSH_API_URL: origin,
			XCSH_CONTEXT_NAME: tenant,
			XCSH_TENANT: tenant,
			XCSH_NAMESPACE: namespace,
		},
	});
	const reads: { routeId: string | undefined; namespace: string | undefined }[] = [];
	let session: AgentSession | undefined;
	const consoleTool = new XcshConsoleTool({
		settings,
		getActiveHumanQuestion: () => session?.getActiveHumanQuestion(),
		async showInventory(query: InventoryCard["query"]) {
			const route = routeFor("Certificates");
			reads.push({ routeId: query.routeId, namespace: resolveInventoryScope(route, query.namespace).namespace });
			return "See the inventory card for the result.";
		},
	} as unknown as ToolSession);
	const quota: AgentTool = {
		name: "xcsh_quotas",
		label: "Quota",
		description: "Read tenant quotas.",
		parameters: Type.Object({}),
		async execute() {
			throw new Error("This prompt did not request quotas");
		},
	};
	const tools = [consoleTool as unknown as AgentTool, quota];
	const agent = new Agent({
		initialState: { model, tools },
		getApiKey: () => "test-key",
		getToolChoice: () => session?.nextToolChoice(),
		getPreparedToolCall: () => session?.toolChoiceQueue.peekPreparedToolCall(),
		getPreparedTool: name => session?.getPreparedTool(name),
		convertToLlm,
		streamFn: (_model, context) => {
			modelCalls++;
			expect(context.tools).toBeUndefined();
			expect(context.systemPrompt).toBe(
				"You explain F5 Distributed Cloud concepts.\n\nAnswer the user directly and concisely.",
			);
			expect(context.messages.map(message => message.role)).toEqual(["user"]);
			expect(context.messages[0]?.content).toBe(question.split(", then ")[0]);
			const response: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "A Shared Configuration certificate is a reusable TLS certificate." }],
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
				stopReason: "stop",
				timestamp: Date.now(),
			};
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: response }));
			return stream;
		},
	});
	session = new AgentSession({
		agent,
		sessionManager: journal,
		settings,
		modelRegistry: new ModelRegistry(auth),
		toolRegistry: new Map<string, AgentTool>(tools.map(tool => [tool.name, tool])),
		contextService: { getStatus: () => authenticatedFixtureStatus(tenant, tenant, namespace) } as ContextService,
	});
	try {
		await session.prompt(question);
		expect(reads).toEqual([{ routeId: routeFor("Certificates").id, namespace }]);
		const result = session.messages.findLast(message => message.role === "toolResult");
		expect(result?.toolName).toBe(consoleTool.name);
		expect(JSON.stringify(result?.content)).toContain("inventory card");
		expect(modelCalls).toBe(explain ? 1 : 0);
		expect(JSON.stringify(session.messages.at(-1))).toContain(
			explain ? "reusable TLS certificate" : "inventory card",
		);
	} finally {
		await session.dispose();
		auth.close();
	}
});

test.each(["denied", "context change", "matching tool checkpoint", "unrelated tool checkpoint"] as const)(
	"keeps inventory reads scoped through %s",
	async ending => {
		const auth = await AuthStorage.create(":memory:");
		const local = Settings.isolated({
			"compaction.enabled": false,
			"xcsh.contextAuthority": "context",
			"bash.environment": {
				XCSH_API_TOKEN: secret,
				XCSH_API_URL: origin,
				XCSH_CONTEXT_NAME: tenant,
				XCSH_TENANT: tenant,
				XCSH_NAMESPACE: "active",
			},
		});
		const requests: string[] = [];
		const secondRequest = Promise.withResolvers<void>();
		const secondResponse = Promise.withResolvers<Response>();
		let revision = 1;
		let contextListener: (() => void) | undefined;
		const client = responseFor({});
		const readNamespace = async () => ({ tenantId: tenant });
		const wrappedClient = new Proxy(client, {
			get(target, prop) {
				if (prop === "readNamespace") return readNamespace;
				if (prop === "readConsoleInventory") {
					return async (routeId: string, scope: string) => {
						expect(scope).toBe(namespace);
						requests.push(routeId);
						if (routeId === routeFor("Known Labels").id) {
							secondRequest.resolve();
							const response = await secondResponse.promise;
							return { status: response.status, body: await response.json() };
						}
						return { status: 200, body: { items: [item] } };
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const context = {
			getStatus: () => ({
				...authenticatedFixtureStatus(tenant, tenant, "active"),
				activeContextRestoreIdentity: "restore-binding",
				contextRevision: revision,
			}),
			getActiveApiClient: () => wrappedClient,
			onContextChange: (listener: () => void) => {
				contextListener = listener;
			},
			offContextChange: () => {
				contextListener = undefined;
			},
		};
		const journal = SessionManager.inMemory();
		const session = new AgentSession({
			agent: new Agent({
				streamFn: () => {
					throw new Error("Inventory must resolve before inference");
				},
			}),
			modelRegistry: new ModelRegistry(auth),
			settings: local,
			sessionManager: journal,
			contextService: context as unknown as ContextService,
		});
		try {
			if (ending === "matching tool checkpoint" || ending === "unrelated tool checkpoint") {
				const route = routeFor("Known Labels");
				journal.appendMessage({ role: "user", content: "List known labels", timestamp: Date.now() });
				const run = session.showInventoryFromTool(
					newConsoleInventoryQuery(route),
					captureNextContextExecution(local),
					undefined,
					"inventory-call",
				);
				try {
					await Promise.race([
						secondRequest.promise,
						run.then(() => {
							throw new Error("No inventory request");
						}),
					]);
					journal.appendMessage({
						role: "assistant",
						api: "openai-responses",
						provider: "openai-codex",
						model: "fixture",
						timestamp: Date.now(),
						stopReason: "toolUse",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						content: [
							{
								type: "toolCall",
								id: ending === "matching tool checkpoint" ? "inventory-call" : "another-call",
								name: "xcsh_console",
								arguments: { action: "inventory", query: route.id },
							},
						],
					});
					secondResponse.resolve(Response.json({ label: [{ key: "example", value: "enabled" }] }));
					const response = await run;
					const card = session.getInventoryCard();
					if (ending === "matching tool checkpoint") {
						expect(response).toBe("See the inventory card for the result.");
						expect(card?.query).toMatchObject({ namespace, routeId: route.id });
						const repeated = await session.showInventoryFromTool(
							newConsoleInventoryQuery(route),
							captureNextContextExecution(local),
							undefined,
							"duplicate-call",
						);
						expect(repeated).toBe(response);
						expect(requests).toEqual([route.id]);
						expect(session.getInventoryCard()?.id).toBe(card?.id);
					} else {
						expect(response).toBe("The XC inventory read was cancelled.");
						expect(card).toBeUndefined();
					}
				} finally {
					secondResponse.resolve(Response.json({ label: [] }));
					await run.catch(() => {});
				}
				return;
			}
			await session.prompt("Show certificates in Shared Configuration in namespace other");
			expect(requests).toHaveLength(0);
			const run = session.prompt("List certificates and known labels in Shared Configuration");
			try {
				await Promise.race([
					secondRequest.promise,
					run.then(() => {
						throw new Error("No second inventory request");
					}),
				]);
				const scope = session.getInventoryResourceScope()!;
				const cards = findAdjacentInventoryCards(journal.getBranch(), scope);
				expect(cards.map(card => card.title)).toEqual(["Certificates"]);
				expect(requests).toEqual([routeFor("Certificates").id, routeFor("Known Labels").id]);
				if (ending === "context change") {
					revision++;
					contextListener?.();
					secondResponse.resolve(Response.json({ label: [{ key: "late", value: "wrong" }] }));
				} else secondResponse.resolve(Response.json({}, { status: 403 }));
				await run;
				const details = journal.getBranch().flatMap(entry => {
					const card = entry.type === "custom_message" ? inventoryCard(entry.details) : undefined;
					return card ? [[card.title, card.state]] : [];
				});
				expect(details).toEqual(
					ending === "denied"
						? [
								["Certificates", undefined],
								["Known Labels", "denied"],
							]
						: [["Certificates", undefined]],
				);
			} finally {
				secondResponse.resolve(Response.json({ label: [] }));
				await run.catch(() => {});
			}
		} finally {
			await session.dispose();
			auth.close();
		}
	},
);

test.each([
	[
		"Certificates",
		{ manual: {}, infos: [{ issuer: "Example CA", public_key_algorithm: "RSA" }], private_key: secret },
		["Manual", "Example CA", "RSA"],
	],
	[
		"Public IP Addresses",
		{
			ip: "192.0.2.4",
			virtual_sites: [
				{ name: "edge-site", namespace },
				{ name: "foreign-site", tenant: "other" },
			],
		},
		["192.0.2.4", "shared/edge-site", "Unavailable"],
	],
	[
		"Routes",
		{ routes: [{ match: [{}], route_redirect: {} }, { route_direct_response: { response_body_encoded: secret } }] },
		["Ordered routes", "| Redirect | 1 |", "| Direct response |"],
	],
	[
		"Virtual Sites",
		{ site_type: "CUSTOMER_EDGE", site_selector: { expressions: ["region=west"] } },
		["CUSTOMER\\_EDGE", "region=west"],
	],
	[
		"Workload Flavors",
		{ vcpus: 2, memory: "1536", ephemeral_storage: "3072" },
		["| Memory (MiB) | 1536 |", "| Ephemeral Storage (MiB) | 3072 |"],
	],
	[
		"App Types",
		{ features: [{ type: "BUSINESS_LOGIC_MARKUP" }], business_logic_markup_setting: { enable: {} } },
		["BUSINESS\\_LOGIC\\_MARKUP", "| API Discovery | Enabled |"],
	],
	[
		"Secret Policies",
		{ rule_list: { rules: [{ metadata: { name: "permit-worker" }, spec: { action: "ALLOW" } }] }, allow_f5xc: false },
		["permit-worker", "ALLOW", "| F5 XC decryption access | Disabled |"],
	],
	[
		"Service Policies",
		{ rule_list: { rules: [{ metadata: { name: "first-rule" }, spec: { action: "DENY" } }] }, any_server: {} },
		["first-rule", "DENY", "| Server match | Any server |"],
	],
	[
		"Malicious User Mitigation",
		{ mitigation_type: { rules: [{ threat_level: { medium: {} }, mitigation_action: { captcha_challenge: {} } }] } },
		["| Medium | CAPTCHA challenge |", "| Mitigation rules | 1 |"],
	],
] as const)("renders the named %s API fields with a bounded Summary", async (label, spec, markers) => {
	const route = routeFor(label);
	const document = await readInventoryResourceDocument(
		responseFor({ ...item, spec }),
		route,
		item.name,
		subject,
		new Map(),
		() => {},
		signal,
		{
			console: context,
			analyze: async analysis => {
				const input = JSON.stringify(analysis.prepare());
				for (const excluded of [secret, "foreign-site", "edge-site", "Example CA", "region=west", "first-rule"])
					expect(input).not.toContain(excluded);
				return analysis.render('{"order":["setting1"]}');
			},
		},
	);
	for (const marker of markers) expect(document?.markdown).toContain(marker);
	expect(document?.markdown).not.toContain(secret);
	expect(document?.markdown).not.toContain("foreign-site");
	expect(document?.consoleLinks?.size).toBe(1);
	expect(await document?.analyze?.(signal)).toContain("named object");
});

test("keeps the verified workload report when the model fails and rejects an expired scope", async () => {
	const route = routeFor("Workload Flavors");
	const abort = new AbortController();
	const document = await readInventoryResourceDocument(
		responseFor({ ...item, spec: { vcpus: 3, memory: "512" } }),
		route,
		item.name,
		subject,
		new Map(),
		() => abort.signal.throwIfAborted(),
		signal,
		{
			analyze: async () => {
				throw new Error("Fixture model unavailable");
			},
		},
	);
	expect(document?.markdown).toContain("| Memory (MiB) | 512 |");
	expect(await document?.analyze?.(signal)).toContain("Memory (MiB) · 512");
	abort.abort();
	await expect(document!.analyze!(signal)).rejects.toThrow();
});

test("preserves the resource heading and coverage on a named response without configuration", async () => {
	const document = await readInventoryResourceDocument(
		responseFor({ ...item, spec: {} }),
		routeFor("Virtual Sites"),
		item.name,
		subject,
		new Map(),
		() => {},
		signal,
		{
			analyze: async () => {
				throw new Error("No usable settings");
			},
		},
	);
	expect(document?.markdown).toContain("XC returned no verified settings");
	expect(document?.analyze).toBeUndefined();
});

test.each([
	[
		"ACME Issuers",
		{
			server: `https://user:${secret}@issuer.example.test/directory?account=${secret}#private`,
			email: ["operator@example.test"],
			external_account_binding: { key_id: secret, hmac_key_secret_ref: { name: secret } },
			fallback_issuer_ref: [
				{ name: "alternate-ca", namespace },
				{ name: "foreign-ca", tenant: "other" },
			],
		},
		[
			"https://issuer.example.test",
			"| Account contacts | 1 |",
			"| External account binding | Configured |",
			"shared/alternate-ca",
		],
	],
	[
		"Intermediate Certificate Chains",
		{
			infos: [{ common_name: "Example Intermediate CA", issuer: "Example Root CA", expiry: "2030-01-02T03:04:05Z" }],
			certificate_url: secret,
		},
		["Example Intermediate CA", "Example Root CA", "2030-01-02T03:04:05Z"],
	],
	[
		"Root CA Certificates",
		{ infos: [{ common_name: "Example Root CA", public_key_algorithm: "RSA" }], trusted_ca_url: secret },
		["Example Root CA", "RSA", "| Reported certificates | 1 |"],
	],
] as const)("renders safe named %s metadata and summary evidence", async (label, spec, markers) => {
	const document = await readInventoryResourceDocument(
		responseFor({ ...item, spec }),
		routeFor(label),
		item.name,
		subject,
		new Map(),
		() => {},
		signal,
		{
			console: context,
			analyze: async analysis => {
				const evidence = JSON.stringify(analysis.prepare());
				expect(evidence).not.toContain("issuer.example.test");
				expect(evidence).not.toContain("Example Root CA");
				expect(evidence).not.toContain("alternate-ca");
				expect(evidence).not.toContain(secret);
				return analysis.render('{"order":["setting1"]}');
			},
		},
	);
	for (const marker of markers) expect(document?.markdown).toContain(marker);
	for (const forbidden of [secret, "operator@example.test", "/directory", "foreign-ca"])
		expect(document?.markdown).not.toContain(forbidden);
	expect(document?.consoleLinks?.size).toBe(1);
	expect(await document?.analyze?.(signal)).toContain("named object");
});

test.each([
	[
		"Container Registries",
		{
			registry: `https://credential:${secret}@registry.example.test/team?key=${secret}`,
			user_name: "operator",
			email: "operator@example.test",
		},
		["| Registry host | registry.example.test |", "| Username | Configured |", "| Contact | Configured |"],
	],
	[
		"Global Log Receiver",
		{
			http_receiver: {
				url: `https://sink.example.test/api?key=${secret}`,
				headers: [{ name: "authorization", value: secret }],
			},
			ns_current: {},
			request_logs: {},
			dns_logs: {},
		},
		[
			"| Receiver type | HTTP |",
			"| Namespace selection | Current namespace |",
			"| Configured streams | DNS, Requests |",
		],
	],
] as const)("reports verified %s fields without transport credentials", async (label, spec, markers) => {
	const document = await readInventoryResourceDocument(
		responseFor({ ...item, spec }),
		routeFor(label),
		item.name,
		subject,
		new Map(),
		() => {},
		signal,
		{
			console: context,
			analyze: async analysis => {
				const input = JSON.stringify(analysis.prepare());
				for (const value of ["registry.example.test", "sink.example.test", "operator", secret])
					expect(input).not.toContain(value);
				return analysis.render('{"order":["setting1"]}');
			},
		},
	);
	for (const marker of markers) expect(document?.markdown).toContain(marker);
	for (const value of ["sink.example.test", "operator", "credential:", "/team", secret])
		expect(document?.markdown).not.toContain(value);
	expect(await document?.analyze?.(signal)).toContain("named object");
	expect(document?.consoleLinks?.size).toBe(1);
});

const transportValue = "fixture-private-transport-value";
const reportFixtures = remainingSharedReportFixtures(namespace, tenant, transportValue);
const firstFacts: Readonly<Record<string, string>> = {
	advertise_policy: "Protocol · TCP",
	alert_policy: "Receivers · 1",
	alert_receiver: "Delivery channel · Slack",
	api_definition: "Schema coverage · Strict",
	cdn_cache_rule: "Cache action · Eligible",
	report_config: "Report type · WAAP",
	ticket_tracking_system: "Ticket system · Jira",
	forward_proxy_policy: "Policy action · Ordered rules",
	authorization_server: "Last JWKS fetch status · STATUS_SUCCEEDED",
	kms_key: "Sensitivity · SENSITIVITY_HIGH",
	kms_policy: "Policy rules · 2",
	kms_policy_rule: "Action · NEXT_POLICY",
	bgp_asn_set: "ASN entries · 2",
	ip_prefix_set: "IPv4 prefix entries · 1",
	rate_limiter: "Configured limits · 1",
	user_identification: "Identification rules · 2",
	waf_exclusion_policy: "Exclusion rules · 1",
};

const kmsReportRows: Readonly<Record<string, readonly string[]>> = {
	kms_key: ["| Policies | 2 |", "shared/fixture-kms-policy", "Unavailable"],
	kms_policy: ["| Policy rules | 2 |", "Unavailable"],
	kms_policy_rule: [
		"| Operations | OperSign, OperGet |",
		"| Named client condition | Configured |",
		"| Exact client matches | 1 |",
		"| Client regular expressions | 1 |",
		"| Selector expressions | 1 |",
		"| Label match keys | 1 |",
	],
};

test.each(Object.entries(reportFixtures))(
	"loads the %s named report, Console link and Summary",
	async (kind, fixture) => {
		const route = routes.find(
			route => route.reader?.kind === "collection" && route.reader.detail?.objectKind === kind,
		);
		if (!route || route.reader?.kind !== "collection")
			throw new Error(`Missing Shared Configuration route for ${kind}`);

		const catalog = require("../src/internal-urls/console-links.generated.json") as ConsoleRoute[];
		const drawer = catalog.find(entry => entry[0] === route.detailRoute);
		const page = drawer?.[6][0] ? drawer : catalog.find(entry => entry[0] === route.id);
		expect(page).toBeDefined();
		const expectedUrl = origin + page![1].replace("{name}", item.name);
		const requestPath = `${route.reader.path.replace("{namespace}", namespace)}/${item.name}`;
		const client = new XCSHApiClient({
			apiUrl: origin,
			apiToken: secret,
			fetch: async (input, init) => {
				expect(new URL(String(input)).pathname).toBe(requestPath);
				expect(init?.method).toBe("GET");
				return Response.json({ ...item, spec: fixture.spec });
			},
		});

		let summaryInput: string | undefined;
		const document = await readInventoryResourceDocument(
			client,
			route,
			item.name,
			subject,
			new Map(),
			() => {},
			signal,
			{
				console: context,
				analyze: async analysis => {
					summaryInput = JSON.stringify(analysis.prepare());
					return analysis.render('{"order":["setting1"]}');
				},
			},
		);
		const markdown = document?.markdown.replaceAll("\\", "");
		for (const marker of [...fixture.markers, ...(kmsReportRows[kind] ?? [])]) expect(markdown).toContain(marker);
		expect(document?.markdown).toContain(`(<${expectedUrl}>)`);
		expect(document?.consoleLinks).toEqual(new Set([expectedUrl]));
		const summary = await document?.analyze?.(signal);
		expect(summary?.replaceAll("\\", "")).toContain(firstFacts[kind]!);
		expect(summaryInput).toBeDefined();
		for (const excluded of [secret, transportValue, "foreign-kms-reference"]) {
			expect(document?.markdown).not.toContain(excluded);
			expect(summary).not.toContain(excluded);
		}
		for (const excluded of [
			secret,
			transportValue,
			"fixture-target",
			"fixture-api",
			"fixture-rule",
			"fixture-kms-policy",
			"fixture-kms-rule",
			"foreign-kms-reference",
			"tickets.example.test",
			"auth.example.test",
			item.name,
		])
			expect(summaryInput).not.toContain(excluded);
	},
);

test.each(["KMS Keys", "KMS Policies", "KMS Policy Rules"])(
	"preserves named %s scope, denied, missing and cancelled behavior",
	async label => {
		const route = routeFor(label);
		const managedBase = `${origin}/managed_tenant/${tenant}`;
		let called = false;
		const blocked = new XCSHApiClient({
			apiUrl: managedBase,
			apiToken: secret,
			delegatedTenant: { routeName: tenant, tenantId: "fixture-id" },
			fetch: async () => {
				called = true;
				throw new Error("Coverage admitted a request");
			},
		});
		const read = (client: XCSHApiClient, cancellation = signal) =>
			readInventoryResourceDocument(client, route, item.name, subject, new Map(), () => {}, cancellation);
		expect(inventoryObjectPath(route.id, namespace, "managed_support", item.name)).toBeUndefined();
		await expect(read(blocked)).rejects.toThrow("no verified named reader");
		await expect(read(blocked, AbortSignal.abort())).rejects.toThrow();
		expect(called).toBe(false);
		await expect(read(responseFor({}, 403))).rejects.toThrow("denied");
		const missing = await read(responseFor({}, 404));
		expect(missing?.markdown).toContain("could not find this resource");
		expect(missing?.analyze).toBeUndefined();
		for (const payload of [
			{ ...item, spec: [] },
			{ ...item, spec: {}, tenant: "foreign-tenant" },
			{ ...item, spec: {}, metadata: { ...item.metadata, namespace: "other" } },
			{ ...item, spec: {}, metadata: { ...item.metadata, kind: "policer" } },
		])
			await expect(read(responseFor(payload))).rejects.toThrow("mismatched named inventory object");
	},
);
