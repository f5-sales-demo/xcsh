import { expect, it } from "bun:test";
import { parseSgrMouse } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import {
	InventoryCardComponent,
	inventoryDetails,
	inventoryNameLinkStyle,
} from "../src/modes/components/inventory-card";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { consoleLinkForeground, getSymbolTheme, initTheme, theme } from "../src/modes/theme/theme";
import {
	consoleInventoryLink,
	consoleInventoryNamespaceLink,
	consoleInventoryRoute,
	consoleInventoryRoutes,
	inventoryBreadcrumbs,
	inventoryCollectionPath,
	newConsoleInventoryQuery,
	readConsoleCollection,
	resolveInventoryScope,
	searchInventoryRoutes,
} from "../src/services/console-inventory";
import { consoleInventoryIntent } from "../src/services/console-inventory-intent";
import { readConsoleInventoryRoute, readInventoryAcrossNamespaces } from "../src/services/console-inventory-read";
import { captureNextContextExecution } from "../src/services/context-execution";
import { HEALTH_CHECK_DEFAULT_ROUTE } from "../src/services/health-check-inventory";
import { inventoryReportText } from "../src/services/inventory-analysis";
import { readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { XCSHApiClient } from "../src/services/xcsh-api-client";
import { iamCollections, iamListPath } from "../src/services/xcsh-iam-paths";

const signal = new AbortController().signal;
const routes = consoleInventoryRoutes();
const origin = routes.find(
	route => route.label === "Origin Pools" && route.workspace === "web-app-and-api-protection",
)!;

it("discovers every standalone Console list by its canonical route ID", () => {
	expect(routes).toHaveLength(330);
	expect(new Set(routes.map(route => route.id)).size).toBe(330);
	for (const route of routes) {
		expect(searchInventoryRoutes(route.id).map(result => result.id)).toEqual([route.id]);
		expect(route.breadcrumbs.at(-1)).toBe(route.label);
		expect(route.reader || route.unavailable).toBeTruthy();
	}
});

it("resolves grounded Origin Pools requests and defaults to WAAP", () => {
	const request = consoleInventoryIntent("Show origin pools in namespace demo");
	expect(request).toMatchObject({
		kind: "origin-pool",
		query: { routeId: origin.id, namespace: "demo", namespaceScope: "explicit" },
	});
	const scoped = consoleInventoryIntent("Show origin pools in Web App & API Protection in namespace demo");
	expect(scoped).toMatchObject({
		kind: "origin-pool",
		query: { routeId: origin.id, namespace: "demo", namespaceScope: "explicit" },
	});
	expect(consoleInventoryIntent("Delete origin pools in namespace demo")).toBeUndefined();
	expect(consoleInventoryIntent("Explain how to list origin pools")).toBeUndefined();
});

it("routes the opening Origin Pools prompts to the selected namespace and tenant inventory", () => {
	expect(consoleInventoryIntent("Show me the origin pools in this namespace")).toMatchObject({
		kind: "origin-pool",
		query: { routeId: origin.id, namespaceScope: "selected" },
	});
	expect(consoleInventoryIntent("Show me me all the origin pools")).toMatchObject({
		kind: "origin-pool",
		query: { routeId: origin.id, namespaceScope: "all" },
	});
});

it.each(["name", "the name"])("reads Origin Pool and polite Health Check filters with %s", subject => {
	expect(consoleInventoryIntent(`Show origin pools where ${subject} contains sample in namespace demo`)).toMatchObject(
		{
			kind: "origin-pool",
			query: { namespace: "demo", namespaceScope: "explicit", filters: { name: "sample" } },
		},
	);
	expect(
		consoleInventoryIntent(`Could you retrieve health checks where ${subject} contains ready in namespace demo?`),
	).toMatchObject({
		kind: "query",
		query: { namespace: "demo", namespaceScope: "explicit", filters: { name: "ready" } },
	});
});

it("routes Health Checks lists, named reads and filters through the same inventory entry points", () => {
	expect(consoleInventoryIntent("Show health checks")).toMatchObject({
		kind: "list",
		routeId: HEALTH_CHECK_DEFAULT_ROUTE,
		namespaceScope: "selected",
	});
	expect(consoleInventoryIntent("Show all health checks across all namespaces")).toMatchObject({
		kind: "list",
		routeId: HEALTH_CHECK_DEFAULT_ROUTE,
		namespaceScope: "all",
	});
	expect(consoleInventoryIntent("Show health check ready in namespace demo")).toMatchObject({
		kind: "query",
		query: { routeId: HEALTH_CHECK_DEFAULT_ROUTE, namespace: "demo", filters: { exactName: "ready" } },
	});
	expect(
		consoleInventoryIntent(`/inventory --route ${HEALTH_CHECK_DEFAULT_ROUTE} --namespace demo --filter name=ready`),
	).toMatchObject({ kind: "query", query: { filters: { name: "ready" } } });
	expect(consoleInventoryIntent("Delete health check ready")).toBeUndefined();
});

it.each(["show me the health checks in the namespace", "Show all health checks in the namespace?"])(
	"uses the inventory namespace for %s",
	question => {
		const intent = consoleInventoryIntent(question);
		expect(intent).toMatchObject({
			kind: "list",
			routeId: HEALTH_CHECK_DEFAULT_ROUTE,
			namespaceScope: "selected",
		});
		if (intent?.kind !== "list") throw new Error("Expected the Health Checks list.");
		const route = consoleInventoryRoute(intent.routeId)!;
		expect(resolveInventoryScope(route, intent.namespace, "demo")).toEqual({ namespace: "demo" });
		expect(resolveInventoryScope(route, intent.namespace)).toEqual({
			error: "Select an XC namespace or specify one for this destination.",
		});
	},
);

it("preserves named and conflicting Health Checks namespace scopes", () => {
	expect(consoleInventoryIntent("Show all health checks in the namespace demo")).toMatchObject({
		kind: "list",
		routeId: HEALTH_CHECK_DEFAULT_ROUTE,
		namespaceScope: "explicit",
		namespace: "demo",
	});
	for (const scope of ["across all namespaces", "in namespace demo"]) {
		expect(consoleInventoryIntent(`Show health checks ${scope} in the namespace`)).toEqual({
			kind: "clarify",
			message: "Choose one namespace or request all namespaces.",
		});
	}
});

it("classifies Health Check Local Status with the requested name, site, and namespace", () => {
	const expected = {
		kind: "query",
		query: {
			routeId: HEALTH_CHECK_DEFAULT_ROUTE,
			namespace: "demo",
			filters: { exactName: "ready" },
			healthCheckSite: "example-edge",
		},
	};
	expect(
		consoleInventoryIntent("Show Local Status for health check ready in namespace demo at site example-edge"),
	).toMatchObject(expected);
	expect(
		consoleInventoryIntent("What is the health check ready local status in namespace demo on example-edge?"),
	).toMatchObject(expected);
	expect(consoleInventoryIntent("Show Local Status for health check ready in namespace demo")).toMatchObject({
		kind: "clarify",
	});
	expect(
		consoleInventoryIntent("Show Local Status for health check ready across all namespaces at site example-edge"),
	).toMatchObject({ kind: "clarify" });
	expect(consoleInventoryIntent("Delete local status for health check ready at site example-edge")).toBeUndefined();
});

it("reads one verified site and groups Local Status conditions separately from probe configuration", async () => {
	const route = consoleInventoryRoute(HEALTH_CHECK_DEFAULT_ROUTE)!;
	const scope = { namespace: "demo", tenant: "example-corp" };
	const calls: string[] = [];
	const client = new XCSHApiClient({
		apiUrl: "https://example-corp.console.ves.volterra.io",
		apiToken: "fixture-token",
		fetch: async (input, init) => {
			expect(init?.method).toBe("GET");
			const url = new URL(String(input));
			calls.push(url.pathname + url.search);
			if (url.pathname.endsWith("/sites"))
				return Response.json({
					items: [
						{
							name: "example-edge",
							namespace: "system",
							tenant: "ves-io",
							get_spec: { site_type: "REGIONAL_EDGE" },
						},
						{
							name: "foreign-edge",
							namespace: "system",
							tenant: "other",
							get_spec: { site_type: "REGIONAL_EDGE" },
						},
					],
				});
			if (url.pathname.endsWith("/status_at_site"))
				return Response.json({
					error: { code: "EOK" },
					conditions: [
						{ type: "Validation", status: "Success", hostname: "example-host-a" },
						{ type: "Validation", status: "Success", hostname: "example-host-b" },
						{
							type: "Operational",
							status: "Incomplete",
							reason: "VER is not master",
							last_update_time: "2026-10-30T02:33:14Z",
						},
					],
				});
			return Response.json({
				metadata: { name: "ready", namespace: "demo" },
				spec: {
					http_health_check: {
						path: "/ready",
						host_header: "example.com",
						use_http2: true,
						headers: { Authorization: "private-header-value" },
						expected_response: "fixture-payload",
					},
				},
			});
		},
	});
	const doc = await readInventoryResourceDocument(client, route, "ready", scope, new Map(), () => {}, signal, {
		site: "example-edge",
		title: "Web App & API Protection › demo › Manage › Load Balancers › Health Checks",
	});
	expect(doc?.markdown).toStartWith("## Web App & API Protection › demo › Manage › Load Balancers › Health Checks");
	expect(doc?.markdown).toContain("| Host header | example.com |");
	expect(doc?.markdown).toContain("| HTTP/2 | Enabled |");
	expect(doc?.markdown).toContain("| Request headers added | 1 |");
	expect(doc?.markdown).toContain("| Expected response payload | Configured |");
	expect(doc?.markdown).not.toMatch(/private-header-value|fixture-payload|example-host/);
	expect(doc?.markdown).toContain("### Local Status · example-edge");
	expect(doc?.markdown).toContain("| Operational | Incomplete · VER is not master | 1 |");
	expect(doc?.markdown).toContain("| Validation | Success | 2 |");
	expect(doc?.markdown).toContain("Latest update · 2026-10-30T02:33:14.000Z");
	expect(calls).toEqual([
		"/api/config/namespaces/demo/healthchecks/ready",
		"/api/config/namespaces/system/sites?report_fields=get_spec.site_type",
		"/api/data/namespaces/demo/healthcheck/ready/status_at_site?site=example-edge&site_type=REGIONAL_EDGE",
	]);
	const unknown = await readInventoryResourceDocument(client, route, "ready", scope, new Map(), () => {}, signal, {
		site: "foreign-edge",
	});
	expect(unknown?.markdown).toContain("XC could not verify this site");
	expect(calls.filter(path => path.includes("status_at_site"))).toHaveLength(1);
});

it("renders configured dependencies and retains probe evidence from generated objects", async () => {
	const route = consoleInventoryRoute(HEALTH_CHECK_DEFAULT_ROUTE)!;
	const namespace = "demo";
	const tenant = "example-corp";
	const calls: string[] = [];
	const ref = (kind: string, name: string, uid?: string) => ({ kind, name, namespace, tenant, uid });
	const row = (name: string, get_spec: object, uid?: string) => ({ name, namespace, tenant, get_spec, uid });
	const routeToCluster = (uid: string) => ({
		routes: [{ route_destination: { destinations: [{ cluster: [ref("cluster", "cluster-a", uid)] }] } }],
	});
	const owner = { kind: "origin_pool", name: "pool-a", namespace, uid: "pool-a-uid" };
	const check = (name: string) => ({ kind: "healthcheck", name, namespace, tenant });
	const endpoint = (name: string) => ({ kind: "endpoint", name, namespace, tenant });
	const report = (site: string, state: string, name = "ready") => ({
		ver_status: [
			{
				site,
				health_check_details: [
					{
						health_check: check(name),
						health_status: state,
						health_status_failure_reason: "health_check_time_out",
						health_status_failure_details: "Health check timed out",
					},
				],
			},
		],
	});
	const client = new XCSHApiClient({
		apiUrl: "https://example-corp.console.ves.volterra.io",
		apiToken: "fixture-token",
		fetch: async input => {
			const request = new URL(String(input));
			const source = request.pathname.split("/")[4];
			calls.push(request.pathname + request.search);
			switch (request.pathname.split("/").at(-1)) {
				case "namespaces":
					return Response.json({
						items: [
							{ name: namespace, tenant },
							{ name: "other-app", tenant },
						],
					});
				case "origin_pools":
					return Response.json({
						items:
							source === namespace
								? [
										row("pool-a", { healthcheck: [check("ready")] }, "pool-a-uid"),
										{
											name: "unrelated-pool",
											namespace,
											tenant,
											get_spec: { healthcheck: [check("other")] },
										},
									]
								: [
										{
											name: "cross-app-pool",
											namespace: source,
											tenant,
											get_spec: { healthcheck: [check("ready")] },
										},
										{
											name: "same-name-unrelated",
											namespace: source,
											tenant,
											get_spec: { healthcheck: [{ name: "ready" }] },
										},
									],
					});
				case "http_loadbalancers":
					return Response.json({
						items:
							source === namespace
								? [
										row("frontend", {
											default_pool_list: {
												pools: [
													{
														pool: ref("origin_pool", "pool-a"),
														endpoint_subsets: { tier: "blue", region: "west" },
													},
													{
														pool: ref("origin_pool", "pool-a"),
														endpoint_subsets: { region: "west", tier: "blue" },
													},
													{
														pool: ref("origin_pool", "unrelated-pool"),
														endpoint_subsets: { region: "unrelated" },
													},
												],
											},
											active_service_policies: {
												policies: [ref("service_policy", "edge-policy", "policy-uid")],
											},
										}),
										row("custom-frontend", {
											routes: [
												{ custom_route_object: { route_ref: ref("route", "deployed-route", "route-uid") } },
											],
										}),
										row("route-owner", { https: {}, service_policies_from_namespace: {} }, "owner-uid"),
										row("host-owner", { https: {} }, "host-owner-uid"),
										row("stale-route-owner", { https: {} }, "new-owner-uid"),
									]
								: [
										{
											...row("wrong-namespace-lb", { default_route_pools: [{ pool: { name: "pool-a" } }] }),
											namespace: source,
										},
									],
					});
				case "tcp_loadbalancers":
					return Response.json({
						items:
							source === namespace
								? [
										row("tcp-frontend", {
											origin_pools_weights: [
												{
													cluster: ref("cluster", "cluster-a", "cluster-a-uid"),
													endpoint_subsets: { tier: "green" },
												},
											],
										}),
										row("unrelated-tcp", { origin_pools_weights: [{ pool: ref("cluster", "pool-a") }] }),
									]
								: [],
					});
				case "routes":
					return Response.json({
						items:
							source === namespace
								? [
										{
											...row("deployed-route", routeToCluster("cluster-a-uid"), "route-uid"),
											owner_view: ref("http_loadbalancer", "route-owner", "owner-uid"),
										},
										{
											...row("ves-io-configured-route", routeToCluster("cluster-a-uid")),
											owner_view: null,
										},
										row("unverified-owner-route", routeToCluster("cluster-a-uid")),
										{
											...row("stale-linked-route", routeToCluster("old-cluster-uid")),
											owner_view: ref("http_loadbalancer", "stale-route-owner", "old-owner-uid"),
										},
									]
								: [],
					});
				case "virtual_hosts":
					return Response.json({
						items:
							source === namespace
								? [
										{
											...row("deployed-host", { routes: [ref("route", "deployed-route", "route-uid")] }),
											system_metadata: {
												owner_view: ref("http_loadbalancer", "host-owner", "host-owner-uid"),
											},
										},
										{
											...row("application-host", { routes: [ref("route", "deployed-route", "route-uid")] }),
											system_metadata: { owner_view: null },
										},
										row("stale-host", { routes: [ref("route", "deployed-route", "old-route-uid")] }),
									]
								: [],
					});
				case "active_service_policies":
					return Response.json({ service_policies: [ref("service_policy", "edge-policy", "policy-uid")] });
				case "edge-policy":
					return Response.json({
						metadata: { name: "edge-policy", namespace },
						system_metadata: { tenant, uid: "policy-uid" },
						spec: {},
					});
				case "ready":
					return Response.json({
						metadata: { name: "ready", namespace },
						system_metadata: { tenant },
						spec: { http_health_check: { path: "/ready" }, timeout: 3 },
						status: [],
						referring_objects: [],
					});
				case "clusters":
					if (source !== namespace) return Response.json({ items: [] });
					return Response.json({
						items: [
							{
								name: "cluster-a",
								uid: "cluster-a-uid",
								namespace,
								tenant,
								owner_view: owner,
								get_spec: { health_checks: [check("ready")], endpoints: [endpoint("endpoint-a")] },
							},
							{
								name: "cluster-b",
								namespace,
								tenant,
								owner_view: owner,
								get_spec: { health_checks: [check("ready")], endpoints: [endpoint("endpoint-b")] },
							},
							{
								name: "unrelated",
								namespace,
								tenant,
								get_spec: { health_checks: [check("other")], endpoints: [endpoint("unrelated")] },
							},
							{
								name: "catalog-shared-cluster",
								namespace: "shared",
								tenant,
								get_spec: { health_checks: [check("ready")], endpoints: [endpoint("unrelated")] },
							},
						],
					});
				case "sites":
					return Response.json({
						items: ["example-edge-a", "example-edge-b", "unrelated-edge"].map(name => ({
							name,
							namespace: "system",
							tenant: "ves-io",
							get_spec: { site_type: "REGIONAL_EDGE" },
						})),
					});
				case "status_at_site": {
					const site = request.searchParams.get("site");
					expect(request.searchParams.get("site_type")).toBe("REGIONAL_EDGE");
					expect(site === "example-edge-a" || site === "example-edge-b").toBe(true);
					return Response.json({
						conditions: [
							{
								type: "Operational",
								status: "Installed",
								last_update_time: site === "example-edge-a" ? "2026-10-30T02:33:14Z" : "2026-10-30T03:33:14Z",
							},
							{ type: "Operational", status: "Installed" },
							...(site === "example-edge-a"
								? [{ type: "Operational", status: "Incomplete", reason: "VER is not master" }]
								: []),
						],
					});
				}
				case "endpoint-a":
				case "endpoint-b":
					return Response.json({
						metadata: { name: request.pathname.split("/").at(-1), namespace },
						system_metadata: { tenant, owner_view: owner },
						spec: {},
						status: [
							report("example-edge-a", "UNHEALTHY"),
							report("example-edge-b", "HEALTHY"),
							report("unverified-edge", "HEALTHY"),
							report("unrelated-edge", "UNHEALTHY", "other"),
						],
					});
				default:
					throw new Error("Unexpected request");
			}
		},
	});
	let analysisEvidence: unknown;
	const doc = await readInventoryResourceDocument(
		client,
		route,
		"ready",
		{ namespace, tenant },
		new Map(),
		() => {},
		signal,
		{
			siteSummary: true,
			console: { mode: "direct", base: "https://example-corp.console.ves.volterra.io" },
			analyze: async analysis => {
				const input = analysis.prepare().messages[0];
				expect(analysis.resourceLabel).toBe("Health Check");
				expect(input?.role).toBe("user");
				if (input?.role !== "user" || typeof input.content !== "string") throw new Error("Expected user input");
				const { report, evidence } = JSON.parse(input.content);
				expect(report).toBe(inventoryReportText(doc?.markdown ?? ""));
				const { probeResultText, usedByText, localStatusText, ...structured } = evidence;
				expect([probeResultText, usedByText, localStatusText].every(Boolean)).toBeTrue();
				analysisEvidence = structured;
				return "Fixture summary";
			},
		},
	);
	expect(await doc?.analyze?.(signal)).toBe("Fixture summary");
	expect(analysisEvidence).toEqual({
		dependencies: {
			resourceCounts: {
				"Origin Pools": 2,
				"HTTP Load Balancers": 4,
				"TCP Load Balancers": 1,
				"Service Policies": 1,
				Routes: 1,
				"Virtual Hosts": 1,
			},
			policyAttachments: [
				{ loadBalancer: "frontend", policy: "edge-policy", attachment: "selected" },
				{ loadBalancer: "route-owner", policy: "edge-policy", attachment: "inherited" },
			],
			subsetSelections: [
				{ loadBalancer: "frontend", pool: "pool-a", labels: ["region=west", "tier=blue"] },
				{ loadBalancer: "tcp-frontend", pool: "pool-a", labels: ["tier=green"] },
			],
		},
		probeReports: {
			siteCounts: { failing: 1, passing: 2 },
			failureReasons: ["Health check timed out"],
		},
		probeSettings: { Probe: "HTTP GET /ready", "Response timeout": "3 s" },
		localStatusSites: {
			reportingSites: 3,
			checkedSites: 2,
			unavailableSites: 1,
			conditionSiteCounts: [
				{ condition: "Operational", result: "Incomplete · VER is not master", sites: 1 },
				{ condition: "Operational", result: "Installed", sites: 2 },
			],
		},
	});
	expect(doc?.markdown).toStartWith("## [demo/ready]");
	expect(doc?.markdown).toContain("### Used by");
	expect(doc?.markdown).toContain("[pool-a](<https://example-corp.console.ves.volterra.io/");
	expect(doc?.markdown).toContain("[other-app/cross-app-pool](<https://example-corp.console.ves.volterra.io/");
	expect(doc?.markdown).toContain("| HTTP Load Balancers |");
	expect(doc?.markdown).toContain("[frontend](<https://example-corp.console.ves.volterra.io/");
	expect(doc?.markdown).toContain("[route-owner](<https://example-corp.console.ves.volterra.io/");
	expect(doc?.markdown).toContain("[host-owner](<https://example-corp.console.ves.volterra.io/");
	expect(doc?.markdown).toContain("[custom-frontend](<https://example-corp.console.ves.volterra.io/");
	expect(doc?.markdown).toContain("tcp-frontend");
	expect(doc?.markdown).toContain("| Routes | ves-io-configured-route |");
	expect(doc?.markdown).toContain("| Virtual Hosts | application-host |");
	expect(inventoryReportText(doc?.markdown ?? "")).toContain("| Service Policies | edge-policy |");
	expect(doc?.markdown).toContain("| Origin Server Subsets |");
	expect(doc?.markdown?.match(/region=west, tier=blue/g)).toHaveLength(1);
	expect(doc?.markdown?.match(/tier=green/g)).toHaveLength(1);
	expect(doc?.markdown).not.toMatch(
		/cluster-a|cluster-b|deployed-route|deployed-host|unverified-owner-route|region=unrelated/,
	);
	expect(doc?.markdown).not.toMatch(
		/catalog-shared-cluster|unrelated-pool|same-name-unrelated|wrong-namespace-lb|unrelated-tcp|stale-linked-route|stale-route-owner|stale-host|Partial resource coverage/,
	);
	expect(doc?.markdown).toContain("1 failing · 2 passing");
	expect(doc?.markdown).toContain("### Local Status");
	expect(doc?.markdown).toContain("Checked 2 of 3 reporting sites");
	expect(doc?.markdown).toContain("Unavailable at unverified-edge");
	expect(doc?.markdown).toContain("| Operational | Incomplete · VER is not master | example-edge-a | 1 |");
	expect(doc?.markdown).toContain("| Operational | Installed | 2 | 2 |");
	expect(doc?.markdown).toContain("Latest update · 2026-10-30T03:33:14.000Z");
	expect(doc?.markdown).toContain("### Local Status by site");
	expect(doc?.markdown).toContain("| Sites | Incomplete | Latest update |");
	expect(doc?.markdown).toContain("| example-edge-a | 1 | 2026-10-30T02:33:14.000Z |");
	expect(doc?.markdown).toContain("| example-edge-b | 0 | 2026-10-30T03:33:14.000Z |");
	expect(doc?.markdown).toContain("| Failing | **Health check timed out** · example-edge-a |");
	expect(doc?.markdown).toContain("| Passing | example-edge-b, unverified-edge |");
	expect(doc?.markdown.match(/Health check timed out/g)).toHaveLength(1);
	expect(doc?.markdown).not.toMatch(/unrelated-edge|health_check_time_out|Partial coverage/);
	expect(calls.sort()).toEqual(
		[
			"/api/web/namespaces",
			"/api/config/namespaces/demo/healthchecks/ready",
			"/api/config/namespaces/demo/origin_pools?report_fields=get_spec",
			"/api/config/namespaces/demo/clusters?report_fields=get_spec",
			"/api/config/namespaces/other-app/origin_pools?report_fields=get_spec",
			"/api/config/namespaces/other-app/clusters?report_fields=get_spec",
			"/api/config/namespaces/demo/http_loadbalancers?report_fields=get_spec&report_fields=system_metadata",
			"/api/config/namespaces/other-app/http_loadbalancers?report_fields=get_spec&report_fields=system_metadata",
			"/api/config/namespaces/demo/tcp_loadbalancers?report_fields=system_metadata&report_fields=get_spec",
			"/api/config/namespaces/other-app/tcp_loadbalancers?report_fields=system_metadata&report_fields=get_spec",
			"/api/config/namespaces/demo/routes?report_fields=system_metadata&report_fields=get_spec",
			"/api/config/namespaces/other-app/routes?report_fields=system_metadata&report_fields=get_spec",
			"/api/config/namespaces/demo/virtual_hosts?report_fields=system_metadata&report_fields=get_spec",
			"/api/config/namespaces/other-app/virtual_hosts?report_fields=system_metadata&report_fields=get_spec",
			"/api/config/namespaces/demo/active_service_policies",
			"/api/config/namespaces/demo/service_policys/edge-policy",
			"/api/config/namespaces/demo/endpoints/endpoint-a",
			"/api/config/namespaces/demo/endpoints/endpoint-b",
			"/api/config/namespaces/system/sites?report_fields=get_spec.site_type",
			"/api/data/namespaces/demo/healthcheck/ready/status_at_site?site=example-edge-a&site_type=REGIONAL_EDGE",
			"/api/data/namespaces/demo/healthcheck/ready/status_at_site?site=example-edge-b&site_type=REGIONAL_EDGE",
		].sort(),
	);
});

it("projects Health Checks and shows only additional, verified settings in the sidebar", async () => {
	const route = consoleInventoryRoute(HEALTH_CHECK_DEFAULT_ROUTE)!;
	const scope = { namespace: "demo", tenant: "example-corp", secrets: ["private-value"] };
	const response = {
		metadata: { name: "ready", namespace: "demo" },
		system_metadata: { tenant: scope.tenant },
		spec: {
			http_health_check: { path: "/ready?key=private-value", expected_status_codes: ["200"] },
			timeout: 3,
			interval: 15,
			healthy_threshold: 2,
			jitter_percent: 0,
		},
	};
	const seen: string[] = [];
	let selected = response;
	const client = new XCSHApiClient({
		apiUrl: "https://example-corp.console.ves.volterra.io",
		apiToken: "fixture-token",
		fetch: async (input, options) => {
			expect(options?.method).toBe("GET");
			const url = new URL(String(input));
			seen.push(url.pathname + url.search);
			if (url.pathname.endsWith("/ready")) return Response.json(selected);
			return Response.json({
				items: [
					{ name: "ready", namespace: "demo", description: "Ready", get_spec: response.spec },
					{
						name: "socket",
						namespace: "demo",
						get_spec: { tcp_health_check: {}, timeout: 5, interval: 20, jitter_percent: 10 },
					},
				],
			});
		},
	});
	const settings = await Settings.init({ inMemory: true });
	await initTheme(false, "unicode");
	const execution = captureNextContextExecution(settings);
	const query = newConsoleInventoryQuery(route, scope.namespace);
	const result = await readConsoleInventoryRoute(route, query, client, scope, settings, execution, signal);
	expect(result.rows).toEqual([
		["ready", "HTTP", "15 s", "3 s", null, "Ready"],
		["socket", "TCP", "20 s", "5 s", "10%", null],
	]);
	const card = new InventoryCardComponent({
		version: 1,
		id: "checks",
		scope: "fixture-scope",
		tenant: scope.tenant,
		query,
		title: route.label,
		breadcrumbs: route.breadcrumbs,
		...result,
	});
	expect(Bun.stripANSI(card.render(110).join("\n"))).not.toContain("Description");
	expect(card.resourceLinks[0]?.target.resourceType).toContain("/healthchecks");
	expect(seen).toEqual(["/api/config/namespaces/demo/healthchecks?report_fields=get_spec"]);
	const named = await readConsoleInventoryRoute(
		route,
		{ ...query, filters: { exactName: "ready" } },
		client,
		scope,
		settings,
		execution,
		signal,
	);
	expect(named.rows).toHaveLength(1);
	expect(seen.at(-1)).toBe("/api/config/namespaces/demo/healthchecks/ready");
	const row = new Map(query.columns.map((id, index) => [id, result.rows[0]![index] ?? null]));
	const console = { base: "https://example-corp.console.ves.volterra.io", mode: "direct" } as const;
	const doc = await readInventoryResourceDocument(client, route, "ready", scope, row, () => {}, signal, { console });
	expect(doc?.markdown).toContain("| Probe | HTTP GET /ready |");
	expect(doc?.markdown).toContain("| Healthy threshold | 2 |");
	expect(doc?.markdown).not.toMatch(/private-value|15 s|3 s|Jitter/);
	expect([...doc!.consoleLinks!][0]).toContain("mode=view;name=ready;namespace=demo;objectType=healthcheck");
	expect(doc?.markdown).toStartWith(`## [demo/ready](<${[...doc!.consoleLinks!][0]}>)`);
	expect(doc?.markdown).not.toContain("Open in Console");
	selected = { ...response, metadata: { name: "other", namespace: "demo" } };
	await expect(
		readInventoryResourceDocument(client, route, "ready", scope, row, () => {}, signal, { console }),
	).rejects.toThrow("mismatched named inventory object");
});

it("classifies selected, explicit, and all-namespace reads", () => {
	const request = (suffix: string, quantifier = "") =>
		consoleInventoryIntent(`Show ${quantifier}origin pools in Web App & API Protection${suffix}`);
	expect(request("")).toMatchObject({ kind: "origin-pool", query: { namespaceScope: "selected" } });
	for (const suffix of [" in the selected namespace", " in the namespace"]) {
		expect(request(suffix, "all ")).toMatchObject({
			kind: "origin-pool",
			query: { namespaceScope: "selected" },
		});
	}
	expect(request(" in namespace demo", "all ")).toMatchObject({
		kind: "origin-pool",
		query: { namespaceScope: "explicit", namespace: "demo" },
	});
	expect(request("", "all ")).toMatchObject({ kind: "origin-pool", query: { namespaceScope: "all" } });
	expect(request(" across all namespaces")).toMatchObject({ kind: "origin-pool", query: { namespaceScope: "all" } });
	expect(request(" in namespace demo across all namespaces")).toMatchObject({ kind: "clarify" });
});

it("exercises the projected collection contract for each registered route and access mode", async () => {
	let tested = 0;
	for (const route of routes) {
		if (route.reader?.kind !== "collection" || route.reader.arrayField) continue;
		for (const mode of route.reader.modes) {
			const scope = resolveInventoryScope(route, undefined, "demo");
			if ("error" in scope) throw new Error(scope.error);
			const path = inventoryCollectionPath(route.id, scope.namespace, mode);
			expect(path).toMatch(/^\/api\//);
			const query = newConsoleInventoryQuery(route, scope.namespace);
			const rows = await readConsoleCollection(
				{ status: 200, body: { items: [{ name: "second" }, { name: "first" }] } },
				query,
				{ tenant: "example-corp", namespace: scope.namespace },
				signal,
			);
			expect(rows.rows.map(row => row[0])).toEqual(["first", "second"]);
			tested++;
		}
	}
	expect(tested).toBeGreaterThan(215);
});

it("keeps shared collections distinct and applies fixed and tenant scope bindings", () => {
	const matches = routes.filter(route => route.label === "Origin Pools");
	expect(matches.map(route => route.workspace).sort()).toEqual([
		"distributed-apps",
		"multi-cloud-app-connect",
		"web-app-and-api-protection",
	]);
	expect(new Set(matches.map(route => inventoryCollectionPath(route.id, "demo", "direct"))).size).toBe(1);
	const fixed = routes.find(route => route.label === "HTTP Load Balancers" && route.scope.kind === "fixed")!;
	expect(resolveInventoryScope(fixed, undefined, "demo")).toEqual({ namespace: "default" });
	expect(resolveInventoryScope(fixed, "demo", "default")).toHaveProperty("error");
	const tenant = routes.find(route => route.reader?.kind === "iam")!;
	expect(resolveInventoryScope(tenant, undefined, "demo")).toEqual({ namespace: "" });
	expect(resolveInventoryScope(tenant, "demo")).toHaveProperty("error");
	expect(() => inventoryCollectionPath(origin.id, "../system", "direct")).toThrow();
});

it("distinguishes empty, denied and malformed collections and marks partial data", () => {
	const query = newConsoleInventoryQuery(origin, "demo");
	const scope = { namespace: "demo", tenantId: "example-expected" };
	expect(readConsoleCollection({ status: 200, body: { items: null } }, query, scope, signal)).toMatchObject({
		rows: [],
		incomplete: false,
	});
	expect(() => readConsoleCollection({ status: 403, body: {} }, query, scope, signal)).toThrow(/denied/);
	expect(() => readConsoleCollection({ status: 200, body: {} }, query, scope, signal)).toThrow(/invalid collection/);
	expect(() =>
		readConsoleCollection({ status: 200, body: { items: [], tenant: "example-wrong" } }, query, scope, signal),
	).toThrow(/different tenant/);
	const rows = readConsoleCollection(
		{
			status: 200,
			body: {
				items: [
					{ name: "same", namespace: "demo", tenant: "example-expected", get_spec: { secret: "never project" } },
					{ name: "same", namespace: "demo", tenant: "example-expected" },
					{ name: "wrong", namespace: "example-different", tenant: "example-expected" },
					{ name: "wrong-tenant", namespace: "demo", tenant: "example-different" },
				],
				next_page_token: "private token",
			},
		},
		query,
		scope,
		signal,
	);
	expect(rows).toMatchObject({ incomplete: true, matched: 1 });
	expect(rows.rows[0]?.slice(0, 5)).toEqual(["same", null, null, null, null]);
});

it("shows populated fields and omits the namespace column for a single namespace", async () => {
	await initTheme();
	const query = {
		...newConsoleInventoryQuery(origin, "demo"),
		columns: ["name", "namespace", "description", "creatorId", "createdAt", "modifiedAt", "disabled"],
	};
	const items = [
		{ name: "alpha", metadata: { description: "   " }, system_metadata: { creator_id: "creator-a" } },
		{
			name: "beta",
			disabled: true,
			description: "A fixture pool",
			system_metadata: {
				creation_timestamp: "2030-01-02T11:04:05.123+08:00",
				modification_timestamp: "2030-01-02T11:34:59.123+08:00",
			},
		},
		{
			name: "gamma",
			system_metadata: {
				creation_timestamp: "2030-01-02T04:05:00Z",
				modification_timestamp: "2030-01-02T11:59:00+08:00",
			},
		},
		{ name: "delta", system_metadata: { creation_timestamp: "2030-01-02T02:02:00Z" } },
		{ name: "epsilon", system_metadata: { modification_timestamp: "2030-01-02T05:55:00Z" } },
	];
	const results = (filters: typeof query.filters) =>
		readConsoleCollection({ status: 200, body: { items } }, { ...query, filters }, { namespace: "demo" }, signal);
	const card = {
		...results({}),
		version: 1 as const,
		id: "card",
		scope: "active",
		query: { ...query, namespaceScope: "explicit" as const },
		title: origin.label,
		breadcrumbs: inventoryBreadcrumbs(origin.breadcrumbs, "demo"),
		tenant: "example-corp",
	};
	const render = (component: InventoryCardComponent) => Bun.stripANSI(component.render(120).join("\n"));
	const table = render(new InventoryCardComponent(card));
	expect(table).not.toContain("Namespace");
	expect(table).toContain("Disabled");
	expect(table).not.toContain("Created");
	expect(table).not.toContain("Modification Timestamp");
	const cells = (label: string) =>
		table
			.split("\n")
			.find(line => line.split("│")[1]?.trim() === label)!
			.split("│")
			.map(cell => cell.trim());
	const timestamp = cells("Name").indexOf("Timestamp");
	expect(timestamp).toBeGreaterThan(0);
	expect(cells("Name").filter(cell => cell === "Timestamp")).toHaveLength(1);
	expect(cells("alpha")[timestamp]).toBe("—");
	expect(cells("beta")[timestamp]).toBe("2030-01-02-03:34");
	expect(cells("gamma")[timestamp]).toBe("2030-01-02-04:05");
	expect(cells("delta")[timestamp]).toBe("2030-01-02-02:02");
	expect(cells("epsilon")[timestamp]).toBe("2030-01-02-05:55");
	expect(table).not.toContain("Unavailable");
	expect(table).toMatch(/│ alpha\s*│[^\n]+│ false\s*│/);
	expect(table).toMatch(/│ beta\s*│[^\n]+│ true\s*│/);
	for (const value of ["Creator ID", "creator-a", "Timestamp"]) expect(table).toContain(value);
	expect(table).not.toContain("Description");
	expect(inventoryDetails(card)).toContain("Description: A fixture pool");
	expect(inventoryDetails(card)).toContain("Namespace: demo");
	expect(inventoryDetails(card)).toContain("2030-01-02T11:04:05.123+08:00");

	const filtered = render(new InventoryCardComponent({ ...card, ...results({ exactName: "alpha" }) }));
	expect(filtered).toContain("creator-a");
	expect(filtered).not.toContain("Description");
	expect(filtered).not.toContain("Created");
	expect(filtered).not.toContain("Timestamp");
	expect(filtered).not.toContain("Disabled");

	const selected = { ...card, query: { ...query, namespaceScope: "selected" as const } };
	expect(render(new InventoryCardComponent(selected))).not.toContain("Namespace");
});

it("groups all-namespace inventory into separate tables with populated fields per namespace", async () => {
	await initTheme();
	const card = {
		version: 1 as const,
		id: "aggregate",
		scope: "active",
		query: {
			...newConsoleInventoryQuery(origin),
			namespaceScope: "all" as const,
			columns: ["name", "namespace", "description", "creatorId", "disabled"],
		},
		title: origin.label,
		breadcrumbs: inventoryBreadcrumbs(origin.breadcrumbs, "All namespaces"),
		tenant: "example-corp",
		link: consoleInventoryLink({ base: "https://fixture.console.ves.volterra.io", mode: "direct" }, origin, "default")
			?.url,
		rows: [
			["same-name", "demo-b", null, "creator-b", "false"],
			["same-name", "demo-a", "A fixture pool", null, "true"],
		],
		matched: 2,
		examined: 2,
		unclassified: 0,
		incomplete: false,
	};

	const render = (component: InventoryCardComponent) => Bun.stripANSI(component.render(100).join("\n"));
	// Saved cards can derive their groups from the old Namespace column.
	const legacy = render(new InventoryCardComponent(card));
	// New cards can group even if an explicit column selection excluded Namespace.
	const current = render(
		new InventoryCardComponent({
			...card,
			query: { ...card.query, columns: ["name", "description", "creatorId", "disabled"] },
			rows: card.rows.map(([name, , description, creator, disabled]) => [
				name!,
				description ?? null,
				creator ?? null,
				disabled ?? null,
			]),
			rowNamespaces: ["demo-b", "demo-a"],
		}),
	);
	expect(current).toBe(legacy);
	const linked = new InventoryCardComponent(card).render(100);
	for (const namespace of ["demo-a", "demo-b"]) {
		const heading = linked.find(line => Bun.stripANSI(line) === namespace);
		const expected = consoleInventoryLink(
			{ base: "https://fixture.console.ves.volterra.io", mode: "direct" },
			origin,
			namespace,
		)?.url;
		expect(expected).toBeDefined();
		expect(heading).toStartWith(`\x1b]8;;${expected}\x07`);
		expect(heading).toEndWith("\x1b]8;;\x07");
	}
	const [title, first, second] = current.split(/^demo-[ab]$/m);
	expect(title).toContain("All namespaces");
	expect(current.indexOf("\ndemo-a\n")).toBeLessThan(current.indexOf("\ndemo-b\n"));
	expect(first).toContain("Description");
	expect(first).toContain("A fixture pool");
	expect(first).not.toContain("Creator ID");
	expect(first).toContain("Disabled");
	expect(second).toContain("Creator ID");
	expect(second).toContain("creator-b");
	expect(second).not.toContain("Description");
	expect(second).not.toContain("Disabled");
	expect(current).not.toContain("│ Namespace");
});

it("preserves the authenticated username as a Creator ID and masks credential values", () => {
	const username = "operator@example.com";
	const token = "fixture-auth-secret";
	const response = {
		status: 200,
		body: {
			items: [
				{ name: "alpha", description: username, system_metadata: { creator_id: username } },
				{ name: "beta", description: token, system_metadata: { creator_id: token } },
				{ name: "gamma", system_metadata: { creator_id: "other-operator@example.com" } },
			],
		},
	};
	const query = { ...newConsoleInventoryQuery(origin, "demo"), columns: ["name", "description", "creatorId"] };
	const result = readConsoleCollection(
		response,
		query,
		{ namespace: "demo", secrets: [username, token], contextUsername: username },
		signal,
	);
	expect(result.rows).toEqual([
		["alpha", "[Redacted]", username],
		["beta", "[Redacted]", "[Redacted]"],
		["gamma", null, "other-operator@example.com"],
	]);
});

it("requests system metadata only when projecting a system metadata column", async () => {
	const requests: URL[] = [];
	const settings = Settings.isolated({});
	const execution = captureNextContextExecution(settings);
	const client = new XCSHApiClient({
		apiUrl: "https://fixture.console.ves.volterra.io",
		apiToken: "fixture-token",
		async fetch(input) {
			const url = new URL(String(input));
			requests.push(url);
			const system_metadata =
				url.searchParams.get("report_fields") === "system_metadata"
					? { creator_id: "fixture-creator", modification_timestamp: "2030-01-02T03:04:05Z" }
					: undefined;
			return Response.json({ items: [{ name: "example", system_metadata }] });
		},
	});
	const query = newConsoleInventoryQuery(origin, "demo");
	const read = (columns: string[]) =>
		readConsoleInventoryRoute(
			origin,
			{ ...query, columns },
			client,
			{ namespace: "demo" },
			settings,
			execution,
			signal,
		);
	expect((await read(["name", "creatorId"])).rows).toEqual([["example", "fixture-creator"]]);
	expect((await read(["name", "modifiedAt"])).rows).toEqual([["example", "2030-01-02T03:04:05Z"]]);
	expect((await read(["name"])).rows).toEqual([["example"]]);
	expect(requests.map(url => url.search)).toEqual([
		"?report_fields=system_metadata&report_fields=get_spec",
		"?report_fields=system_metadata&report_fields=get_spec",
		"?report_fields=get_spec",
	]);
});

it("shows origin pool overrides per namespace and skips materialized defaults", async () => {
	await initTheme();
	const query = newConsoleInventoryQuery(origin, "demo");
	const defaults = {
		loadbalancer_algorithm: "ROUND_ROBIN",
		advanced_options: {
			connection_timeout: 2000,
			http_idle_timeout: 0,
			default_circuit_breaker: {},
			disable_subsets: {},
			disable_outlier_detection: {},
			no_panic_threshold: {},
			no_request_limit_per_connection: {},
			http2_options: { enabled: false },
		},
		same_as_endpoint_port: {},
		use_tls: {
			default_session_key_caching: {},
			use_host_header_as_sni: {},
			no_mtls: {},
			tls_config: { custom_security: { cipher_suites: [], min_version: "TLS_AUTO", max_version: "TLS_AUTO" } },
		},
	};
	const overrides = {
		loadbalancer_algorithm: "LEAST_REQUEST",
		health_check_port: 8443,
		advanced_options: {
			circuit_breaker: {
				connection_limit: 50,
				max_requests: 60,
				pending_requests: 70,
				retries: 0,
				priority: "HIGH",
			},
			connection_timeout: 1500,
			enable_subsets: { endpoint_subsets: [{ keys: ["region", "version"] }] },
			http_idle_timeout: 120000,
			http2_options: { enabled: true },
			max_requests_per_connection: 10,
			outlier_detection: {
				base_ejection_time: 45000,
				consecutive_5xx: 5,
				consecutive_gateway_failure: 8,
				interval: 10000,
				max_ejection_percent: 20,
			},
			panic_threshold: 30,
		},
		use_tls: {
			max_session_keys: 8,
			sni: "fixture.example.test",
			tls_config: {
				custom_security: {
					cipher_suites: ["ECDHE-RSA-AES128-GCM-SHA256"],
					min_version: "TLSv1_2",
					max_version: "TLSv1_3",
				},
			},
			use_mtls_obj: { name: "fixture-cert", namespace: "demo-app" },
		},
	};
	const read = (namespace: string, spec?: Record<string, unknown>) =>
		readConsoleCollection(
			{ status: 200, body: { items: [{ name: "fixture", get_spec: spec }] } },
			{ ...query, namespace },
			{ namespace },
			signal,
		);
	const [baseline, changed] = [read("default-ns", defaults), read("override-ns", overrides)];
	const cells = Object.fromEntries(query.columns.map((id, index) => [id, changed.rows[0]?.[index]]));
	expect(cells).toMatchObject({
		"spec.advanced_options.circuit_breaker.connection_limit": "50",
		"spec.advanced_options.circuit_breaker.max_requests": "60",
		"spec.advanced_options.circuit_breaker.pending_requests": "70",
		"spec.advanced_options.circuit_breaker.priority": "HIGH",
		"spec.advanced_options.circuit_breaker.retries": "0",
		"spec.advanced_options.connection_timeout": "1500",
		"spec.advanced_options.enable_subsets": "region, version",
		"spec.advanced_options.http2_options.enabled": "true",
		"spec.advanced_options.http_idle_timeout": "120000",
		"spec.advanced_options.max_requests_per_connection": "10",
		"spec.advanced_options.outlier_detection.base_ejection_time": "45000",
		"spec.advanced_options.outlier_detection.consecutive_5xx": "",
		"spec.advanced_options.outlier_detection.consecutive_gateway_failure": "8",
		"spec.advanced_options.outlier_detection.interval": "",
		"spec.advanced_options.outlier_detection.max_ejection_percent": "20",
		"spec.advanced_options.panic_threshold": "30",
		"spec.health_check_port": "8443",
		"spec.use_tls.max_session_keys": "8",
		"spec.use_tls.sni": "fixture.example.test",
		"spec.use_tls.tls_config.custom_security.cipher_suites": "ECDHE-RSA-AES128-GCM-SHA256",
		"spec.use_tls.tls_config.custom_security.max_version": "TLSv1_3",
		"spec.use_tls.tls_config.custom_security.min_version": "TLSv1_2",
		"spec.use_tls.use_mtls": "demo-app/fixture-cert",
		"spec.loadbalancer_algorithm": "LEAST_REQUEST",
	});
	const card = {
		...baseline,
		matched: 2,
		examined: 2,
		rows: [...baseline.rows, ...changed.rows],
		rowNamespaces: ["default-ns", "override-ns"],
		version: 1 as const,
		id: "origin-override-fixture",
		scope: "active",
		query: { ...query, namespace: "", namespaceScope: "all" as const },
		title: origin.label,
		breadcrumbs: inventoryBreadcrumbs(origin.breadcrumbs, "All namespaces"),
		tenant: "example-corp",
	};
	const render = Bun.stripANSI(new InventoryCardComponent(card).render(600).join("\n"));
	const [before, after] = render.split("\noverride-ns\n");
	expect(before).toContain("default-ns");
	expect(before).not.toMatch(/ROUND_ROBIN|TLS_AUTO|HTTP2 Enabled|Connection Timeout|Load Balancer Algorithm/);
	expect(after).toContain("Load Balancer Algorithm");
	expect(after).toContain("LEAST_REQUEST");
	expect(after).not.toContain("Consecutive 5xx Count");
	expect(after).not.toContain("│ Interval");
	expect(read("demo")).toMatchObject({ incomplete: true, matched: 1 });
	const inline = read("demo", {
		...overrides,
		use_tls: {
			...overrides.use_tls,
			use_mtls_obj: undefined,
			use_mtls: {
				tls_certificates: [{ certificate_url: "fixture-certificate", private_key: "fixture-private-key" }],
			},
		},
	});
	expect(inline.rows[0]?.[query.columns.indexOf("spec.use_tls.use_mtls")]).toBe("1 inline certificate");
	expect(JSON.stringify(inline.rows)).not.toContain("fixture-private-key");
});

it.each([
	["dark", "#92b3f4", undefined],
	["light", "#1e66f5", "#1c64c8"],
] as const)(
	"hovers only the painted %s Console link fragment and leaves activation to the terminal",
	async (appearance, linkColor, hoverColor) => {
		await initTheme(false, undefined, undefined, undefined, undefined, appearance);
		const width = 45;
		const height = 40;
		const query = { ...newConsoleInventoryQuery(origin), namespaceScope: "all" as const, columns: ["name"] };
		const link = consoleInventoryLink(
			{ mode: "direct", base: "https://synthetic.console.ves.volterra.io" },
			origin,
			"default",
		)!.url;
		const opened: string[] = [];
		const viewport = new TranscriptViewport(
			() => "fixture",
			() => "ctrl+o",
			{
				copyOnRelease: false,
				copy: async () => ({ ok: false, error: "fixture" }),
				requestRender() {},
				openLink: url => opened.push(url),
			},
		);
		viewport.addChild(
			new InventoryCardComponent({
				version: 1,
				id: "origin-links",
				scope: "fixture",
				title: origin.label,
				breadcrumbs: inventoryBreadcrumbs(origin.breadcrumbs, "All namespaces"),
				tenant: "example-corp",
				query,
				link,
				rows: [["fixture-pool"]],
				rowNamespaces: ["qa-ns"],
				matched: 1,
				examined: 1,
				incomplete: false,
				unclassified: 0,
			}),
		);
		const frame = () => viewport.paint(viewport.project(viewport.render(width), height), 0, width, height);
		const mouse = (row: number, col: number, button: number, suffix = "M") =>
			viewport.routeMouse(parseSgrMouse(`\x1b[<${button};${col + 1};${row + 1}${suffix}`)!, row, col);
		const lines = frame();
		const heading = lines.findIndex(line => line.includes("Web App & API Protection"));
		const namespace = lines.findIndex(line => Bun.stripANSI(line) === "qa-ns");
		expect(heading).toBeGreaterThanOrEqual(0);
		expect(namespace).toBeGreaterThan(heading + 1);
		const format = theme.getColorMode() === "truecolor" ? "ansi-16m" : "ansi-256";
		const rest = Bun.color(linkColor, format)!;
		const hover = hoverColor ? Bun.color(hoverColor, format)! : "\x1b[39m";
		const destination = `\x1b]8;;${consoleInventoryNamespaceLink(link, "qa-ns")}\x07`;
		expect(lines[heading]).toContain(rest);
		expect(lines[heading + 1]).toContain(rest);
		expect(lines[namespace]).toContain(destination);
		expect(lines[namespace]).toContain(rest);
		expect(lines[namespace]).toContain("\x1b[4m");

		mouse(heading + 1, 0, 35);
		const wrapped = frame();
		expect(wrapped[heading + 1]).toBe(lines[heading + 1]!.replace(rest, hover));
		expect(wrapped[heading]).toBe(lines[heading]);

		mouse(namespace, 0, 35);
		const hovered = frame();
		expect(hovered[namespace]).toBe(lines[namespace]!.replace(rest, hover));
		expect(hovered.filter((_, row) => row !== namespace)).toEqual(lines.filter((_, row) => row !== namespace));
		expect(hovered[namespace]).not.toContain("\x1b[7m");
		mouse(namespace, 0, 0);
		mouse(namespace, 0, 0, "m");
		mouse(namespace, 0, 16);
		mouse(namespace, 0, 16, "m");
		expect(opened).toEqual([]);
		expect(viewport.focusLink()).toBe(false);

		mouse(namespace, "qa-ns".length, 35);
		expect(frame()).toEqual(lines);
		mouse(namespace, 0, 35);
		expect(frame()[namespace]).toBe(hovered[namespace]);
		viewport.leaveMouse();
		expect(frame()).toEqual(lines);
	},
);

it("keeps the collection usable when its optional configuration projection is unavailable", async () => {
	const route = consoleInventoryRoutes().find(
		route => route.reader?.kind === "collection" && route.reader.path.endsWith("/tcp_loadbalancers"),
	)!;
	const query = { ...newConsoleInventoryQuery(route, "demo"), columns: ["name"], customColumns: true };
	const seen: string[] = [];
	const client = new XCSHApiClient({
		apiUrl: "https://example-corp.console.ves.volterra.io",
		apiToken: "fixture-token",
		fetch: async input => {
			const url = new URL(String(input));
			seen.push(url.search);
			if (url.searchParams.has("report_fields")) return Response.json({}, { status: 403 });
			return Response.json({ items: [{ name: "list-only", namespace: "demo", tenant: "example-corp" }] });
		},
	});
	const settings = await Settings.init({ inMemory: true });
	const result = await readConsoleInventoryRoute(
		route,
		query,
		client,
		{ namespace: "demo", tenant: "example-corp" },
		settings,
		captureNextContextExecution(settings),
		signal,
	);
	expect(seen).toEqual(["?report_fields=get_spec", ""]);
	expect(result.rows).toEqual([["list-only"]]);
	expect(result.rowConfigurations).toBeUndefined();
});

it("uses the shared JSON disclosure for Health Checks and other schema-backed collections", async () => {
	await initTheme();
	const health = consoleInventoryRoute(HEALTH_CHECK_DEFAULT_ROUTE)!;
	const tcp = consoleInventoryRoutes().find(
		route => route.reader?.kind === "collection" && route.reader.path.endsWith("/tcp_loadbalancers"),
	)!;
	for (const [route, spec, expected] of [
		[
			health,
			{
				timeout: 4,
				http_health_check: {
					path: "/ready?key=private-query",
					headers: { Authorization: "private-header" },
					expected_response: "private-payload",
					use_http2: false,
					unverified: "private-unmodeled",
				},
			},
			{ timeout: 4, http_health_check: { path: "/ready" } },
		],
		[tcp, { listen_port: 8443 }, { listen_port: 8443 }],
	] as const) {
		const query = { ...newConsoleInventoryQuery(route, "demo"), columns: ["name"], customColumns: true };
		expect(inventoryCollectionPath(route.id, "demo", "direct", { spec: true })).toContain("report_fields=get_spec");
		const result = readConsoleCollection(
			{
				status: 200,
				body: {
					items: [
						{ name: "z-unavailable", namespace: "demo", tenant: "example-corp" },
						{ name: "a-configured", namespace: "demo", tenant: "example-corp", get_spec: spec },
					],
				},
			},
			query,
			{ namespace: "demo", tenant: "example-corp" },
			signal,
		);
		expect(result.rowConfigurations).toEqual([{ spec: expected }, null]);
		const inventory = new InventoryCardComponent({
			...JSON.parse(JSON.stringify(result)),
			version: 1,
			id: "shared-expansion",
			tenant: "example-corp",
			scope: "fixture",
			query,
			title: route.label,
			breadcrumbs: [],
		});
		const collapsed = Bun.stripANSI(inventory.render(100).join("\n"));
		expect(collapsed).not.toMatch(/"timeout"|"listen_port"/);
		expect(inventory.rowDisclosures).toHaveLength(1);
		inventory.setExpandedRows(new Set([inventory.rowDisclosures[0]!.id]));
		const expanded = Bun.stripANSI(inventory.render(100).join("\n"));
		expect(expanded.indexOf('"spec"')).toBeGreaterThan(expanded.indexOf("a-configured"));
		expect(expanded.indexOf('"spec"')).toBeLessThan(expanded.indexOf("z-unavailable"));
		expect(expanded).not.toMatch(/private-|use_http2|Authorization/);
	}
});

it.each([60, 120])("expands and collapses inline Origin Pool JSON at %i columns", async width => {
	await initTheme();
	const query = { ...newConsoleInventoryQuery(origin, "demo"), columns: ["name", "description"], customColumns: true };
	const result = readConsoleCollection(
		{
			status: 200,
			body: {
				items: [
					{ name: "z-default", get_spec: { no_tls: {}, loadbalancer_algorithm: "ROUND_ROBIN" } },
					{
						name: "a-overridden",
						disabled: false,
						metadata: { description: "A fixture pool", annotations: { api_token: "private-fixture-token" } },
						system_metadata: { uid: "private-fixture-uid", creation_timestamp: "2030-01-02T03:04:00Z" },
						get_spec: {
							origin_servers: [
								{ public_name: { dns_name: "origin.example.test", refresh_interval: 0 }, labels: {} },
							],
							port: 8443,
							no_tls: {},
							loadbalancer_algorithm: "ROUND_ROBIN",
							endpoint_selection: "DISTRIBUTED",
							advanced_options: {
								no_request_limit_per_connection: {},
								connection_timeout: 2000,
								http_idle_timeout: 45000,
								disable_proxy_protocol: {},
							},
						},
					},
				],
			},
		},
		query,
		{ namespace: "demo" },
		signal,
	);
	expect(result.rowConfigurations).toEqual([
		{
			metadata: { description: "A fixture pool" },
			spec: {
				origin_servers: [{ public_name: { dns_name: "origin.example.test" } }],
				port: 8443,
				advanced_options: { http_idle_timeout: 45000 },
			},
		},
		{},
	]);
	const viewport = new TranscriptViewport(
		() => "fixture",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: false, error: "fixture" }),
			requestRender() {},
		},
	);
	viewport.addChild(
		new InventoryCardComponent({
			...result,
			query,
			version: 1,
			id: "pool-card",
			scope: "fixture",
			title: origin.label,
			breadcrumbs: inventoryBreadcrumbs(origin.breadcrumbs, "demo"),
			tenant: "example-corp",
		}),
	);
	const renderFrame = (height = 40) =>
		viewport.paint(viewport.project(viewport.render(width), height), 0, width, height);
	const render = (height = 40) => renderFrame(height).map(Bun.stripANSI);
	const click = (lines: string[], marker: string) => {
		const row = lines.findIndex(line => line.includes(`${marker} a-overridden`));
		expect(row).toBeGreaterThan(-1);
		const col = lines[row]!.indexOf(marker);
		for (const suffix of ["M", "m"]) {
			const event = parseSgrMouse(`\x1b[<0;${col + 1};${row + 1}${suffix}`)!;
			viewport.routeMouse(event, row, col);
		}
	};
	const collapsed = render();
	const row = collapsed.findIndex(line => line.includes(`${theme.nav.expand} a-overridden`));
	const col = collapsed[row]!.indexOf(theme.nav.expand);
	const move = parseSgrMouse(`\x1b[<35;${col + 1};${row + 1}M`)!;
	viewport.routeMouse(move, row, col);
	const hovered = renderFrame()[row]!;
	const arrow = hovered.indexOf(theme.nav.expand);
	expect(hovered.slice(0, arrow)).toContain("\x1b[7m");
	const reset = hovered.indexOf("\x1b[0m", arrow);
	expect(reset).toBeGreaterThan(arrow);
	expect(Bun.stripANSI(hovered.slice(reset + 4))).toBe(collapsed[row]!.slice(col + theme.nav.expand.length));
	expect(collapsed.join("\n")).not.toContain("origin.example.test");
	click(collapsed, theme.nav.expand);
	const expanded = render();
	const json = expanded.findIndex(line => line.includes('"dns_name":'));
	expect(json).toBeGreaterThan(expanded.findIndex(line => line.includes("a-overridden")));
	expect(json).toBeLessThan(expanded.findIndex(line => line.includes("z-default")));
	const symbols = getSymbolTheme().table;
	const bottom = expanded.findIndex(line => line.trimStart().startsWith(symbols.bottomLeft));
	expect(bottom).toBeGreaterThan(json);
	expect(expanded[json]).toStartWith(symbols.vertical);
	expect(expanded[json]).toEndWith(symbols.vertical);
	expect(expanded[json]!.split(symbols.vertical)).toHaveLength(3);
	expect(expanded[json]!.length).toBe(expanded[bottom]!.length);
	expect(expanded.slice(0, json).some(line => line.includes(symbols.teeUp))).toBe(true);
	expect(expanded.slice(json + 1, bottom).some(line => line.includes(symbols.teeDown))).toBe(true);
	expect(expanded.join("\n")).toContain("origin.example.test");
	expect(expanded.filter(line => line.includes("a-overridden"))).toHaveLength(1);
	expect(expanded.join("\n")).not.toMatch(/ROUND_ROBIN|private-fixture|connection_timeout/);
	click(expanded, theme.nav.collapse);
	expect(render().join("\n")).not.toContain("origin.example.test");
	const short = render(8);
	click(short, theme.nav.expand);
	const shortDetails = render(8);
	expect(shortDetails.join("\n")).toContain('"metadata": {');
	click(shortDetails, theme.nav.collapse);
	expect(render(8).join("\n")).not.toContain('"metadata": {');
});

