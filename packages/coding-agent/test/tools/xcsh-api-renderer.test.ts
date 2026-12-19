import { beforeAll, describe, expect, it } from "bun:test";
import { getThemeByName, initTheme } from "../../src/modes/theme/theme";
import { xcshApiToolRenderer } from "../../src/tools/xcsh-api-renderer";

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("xcshApiToolRenderer.renderResult", () => {
	beforeAll(async () => {
		await initTheme();
	});

	it("keeps tenant-wide settings and false and zero values visible at narrow and wide widths", async () => {
		const theme = (await getThemeByName("xcsh-dark"))!;
		const path = "/api/web/namespaces/system/tenant/settings";
		const result = {
			content: [
				{
					type: "text",
					text: '200 OK\n\n{"sso_enabled":false,"otp_enabled":true,"max_credentials_expiry":{"seconds":0},"state":"ready"}',
				},
			],
			details: {
				status: 200,
				url: `https://example.test${path}`,
				method: "GET",
				requestId: "fixture",
				resolvedPath: path,
				scope: { tenant: "delegate", namespaces: [], tenantWide: true },
			},
		};
		for (const width of [76, 150]) {
			for (const expanded of [false, true]) {
				const card = xcshApiToolRenderer.renderResult(result, { expanded, isPartial: false }, theme);
				const rendered = stripAnsi(card.render(width).join("\n"));
				expect(rendered).toContain("Tenant delegate · Tenant-wide");
				expect(rendered).toContain("sso_enabled: false");
				expect(rendered).toContain("scim_enabled: Absent");
				expect(rendered).toContain("max_credentials_expiry.seconds: 0");
				expect(rendered.includes("state: ready")).toBe(expanded);
				expect(rendered.match(/sso_enabled/g)).toHaveLength(1);
			}
		}
	});

	it("shows the admitted context on collapsed and expanded partial batch results", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const result = {
			content: [{ type: "text", text: "Inventory result" }],
			details: {
				status: 207,
				method: "GET",
				url: "https://example.test",
				requestId: "test",
				durationMs: 1,
				contextName: "12345678-1234-4234-9234-123456789abc",
				contextScope: "managed-b:operator:shared",
				batchTenant: "managed-b",
				batchNamespace: "shared",
				batchSize: 2,
				batchSuccessCount: 1,
				batchTotalItems: 4,
			},
		};
		for (const expanded of [false, true]) {
			const component = xcshApiToolRenderer.renderResult(result, { expanded, isPartial: false }, theme!);
			const rendered = stripAnsi(component.render(76).join("\n"));
			expect(rendered).toContain("Context managed-b:operator:shared");
			expect(rendered).not.toContain(result.details.contextName);
			expect(rendered).toContain("207 [1/2 ok]");
			expect(rendered).toContain("managed-b / shared");
		}
	});

	it("explains verified recreation and pending repair without a false update", async () => {
		const theme = await getThemeByName("xcsh-dark");
		for (const pending of [false, true]) {
			const result: any = {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							message: pending ? "Cutover incomplete" : "Verified cutover",
							targetSelections: ["https_auto_cert"],
							newUid: "new-uid",
						}),
					},
				],
				isError: pending,
				details: {
					status: pending ? 409 : 200,
					url: "https://example.test/api/config/namespaces/lab/http_loadbalancers/demo",
					method: "POST",
					requestId: "test",
					replacementId: "replacement-1",
					replacementStage: pending ? "verifying" : "complete",
					resourceLabel: "load balancer demo",
				},
			};
			const component = xcshApiToolRenderer.renderResult(result, { expanded: false, isPartial: false }, theme!);
			const text = stripAnsi(component.render(160).join("\n"));
			expect(text).not.toContain("Updated");
			expect(text).toContain(pending ? "do not DELETE again" : "Recreated");
			expect(text).toContain(pending ? "Replacement" : "downtime");
		}
	});

	it("renders validation errors cleanly when details is undefined", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const result = {
			content: [
				{ type: "text", text: 'Validation failed: path is required\n\nReceived arguments:\n{"method":"GET"}' },
			],
			isError: true,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "GET",
		});
		const rendered = stripAnsi(component.render(120).join("\n"));
		// Should use the simple formatErrorMessage path (no box with Guidance section)
		expect(rendered).toContain("Error:");
		expect(rendered).toContain("Validation failed");
	});

	it("renders HTTP status 200 success responses with JSON body", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const result = {
			content: [{ type: "text", text: '200 OK\n\n{"metadata":{"name":"test"}}' }],
			details: {
				status: 200,
				url: "https://api.example.com/api/config/namespaces/default/http_loadbalancers",
				method: "GET",
				requestId: "test-id",
			},
			isError: false,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "GET",
			path: "/api/config/namespaces/default/http_loadbalancers",
		});
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("200");
		expect(rendered).toContain("test");
	});

	it("handles HTTP/2 empty statusText (status line '200 ' trimmed to '200')", async () => {
		const theme = await getThemeByName("xcsh-dark");
		// HTTP/2 returns empty statusText — statusLine is "200 " which trims to "200"
		const result = {
			content: [{ type: "text", text: '200 \n\n{"metadata":{"name":"http2-test"}}' }],
			details: {
				status: 200,
				url: "https://api.example.com/api/config/namespaces/default/http_loadbalancers",
				method: "GET",
				requestId: "test-http2",
			},
			isError: false,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "GET",
			path: "/api/config/namespaces/default/http_loadbalancers",
		});
		const rendered = stripAnsi(component.render(120).join("\n"));
		// Should still parse JSON — the regex must handle "200" without trailing text
		expect(rendered).toContain("http2-test");
	});

	it("preserves full error text when first line is not an HTTP status", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const result = {
			content: [{ type: "text", text: "Error: Something went wrong\n\nMore details here" }],
			details: {
				status: 0,
				url: "",
				method: "GET",
				requestId: "test-err",
			},
			isError: true,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "GET",
			path: "/test",
		});
		const rendered = stripAnsi(component.render(120).join("\n"));
		// The "Error: Something went wrong" should NOT be stripped as a status line
		expect(rendered).toContain("Something went wrong");
	});

	it("renders error with Result glyph and actionable hint", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const result = {
			content: [
				{
					type: "text",
					text: '404 Not Found\n\n{"code":5,"message":"not found"}\n\nResource not found in namespace',
				},
			],
			details: {
				status: 404,
				url: "https://api.example.com/api/config/namespaces/default/missing",
				method: "GET",
				requestId: "test-404",
			},
			isError: true,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "GET",
			path: "/api/config/namespaces/default/missing",
		});
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("404");
		expect(rendered).toContain("Result");
		expect(rendered).toContain("not found");
		expect(rendered).toContain("Try:");
	});

	it("keeps saved mutation results readable", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const result = {
			content: [
				{
					type: "text",
					text: "200 OK\n\n{}\n\nUpdated load balancer rm-headers successfully. No verification GET is needed.",
				},
			],
			details: {
				status: 200,
				url: "https://api.example.com/api/config/namespaces/default/http_loadbalancers/rm-headers",
				method: "PUT",
				requestId: "test-put",
				mutationVerb: "Updated" as const,
				resourceLabel: "load balancer rm-headers",
			},
			isError: false,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "PUT",
			path: "/api/config/namespaces/default/http_loadbalancers/rm-headers",
		});
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("Result");
		expect(rendered).toContain("Updated load balancer rm-headers");
		expect(rendered).not.toContain("No verification GET");
		expect(rendered).not.toContain("{}");
	});

	it("shows an already-absent delete as a verified no-op", async () => {
		const theme = (await getThemeByName("xcsh-dark"))!;
		const result = {
			content: [{ type: "text" as const, text: "Already absent" }],
			details: {
				status: 404,
				url: "https://api.example.test/api/config/namespaces/demo/healthchecks/fixture",
				method: "DELETE",
				requestId: "fixture",
				mutationPreflight: { outcome: "absent" as const, status: 404 },
				writeAttempted: false as const,
			},
		};
		const card = xcshApiToolRenderer.renderResult(result, { expanded: true, isPartial: false }, theme);
		const text = stripAnsi(card.render(120).join("\n"));
		expect(text).toContain("Before write");
		expect(text).toContain("HTTP 404 · absent");
		expect(text).toContain("Already absent · no delete sent");
		expect(text).not.toContain("Deleted");
	});

	it.each([
		{ outcome: "verified", status: 404, headline: "Deleted · absence verified", reason: undefined },
		{
			outcome: "mismatch",
			status: 200,
			headline: "Write accepted · readback mismatch",
			reason: "The named resource was still present.",
		},
		{
			outcome: "unavailable",
			status: 403,
			headline: "Write accepted · verification unavailable",
			reason: "The named GET returned HTTP 403.",
		},
	] as const)("renders one delete card for $outcome", async ({ outcome, status, headline, reason }) => {
		const theme = (await getThemeByName("xcsh-dark"))!;
		const path = "/api/config/namespaces/demo/healthchecks/fixture";
		const result = {
			content: [{ type: "text" as const, text: "200 OK\n\n{}" }],
			details: {
				status: 200,
				url: `https://api.example.com${path}`,
				method: "DELETE",
				requestId: "test-delete",
				mutationVerb: "Deleted" as const,
				resourceLabel: "healthcheck fixture",
				scope: { tenant: "example", namespaces: ["demo"], tenantWide: false },
				mutationReadback: { outcome, status, attempts: 2, reason },
			},
			isError: outcome !== "verified",
		};
		const render = (expanded: boolean) =>
			stripAnsi(
				xcshApiToolRenderer.renderResult(result, { expanded, isPartial: false }, theme).render(120).join("\n"),
			);
		const collapsed = render(false);
		expect(collapsed.match(/XC-API:/g)).toHaveLength(1);
		expect(collapsed).toContain("DELETE [200]");
		expect(collapsed).toContain("Tenant example · Namespace demo");
		expect(collapsed).toContain("healthcheck fixture");
		expect(collapsed).toContain(headline);
		expect(collapsed).not.toContain(`HTTP ${status}`);
		const expanded = render(true);
		expect(expanded).toContain(`HTTP ${status} · 2 attempts`);
		if (reason) expect(expanded).toContain(reason);
	});

	it("renders GET single resource with glyph", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const result = {
			content: [{ type: "text", text: '200 OK\n\n{"metadata":{"name":"my-lb","namespace":"default"},"spec":{}}' }],
			details: {
				status: 200,
				url: "https://api.example.com/api/config/namespaces/default/http_loadbalancers/my-lb",
				method: "GET",
				requestId: "test-get",
			},
			isError: false,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "GET",
			path: "/api/config/namespaces/default/http_loadbalancers/my-lb",
		});
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("Result");
		expect(rendered).toContain("Loaded");
		expect(rendered).toContain("my-lb");
	});

	it("renders GET list with item count in glyph", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const items = [{ name: "lb-1" }, { name: "lb-2" }, { name: "lb-3" }];
		const result = {
			content: [{ type: "text", text: `200 OK\n\n${JSON.stringify({ items })}` }],
			details: {
				status: 200,
				url: "https://api.example.com/api/config/namespaces/default/http_loadbalancers",
				method: "GET",
				requestId: "test-list",
			},
			isError: false,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "GET",
			path: "/api/config/namespaces/default/http_loadbalancers",
		});
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain("Result");
		expect(rendered).toContain("3");
	});

	it("labels confirmed, external-visible, and unknown-scope batch counts", async () => {
		const theme = await getThemeByName("xcsh-dark");
		const result = {
			content: [{ type: "text", text: "Namespace member inventory: 2 confirmed member(s)." }],
			details: {
				status: 200,
				url: "https://api.example.com",
				method: "GET",
				requestId: "test-batch-scope",
				batchSize: 2,
				batchSuccessCount: 2,
				batchTotalItems: 2,
				batchExternalVisibleItems: 3,
				batchUnknownScopeItems: 4,
			},
			isError: false,
		};
		const component = xcshApiToolRenderer.renderResult(result as any, { expanded: false, isPartial: false }, theme!, {
			method: "GET",
			paths: ["*"],
		});
		const rendered = stripAnsi(component.render(160).join("\n"));
		expect(rendered).toContain("2 confirmed members");
		expect(rendered).toContain("3 external-visible");
		expect(rendered).toContain("4 unknown-scope");
		expect(rendered).toContain("200 [2/2 ok]");
	});
});

