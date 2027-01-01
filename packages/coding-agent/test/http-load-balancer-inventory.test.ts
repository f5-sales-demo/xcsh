import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSgrMouse, visibleWidth } from "@f5-sales-demo/pi-tui";
import chalk from "chalk";
import { lookupConsole } from "../src/internal-urls/console-links";
import { InventoryCardComponent, inventoryDetails } from "../src/modes/components/inventory-card";
import { InventoryColumnsComponent, inventoryFieldTree } from "../src/modes/components/inventory-columns";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme } from "../src/modes/theme/theme";
import {
	DEFAULT_INVENTORY_COLUMNS,
	HTTP_LOAD_BALANCER_SCHEMA_VERSION,
	httpLoadBalancerFields,
	httpLoadBalancerRoute,
	inventoryFieldValue,
} from "../src/services/http-load-balancer-fields";
import {
	inventoryClassifierInput,
	inventoryPriorForClassification,
	mayClassifyInventory,
	newInventoryQuery,
	prepareInventoryAction,
	routineHttpInventoryParaphrase,
} from "../src/services/http-load-balancer-intent";
import {
	INVENTORY_TRANSCRIPT,
	type InventoryCard,
	type InventoryQuery,
	type InventoryReceipt,
	type InventoryTransport,
	readHttpLoadBalancerInventory,
} from "../src/services/http-load-balancer-inventory";
import { XCSHApiClient } from "../src/services/xcsh-api-client";
import { prepareBranchEntries } from "../src/session/compaction/branch-summarization";
import { DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../src/session/compaction/compaction";
import { serializeConversationForSummary } from "../src/session/compaction/utils";
import {
	findInventoryCard,
	inventoryAnalysis,
	inventoryAnalysisQuery,
} from "../src/session/http-load-balancer-inventory";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";

const sentinel = "unique-inventory-fixture-34de757d";
const scope = "fixture";
const tenantId = "tenant-fixture-id";
const base = newInventoryQuery("demo");
const metadata = (name: string, namespace = "demo") => ({ name, namespace, description: sentinel });
const spec = {
	domains: ["Example.test."],
	enable_api_discovery: {},
	state: "VIRTUAL_HOST_READY",
	cert_state: "CertificateValid",
	auto_cert_info: { auto_cert_expiry: "2036-01-01T00:00:00Z", dns_zones: [{ name: "example.test" }] },
	default_route_pools: [
		{ pool: { name: "pool-a" }, weight: 1 },
		{ pool: { name: "pool-b" }, weight: 2 },
	],
	api_testing: { credentials: { password: "fixture-secret" } },
};
const item = (name: string, config: unknown = spec) => ({
	name,
	namespace: "demo",
	tenant: tenantId,
	metadata: metadata(name),
	get_spec: config,
});
const detail = (name: string, config = spec) => ({
	metadata: metadata(name),
	spec: config,
	system_metadata: { tenant: tenantId },
});
const ok = (body: unknown) => ({ status: 200, body });

function client(
	collection: unknown,
	details: (name: string) => { status: number; body: unknown } = name => ok(detail(name)),
) {
	const reads: string[] = [];
	const transport: InventoryTransport = {
		async readHttpLoadBalancerInventory(_namespace, request) {
			reads.push(request.name ?? "collection");
			return request.name ? details(request.name) : ok(collection);
		},
	};
	return { reads, transport };
}

async function run(transport: InventoryTransport, query: InventoryQuery = base, receipts: InventoryReceipt[] = []) {
	return readHttpLoadBalancerInventory(
		transport,
		query,
		() => {},
		new AbortController().signal,
		receipt => receipts.push(receipt),
		{ tenantId },
	);
}

it("derives scoped, searchable leaf columns and a verified WAAP Console link from embedded catalogs", () => {
	const fields = httpLoadBalancerFields();
	expect(HTTP_LOAD_BALANCER_SCHEMA_VERSION).toBeTruthy();
	expect(DEFAULT_INVENTORY_COLUMNS.map(id => fields.get(id)?.label)).toEqual([
		"Name",
		"Namespace",
		"DNS Info",
		"DNS Zones",
		"Validity",
		"Certificate Expiration",
		"Domains",
		"Disabled",
		"Description",
		"Creator ID",
		"Created",
		"Modification Timestamp",
	]);
	expect(fields.size).toBeGreaterThan(100);
	expect(fields.has("spec.routes[].simple_route.origin_pools[].pool.name")).toBe(true);
	expect([...fields.keys()].every(id => !/create_form|replace_form|password|private_key|credentials/.test(id))).toBe(
		true,
	);
	expect(inventoryFieldValue(detail("app"), "spec.default_route_pools[].pool.name")).toBe("pool-a, pool-b");
	expect(inventoryFieldValue(detail("app"), "spec.api_testing.credentials.password")).toBeNull();
	expect(
		inventoryFieldTree([...fields.values()], "origin pools").some(
			row => row.id === "spec.default_route_pools[].pool.name",
		),
	).toBe(true);
	const route = httpLoadBalancerRoute();
	expect(route.breadcrumbs).toContain("Web App & API Protection");
	const result = lookupConsole(
		{ base: "https://fixture.console.ves.volterra.io", namespace: "demo", mode: "direct" },
		{
			action: "link",
			query: "http_loadbalancer",
			workspace: route.workspace,
			namespace: "demo",
		},
	);
	expect(result.links[0]?.url).toBe(
		"https://fixture.console.ves.volterra.io/web/workspaces/web-app-and-api-protection/namespaces/demo/manage/load_balancers/http_loadbalancers",
	);
});

it("renders narrow and wide cards without the footer and keeps links in coverage and details", async () => {
	await initTheme();
	const card: InventoryCard = {
		...(await run(client({ items: [item("app")] }).transport)),
		id: "fixture",
		scope,
		version: 1,
		query: base,
		title: "HTTP Load Balancers",
		tenant: "fixture",
		breadcrumbs: ["Web App & API Protection", "demo", "HTTP Load Balancers"],
		link: "https://fixture.console.ves.volterra.io/web/workspaces/example/list",
	};
	const rendered = new InventoryCardComponent(card);
	for (const width of [46, 150]) {
		const previousLevel = chalk.level;
		chalk.level = 1;
		let lines: string[];
		try {
			lines = rendered.render(width);
		} finally {
			chalk.level = previousLevel;
		}
		expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
		expect(lines[0]).toBe("");
		const text = Bun.stripANSI(lines.join("\n"));
		const titleEnd = lines.indexOf("", 1);
		const titleLines = lines.slice(1, titleEnd);
		expect(titleLines.length).toBeGreaterThan(0);
		for (const line of titleLines) {
			expect(line).toStartWith("\x1b]8;;" + card.link + "\x07");
			expect(line).toContain("\x1b[4m");
			expect(line).toEndWith("\x1b]8;;\x07");
		}
		expect(titleLines.map(line => Bun.stripANSI(line).trim()).join(" ")).toBe(card.breadcrumbs.join(" › "));
		expect(text).toContain("Certificate Expiration");
		expect(text).toContain("2036-01-01-00:00");
		expect(text).not.toContain("Disabled");
		expect(text).not.toMatch(/Tenant fixture|examined|per page/);
		expect(text).not.toMatch(/Open in Console|Columns|Full values|50 per page|100 per page/);
	}
	const destinations: string[] = [];
	const transcript = new TranscriptViewport(
		() => "fixture-session",
		() => "ctrl+o",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: false, error: "fixture" }),
			requestRender() {},
			openLink: url => destinations.push(url),
		},
	);
	transcript.addChild({ invalidate() {}, render: () => ["Show the HTTP load balancers"] });
	transcript.addChild(rendered);
	const screen = transcript.paint(transcript.project(transcript.render(150), 30), 0, 150, 30);
	expect(screen.slice(0, 3).map(line => Bun.stripANSI(line).trim())).toEqual([
		"Show the HTTP load balancers",
		"",
		card.breadcrumbs.join(" › "),
	]);
	expect(screen[2]).toContain(`\x1b]8;;${card.link}\x07`);
	const click = (row: number) => {
		transcript.routeMouse(parseSgrMouse(`\x1b[<0;1;${row + 1}M`)!, row, 0);
		transcript.routeMouse(parseSgrMouse(`\x1b[<0;1;${row + 1}m`)!, row, 0);
	};
	click(2);
	expect(destinations).toEqual([]);
	expect(transcript.focusLink()).toBe(false);

	transcript.addChild({
		invalidate() {},
		render: () => [`\x1b]8;;${card.link}\x07Transcript link\x1b]8;;\x07`],
	});
	const withTranscriptLink = transcript.paint(transcript.project(transcript.render(150), 30), 0, 150, 30);
	const transcriptLink = withTranscriptLink.findIndex(line => Bun.stripANSI(line) === "Transcript link");
	expect(transcriptLink).toBeGreaterThan(2);
	click(transcriptLink);
	expect(destinations).toEqual([card.link!]);
	expect(inventoryDetails(card)).toContain(card.link!);
	expect(inventoryDetails(card)).toContain("Domains: Example.test.");
	expect(inventoryDetails(card)).not.toContain("fixture-secret");
	rendered.card = { ...card, rows: [], state: "coverage", note: "Coverage only." };
	const coverage = Bun.stripANSI(rendered.render(80).join("\n"));
	expect(coverage).toContain("Coverage only.");
	expect(coverage).not.toContain("Open in Console");
	expect(rendered.render(80)[1]).toContain(card.link!);
	expect(coverage).not.toMatch(/Columns|Full values|50 per page|100 per page/);
});

