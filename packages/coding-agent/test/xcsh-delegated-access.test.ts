import { afterEach, beforeAll, beforeEach, expect, test, vi } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { ContextAddWizard } from "../src/modes/components/context-add-wizard";
import { getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import { captureContextExecution, runWithContextExecution } from "../src/services/context-execution";
import {
	activateInteractiveStartupContext,
	validateInteractiveStartupContext,
} from "../src/services/directory-context";
import { createTenantSessionBinding } from "../src/services/tenant-session-binding";
import { ContextService, contextSelector, type XCSHContext } from "../src/services/xcsh-context";
import { formatContextLabel, truncateContextLabel } from "../src/services/xcsh-context-display";
import { delegatedApiBase, MANAGED_TENANTS_PATH } from "../src/services/xcsh-delegated-access";
import { XcshApiTool } from "../src/tools/xcsh-api";

const origin = "https://example-operator.console.ves.volterra.io";
const token = "synthetic-delegated-token";
const tenant = { routeName: "managed-one", tenantId: "example-tenant-1" };
const scoped = delegatedApiBase(origin, tenant);
const path = "/api/web/namespaces/system/status";
const originalFetch = globalThis.fetch;
const namespaceResponse = (tenantId = tenant.tenantId) =>
	Response.json({ items: [{ name: "demo-app", tenant: tenantId }] });
const row = (name: string, id: string) => ({ name: id, link: { name } });
const selection = { name: "c65b1ecb-0a78-4aec-8b5e-97bec7b1a113", source: "global" } as const;
let temp: string;
let service: ContextService;
let settings: Settings;
let requests: { url: string; init?: RequestInit }[];

beforeAll(async () => setThemeInstance((await getThemeByName("xcsh-dark"))!));
beforeEach(async () => {
	temp = await mkdtemp(join(tmpdir(), "xcsh-delegation-test-"));
	settings = await Settings.init({ cwd: temp, agentDir: join(temp, "agent"), inMemory: true });
	service = ContextService.init(temp);
	requests = [];
});

afterEach(async () => {
	globalThis.fetch = originalFetch;
	ContextService._resetForTest();
	_resetSettingsForTest();
	await rm(temp, { recursive: true, force: true });
});

function useFetch(handle: (url: URL, init?: RequestInit) => Response | Promise<Response>): void {
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		requests.push({ url, init });
		return handle(new URL(url), init);
	}) as typeof fetch;
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 150 && !predicate(); i++) await Bun.sleep(10);
	expect(predicate()).toBe(true);
}

async function saveDelegated() {
	await service.saveTarget(
		selection,
		{
			name: selection.name,
			apiUrl: origin,
			apiToken: token,
			defaultNamespace: "demo-app",
			delegatedAccess: true,
		},
		null,
		temp,
	);
}

async function activateManaged() {
	await service.activate(selection, { scope: { kind: "managed", ...tenant } }, temp);
	service.setNamespace("demo-app");
}

function openWizard(initial?: XCSHContext) {
	const complete = vi.fn();
	const cancel = vi.fn();
	const wizard = new ContextAddWizard(complete, cancel, () => {}, {
		initial,
	});
	const send = (...keys: string[]) => {
		for (const key of keys) wizard.handleInput(key);
	};
	if (initial) send("\r", "\r");
	else send(origin, "\r", token, "\r");
	return { complete, cancel, send, screen: () => Bun.stripANSI(wizard.render(85).join("\n")) };
}

test("wizard saves one credential record and leaves managed tenant and namespace selection to the session", async () => {
	useFetch(url =>
		url.pathname === MANAGED_TENANTS_PATH
			? Response.json({ access_config: [row(tenant.routeName, tenant.tenantId)] })
			: namespaceResponse(),
	);
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("Review connection"));
	expect(wizard.screen()).toContain("Managed tenants are available");
	expect(wizard.screen()).not.toContain(token);
	expect(wizard.screen()).not.toContain(tenant.routeName);
	wizard.send("\x1b[B", "\x1b[B", "\r");
	await waitFor(() => wizard.complete.mock.calls.length === 1);
	const [draft, activate] = wizard.complete.mock.calls[0]!;
	expect(activate).toBe(false);
	expect(draft).toMatchObject({ apiUrl: origin, delegatedAccess: true });
	const saved = { ...draft, name: selection.name };
	await service.saveTarget(selection, saved, null, temp);
	const connection = await Bun.file(service.targetPath(selection, temp)).json();
	expect(connection).not.toHaveProperty("delegatedTenant");
	expect(connection).not.toHaveProperty("defaultNamespace");
	const bundle = await service.exportContexts({ includeToken: true });
	await service.deleteContext(selection.name);
	await service.importContexts(bundle, { overwrite: false });
	await activateManaged();
	const status = service.getStatus();
	expect(formatContextLabel(status)).toBe("example-operator:managed-one:demo-app");
	expect(truncateContextLabel(status, 22)).toBe("managed-one:demo-app");
	expect(truncateContextLabel(status, 8)).toBe("managed…");
});

