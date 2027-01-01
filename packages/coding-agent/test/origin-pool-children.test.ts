import { expect, test } from "bun:test";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import type { ThinkingConfig } from "@f5-sales-demo/pi-ai";
import type { ConsoleContext } from "../src/internal-urls/console-links";
import {
	type AnalyzeInventory,
	inventoryAnalysisModelOptions,
	inventoryReportText,
} from "../src/services/inventory-analysis";
import { readOriginPoolChildren } from "../src/services/origin-pool-children";
import { XCSHApiClient } from "../src/services/xcsh-api-client";

const scope = { tenant: "example-tenant", namespace: "example-app", secrets: ["fixture-token"] };
const poolName = "example-pool";
const signal = new AbortController().signal;
const owner = { kind: "origin_pool", name: poolName, namespace: scope.namespace, uid: "example-pool-uid" };
const endpoint = {
	kind: "endpoint",
	name: "example-endpoint",
	namespace: scope.namespace,
	tenant: scope.tenant,
	uid: "example-endpoint-uid",
};
const childList = (name: string, uid: string, ownership = owner) => ({
	name,
	uid,
	namespace: scope.namespace,
	tenant: scope.tenant,
	owner_view: ownership,
});
const named = (
	name: string,
	uid: string,
	spec: object,
	status: unknown[] = [],
	ownership: typeof owner | null = owner,
) => ({
	metadata: { name, namespace: scope.namespace },
	system_metadata: { tenant: scope.tenant, uid, owner_view: ownership },
	spec,
	status,
});

