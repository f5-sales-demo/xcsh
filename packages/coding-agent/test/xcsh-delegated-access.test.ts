import { afterEach, beforeAll, beforeEach, expect, test, vi } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isContextId } from "@f5-sales-demo/pi-utils";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { ContextAddWizard } from "../src/modes/components/context-add-wizard";
import { getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import { captureContextExecution, runWithContextExecution } from "../src/services/context-execution";
import {
	activateInteractiveStartupContext,
	directoryContext,
	validateInteractiveStartupContext,
} from "../src/services/directory-context";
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
			delegatedTenant: tenant,
		},
		null,
		temp,
	);
}

async function expectSavedRead(draft: XCSHContext, version: number, apiBase: string): Promise<void> {
	await service.saveTarget(selection, { ...draft, name: selection.name }, null, temp);
	expect(service.resolveTarget(selection, temp).version).toBe(version);
	requests.length = 0;
	await service.activate(selection, undefined, temp);
	const tool = new XcshApiTool({ cwd: temp, settings } as never, join(temp, "cache"));
	expect((await tool.execute("first-read", { method: "GET", path, expandDiscovery: false })).details?.status).toBe(
		200,
	);
	const urls = requests.map(request => request.url);
	expect(urls[0]).toBe(`${apiBase}/api/web/namespaces`);
	expect(urls).toContain(`${apiBase}${path}`);
	expect(urls.every(url => url.startsWith(`${apiBase}/api/`))).toBe(true);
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

test("pages through a large tenant list, verifies the selected identity, and offers scoped namespaces", async () => {
	useFetch(url => {
		if (url.pathname === MANAGED_TENANTS_PATH) {
			if (url.searchParams.get("page_start") === "next-cursor")
				return Response.json({ access_config: [row(tenant.routeName, tenant.tenantId)], next_page: "" });
			return Response.json({
				access_config: Array.from({ length: 50 }, (_, i) => row(`fixture-${i}`, `id-${i}`)),
				next_page: "next-cursor",
				total_count: 7531,
			});
		}
		if (url.href === `${scoped}/api/web/namespaces`) return namespaceResponse();
		return Response.json({ items: [{ name: "operator-only" }] });
	});
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("Choose managed tenant"));
	wizard.send("\x1b[B", "\r");
	await waitFor(() => wizard.screen().includes("fixture-0"));
	wizard.send("\x1b[A");
	expect(wizard.screen()).toContain("Next page");
	wizard.send("\r");
	await waitFor(() => wizard.screen().includes(tenant.routeName));
	wizard.send("\r");
	await waitFor(() => wizard.screen().includes("demo-app"));
	expect(wizard.screen()).not.toContain("operator-only");
	wizard.send("\r", "\x1b[A", "\x1b[A", "\r");
	await waitFor(() => wizard.complete.mock.calls.length === 1);
	expect(wizard.complete).toHaveBeenCalledWith(
		expect.objectContaining({ version: 3, delegatedTenant: tenant, defaultNamespace: "demo-app" }),
		false,
	);
	expect(requests.map(request => request.url)).toEqual([
		`${origin}/api/web/namespaces`,
		`${origin}${MANAGED_TENANTS_PATH}?page_limit=50`,
		`${origin}${MANAGED_TENANTS_PATH}?page_limit=50&page_start=next-cursor`,
		`${scoped}/api/web/namespaces`,
	]);
	await expectSavedRead(wizard.complete.mock.calls[0]?.[0], 3, scoped);
});