test.each([200, 403, 404])(
	"wizard creates a standalone connection when discovery returns %i without tenants",
	async code => {
		useFetch(url =>
			url.pathname === MANAGED_TENANTS_PATH
				? Response.json({ access_config: [] }, { status: code })
				: namespaceResponse(),
		);
		const wizard = openWizard();
		await waitFor(() => wizard.screen().includes("Review connection"));
		expect(wizard.screen()).not.toContain("Managed tenants are available");
		wizard.send("\x1b[B", "\x1b[B", "\r");
		await waitFor(() => wizard.complete.mock.calls.length === 1);
		expect(wizard.complete.mock.calls[0]?.[0].delegatedAccess).toBeUndefined();
	},
);

test("wizard leaves the connection unsaved after a discovery error", async () => {
	useFetch(url =>
		url.pathname === MANAGED_TENANTS_PATH
			? Response.json({ message: "fixture failure" }, { status: 503 })
			: namespaceResponse(),
	);
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("Managed tenant discovery failed"));
	expect(wizard.complete).not.toHaveBeenCalled();
});

test("binds single, batch, retry, and already admitted work to the managed API prefix", async () => {
	let retry = true;
	useFetch((url, init) => {
		if (url.href === `${scoped}/api/web/namespaces`) return namespaceResponse();
		if (url.href === `${scoped}${path}` && retry) {
			retry = false;
			return Response.json({}, { status: 503 });
		}
		if (url.pathname.endsWith("/redirect"))
			return new Response(null, { status: 302, headers: { Location: `${origin}${path}` } });
		expect(new Headers(init?.headers).get("Authorization")).toBe(`APIToken ${token}`);
		return Response.json({ items: [] });
	});
	await saveDelegated();
	await activateManaged();
	const snapshot = captureContextExecution(settings);
	requests.length = 0;
	const tool = new XcshApiTool({ cwd: temp, settings } as never, join(temp, "cache"));
	const single = await tool.execute("single", { method: "GET", path, expandDiscovery: false });
	expect(single.details?.status).toBe(200);
	expect(requests.map(request => request.url)).toEqual([`${scoped}${path}`, `${scoped}${path}`]);
	expect(requests.every(request => request.init?.redirect === "error")).toBe(true);
	requests.length = 0;
	const batch = await tool.execute("batch", {
		method: "GET",
		paths: [path, "/api/config/namespaces/{namespace}/app_firewalls"],
	});
	expect(batch.details?.batchSuccessCount).toBe(2);
	expect(requests.map(request => request.url)).toEqual([
		`${scoped}${path}`,
		`${scoped}/api/config/namespaces/demo-app/app_firewalls`,
	]);
	requests.length = 0;
	for (const bad of [
		{ path: "/api/../../api/web/namespaces" },
		{ paths: [path, "/api/%252e%252e/api/web/namespaces"] },
		{ path: "/managed_tenant/other/api/web/namespaces" },
		{ path: MANAGED_TENANTS_PATH },
		{ path: "/api/scim/namespaces/system/v2/Users", auth: "scim" as const },
	]) {
		expect((await tool.execute("reject", { method: "GET", ...bad })).isError).toBe(true);
	}
	expect(requests).toHaveLength(0);
	expect((await tool.execute("redirect", { method: "GET", path: "/api/web/redirect" })).isError).toBe(true);
	expect(requests.map(request => request.url)).toEqual([`${scoped}/api/web/redirect`]);
	await service.activate(selection, { scope: { kind: "operating" } }, temp);
	requests.length = 0;
	await runWithContextExecution(snapshot, () => tool.execute("admitted", { method: "GET", path }));
	expect(requests.map(request => request.url)).toEqual([`${scoped}${path}`]);
});