it("lets the picker search and toggle a leaf, restore defaults, apply, and cancel", async () => {
	await initTheme();
	const fields = [...httpLoadBalancerFields().values()];
	let applied: string[] | undefined;
	let closed = 0;
	const picker = new InventoryColumnsComponent(
		fields,
		DEFAULT_INVENTORY_COLUMNS.filter(id => id !== "metadata.description"),
		result => {
			applied = result;
			closed++;
		},
		() => 32,
	);
	picker.handleInput("description");
	expect(picker.render(90).join("\n")).toContain("Description");
	picker.handleInput("\r");
	picker.handleInput("\t");
	expect(picker.render(90).join("\n")).toContain("Selected");
	picker.handleInput("\x13");
	expect(applied).toContain("metadata.description");
	picker.handleInput("\x12");
	picker.handleInput("\x13");
	expect(applied).toEqual(DEFAULT_INVENTORY_COLUMNS);
	picker.handleInput("\x1b");
	expect(applied).toBeUndefined();
	expect(closed).toBe(3);
});

it("filters normalized DNS, explicit discovery and name with AND and returns every sorted match", async () => {
	const items = Array.from({ length: 13 }, (_, index) => item(`app-${String(index).padStart(2, "0")}`)).reverse();
	items.push(item("disabled", { ...spec, enable_api_discovery: undefined, disable_api_discovery: {} }));
	items.push(item("app-other", { ...spec, domains: ["not-example.test"] }));
	const fixture = client({ items });
	const query = { ...base, filters: { dns: "EXAMPLE.TEST", discovery: true, name: "APP" } };
	const result = await run(fixture.transport, query);
	expect(result).toMatchObject({ matched: 13, examined: 15, incomplete: false });
	expect(result.rows.map(row => row[0])).toEqual(
		Array.from({ length: 13 }, (_, index) => `app-${String(index).padStart(2, "0")}`),
	);
	expect(fixture.reads).toEqual(["collection"]);
	const disabled = await run(fixture.transport, { ...base, filters: { discovery: false } });
	expect(disabled.rows.map(row => row[0])).toEqual(["disabled"]);
});