type ToolResult = Parameters<typeof xcshApiToolRenderer.renderResult>[0];

function apiResult(path: string, body: unknown, details?: Partial<NonNullable<ToolResult["details"]>>): ToolResult {
	return {
		content: [{ type: "text", text: `200 OK\n\n${JSON.stringify(body)}` }],
		details: { status: 200, url: `https://example.test${path}`, method: "GET", requestId: "fixture", ...details },
	};
}

const dataPath = "/api/data/namespaces/demo";
const configPath = "/api/config/namespaces/demo";

describe.each([76, 150])("XC API display at %i columns", width => {
	async function render(result: ToolResult, expanded: boolean): Promise<string> {
		const theme = (await getThemeByName("xcsh-dark"))!;
		return stripAnsi(
			xcshApiToolRenderer.renderResult(result, { expanded, isPartial: false }, theme).render(width).join("\n"),
		);
	}

	it.each([false, true])("renders telemetry rows and corrects saved query metadata (expanded=%s)", async expanded => {
		const result = apiResult(
			`${dataPath}/app_security/events`,
			{
				events: [
					JSON.stringify({
						time: "2026-12-16T10:00:00Z",
						vh_name: "catalog",
						risk: "high",
						action: "report",
						recommended_action: "block",
						signatures: [{ name: "Example signature" }],
						req_headers: "private-headers",
					}),
					"malformed private data",
					{
						time: "2026-12-16T09:00:00Z",
						vh_name: "checkout",
						risk: 0,
						action: "block",
						req_body: "private-body",
					},
				],
				total_hits: "9007199254740993",
				aggs: {},
				last_sort_values: { last_doc_id: "private-cursor" },
			},
			{
				method: "POST",
				mutationVerb: "Created",
				resourceLabel: "events",
				resolvedPayload: JSON.stringify({
					start_time: "2026-12-09T10:00:00Z",
					limit: 3,
					search_after: false,
					scroll_id: "private-cursor",
					query: '{vh_name="catalog"}',
				}),
				contextScope: "test:demo",
				scope: { tenant: "test", namespaces: [], tenantWide: true },
			},
		);
		const card = await render(result, expanded);
		for (const value of [
			"catalog",
			"checkout",
			"Returned: 3",
			"Matching: 9007199254740993",
			"Tenant test · Namespace demo",
			'vh_name="catalog"',
			"Query completed",
			"Continuation available",
			"1 unreadable",
			"Recommended",
			"Example signature",
		]) {
			expect(card).toContain(value);
		}
		expect(card.match(/Tenant test · Namespace demo/g)).toHaveLength(1);
		for (const value of ["Context test:demo", "Created", "Tenant-wide", "private-", "malformed private data"])
			expect(card).not.toContain(value);
		expect(card).not.toContain("No aggregation buckets returned");
		expect(card.includes("search_after: false")).toBe(expanded);
	});

	it.each([false, true])("omits the matching encoded batch context (expanded=%s)", async expanded => {
		const path = `${configPath}/http_loadbalancers`;
		const result = apiResult(
			path,
			{},
			{
				contextScope: "example%2Btenant:demo",
				scope: { tenant: "example+tenant", namespaces: ["demo"], tenantWide: false },
				batchSize: 1,
				batchSuccessCount: 1,
				batchTotalItems: 1,
				batchOutcomes: [{ path, status: 200, counts: { confirmed: 1, external: 0, unknown: 0 } }],
			},
		);
		const card = await render(result, expanded);
		expect(card.match(/Tenant example\+tenant · Namespace demo/g)).toHaveLength(1);
		expect(card).not.toContain("Context ");
		expect(card).toContain("http_loadbalancers · HTTP 200 · 1 confirmed");
		expect(card.includes("Request paths")).toBe(expanded);
	});

	it.each([false, true])("retains query coverage after response truncation (expanded=%s)", async expanded => {
		const result = apiResult(
			"/api/data/namespaces/system/billing/usage_details",
			{},
			{
				method: "POST",
				queryCoverage: ["Usage series returned: 319"],
				resolvedPayload: JSON.stringify({ step: "24h" }),
			},
		);
		result.content = [{ type: "text", text: "Query completed.\n\n[Read artifact for full output]" }];
		const card = await render(result, expanded);
		expect(card).toContain("Usage series returned: 319");
		expect(card).not.toContain("coverage unavailable");
	});

	it.each([false, true])("shows returned collections for documented reads (expanded=%s)", async expanded => {
		const cases = [
			[`${dataPath}/graph/service`, { data: { nodes: [{}], edges: [] } }, "Nodes returned: 1", "Namespace demo"],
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
			const result = apiResult(path, body, {
				method: "POST",
				mutationVerb: "Created",
				resolvedPayload: JSON.stringify({ limit: 3 }),
			});
			const card = await render(result, expanded);
			expect(card).toContain(count);
			expect(card).toContain(scope);
			expect(card).toContain("Query completed");
			expect(card).not.toContain("Created");
			expect(card.includes("limit: 3")).toBe(expanded);
		}
	});

	it.each([false, true])(
		"renders conflicting audit counts without the private cursor (expanded=%s)",
		async expanded => {
			const result = apiResult(
				`${dataPath}/audit_logs/scroll`,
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
			const card = await render(result, expanded);
			for (const evidence of [
				"partial",
				"conflicting totals",
				"Initial matching: 784",
				"This page matching: 330",
				"Original UTC window",
			]) {
				expect(card).toContain(evidence);
			}
			expect(card).not.toContain("private-fixture-cursor");
		},
	);

	it.each([false, true])("keeps distinct context and saved labels (expanded=%s)", async expanded => {
		const path = `${configPath}/http_loadbalancers`;
		const scope = { tenant: "example", namespaces: ["demo"], tenantWide: false };
		for (const contextScope of ["example:default", "operator:example:demo", "another:demo", "example:demo-extra"]) {
			const card = await render(apiResult(path, { items: [] }, { scope, contextScope }), expanded);
			expect(card).toContain("Tenant example · Namespace demo");
			expect(card).toContain(`Context ${contextScope}`);
		}
		const saved = await render(apiResult(path, { items: [] }, { scope, contextName: "Example lab" }), expanded);
		expect(saved).toContain("Context Example lab");
		const matchingSaved = await render(
			apiResult(path, { items: [] }, { scope, contextName: "example:demo" }),
			expanded,
		);
		expect(matchingSaved).not.toContain("Context ");
		const unscopedSaved = await render(apiResult(path, { items: [] }, { contextName: "example:demo" }), expanded);
		expect(unscopedSaved).toContain("Tenant unavailable · Namespace demo");
		expect(unscopedSaved).toContain("Context example:demo");
	});

	it.each([false, true])("keeps context for broader and incomplete request scopes (expanded=%s)", async expanded => {
		const contextScope = "example:demo";
		const tenantWide = await render(
			apiResult(
				"/api/data/namespaces/system/app_security/all_ns_events",
				{ events: [] },
				{
					method: "POST",
					contextScope,
					scope: { tenant: "example", namespaces: ["demo"], tenantWide: false },
				},
			),
			expanded,
		);
		expect(tenantWide).toContain("Tenant example · Tenant-wide");
		expect(tenantWide).toContain("Context example:demo");
		for (const scope of [
			{ tenant: "example", namespaces: ["demo", "other"], tenantWide: false },
			{ tenant: "example", namespaces: ["demo"], tenantWide: true },
			{ tenant: "example", namespaces: [], tenantWide: false },
		]) {
			const batch = await render(
				apiResult(
					configPath,
					{},
					{
						contextScope,
						scope,
						batchSize: 2,
						batchSuccessCount: 2,
					},
				),
				expanded,
			);
			expect(batch).toContain("Context example:demo");
		}
	});

	it.each([false, true])(
		"distinguishes an explicit zero from omitted matching counts (expanded=%s)",
		async expanded => {
			const path = `${dataPath}/app_security/incidents`;
			expect(
				await render(apiResult(path, { incidents: [], total_hits: "0" }, { method: "POST" }), expanded),
			).toContain("Matching: 0");
			expect(await render(apiResult(path, { incidents: [] }, { method: "POST" }), expanded)).toContain(
				"Matching: unavailable",
			);
			expect(await render(apiResult(path, {}, { method: "POST" }), expanded)).toContain(
				"Incident records unavailable",
			);
		},
	);

	it.each([false, true])("renders direct and nested field buckets (expanded=%s)", async expanded => {
		const path = `${dataPath}/access_logs/aggregation`;
		const card = await render(
			apiResult(
				path,
				{
					aggs: {
						direct_map: { buckets: { 201: { doc_count: 4 }, 204: { doc_count: 0 } } },
						nested_array: {
							field_aggregation: {
								buckets: [
									{ key: "202", count: 3 },
									{ key: "502", count: 0 },
								],
								sum_other_doc_count: 2,
							},
						},
						nested_map: { field_aggregation: { buckets: { 206: { count: 2 }, 501: { count: 0 } } } },
						empty_array: { field_aggregation: { buckets: [] } },
						empty_map: { field_aggregation: { buckets: {} } },
					},
				},
				{ method: "POST" },
			),
			expanded,
		);
		for (const value of ["201: 4", "204: 0", "202: 3", "502: 0", "206: 2", "501: 0", "Other matches: 2"]) {
			expect(card).toContain(value);
		}
		expect(card.match(/No buckets returned\./g)).toHaveLength(2);
		expect(card).not.toContain("Value: unavailable");
	});

	it.each([false, true])("shows aggregation, series and health evidence (expanded=%s)", async expanded => {
		const agg = await render(
			apiResult(
				`${dataPath}/access_logs/aggregation`,
				{
					total_hits: "20",
					aggs: {
						by_status: {
							sum_other_doc_count: 7,
							buckets: [
								{ key: 200, doc_count: 13 },
								{ key: 503, doc_count: 0 },
							],
						},
					},
				},
				{ method: "POST" },
			),
			expanded,
		);
		for (const value of ["by_status", "200: 13", "503: 0", "Matching: 20", "Other matches: 7"])
			expect(agg).toContain(value);
		const series = await render(
			apiResult(
				`${dataPath}/app_security/metrics`,
				{
					step: "3600s",
					data: [{ id: { sec_event_type: "WAF_SEC_EVENT" }, metric: [{ timestamp: 1797415200, value: "0" }] }],
				},
				{ method: "POST" },
			),
			expanded,
		);
		for (const value of ["3600s", "WAF_SEC_EVENT", "2026-12-16", "0"]) expect(series).toContain(value);
		const health = await render(
			apiResult(`${dataPath}/dns_load_balancers/health_status`, {
				items: [
					{ name: "healthy-example", status: [{ timestamp: 1, value: "HEALTHY" }] },
					{ name: "unknown-example" },
				],
			}),
			expanded,
		);
		for (const value of ["healthy-example", "HEALTHY", "unknown-example", "Unavailable"])
			expect(health).toContain(value);
	});

	it.each([false, true])("shows configured settings and referenced resources (expanded=%s)", async expanded => {
		const card = await render(
			apiResult(`${configPath}/http_loadbalancers/catalog`, {
				metadata: { name: "catalog", disable: false },
				spec: {
					domains: ["catalog.example.test"],
					https_auto_cert: { http_redirect: false, tls_config: { default_security: {} } },
					default_route_pools: [{ pool: { namespace: "demo", name: "catalog-pool" }, priority: 0 }],
					app_firewall: { namespace: "shared", name: "catalog-waf" },
					active_service_policies: { policies: [{ namespace: "demo", name: "catalog-policy" }] },
					extra: { filters: { route_priority: 0, headers: { authorization: "private-header" } } },
				},
			}),
			expanded,
		);
		for (const value of [
			"catalog.example.test",
			"HTTPS with automatic certificate",
			"HTTP redirect: false",
			"catalog-pool",
			"catalog-waf",
			"catalog-policy",
			"Enabled",
		])
			expect(card).toContain(value);
		expect(card.includes("route_priority")).toBe(expanded);
		expect(card).not.toContain("private-header");
	});

	it.each([false, true])(
		"shows a failure cause once and hides sensitive request values (expanded=%s)",
		async expanded => {
			const path = `${dataPath}/app_security/events`;
			const result = apiResult(
				path,
				{},
				{
					method: "POST",
					status: 400,
					resolvedPayload:
						'{"start_time":"2026-12-16T10:00:00Z","end_time":"2026-12-15T10:00:00Z","token":"private-token"}',
				},
			);
			result.content[0]!.text =
				'400 Bad Request\n\n{"message":"start_time exceeds end_time"}\n\nCheck the date range.';
			result.isError = true;
			const card = await render(result, expanded);
			expect(card).toContain("400");
			expect(card).toContain("Namespace demo");
			expect(card.match(/start_time exceeds end_time/g)).toHaveLength(1);
			expect(card).toContain("Check the date range.");
			expect(card.includes("2026-12-16T10:00:00Z")).toBe(expanded);
			expect(card).not.toContain("private-token");
		},
	);

	it.each([false, true])("reports mixed inventory outcomes and continuation (expanded=%s)", async expanded => {
		const result = apiResult(
			configPath,
			{},
			{
				status: 207,
				batchSize: 3,
				batchSuccessCount: 2,
				batchTotalItems: 0,
				batchUnknownScopeItems: 2,
				scope: { tenant: "fixture", namespaces: ["demo"], tenantWide: false },
				batchOutcomes: [
					{
						path: `${configPath}/http_loadbalancers`,
						status: 200,
						counts: { confirmed: 0, external: 0, unknown: 2 },
						morePages: true,
					},
					{ path: `${configPath}/origin_pools`, status: 403 },
					{ path: "/api/web/namespaces", status: 200 },
				],
			},
		);
		const card = await render(result, expanded);
		for (const value of [
			"207",
			"2/3 ok",
			"Inventory incomplete.",
			"http_loadbalancers",
			"0 confirmed",
			"2 unknown-scope",
			"More pages available",
			"origin_pools",
			"HTTP 403",
			"counts unavailable",
		])
			expect(card).toContain(value);
		expect(card.includes("Request paths")).toBe(expanded);
		expect(card).not.toContain("{}");
	});

	it.each([false, true])(
		"shows access-log facts and keeps tenant-wide queries tenant-wide (expanded=%s)",
		async expanded => {
			const logs = await render(
				apiResult(
					`${dataPath}/access_logs`,
					{
						logs: [
							JSON.stringify({
								time: "2026-12-16T10:00:00Z",
								vh_name: "catalog",
								method: "GET",
								rsp_code: 204,
								latency_ms: 0,
								req_headers: "private example",
							}),
						],
						total_hits: "1",
					},
					{ method: "POST" },
				),
				expanded,
			);
			for (const value of ["catalog", "Method: GET", "Status: 204", "Latency: 0 ms"]) expect(logs).toContain(value);
			expect(logs).not.toContain("private example");
			const tenant = await render(
				apiResult(
					"/api/data/namespaces/system/app_security/all_ns_events/",
					{
						total_hits: "0",
					},
					{ method: "POST", scope: { tenant: "fixture", tenantWide: true, namespaces: [] } },
				),
				expanded,
			);
			expect(tenant).toContain("Tenant fixture · Tenant-wide");
			expect(tenant).toContain("Query completed");
			expect(tenant).not.toContain("Namespace system");
		},
	);

	it.each([false, true])("preserves the system-wide alert-history exception (expanded=%s)", async expanded => {
		const body = { alerts: [], total_hits: "0" };
		const saved = { scope: { tenant: "fixture", tenantWide: false, namespaces: ["system"] } };
		const system = await render(apiResult("/api/data/namespaces/system/alerts/history/", body, saved), expanded);
		expect(system).toContain("Tenant fixture · Tenant-wide");
		expect(system).not.toContain("Namespace system");
		const namespace = await render(apiResult(`${dataPath}/alerts/history`, body, saved), expanded);
		expect(namespace).toContain("Namespace demo");
		expect(namespace).not.toContain("Tenant-wide");
	});

	it.each([false, true])("explains WAF enforcement selections without raw config (expanded=%s)", async expanded => {
		const card = await render(
			apiResult(`${configPath}/app_firewalls/catalog`, {
				metadata: { name: "catalog" },
				spec: { monitoring: {}, detection_settings: { custom_enabled: false } },
			}),
			expanded,
		);
		expect(card).toContain("WAF enforcement mode");
		expect(card).toContain("Monitoring");
		expect(card).toContain("Custom enabled: false");
		expect(card).not.toContain("{}");
	});

	it.each([false, true])(
		"decodes encoded alert history with readable labels and timestamps (expanded=%s)",
		async expanded => {
			const card = await render(
				apiResult(`${dataPath}/alerts/history`, {
					alerts: [
						JSON.stringify({
							alerts: [
								{
									startsAt: "2026-12-16T10:00:00Z",
									endsAt: "2026-12-16T10:05:00Z",
									labels: { alertname: "Sample alert", severity: "warning", private_label: "private example" },
									status: "resolved",
								},
								null,
							],
						}),
					],
					total_hits: "1",
				}),
				expanded,
			);
			for (const value of ["2026-12-16T10:00:00Z", "Sample alert", "Severity: warning", "State: resolved"])
				expect(card).toContain(value);
			expect(card).toContain("Alerts in returned records: 2");
			expect(card).toContain("1 unreadable record");
			expect(card.includes("Ended: 2026-12-16T10:05:00Z")).toBe(expanded);
			expect(card).not.toContain("private example");
		},
	);
});
