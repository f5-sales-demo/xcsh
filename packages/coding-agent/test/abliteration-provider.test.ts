import { expect, test, vi } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ABLITERATION_ROUTE_IDS, getEnvApiKey, getOAuthProviders } from "@f5-sales-demo/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { buildProviderModelGroups } from "../src/modes/components/model-selector";
import {
	ABLITERATION_FAMILY_ID,
	completeFamilyReview,
	resolveCommittedFamily,
	reviewModelFamily,
	validateModelFamily,
} from "../src/routing/model-families";
import { AuthStorage } from "../src/session/auth-storage";
import { resolveSearchExecution } from "../src/web/search/context";
import { runSearchQuery } from "../src/web/search/index";
import { getSearchProvider } from "../src/web/search/provider";

const projectKey = "ak_project_fixture_1";
const rotatedKey = "ak_project_fixture_2";
const catalogModel = {
	id: "abliterated-model-large-v2",
	name: "Large v2",
	display_name: "Abliterated Large v2",
	input_modalities: ["text", "image"],
	is_ready: true,
	access: { available: true, locked: false },
	context_length: 150_000,
	max_output_length: 20_000,
	pricing: { prompt: "0.000002", completion: "0.000005", input_cache_read: "0.0000002" },
};

test("Abliteration login and registry share a project key and replace project-scoped catalogs", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "xcsh-abliteration-test-"));
	const auth = await AuthStorage.create(join(tmp, "auth.db"));
	const envBefore = [process.env.ABLITERATION_API_KEY, process.env.ABLIT_KEY];
	delete process.env.ABLITERATION_API_KEY;
	delete process.env.ABLIT_KEY;
	const fixtureBody = [
		catalogModel,
		{ ...catalogModel, id: "locked", access: { available: false, locked: true } },
		{ ...catalogModel, id: "not-ready", is_ready: false },
	];
	let status = 200;
	let catalog = fixtureBody;
	let expectedAuthorization = projectKey;
	const requests: string[] = [];
	const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				expect(String(input)).toBe("https://api.abliteration.ai/v1/models");
				const key = new Headers(init?.headers).get("authorization");
				expect(key).toBe(`Bearer ${expectedAuthorization}`);
				requests.push(String(key));
				return status === 200
					? Response.json({ object: "list", data: catalog })
					: Response.json({ error: { message: expectedAuthorization } }, { status });
			},
			{ preconnect: fetch.preconnect },
		),
	);
	try {
		const registry = new ModelRegistry(auth, join(tmp, "models.yml"));
		const login = async (key: string) =>
			auth.login("abliteration", {
				onAuth: () => {},
				onPrompt: async prompt => {
					expect(prompt.secret).toBe(true);
					return key;
				},
			});
		expect(
			getOAuthProviders()
				.filter(provider => provider.id.startsWith("abliteration"))
				.map(provider => provider.id),
		).toEqual(["abliteration"]);
		await login(projectKey);
		await registry.refreshProvider("abliteration", "online");
		expect(auth.list()).toEqual(["abliteration"]);
		expect(requests).toEqual([`Bearer ${projectKey}`, `Bearer ${projectKey}`]);
		const models = registry
			.getAvailable()
			.filter(model => ABLITERATION_ROUTE_IDS.some(route => route === model.provider));
		expect(models).toHaveLength(3);
		const groups = buildProviderModelGroups(
			models,
			provider => registry.getProviderDiscoveryState(provider),
			[],
			undefined,
			provider => auth.hasAuth(provider),
			true,
			registry.getProviderInventory(),
			provider => registry.getProviderPickerMetadata(provider),
			provider => registry.getProviderAccessState(provider),
		);
		const group = groups.find(entry => entry.id === "abliteration");
		expect(group?.label).toBe("Abliteration");
		expect(group?.models.map(item => item.selector).sort()).toEqual(
			ABLITERATION_ROUTE_IDS.map(route => `${route}/${catalogModel.id}`).sort(),
		);
		for (const route of ABLITERATION_ROUTE_IDS) {
			const model = registry.find(route, catalogModel.id);
			expect(model).toMatchObject({
				provider: route,
				name: catalogModel.display_name,
				contextWindow: 150_000,
				maxTokens: 20_000,
				input: ["text", "image"],
				cost: { input: 2, output: 5, cacheRead: expect.closeTo(0.2), cacheWrite: 2 },
			});
			if (!model) throw new Error("Expected a model");
			expect(await registry.getApiKey(model)).toBe(projectKey);
		}
		expect(await registry.getApiKeyForProvider("litellm")).not.toBe(projectKey);
		await expect(
			registry.getApiKeyForProvider("abliteration", undefined, "https://other.invalid/v1"),
		).rejects.toThrow("endpoint");

		status = 503;
		await registry.refreshProvider("abliteration-responses", "online");
		expect(registry.getProviderDiscoveryState("abliteration-responses")).toMatchObject({
			stale: true,
			models: [catalogModel.id],
		});
		expectedAuthorization = rotatedKey;
		status = 200;
		await login(rotatedKey);
		status = 503;
		await registry.refreshProvider("abliteration", "online");
		expect(registry.find("abliteration-messages", catalogModel.id)).toBeUndefined();
		expect(await auth.getApiKey("abliteration-responses")).toBe(rotatedKey);
		status = 200;
		await registry.refreshProvider("abliteration", "online");
		status = 401;
		await registry.refreshProvider("abliteration", "online");
		expect(registry.getProviderAccessState("abliteration-messages")).toMatchObject({
			status: "reauth-required",
			selectable: false,
		});
		expect(registry.find("abliteration", catalogModel.id)).toBeUndefined();
		await registry.refreshProvider("abliteration", "offline");
		expect(registry.getProviderAccessState("abliteration-messages").status).toBe("reauth-required");
		expect(registry.getProviderDiscoveryState("abliteration")?.error).not.toContain(rotatedKey);
		status = 200;
		catalog = fixtureBody;
		await registry.refreshProvider("abliteration", "online");
		catalog = [];
		await registry.refreshProvider("abliteration", "online");
		expect(registry.getProviderDiscoveryState("abliteration")).toMatchObject({
			status: "ok",
			stale: false,
			models: [],
		});
		expect(registry.find("abliteration", catalogModel.id)).toBeUndefined();
		await auth.logout("abliteration");
		await registry.refreshProvider("abliteration", "offline");
		for (const route of ABLITERATION_ROUTE_IDS) expect(await registry.getApiKeyForProvider(route)).toBeUndefined();
		process.env.ABLIT_KEY = "fixture-alias";
		expect(getEnvApiKey("abliteration-messages")).toBe("fixture-alias");
		process.env.ABLITERATION_API_KEY = "fixture-primary";
		expect(getEnvApiKey("abliteration-responses")).toBe("fixture-primary");
	} finally {
		fetchMock.mockRestore();
		for (const [name, old] of [
			["ABLITERATION_API_KEY", envBefore[0]],
			["ABLIT_KEY", envBefore[1]],
		] as const) {
			if (old === undefined) delete process.env[name];
			else process.env[name] = old;
		}
		auth.close();
		rmSync(tmp, { recursive: true, force: true });
	}
}, 60_000);