function fixture({
	denied = false,
	replaced = false,
	stale = true,
	extraReports = [] as unknown[],
	configured = [] as string[],
	clusterStatus = [] as unknown[],
	emptyEndpointStatus = false,
	emptyClusters = false,
	allPassing = false,
	checkSettingsDenied = false,
	failureReason = "fixture-token",
	failureDetail = "health_check_timed_out",
	discoveredAddress = "192.0.2.4",
	discoveredPort = 443,
	withDependencies = false,
	deniedNamespace = false,
	replacedCluster = false,
	secondEndpoint = false,
} = {}) {
	const gets: string[] = [];
	const client = new XCSHApiClient({
		apiUrl: "https://example.console.ves.volterra.io",
		apiToken: "fixture-token",
		async fetch(input, init) {
			expect(init?.method).toBe("GET");
			const url = new URL(String(input));
			const sourceNamespace = url.pathname.split("/")[4];
			const path =
				url.pathname === "/api/web/namespaces" ? "namespaces" : url.pathname.split("/").slice(5).join("/");
			gets.push(path);
			const row = (name: string, get_spec: object, system_metadata: object = {}) => ({
				name,
				namespace: sourceNamespace,
				tenant: scope.tenant,
				get_spec,
				system_metadata,
			});
			const cluster = { name: "example-cluster", namespace: scope.namespace, uid: "example-cluster-uid" };
			const pool = { name: poolName, namespace: scope.namespace, uid: owner.uid };
			switch (path) {
				case "namespaces":
					return Response.json({
						items: [
							{ name: "example-app", tenant: scope.tenant },
							...(withDependencies ? [{ name: "other-app", tenant: scope.tenant }] : []),
						],
					});
				case "http_loadbalancers": {
					if (sourceNamespace === "other-app" && deniedNamespace) return new Response(null, { status: 403 });
					if (!withDependencies || sourceNamespace !== "other-app") return Response.json({ items: [] });
					const front = row("frontend", {
						default_route_pools: [
							{ pool, endpoint_subsets: { region: "west" } },
							{ pool, endpoint_subsets: { region: "west" } },
						],
						active_service_policies: { policies: [{ name: "edge-policy", uid: "test-policy-uid" }] },
					});
					return Response.json({ items: [front] });
				}
				case "tcp_loadbalancers":
					return Response.json({
						items:
							withDependencies && sourceNamespace === scope.namespace
								? [row("frontend", { origin_pools_weights: [] }, { uid: "tcp-uid" })]
								: [],
					});
				case "routes":
					return Response.json({
						items:
							withDependencies && sourceNamespace === scope.namespace
								? [
										row(
											"generated-route",
											{ routes: [{ route_destination: { destinations: [{ cluster: [cluster] }] } }] },
											{ uid: "route-uid", owner_view: { kind: "virtual_host", uid: "host-uid" } },
										),
									]
								: [],
					});
				case "virtual_hosts":
					return Response.json({
						items:
							withDependencies && sourceNamespace === scope.namespace
								? [
										row(
											"generated-host",
											{ routes: [{ name: "generated-route", uid: "route-uid" }] },
											{
												uid: "host-uid",
												owner_view: {
													kind: "tcp_loadbalancer",
													name: "frontend",
													namespace: scope.namespace,
													uid: "tcp-uid",
												},
											},
										),
									]
								: [],
					});
				case "service_policys/edge-policy":
					return Response.json({
						metadata: { name: "edge-policy", namespace: "other-app" },
						system_metadata: { uid: "test-policy-uid", tenant: scope.tenant },
						spec: {},
					});
				case "origin_pools/example-pool":
					return Response.json(
						named(poolName, owner.uid, { port: 443, use_tls: {}, origin_servers: [{}] }, [], null),
					);
				case "endpoints":
					return Response.json({
						items: [
							childList(endpoint.name, endpoint.uid),
							...(secondEndpoint ? [childList("second-endpoint", "second-uid")] : []),
							...(stale
								? [
										childList("example-old-endpoint", "example-old-uid", {
											...owner,
											uid: "example-replaced-uid",
										}),
									]
								: []),
							childList("example-other-endpoint", "example-other-uid", {
								...owner,
								name: "example-other",
								uid: "example-other-pool-uid",
							}),
							{
								...childList("example-foreign-endpoint", "example-foreign-uid", {
									...owner,
									uid: "example-foreign-pool-uid",
									namespace: "example-other",
								}),
								namespace: "example-other",
							},
						],
					});
				case "clusters":
					if (denied) return new Response(null, { status: 403 });
					return Response.json({
						items: emptyClusters ? [] : [childList("example-cluster", "example-cluster-uid")],
					});
				case "clusters/example-cluster":
					return Response.json(
						named(
							"example-cluster",
							replacedCluster ? "wrong-cluster-uid" : "example-cluster-uid",
							{
								endpoints: [{ ...endpoint, uid: "" }],
								health_checks: configured.map(name => ({ name })),
								loadbalancer_algorithm: "ROUND_ROBIN",
								connection_timeout: 2000,
							},
							clusterStatus,
						),
					);
				case "healthchecks/example-check":
					if (checkSettingsDenied) return new Response(null, { status: 403 });
					return Response.json(
						named("example-check", "example-check-uid", {
							http_health_check: {
								path: "/ready?sample=fixture-query-value",
								expected_status_codes: ["200", "300-399"],
							},
							timeout: 3,
							interval: 15,
						}),
					);
				case "endpoints/second-endpoint":
					return Response.json(
						named("second-endpoint", "second-uid", { port: 8080 }, [
							{
								ver_status: [
									{
										site: "example-site",
										health_check_details: [
											{ health_check: { name: "example-check" }, health_status: "HEALTH_UP" },
										],
									},
								],
							},
						]),
					);
				case "endpoints/example-endpoint":
					return Response.json(
						named(
							endpoint.name,
							replaced ? "example-replaced-uid" : endpoint.uid,
							{ protocol: "TCP", port: 443, ip: "192.0.2.4" },
							emptyEndpointStatus
								? []
								: [
										{
											metadata: { vtrp_stale: false },
											conditions: [{ type: "Operational", status: "Installed" }],
											ver_status: ["example-site", "example-site-b", "example-site-c"].map(
												(site, index) => ({
													site,
													health_status: {
														"example-check-uid": allPassing || index < 2 ? "HEALTH_UP" : "HEALTH_DOWN",
													},
													discovered_ip: { ipv4: { addr: discoveredAddress } },
													discovered_port: discoveredPort,
													health_check_details: [
														{
															health_check: { name: "example-check" },
															health_status: allPassing || index < 2 ? "HEALTH_UP" : "HEALTH_DOWN",
															health_status_failure_reason: allPassing || index < 2 ? "" : failureReason,
															health_status_failure_details:
																allPassing || index < 2 ? "" : failureDetail,
														},
													],
												}),
											),
										},
										...extraReports,
									],
						),
					);
				default:
					return new Response(null, { status: 404 });
			}
		},
	});
	return {
		gets,
		document: (console?: ConsoleContext, analyze?: AnalyzeInventory) =>
			readOriginPoolChildren(
				client,
				poolName,
				scope.namespace,
				scope,
				() => {},
				signal,
				undefined,
				console,
				analyze,
			),
		read: async (check = () => {}, inventoryPort?: string) =>
			(await readOriginPoolChildren(client, poolName, scope.namespace, scope, check, signal, inventoryPort))
				.markdown,
	};
}