it("requests origin pool overrides in the same GET as system metadata", async () => {
	const requests: URL[] = [];
	const settings = Settings.isolated({});
	const execution = captureNextContextExecution(settings);
	const client = new XCSHApiClient({
		apiUrl: "https://fixture.console.ves.volterra.io",
		apiToken: "fixture-token",
		async fetch(input, init) {
			const url = new URL(String(input));
			requests.push(url);
			expect(init?.method).toBe("GET");
			return Response.json({ items: [{ name: "example", get_spec: { loadbalancer_algorithm: "RANDOM" } }] });
		},
	});
	const query = {
		...newConsoleInventoryQuery(origin, "demo"),
		columns: ["name", "creatorId", "spec.loadbalancer_algorithm"],
	};
	const result = await readConsoleInventoryRoute(
		origin,
		query,
		client,
		{ namespace: "demo" },
		settings,
		execution,
		signal,
	);
	expect(result.rows[0]?.[query.columns.indexOf("spec.loadbalancer_algorithm")]).toBe("RANDOM");
	expect(requests).toHaveLength(1);
	expect(requests[0]?.searchParams.getAll("report_fields")).toEqual(["system_metadata", "get_spec"]);
});

it("uses the route and scope from the referenced card for follow-ups", () => {
	const query = newConsoleInventoryQuery(origin, "demo");
	const card = {
		...readConsoleCollection({ status: 200, body: { items: [] } }, query, { namespace: "demo" }, signal),
		version: 1 as const,
		id: "card",
		scope: "active",
		query,
		title: origin.label,
		breadcrumbs: origin.breadcrumbs,
		tenant: "example-corp",
	};
	for (const prompt of ["next page", "show 50 rows per page", "Use a page size of 50"])
		expect(consoleInventoryIntent(prompt, card)).toEqual({
			kind: "clarify",
			message: "Use scrollback to browse the inventory.",
		});
	expect(consoleInventoryIntent("filter name contains origin", card)).toMatchObject({
		kind: "update",
		query: { filters: { name: "origin" } },
	});
	expect(consoleInventoryIntent("Show only Name", card)).toMatchObject({
		kind: "update",
		query: { columns: ["name"] },
	});
	expect(consoleInventoryIntent("details for origin-a", card)).toMatchObject({
		kind: "update",
		query: { filters: { exactName: "origin-a" }, namespace: "demo" },
	});
	expect(consoleInventoryIntent("full values", card)?.kind).toBe("details");
	expect(consoleInventoryIntent("details for origin-a")).toBeUndefined();
	expect(consoleInventoryIntent("show HTTP load balancers in namespace demo", card)).toMatchObject({
		kind: "list",
		namespace: "demo",
	});
});

