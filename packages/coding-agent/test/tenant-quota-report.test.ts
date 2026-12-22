import { beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { exportTenantQuotaReport } from "../src/export/tenant-quota";
import type { ReviewedActionDialog, ReviewedActionOutcome } from "../src/modes/components/reviewed-action-dialog";
import { renderQuotaCard, TenantQuotaReportComponent } from "../src/modes/components/tenant-quota-report";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { getThemeByName, setSymbolPreset, setTheme, setThemeInstance } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import {
	formatTenantQuotaSummary,
	quotaCounterMetadata,
	quotaDecision,
	quotaRowFields,
	quotaStatus,
	serializeTenantQuotaReport,
	sortQuotaRows,
} from "../src/services/tenant-quota-report";
import type { TenantQuotaReport } from "../src/services/tenant-quotas";

const longKey = "very-long-resource-identifier-that-needs-a-short-label-on-small-views";
const longDescription =
	"Checks the current health and readiness of each origin in the cluster. The complete description stays available in inspection after the preview has been shortened.";
const report: TenantQuotaReport = {
	tenant: "fixture",
	targetNamespace: "selected",
	observedAt: "2026-01-01T00:00:00.000Z",
	completeness: "Partial quota data",
	key: longKey,
	count: 120,
	rows: [
		{
			category: "objects",
			key: longKey,
			used: 9007199254740872,
			maximum: Number.MAX_SAFE_INTEGER,
			displayName: "Origin health check",
			description: longDescription,
		},
		{ category: "resources", key: "-formula", used: 1.25, maximum: -1, displayName: "Uncapped capacity" },
	],
	usage: { status: 200 },
	limits: { status: 503 },
	missingCategories: ["apis"],
	inventory: { namespace: "inventory", status: 403 },
};

beforeAll(async () => {
	await Settings.init({ inMemory: true });
	setThemeInstance((await getThemeByName("xcsh-dark"))!);
});

test("qualifies small object headroom with utilization and uses percentage for measured quotas", () => {
	const cases = [
		["objects", 1, 3, "Available"],
		["objects", 1, 2, "Tight"],
		["objects", 2, 4, "Tight"],
		["objects", 3, 5, "Tight"],
		["objects", 3, 6, "Available"],
		["objects", 89, 100, "Available"],
		["objects", 90, 100, "Tight"],
		["resources", 1.5, 3, "Available"],
		["resources", 0.989, 1.1, "Available"],
		["resources", 0.99, 1.1, "Tight"],
		["resources", 0.99, 0.99, "Exhausted"],
	] as const;
	for (const [category, used, maximum, status] of cases) {
		expect(quotaStatus({ category, key: "counter", used, maximum }), `${used} / ${maximum} (${category})`).toBe(
			status,
		);
	}
	expect(quotaStatus({ category: "apis", key: "read", rate: 5, burst: 2, unit: "second" })).toBe("Reported");
});

test("orders actual pressure above neutral zero allocations across the report and export", () => {
	const rows: TenantQuotaReport["rows"] = [
		{ category: "objects", key: "aws_vpc_site", used: 0, maximum: 0, description: "AWS VPC sites" },
		{ category: "objects", key: "azure_vnet_site", used: 0, maximum: 0 },
		{ category: "objects", key: "gcp_vpc_site", used: 0, maximum: 0 },
		{ category: "objects", key: "unused-one", used: 0, maximum: 1 },
		{ category: "objects", key: "unused-two", used: 0, maximum: 2 },
		{ category: "objects", key: "global_log_receiver", used: 3, maximum: 5 },
		{ category: "objects", key: "origin_pool", used: 9, maximum: 10 },
		{ category: "objects", key: "certificate", used: 1, maximum: 1 },
		{ category: "resources", key: "compute", used: 9.75, maximum: 10 },
		{ category: "objects", key: "custom-over-zero", used: 1, maximum: 0 },
		{ category: "objects", key: "custom-exhausted", used: 2, maximum: 2 },
		{ category: "objects", key: "usage-missing", used: null, maximum: 0 },
		{ category: "objects", key: "conflicting", used: 0, maximum: 0, comparison: { outcome: "conflict" } },
		{ category: "objects", key: "uncapped", used: 0, maximum: -1 },
	];
	expect(rows.map(quotaStatus)).toEqual([
		"No quota allocated",
		"No quota allocated",
		"No quota allocated",
		"Available",
		"Available",
		"Tight",
		"Tight",
		"Exhausted",
		"Tight",
		"Usage above zero limit",
		"Exhausted",
		"Unknown",
		"Conflict",
		"No finite cap",
	]);
	const priority = [
		"certificate",
		"origin_pool",
		"custom-over-zero",
		"custom-exhausted",
		"compute",
		"global_log_receiver",
	];
	expect(
		sortQuotaRows(rows, "Priority")
			.slice(0, priority.length)
			.map(row => row.key),
	).toEqual(priority);
	const observation = { ...report, rows, key: undefined, count: undefined, inventory: undefined };
	const card = Bun.stripANSI(renderQuotaCard(observation, 120).join("\n"));
	const csv = serializeTenantQuotaReport(observation, "csv");
	for (const output of [card, csv]) {
		expect(priority.map(key => output.indexOf(key))).toEqual(
			priority.map(key => output.indexOf(key)).sort((a, b) => a - b),
		);
		expect(output.indexOf("global_log_receiver")).toBeLessThan(output.indexOf("aws_vpc_site"));
	}
	expect(card).toContain("No quota allocated");
	expect(card).toContain("AWS VPC sites");
	expect(card).toContain("60% used · 2 remaining");
	expect(card).toContain("Web App & API Protection");
	expect(card).toContain("Multi-Cloud Network Connect");
	expect(csv).toContain('"aws_vpc_site","No quota allocated",0,0,0');
	expect(csv).toContain('"custom-over-zero","Usage above zero limit",1,0,0');
	expect(JSON.parse(serializeTenantQuotaReport(observation, "json")).report.rows[0]).toMatchObject({
		key: "aws_vpc_site",
		used: 0,
		maximum: 0,
		description: "AWS VPC sites",
	});
	const browser = new TenantQuotaReportComponent(
		observation,
		() => {},
		() => 15,
	);
	browser.handleInput("\r");
	browser.handleInput("no quota allocated");
	browser.handleInput("\r");
	const inspected = Bun.stripANSI(browser.render(40).join("\n"));
	expect(inspected).toContain("aws_vpc_site");
	expect(inspected).toContain("No quota allocated");
});

test("chat card renders every captured counter at each width and theme", async () => {
	const rows: TenantQuotaReport["rows"] = [
		{ category: "objects", key: "exhausted-counter", used: 5, maximum: 5 },
		{ category: "objects", key: "tight-a", used: 9, maximum: 10 },
		{ category: "objects", key: "tight-b", used: 18, maximum: 20 },
		{ category: "objects", key: "unknown-counter", used: null, maximum: null },
		{ category: "objects", key: "uncapped-counter", used: 0, maximum: -1 },
		...report.rows,
		...Array.from({ length: 207 }, (_, index) => ({
			category: "objects" as const,
			key: `obj-${String(index).padStart(3, "0")}-with-a-long-identifier-that-wraps-in-most-panes`,
			used: index,
			maximum: 5000,
		})),
		{
			category: "resources",
			key: "cdn_loadbalancer.oas_validation",
			used: 0,
			maximum: 10,
			description: "CDN load balancers with OpenAPI validation",
		},
		{
			category: "resources",
			key: "http_loadbalancer.oas_validation",
			used: 0,
			maximum: 25,
			description: "HTTP load balancers with OpenAPI validation",
		},
		...Array.from({ length: 54 }, (_, index) => ({
			category: "resources" as const,
			key: `res-${String(index).padStart(3, "0")}-with-a-long-resource-identifier`,
			used: index + 0.125,
			maximum: 200.75,
		})),
		...Array.from({ length: 187 }, (_, index) => ({
			category: "apis" as const,
			key: `api-${String(index).padStart(3, "0")}-with-a-long-api-identifier`,
			rate: index + 0.25,
			burst: index + 0.5,
			unit: "SECOND",
		})),
	];
	const overview: TenantQuotaReport = {
		...report,
		key: undefined,
		count: undefined,
		inventory: undefined,
		completeness: "Complete for returned counters",
		missingCategories: [],
		rows,
	};
	const expected = new Map(rows.map(row => [row.key, row]));
	const card = new ToolExecutionComponent(
		"xcsh_tenant_quotas",
		{},
		{},
		undefined,
		{ requestRender() {} } as TUI,
		"/tmp",
		"quota",
	);
	card.updateResult({ content: [], details: overview });
	try {
		for (const appearance of ["xcsh-dark", "xcsh-light"] as const) {
			await setTheme(appearance);
			for (const symbols of ["ascii", "unicode"] as const) {
				await setSymbolPreset(symbols);
				for (const width of [40, 76, 120, 154]) {
					card.setDisclosure(false, false, "ctrl+o");
					expect(card.render(width)).toHaveLength(2);
					card.setDisclosure(true, false, "ctrl+o");
					const lines = renderQuotaCard(overview, width);
					expect(card.render(width).slice(2)).toEqual(lines);
					expect(renderQuotaCard(overview, width)).toBe(lines);
					expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
					const body = lines.slice(1, -1).map(line => Bun.stripANSI(line).slice(2, -1).trim());
					const plain = body.join("\n");
					expect(plain).toContain("1 exhausted");
					expect(plain).toContain("3 tight");
					expect(plain).toContain("457 counters captured");
					expect(plain).toContain("/tenant-quotas --last");
					expect(plain).toMatch(/Objects +213 +Returned/);
					expect(plain).toMatch(/Resources +57 +Returned/);
					expect(plain).toMatch(/API limits +187 +Returned/);
					expect(plain.indexOf("exhausted-counter")).toBeLessThan(plain.indexOf("tight-a"));
					expect(plain.indexOf("tight-b")).toBeLessThan(plain.indexOf("Other object quotas"));
					const starts: { key: string; line: number }[] = [];
					for (const [line, text] of body.entries()) {
						const start =
							/^(?:exhausted-counter|tight-[ab]|unknown-counter|uncapped-counter|-formula|very-long-resource|(?:cdn|http)_loadbalancer|(?:obj|res|api)-\d{3})/.exec(
								text,
							);
						if (start) starts.push({ key: start[0], line });
					}
					expect(starts).toHaveLength(expected.size);
					expect(plain).toContain("Uncapped capacity");
					expect(plain).toContain(symbols === "ascii" ? "..." : "…");
					if (width === 40) expect(plain).not.toContain("after the preview has been shortened");
					const seen = new Set<string>();
					for (const [index, { key, line }] of starts.entries()) {
						const record = body.slice(line, starts[index + 1]?.line);
						const fullKey = rows.find(row => row.key.startsWith(key))!.key;
						expect(seen.has(fullKey)).toBe(false);
						seen.add(fullKey);
						// The first column can wrap independently of the numeric columns.
						const pieces: string[] = [];
						for (const entry of record) {
							pieces.push(entry.split(/ {2,}/)[0]);
							if (pieces.join("").length >= fullKey.length) break;
						}
						expect(pieces.join("")).toBe(fullKey);
						// The name and figures lead each record. A narrow record can use several figure lines.
						const nameLine = body.findLastIndex(
							(entry, index) =>
								index < line &&
								entry
									.toLowerCase()
									.startsWith(
										quotaCounterMetadata(expected.get(fullKey)!).shortName.slice(0, 7).toLowerCase(),
									),
						);
						expect(nameLine).toBeGreaterThanOrEqual(0);
						const firstRow = [...body.slice(nameLine, line), ...record].join(" ").replace(/\s+/g, " ");
						const fields = quotaRowFields(expected.get(fullKey)!, true);
						const values = fields
							.map(([label, value]) => `(?:${label} )?${value.replaceAll(".", "\\.")}`)
							.join("(?: [·-])? ");
						expect(firstRow).toMatch(new RegExp(`(?:^| )${values}(?: |$)`));
						if (fullKey.endsWith(".oas_validation")) {
							const label = fullKey.startsWith("cdn_") ? "CDN" : "HTTP";
							expect(firstRow).toContain(`${label} load balancers with OpenAPI validation`);
							expect(firstRow).not.toContain(`${label === "CDN" ? "HTTP" : "CDN"} load balancers`);
						}
					}
				}
			}
		}
	} finally {
		await setTheme("xcsh-dark");
		await setSymbolPreset("unicode");
	}
});

test("wide counters keep exact keys below names and align figures across wider terminals", () => {
	const wideReport: TenantQuotaReport = {
		...report,
		count: undefined,
		key: undefined,
		rows: [
			{
				category: "objects",
				key: "healthcheck",
				displayName: "Origin health checks",
				used: 3,
				maximum: 1000,
				description: longDescription,
			},
			{ category: "objects", key: longKey, displayName: "Other health checks", used: 126, maximum: 1000 },
		],
	};
	const card = (width: number) => renderQuotaCard(wideReport, width).map(line => Bun.stripANSI(line));
	for (const width of [76, 120, 154]) {
		const lines = card(width);
		const first = lines.findIndex(line => line.includes("Origin health checks"));
		const second = lines.findIndex(line => line.includes("Other health checks"));
		expect(lines[first].indexOf("1000")).toBe(lines[second].indexOf("1000"));
		expect(lines[first + 1]).toContain("healthcheck");
		expect(lines[first + 2]).toContain("Checks the current health");
		expect(lines.some(line => /Counter +Used +Limit +Remaining/.test(line))).toBe(true);
	}
});

test("resolves independent names and descriptions with exact object-kind matching", () => {
	const row = { category: "objects" as const, key: "origin_pool", used: 0, maximum: 2 };
	const named = { ...row, displayName: " \x1b[31mUpstream Pools\x1b[0m\u202e ", displayNameSource: "usage" as const };
	expect(quotaCounterMetadata({ ...named, description: " Routes\n to origins. " })).toEqual({
		shortName: "Upstream Pools",
		shortNameSource: "usage",
		description: "Routes to origins.",
	});
	expect(quotaCounterMetadata({ ...named, displayNameSource: "limits" }).shortNameSource).toBe("limits");
	expect(quotaCounterMetadata({ ...named, displayNameSource: undefined }).shortNameSource).toBe("captured");
	expect(quotaCounterMetadata(row)).toEqual({
		shortName: "Origin Pools",
		shortNameSource: "catalog",
		description: "Description unavailable",
	});
	for (const variant of [
		{ ...row, key: "OriginPool" },
		{ ...row, key: "origin_pool.extension" },
		{ ...row, category: "resources" as const },
	]) {
		expect(quotaCounterMetadata(variant).shortNameSource).toBe("derived");
	}
	expect(quotaCounterMetadata({ ...row, key: "svcHTTPProxy:v2.some_key" }).shortName).toBe(
		"Svc HTTP Proxy v2 some key",
	);
	const checks = {
		...report,
		key: undefined,
		count: undefined,
		checks: [
			{ key: row.key, count: 2 },
			{ key: "missing", count: 1 },
		],
		rows: [{ ...named, description: "Routes to origins." }],
	};
	expect(quotaDecision(checks)).toEqual([
		"Capacity unknown",
		"origin_pool · Fits · Requested 2 · Available 2 · Shortfall 0",
		"missing · Capacity unknown · Requested 1 · Available unknown",
	]);
	expect(formatTenantQuotaSummary(checks)).toMatch(
		/origin_pool · used 0 · limit 2.*Name Upstream Pools · Description: Routes to origins\./,
	);
	expect(quotaRowFields({ key: "test", category: "apis", rate: 0, burst: 1.25, unit: "per-second" })).toEqual([
		["Used", "unavailable"],
		["Rate", "0"],
		["Burst", "1.25"],
		["Unit", "per-second"],
	]);
});

test("searches captured descriptions and display names and inspects full text in a short pane", () => {
	const component = new TenantQuotaReportComponent(
		{ ...report, key: undefined, count: undefined, rows: JSON.parse(JSON.stringify(report.rows)) },
		() => {},
		() => 15,
	);
	const render = (width: number) => Bun.stripANSI(component.render(width).join("\n"));
	component.handleInput("\r");
	component.handleInput("origin health");
	expect(render(120)).toContain("Checks the current");
	expect(render(40)).toContain("Origin health check");
	component.handleInput("\r");
	expect(render(154)).toContain("Origin health check");
	component.handleInput("\x1b[6~");
	expect(render(154).replace(/[│\s]+/g, " ")).toContain("after the preview has been shortened.");
	component.handleInput("\x1b");
	component.handleInput("\x1b");
	component.handleInput("shortened");
	expect(render(120)).toContain("1/1");
	component.handleInput("\r");
	expect(render(154)).toContain("Quota counter");
});

test("chat card distinguishes missing coverage, unknown capacity, and observed zero", () => {
	const overview = {
		...report,
		key: undefined,
		count: undefined,
		inventory: undefined,
		rows: [{ category: "objects" as const, key: "uncapped-counter", used: 0, maximum: -1 }],
	};
	const plain = Bun.stripANSI(renderQuotaCard(overview, 40).join("\n"));
	expect(plain).toMatch(/API limits +0 +Missing/);
	expect(plain).toContain("Used 0 · Limit No cap");
	expect(plain).toContain("Remaining unknown");
});

test.each([40, 76, 120, 154])("quota overview and details fit %i columns", width => {
	const component = new TenantQuotaReportComponent(
		report,
		() => {},
		() => 24,
	);
	for (const key of ["", "\r"]) {
		if (key) component.handleInput(key);
		const lines = component.render(width);
		expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
		expect(lines.length).toBeLessThanOrEqual(24);
		const plain = Bun.stripANSI(lines.join("\n")).replace(/\s+/g, " ");
		for (const label of [
			"Tenant fixture",
			"Selected namespace selected",
			"Insufficient capacity",
			"Requested 120",
			"Available 119",
			"Shortfall 1",
		])
			expect(plain).toContain(label);
	}
	component.handleInput("\r");
	const inspected = Bun.stripANSI(component.render(154).join("\n"));
	expect(inspected).toContain(longKey);
	expect(inspected).toContain("9007199254740991");
});

test("search clears before leaving details and export retains the complete observation", () => {
	const exports: string[] = [];
	const component = new TenantQuotaReportComponent(
		report,
		action => {
			if (action) exports.push(action);
		},
		() => 25,
	);
	component.handleInput("\r");
	component.handleInput("absent");
	expect(Bun.stripANSI(component.render(76).join("\n"))).toContain("No matching counters");
	component.handleInput("\x1b");
	expect(Bun.stripANSI(component.render(40).join("\n"))).toContain("Search");
	component.handleInput("\x1bOS");
	expect(exports).toEqual(["export"]);
});

test("exports evidence with exact figures, distinct sentinels, and spreadsheet-safe text", () => {
	const csv = serializeTenantQuotaReport(report, "csv");
	expect(csv).toContain("9007199254740991");
	expect(csv).toContain("1.25,-1");
	expect(csv).toContain('"\'-formula"');
	const json = JSON.parse(serializeTenantQuotaReport(report, "json"));
	expect(json.version).toBe(1);
	expect(json.report).toEqual({
		...report,
		rows: [
			{ ...report.rows[0], shortName: "Origin health check", shortNameSource: "captured" },
			{ ...report.rows[1], shortName: "Uncapped capacity", shortNameSource: "captured" },
		],
	});
	const formula = { ...report.rows[0], displayName: "=1+1", description: '@SUM("a", 1)' };
	const csvFormula = serializeTenantQuotaReport({ ...report, rows: [formula] }, "csv");
	expect(csvFormula.split("\r\n")[0]).toEndWith(",short_name,short_name_source,description");
	expect(csvFormula).toContain(`"'=1+1","captured","'@SUM(""a"", 1)"`);
	expect(
		serializeTenantQuotaReport({ ...report, rows: [] }, "csv")
			.trim()
			.split("\n"),
	).toHaveLength(1);
});

test("pages narrow counters as complete records and retains the selected row across resize", () => {
	const counters = Array.from({ length: 21 }, (_, index) => ({
		category: "objects" as const,
		key: `counter-${String(index).padStart(2, "0")}`,
		used: index,
		maximum: 90,
	}));
	const component = new TenantQuotaReportComponent(
		{ ...report, rows: counters, count: undefined, key: undefined },
		() => {},
		() => 19,
	);
	component.handleInput("\r");
	const render = (width: number) => Bun.stripANSI(component.render(width).join("\n"));
	expect(render(40)).toContain("counter-20");
	component.handleInput("\x1b[6~");
	const page = render(40);
	for (const line of page.split("\n").filter(line => line.includes("counter-"))) {
		const index = page.split("\n").indexOf(line);
		expect(
			page
				.split("\n")
				.slice(index - 2, index)
				.join(" "),
		).toMatch(/Used \d+ · Limit 90 · Remaining \d+/);
	}
	expect(render(120)).toContain("Remaining");
	expect(render(120)).toMatch(/counter-1\d/);
});

test("separates missing categories, observed zero, comparison and paged inventory", () => {
	const evidence: TenantQuotaReport = {
		...report,
		count: undefined,
		key: undefined,
		rows: [
			{
				category: "objects",
				key: "healthcheck",
				used: 0,
				maximum: null,
				comparison: { outcome: "conflict", usageMaximum: 0, configuredMaximum: 50 },
			},
		],
		verifyLimits: true,
		inventory: { namespace: "inventory", count: 0, more: true, status: 200 },
	};
	const overview = new TenantQuotaReportComponent(
		evidence,
		() => {},
		() => 48,
	)
		.render(100)
		.join("\n");
	for (const text of [
		"endpoints disagree",
		"HTTP 200 · maximum 0",
		"HTTP 503 · maximum 50",
		"0 visible on the returned page",
		"more pages available",
		"0 counters returned",
		"Missing from usage response",
	])
		expect(Bun.stripANSI(overview)).toContain(text);
});

test("local export review defaults to Cancel and writes the full report when explicitly confirmed", async () => {
	const directory = await mkdtemp(join(tmpdir(), "xcsh-quota-export-test-"));
	try {
		const path = join(directory, "report.json");
		await writeFile(path, "existing");
		let confirm = false;
		let reviewText = "";
		const ctx = {
			sessionManager: { getSessionId: () => "fixture", getSessionFile: () => undefined, getCwd: () => directory },
			showHookCustom: (
				factory: (
					ui: { terminal: { rows: number }; requestRender(): void },
					theme: undefined,
					keys: undefined,
					done: (outcome: ReviewedActionOutcome) => void,
				) => ReviewedActionDialog<unknown>,
			) =>
				new Promise(resolve => {
					const dialog = factory({ terminal: { rows: 28 }, requestRender() {} }, undefined, undefined, resolve);
					reviewText = Bun.stripANSI(dialog.render(76).join("\n"));
					if (confirm) dialog.handleInput("\x1b[B");
					dialog.handleInput("\r");
				}),
		} as unknown as InteractiveModeContext;
		expect(await exportTenantQuotaReport(ctx, report, "json", path)).toBeUndefined();
		expect(reviewText).toContain("Replace file");
		expect(await readFile(path, "utf8")).toBe("existing");
		confirm = true;
		expect(await exportTenantQuotaReport(ctx, report, "json", path)).toBe(await realpath(path));
		expect(await readFile(path, "utf8")).toBe(serializeTenantQuotaReport(report, "json"));
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(await readdir(directory)).toEqual(["report.json"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