test("Abliteration hosted search uses the active route, keeps citations and checks domain capabilities", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "xcsh-abliteration-search-"));
	const auth = await AuthStorage.create(join(tmp, "auth.db"));
	const source = { url: "https://www.iana.org/help/example-domains", title: "IANA" };
	const fixtures = {
		"/v1/chat/completions": {
			id: "chat",
			choices: [
				{
					finish_reason: "stop",
					message: {
						content: "Example domains",
						annotations: [{ type: "url_citation", url_citation: { ...source, start_index: 0, end_index: 7 } }],
					},
				},
			],
		},
		"/v1/responses": {
			id: "resp",
			status: "completed",
			output: [
				{
					id: "ws_fixture",
					type: "web_search_call",
					status: "completed",
					action: { type: "search", query: "example domains" },
				},
				{
					type: "message",
					status: "completed",
					content: [
						{
							type: "output_text",
							text: "Example domains",
							annotations: [{ type: "url_citation", ...source, start_index: 0, end_index: 7 }],
						},
					],
				},
			],
		},
		"/v1/messages": {
			id: "msg",
			stop_reason: "end_turn",
			usage: { input_tokens: 5, output_tokens: 3 },
			content: [
				{ type: "server_tool_use", name: "web_search", input: { query: "example domains" } },
				{ type: "web_search_tool_result", content: [{ type: "web_search_result", ...source }] },
				{ type: "text", text: "Example domains", citations: [{ ...source, cited_text: "Example" }] },
			],
		},
	};
	const requested: string[] = [];
	const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const url = new URL(String(input));
				expect(url.origin).toBe("https://api.abliteration.ai");
				if (url.pathname === "/v1/models") return Response.json({ data: [catalogModel] });
				requested.push(url.pathname);
				const headers = new Headers(init?.headers);
				expect(headers.get("x-abliteration-session-id")).toBe("fixture-search-session");
				expect(headers.get("x-api-key") ?? headers.get("authorization")).toContain(projectKey);
				const params = JSON.parse(String(init?.body));
				switch (url.pathname) {
					case "/v1/chat/completions":
						expect(params).toHaveProperty("web_search_options");
						expect(params).not.toHaveProperty("tools");
						break;
					case "/v1/responses":
						expect(params).toMatchObject({
							store: false,
							tools: [{ filters: { allowed_domains: ["iana.org"] } }],
						});
						break;
					case "/v1/messages":
						expect(params.tools[0]).toMatchObject({
							allowed_domains: ["iana.org"],
							blocked_domains: ["example.org"],
						});
						break;
				}
				return Response.json(fixtures[url.pathname as keyof typeof fixtures]);
			},
			{ preconnect: fetch.preconnect },
		),
	);
	try {
		await auth.set("abliteration", { type: "api_key", key: projectKey });
		const registry = new ModelRegistry(auth, join(tmp, "models.yml"));
		await registry.refreshProvider("abliteration", "online");
		for (const route of ABLITERATION_ROUTE_IDS) {
			const session = {
				getModel: () => registry.find(route, catalogModel.id),
				modelRegistry: registry,
				getSessionId: () => "fixture-search-session",
			};
			const execution = await resolveSearchExecution(session);
			expect(execution).toMatchObject({
				provider: "abliteration",
				mode: "live",
				hosted: { model: { provider: route } },
			});
			await expect(resolveSearchExecution(session, "auto", undefined, "cached")).rejects.toThrow("does not support");
			const adapter = getSearchProvider(execution.provider);
			const params = {
				context: execution.hosted,
				query: "What are the IANA example domains?",
				systemPrompt: "Cite sources.",
			};
			await expect(adapter.search({ ...params, allowedDomains: ["https://iana.org"] })).rejects.toThrow("bare DNS");
			if (route === "abliteration")
				await expect(adapter.search({ ...params, allowedDomains: ["iana.org"] })).rejects.toThrow(
					"project domain filters",
				);
			if (route === "abliteration-responses")
				await expect(adapter.search({ ...params, blockedDomains: ["example.org"] })).rejects.toThrow(
					"only supports allowed_domains",
				);
			const response = await adapter.search({
				...params,
				allowedDomains: route === "abliteration" ? undefined : ["iana.org"],
				blockedDomains: route === "abliteration-messages" ? ["example.org"] : undefined,
			});
			expect(response.citations?.[0]).toMatchObject(source);
		}
		expect(requested).toEqual(["/v1/chat/completions", "/v1/responses", "/v1/messages"]);
		fetchMock.mockResolvedValueOnce(
			Response.json(
				{
					error: {
						code: "web_search_organization_disabled",
						type: "permission_error",
						message: "Web search is disabled for this organization.",
					},
				},
				{ status: 403 },
			),
		);
		const blocked = await runSearchQuery({ query: "Find IANA example domains." }, undefined, {
			getModel: () => registry.find("abliteration", catalogModel.id),
			modelRegistry: registry,
		});
		expect(blocked.isError).toBe(true);
		expect(blocked.details.error).toBe("Abliteration web tools are disabled for this organization.");
	} finally {
		fetchMock.mockRestore();
		auth.close();
		rmSync(tmp, { recursive: true, force: true });
	}
}, 60_000);