it("uses the searched namespace in the breadcrumb and the default link for an aggregate", () => {
	const context = {
		mode: "direct" as const,
		base: "https://synthetic.console.ves.volterra.io",
		namespace: "demo-app",
	};
	const path = (name: string) =>
		`${context.base}/web/workspaces/web-app-and-api-protection/namespaces/${name}/manage/load_balancers/origin_pools`;
	expect(inventoryBreadcrumbs(origin.breadcrumbs, "requested")).toEqual([
		"Web App & API Protection",
		"requested",
		"Manage",
		"Load Balancers",
		"Origin Pools",
	]);
	expect(inventoryBreadcrumbs(origin.breadcrumbs, "All namespaces")[1]).toBe("All namespaces");
	expect(consoleInventoryLink(context, origin, "requested")?.url).toBe(path("requested"));
	expect(consoleInventoryLink(context, origin, "default")?.url).toBe(path("default"));
	expect(consoleInventoryLink(context, origin)).toBeUndefined();
	expect(consoleInventoryNamespaceLink(path("default"), "../system")).toBeUndefined();
	expect(
		consoleInventoryNamespaceLink(path("default").replace(context.base, "https://example.test"), "demo"),
	).toBeUndefined();
});

it("aggregates the verified tenant namespaces and marks unavailable reads as partial", async () => {
	const calls: [string, string | undefined][] = [];
	const client = { readNamespaceInventory: async () => ({ names: ["a", "b", "c"], tenantId: "example-corp" }) };
	const result = await readInventoryAcrossNamespaces(
		client,
		async (namespace, tenant) => {
			calls.push([namespace, tenant]);
			if (namespace === "b") throw new Error("fixture denial");
			return {
				rows: [["same-name", namespace]],
				...(namespace === "a" && { rowConfigurations: [{ spec: { port: 8443 } }] }),
				matched: 1,
				examined: 1,
				unclassified: 0,
				incomplete: false,
			};
		},
		() => {},
		signal,
	);
	expect(calls).toEqual([
		["a", "example-corp"],
		["b", "example-corp"],
		["c", "example-corp"],
	]);
	expect(result).toEqual({
		rows: [
			["same-name", "a"],
			["same-name", "c"],
		],
		rowNamespaces: ["a", "c"],
		rowConfigurations: [{ spec: { port: 8443 } }, null],
		examined: 2,
		matched: 2,
		unclassified: 0,
		incomplete: true,
		namespaceFailures: 1,
	});
});