test("reports each resolved batch path and preserves admitted scope through cache and partial results", async () => {
	const collection = "/api/config/namespaces/example-alternate/app_firewalls";
	const unavailable = "/api/config/namespaces/demo-app/http_loadbalancers";
	useFetch(url => {
		if (url.href === `${scoped}/api/web/namespaces`) return namespaceResponse();
		if (url.pathname.endsWith(unavailable)) return Response.json({ items: [] }, { status: 403 });
		if (url.pathname.endsWith(collection))
			return Response.json({
				items: [
					{ namespace: "example-alternate", name: "member" },
					{ namespace: "demo-app", name: "external" },
					{ name: "unknown" },
				],
			});
		return Response.json({});
	});
	await saveDelegated();
	await activateManaged();
	const tool = new XcshApiTool({ cwd: temp, settings } as never, join(temp, "cache"));
	const result = await tool.execute("partial", { method: "GET", paths: [collection, unavailable] });
	const outcome = { path: collection, status: 200, counts: { confirmed: 1, external: 1, unknown: 1 } };
	expect(result.details).toMatchObject({
		status: 207,
		scope: { tenant: tenant.routeName, namespaces: ["example-alternate", "demo-app"], tenantWide: false },
		batchOutcomes: [outcome, { path: unavailable, status: 403, counts: undefined }],
	});
	expect(result.content.findLast(content => content.type === "text")?.text).toContain("403 · counts unavailable");
	const cold = await tool.execute("cold", { method: "GET", paths: [collection] });
	expect(cold.details?.batchOutcomes).toEqual([outcome]);
	requests.length = 0;
	const warm = await tool.execute("warm", { method: "GET", paths: [collection] });
	expect(warm.details?.cacheHit).toBe(true);
	expect(warm.details?.scope).toEqual(cold.details?.scope);
	expect(warm.details?.batchOutcomes).toEqual(cold.details?.batchOutcomes);
	expect(requests).toHaveLength(0);
});

test("retains the scope of a direct read already in flight when the active profile switches", async () => {
	const readPath = "/api/config/namespaces/{namespace}/app_firewalls";
	const pending = Promise.withResolvers<Response>();
	const direct = await service.createContext({ apiUrl: origin, apiToken: token, defaultNamespace: "direct-ns" });
	await saveDelegated();
	useFetch(url => {
		if (url.href === `${scoped}/api/web/namespaces`) return namespaceResponse();
		if (url.pathname.endsWith("/direct-ns/app_firewalls")) return pending.promise;
		return Response.json({ items: [] });
	});
	await service.activate({ name: direct.name, source: "global" }, undefined, temp);
	service.setNamespace("direct-ns");
	const tool = new XcshApiTool({ cwd: temp, settings } as never, join(temp, "cache"));
	const reading = tool.execute("direct", { method: "GET", path: readPath, expandDiscovery: false });
	await waitFor(() => requests.some(request => request.url.endsWith("/direct-ns/app_firewalls")));
	await activateManaged();
	pending.resolve(Response.json({ items: [] }));
	expect((await reading).details).toMatchObject({
		contextName: direct.name,
		resolvedPath: "/api/config/namespaces/direct-ns/app_firewalls",
		scope: { tenant: "example-operator", namespaces: ["direct-ns"] },
	});
	expect(
		(await tool.execute("managed", { method: "GET", path: readPath, expandDiscovery: false })).details,
	).toMatchObject({
		contextName: selection.name,
		scope: { tenant: tenant.routeName, namespaces: ["demo-app"] },
	});
});