test("defaults to the operating tenant and reuses discovery when switching scopes", async () => {
	useFetch(url => {
		if (url.pathname === MANAGED_TENANTS_PATH)
			return Response.json({ access_config: [row(tenant.routeName, tenant.tenantId)] });
		if (url.href === `${scoped}/api/web/namespaces`)
			return Response.json({
				items: [
					{ name: "shared", tenant: tenant.tenantId },
					{ name: "demo-app", tenant: tenant.tenantId },
				],
			});
		return Response.json({ items: [{ name: "operator-only" }, { name: "shared" }] });
	});
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("Use operating tenant"));
	wizard.send("\r");
	expect(wizard.screen()).toContain("operator-only");
	expect(wizard.screen()).not.toContain("demo-app");
	wizard.send("\x1b[B", "\r");
	expect(wizard.screen()).toContain("Namespace: shared");
	wizard.send("\x1b", "\x1b", "\x1b[B", "\r", "\r");
	await waitFor(() => wizard.screen().includes("demo-app"));
	expect(wizard.screen()).not.toContain("operator-only");
	wizard.send("\r");
	expect(wizard.screen()).toContain("Profile: example-operator:managed-one:demo-app");
	expect(wizard.screen()).toContain("Managed tenant: managed-one");
	expect(wizard.screen()).toContain("Namespace: demo-app");
	wizard.send("\x1b", "\x1b");
	expect(wizard.screen()).toContain("Use operating tenant");
	wizard.send("\x1b[A", "\r", "\r");
	expect(wizard.screen()).toContain(`Operating tenant: ${origin}`);
	expect(wizard.screen()).toContain("Namespace: operator-only");
	expect(wizard.screen()).not.toContain(tenant.routeName);
	wizard.send("\x1b[A", "\x1b[A", "\r");
	await waitFor(() => wizard.complete.mock.calls.length === 1);
	const draft = wizard.complete.mock.calls[0]?.[0];
	expect(isContextId(draft.name)).toBe(true);
	expect(draft).toMatchObject({
		apiUrl: origin,
		apiToken: token,
		version: 3,
		defaultNamespace: "operator-only",
	});
	expect(requests.map(request => request.url)).toEqual([
		`${origin}/api/web/namespaces`,
		`${origin}${MANAGED_TENANTS_PATH}?page_limit=50`,
		`${scoped}/api/web/namespaces`,
	]);
	await expectSavedRead(draft, 3, origin);
});

test("cancels stale discovery, ignores its late response, and keeps a rejected tenant out of the draft", async () => {
	const initial = Promise.withResolvers<Response>();
	let initialSignal: AbortSignal | null | undefined;
	useFetch((url, init) => {
		if (url.pathname === MANAGED_TENANTS_PATH) {
			if (url.searchParams.get("search_keyword") === "stale") {
				initialSignal = init?.signal;
				return initial.promise;
			}
			if (url.searchParams.get("search_keyword") === "stale-missing")
				return Response.json({ access_config: [], next_page: "" });
			return Response.json({ access_config: [row(tenant.routeName, tenant.tenantId)] });
		}
		if (url.href.startsWith(scoped)) return Response.json({}, { status: 403 });
		return Response.json({ items: [{ name: "operator-only" }] });
	});
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("Choose managed tenant"));
	wizard.send("\x1b[B", "\r", "stale");
	await waitFor(() => Boolean(initialSignal));
	wizard.send("-missing");
	expect(initialSignal?.aborted).toBe(true);
	await waitFor(() => wizard.screen().includes("No managed tenants match"));
	initial.resolve(Response.json({ access_config: [row("late-result", "stale")] }));
	wizard.send("\x01", "\x0b", "current");
	await waitFor(() => wizard.screen().includes(tenant.routeName));
	expect(wizard.screen()).not.toContain("late-result");
	wizard.send("\r");
	await waitFor(() => wizard.screen().includes("Access forbidden"));
	expect(wizard.complete).not.toHaveBeenCalled();
	wizard.send("\x1b", "\x1b", "\x1b", "\x1b", "\x1b");
	expect(wizard.cancel).toHaveBeenCalledTimes(1);
});