test("links only verified object pages in the selected Console context", async () => {
	for (const console of [
		{ base: "https://example.console.ves.volterra.io", mode: "direct" },
		{ base: "https://support.console.ves.volterra.io/managed_tenant/example-tenant", mode: "managed_support" },
	] as const) {
		const { markdown, consoleLinks } = await fixture().document({ ...console, namespace: "default" });
		expect(consoleLinks?.size).toBe(3);
		const titleHref = [...consoleLinks!].find(url => url.includes(`name=${poolName};`));
		expect(titleHref).toStartWith(`${console.base}/web/`);
		expect(titleHref).toContain("objectType=origin_pool");
		expect(markdown).toStartWith(`## [example-app/example-pool](<${titleHref}>)`);
		for (const name of [endpoint.name, "example-check"]) {
			const href = [...consoleLinks!].find(url => url.includes(`name=${name};`));
			expect(href).toStartWith(`${console.base}/web/`);
			expect(href).toContain("object-editor");
			expect(href).toContain("namespace=example-app");
			expect(markdown).toContain(`[${name}](<${href}>)`);
		}
		expect(markdown).toContain("| Clusters |\n| --- |\n| example-cluster |");
	}
	const denied = await fixture({ replaced: true, checkSettingsDenied: true }).document({
		base: "https://example.console.ves.volterra.io",
		mode: "direct",
	});
	expect(denied.consoleLinks?.size).toBe(1);
});

test("shows deduplicated configured dependencies through verified clusters, routes, and virtual hosts", async () => {
	const direct = { mode: "direct", base: "https://example.console.ves.volterra.io" } as const;
	const doc = await fixture({ withDependencies: true, stale: false }).document(direct);
	const report = inventoryReportText(doc.markdown);
	expect(report).toContain("| HTTP Load Balancers | other-app/frontend |");
	expect(report).toContain("| TCP Load Balancers | frontend |");
	expect(report).toContain("| Service Policies | other-app/edge-policy |");
	expect(report).toContain("| Origin Server Subsets | other-app/frontend → example-pool · region=west |");
	expect(report).not.toContain("generated-route");
	expect(report).not.toContain("generated-host");
	expect(report).not.toContain("Partial resource coverage");
	expect(doc.markdown).toContain("[other-app/frontend](<https://example.console.ves.volterra.io/");
	expect(doc.markdown).toMatch(
		/\[frontend\]\(<https:\/\/example\.console\.ves\.volterra\.io\/[^>]+\/tcp_loadbalancers>\)/,
	);
	expect(doc.markdown).toMatch(
		/\[other-app\/edge-policy\]\(<https:\/\/example\.console\.ves\.volterra\.io\/[^>]+\/service_policies>\)/,
	);

	const incomplete = inventoryReportText(
		(
			await fixture({
				withDependencies: true,
				deniedNamespace: true,
				stale: false,
			}).document()
		).markdown,
	);
	expect(incomplete).toContain("| TCP Load Balancers | frontend |");
	expect(incomplete).not.toContain("| HTTP Load Balancers |");
	expect(incomplete.match(/Partial resource coverage/g)).toHaveLength(1);

	const replaced = (
		await fixture({
			withDependencies: true,
			replacedCluster: true,
			stale: false,
		}).document()
	).markdown;
	expect(replaced).toContain("| HTTP Load Balancers | other-app/frontend |");
	expect(replaced).not.toContain("| TCP Load Balancers |");
	expect(replaced.match(/Partial resource coverage/g)).toHaveLength(1);
	expect((await fixture({ stale: false }).document()).markdown).not.toContain("### Used by");
});