it("stops namespace fan-out on cancellation", async () => {
	const controller = new AbortController();
	const calls: string[] = [];
	await expect(
		readInventoryAcrossNamespaces(
			{ readNamespaceInventory: async () => ({ names: ["a", "b", "c", "d", "e"] }) },
			async name => {
				calls.push(name);
				controller.abort();
				return { rows: [], matched: 0, examined: 0, unclassified: 0, incomplete: false };
			},
			() => {},
			controller.signal,
		),
	).rejects.toThrow();
	expect(calls).not.toContain("e");
});

it("uses verified Console evidence for every route and access mode", () => {
	for (const route of routes) {
		for (const mode of ["direct", "managed_support"] as const) {
			const base = "https://synthetic.console.ves.volterra.io";
			const context = { mode, base: mode === "managed_support" ? `${base}/managed_tenant/fixture` : base };
			const link = consoleInventoryLink(context, route, "demo");
			if (route.id === "route-3b09f8d046cd73aafcda") {
				expect(link?.url).toEndWith("/manage/discovery/k8s");
			} else expect(link?.evidence ?? null).toBe(route.consoleLinks[mode]);
			if (route.scope.kind === "namespace") {
				const aggregate = consoleInventoryLink(context, route, "default")?.url;
				expect(consoleInventoryNamespaceLink(aggregate, "demo")).toBe(link?.url);
			}
		}
	}
});

