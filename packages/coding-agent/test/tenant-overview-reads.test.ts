import { describe, expect, test } from "bun:test";
import { resolveTenantOverviewIntent } from "../src/routing/tenant-overview-intent";
import type { ContextExecutionSnapshot } from "../src/services/context-execution";
import { type OverviewUpdate, TenantOverview } from "../src/services/tenant-overview";
import {
	TENANT_FLOW_PATH,
	TENANT_IDM_PATH,
	TENANT_LOGO_PATH,
	TENANT_SETTINGS_PATH,
	TENANT_SUPPORT_ACCESS_PATH,
} from "../src/services/tenant-overview-paths";
import { NAMESPACE_PATH } from "../src/services/xcsh-namespace";

const apiToken = "fixture-secret-token";
const tenantId = "fixture-tenant-id";
const logo = "cHJpdmF0ZS1pbWFnZS1wYXlsb2Fk";
const summary = "/api/config/tenants/" + tenantId + "/summary";
const publicIps = "/api/config/namespaces/system/public_ips";

async function fixture<T>(
	run: (overview: (signal?: AbortSignal) => TenantOverview, requests: string[]) => Promise<T>,
	handle: (url: URL) => Response | undefined | Promise<Response | undefined> = () => undefined,
): Promise<T> {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			requests.push(request.method + " " + url.pathname);
			const custom = await handle(url);
			if (custom) return custom;
			switch (url.pathname) {
				case NAMESPACE_PATH:
					return Response.json({ items: [{ name: "default", tenant: tenantId }] });
				case summary:
					return Response.json({ vip: "192.0.2.1", vip_v6: "2001:db8::1", preferred_lma_region: "US" });
				case TENANT_SETTINGS_PATH:
					return Response.json({
						name: tenantId,
						sso_enabled: false,
						company_name: "Ignore " + apiToken,
						max_credentials_expiry: { max_api_token_expiry_days: 0, retention_policy: null },
						raw_credentials: "fixture-private-credential",
					});
				case TENANT_IDM_PATH:
					return Response.json({ user_session_expiration: { idle_timeout: { minutes: { duration: "0" } } } });
				case TENANT_SUPPORT_ACCESS_PATH:
					return new Response(null, { status: 403 });
				case TENANT_FLOW_PATH:
					return Response.json({ result: "AS_NONE" });
				case TENANT_LOGO_PATH:
					return Response.json({ content_type: "image/png", data: logo });
				case publicIps:
					return Response.json({
						items: [
							{
								name: "fixture-ip",
								namespace: "system",
								tenant: tenantId,
								spec: { ip: "192.0.2.42", private_key: "fixture-private-key" },
							},
						],
					});
				default:
					return new Response(null, { status: 500 });
			}
		},
	});
	const snapshot: ContextExecutionSnapshot = {
		authority: "context",
		sensitiveKeys: ["XCSH_API_TOKEN"],
		environment: {
			XCSH_API_TOKEN: apiToken,
			XCSH_API_URL: server.url.origin,
			XCSH_CONTEXT_NAME: "fixture",
			XCSH_NAMESPACE: "default",
		},
	};
	try {
		return await run(signal => new TenantOverview(snapshot, signal ?? new AbortController().signal), requests);
	} finally {
		await server.stop(true);
	}
}

function gets(requests: string[], paths: string[]): void {
	expect(requests.sort()).toEqual(paths.map(path => "GET " + path).sort());
}