test("sends the complete sanitized Origin Pool sidebar and keeps site counts scoped by endpoint and check", async () => {
	const direct = { mode: "direct", base: "https://example.console.ves.volterra.io" } as const;
	const doc = await fixture({ withDependencies: true, secondEndpoint: true }).document(direct, async analysis => {
		expect(analysis.resourceLabel).toBe("Origin Pool");
		const input = analysis.prepare().messages[0];
		if (input?.role !== "user" || typeof input.content !== "string") throw new Error("Expected a sidebar report");
		expect(input.content).not.toMatch(/console\.ves|fixture-token|fixture-query-value/);
		const { report, evidence } = JSON.parse(input.content);
		expect(report).toBe(inventoryReportText(doc.markdown));
		expect(evidence.dependencies).toMatchObject({
			resourceCounts: { "HTTP Load Balancers": 1, "TCP Load Balancers": 1, "Service Policies": 1 },
			resourceNames: { "HTTP Load Balancers": ["other-app/frontend"], "TCP Load Balancers": ["frontend"] },
			policyAttachments: [
				{ loadBalancer: "other-app/frontend", policy: "other-app/edge-policy", attachment: "selected" },
			],
			subsetSelections: [{ loadBalancer: "other-app/frontend", pool: "example-pool", labels: ["region=west"] }],
		});
		expect(evidence.endpoints).toMatchObject([
			{
				name: "example-endpoint",
				reportingSites: 3,
				probes: [
					{
						check: "example-check",
						siteCounts: { passing: 2, failing: 1 },
						settings: [
							["Probe", "HTTP GET /ready"],
							["Response timeout", "3 s"],
							["Interval", "15 s"],
							["Expected HTTP status", "200, 300-399"],
						],
					},
				],
			},
			{
				name: "second-endpoint",
				reportingSites: 1,
				probes: [{ check: "example-check", siteCounts: { passing: 1 } }],
			},
		]);
		return analysis.render(
			JSON.stringify({
				relationships: "other-app/frontend selects other-app/edge-policy.",
				configuration: "Backend port 443 with TLS enabled.",
			}),
		);
	});
	const summary = await doc.analyze?.(signal);
	expect(summary).toContain(
		"example-endpoint · example-check · 3 reporting sites: 1 failing and 2 passing · Health check timed out",
	);
	expect(summary).toContain("second-endpoint · example-check · 1 reporting site: 1 passing.");
	expect(summary).toContain("Health check timed out");
	expect(summary).toContain("Endpoint example-endpoint · Operational Installed.");
	expect(summary).not.toContain("Endpoint second-endpoint ·");
	expect(summary).toContain("other-app/frontend selects other-app/edge-policy");
	expect(summary).toContain("example-check · HTTP GET /ready · Response timeout 3 s · Interval 15 s");
	expect(summary?.match(/HTTP GET \/ready/g)).toHaveLength(1);
	expect(doc.markdown).toContain("example-site-c");
});