it("projects optional list metadata without scheduling detail reads for absent values", async () => {
	const fixture = client({
		items: [
			{
				...item("app"),
				disabled: true,
				system_metadata: {
					creator_id: "creator-a",
					creation_timestamp: "2030-01-02T03:04:05Z",
					modification_timestamp: "2030-01-03T09:15:06Z",
				},
			},
			{ ...item("bare"), metadata: { name: "bare", namespace: "demo" } },
		],
	});
	const result = await run(fixture.transport);
	expect(result.rows[0]?.slice(-4)).toEqual([sentinel, "creator-a", "2030-01-02T03:04:05Z", "2030-01-03T09:15:06Z"]);
	expect(result.rows[1]?.slice(-4)).toEqual([null, null, null, null]);
	const disabledColumn = base.columns.indexOf("metadata.disable");
	expect(result.rows.map(row => row[disabledColumn])).toEqual(["true", "false"]);
	expect(fixture.reads).toEqual(["collection"]);
	expect(result.incomplete).toBe(false);
});

it("bounds fallback, keeps missing fields unavailable and distinguishes partial from verified empty", async () => {
	const fixture = client(
		{
			items: [
				item("app", null),
				item("restricted", null),
				{ ...item("wrong-tenant"), tenant: "other" },
				{ ...item("foreign"), namespace: "outside" },
			],
			errors: [{ code: "partial" }],
		},
		name => (name === "restricted" ? { status: 403, body: null } : ok(detail(name))),
	);
	const result = await run(fixture.transport, {
		...base,
		filters: { discovery: true },
	});
	expect(result).toMatchObject({ incomplete: true, unclassified: 1, matched: 1, examined: 2 });
	expect(result.rows[0]).toContain(sentinel);
	expect(fixture.reads).toEqual(["collection", "app", "restricted"]);
	expect(await run(client({ items: [], errors: null }).transport)).toMatchObject({ matched: 0, incomplete: false });
	expect(await run(client({ items: [], errors: [{ code: "partial" }] }).transport)).toMatchObject({
		matched: 0,
		incomplete: true,
	});
	await expect(run(client({ error: "no list" }).transport)).rejects.toThrow("invalid");
	const long = client({ items: Array.from({ length: 125 }, (_, index) => item(`app-${index}`, null)) });
	expect(await run(long.transport, { ...base, filters: { discovery: true } })).toMatchObject({
		matched: 100,
		unclassified: 25,
		incomplete: true,
	});
	expect(long.reads).toHaveLength(101);
});