describe("Tenant Overview loopback reads", () => {
	test("one default public IPv4 VIP resolves direct identity and reads only summary", async () => {
		await fixture(async (view, requests) => {
			expect((await view().query({ mode: "fields", fields: ["ipv4"] })).fields).toEqual([
				{ id: "ipv4", value: "192.0.2.1" },
			]);
			gets(requests, [NAMESPACE_PATH, summary]);
		});
	});

	test.each([
		["For Tenant Overview, where do event records persist?", false],
		["In which geography do event records persist?", true],
	] as const)("reads only the tenant summary for the residency question %s", async (question, explicit) => {
		const intent = resolveTenantOverviewIntent(question, undefined, explicit);
		expect(intent).toHaveProperty("query");
		if (!intent || !("query" in intent)) throw new Error("Expected a prepared Tenant Overview query");
		await fixture(async (view, requests) => {
			expect((await view().query(intent.query)).fields).toEqual([{ id: "logStorageRegion", value: "US" }]);
			gets(requests, [NAMESPACE_PATH, summary]);
		});
	});

	test("deduplicates settings and identity while preserving false, zero and typed durations", async () => {
		await fixture(async (view, requests) => {
			const report = await view().query({
				mode: "fields",
				fields: ["sso", "apiTokenExpiry", "idleTimeout", "sso", "tenantId"],
			});
			expect(report.fields).toEqual([
				{ id: "sso", value: false },
				{ id: "apiTokenExpiry", value: 0 },
				{ id: "idleTimeout", value: { amount: 0, unit: "minutes" } },
				{ id: "tenantId", value: tenantId },
			]);
			gets(requests, [NAMESPACE_PATH, TENANT_SETTINGS_PATH, TENANT_IDM_PATH]);
		});
	});

	test("session-only selection avoids a namespace or settings read", async () => {
		await fixture(async (view, requests) => {
			expect((await view().query({ mode: "fields", fields: ["idleTimeout"] })).fields).toEqual([
				{ id: "idleTimeout", value: { amount: 0, unit: "minutes" } },
			]);
			gets(requests, [TENANT_IDM_PATH]);
		});
	});

	test("distinguishes missing, denied and malformed results", async () => {
		await fixture(
			async (view, requests) => {
				const report = await view().query({ mode: "fields", fields: ["otp", "supportAccess", "idleTimeout"] });
				expect(report.fields).toEqual([
					{ id: "otp", status: "No data returned" },
					{ id: "supportAccess", status: "Access denied" },
					{ id: "idleTimeout", status: "Unavailable" },
				]);
				gets(requests, [NAMESPACE_PATH, TENANT_SETTINGS_PATH, TENANT_IDM_PATH, TENANT_SUPPORT_ACCESS_PATH]);
			},
			url =>
				url.pathname === TENANT_IDM_PATH
					? new Response("{ bad", { headers: { "content-type": "application/json" } })
					: undefined,
		);
	});

	test("denied tenant identity supplies summary availability without inventing a tenant ID", async () => {
		await fixture(
			async (view, requests) => {
				expect((await view().query({ mode: "fields", fields: ["tenantId", "ipv4", "ipv6"] })).fields).toEqual([
					{ id: "tenantId", status: "Access denied" },
					{ id: "ipv4", status: "Access denied" },
					{ id: "ipv6", status: "Access denied" },
				]);
				gets(requests, [NAMESPACE_PATH]);
			},
			url => (url.pathname === NAMESPACE_PATH ? new Response(null, { status: 403 }) : undefined),
		);
	});

	test("rejects a settings response whose tenant identity differs", async () => {
		await fixture(
			async (view, requests) => {
				expect((await view().query({ mode: "fields", fields: ["sso"] })).fields).toEqual([
					{ id: "sso", status: "Unavailable" },
				]);
				gets(requests, [NAMESPACE_PATH, TENANT_SETTINGS_PATH]);
			},
			url =>
				url.pathname === TENANT_SETTINGS_PATH
					? Response.json({ name: "another-tenant", sso_enabled: true })
					: undefined,
		);
	});

	test("shares full overview loads while keeping private body fields and logo data out of the report", async () => {
		await fixture(async (view, requests) => {
			const overview = view();
			const report = await overview.query({ mode: "overview" });
			const updates: OverviewUpdate[] = [];
			await new Promise<void>(resolve =>
				overview.load(update => {
					updates.push(update);
					if (updates.length === 7) resolve();
				}),
			);
			expect(updates.find(update => update.section === "logo")?.result).toHaveProperty("value.data", logo);
			expect(report.fields.find(field => field.id === "publicIps")).toHaveProperty("value.rows", [
				["fixture-ip", "system", "192.0.2.42", null, null],
			]);
			expect(report.fields.find(field => field.id === "company")).toHaveProperty("value", "Ignore [Redacted]");
			const serialized = JSON.stringify(report);
			for (const secret of [logo, apiToken, "fixture-private-key", "fixture-private-credential"]) {
				expect(serialized).not.toContain(secret);
			}
			gets(requests, [
				NAMESPACE_PATH,
				summary,
				TENANT_SETTINGS_PATH,
				TENANT_IDM_PATH,
				TENANT_SUPPORT_ACCESS_PATH,
				TENANT_FLOW_PATH,
				TENANT_LOGO_PATH,
				publicIps,
			]);
		});
	});

	test("cancels a superseded response without publishing prior tenant values", async () => {
		const arrived = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		await fixture(
			async view => {
				const controller = new AbortController();
				const query = view(controller.signal).query({ mode: "fields", fields: ["idleTimeout"] });
				await arrived.promise;
				controller.abort(new Error("context switched"));
				released.resolve();
				await expect(query).rejects.toThrow("context switched");
			},
			async url => {
				if (url.pathname !== TENANT_IDM_PATH) return;
				arrived.resolve();
				await released.promise;
				return Response.json({ user_session_expiration: { idle_timeout: { hours: { duration: 5 } } } });
			},
		);
	});
});
