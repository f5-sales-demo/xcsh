import { beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { exportTenantQuotaReport } from "../src/export/tenant-quota";
import type { ReviewedActionDialog, ReviewedActionOutcome } from "../src/modes/components/reviewed-action-dialog";
import { renderQuotaCard, TenantQuotaReportComponent } from "../src/modes/components/tenant-quota-report";
import { getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { serializeTenantQuotaReport } from "../src/services/tenant-quota-report";
import { formatTenantQuotaSummary, type TenantQuotaReport } from "../src/services/tenant-quotas";

const longKey = "very-long-resource-identifier-that-needs-a-short-label-on-small-views";
const report: TenantQuotaReport = {
	tenant: "fixture",
	targetNamespace: "selected",
	observedAt: "2026-01-01T00:00:00.000Z",
	completeness: "Partial quota data",
	key: longKey,
	count: 120,
	rows: [
		{ category: "objects", key: longKey, used: 9007199254740872, maximum: Number.MAX_SAFE_INTEGER },
		{ category: "resources", key: "-formula", used: 1.25, maximum: -1 },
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

test.each([40, 76, 120, 154])("chat card fits %i columns with ranked and complete quota evidence", width => {
	const overview: TenantQuotaReport = {
		...report,
		key: undefined,
		count: undefined,
		inventory: undefined,
		rows: [
			...report.rows,
			{ category: "objects", key: "exhausted-counter", used: 0, maximum: 0 },
			{ category: "objects", key: "tight-a", used: 9, maximum: 10 },
			{ category: "objects", key: "tight-b", used: 18, maximum: 20 },
			{ category: "objects", key: "unknown-counter", used: 0, maximum: null },
			{ category: "objects", key: "uncapped-counter", used: 0, maximum: -1 },
		],
	};
	const lines = renderQuotaCard(overview, width, false, false);
	expect(lines.every(line => visibleWidth(line) <= Math.min(width, 100))).toBe(true);
	const plain = Bun.stripANSI(lines.join("\n"));
	for (const text of [
		"Tenant quota report",
		"Tenant fixture",
		"Selected namespace selected",
		overview.observedAt,
		"1 exhausted · 3 tight",
		"tight-a",
		"/tenant-quotas --last",
	])
		expect(plain).toContain(text);
	expect(plain).toMatch(/Objects +6 +Returned/);
	expect(plain).toMatch(/Resources +1 +Returned/);
	expect(plain).toMatch(/API limits +0 +Missing/);
	expect(plain.indexOf("exhausted-counter")).toBeLessThan(plain.indexOf("tight-a"));
	expect(plain).not.toContain(longKey);
	expect(plain).toContain("1 unknown");
	expect(plain).toContain("1 no finite cap");
	expect(formatTenantQuotaSummary(overview)).toContain(`${longKey} · used 9007199254740872`);
	if (width === 40) {
		expect(plain).toContain("2/4 shown");
		expect(plain).toContain("Used 0 · Limit 0");
	} else {
		expect(plain).toContain("4/4 shown");
		expect(plain).toMatch(/9007199254740872 +9007199254740991 +119/);
		expect(plain).toMatch(/Counter +Used +Limit +Remaining/);
	}
});

test("expanded card includes full named priorities and distinguishes available and unknown capacity", () => {
	const rows: TenantQuotaReport["rows"] = [
		{ category: "objects", key: "full", used: 0, maximum: 0 },
		{ category: "objects", key: longKey, used: 9, maximum: 10 },
		{ category: "objects", key: "spare", used: 9, maximum: 100 },
		{ category: "objects", key: "unknown", used: 0, maximum: null },
		{ category: "objects", key: "uncapped", used: 0, maximum: -1 },
	];
	const overview = { ...report, key: undefined, count: undefined, inventory: undefined, rows };
	const expanded = Bun.stripANSI(renderQuotaCard(overview, 100, true, false).join("\n"));
	expect(expanded).toContain("Exhausted object quotas");
	expect(expanded).toContain("Tight object quotas");
	expect(expanded).toContain(longKey);
	expect(expanded).toContain("Used 9 · Limit 10 · Remaining 1");
	expect(expanded).toContain("1 available · 1 unknown · 1 no finite cap");

	const available = Bun.stripANSI(renderQuotaCard({ ...overview, rows: rows.slice(2) }, 76, false, false).join("\n"));
	expect(available).toContain("No exhausted or tight object quotas");
	const unknown = Bun.stripANSI(renderQuotaCard({ ...overview, rows: rows.slice(3) }, 76, false, false).join("\n"));
	expect(unknown).not.toContain("No exhausted or tight object quotas");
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
	expect(json).toEqual({ version: 1, report });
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
		expect(page.split("\n")[index + 1]).toMatch(/Used \d+ · Limit 90 · Remaining \d+/);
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
		expect(JSON.parse(await readFile(path, "utf8")).report).toEqual(report);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(await readdir(directory)).toEqual(["report.json"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