test.each([403, 404])("opens direct namespaces with a notice after discovery returns HTTP %i", async unavailable => {
	let discoveryStatus = 503;
	useFetch(url =>
		url.pathname === MANAGED_TENANTS_PATH
			? Response.json({}, { status: discoveryStatus })
			: Response.json({ items: [{ name: "operator-only" }] }),
	);
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("HTTP 503"));
	expect(wizard.screen()).not.toContain("Continue with operating tenant");
	discoveryStatus = unavailable;
	wizard.send("\r");
	await waitFor(() => wizard.screen().includes("operator-only"));
	expect(wizard.screen()).toContain("Delegated Access could not be listed");
	expect(wizard.screen()).not.toContain("Choose managed tenant");
	wizard.send("\r", "\x1b[A", "\x1b[A", "\r");
	await waitFor(() => wizard.complete.mock.calls.length === 1);
	expect(isContextId(wizard.complete.mock.calls[0]?.[0]?.name)).toBe(true);
	expect(wizard.complete.mock.calls[0]?.[0]).toMatchObject({
		apiUrl: origin,
		apiToken: token,
		version: 3,
		defaultNamespace: "operator-only",
	});
});

test("skips tenant scope when discovery confirms there are no managed tenants", async () => {
	useFetch(url =>
		url.pathname === MANAGED_TENANTS_PATH
			? Response.json({ total_count: 0 })
			: Response.json({ items: [{ name: "operator-only" }] }),
	);
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("operator-only"));
	expect(wizard.screen()).not.toContain("Choose managed tenant");
});

test.each([true, false])(
	"follows empty discovery pages before deciding whether to offer scope (%s)",
	async populated => {
		useFetch(url => {
			if (url.pathname !== MANAGED_TENANTS_PATH) return Response.json({ items: [{ name: "operator-only" }] });
			switch (url.searchParams.get("page_start")) {
				case "empty":
					return Response.json({ access_config: [], next_page: "last" });
				case "last":
					return Response.json({ access_config: populated ? [row(tenant.routeName, tenant.tenantId)] : [] });
				default:
					return Response.json({ access_config: [], next_page: "empty" });
			}
		});
		const wizard = openWizard();
		await waitFor(() => wizard.screen().includes(populated ? "Choose managed tenant" : "operator-only"));
		expect(requests).toHaveLength(4);
		if (populated) {
			wizard.send("\x1b[B", "\r");
			expect(wizard.screen()).toContain(tenant.routeName);
			expect(requests).toHaveLength(4);
		} else {
			expect(wizard.screen()).not.toContain("Choose managed tenant");
		}
	},
);

test.each(["timeout", "malformed", "cycle"])("offers retry and credential edits after %s discovery", async failure => {
	useFetch(url => {
		if (url.pathname !== MANAGED_TENANTS_PATH) return Response.json({ items: [{ name: "operator-only" }] });
		if (failure === "timeout") throw new DOMException("Timed out", "TimeoutError");
		if (failure === "malformed") return Response.json({ access_config: "unexpected" });
		const next = url.searchParams.get("page_start") === "first" ? "second" : "first";
		return Response.json({ access_config: [], next_page: next });
	});
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("Retry discovery"));
	expect(wizard.screen()).toContain("Edit URL");
	expect(wizard.screen()).not.toContain("operator-only");
	wizard.send("\x1b[A", "\r");
	expect(wizard.screen()).toContain("API token");
	expect(wizard.screen()).not.toContain(token);
});

test("withholds namespaces when the managed route returns a different tenant ID", async () => {
	useFetch(url => {
		if (url.pathname === MANAGED_TENANTS_PATH)
			return Response.json({ access_config: [row(tenant.routeName, tenant.tenantId)] });
		if (url.href === `${scoped}/api/web/namespaces`) return namespaceResponse("different-id");
		return Response.json({ items: [{ name: "operator-only" }] });
	});
	const wizard = openWizard();
	await waitFor(() => wizard.screen().includes("Choose managed tenant"));
	wizard.send("\x1b[B", "\r", "\r");
	await waitFor(() => wizard.screen().includes("did not match the selected managed tenant"));
	expect(wizard.screen()).not.toContain("demo-app");
	expect(wizard.complete).not.toHaveBeenCalled();
});

