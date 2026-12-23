import { beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { getThemeByName, initTheme, type Theme } from "../../src/modes/theme/theme";
import type { XcshApiToolDetails } from "../../src/tools/xcsh-api";
import { renderPreparedAudit, xcshApiToolRenderer } from "../../src/tools/xcsh-api-renderer";

let theme: Theme;
beforeAll(async () => {
	await initTheme();
	theme = (await getThemeByName("xcsh-dark"))!;
});

const collection = "/api/config/namespaces/lab/healthchecks";
const named = `${collection}/checkout-ready`;
const scope = { tenant: "tenant-fixture", namespaces: ["lab"], tenantWide: false };
type Result = Parameters<typeof xcshApiToolRenderer.renderResult>[0];

function fixture(path: string, value: unknown, details: Partial<XcshApiToolDetails> = {}, isError = false): Result {
	return {
		content: [{ type: "text", text: `${details.status ?? 200} \n\n${JSON.stringify(value)}` }],
		details: {
			status: 200,
			method: "GET",
			url: `https://fixture.test${path}`,
			requestId: "request-fixture",
			scope,
			...details,
		},
		isError,
	};
}

function paint(result: Result, expanded: boolean, width = 120): string[] {
	const rows = xcshApiToolRenderer
		.renderResult(result, { expanded, isPartial: false, shortcut: "alt+o" }, theme)
		.render(width)
		.map(stripVTControlCharacters);
	expect(rows.every(line => visibleWidth(line) <= width && !line.includes("\n"))).toBe(true);
	if (!expanded) expect(rows).toHaveLength(1);
	return rows;
}

it("renders the verified anchor and nearby records with the actual audit coverage", () => {
	const path = "/api/data/namespaces/lab/audit_logs";
	const audit = {
		namespace: "lab",
		mode: "activity",
		startTime: "2026-12-20T13:55:00Z",
		endTime: "2026-12-20T14:25:00Z",
		filters: { actors: ["alex@example.test"] },
		coverage: "partial",
		omitted: 1,
		canContinue: true,
		pages: [],
		scanned: 3,
		changes: [
			{
				time: "2026-12-20T14:10:00Z",
				actor: "alex@example.test",
				operation: "Replace",
				resource: { kind: "healthcheck", name: "checkout-hc" },
				outcome: "successful",
				reference: "anchor",
				fields: [],
				diff: "unavailable",
			},
			{
				time: "2026-12-20T14:06:00Z",
				actor: "alex@example.test",
				operation: "Replace",
				resource: { kind: "healthcheck", name: "unrelated-hc" },
				outcome: "successful",
				reference: "nearby",
				fields: [],
				diff: "unavailable",
			},
		],
	} satisfies NonNullable<XcshApiToolDetails["audit"]>;
	const result = fixture(path, {}, { method: "POST", audit });
	expect(renderPreparedAudit(result.details)).toBeUndefined();
	const answer = renderPreparedAudit({ ...result.details!, nearbyAnchor: "anchor" });
	expect(answer).toContain(
		"14:10:00Z · alex@example.test · Replace · healthcheck/checkout-hc · successful · anchor event",
	);
	expect(answer).toContain("14:06:00Z · alex@example.test · Replace · healthcheck/unrelated-hc · successful");
	expect(answer).toContain("Coverage partial");
	expect(answer).toContain("1 matching events omitted");
	expect(answer).toContain("audit continuation");
});

it("separates scanned namespace rows from matching writes in a calendar audit", () => {
	const path = "/api/data/namespaces/lab/audit_logs";
	const audit = {
		namespace: "lab",
		mode: "history",
		kind: "healthcheck",
		name: "checkout-hc",
		startTime: "2026-12-15T05:00:00Z",
		endTime: "2026-12-16T05:00:00Z",
		excludeEnd: true,
		coverage: "complete",
		matching: "1",
		scanned: 1,
		pages: [],
		changes: [],
	} satisfies NonNullable<XcshApiToolDetails["audit"]>;
	const result = fixture(path, {}, { method: "POST", audit });
	const answer = renderPreparedAudit(result.details);
	expect(answer).toContain("Audit history for healthcheck/checkout-hc in lab");
	expect(answer).toContain("Namespace audit records scanned: 1.");
	expect(answer).toContain("No matching configuration writes were returned.");
	expect(answer).toContain("2026-12-16T05:00:00Z (end excluded)");

	const partial = fixture(path, {}, { method: "POST", audit: { ...audit, coverage: "partial" } });
	const partialAnswer = renderPreparedAudit(partial.details);
	expect(partialAnswer).toContain("No matching configuration writes could be verified");
	expect(partialAnswer).not.toContain("No matching configuration writes were returned.");
});

it("shows bounded response-format evidence on failed GETs", () => {
	const path = "/api/config/namespaces/lab/http_loadbalancers/shop";
	const failed = fixture(`${path}?response_format=GET_RSP_FORMAT_GET_SPEC&token=query-secret`, {}, { status: 400 });
	const expanded = paint(failed, true).join("\n");
	expect(expanded).toContain("response_format: GET_RSP_FORMAT_GET_SPEC");
	expect(expanded).not.toContain("query-secret");

	const blocked = fixture(
		`${path}?response_format=REPLACE`,
		{},
		{ status: 0, requestId: "", invalidQueryParameter: "response_format" },
		true,
	);
	expect(paint(blocked, false).join("\n")).toContain("Invalid query");
	const evidence = paint(blocked, true).join("\n");
	expect(evidence).toContain("Blocked before sending");
	expect(evidence).toContain("response_format: REPLACE");
	expect(evidence).not.toContain("No HTTP response");
});

describe.each([36, 76, 120])("XC API at %i columns", width => {
	it("keeps one line before and after a write and surfaces its verified outcome", () => {
		const args = { method: "POST", path: collection, payload: { metadata: { name: "checkout-ready" } } };
		const call = xcshApiToolRenderer.renderCall(args, { expanded: false, isPartial: true, shortcut: "alt+o" }, theme);
		const pending = call.render(width).map(stripVTControlCharacters);
		expect(pending).toHaveLength(1);
		expect(pending[0]).toMatch(/^▸ .*Pending/);
		const result = fixture(
			named,
			{ spec: { interval: 17, timeout: 3 } },
			{
				method: "POST",
				mutationPreflight: { outcome: "absent", status: 404 },
				mutationReadback: { outcome: "verified", status: 200, attempts: 1 },
			},
		);
		expect(paint(result, false, width)[0]).toMatch(/^▸ .*Settings verified/);
		const expanded = paint(result, true, width).join("\n");
		for (const value of [
			"▾",
			"Before",
			"Write",
			"After",
			"HTTP 404",
			"interval: 17",
			"Request evidence",
			"request-fixture",
		]) {
			expect(expanded).toContain(value);
		}
	});

	it("renders the last row, deep fields and full safe values with no continuation or control payloads", () => {
		const deep = Array.from({ length: 30 }).reduce<Record<string, unknown>>(value => ({ deep: value }), {
			last: "deep-value",
		});
		const items = Array.from({ length: 125 }, (_, i) => ({ name: `item-${i}` }));
		const tail = `${"界🙂".repeat(70)}end-of-long-value`;
		const result = fixture(collection, { items, next_page_token: "unsafe-cursor" });
		result.content.push(
			{
				type: "text",
				text: JSON.stringify({
					serialized: JSON.stringify({ deep, req_headers: { private: "unsafe-header" }, description: tail }),
					pem: "-----BEGIN PRIVATE KEY-----\nunsafe-pem\n-----END PRIVATE KEY-----",
					bell: "\x1b]0;unsafe-title\x07safe-text",
					newline: "first-line\nlast-line",
				}),
			},
			{ type: "text", text: "Malformed legacy line: {oops\nAuthorization: old-opaque-value\nlast legacy line" },
		);
		expect(paint(result, false, width)[0]).toContain("Partial page");
		const expanded = paint(result, true, width);
		const text = expanded.join("\n");
		for (const value of [
			"item-0",
			"item-124",
			"deep-value",
			"end-of-long",
			"last-line",
			"safe-text",
			"last legacy line",
			"redacted",
		]) {
			expect(text).toContain(value);
		}
		expect(expanded.join("").match(/界/g)?.length).toBe(70);
		expect(expanded.join("").match(/🙂/g)?.length).toBe(70);
		expect(text).not.toMatch(/unsafe-|old-opaque-value/);
	});
});

it("distinguishes a rejected write, a blocked preflight, and an accepted write with no proof", () => {
	const fields = { message: "Actionable reason" };
	const rejected = fixture(named, fields, { method: "PUT", status: 403 }, true);
	const blocked = fixture(named, fields, { method: "PUT", status: 404, writeAttempted: false }, true);
	const absent = fixture(
		named,
		{},
		{ method: "DELETE", status: 404, writeAttempted: false, mutationPreflight: { outcome: "absent", status: 404 } },
	);
	expect(paint(rejected, false)[0]).toContain("HTTP 403");
	expect(paint(blocked, false)[0]).toContain("Write blocked");
	expect(paint(absent, false)[0]).toContain("Already absent");
	for (const outcome of ["mismatch", "unavailable", "verified"] as const) {
		const result = fixture(
			named,
			fields,
			{ method: "DELETE", mutationReadback: { attempts: 5, status: 200, outcome } },
			outcome !== "verified",
		);
		expect(paint(result, false)[0]).toContain(
			{
				mismatch: "Readback mismatch",
				unavailable: "Accepted, unverified",
				verified: "Absence verified",
			}[outcome],
		);
		expect(paint(result, true).join("\n")).toContain("5 readback attempts");
	}
});

it("surfaces structured create outcomes and warnings in persisted tool results", () => {
	const duplicate = fixture(
		named,
		{},
		{
			method: "POST",
			status: 409,
			createOutcome: {
				outcome: "duplicate",
				attempted: true,
				message: "A named read confirmed the resource already exists.",
			},
		},
	);
	expect(paint(duplicate, false)[0]).toContain("Already exists");
	expect(paint(duplicate, true).join("\n")).toContain("A named read confirmed");
	const result = fixture(
		named,
		{},
		{
			method: "POST",
			mutationReadback: { outcome: "verified", status: 200, attempts: 1 },
			createOutcome: {
				outcome: "created",
				attempted: true,
				message: "Created",
				warnings: ["observed usage 4 · limit 5 · projected remaining 0"],
			},
		},
	);
	for (const expanded of [false, true]) {
		const rows = xcshApiToolRenderer
			.renderResult(result, { expanded, isPartial: false }, theme)
			.render(76)
			.map(stripVTControlCharacters);
		expect(rows[0]).toContain("Created · quota warning");
		expect(rows.join("\n")).toContain("observed usage 4 · limit 5 · projected remaining 0");
	}
});

it("explains legacy partial inventory and retains its evidence once", () => {
	const result = fixture(
		collection,
		{},
		{
			status: 207,
			batchSize: 2,
			batchSuccessCount: 1,
			batchTotalItems: 4,
			batchExternalVisibleItems: 2,
			batchUnknownScopeItems: 1,
			batchOutcomes: [
				{ path: collection, status: 200, counts: { confirmed: 4, external: 2, unknown: 1 }, morePages: true },
				{ path: named, status: 403 },
			],
		},
	);
	result.content = [{ type: "text", text: "legacy relationship: checkout-ready" }];
	expect(paint(result, false)[0]).toContain("Incomplete");
	const text = paint(result, true).join("\n");
	for (const evidence of [
		"Completed paths: 1/2",
		"Confirmed members: 4",
		"External-visible: 2",
		"Unknown scope: 1",
		"More pages",
		"Unavailable",
	]) {
		expect(text).toContain(evidence);
	}
	expect(text.match(/legacy relationship/g)).toHaveLength(1);
});

it("keeps nested aggregation fields, matching counts, and request evidence independent of journal formatting", () => {
	const path = "/api/data/namespaces/lab/access_logs/aggregation";
	const result = fixture(
		path,
		{
			total_hits: "9007199254740993",
			aggs: {
				response_codes: {
					field_aggregation: { buckets: [{ key: "204", doc_count: 1, nested: { condition: "last" } }] },
				},
			},
		},
		{ method: "POST", resolvedPayload: JSON.stringify({ start_time: "2026-12-16T01:00:00Z" }), retried: true },
	);
	const text = paint(result, true).join("\n");
	for (const value of [
		"9007199254740993",
		"response_codes",
		"key: 204",
		"nested.condition: last",
		"Retries: 1",
		"start_time: 2026-12-16T01:00:00Z",
	]) {
		expect(text).toContain(value);
	}
});

it("keeps active scope and false and zero values, and only shows extra context when it adds identity", () => {
	const path = "/api/web/namespaces/system/tenant/settings";
	const result = fixture(
		path,
		{ sso_enabled: false, max_credentials_expiry: { seconds: 0 }, scim_enabled: true },
		{
			scope: { tenant: "tenant-fixture", tenantWide: true, namespaces: [] },
			contextScope: "tenant-fixture:lab",
		},
	);
	const text = paint(result, true).join("\n");
	for (const value of [
		"Tenant tenant-fixture · Tenant-wide",
		"Context tenant-fixture:lab",
		"sso_enabled: false",
		"max_credentials_expiry.seconds: 0",
		"scim_enabled: true",
	]) {
		expect(text).toContain(value);
	}
});

it("retains cutover stage, advisory and verified identity separately from ordinary updates", () => {
	const result = fixture(
		named,
		{ newUid: "recreated", targetSelections: ["https"] },
		{
			method: "PUT",
			replacementId: "replacement-1",
			replacementStage: "complete",
		},
	);
	expect(paint(result, false)[0]).toContain("Replacement verified");
	const expanded = paint(result, true).join("\n");
	for (const value of [
		"Stage: complete",
		"replacement-1",
		"downtime",
		"newUid: recreated",
		"targetSelections[1]: https",
	]) {
		expect(expanded).toContain(value);
	}
});

it("retains safe validation and guidance text from old journals without replay", () => {
	const result: Result = {
		content: [
			{ type: "text", text: 'Validation failed: path is required\n\nReceived arguments:\n{"method":"GET"}' },
			{ type: "text", text: "Older journal evidence" },
		],
		isError: true,
	};
	expect(paint(result, false)[0]).toContain("Request failed");
	const text = paint(result, true).join("\n");
	expect(text).toContain("Validation failed: path is required");
	expect(text).toContain("Older journal evidence");
});

it("renders verified settings from a retained write payload and omits repeated model guidance", () => {
	const result = fixture(
		named,
		{},
		{
			method: "PUT",
			mutationReadback: { outcome: "verified", attempts: 1, status: 200 },
			resolvedPayload: JSON.stringify({ spec: { interval: 23, headers: { authorization: "unsafe" } } }),
		},
	);
	result.content[0]!.text +=
		"\n\nRequested configuration verified by readback. Use this result when summarizing the write.";
	const expanded = paint(result, true).join("\n");
	expect(expanded).toContain("Verified settings");
	expect(expanded).toContain("interval: 23");
	expect(expanded).toContain("1 readback attempt");
	expect(expanded).not.toMatch(/unsafe|Use this result|Empty object/);
});

it("keeps conflicting audit continuation counts visible without revealing the cursor", () => {
	const result = fixture(
		"/api/data/namespaces/lab/audit_logs/scroll",
		{ logs: [], total_hits: "330", scroll_id: "private-fixture-cursor" },
		{
			method: "POST",
			auditContinuation: {
				startTime: "2026-12-18T12:00:00Z",
				endTime: "2026-12-19T12:00:00Z",
				initialMatching: "784",
				pageMatching: "330",
				coverage: "partial",
				note: "conflicting totals",
			},
		},
	);
	expect(paint(result, false)[0]).toContain("Partial page");
	const expanded = paint(result, true).join("\n");
	for (const evidence of [
		"conflicting totals",
		"Initial matching: 784",
		"This page matching: 330",
		"Original UTC window",
	]) {
		expect(expanded).toContain(evidence);
	}
	expect(expanded).not.toContain("private-fixture-cursor");
});

it("keeps skipped create and update failures through journals that omit the error flag", () => {
	for (const [method, status, preflight] of [
		["POST", 200, "present"],
		["PUT", 404, "absent"],
	] as const) {
		const result = fixture(
			named,
			{},
			{
				method,
				status,
				writeAttempted: false,
				mutationPreflight: { outcome: preflight, status },
			},
		);
		expect(paint(result, false)[0]).toContain("Write blocked");
		expect(paint(result, true).join("\n")).toContain("Blocked before sending a mutation");
	}
});

it("distinguishes a deadline and cancellation when no HTTP response arrived", () => {
	for (const [raw, outcome] of [
		["Request cancelled.", "Canceled"],
		["Request failed: aborted after timeout", "Timed out"],
	]) {
		const result = fixture(named, {}, { status: 0 });
		result.content[0]!.text = raw!;
		expect(paint(result, false)[0]).toContain(outcome!);
	}
});

it("treats graph, billing and application inventory POSTs as reads", () => {
	const cases = [
		[
			"/api/data/namespaces/lab/graph/service",
			{ data: { nodes: [{}], edges: [] } },
			"Nodes returned: 1",
			"Namespace lab",
		],
		[
			"/api/data/namespaces/system/graph/all_ns_service",
			{ data: { nodes: [], edges: [{}] } },
			"Edges returned: 1",
			"Tenant-wide",
		],
		[
			"/api/data/namespaces/system/billing/usage_summary",
			{ usage_summary_items: [] },
			"Usage summary items returned: 0",
			"Tenant-wide",
		],
		["/api/data/namespaces/system/billing/usage_details", {}, "Usage series: coverage unavailable", "Tenant-wide"],
		[
			"/api/config/namespaces/system/all_application_inventory",
			{ http_loadbalancers: { httplb_results: [{}] } },
			"HTTP load balancers returned: 1",
			"Tenant-wide",
		],
	] as const;
	for (const [path, body, count, scope] of cases) {
		const result = fixture(path, body, {
			method: "POST",
			mutationVerb: "Created",
			resolvedPayload: JSON.stringify({ limit: 3 }),
		});
		expect(paint(result, false)[0]).not.toContain("Create");
		const expanded = paint(result, true).join("\n");
		expect(expanded).toContain(count);
		expect(expanded).toContain(scope);
		expect(expanded).toContain("limit: 3");
	}
});

it("keeps query counts after the response was externalized", () => {
	const result = fixture(
		"/api/data/namespaces/system/billing/usage_details",
		{},
		{
			method: "POST",
			queryCoverage: ["Usage series returned: 319"],
		},
	);
	result.content[0]!.text = "Query completed.\n\n[Read artifact for full output]";
	expect(paint(result, false)[0]).toContain("319 returned");
	const expanded = paint(result, true).join("\n");
	expect(expanded).toContain("Usage series returned: 319");
	expect(expanded).not.toContain("coverage unavailable");
});

it("shows replacement stage once and labels actual wire request IDs", () => {
	const result = fixture(
		named,
		{ stage: "creating", replacementId: "fixture-id", message: "Original remains deleted." },
		{
			method: "PUT",
			status: 400,
			replacementId: "fixture-id",
			replacementStage: "creating",
			requestId: "fixture-operation-id",
			replacementRequests: [{ method: "POST", path: collection, status: 400, requestId: "fixture-request-id" }],
		},
		true,
	);
	const expanded = paint(result, true).join("\n");
	expect(expanded.match(/fixture-id/g)).toHaveLength(1);
	expect(expanded).toContain("Operation ID: fixture-operation-id");
	expect(expanded).toContain(`POST ${collection} · HTTP 400 · Request ID: fixture-request-id`);
});