test("summarizes verified Origin Pool evidence when model analysis is unavailable", async () => {
	const candidates: AnalyzeInventory[] = [
		async analysis => analysis.render("The provider returned an incomplete response."),
		async () => undefined,
		async () => {
			throw new Error("Provider unavailable");
		},
	];
	for (const analyze of candidates) {
		const doc = await fixture({ withDependencies: true }).document(undefined, analyze);
		const summary = await doc.analyze?.(signal);
		expect(summary).toContain("1 verified endpoint");
		expect(summary).toContain("Backend port: 443");
		expect(summary).toContain("TLS: enabled");
		expect(summary).toContain("1 failing and 2 passing");
		expect(summary).toContain("Interval 15 s");
		expect(summary).not.toContain("fixture-token");
	}
});

test("does not return fallback analysis from an aborted Origin Pool request", async () => {
	const controller = new AbortController();
	const doc = await fixture().document(undefined, async () => {
		controller.abort();
		return undefined;
	});
	await expect(doc.analyze?.(controller.signal)).rejects.toThrow();
});

test("renders verified children, configuration and site status together", async () => {
	const { gets, read } = fixture();
	const report = await read();
	expect(report).toContain("## example-app/example-pool");
	expect(report).toContain("### Endpoints");
	expect(report).not.toContain("### Clusters");
	expect(report).toContain(`| Name | ${endpoint.name} |`);
	expect(report).toContain("| Site reports | 3 |");
	expect(report).toContain("| Clusters |\n| --- |\n| example-cluster |");
	expect(report.match(/example-endpoint/g)).toHaveLength(1);
	expect(report).toContain("| Address | 192.0.2.4 |");
	expect(report).toContain("| Port | 443 |");
	expect(report).not.toMatch(/Load-balancing algorithm|Endpoint selection|2000 ms/);
	expect(report).not.toContain("No status reports returned");
	expect(report).not.toContain("### Reported status");
	expect(report).toContain("example-site");
	expect(report.match(/Operational Installed/g)).toHaveLength(1);
	expect(report.match(/192\.0\.2\.4/g)).toHaveLength(1);
	expect(report).toContain("| Expected HTTP status | 200, 300-399 |\n\n1 failing · 2 passing\n\n|  |  |");
	expect(report).toContain("| Passing | example-site, example-site-b |");
	expect(report).toMatch(/\| Failing \| \*\*Health check timed out[^\n]+example-site-c/);
	expect(report.match(/example-site-c/g)).toHaveLength(1);
	expect(report).toContain("example-check");
	expect(report.match(/Health check timed out/g)).toHaveLength(1);
	expect(report).toContain("|  |  |\n| --- | --- |\n| Probe | HTTP GET /ready |");
	expect(report).toContain("|  |  |\n| --- | --- |\n| Failing |");
	expect(report).not.toMatch(/\| (?:Field \| Value|Setting \| Value|Result \| Sites)/);
	expect(report).toContain("| Response timeout | 3 s |");
	expect(report).toContain("| Interval | 15 s |");
	expect(report).not.toContain("fixture-query-value");
	expect(report).not.toContain("fixture-token");
	expect(report).not.toContain("example-other-endpoint");
	expect(report).not.toContain("example-old-endpoint");
	expect(report).toContain("Partial coverage");
	expect(gets).toEqual([
		"origin_pools/example-pool",
		"namespaces",
		"endpoints",
		"clusters",
		"endpoints/example-endpoint",
		"clusters/example-cluster",
		"http_loadbalancers",
		"tcp_loadbalancers",
		"routes",
		"healthchecks/example-check",
	]);
});