it("uses the dedicated namespace and IAM list shapes on the bound client", async () => {
	const settings = Settings.isolated({
		"xcsh.contextAuthority": "context",
		"bash.environment": {
			XCSH_API_URL: "https://synthetic.console.ves.volterra.io",
			XCSH_API_TOKEN: "fixture-token",
			XCSH_CONTEXT_NAME: "fixture",
			XCSH_NAMESPACE: "demo",
		},
	});
	const execution = captureNextContextExecution(settings);
	for (const route of routes.filter(route => ["iam", "namespaces"].includes(route.reader?.kind ?? ""))) {
		const run = async (delegated: boolean) => {
			const base = execution.environment.XCSH_API_URL! + (delegated ? "/managed_tenant/fixture" : "");
			const reader = route.reader!;
			const collection = reader.kind === "iam" ? reader.collection : undefined;
			const path = collection ? iamListPath(collection, false) : "/api/web/namespaces";
			const client = new XCSHApiClient({
				apiUrl: base,
				apiToken: "fixture-token",
				...(delegated && { delegatedTenant: { tenantId: "example-tenant-id", routeName: "fixture" } }),
				fetch: async (url, init) => {
					expect(String(url)).toBe(base + path);
					expect(init?.method).toBe("GET");
					expect(init?.redirect).toBe("error");
					expect(new Headers(init?.headers).get("Authorization")).toBe("APIToken fixture-token");
					return Response.json({
						[collection === "groups" ? "user_groups" : "items"]: [
							{ name: "example", tenant: "example-tenant-id" },
						],
					});
				},
			});
			const query = newConsoleInventoryQuery(route);
			const result = await readConsoleInventoryRoute(
				route,
				query,
				client,
				{ tenantId: "example-tenant-id" },
				settings,
				execution,
				signal,
			);
			expect(result.matched).toBe(1);
			expect(result.rows[0]?.[0]).toBe("example");
		};
		await run(false);
		await run(true);
	}
	expect(
		routes.filter(route => Object.values(iamCollections).some(collection => collection.route === route.id)).length,
	).toBe(6);
});

