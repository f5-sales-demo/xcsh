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
				expect(rendered).toContain('"seconds":0');
				expect(rendered.includes('state: "ready"')).toBe(expanded);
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
				contextName: "tenant-b",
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
			expect(rendered).toContain("Context tenant-b");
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

	it("renders mutation success with glyph and verb", async () => {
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