test("preserves accessible collections and rejects details for replaced child identities", async () => {
	const report = await fixture({ denied: true, replaced: true }).read();
	expect(report).toContain("XC could not read this collection");
	expect(report).toContain("could not verify the current child identity");
	expect(report).not.toContain("192.0.2.4");
	expect(report).not.toContain("No child objects returned");
});

test("checks the original context before reading named child details", async () => {
	const { gets, read } = fixture();
	await expect(
		read(() => {
			if (gets.length >= 3) throw new Error("context changed");
		}),
	).rejects.toThrow("context changed");
	expect(gets).toEqual(["origin_pools/example-pool", "namespaces", "endpoints", "clusters"]);
});

test("ignores unrelated namespace rows while preserving the verified child", async () => {
	const report = await fixture({ stale: false }).read();
	expect(report).toContain("example-endpoint");
	expect(report).not.toContain("example-foreign-endpoint");
	expect(report).not.toContain("Partial coverage");
});

test("keeps mixed, stale and missing health check results distinct by site", async () => {
	const reportFor = (site: string, state?: string, stale = false) => ({
		metadata: { vtrp_stale: stale },
		ver_status: [
			{
				site,
				health_check_details: state ? [{ health_check: { name: "example-check" }, health_status: state }] : [],
			},
		],
	});
	const { read } = fixture({
		extraReports: [
			reportFor("example-site", "UNHEALTHY"),
			reportFor("example-missing"),
			reportFor("example-stale", "HEALTHY", true),
		],
		configured: ["example-alternate"],
	});
	const report = await read();
	expect(report).toContain("Health checks by site");
	expect(report).toContain("| Conflicting results · Failing / Passing | example-site |");
	expect(report).toMatch(/\| Failing \| \*\*Health check timed out[^\n]+example-site-c/);
	expect(report).toContain("| Passing | example-site-b |");
	expect(report).toContain("| No result | example-missing |");
	expect(report).toContain("| Stale | example-stale | Last reported Passing |");
	expect(report).toContain("4 without results · 1 stale");
	expect(report).not.toContain("fixture-token");
});

test("omits a matching inventory port and keeps a different endpoint port", async () => {
	const { read } = fixture();
	const matching = await read(() => {}, "443");
	expect(matching).toContain("| Address | 192.0.2.4 |");
	expect(matching).not.toContain("| Port |");
	const different = await read(() => {}, "8443");
	expect(different).toContain("| Port | 443 |");
});

test.each([
	["192.0.2.5", 443, "192.0.2.5"],
	["192.0.2.4", 8443, "port 8443"],
	["192.0.2.5", 8443, "192.0.2.5 · port 8443"],
] as const)(
	"shows only changed destination fields for %s and port %s",
	async (discoveredAddress, discoveredPort, expected) => {
		const report = await fixture({ discoveredAddress, discoveredPort }).read();
		expect(report).toContain(`| Discovered destination | ${expected} |`);
	},
);

test("hides verified empty collections and metadata-only status sections", async () => {
	const { read } = fixture({
		emptyEndpointStatus: true,
		clusterStatus: [{ metadata: { vtrp_stale: true } }],
	});
	const report = await read();
	expect(report).toContain("| Clusters |\n| --- |\n| example-cluster |");
	expect(report).not.toContain("Reported status");
	expect(report).not.toContain("| Site reports |");
	expect(report).not.toContain("Site unavailable");

	const noClusters = await fixture({ emptyClusters: true }).read();
	expect(noClusters).not.toContain("### Clusters");
	expect(noClusters).not.toContain("| Clusters |");
	expect(noClusters).toContain("Health checks by site");
});

test("keeps a Cluster status section with a reported condition", async () => {
	const { read } = fixture({
		emptyEndpointStatus: true,
		clusterStatus: [{ conditions: [{ type: "Operational", status: "Installed" }] }],
	});
	const report = await read();
	expect(report).toContain(
		"### Clusters\n\n|  |  |\n| --- | --- |\n| Name | example-cluster |\n| Conditions | Operational Installed |",
	);
	expect(report).not.toContain("### Reported status");
	expect(report).not.toContain("Site unavailable");
});