test("a changed saved managed identity requires reselection before inherited credentials can be used", async () => {
	const inherited = {
		XCSH_API_URL: "https://inherited.example.invalid",
		XCSH_API_TOKEN: "synthetic-inherited-token",
		XCSH_NAMESPACE: "inherited-ns",
	};
	const previous = Object.entries(inherited).map(([key, value]) => {
		const original = process.env[key];
		process.env[key] = value;
		return [key, original] as const;
	});
	try {
		useFetch(() => namespaceResponse());
		await saveDelegated();
		const context = service.resolveTarget(selection, temp);
		const unavailable = vi.fn();
		const initial = {
			activeContextName: context.name,
			activeContextSource: "global",
			activeContextRoute: tenant.routeName,
			activeContextBinding: createTenantSessionBinding(temp, context.name, origin, {
				kind: "managed",
				...tenant,
				tenantId: "example-previous-tenant-id",
			}),
		} as Parameters<typeof activateInteractiveStartupContext>[2]["restored"];
		await expect(
			activateInteractiveStartupContext(service, temp, { restored: initial, onUnavailable: unavailable }),
		).resolves.toBe(false);
		expect(unavailable).toHaveBeenCalledWith(selection.name);
		expect(validateInteractiveStartupContext(service, Promise.resolve(), () => false)).toBeUndefined();
		expect(service.getStatus().isConfigured).toBe(false);
		expect(service.getApiClient()).toBeNull();
		expect(captureContextExecution(settings).environment.XCSH_API_TOKEN).toBeUndefined();
		expect(requests.map(request => request.url)).toEqual([`${scoped}/api/web/namespaces`]);

		await expect(
			activateInteractiveStartupContext(service, temp, {
				explicit: { selector: contextSelector(context), source: "global" },
			}),
		).resolves.toBe(true);
		expect(captureContextExecution(settings).environment.XCSH_API_TOKEN).toBe(token);
		expect(requests.map(request => request.url)).toEqual([
			`${scoped}/api/web/namespaces`,
			`${origin}/api/web/namespaces`,
			`${origin}/api/web/custom/namespaces/system/whoami`,
		]);
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("keeps 108 API reads and all 72 directed switches bound to their selected routes and namespaces", async () => {
	const namespaces = Array.from({ length: 9 }, (_, index) => `example-scope-${index}`);
	const ids = Array.from({ length: 9 }, (_, index) => `example-id-${index}`);
	const routes = namespaces.map((namespace, index) => ({
		label: `fixture-${index}`,
		apiUrl: `https://operator-${index % 2}.example.test`,
		apiToken: `synthetic-matrix-${index}`,
		namespace,
		delegatedTenant: index === 0 ? undefined : { routeName: `route-${index}`, tenantId: ids[index]! },
	}));
	const profiles: ((typeof routes)[number] & { selector: string; id: string; base: string })[] = [];
	for (const route of routes) {
		const context = await service.createContext({
			apiUrl: route.apiUrl,
			apiToken: route.apiToken,
			defaultNamespace: route.namespace,
			delegatedAccess: route.delegatedTenant ? true : undefined,
		});
		profiles.push({
			...route,
			selector: contextSelector(context),
			id: context.name,
			base: delegatedApiBase(route.apiUrl, route.delegatedTenant),
		});
	}
	useFetch((url, init) => {
		const fixture = profiles.find(p => new Headers(init?.headers).get("Authorization") === `APIToken ${p.apiToken}`);
		if (!fixture || !url.href.startsWith(`${fixture.base}/api/`)) return new Response(null, { status: 403 });
		if (url.href === `${fixture.base}/api/web/namespaces`)
			return Response.json({ items: [{ name: fixture.namespace, tenant: fixture.delegatedTenant?.tenantId }] });
		return Response.json({ items: [{ name: "fixture-object", namespace: fixture.namespace }] });
	});
	const tool = new XcshApiTool({ cwd: temp, settings } as never, join(temp, "matrix-cache"));
	let reads = 0;
	let switches = 0;
	const select = async (profile: (typeof profiles)[number]) => {
		const scope = profile.delegatedTenant && { kind: "managed" as const, ...profile.delegatedTenant };
		await service.activate(profile.selector, scope ? { scope } : undefined, temp);
		service.setNamespace(profile.namespace);
	};
	const read = async (profile: (typeof profiles)[number], endpoint: string, key: string) => {
		const result = await tool.execute(key, {
			method: "GET",
			path: endpoint,
			contextName: profile.id,
			expandDiscovery: false,
		});
		expect(result.details).toMatchObject({
			status: 200,
			contextName: profile.id,
			url: `${profile.base}${endpoint.replace("{namespace}", profile.namespace)}`,
			scope: {
				tenant: profile.delegatedTenant?.routeName ?? new URL(profile.apiUrl).hostname.split(".")[0],
				namespaces: [profile.namespace],
			},
		});
	};
	for (const profile of profiles) {
		await select(profile);
		for (const resource of ["app_firewalls", "http_loadbalancers", "origin_pools"]) {
			for (let index = 0; index < 4; index += 1) {
				await read(
					profile,
					`/api/config/namespaces/{namespace}/${resource}/fixture-${index}`,
					`${profile.label}-${resource}-${index}`,
				);
				reads++;
			}
		}
	}
	for (const from of profiles) {
		for (const to of profiles) {
			if (from === to) continue;
			await select(from);
			await select(to);
			await read(
				to,
				"/api/config/namespaces/{namespace}/http_loadbalancers/fixture-switch",
				`${from.label}-${to.label}`,
			);
			switches++;
		}
	}
	expect({ reads, switches }).toEqual({ reads: 108, switches: 72 });
}, 20_000);
