import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { sliceByColumn, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { ConsoleInventoryRoute, InventoryNavigationNode } from "../src/internal-urls/console-inventory-types";
import type { ConsoleAccess } from "../src/internal-urls/console-link-types";
import { consoleInventoryRoutes, isInventoryCollectionReport } from "../src/services/console-inventory";
import { documentedInventoryReportContract } from "../src/services/documented-inventory-contract";
import type { InventoryCard } from "../src/services/http-load-balancer-inventory";
import { iamElementsPath, iamListPath } from "../src/services/xcsh-iam-paths";
import type { FileEntry } from "../src/session/session-manager";
import { inventoryNavigation } from "../src/slash-commands/inventory-navigation";
import { credentials, type namespaceFixture } from "./context-namespace-uat-fixture";
import { documentedReportFixture } from "./documented-inventory-fixture";
import { remainingSharedReportFixtures } from "./shared-report-fixtures";

type Fixture = ReturnType<typeof namespaceFixture>;
type Handler = NonNullable<Fixture["options"]["inventoryInteraction"]>;
type Terminal = {
	screen(): string;
	resize?: (columns: number, rows: number) => void;
	send(...keys: string[]): void;
	wait(label: string, match: (view: string) => boolean, timeout?: number): Promise<unknown>;
};
type InventoryRoute = ConsoleInventoryRoute & { reader: NonNullable<ConsoleInventoryRoute["reader"]> };
type Case = { route: InventoryRoute; command: string; namespace: string; subject: string };
type Outcome =
	| "document-with-summary"
	| "document"
	| "summary-unavailable"
	| "placeholder"
	| "unavailable"
	| "no-row-link"
	| "empty"
	| "coverage"
	| "list-failed"
	| "interaction-inconclusive";
type Receipt = {
	route: string;
	command: string;
	mode: ConsoleAccess;
	namespace: string;
	list: "verified" | "coverage" | "failed";
	rowActivated: boolean;
	expectedReportMarkers: string[];
	matchedReportMarkers: string[];
	summaryRequests: number;
	fixtureFailures: string[];
	narrowView: boolean;
	selectedReportIdentity?: boolean;
	outcome: Outcome;
};

function casesFromNavigation(): Case[] {
	const byId = new Map(
		consoleInventoryRoutes()
			.filter((route): route is InventoryRoute => !!route.reader)
			.map(route => [route.id, route]),
	);
	const cases: Case[] = [];
	const seen = new Set<string>();
	const traverse = (nodes: readonly InventoryNavigationNode[], prefix: readonly string[]) => {
		for (const node of nodes) {
			const segments = [...prefix, node.segment];
			const route = node.routeId && byId.get(node.routeId);
			if (route) {
				assert(!seen.has(route.id), "Duplicate implemented route");
				seen.add(route.id);
				const namespace =
					route.scope.kind === "namespace"
						? "app-common"
						: route.scope.kind === "fixed"
							? route.scope.namespace
							: "";
				const command = [
					"/inventory",
					...segments,
					...(route.scope.kind === "namespace" ? ["--namespace", namespace] : []),
				].join(" ");
				const subject =
					route.reader.kind === "namespaces"
						? "app-common"
						: route.reader.kind === "quotas"
							? "fixture-quota"
							: route.id === wrappedFixtureRoute
								? "uat-service-policy-rule-with-an-extra-long-name-for-wrapped-report-selection"
								: `uat-${route.id.slice(-9)}`;
				cases.push({ route, command, namespace, subject });
			}
			if (node.children) traverse(node.children, segments);
		}
	};
	traverse(inventoryNavigation, []);
	assert.equal(cases.length, byId.size, "A supported reader is absent from inventory navigation");
	return cases;
}

const reportValue = "Verified inventory fixture";
const privateFixture = "inventory-fixture-secret-marker";
const certificateIssuerKind = "acme_issuer";
const missing = "Resource details will appear here.";
const wrappedFixtureRoute = "route-b0956d1e2591934eea7e";

function listPath(item: Case) {
	const reader = item.route.reader;
	switch (reader.kind) {
		case "iam":
			return iamListPath(reader.collection, false).split("?")[0]!;
		case "namespaces":
			return "/api/web/namespaces";
		case "http-load-balancers":
			return `/api/config/namespaces/${item.namespace}/http_loadbalancers`;
		case "quotas":
			return "/api/web/namespaces/system/quota/usage";
		case "support":
			return "/api/web/namespaces/system/customer_supports";
		default:
			return reader.path.replace("{namespace}", item.namespace);
	}
}

function serviceFixture(item: Case, mode: ConsoleAccess): Handler {
	const reader = item.route.reader;
	const path = listPath(item);
	return ({ url, path: received, method, route, tenant, hasNamespace }) => {
		const tenantRoute = mode === "managed_support" ? "alpha" : "operating";
		const reportQuery = reader.kind === "reports-history" && received === path && method === "POST";
		if (route !== tenantRoute || (method !== "GET" && !reportQuery)) return;
		if (reader.kind === "namespaces" && received === `/api/web/namespaces/${item.subject}`)
			return Response.json({
				metadata: { name: item.subject, namespace: "system", disable: false, description: reportValue },
				system_metadata: { tenant },
				spec: {},
			});
		// Preserve the fixture's real namespace binding checks.
		if (received === "/api/web/namespaces" || /^\/api\/web\/namespaces\/[a-z0-9-]+$/.test(received)) return;
		const ns = item.namespace || "system";
		const detailKind = reader.kind === "collection" ? reader.detail?.objectKind : undefined;
		const configuredReference = { name: "reference-site", namespace: ns, tenant };
		const settings: Record<string, object> = {
			certificate: { manual: {} },
			[certificateIssuerKind]: {
				server: `https://acct:${privateFixture}@issuer.example.test/directory?key=${privateFixture}`,
				email: [`${privateFixture}@example.test`],
				external_account_binding: { key_id: privateFixture },
			},
			certificate_chain: { certificate_url: privateFixture },
			trusted_ca_list: { trusted_ca_url: privateFixture },
			container_registry: {
				registry: `https://user:${privateFixture}@registry.example.test/team?key=${privateFixture}`,
				user_name: privateFixture,
			},
			global_log_receiver: {
				http_receiver: { url: `https://logs.example.test/ingest?key=${privateFixture}` },
				ns_current: {},
				request_logs: {},
			},
			public_ip: { virtual_sites: [configuredReference] },
			route: { routes: [{ route_direct_response: { response_code: 200 }, match: [{ http_method: "GET" }] }] },
			virtual_site: { site_type: "CUSTOMER_EDGE", site_selector: { expressions: ["region=west"] } },
			workload_flavor: { memory: "1024", ephemeral_storage: "2048" },
			app_type: { features: [{ type: "BUSINESS_LOGIC_MARKUP" }] },
			secret_policy: { rule_list: { rules: [{ metadata: { name: "fixture-rule" }, spec: { action: "ALLOW" } }] } },
			service_policy: { rule_list: { rules: [{ metadata: { name: "fixture-rule" }, spec: { action: "DENY" } }] } },
			network_policy: {
				endpoint: { any: {} },
				rules: { ingress_rules: [{ action: "ALLOW", all_tcp_traffic: {} }], egress_rules: [] },
			},
			network_policy_rule: { action: "ALLOW", protocol: "TCP", ports: ["8080-8090"] },
			secret_policy_rule: { action: "DENY", client_name: privateFixture },
			service_policy_rule: { action: "ALLOW", http_method: { methods: ["PATCH"] }, log_rule_evaluation: true },
			malicious_user_mitigation: {
				mitigation_type: {
					rules: [{ threat_level: { medium: {} }, mitigation_action: { captcha_challenge: {} } }],
				},
			},
		};
		const spec = {
			domains: ["inventory.example.test"],
			blocking: {},
			any_server: {},
			routes: [],
			rules: [{}],
			http: { port: 8080 },
			listen_port: 8443,
			idle_timeout: 4000,
			hash_policy_choice_round_robin: {},
			origin_pools_weights: [],
			port: 8443,
			http_health_check: { path: "/ready" },
			timeout: 3,
			interval: 5,
			healthy_threshold: 2,
			unhealthy_threshold: 2,
			report_generation_status: "SUCCESS",
			report_delivery_status: "DELIVERED",
			sent_time: "2030-01-01T00:00:00Z",
			tenant_id: "fixture-allowed-id",
			allowed_groups: [{ name: "fixture-group" }],
			status: "ACTIVE",
			infos: [
				{ common_name: "inventory.example.test", expiry: "2030-01-01T00:00:00Z", subject_alternative_names: [] },
			],
			ip: "192.0.2.9",
			memory: 1024,
			vcpus: 2,
			algo: "FIRST_MATCH",
			site_type: "EDGE",
			elements: [{ name: "inventory-read", namespace: "system" }],
			write_only_secret: privateFixture,
			...settings[detailKind ?? ""],
			...(detailKind && item.route.workspace === "shared-configuration"
				? remainingSharedReportFixtures(ns, tenant, privateFixture)[detailKind]?.spec
				: undefined),
		};
		const iamAccount = `private-inventory-account@example.test`;
		const assignments = [{ namespace: "app-common", role: item.subject }];
		const row = {
			name: item.subject,
			namespace: ns,
			tenant,
			metadata: { name: item.subject, namespace: ns, description: reportValue },
			system_metadata: { tenant, uid: item.subject },
			get_spec: spec,
			spec,
			display_name: "Fixture group",
			description: reportValue,
			sync_mode: "LOCAL",
			usernames: [iamAccount],
			api_groups: ["inventory-api"],
			namespace_roles: assignments,
			namespace_access: { namespace_role_map: { "app-common": { names: ["fixture-reader"] } } },
			user_group_names: ["fixture-group"],
			group_names: ["fixture-group"],
			active: true,
			type: "API_TOKEN",
			user_email: iamAccount,
			create_timestamp: "2022-01-01T00:00:00Z",
			expiry_timestamp: "2090-01-01T00:00:00Z",
			first_name: "Fixture",
			last_name: "User",
			email: iamAccount,
			disabled: false,
			domain_owner: false,
			last_login_timestamp: "2026-01-01T00:00:00Z",
		};
		if (reader.kind === "iam" && reader.collection === "roles") {
			if (received === iamListPath("users", false))
				return Response.json({ items: [{ ...row, name: "fixture-user", metadata: undefined }] });
			if (received === iamListPath("groups", false))
				return Response.json({ user_groups: [{ ...row, name: "fixture-group", metadata: undefined }] });
		}
		if (reader.kind === "iam" && reader.collection === "apiGroups" && received === iamElementsPath.split("?")[0])
			return Response.json({
				items: [
					{
						name: "inventory-read",
						namespace: "system",
						tenant,
						get_spec: { methods: ["GET"], path_regex: "/inventory/.*" },
					},
				],
			});
		if (received === path) {
			if (reader.kind === "collection" && reader.arrayField)
				return Response.json({
					[reader.arrayField]: [
						{ key: item.subject, value: "fixture", description: reportValue, namespace: ns, tenant },
					],
				});
			if (reader.kind === "iam")
				return Response.json({
					[reader.collection === "groups" ? "user_groups" : "items"]: [row],
				});
			if (reader.kind === "reports-history") return Response.json({ reports_list: [row] });
			if (reader.kind === "support")
				return Response.json({
					items: [
						{
							...row,
							get_spec: {
								subject: "Private inventory support matter",
								status: "STATUS_OPEN",
								priority: "P2",
								author_name: iamAccount,
							},
						},
					],
				});
			if (reader.kind === "quotas")
				return Response.json({ objects: { [item.subject]: { usage: { current: 1 }, limit: { maximum: 10 } } } });
			if (reader.kind === "openapi-files") {
				const root = mode === "managed_support" ? "https://alpha.console.ves.volterra.io" : url.origin;
				return Response.json({
					items: [
						{
							name: `${ns}/${item.subject}`,
							tenant,
							versions: [
								{
									version: "v1-30-01-01",
									url: `${root}${path}/${item.subject}/v1-30-01-01`,
									latest_version: true,
									creation_timestamp: "2030-01-01T00:00:00Z",
									description: reportValue,
								},
							],
						},
					],
				});
			}
			return Response.json({ items: [row] });
		}
		if (received === `${path}/${item.subject}`) {
			const report = documentedInventoryReportContract(item.route);
			const documented = report && documentedReportFixture(report.operation, ns, tenant, credentials.delegated);
			return Response.json(documented ? { ...row, ...documented.object } : row);
		}
		if (reader.kind === "quotas" && received === "/api/web/namespaces/system/quota/limits")
			return Response.json({ quota_limits: { [item.subject]: 10 } });
		// Scoped discovery companions are read-only and deliberately empty.
		const companion =
			/^\/api\/(?:config|data)\/namespaces\/([^/]+)\/(?:endpoints|clusters|origin_pools|http_loadbalancers|tcp_loadbalancers|routes|virtual_hosts|api_definitions|service_policys)(?:\?.*)?$/.exec(
				received,
			);
		if (companion && hasNamespace(companion[1]!)) return Response.json({ items: [] });
	};
}

function lastInventory(entries: readonly FileEntry[], previous: ReadonlySet<string>, routeId: string) {
	const entry = entries.findLast(
		e => e.type === "custom_message" && e.customType === "xcsh-inventory" && !previous.has(e.id),
	);
	if (entry?.type !== "custom_message") return;
	const card = entry.details as InventoryCard | undefined;
	if (card?.query.routeId === routeId) return { card, id: entry.id };
}

async function waitForInventory(read: () => Promise<FileEntry[]>, previous: ReadonlySet<string>, routeId: string) {
	const limit = performance.now() + 5_000;
	do {
		const result = lastInventory(await read(), previous, routeId);
		if (result) return result;
		await Bun.sleep(25);
	} while (performance.now() < limit);
}

function clickSubject(app: Terminal, visibleName: string, button = 0) {
	const lines = app.screen().split("\n");
	const row = lines.findLastIndex(line => line.includes(visibleName));
	if (row < 0) return false;
	const column = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf(visibleName))) + 1;
	app.send(`\x1b[<${button};${column};${row + 1}M`, `\x1b[<${button};${column};${row + 1}m`);
	return true;
}