test("shows reported failure evidence when check settings are unavailable", async () => {
	const { read } = fixture({ checkSettingsDenied: true });
	const report = await read();
	expect(report).toContain("Health check timed out");
	expect(report).toContain("1 failing · 2 passing");
	expect(report).not.toContain("Response timeout");
});

test.each([
	["health_check_time_out", "health_check_timed_out", "Health check timed out"],
	["Health check timed out", "health_check_time_out", "Health check timed out"],
	["health_check_time_out", "No response headers received", "No response headers received · Health check timed out"],
])("renders the timeout once for reason %s and detail %s", async (failureReason, failureDetail, diagnostic) => {
	const report = await fixture({ failureReason, failureDetail }).read();
	expect(report).toContain(`| Failing | **${diagnostic}** · example-site-c |`);
});

test("reads probe settings only for a currently failing check", async () => {
	const { gets, read } = fixture({ allPassing: true });
	const report = await read();
	expect(report).toContain("| Passing (3) | example-site, example-site-b, example-site-c |");
	expect(report).not.toContain("\n| Sites |");
	expect(report).not.toContain("| Response timeout |");
	expect(gets.some(path => path.startsWith("healthchecks/"))).toBeFalse();
});

test("reserves bounded completion space for reasoning Origin Pool utility routes", async () => {
	const vertex = {
		id: "gemini-helium",
		provider: "google-vertex",
		api: "google-vertex",
		reasoning: true,
		maxTokens: 8192,
	} as const;
	const flashThinking: ThinkingConfig = {
		mode: "effort",
		defaultLevel: "low",
		supportedLevels: [
			{ effort: "none", description: "No thinking" },
			{ effort: "low", description: "Low thinking" },
		],
	};
	const abliteration = {
		...vertex,
		id: "abliterated-model-large-flash",
		provider: "abliteration",
		api: "openai-completions",
		thinking: flashThinking,
	} as const;
	const liteLLM = { ...vertex, provider: "litellm", api: "openai-responses" } as const;
	const options: ReturnType<typeof inventoryAnalysisModelOptions>[] = [];
	const doc = await fixture().document(undefined, async analysis => {
		options.push(
			inventoryAnalysisModelOptions({ resourceLabel: "Health Check" }, vertex),
			inventoryAnalysisModelOptions(analysis, liteLLM),
			inventoryAnalysisModelOptions(analysis, { ...vertex, reasoning: false }),
			inventoryAnalysisModelOptions(analysis, vertex),
			inventoryAnalysisModelOptions(analysis, { ...vertex, maxTokens: 900 }),
			inventoryAnalysisModelOptions(analysis, abliteration),
			inventoryAnalysisModelOptions(analysis, { ...abliteration, id: "abliterated-model-large-flash-v2" }),
			inventoryAnalysisModelOptions(analysis, { ...abliteration, provider: "other-provider" }),
			inventoryAnalysisModelOptions(analysis, { ...abliteration, thinking: undefined }),
			inventoryAnalysisModelOptions({ resourceLabel: "Health Check" }, abliteration),
		);
		return analysis.fallback?.();
	});
	expect(await doc.analyze?.(signal)).toContain("Configured origin servers");
	expect(options.map(option => [option.maxTokens, option.thinkingLevel])).toEqual([
		[540, ThinkingLevel.Low],
		[540, ThinkingLevel.Low],
		[540, ThinkingLevel.Low],
		[2048, ThinkingLevel.Low],
		[900, ThinkingLevel.Low],
		[540, ThinkingLevel.Off],
		[540, ThinkingLevel.Low],
		[540, ThinkingLevel.Low],
		[540, ThinkingLevel.Low],
		[540, ThinkingLevel.Low],
	]);
});