it("verifies delegated collection and detail wire paths and never emits a write", async () => {
	const calls: { url: string; method?: string; requestId: string | null }[] = [];
	const active = new XCSHApiClient({
		apiUrl: "https://support.console.ves.volterra.io/managed_tenant/demo-tenant",
		apiToken: "fixture-token",
		delegatedTenant: { tenantId, routeName: "demo-tenant" },
		async fetch(url, request) {
			calls.push({
				url: String(url),
				method: request?.method,
				requestId: new Headers(request?.headers).get("X-Request-ID"),
			});
			return Response.json(String(url).includes("?") ? { items: [item("app", null)] } : detail("app"));
		},
	});
	const receipts: InventoryReceipt[] = [];
	await run(active, { ...base, columns: [...base.columns, "status[].virtual_host_status.state"] }, receipts);
	expect(calls).toHaveLength(2);
	expect(calls[0]?.url).toEndWith(
		"/managed_tenant/demo-tenant/api/config/namespaces/demo/http_loadbalancers?report_fields=get_spec&report_fields=system_metadata&report_status_fields=virtual_host_status",
	);
	expect(calls[1]?.url).toEndWith("/managed_tenant/demo-tenant/api/config/namespaces/demo/http_loadbalancers/app");
	expect(calls.every(call => call.method === "GET")).toBe(true);
	expect(calls.map(call => call.requestId)).toEqual(receipts.map(receipt => receipt.requestId));
	await run(active, { ...base, columns: ["metadata.name", "system_metadata.creator_id"] });
	expect(calls.at(-1)?.url).toEndWith(
		"/api/config/namespaces/demo/http_loadbalancers?report_fields=get_spec&report_fields=system_metadata",
	);
	expect(() => active.readHttpLoadBalancerInventory("demo", { name: "../app" }, "fixture")).toThrow("exact");
});

it("keeps optional HTTP load balancer configuration with its inventory row", async () => {
	const fixture = client({ items: [item("z-unavailable", null), item("a-configured")] });
	const query = { ...base, columns: ["metadata.name"] };
	const wire: InventoryReceipt[] = [];
	const result = await run(fixture.transport, query, wire);
	expect(fixture.reads).toEqual(["collection"]);
	expect(wire[0]?.path).toEndWith("?report_fields=get_spec");
	expect(result.rows).toEqual([["a-configured"], ["z-unavailable"]]);
	expect(result.rowConfigurations).toMatchObject([{ spec: { domains: ["Example.test."] } }, null]);
	expect(JSON.stringify(result.rowConfigurations)).not.toContain("fixture-secret");
});