test("the Abliteration family requires exact entitled models on its built-in route and binds Apply to the reviewed project", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "xcsh-abliteration-family-"));
	const auth = await AuthStorage.create(join(tmp, "auth.db"));
	const family = ABLITERATION_FAMILY_ID;
	const base = { ...catalogModel, id: "abliterated-model" };
	const flash = { ...catalogModel, id: "abliterated-model-large-flash" };
	const balanced = { ...catalogModel, id: "abliterated-model-large-flash-v2" };
	const frontier = { ...catalogModel, input_modalities: ["text"] };
	const entitled = [base, flash, balanced, frontier, { ...frontier, id: "abliterated-model-large" }];
	let catalog = entitled;
	let status = 200;
	let calls = 0;
	const mock = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async () => {
				calls++;
				return Response.json(status === 200 ? { data: catalog } : { error: { code: "invalid_api_key" } }, {
					status,
				});
			},
			{ preconnect: fetch.preconnect },
		),
	);
	try {
		await auth.set("abliteration", { type: "api_key", key: projectKey });
		const registry = new ModelRegistry(auth, join(tmp, "models.yml"));
		const review = await reviewModelFamily(registry, "current", family);
		expect(completeFamilyReview(review)).toBe(true);
		expect(review.models).toMatchObject({
			utility: { provider: "abliteration", api: "openai-completions" },
			balanced: { provider: "abliteration", api: "openai-completions", id: balanced.id },
			frontier: { provider: "abliteration", api: "openai-completions", id: frontier.id },
		});
		expect(new Set(Object.values(review.models).map(model => model.id)).size).toBe(3);
		expect(review.plan).toBe(review.models.frontier);
		expect(calls).toBe(1);
		const { selection } = await validateModelFamily(registry, "current", family, review, true);
		expect(calls).toBe(2);
		expect(JSON.stringify(selection)).not.toContain(review.credentialBinding!);
		expect(resolveCommittedFamily(registry, selection)?.models.balanced.id).toBe(balanced.id);
		expect(
			resolveCommittedFamily(registry, {
				...selection,
				tiers: { ...selection.tiers, utility: selection.tiers.balanced },
			}),
		).toBeUndefined();

		await auth.set("abliteration", { type: "api_key", key: rotatedKey });
		await expect(validateModelFamily(registry, "current", family, review, true)).rejects.toThrow("routes changed");
		catalog = entitled.filter(item => item !== balanced);
		const incomplete = await reviewModelFamily(registry, "current", family);
		expect(incomplete.unavailable).toEqual(["balanced"]);
		expect(completeFamilyReview(incomplete)).toBe(false);

		catalog = entitled;
		status = 401;
		const rejected = await reviewModelFamily(registry, "current", family);
		expect(rejected.error).toContain("reauthentication");
		expect(resolveCommittedFamily(registry, selection)).toBeUndefined();
	} finally {
		mock.mockRestore();
		auth.close();
		rmSync(tmp, { recursive: true, force: true });
	}
});