function expectedMarkers(item: Case): string[] {
	const reader = item.route.reader;
	if (reader.kind === "http-load-balancers") return ["Listener", "8080", "inventory.example.test"];
	if (reader.kind === "openapi-files") return ["Versions", "v1-30-01-01"];
	if (reader.kind === "iam")
		return {
			apiGroups: ["API group elements", "inventory-read"],
			groups: ["Fixture group", "LOCAL", "Members"],
			roles: ["inventory-api", "fixture-group", "app-common"],
			serviceCredentials: ["fixture-group", "API_TOKEN", "Expiry date"],
			tenantAccess: ["Allowed Groups", "fixture-allowed-id"],
			users: ["Fixture User", "Last login"],
		}[reader.collection];
	if (reader.kind === "namespaces") return [reportValue, "Enabled"];
	if (reader.kind === "quotas") return ["Usage", "Maximum", "10"];
	if (reader.kind === "support") return ["Private inventory support matter", "Open"];
	if (reader.kind === "reports-history") return ["SUCCESS", "DELIVERED", "Sent"];
	if (reader.kind === "collection" && reader.arrayField) return ["Key", reportValue];
	if (reader.kind === "collection" && reader.path.endsWith("/api_credentials"))
		return ["API_TOKEN", "Expiry date", "2090-01-01"];
	if (reader.kind !== "collection") return [];
	const name = reader.path.split("/").at(-1);
	if (name === "healthchecks")
		return process.env.XCSH_INVENTORY_UAT_INVALID_HEALTH_SUMMARY === "1"
			? ["Probe", "HTTP", "Site-level probe outcomes are unavailable."]
			: ["Probe", "HTTP"];
	if (name === "origin_pools") return ["8443"];
	if (name === "tcp_loadbalancers") return ["Listener", "8443", "Origin pools"];
	if (name === "udp_loadbalancers") return ["Listener", "8443", "Round Robin", "4000 ms"];
	if (name === "app_firewalls") return ["Enforcement mode", "Blocking"];
	if (name === "rate_limiter_policys") return ["Rules", "Reverse usage coverage"];
	if (item.route.workspace !== "shared-configuration" || !reader.detail) return [];
	const followUp = remainingSharedReportFixtures(item.namespace, "fixture", privateFixture)[reader.detail.objectKind];
	if (followUp) return followUp.markers;
	const detailMarkers: Record<string, string[]> = {
		certificate: ["Certificate type", "Manual"],
		[certificateIssuerKind]: ["Directory origin", "https://issuer.example.test"],
		certificate_chain: ["Public certificate information", "inventory.example.test"],
		trusted_ca_list: ["Public certificate information", "inventory.example.test"],
		container_registry: ["Registry host", "registry.example.test"],
		global_log_receiver: ["Receiver type", "Current namespace", "Requests"],
		public_ip: ["Virtual Sites", "reference-site"],
		route: ["Ordered routes", "Direct response"],
		virtual_site: ["Site selector", "region=west"],
		workload_flavor: ["Ephemeral Storage", "2048"],
		app_type: ["Configured features", "BUSINESS_LOGIC_MARKUP"],
		secret_policy: ["Ordered rules", "ALLOW"],
		service_policy: ["Ordered rules", "DENY"],
		network_policy: ["Ordered ingress rules", "ALLOW"],
		network_policy_rule: ["Configured ports", "8080-8090"],
		secret_policy_rule: ["Client match", "Explicit client name"],
		service_policy_rule: ["Configured HTTP methods", "PATCH"],
		malicious_user_mitigation: ["Mitigation rules", "Medium"],
	};
	return detailMarkers[reader.detail.objectKind] ?? [reportValue];
}