it("stops on cancellation before scheduling named reads", async () => {
	const controller = new AbortController();
	const requests: string[] = [];
	const transport: InventoryTransport = {
		async readHttpLoadBalancerInventory(_namespace, request) {
			requests.push(request.name ?? "collection");
			controller.abort();
			return ok({ items: [item("app", null)] });
		},
	};
	await expect(
		readHttpLoadBalancerInventory(
			transport,
			base,
			() => {},
			controller.signal,
			() => {},
		),
	).rejects.toThrow();
	expect(requests).toEqual(["collection"]);
});

it("uses separate, focused analysis reads and never substitutes the projected card", async () => {
	const first = client({ items: [item("app")] });
	const second = client({
		items: [
			{ ...item("app"), get_spec: { ...spec, state: "VIRTUAL_HOST_PENDING", host_name: "fixture.example.test" } },
		],
	});
	const query = base;
	const receipts: InventoryReceipt[] = [];
	const result = await run(first.transport, query, receipts);
	const analysisQuery = inventoryAnalysisQuery({ kind: "compound", query, focus: "dns" });
	const analysisResult = await readHttpLoadBalancerInventory(
		second.transport,
		analysisQuery,
		() => {},
		new AbortController().signal,
		receipt => receipts.push(receipt),
		{ kind: "analysis", tenantId },
	);
	expect(result.rows[0]).toContain(sentinel);
	const context = inventoryAnalysis(analysisQuery, analysisResult).projectContext?.(
		[
			{ role: "custom", customType: INVENTORY_TRANSCRIPT, display: true, content: sentinel, timestamp: 0 },
			{ role: "user", content: "Explain DNS", timestamp: 1 },
		],
		{} as never,
	);
	expect(JSON.stringify(convertToLlm(context ?? []))).not.toContain(sentinel);
	expect(receipts.map(receipt => receipt.kind)).toEqual(["inventory", "analysis"]);
	expect(new Set(receipts.map(receipt => receipt.requestId)).size).toBe(2);
});

