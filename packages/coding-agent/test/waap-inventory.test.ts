import { expect, it } from "bun:test";
import { parseSgrMouse } from "@f5-sales-demo/pi-tui";
import { InventoryCardComponent, inventoryNameLinkStyle } from "../src/modes/components/inventory-card";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme } from "../src/modes/theme/theme";
import {
	consoleInventoryRoute,
	consoleInventoryRoutes,
	newConsoleInventoryQuery,
} from "../src/services/console-inventory";
import { consoleInventoryIntent } from "../src/services/console-inventory-intent";
import { readInventoryAcrossNamespaces } from "../src/services/console-inventory-read";
import { readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { WAAP_INVENTORY_ROUTES } from "../src/services/waap-inventory-fields";
import { readOpenApiInventory, readWaapProfileInventory } from "../src/services/waap-inventory-read";
import { XCSHApiClient, type XCSHApiClientOptions } from "../src/services/xcsh-api-client";

const origin = "https://synthetic.console.ves.volterra.io";
const scope = { namespace: "demo", tenant: "synthetic", tenantId: "tenant-id" };
const signal = new AbortController().signal;
const current = () => {};
const firewall = consoleInventoryRoute(WAAP_INVENTORY_ROUTES.appFirewall)!;
const policy = consoleInventoryRoute(WAAP_INVENTORY_ROUTES.rateLimiterPolicy)!;
const files = consoleInventoryRoute(WAAP_INVENTORY_ROUTES.files)!;
const fixtureFile = "pet-store";
const swaggerPath = (namespace: string) => `/api/object_store/namespaces/${namespace}/stored_objects/swagger`;
const configPath = (namespace: string, collection: string) => `/api/config/namespaces/${namespace}/${collection}`;
const versions = ["v1-26-12-20", "v2-26-12-21"];
const versionPath = (namespace: string, version: string) => `${swaggerPath(namespace)}/${fixtureFile}/${version}`;

function swaggerFile(namespace: string) {
	return {
		tenant: scope.tenantId,
		name: `${namespace}/${fixtureFile}`,
		versions: versions.map((version, index) => ({
			version,
			url: origin + versionPath(namespace, version),
			latest_version: index === 1,
			creation_timestamp: `2026-12-2${index}T00:00:00Z`,
			description: index === 1 ? "Latest description" : "OpenAPI description",
		})),
	};
}

function mock(handler: (url: URL, signal: AbortSignal) => Response | Promise<Response>) {
	const requests: URL[] = [];
	const fetch: XCSHApiClientOptions["fetch"] = (input, init) => {
		expect(init?.method).toBe("GET");
		expect(init?.body).toBeUndefined();
		expect(init?.redirect).toBe("error");
		const url = new URL(String(input));
		expect(url.origin).toBe(origin);
		requests.push(url);
		return Promise.resolve(handler(url, init!.signal!));
	};
	return { client: new XCSHApiClient({ apiUrl: origin, apiToken: "synthetic-secret", fetch }), requests };
}

const namespaceInventory = (...names: string[]) =>
	Response.json({ items: names.map(name => ({ name, tenant: scope.tenantId })) });

it.each([
	[firewall, "app firewall", "app firewalls"],
	[policy, "rate limiter policy", "rate limiter policies"],
	[files, "OpenAPI file", "OpenAPI files"],
])("routes %s named and filtered reads into the same namespace-scoped inventory", (route, singular, plural) => {
	for (const prompt of [
		`/inventory --route ${route.id} --namespace demo --name test-object`,
		`Show details for ${singular} named test-object in namespace demo`,
		`Show ${singular} test-object in namespace demo`,
	]) {
		expect(consoleInventoryIntent(prompt)).toMatchObject({
			kind: "query",
			query: {
				routeId: route.id,
				namespace: "demo",
				namespaceScope: "explicit",
				filters: { exactName: "test-object" },
			},
		});
	}
	expect(consoleInventoryIntent(`List all ${plural} where the name contains "store" in the namespace`)).toMatchObject({
		kind: "query",
		query: { routeId: route.id, namespaceScope: "selected", filters: { name: "store" } },
	});
	expect(consoleInventoryIntent(`Delete ${singular} named test-object in namespace demo`)).toBeUndefined();
});

it("preserves ordered Rate Limiter Policy rules and limits detail reads to the named policy", async () => {
	const spec = {
		server_name: "qa-6856.invalid",
		rules: [
			{ metadata: { name: "z-first" }, spec: { any_ip: {}, path: { prefix: "/demo" }, bypass_rate_limiter: {} } },
			{ metadata: { name: "a-second" }, spec: { custom_rate_limiter: { namespace: "shared", name: "common" } } },
		],
	};
	const name = "rate-policy";
	const { client, requests } = mock(url => {
		const path = configPath("demo", "rate_limiter_policys");
		if (url.pathname === path) {
			expect(url.searchParams.getAll("report_fields")).toContain("get_spec");
			return Response.json({ items: [{ name, namespace: "demo", get_spec: spec }] });
		}
		expect(url.pathname).toBe(`${path}/${name}`);
		return Response.json({ metadata: { name, namespace: "demo" }, spec });
	});
	const result = await readWaapProfileInventory(
		client,
		policy,
		newConsoleInventoryQuery(policy, "demo"),
		scope,
		signal,
	);
	expect(result.rows).toEqual([[name, "demo", "qa-6856.invalid", "2", null]]);
	const doc = await readInventoryResourceDocument(client, policy, name, scope, new Map(), current, signal);
	expect(doc!.markdown.indexOf("z-first")).toBeLessThan(doc!.markdown.indexOf("a-second"));
	expect(doc!.markdown).toContain("Prefix /demo");
	expect(doc!.markdown).toContain("Custom rate limiter · shared/common");
	expect(doc!.markdown).toContain("Reverse usage coverage is unavailable");
	expect(requests).toHaveLength(2);
});

it("verifies App Firewall namespace, tenant, UID and attached route scope", async () => {
	const name = "demo-firewall";
	const ref = { name, namespace: "demo", uid: "verified-uid", tenant: scope.tenantId };
	const lb = (name: string, spec: unknown) => ({ name, namespace: "demo", tenant: scope.tenantId, get_spec: spec });
	const { client } = mock(url => {
		if (url.pathname === `${configPath("demo", "app_firewalls")}/${name}`)
			return Response.json({
				metadata: { name, namespace: "demo" },
				system_metadata: { uid: "verified-uid", tenant: scope.tenantId },
				spec: {
					blocking: {},
					detection_settings: {
						stage_new_signatures: { staging_period: 14 },
						bot_protection_setting: { malicious_bot_action: "BLOCK" },
					},
				},
			});
		if (url.pathname === "/api/web/namespaces") return namespaceInventory("demo", "denied");
		if (url.pathname === configPath("demo", "http_loadbalancers"))
			return Response.json({
				items: [
					lb("root-match", { app_firewall: ref }),
					lb("wrong-namespace", { app_firewall: { ...ref, namespace: "shared" } }),
					lb("wrong-tenant", { app_firewall: { ...ref, tenant: "different" } }),
					lb("wrong-uid", { app_firewall: { ...ref, uid: "different" } }),
					lb("inline-match", { routes: [{ simple_route: { advanced_options: { app_firewall: ref } } }] }),
					lb("referenced-match", {
						routes: [
							{
								custom_route_object: {
									route_ref: { name: "configured-route", namespace: "shared", uid: "route-uid" },
								},
							},
						],
					}),
					lb("wrong-route-uid", {
						routes: [
							{
								custom_route_object: {
									route_ref: { name: "configured-route", namespace: "shared", uid: "other-uid" },
								},
							},
						],
					}),
				],
			});
		if (url.pathname === `${configPath("shared", "routes")}/configured-route`)
			return Response.json({
				metadata: { name: "configured-route", namespace: "shared" },
				system_metadata: { uid: "route-uid" },
				spec: { routes: [{ waf_type: { app_firewall: { app_firewall: [ref] } } }] },
			});
		expect(url.pathname).toBe(configPath("denied", "http_loadbalancers"));
		return new Response(null, { status: 403 });
	});
	const doc = await readInventoryResourceDocument(client, firewall, name, scope, new Map(), current, signal);
	expect(doc!.markdown).toContain("Blocking");
	expect(doc!.markdown).toContain("New signatures · 14 days");
	expect(doc!.markdown).toContain("Malicious bot action | BLOCK");
	expect(doc!.markdown).toContain("demo/root-match");
	expect(doc!.markdown).toContain("demo/inline-match · Route 1");
	expect(doc!.markdown).toContain("demo/referenced-match · Route 1 · shared/configured-route · rule 1");
	expect(doc!.markdown).toContain("coverage is partial");
	expect(doc!.markdown).not.toContain("wrong-");
});

it("rejects mismatched named profile objects and distinguishes denial and an empty result", async () => {
	const query = newConsoleInventoryQuery(policy, "demo");
	query.filters.exactName = "expected";
	for (const [status, body, message] of [
		[200, { metadata: { name: "wrong", namespace: "demo" }, spec: {} }, "mismatched named"],
		[200, { metadata: { name: "expected", namespace: "wrong" }, spec: {} }, "mismatched named"],
		[403, null, "denied"],
	] as const) {
		const { client } = mock(() => Response.json(body, { status }));
		await expect(readWaapProfileInventory(client, policy, query, scope, signal)).rejects.toThrow(message);
	}
	const { client } = mock(() => new Response(null, { status: 404 }));
	expect(await readWaapProfileInventory(client, policy, query, scope, signal)).toMatchObject({
		rows: [],
		incomplete: false,
	});
});

it("binds OpenAPI rows to their verified owner and deduplicates inherited shared files", async () => {
	const { client } = mock(url => {
		if (url.pathname === "/api/web/namespaces") return namespaceInventory("demo", "other", "shared");
		const namespace = url.pathname.split("/")[4]!;
		return Response.json({
			items: namespace === "demo" ? [swaggerFile("demo"), swaggerFile("shared")] : [swaggerFile("shared")],
		});
	});
	const query = newConsoleInventoryQuery(files);
	const result = await readInventoryAcrossNamespaces(
		client,
		(namespace, tenantId) => readOpenApiInventory(client, query, { ...scope, namespace, tenantId }, signal),
		current,
		signal,
	);
	expect(result.rowNamespaces).toEqual(["demo", "shared"]);
	expect(result.rowNames).toEqual([fixtureFile, fixtureFile]);
	expect(result.matched).toBe(2);
	expect(result.rows[1]).toEqual([fixtureFile, "shared", "2", "2026-12-21T00:00:00Z", "Latest description"]);
});

it("reads exact qualified metadata and matches only verified API Definition version references", async () => {
	const { client, requests } = mock(url => {
		if (url.pathname === swaggerPath("shared")) {
			expect(url.searchParams.get("name")).toBe(`shared/${fixtureFile}`);
			expect(url.searchParams.get("query_type")).toBe("EXACT_MATCH");
			return Response.json({ items: [swaggerFile("shared")] });
		}
		if (url.pathname === "/api/web/namespaces") return namespaceInventory("demo", "shared");
		if (url.pathname === configPath("shared", "api_definitions")) return Response.json({ items: null });
		expect(url.pathname).toBe(configPath("demo", "api_definitions"));
		const definition = (name: string, ...refs: string[]) => ({
			name,
			namespace: "demo",
			get_spec: { swagger_specs: refs },
		});
		return Response.json({
			items: [
				definition("exact", versionPath("shared", versions[0]!), origin + versionPath("shared", versions[1]!)),
				definition("other-version", versionPath("shared", "v3-26-12-22")),
				definition("other-namespace", versionPath("demo", versions[0]!)),
				definition("other-origin", `https://different.example${versionPath("shared", versions[0]!)}`),
				definition("encoded", versionPath("shared", versions[0]!).replace("pet-store", "%70et-store")),
			],
		});
	});
	const doc = await readInventoryResourceDocument(
		client,
		files,
		fixtureFile,
		{ ...scope, namespace: "shared" },
		new Map(),
		current,
		signal,
	);
	expect(doc!.markdown).toContain(`Latest version · ${versions[1]}`);
	expect(doc!.markdown).toContain(`demo/exact · ${versions.join(", ")}`);
	expect(doc!.markdown).not.toContain("other-");
	expect(doc!.markdown).not.toContain("demo/encoded");
	expect(doc!.markdown).not.toContain("/stored_objects/");
	expect(requests).toHaveLength(4);
});

it("drops malformed, mismatched and foreign OpenAPI metadata and honors cancellation", async () => {
	const wrong = swaggerFile("shared");
	wrong.versions[1]!.url = `https://different.example${versionPath("shared", versions[1]!)}`;
	const { client } = mock(() => Response.json({ items: [wrong, swaggerFile("foreign")] }));
	const query = newConsoleInventoryQuery(files, "demo");
	expect(await readOpenApiInventory(client, query, scope, signal)).toMatchObject({ rows: [], incomplete: true });
	const controller = new AbortController();
	const blocked = mock(() => {
		controller.abort();
		return Response.json({ items: [swaggerFile("shared")] });
	});
	await expect(readOpenApiInventory(blocked.client, query, scope, controller.signal)).rejects.toThrow();
});

it("opens both OpenAPI cells on the same painted row with the same verified owner", async () => {
	await initTheme();
	const query = newConsoleInventoryQuery(files, "demo");
	const { client } = mock(() => Response.json({ items: [swaggerFile("shared")] }));
	const results = await readOpenApiInventory(client, query, scope, signal);
	const card = new InventoryCardComponent({
		...results,
		query,
		version: 1,
		id: "test-files",
		scope: "bound-context",
		title: files.label,
		breadcrumbs: files.breadcrumbs,
		tenant: scope.tenant,
	});
	const opened: string[] = [];
	const viewport = new TranscriptViewport(
		() => "fixture",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: false, error: "fixture" }),
			requestRender() {},
			openResource: target => opened.push(`${target.namespace}/${target.name}`),
		},
	);
	viewport.addChild(card);
	viewport.paint(viewport.project(viewport.render(120), 30), 0, 120, 30);
	expect(card.resourceLinks).toHaveLength(2);
	expect(card.resourceLinks[0]!.row).toBe(card.resourceLinks[1]!.row);
	const versionLink = card.resourceLinks.find(link => link.column === "versionCount")!;
	viewport.routeMouse(
		parseSgrMouse(`\x1b[<35;${versionLink.start + 1};${versionLink.row + 1}M`)!,
		versionLink.row,
		versionLink.start,
	);
	const hovered = viewport.paint(viewport.project(viewport.render(120), 30), 0, 120, 30)[versionLink.row];
	expect(hovered).toContain(inventoryNameLinkStyle() + fixtureFile);
	expect(hovered).toContain(`${inventoryNameLinkStyle(true)}2`);
	for (const { row, start } of card.resourceLinks) {
		for (const suffix of ["M", "m"])
			viewport.routeMouse(parseSgrMouse(`\x1b[<0;${start + 1};${row + 1}${suffix}`)!, row, start);
	}
	expect(opened).toEqual(["shared/pet-store", "shared/pet-store"]);
	for (const id of ["name", "versionCount"]) {
		expect(viewport.focusLink()).toBeTrue();
		if (id === "versionCount") expect(viewport.handleLinkKey("\t")).toBeTrue();
		expect(viewport.handleLinkKey("\r")).toBeTrue();
	}
	expect(opened).toHaveLength(4);
});