const reportCells = /[│|] ([^│|]*) [│|] ([^│|]*) [│|]\s*$/;

function visibleReportColumns(view: string): string[][] {
	const columns: string[][] = [[], []];
	for (const line of view.split("\n")) {
		const cells = reportCells.exec(line);
		if (!cells) {
			for (const column of columns) column.push("│");
			continue;
		}
		columns[0]!.push(cells[1]!.trim());
		columns[1]!.push(cells[2]!.trim());
	}
	return columns;
}

function reportRows(view: string) {
	const rows: string[] = [];
	let label = "";
	let value = "";
	for (const line of view.split("\n")) {
		const cells = reportCells.exec(line);
		if (cells) {
			label += cells[1]!.replace(/\s+/g, "");
			value += cells[2]!.replace(/\s+/g, "");
		} else {
			if (label) rows.push(`${label}│${value}`);
			label = "";
			value = "";
		}
	}
	return rows;
}

function observedSidebar(view: string): Outcome | undefined {
	if (view.includes(missing)) return "placeholder";
	if (/could not read the resource|could not find this resource|could not find this [A-Z]+ load balancer/i.test(view))
		return "unavailable";
	if (view.includes("Summary is unavailable")) return "summary-unavailable";
	if (/Generating summary/.test(view)) return;
	if (/\bSummary\b/.test(view)) return "document-with-summary";
	if (view.includes(reportValue) || /Origin pools|Enforcement mode|### Versions|Local Status/i.test(view))
		return "document";
}

export async function inventoryCoverageInteractions(
	fixture: Fixture,
	app: Terminal,
	read: () => Promise<FileEntry[]>,
	output: string,
	source: string,
	dimensions: { columns: number; rows: number },
) {
	const routes = consoleInventoryRoutes().filter(route => !route.reader);
	assert.ok(routes.length, "No catalog-only destinations were planned");
	const receipts: { route: string; mode: ConsoleAccess; note: string; rowRequests: 0 }[] = [];
	const flatten = (value: string) => value.replace(/[│┃]/g, " ").replace(/\s+/g, " ").trim();
	try {
		for (const mode of ["direct", "managed_support"] as const) {
			if (mode === "managed_support") {
				app.send("/tenant alpha@alpha-id", "\r");
				await app.wait(
					"managed scope",
					view => view.includes(":alpha:") || view.includes("Tenant Overview · alpha"),
					12_000,
				);
				if (app.screen().includes("Apply model family")) {
					app.send("\x1b");
					await app.wait("closed provider picker", view => !view.includes("Apply model family"));
				}
			}
			for (const route of routes) {
				const previous = new Set(
					(await read()).flatMap(entry => (entry.type === "custom_message" ? [entry.id] : [])),
				);
				const start = fixture.requests.length;
				const modelStart = fixture.modelRequests.length;
				const namespace = route.scope.kind === "namespace" ? " --namespace app-common" : "";
				app.send(`/inventory --route ${route.id}${namespace}`, "\r");
				const emitted = await waitForInventory(read, previous, route.id);
				assert.ok(emitted, `${mode} ${route.id}: no fresh coverage card`);
				const { card } = emitted;
				const note = route.unavailable ?? "This Console destination has no verified list reader.";
				assert.equal(card.state, "coverage", `${mode} ${route.id}: expected coverage`);
				assert.equal(card.note, note);
				assert.deepEqual(card.rows, []);
				if (mode === "managed_support") assert.equal(card.tenant, "alpha");
				assert.equal(card.examined, 0);
				await app.wait(`${route.id} coverage guidance`, view => flatten(view).includes(flatten(note)));
				assert.deepEqual(fixture.requests.slice(start), [], `${mode} ${route.id}: unexpected XC request`);
				assert.equal(fixture.modelRequests.length, modelStart, `${mode} ${route.id}: unexpected model request`);
				receipts.push({ route: route.id, mode, note, rowRequests: 0 });
			}
		}
	} finally {
		await writeFile(
			output,
			`${JSON.stringify({ source, dimensions, plannedRoutes: routes.length, receipts }, null, 2)}\n`,
			{ mode: 0o600 },
		);
	}
	assert.equal(receipts.length, routes.length * 2);
	console.log(`PASS ${receipts.length} catalog-only inventory cases with zero row requests`);
}

export async function inventoryRouteInteractions(
	fixture: Fixture,
	app: Terminal,
	read: () => Promise<FileEntry[]>,
	output: string,
	source: string,
	executable?: string,
	dimensions: { columns: number; rows: number } = { columns: 120, rows: 34 },
) {
	const all = casesFromNavigation();
	const limit = process.env.XCSH_INVENTORY_UAT_LIMIT;
	assert(limit === undefined || /^[1-9][0-9]*$/.test(limit), "Invalid fixture route limit");
	const ids = process.env.XCSH_INVENTORY_UAT_ROUTES?.split(",");
	const subset = ids ? all.filter(item => ids.includes(item.route.id)) : all;
	if (ids) assert.equal(subset.length, new Set(ids).size, "Unknown fixture route ID");
	const planned = limit === undefined ? subset : subset.slice(0, Number(limit));
	const receipts: Receipt[] = [];
	const binary = executable ? realpathSync(executable) : undefined;
	const hash =
		binary && existsSync(binary)
			? createHash("sha256")
					.update(await Bun.file(binary).bytes())
					.digest("hex")
			: undefined;
	const save = () =>
		writeFile(
			output,
			`${JSON.stringify(
				{
					source,
					binarySha256: hash,
					testMode: "loopback-pty",
					plannedRoutes: planned.length,
					liveAcceptance: false,
					receipts,
				},
				null,
				2,
			)}\n`,
			{ mode: 0o600 },
		);
	const known = async () =>
		new Set(
			(await read()).flatMap(e => (e.type === "custom_message" && e.customType === "xcsh-inventory" ? [e.id] : [])),
		);
	for (const mode of ["direct", "managed_support"] as const) {
		if (mode === "managed_support") {
			fixture.options.inventoryInteraction = undefined;
			app.send("/tenant alpha@alpha-id", "\r");
			await app.wait("managed scope", view => view.includes(":alpha:"), 12000);
		}
		for (const item of planned) {
			const previous = await known();
			const start = fixture.requests.length;
			const failureStart = fixture.failures.length;
			const modelStart = fixture.modelRequests.length;
			const supported = item.route.reader.modes.includes(mode);
			fixture.options.inventoryInteraction = serviceFixture(item, mode);
			const contract = documentedInventoryReportContract(item.route);
			const documented =
				contract && documentedReportFixture(contract.operation, item.namespace, "fixture", privateFixture);
			const expectedRows = documented?.markers.map(({ label, marker }) => `${label}│${marker}`);
			const visibleName = item.subject.slice(0, 16);
			const receipt: Receipt = {
				route: item.route.id,
				command: item.command,
				mode,
				namespace: item.namespace,
				list: "failed",
				rowActivated: false,
				expectedReportMarkers: expectedRows ?? expectedMarkers(item),
				matchedReportMarkers: [],
				summaryRequests: 0,
				fixtureFailures: [],
				narrowView: false,
				outcome: "list-failed",
			};
			receipts.push(receipt);
			app.send(item.command, "\r");
			const emitted = await waitForInventory(read, previous, item.route.id);
			const requests = fixture.requests.slice(start);
			const expectedPath = listPath(item);
			const writes = requests.filter(
				r =>
					r.method !== "GET" &&
					!(item.route.reader.kind === "reports-history" && r.path === expectedPath && r.method === "POST"),
			);
			assert.equal(writes.length, 0, "Unexpected write in inventory route suite");
			if (!emitted) {
				receipt.fixtureFailures = fixture.failures.slice(failureStart);
				await save();
				continue;
			}
			const { card } = emitted;
			if (
				!supported &&
				card.state === "coverage" &&
				requests.every(request => request.path !== expectedPath && !request.path.startsWith(`${expectedPath}/`))
			) {
				receipt.list = "coverage";
				receipt.outcome = "coverage";
			} else if (
				supported &&
				!card.state &&
				card.query.namespace === item.namespace &&
				requests.some(
					r => r.path === expectedPath && r.route === (mode === "managed_support" ? "alpha" : "operating"),
				)
			) {
				receipt.list = "verified";
				receipt.outcome = card.rows.length ? "no-row-link" : "empty";
				let visible = false;
				if (card.rows.some(row => row.some(value => value === item.subject))) {
					try {
						await app.wait("fixture row painted", view => view.includes(visibleName), 1600);
						visible = true;
					} catch {}
				}
				const [first] = app.screen().split("\n");
				const forwardedControlClick = item.route.id === wrappedFixtureRoute && mode === "managed_support";
				if (visible && clickSubject(app, visibleName, forwardedControlClick ? 16 : 0)) {
					try {
						await app.wait(
							"matching sidebar tab",
							view => view.split("\n")[0] !== first && view.split("\n")[0]!.includes(visibleName),
							1500,
						);
						receipt.rowActivated = true;
						try {
							await app.wait(
								"settled sidebar",
								view =>
									!!observedSidebar(
										view
											.split("\n")
											.map(line => line.split("│").at(-1))
											.join("\n"),
									) ||
									view.includes(missing) ||
									view.includes("Summary is unavailable"),
								1800,
							);
						} catch {}
						receipt.outcome = observedSidebar(app.screen()) ?? "interaction-inconclusive";
						assert(!app.screen().includes(privateFixture), "Fixture secret appeared in the resource sidebar");
						if (receipt.outcome !== "placeholder" && receipt.expectedReportMarkers.length && app.resize) {
							const reportHeight = expectedRows ? Math.max(90, dimensions.rows) : dimensions.rows;
							app.resize(60, reportHeight);
							const narrowReport = (view: string) =>
								view
									.split("\n")
									.map(line => sliceByColumn(line, 0, 60, true))
									.join("\n");
							try {
								await app.wait(
									"narrow resource report",
									view =>
										view.split("\n").length === reportHeight &&
										narrowReport(view).split("\n")[0]!.includes(visibleName) &&
										!narrowReport(view).includes("Command Center"),
									1100,
								);
								receipt.narrowView = true;
							} catch {}
							if (receipt.narrowView) {
								const frame = narrowReport(app.screen());
								const report = frame.replace(/[\s│|]+/g, " ");
								const columns = visibleReportColumns(frame);
								if (expectedRows) {
									const actualRows = new Set(reportRows(frame));
									receipt.matchedReportMarkers = expectedRows.filter(row =>
										actualRows.has(row.replace(/\s+/g, "")),
									);
									// The tab label can truncate. Check the rendered document heading independently.
									const heading = frame.split("Resource configuration", 1)[0]!;
									receipt.selectedReportIdentity = heading
										.split("\n")
										.slice(1)
										.join("")
										.replace(/[\s│|]/g, "")
										.includes(`${item.namespace}/${item.subject}`);
								} else {
									const wrapped = columns.map(column => column.join("").replace(/\s+/g, ""));
									receipt.matchedReportMarkers = receipt.expectedReportMarkers.filter(
										marker =>
											report.includes(marker) ||
											wrapped.some(column => column.includes(marker.replace(/\s+/g, ""))),
									);
								}
								assert(
									!frame.includes(credentials.delegated) &&
										columns.every(column => !column.join("").includes(credentials.delegated)),
									"Fixture API credential appeared in the sidebar",
								);
								receipt.outcome = observedSidebar(frame) ?? receipt.outcome;
							}
							app.resize(dimensions.columns, dimensions.rows);
						}
						app.send("\x18w", "\x18c");
						await app.wait("closed fixture tab", view => !view.split("\n")[0]!.includes(visibleName), 1800);
					} catch (cause) {
						if (receipt.rowActivated)
							throw new Error(`Sidebar interaction failed for ${item.route.id}`, { cause });
					}
				}
			}
			receipt.summaryRequests = fixture.modelRequests
				.slice(modelStart)
				.filter(request => request.method === "POST").length;
			receipt.fixtureFailures = fixture.failures.slice(failureStart);
			const reader = item.route.reader;
			const requiresScopedReport =
				contract || (reader.kind === "collection" && reader.evidence === "console-swagger");
			if (supported && requiresScopedReport) {
				const matched = receipt.matchedReportMarkers.length === receipt.expectedReportMarkers.length;
				const named = fixture.requests
					.slice(start)
					.some(
						request =>
							request.method === "GET" &&
							request.path === `${expectedPath}/${item.subject}` &&
							request.route === (mode === "managed_support" ? "alpha" : "operating"),
					);
				if (
					!named ||
					!matched ||
					(expectedRows && !receipt.selectedReportIdentity) ||
					receipt.outcome !== "document-with-summary" ||
					receipt.summaryRequests !== 1
				)
					receipt.fixtureFailures.push(
						"Named report did not pass the selected identity, scoped read, fields, and Summary checks.",
					);
			}
			if (receipts.length % 20 === 0 || receipts.length === planned.length * 2) {
				await save();
				console.log(`inventory interactions: ${receipts.length}/${planned.length * 2}`);
			}
		}
	}
	fixture.options.inventoryInteraction = undefined;
	await save();
	assert.equal(receipts.length, planned.length * 2);
	const failed = receipts.filter(receipt => receipt.list === "failed" || receipt.fixtureFailures.length);
	assert.equal(
		failed.length,
		0,
		`Inventory cases with missing list evidence or unexpected requests: ${failed.map(item => item.route).join(", ")}`,
	);

	const collectionRoutes = new Set(
		planned.filter(item => isInventoryCollectionReport(item.route)).map(item => item.route.id),
	);
	const reportFailures = receipts.filter(
		receipt =>
			collectionRoutes.has(receipt.route) &&
			receipt.outcome !== "coverage" &&
			(receipt.outcome !== "document-with-summary" ||
				receipt.summaryRequests !== 1 ||
				(app.resize &&
					(!receipt.narrowView || receipt.matchedReportMarkers.length !== receipt.expectedReportMarkers.length))),
	);
	assert.deepEqual(reportFailures, [], "Collection reports must show the expected evidence and one Summary");

	console.log(
		JSON.stringify(
			Object.groupBy(receipts, row => row.outcome),
			(_key, value) => (Array.isArray(value) ? value.length : value),
		),
	);
}