it("returns all sorted rows, including matches beyond the former largest page", () => {
	const query = newConsoleInventoryQuery(origin, "demo");
	const names = Array.from({ length: 105 }, (_, index) => `app-${String(index).padStart(3, "0")}`);
	const result = readConsoleCollection(
		{ status: 200, body: { items: [...names].reverse().map(name => ({ name, namespace: "demo" })) } },
		query,
		{ namespace: "demo", tenant: "example-corp" },
		signal,
	);
	expect(result.matched).toBe(105);
	expect(result.rows.map(row => row.slice(0, 5))).toEqual(names.map(name => [name, null, null, null, null]));
});

it("opens painted resource names without activating the row disclosure or intercepting a drag", async () => {
	await initTheme();
	const name = "fixture-origin-pool-with-a-long-wrapped-name";
	const card = {
		version: 1 as const,
		id: "resource-card",
		scope: "bound-context",
		query: {
			...newConsoleInventoryQuery(origin, "demo"),
			columns: ["name", "description"],
			customColumns: true as const,
		},
		title: origin.label,
		breadcrumbs: [],
		tenant: "example-corp",
		rows: [
			[name, "A fixture pool"],
			["next-pool", null],
		],
		rowConfigurations: [{ spec: { port: 8443 } }, null],
		matched: 2,
		examined: 2,
		unclassified: 0,
		incomplete: false,
	};
	const opened: string[] = [];
	const copied: string[] = [];
	const viewport = new TranscriptViewport(
		() => "fixture",
		() => "ctrl+o",
		{
			copyOnRelease: true,
			copy: async text => {
				copied.push(text);
				return { ok: true, delivery: "copied" };
			},
			openResource: target => opened.push(target.name),
			requestRender() {},
		},
	);
	const component = new InventoryCardComponent(card);
	viewport.addChild(component);
	const width = 26;
	const render = () => viewport.paint(viewport.project(viewport.render(width), 40), 0, width, 40);
	const mouse = (button: number, row: number, col: number, release = false) =>
		viewport.routeMouse(parseSgrMouse(`\x1b[<${button};${col + 1};${row + 1}${release ? "m" : "M"}`)!, row, col);
	const frame = render();
	const first = component.resourceLinks[0]!;
	const fragment = component.resourceLinks[1]!;
	expect(first.row).toBeLessThan(fragment.row);
	expect(fragment.target.name).toBe(name);
	expect(frame[fragment.row]).toContain(consoleLinkForeground().slice(2));
	mouse(35, fragment.row, fragment.start);
	const hovered = render();
	expect(hovered[fragment.row]).toContain(inventoryNameLinkStyle(true));
	expect(viewport.linkPointer).toBeTrue();
	expect(Bun.stripANSI(hovered[fragment.row]!)).toBe(Bun.stripANSI(frame[fragment.row]!));
	expect(hovered[first.row]).toBe(frame[first.row]);
	mouse(0, fragment.row, fragment.start);
	expect(opened).toEqual([]);
	mouse(0, fragment.row, fragment.start, true);
	expect(opened).toEqual([name]);

	mouse(0, first.row, first.start);
	mouse(32, first.row, first.end - 1);
	mouse(0, first.row, first.end - 1, true);
	await Bun.sleep(0);
	expect(copied.join("")).toContain("fixture");
	expect(opened).toEqual([name]);

	mouse(16, first.row, first.start);
	expect(opened).toEqual([name, name]);
	const arrow = component.rowDisclosures[0]!;
	mouse(0, arrow.row, arrow.start);
	mouse(0, arrow.row, arrow.start, true);
	expect(Bun.stripANSI(render().join("\n"))).toContain('"port": 8443');
	expect(opened).toEqual([name, name]);
	expect(viewport.focusLink()).toBeTrue();
	expect(viewport.handleLinkKey("\t")).toBeTrue();
	expect(viewport.handleLinkKey("\r")).toBeTrue();
	expect(opened).toEqual([name, name, "next-pool"]);

	component.card = {
		...card,
		query: { ...card.query, columns: ["description", "disabled"] },
		rows: [
			["A fixture pool", "false"],
			[null, "false"],
		],
	};
	expect(Bun.stripANSI(render().join("\n"))).toContain("Disabled");
	expect(component.resourceLinks).toEqual([]);
	expect(component.rowDisclosures).toEqual([]);
	expect(viewport.focusLink()).toBeFalse();
});