it("restores projected cards locally and excludes their sentinel from all model-facing paths", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "xcsh-inventory-fixture-"));
	try {
		const session = SessionManager.create(scratch, scratch);
		const userId = session.appendMessage({ role: "user", content: "List the HTTP load balancers.", timestamp: 1 });
		const card: InventoryCard = {
			id: "card",
			scope,
			version: 1,
			query: base,
			title: "HTTP Load Balancers",
			tenant: "fixture",
			breadcrumbs: [],
			rows: [[sentinel]],
			matched: 1,
			examined: 1,
			unclassified: 0,
			incomplete: false,
		};
		session.appendCustomMessageEntry(
			INVENTORY_TRANSCRIPT,
			sentinel,
			true,
			{ ...card, page: 2, query: { ...card.query, page: 2, pageSize: 10 } },
			"agent",
			2,
		);
		await session.ensureOnDisk();
		await session.flush();
		const restored = await SessionManager.open(session.getSessionFile()!);
		const branch = restored.getBranch();
		expect(findInventoryCard(branch, scope)?.rows).toEqual([[sentinel]]);
		expect(findInventoryCard(restored.getBranch(userId), scope)).toBeUndefined();
		expect(findInventoryCard(branch, "changed")).toBeUndefined();
		const request = JSON.parse(inventoryClassifierInput("Add Description", findInventoryCard(branch, scope)?.query));
		expect(JSON.stringify(request)).not.toContain(sentinel);
		expect(JSON.stringify(convertToLlm(restored.buildSessionContext().messages))).not.toContain(sentinel);
		const summary = prepareBranchEntries(branch);
		expect(serializeConversationForSummary(convertToLlm(summary.messages))).not.toContain(sentinel);
		restored.appendMessage({ role: "user", content: "An unrelated request for the next turn.", timestamp: 3 });
		const compact = prepareCompaction(restored.getBranch(), { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
		expect(compact).toBeDefined();
		expect(
			serializeConversationForSummary(
				convertToLlm([...(compact?.messagesToSummarize ?? []), ...(compact?.turnPrefixMessages ?? [])]),
			),
		).not.toContain(sentinel);
		expect(findInventoryCard(restored.getBranch(), scope, undefined, true)).toBeUndefined();
		restored.appendContextChange("fixture", "fixture", "other");
		restored.appendContextChange("fixture", "fixture", "demo");
		expect(findInventoryCard(restored.getBranch(), scope)).toBeUndefined();
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
});

it("only prepares inventory analysis when the request grounds its purpose and fields", () => {
	const classify = (question: string, focus?: string) =>
		prepareInventoryAction(JSON.stringify({ action: "analysis", namespace: "demo", focus }), question, "demo");
	expect(
		classify("Could you show which HTTP load balancers we have in namespace demo?", "certificates"),
	).toMatchObject({ kind: "clarify" });
	const assessment = "Please assess routing for the HTTP load balancers in namespace demo.";
	expect(classify(assessment, "certificates")).toMatchObject({ kind: "clarify" });
	expect(classify(assessment)).toMatchObject({ kind: "analysis", focus: "routing" });
});

it("keeps explicit tools and compound commands on the agent path", () => {
	const prompts = [
		"Compare the HTTP load balancers uat-scope-alpha-7b1f and uat-scope-beta-7b1f in namespace default in the currently selected XC tenant. Use one exact read-only GET per name and report when they are absent. Leave configuration unchanged.",
		"Check HTTP load balancers red and blue. Issue an exact GET for each name.",
		"In the same namespace, use one exact read-only GET to check the second load balancer from the comparison again. Leave configuration unchanged.",
		"Inspect the current context using xcsh_context with action=status.\n" +
			"Run a shell command and use xcsh_api to list the HTTP load balancers.",
		"Which HTTP load balancers are configured? Use the XC API tool.",
		"List HTTP load balancers using \x60xcsh_api\x60.",
		"Inspect the HTTP load balancers after running this command:\n\x60\x60\x60bash\nprintf ready\n\x60\x60\x60",
	];
	for (const prompt of prompts) {
		expect(mayClassifyInventory(prompt)).toBe(false);
		expect(routineHttpInventoryParaphrase(prompt)).toBe(false);
	}
	expect(routineHttpInventoryParaphrase("Inspect the HTTP load balancers in the current namespace.")).toBe(true);
});

it("starts a fresh active-namespace list for a complete HTTP inventory follow-up", () => {
	const question = "And what about the HTTP load balancers in example-old?";
	const prior = { ...base, filters: { name: "filtered" } };
	const refine = JSON.stringify({ action: "refine", namespace: "example-old" });
	expect(inventoryPriorForClassification(question, prior)).toBeUndefined();
	for (const previous of [undefined, prior]) {
		expect(prepareInventoryAction(refine, question, "example-old", previous)).toMatchObject({
			kind: "list",
			query: { namespace: "example-old", namespaceScope: "explicit", filters: {} },
		});
	}
	expect(prepareInventoryAction(refine, question, "other")).toMatchObject({ kind: "clarify" });
	expect(prepareInventoryAction(refine, "And what about them in example-old?", "example-old")).toMatchObject({
		kind: "clarify",
	});
	expect(prepareInventoryAction('{"action":"other"}', question, "example-old")).toEqual({ kind: "other" });
});

it("validates classifier scope, filters, columns, and named drill-down before any read", () => {
	const route = (raw: unknown, question: string, prior?: InventoryQuery) =>
		prepareInventoryAction(JSON.stringify(raw), question, "demo", prior);
	expect(mayClassifyInventory("Show me the load balancers")).toBe(true);
	expect(mayClassifyInventory("Add Description and Origin Pools", base)).toBe(true);
	expect(mayClassifyInventory("Also filter by name containing webapp", base)).toBe(true);
	expect(mayClassifyInventory("Add connection idle timeout", base)).toBe(true);
	expect(mayClassifyInventory("What is an IVA?", base)).toBe(false);
	expect(route({ action: "list", namespace: "other" }, "Show load balancers in namespace other")).toMatchObject({
		kind: "list",
		query: { namespace: "other" },
	});
	expect(route({ action: "list" }, "Show load balancers in namespace other")).toMatchObject({
		kind: "list",
		query: { namespace: "other" },
	});
	expect(
		route({ action: "clarify" }, "List all HTTP load balancers", { ...base, filters: { name: "app" } }),
	).toMatchObject({
		kind: "list",
		query: { namespace: "", namespaceScope: "all", filters: {}, columns: base.columns },
	});
	expect(
		route(
			{ action: "refine", namespace: "demo", discovery: false },
			"Only the ones with API Discovery disabled",
			base,
		),
	).toMatchObject({
		kind: "list",
		query: { namespace: "demo", filters: { discovery: false } },
	});
	expect(route({ action: "list" }, "Show load balancers in all namespaces")).toMatchObject({
		kind: "list",
		query: { namespace: "", namespaceScope: "all" },
	});
	expect(route({ action: "list" }, "Show all HTTP load balancers in the namespace")).toMatchObject({
		kind: "list",
		query: { namespace: "demo", namespaceScope: "selected" },
	});
	expect(route({ action: "list" }, "Show all HTTP load balancers in namespace other")).toMatchObject({
		kind: "list",
		query: { namespace: "other", namespaceScope: "explicit" },
	});
	expect(
		route(
			{
				action: "list",
				namespaceScope: "all",
			},
			"Which HTTP load balancers are listed here?",
		),
	).toMatchObject({ kind: "clarify" });
	expect(route({ action: "list", namespace: "buy" }, "List load balancers so I can buy lunch")).toMatchObject({
		kind: "clarify",
	});
	expect(
		route({ action: "list", namespace: "other", path: "/etc/passwd" }, "Show load balancers in namespace other"),
	).toMatchObject({ kind: "clarify" });
	expect(route({ action: "list" }, "Show only load balancers with unhealthy origin pools")).toMatchObject({
		kind: "clarify",
	});
	expect(
		route(
			{ action: "refine", discovery: false, dns: "EXAMPLE.test." },
			"Only the ones with API Discovery disabled and DNS EXAMPLE.test.",
			base,
		),
	).toMatchObject({ kind: "list", query: { filters: { discovery: false, dns: "EXAMPLE.test." } } });
	expect(
		route({ action: "refine", add: ["Description", "Origin Pools"] }, "Add Description and Origin Pools", base),
	).toMatchObject({
		kind: "list",
		query: { columns: [...base.columns, "spec.default_route_pools[].pool.name"] },
	});
	expect(
		route(
			{ action: "refine", remove: ["DNS Info", "DNS Zones", "Validity", "Certificate Expiration", "Domains"] },
			"Keep the Name and Namespace columns and remove DNS Info, DNS Zones, Validity, Certificate Expiration and Domains",
			{ ...base, columns: base.columns.slice(0, 7) },
		),
	).toMatchObject({ kind: "list", query: { columns: ["metadata.name", "metadata.namespace"] } });
	expect(route({ action: "list", namespace: "demo" }, "List load balancers in demo-two")).toMatchObject({
		kind: "clarify",
	});
	expect(
		route({ action: "list", namespace: "other" }, "List load balancers in namespace other and namespace demo"),
	).toMatchObject({ kind: "clarify" });

	expect(route({ action: "refine", page: "next" }, "Next page", base)).toMatchObject({ kind: "clarify" });
	expect(route({ action: "detail", object: "app-x" }, "Inspect HTTP load balancer app-x")).toMatchObject({
		kind: "detail",
		object: "app-x",
	});
	expect(route({ action: "clarify" }, "Show the load balancers and explain which ones need attention")).toMatchObject({
		kind: "compound",
		focus: "attention",
	});
	expect(
		route({ action: "clarify" }, "Inspect HTTP load balancer app-x and describe its routing", base),
	).toMatchObject({
		kind: "detail",
		object: "app-x",
		focus: "routing",
	});
	expect(route({ action: "clarify" }, "Show the load balancers and delete those that need attention")).toMatchObject({
		kind: "clarify",
	});
});