test.each([200, 403])("requires explicit conversion on a managed edit without inventory (HTTP %i)", async status => {
	useFetch(url => {
		if (url.pathname === MANAGED_TENANTS_PATH) return Response.json({ total_count: 0 }, { status });
		if (url.href === `${scoped}/api/web/namespaces`) return namespaceResponse();
		return Response.json({ items: [{ name: "operator-only" }] });
	});
	const wizard = openWizard({
		name: selection.name,
		apiUrl: origin,
		apiToken: token,
		defaultNamespace: "demo-app",
		delegatedTenant: tenant,
	});
	await waitFor(() => wizard.screen().includes("demo-app"));
	wizard.send("\x1b", "replacement-token", "\r");
	await waitFor(() => wizard.screen().includes("Use operating tenant"));
	expect(wizard.screen()).not.toContain("operator-only");
	wizard.send("\r");
	expect(wizard.screen()).toContain("API token");
	wizard.send("\r");
	await waitFor(() => wizard.screen().includes("Use operating tenant"));
	wizard.send("\x1b[B", "\r");
	expect(wizard.screen()).toContain("operator-only");
	wizard.send("\r", "\x1b[A", "\x1b[A", "\r");
	await waitFor(() => wizard.complete.mock.calls.length === 1);
	expect(wizard.complete.mock.calls[0]?.[0]).toMatchObject({
		name: selection.name,
		delegatedTenant: undefined,
		defaultNamespace: "operator-only",
	});
});

test("defaults to the operating tenant when editing a direct profile", async () => {
	useFetch(url =>
		url.pathname === MANAGED_TENANTS_PATH
			? Response.json({ access_config: [row(tenant.routeName, tenant.tenantId)] })
			: Response.json({ items: [{ name: "default" }, { name: "saved-ns" }] }),
	);
	const wizard = openWizard({ name: "delegate", apiUrl: origin, apiToken: token, defaultNamespace: "saved-ns" });
	await waitFor(() => wizard.screen().includes("Use operating tenant"));
	wizard.send("\r", "\r");
	expect(wizard.screen()).toContain("Namespace: saved-ns");
});

test("preserves a saved delegated profile during an unchanged or cancelled credential edit", async () => {
	useFetch(url => {
		if (url.href.startsWith(scoped)) return namespaceResponse();
		if (url.pathname === MANAGED_TENANTS_PATH)
			return Response.json({ access_config: [row(tenant.routeName, tenant.tenantId)] });
		return Response.json({ items: [{ name: "operator-only" }] });
	});
	await saveDelegated();
	const saved = service.resolveTarget(selection, temp);
	const savedFile = Bun.file(service.targetPath(selection, temp));
	const original = await savedFile.text();
	const unchanged = openWizard(saved);
	await waitFor(() => unchanged.screen().includes("demo-app"));
	expect(requests.map(request => request.url)).toEqual([`${scoped}/api/web/namespaces`]);
	unchanged.send("\r", "\x1b[A", "\x1b[A", "\r");
	expect(unchanged.complete).toHaveBeenCalledWith(
		expect.objectContaining({ version: 3, delegatedTenant: tenant, defaultNamespace: "demo-app" }),
		false,
	);
	requests.length = 0;
	const edited = openWizard(saved);
	await waitFor(() => edited.screen().includes("demo-app"));
	edited.send("\x1b", "replacement-token", "\r");
	await waitFor(() => edited.screen().includes("Use operating tenant"));
	edited.send("\r");
	await waitFor(() => edited.screen().includes("Select managed tenant"));
	edited.send("\r");
	await waitFor(() => edited.screen().includes("demo-app"));
	edited.send("\r", "\r");
	expect(edited.cancel).toHaveBeenCalledTimes(1);
	expect(edited.complete).not.toHaveBeenCalled();
	expect(requests.map(request => request.url)).toEqual([
		`${scoped}/api/web/namespaces`,
		`${origin}/api/web/namespaces`,
		`${origin}${MANAGED_TENANTS_PATH}?page_limit=50`,
		`${scoped}/api/web/namespaces`,
	]);
	expect(await savedFile.text()).toBe(original);
});