it("keeps a wrapped Name link's foreground out of adjacent cells before and during hover", async () => {
	await initTheme();
	const inventory = new InventoryCardComponent({
		version: 1,
		id: "fixture",
		scope: "fixture",
		query: { ...newConsoleInventoryQuery(origin, "demo"), columns: ["name", "description"] },
		title: origin.label,
		breadcrumbs: [],
		tenant: "example-corp",
		rows: [["fixture-resource-with-a-long-wrapped-name", "NEIGHBOR"]],
		matched: 1,
		examined: 1,
		unclassified: 0,
		incomplete: false,
	});
	const viewport = new TranscriptViewport(
		() => "fixture",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: false, error: "fixture" }),
			openResource() {},
			requestRender() {},
		},
	);
	viewport.addChild(inventory);
	const width = 40;
	const render = () => viewport.paint(viewport.project(viewport.render(width), 30), 0, width, 30);
	const frame = render();
	expect(inventory.resourceLinks.length).toBeGreaterThan(1);
	const { row, start } = inventory.resourceLinks[0]!;
	const foregroundBeforeNeighbor = (line: string) => {
		const neighbor = line.indexOf("NEIGHBOR");
		expect(neighbor, Bun.stripANSI(line)).toBeGreaterThan(0);
		return line
			.slice(0, neighbor)
			.match(/\x1b\[(?:[0-9]+;)*(?:38;[0-9;]+|39)m/g)
			?.at(-1);
	};
	expect(foregroundBeforeNeighbor(frame[row]!)).toBe("\x1b[39m");
	const mouse = parseSgrMouse(`\x1b[<35;${start + 1};${row + 1}M`)!;
	viewport.routeMouse(mouse, row, start);
	const hovered = render();
	expect(foregroundBeforeNeighbor(hovered[row]!)).toBe("\x1b[39m");
	expect(hovered[row]).toBe(frame[row]!.replace(inventoryNameLinkStyle(), inventoryNameLinkStyle(true)));
});