const waapDetails = consoleInventoryRoutes().filter(
	({ reader }) =>
		reader?.kind === "openapi-files" ||
		(reader?.kind === "collection" &&
			(reader.path.endsWith("/app_firewalls") || reader.path.endsWith("/rate_limiter_policys"))),
);
const waapBindings = waapDetails.flatMap(route => route.reader!.modes.map(mode => [route.id, mode, route] as const));
it("covers all specialized WAAP resource report routes and access modes", () => {
	expect(waapDetails).toHaveLength(9);
	expect(waapBindings).toHaveLength(18);
});

const sidebarBindings = waapBindings.flatMap(binding => {
	const [id] = binding;
	const existing = [...binding, undefined] as const;
	return id === "route-477c9838643e1320bf3a" || id === WAAP_INVENTORY_ROUTES.files
		? [existing, [...binding, "shared"] as const]
		: [existing];
});

it.each(sidebarBindings)("grounds the WAAP Summary for %s in %s", async (_, mode, route, owner) => {
	const namespace = owner ?? (route.scope.kind === "fixed" ? route.scope.namespace : "demo");
	const active = { ...scope, namespace, secrets: ["private-summary-sentinel"] };
	const reader = route.reader!;
	if (reader.kind !== "collection" && reader.kind !== "openapi-files") throw new Error("Unexpected route");
	const openApi = reader.kind === "openapi-files";
	const rateLimiter = !openApi && reader.path.endsWith("/rate_limiter_policys");
	const name = openApi ? fixtureFile : "verified-waap-resource";
	const prefix = mode === "managed_support" ? "/managed_tenant/synthetic" : "";
	const base = origin + prefix;
	const collection = reader.path.replace("{namespace}", namespace);
	let denied = false;
	let providerFails = false;
	const calls: URL[] = [];
	const client = new XCSHApiClient({
		apiUrl: base,
		apiToken: active.secrets[0]!,
		...(prefix && { delegatedTenant: { tenantId: active.tenantId, routeName: active.tenant } }),
		fetch: async (input, init) => {
			const url = new URL(String(input));
			expect(url.origin).toBe(origin);
			expect(url.pathname.startsWith(`${prefix}/api/`)).toBeTrue();
			expect(init?.method).toBe("GET");
			expect(init?.body).toBeUndefined();
			calls.push(url);
			const path = url.pathname.slice(prefix.length);
			if (path === (openApi ? collection : `${collection}/${name}`)) {
				if (denied) return new Response(null, { status: 403 });
				if (openApi) return Response.json({ items: [swaggerFile(namespace)] });
				return Response.json({
					metadata: { name, namespace },
					system_metadata: { tenant: active.tenantId, uid: "verified-waap-uid" },
					spec: rateLimiter
						? {
								server_name: "private-match.example.com",
								rules: [{ metadata: { name: "restricted-rule" }, spec: { bypass_rate_limiter: {} } }],
							}
						: { blocking: {}, secrets: active.secrets },
				});
			}
			if (path === "/api/web/namespaces") return namespaceInventory(namespace);
			if (path === configPath(namespace, openApi ? "api_definitions" : "http_loadbalancers"))
				return new Response(null, { status: 403 });
			throw new Error("Unexpected lookup");
		},
	});
	const open = () =>
		readInventoryResourceDocument(client, route, name, active, new Map(), current, signal, {
			console: { base, namespace, mode },
			collectionNamespace: owner && openApi ? "demo" : namespace,
			analyze: async analysis => {
				if (providerFails) throw new Error("Unavailable fixture utility provider");
				const input = JSON.stringify(analysis.prepare());
				expect(input).not.toContain(active.secrets[0]);
				expect(input).not.toContain("private-match.example.com");
				expect(input).not.toContain("restricted-rule");
				expect(input).not.toContain(fixtureFile);
				expect(input).not.toContain(origin);
				expect(analysis.render('{"order":["unverified"]}')).toBe(analysis.fallback?.());
				return analysis.render(
					openApi
						? '{"order":["versions","latest"]}'
						: rateLimiter
							? '{"order":["rules","match"]}'
							: '{"order":["enforcement","usage"]}',
				);
			},
		});
	const doc = await open();
	expect(doc?.markdown).toContain(`${namespace}/${name}`);
	expect(doc?.markdown).not.toContain(active.secrets[0]);
	if (openApi && owner) {
		const collectionUrl = `${base}/web/workspaces/web-app-and-api-protection/namespaces/demo/manage/files/openapi`;
		expect(doc?.markdown).toContain(`[shared/${name}](<${collectionUrl}>)`);
		expect([...(doc?.consoleLinks ?? [])]).toEqual([collectionUrl]);
	}
	if (!openApi && !rateLimiter && namespace === "shared") {
		const collectionUrl = `${base}/web/workspaces/shared-configuration/security/app_firewall`;
		expect(doc?.markdown).toContain(`[shared/${name}](<${collectionUrl}>)`);
		expect([...(doc?.consoleLinks ?? [])]).toEqual([collectionUrl]);
	}
	expect(calls[0]?.pathname).toBe(prefix + (openApi ? collection : `${collection}/${name}`));
	const summary = await doc?.analyze?.(signal);
	expect(summary).toContain(
		openApi
			? "XC verified 2 file versions."
			: rateLimiter
				? "XC reported 1 ordered rule entry."
				: "Configured enforcement mode is blocking.",
	);
	expect(summary).toContain(
		rateLimiter ? "Reverse usage coverage is unavailable" : "Relationship coverage is partial",
	);
	providerFails = true;
	const fallback = await doc?.analyze?.(signal);
	expect(fallback).toContain(
		openApi
			? "XC verified 2 file versions."
			: rateLimiter
				? "XC reported 1 ordered rule entry."
				: "Configured enforcement mode is blocking.",
	);
	await expect(doc!.analyze!(AbortSignal.abort())).rejects.toThrow();
	denied = true;
	await expect(open()).rejects.toThrow("denied");
});