test("preserves delegated identity in profiles, exports, project links, and session restore", async () => {
	useFetch(() => namespaceResponse());
	await saveDelegated();
	const context = service.resolveTarget(selection, temp);
	expect(context.version).toBe(3);
	const bundle = await service.exportContexts({ includeToken: true });
	expect(bundle.contexts[0]?.delegatedTenant).toEqual(tenant);
	await service.deleteContext(selection.name);
	await service.importContexts(bundle, { overwrite: false });
	const local = { name: "cef02e47-81b9-4ded-989a-3ad695b3bae2", source: "local" } as const;
	await service.writePointer(local, { id: local.name, profileId: selection.name }, null, temp);
	const linked = service.resolveTarget(local, temp);
	expect(linked.delegatedTenant).toEqual(tenant);
	const remembered = directoryContext(local, linked);
	await expect(activateInteractiveStartupContext(service, temp, { remembered })).resolves.toBe(true);
	const active = service.getStatus();
	expect(formatContextLabel(active)).toBe("example-operator:managed-one:demo-app");
	expect(truncateContextLabel(active, 22)).toBe("managed-one:demo-app");
	expect(truncateContextLabel(active, 8)).toBe("managed…");
	const old = await Bun.file(service.targetPath(selection, temp)).text();
	await service.saveTarget(
		selection,
		{ ...context, delegatedTenant: { ...tenant, tenantId: "example-tenant-2" } },
		old,
		temp,
	);
	requests.length = 0;
	await expect(
		activateInteractiveStartupContext(service, temp, {
			restored: {
				activeContextName: local.name,
				activeContextSource: local.source,
				activeContextOrigin: remembered.origin,
				activeContextNamespace: "demo-app",
			} as Parameters<typeof activateInteractiveStartupContext>[2]["restored"],
		}),
	).resolves.toBe(false);
	expect(requests).toHaveLength(0);
	await expect(service.activate(selection, undefined, temp)).rejects.toThrow(/verify the saved managed tenant/);
	expect(requests.map(request => request.url)).toEqual([`${scoped}/api/web/namespaces`]);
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
	await service.activate(selection, undefined, temp);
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
	await service.createContext({ apiUrl: origin, apiToken: token, defaultNamespace: "default" });
	await service.activate("example-operator:default", undefined, temp);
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
	await service.activate(selection, undefined, temp);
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
	await service.activate("example-operator:direct-ns", undefined, temp);
	const tool = new XcshApiTool({ cwd: temp, settings } as never, join(temp, "cache"));
	const reading = tool.execute("direct", { method: "GET", path: readPath, expandDiscovery: false });
	await waitFor(() => requests.some(request => request.url.endsWith("/direct-ns/app_firewalls")));
	await service.activate(selection, undefined, temp);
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
		const remembered = directoryContext(selection, {
			...context,
			delegatedTenant: { ...tenant, tenantId: "example-previous-tenant-id" },
		});
		await expect(
			activateInteractiveStartupContext(service, temp, { remembered, onUnavailable: unavailable }),
		).resolves.toBe(false);
		expect(unavailable).toHaveBeenCalledWith(selection.name);
		expect(validateInteractiveStartupContext(service, Promise.resolve(), () => false)).toBeUndefined();
		expect(service.getStatus().isConfigured).toBe(false);
		expect(service.getApiClient()).toBeNull();
		expect(captureContextExecution(settings).environment.XCSH_API_TOKEN).toBeUndefined();
		expect(requests).toHaveLength(0);

		await expect(
			activateInteractiveStartupContext(service, temp, {
				explicit: { selector: contextSelector(context), source: "global" },
			}),
		).resolves.toBe(true);
		expect(captureContextExecution(settings).environment.XCSH_API_TOKEN).toBe(token);
		expect(requests.map(request => request.url)).toEqual([
			`${scoped}/api/web/namespaces`,
			`${scoped}/api/web/namespaces`,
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
			delegatedTenant: route.delegatedTenant,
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
	const select = (profile: (typeof profiles)[number]) => service.activate(profile.selector, undefined, temp);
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