it("omits an exact-name summary when the matching pool name is visible", async () => {
	await initTheme();
	const query = {
		...newConsoleInventoryQuery(origin, "demo"),
		columns: ["name", "description"],
		filters: { exactName: "example-pool" },
	};
	const result = readConsoleCollection(
		{ status: 200, body: { items: [{ name: "example-pool", description: "Fixture", get_spec: {} }] } },
		query,
		{ namespace: "demo" },
		signal,
	);
	const card = {
		...result,
		version: 1 as const,
		id: "fixture-exact-name",
		scope: "fixture",
		tenant: "example-tenant",
		title: "Origin Pools",
		breadcrumbs: [],
		query,
	};
	const render = (result: typeof card) => Bun.stripANSI(new InventoryCardComponent(result).render(80).join("\n"));
	expect(render(card)).toContain("example-pool");
	expect(render(card)).not.toContain("Name is");
	expect(inventoryDetails(card)).not.toContain("Name is");
	expect(render({ ...card, rows: [], matched: 0 })).toContain("Name is example-pool");
	expect(render({ ...card, query: { ...query, columns: ["description"] }, rows: [["Fixture"]] })).toContain(
		"Name is example-pool",
	);
});

it("admits plain HTTP inventory before model authorization", () => {
	for (const question of ["List HTTP load balancers", "List all HTTP load balancers in the namespace"]) {
		expect(consoleInventoryIntent(question)).toMatchObject({
			kind: "list",
			namespaceScope: "selected",
		});
	}
	expect(consoleInventoryIntent("List HTTP load balancers in namespace demo")).toMatchObject({
		kind: "list",
		namespaceScope: "explicit",
		namespace: "demo",
	});
	expect(consoleInventoryIntent("List all HTTP load balancers")).toMatchObject({
		kind: "list",
		namespaceScope: "all",
	});
	expect(consoleInventoryIntent("List origin pools in namespace a and namespace b")).toMatchObject({
		kind: "clarify",
	});
});

it.each([false, true])("projects verified API Groups Elements counts with delegated=%s", async delegated => {
	const settings = Settings.isolated();
	const execution = captureNextContextExecution(settings);
	const origin = "https://fixture.console.ves.volterra.io";
	const base = origin + (delegated ? "/managed_tenant/fixture" : "");
	const tenantId = "fixture-tenant-id";
	const route = consoleInventoryRoute(iamCollections.apiGroups.route)!;
	const client = new XCSHApiClient({
		apiUrl: base,
		apiToken: "fixture-token",
		...(delegated && { delegatedTenant: { tenantId, routeName: "fixture" } }),
		fetch: async (input, init) => {
			expect(String(input)).toBe(`${base}/api/web/namespaces/system/api_groups?report_fields=elements`);
			expect(init?.method).toBe("GET");
			return Response.json({
				items: [
					{
						name: "observed",
						tenant: tenantId,
						spec: { elements: [{ name: "health-read" }, { name: "config-read" }] },
					},
					{ name: "empty", tenant: tenantId, spec: { elements: [] } },
					{ name: "unreported", tenant: tenantId, spec: {} },
				],
			});
		},
	});
	const query = newConsoleInventoryQuery(route);
	expect(query.columns).toEqual(["name", "elements", "status"]);
	const result = await readConsoleInventoryRoute(route, query, client, { tenantId }, settings, execution, signal);
	expect(result.rows).toEqual([
		["empty", "0", null],
		["observed", "2", null],
		["unreported", null, null],
	]);
	await initTheme();
	const card = new InventoryCardComponent({
		...result,
		query,
		version: 1,
		id: "api-groups-elements",
		scope: "fixture-context",
		title: "API Groups",
		breadcrumbs: route.breadcrumbs,
		tenant: "fixture",
	});
	expect(card.render(120).join("\n")).toContain("Elements");
});
