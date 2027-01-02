import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateChrome } from "../src/browser/chrome-locate";
import {
	type BrowserScreenshotRecord,
	BrowserScreenshotRun,
	browserScreenshotHref,
	readBrowserScreenshot,
	settledViewport,
} from "../src/services/browser-screenshots";
import { auditLogQueryPaths } from "../src/services/chrome-console/audit-survey";
import { chromeConsoleRequirements, launchConsoleBrowser } from "../src/services/chrome-console/browser";
import {
	formatLoadBalancerWalkthrough,
	runLoadBalancerWalkthrough,
} from "../src/services/chrome-console/load-balancer-walkthrough";
import { observeConsolePreviewReads } from "../src/services/chrome-console/preview-reads";
import { type ConsoleProxy, startConsoleProxy } from "../src/services/chrome-console/proxy";
import {
	AUDIT_LOGS,
	HOME,
	httpLoadBalancerBootstrapPaths,
	SESSION_COOKIE,
	surveyFilter,
	surveyFilterValue,
} from "../src/services/chrome-console/routes";
import { navigateChromeConsoleDocument, readChromeConsoleEvidence } from "../src/services/chrome-console/session";
import { consoleContextChangeSignal, setContextExecutionDelegatedTenant } from "../src/services/context-execution";

const token = "fixture-token";
const support = "https://support.example.test";
const prefix = "/managed_tenant/example";
const waapReads = [
	"/api/config/namespaces/default/application_inventory",
	"/api/data/namespaces/default/app_firewall/metrics",
	"/api/data/namespaces/default/app_security/events/aggregation",
	"/api/data/namespaces/default/app_security/incidents/aggregation",
	"/api/ml/data/namespaces/default/api_endpoints/stats",
];
const auditedReads = [
	"/api/data/namespaces/system/audit_logs",
	"/api/data/namespaces/system/audit_logs/aggregation",
	"/api/data/namespaces/default/graph/service",
	"/api/config/namespaces/system/validate_rules",
];
const waapBody = '{ "query": "fixture" }';
let active: ConsoleProxy | undefined;
afterEach(() => {
	active?.close();
	active = undefined;
});

test.skipIf(process.platform !== "darwin")("Chrome Console uses the native desktop on macOS", () => {
	expect(chromeConsoleRequirements()).toEqual(locateChrome() ? [] : ["Install Google Chrome."]);
	for (const display of ["isolated", "xorg", "wayland"] as const) {
		expect(chromeConsoleRequirements(display)).toEqual(["Use the native macOS desktop for Chrome Console."]);
	}
});

function local(
	proxy: ConsoleProxy,
	target: string,
	options: { method?: string; headers?: Record<string, string>; body?: string } = {},
) {
	return new Promise<{ status?: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
		const url = new URL(proxy.origin);
		const req = request(
			{
				hostname: "127.0.0.1",
				port: url.port,
				path: target,
				method: options.method ?? "GET",
				headers: {
					host: url.host,
					cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
					accept: "text/html",
					...options.headers,
				},
			},
			res => {
				let text = "";
				res.setEncoding("utf8").on("data", chunk => {
					text += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
				res.on("error", reject);
			},
		);
		req.on("error", reject);
		req.end(options.body);
	});
}

describe("Chrome Console proxy", () => {
	test.each(["", prefix])("binds reads to the context and strips sensitive headers (%s)", async scope => {
		const controller = new AbortController();
		const received: { url: string; headers: Headers; method?: string }[] = [];
		active = await startConsoleProxy({
			upstream: support,
			prefix: scope,
			token,
			signal: controller.signal,
			mode: "interactive",
			fetch: (async (url, init) => {
				received.push({ url: String(url), headers: new Headers(init?.headers), method: init?.method });
				return new Response("<html><body><h1>Audit Logs</h1></body></html>", {
					headers: {
						"Content-Type": "text/html",
						"Set-Cookie": "upstream=secret",
						"Content-Security-Policy": "upgrade-insecure-requests; default-src 'self'",
					},
				});
			}) as typeof fetch,
		});
		const result = await local(active, `${scope + AUDIT_LOGS};dateTime=604800;logsFilter=%7B%7D?key=active`, {
			headers: {
				authorization: "Bearer browser-token",
				"last-event-id": "unrelated-browser-event",
				forwarding: "untrusted",
				"x-forwarded-host": "foreign.example",
				"x-http-method-override": "DELETE",
			},
		});
		expect(result.status).toBe(200);
		expect(result.text).toBe("<html><body><h1>Audit Logs</h1></body></html>");
		expect(result.headers["set-cookie"]).toBeUndefined();
		expect(result.headers["cache-control"]).toBe("no-store");
		expect(JSON.stringify(result.headers["content-security-policy"])).not.toContain("upgrade-insecure-requests");
		expect(received).toHaveLength(1);
		expect(received[0]!.url).toBe(`${support + scope + AUDIT_LOGS}?key=active`);
		expect(received[0]!.method).toBe("GET");
		expect([...received[0]!.headers]).toEqual([
			["accept", "text/html"],
			["authorization", `APIToken ${token}`],
		]);
	});

	test("refuses other tenants, malformed targets, unsafe origins and missing cookies", async () => {
		let forwarded = 0;
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			signal: new AbortController().signal,
			mode: "interactive",
			fetch: (async () => {
				forwarded++;
				return Response.json({});
			}) as unknown as typeof fetch,
		});
		const paths = [
			`/managed_tenant/foreign${HOME}`,
			`${prefix}/web/../web/home`,
			`${prefix}/web/%2e%2e/web/home`,
			`${prefix}/web//home`,
			`/managed_tenant/foreign/api/config/namespaces`,
			`${prefix}/api/data/namespaces/system/audit_logs;dateTime=86400`,
			`${prefix}/api/config/namespaces/default/managed_tenant/foreign/api/config/namespaces`,
		];
		for (const path of paths) expect((await local(active, path)).status).toBe(403);
		const namespace = `${prefix}/api/config/namespaces`;
		expect((await local(active, namespace, { method: "DELETE" })).status).toBe(403);
		expect(
			(await local(active, namespace, { method: "POST", headers: { origin: "https://foreign.example" } })).status,
		).toBe(403);
		expect(
			(await local(active, prefix + HOME, { method: "DELETE", headers: { origin: active.origin } })).status,
		).toBe(403);
		expect((await local(active, namespace, { headers: { host: "foreign.example" } })).status).toBe(403);
		expect((await local(active, namespace, { headers: { cookie: "wrong" } })).status).toBe(403);
		expect((await local(active, namespace, { headers: { origin: "https://foreign.example" } })).status).toBe(403);
		expect(forwarded).toBe(0);
	});

	test("preserves API request bodies and enforces the size limit", async () => {
		const bodies: unknown[] = [];
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			signal: new AbortController().signal,
			mode: "interactive",
			fetch: (async (_url, init) => {
				bodies.push(init?.body);
				return Response.json({});
			}) as typeof fetch,
		});
		const target = `${prefix}/api/data/namespaces/system/audit_logs`;
		const headers = { origin: active.origin, "content-type": "application/json" };
		expect((await local(active, target, { method: "POST", headers, body: "{}" })).status).toBe(200);
		expect(
			(
				await local(active, target, {
					method: "POST",
					headers: { origin: active.origin },
					body: "{}",
				})
			).status,
		).toBe(415);
		expect(
			(
				await local(active, target, {
					method: "POST",
					headers: { ...headers, "content-length": "1048577" },
					body: " ".repeat(1048577),
				})
			).status,
		).toBe(413);
		expect(
			(
				await local(active, target, {
					method: "POST",
					headers: { ...headers, "transfer-encoding": "chunked" },
					body: " ".repeat(1048577),
				})
			).status,
		).toBe(413);
		expect(
			(await local(active, `${prefix}/api/web/namespaces/system/catalogs`, { method: "PUT", headers, body: "{}" }))
				.status,
		).toBe(200);
		expect(bodies).toHaveLength(2);
		expect(Buffer.from(bodies[0] as Uint8Array).toString()).toBe("{}");
	});

	test.each(["", prefix])("delegates Console create, update, and delete to upstream RBAC (%s)", async scope => {
		const readOnly = "restricted-fixture-token";
		const writable = "write-fixture-token";
		const route = `${scope}/api/config/namespaces`;
		const resource = `${route}/sample`;
		const received: Array<{ url: string; method?: string; headers: Headers; body?: string }> = [];
		const upstream = (async (url, init) => {
			const headers = new Headers(init?.headers);
			received.push({
				url: String(url),
				method: init?.method,
				headers,
				body: init?.body ? Buffer.from(init.body as Uint8Array).toString() : undefined,
			});
			return Response.json({}, { status: headers.get("authorization") === `APIToken ${writable}` ? 200 : 403 });
		}) as typeof fetch;
		for (const [boundToken, expected] of [
			[writable, 200],
			[readOnly, 403],
		] as const) {
			active?.close();
			active = await startConsoleProxy({
				upstream: support,
				prefix: scope,
				token: boundToken,
				signal: new AbortController().signal,
				mode: "interactive",
				fetch: upstream,
			});
			const headers = {
				origin: active.origin,
				"content-type": "application/merge-patch+json",
				"if-match": '"updated"',
				authorization: "APIToken spoofed",
			};
			const body = '{"metadata":{"name":"sample"}}';
			expect((await local(active, route, { method: "POST", headers, body })).status).toBe(expected);
			expect((await local(active, resource, { method: "PATCH", headers, body })).status).toBe(expected);
			expect((await local(active, resource, { method: "DELETE", headers: { origin: active.origin } })).status).toBe(
				expected,
			);
			const batch = received.slice(-3);
			expect(batch.map(request => [request.url, request.method, request.body])).toEqual([
				[support + route, "POST", body],
				[support + resource, "PATCH", body],
				[support + resource, "DELETE", undefined],
			]);
			for (const item of batch) expect(item.headers.get("authorization")).toBe(`APIToken ${boundToken}`);
			expect(batch[1]!.headers.get("if-match")).toBe('"updated"');
			expect(batch[1]!.headers.get("content-type")).toBe("application/merge-patch+json");
		}
	});

	test("rewrites verified redirects and provides the /login action on rejected credentials", async () => {
		let reply = new Response(null, {
			status: 302,
			headers: { Location: `${prefix + AUDIT_LOGS};dateTime=86400?q=1#view` },
		});
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			signal: new AbortController().signal,
			mode: "interactive",
			fetch: (async () => reply) as unknown as typeof fetch,
		});
		expect((await local(active, prefix + HOME)).headers.location).toBe(
			`${prefix + AUDIT_LOGS};dateTime=86400?q=1#view`,
		);
		for (const location of [`https://foreign.example${prefix}${HOME}`, `${support}/managed_tenant/foreign${HOME}`]) {
			reply = new Response(null, { status: 302, headers: { Location: location } });
			expect((await local(active, prefix + HOME)).status).toBe(502);
		}
		reply = new Response("internal credential details", { status: 401 });
		const result = await local(active, prefix + HOME);
		expect(result.status).toBe(401);
		expect(result.text).toContain("/login");
		expect(result.text).not.toContain("internal credential details");
	});

	test.each(["", prefix])("admits only the five reviewed WAAP POSTs in preview (%s)", async scope => {
		const received: Array<{ method?: string; url: string; body: string; token: string | null }> = [];
		let status = 200;
		active = await startConsoleProxy({
			upstream: support,
			prefix: scope,
			token,
			signal: new AbortController().signal,
			mode: "preview",
			fetch: (async (url, init) => {
				received.push({
					method: init?.method,
					url: String(url),
					body: Buffer.from(init?.body as Uint8Array).toString(),
					token: new Headers(init?.headers).get("authorization"),
				});
				return Response.json({}, { status });
			}) as typeof fetch,
		});
		const headers = { origin: active.origin, "content-type": "application/json; charset=utf-8" };
		const post = { method: "POST", headers, body: waapBody };
		for (const path of waapReads) expect((await local(active, scope + path, post)).status).toBe(200);
		expect(received).toEqual(
			waapReads.map(path => ({
				method: "POST",
				url: support + scope + path,
				body: waapBody,
				token: "APIToken " + token,
			})),
		);
		status = 403;
		const path = scope + waapReads[0]!;
		expect((await local(active, path, post)).status).toBe(403);
		expect(received).toHaveLength(6);
		for (const invalid of [
			path + "/",
			path + "?namespace=foreign",
			path + "/extra",
			path.replace("/default/", "/Invalid/"),
			path.replace("/default/", "/-invalid/"),
			path.replace("/default/", "/invalid-/"),
			path.replace("/default/", "/%64efault/"),
			"/managed_tenant/foreign" + waapReads[0],
		])
			expect((await local(active, invalid, post)).status).toBe(405);
		for (const method of ["PUT", "PATCH", "DELETE"]) {
			expect((await local(active, path, { ...post, method })).status).toBe(405);
		}
		const balancers = scope + "/api/config/namespaces/default/http_loadbalancers";
		expect((await local(active, balancers, post)).status).toBe(405);
		for (const method of ["PUT", "PATCH", "DELETE"]) {
			expect((await local(active, balancers + "/example", { ...post, method })).status).toBe(405);
		}
		expect(
			(await local(active, path, { ...post, headers: { ...headers, origin: "https://foreign.example" } })).status,
		).toBe(403);
		expect(
			(await local(active, path, { ...post, headers: { ...headers, "content-type": "text/plain" } })).status,
		).toBe(415);
		for (const body of ["", "null", "[]", "{broken"]) {
			expect((await local(active, path, { ...post, body })).status).toBe(400);
		}
		expect(
			(
				await local(active, path, {
					...post,
					body: " ".repeat(1048577),
					headers: { ...headers, "transfer-encoding": "chunked" },
				})
			).status,
		).toBe(413);
		expect(received).toHaveLength(6);
	});

	test.each([
		{ scope: "", namespace: "default" },
		{ scope: prefix, namespace: "default" },
		{ scope: "", namespace: "fixture-scope" },
		{ scope: prefix, namespace: "fixture-scope" },
	])("binds Load Balancers reads to the exact scoped page (%s)", async ({ scope, namespace }) => {
		const list = `/web/workspaces/distributed-apps/namespaces/${namespace}/load_balancers/http`;
		const { securityEvents, serviceGraph } = httpLoadBalancerBootstrapPaths(scope, namespace);
		const forwarded: string[] = [];
		let currentPage: string | undefined;
		active = await startConsoleProxy({
			upstream: support,
			prefix: scope,
			token,
			signal: new AbortController().signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path: list, currentPage: () => currentPage },
			fetch: (async url => {
				forwarded.push(String(url));
				return Response.json({});
			}) as typeof fetch,
		});
		const headers = { origin: active.origin, "content-type": "application/json" };
		const security = {
			aggs: {},
			namespace,
			query: "",
			start_time: "2026-12-30T12:00:00Z",
			end_time: "2026-12-31T12:00:00Z",
		};
		const graph = {
			field_selector: {},
			step: "60s",
			start_time: "1798718400",
			end_time: "1798722000",
			label_filter: [],
			group_by: [],
		};
		const post = (path: string, value: unknown, method = "POST") =>
			local(active!, path, { method, headers, body: JSON.stringify(value) });
		expect((await post(securityEvents, security)).status).toBe(405);
		currentPage = active.origin + scope + list;
		expect((await post(securityEvents, security)).status).toBe(200);
		expect((await post(serviceGraph, graph)).status).toBe(200);
		expect((await post(securityEvents, { ...security, namespace: "other" })).status).toBe(400);
		expect((await post(securityEvents, { ...security, tenant: "other" })).status).toBe(400);
		expect((await post(serviceGraph, { ...graph, namespace: "other" })).status).toBe(400);
		expect((await post(serviceGraph, { ...graph, end_time: graph.start_time })).status).toBe(400);
		expect((await post(serviceGraph, { ...graph, field_selector: null })).status).toBe(400);
		expect((await post(serviceGraph.replace(`/${namespace}/`, "/shared/"), graph)).status).toBe(405);
		expect((await post(serviceGraph.replace("/graph/service", "/graph/site"), graph)).status).toBe(405);
		expect((await post(serviceGraph + "?extra=1", graph)).status).toBe(405);
		expect((await post(`${scope}/api/config/namespaces/${namespace}/http_loadbalancers`, graph)).status).toBe(405);
		expect((await post(securityEvents, security, "PUT")).status).toBe(405);
		currentPage = active.origin + scope + list.replace(`/${namespace}/`, "/shared/");
		expect((await post(serviceGraph, graph)).status).toBe(405);
		currentPage = active.origin + scope + list.replace("/distributed-apps/", "/multi-cloud-app-connect/");
		expect((await post(serviceGraph, graph)).status).toBe(405);
		currentPage = active.origin + scope + HOME;
		expect((await post(securityEvents, security)).status).toBe(405);
		expect(forwarded).toEqual([support + securityEvents, support + serviceGraph]);
	});

	test.each(["", prefix])("scopes survey WAAP reads to the selected dashboard and body (%s)", async scope => {
		const dashboard = "/web/workspaces/web-app-and-api-protection/namespaces/default/overview/security/dashboard";
		const forwarded: string[] = [];
		let currentPage: string | undefined;
		active = await startConsoleProxy({
			upstream: support,
			prefix: scope,
			token,
			signal: new AbortController().signal,
			mode: "survey",
			bootstrapReads: true,
			waapReport: { path: dashboard, currentPage: () => currentPage },
			fetch: (async url => {
				forwarded.push(String(url));
				return Response.json({});
			}) as typeof fetch,
		});
		const headers = { origin: active.origin, "content-type": "application/json" };
		const stats = "/api/ml/data/namespaces/default/api_endpoints/stats";
		const body = {
			namespace: "default",
			include_per_vhost_stats: true,
			vhosts_filter: [],
			vhosts_types_filter: [],
		};
		const post = (path: string, value: unknown = body, method = "POST") =>
			local(active!, path, { method, headers, body: JSON.stringify(value) });
		expect((await post(scope + stats)).status).toBe(405);
		currentPage = active.origin + scope + dashboard;
		expect((await post(scope + stats)).status).toBe(200);
		expect((await post(scope + waapReads[0]!, {})).status).toBe(200);
		for (const value of [
			{ ...body, namespace: "foreign" },
			{ ...body, tenant_id: "foreign" },
			{ ...body, vhosts_filter: [{}] },
			{ namespace: "default" },
		])
			expect((await post(scope + stats, value)).status).toBe(400);
		for (const path of [
			scope + stats.replace("/default/", "/foreign/"),
			"/managed_tenant/foreign" + stats,
			scope + stats + "?extra=1",
			scope + "/api/config/namespaces/default/http_loadbalancers",
		])
			expect((await post(path)).status).toBe(405);
		expect((await post(scope + stats, body, "PUT")).status).toBe(405);
		currentPage = active.origin + scope + "/web/home";
		expect((await post(scope + stats)).headers["x-xcsh-console-boundary"]).toBe("method-refused");
		expect(forwarded).toEqual([support + scope + stats, support + scope + waapReads[0]]);
	});

	test.each(["", prefix])("admits only the selected, validated Audit Log reads (%s)", async scope => {
		const [query, aggregation] = auditLogQueryPaths(scope);
		const path = `${AUDIT_LOGS};dateTime=604800;logsFilter=${surveyFilter}`;
		let currentPage: string | undefined;
		const forwarded: string[] = [];
		active = await startConsoleProxy({
			upstream: support,
			prefix: scope,
			token,
			signal: new AbortController().signal,
			mode: "survey",
			bootstrapReads: true,
			auditLogReport: { path, currentPage: () => currentPage },
			fetch: (async url => {
				forwarded.push(String(url));
				return Response.json({});
			}) as typeof fetch,
		});
		const end = Date.now();
		const body = {
			namespace: "system",
			query: `{req_id="${surveyFilterValue}"}`,
			aggs: {},
			sort: "DESCENDING",
			start_time: new Date(end - 604_800_000).toISOString(),
			end_time: new Date(end).toISOString(),
		};
		const headers = { origin: active.origin, "content-type": "application/json" };
		const post = (endpoint: string, value: unknown = body) =>
			local(active!, endpoint, { method: "POST", headers, body: JSON.stringify(value) });
		expect((await post(query)).status).toBe(405);
		currentPage = active.origin + scope + path;
		expect((await post(query)).status).toBe(200);
		const { sort: _sort, ...agg } = body;
		expect(
			(await post(aggregation, { ...agg, aggs: { dateAggregation_auto: { date_aggregation: { step: "auto" } } } }))
				.status,
		).toBe(200);
		expect((await post(query, { ...body, query: "{}" })).status).toBe(400);
		expect((await post(query, { ...body, end_time: body.start_time })).status).toBe(400);
		expect((await post(query, { ...body, namespace: "default" })).status).toBe(400);
		expect((await post(aggregation, { ...agg, aggs: { other: {} } })).status).toBe(400);
		expect((await post(query + "?next=1")).status).toBe(405);
		expect((await post("/managed_tenant/foreign/api/data/namespaces/system/audit_logs")).status).toBe(405);
		expect(forwarded).toEqual([support + query, support + aggregation]);
	});

	test.each(["malicious-users", "threat-campaigns"])(
		"limits the selected %s report to its event aggregation",
		async report => {
			const path = `/web/workspaces/web-app-and-api-protection/namespaces/default/overview/security/${report}`;
			let currentPage = "";
			let forwarded = 0;
			const upstream = async () => {
				forwarded++;
				return Response.json({});
			};
			active = await startConsoleProxy({
				upstream: support,
				prefix,
				token,
				signal: new AbortController().signal,
				mode: "survey",
				bootstrapReads: true,
				waapReport: { path, currentPage: () => currentPage },
				fetch: Object.assign(upstream, { preconnect: fetch.preconnect }),
			});
			currentPage = active.origin + prefix + path;
			const post = {
				method: "POST",
				headers: { origin: active.origin, "content-type": "application/json" },
				body: JSON.stringify({
					aggs: {},
					namespace: "default",
					query: "",
					start_time: "2026-12-30T12:00:00Z",
					end_time: "2026-12-31T12:00:00Z",
				}),
			};
			expect((await local(active, prefix + waapReads[2]!, post)).status).toBe(200);
			expect((await local(active, prefix + waapReads[3]!, post)).status).toBe(405);
			currentPage += "/other";
			expect((await local(active, prefix + waapReads[2]!, post)).status).toBe(405);
			expect(forwarded).toBe(1);
		},
	);

	test.each(["", prefix])("admits audited data and validation POSTs only in preview (%s)", async scope => {
		const upstreamRequests: Array<{ path: string; method?: string; body: string }> = [];
		const init = { upstream: support, prefix: scope, token, signal: new AbortController().signal };
		const upstream = (async (url, options) => {
			upstreamRequests.push({
				path: new URL(String(url)).pathname,
				method: options?.method,
				body: Buffer.from(options?.body as Uint8Array).toString(),
			});
			return Response.json({});
		}) as typeof fetch;
		active = await startConsoleProxy({ ...init, mode: "preview", fetch: upstream });
		const post = {
			method: "POST",
			body: waapBody,
			headers: { origin: active.origin, "content-type": "application/json" },
		};
		for (const path of auditedReads) expect((await local(active, scope + path, post)).status).toBe(200);
		expect(upstreamRequests).toEqual(
			auditedReads.map(path => ({ path: scope + path, method: "POST", body: waapBody })),
		);
		for (const path of [
			"/api/config/namespaces/default/validate_rules",
			"/api/data/namespaces/system/audit_logs/scroll",
			"/api/data/namespaces/default/graph/all_ns_service",
			"/api/data/namespaces/default/graph/service/node",
		])
			expect((await local(active, scope + path, post)).status).toBe(405);
		active.close();
		active = await startConsoleProxy({ ...init, mode: "survey", bootstrapReads: true, fetch: upstream });
		for (const path of auditedReads) {
			expect(
				(await local(active, scope + path, { ...post, headers: { ...post.headers, origin: active.origin } }))
					.status,
			).toBe(405);
		}
		expect(upstreamRequests).toHaveLength(auditedReads.length);
	});

	test("classifies an upstream deadline and invalid success content without leaking errors", async () => {
		const init = { upstream: support, prefix, token, mode: "preview" as const, signal: new AbortController().signal };
		active = await startConsoleProxy({
			...init,
			requestTimeoutMs: 40,
			fetch: ((_url, options) =>
				new Promise<Response>((_resolve, reject) => {
					options!.signal!.addEventListener("abort", () => reject(new Error("private timeout detail")), {
						once: true,
					});
				})) as typeof fetch,
		});
		const get = await local(active, prefix + HOME);
		expect(get.status).toBe(504);
		expect(get.text).toContain("deadline");
		expect(get.text).not.toContain("private timeout detail");
		active.close();
		active = await startConsoleProxy({
			...init,
			fetch: (async () => new Response("private unexpected success")) as unknown as typeof fetch,
		});
		const bad = await local(active, prefix + auditedReads[0], {
			method: "POST",
			body: waapBody,
			headers: { origin: active.origin, "content-type": "application/json" },
		});
		expect(bad.status).toBe(502);
		expect(bad.text).toContain("unexpected content type");
		expect(bad.text).not.toContain("private unexpected success");
	});

	test("bounds an unfinished request body and closes the connection before any upstream call", async () => {
		let calls = 0;
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			mode: "preview",
			signal: new AbortController().signal,
			requestTimeoutMs: 80,
			fetch: (async () => {
				calls++;
				return Response.json({});
			}) as unknown as typeof fetch,
		});
		const proxy = active;
		const url = new URL(proxy.origin);
		const received = await new Promise<{ status?: number; connection?: string }>((resolve, reject) => {
			const req = request(
				{
					host: "127.0.0.1",
					port: url.port,
					method: "POST",
					path: prefix + auditedReads[0],
					headers: {
						host: url.host,
						origin: proxy.origin,
						cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
						"content-type": "application/json",
						"content-length": "10",
					},
				},
				res => {
					res.resume();
					res.on("end", () => resolve({ status: res.statusCode, connection: res.headers.connection }));
					res.on("error", reject);
				},
			);
			req.on("error", reject);
			req.setTimeout(2000, () => req.destroy(new Error("The proxy did not release the incomplete upload.")));
			req.write("{");
		});
		expect(received).toEqual({ status: 408, connection: "close" });
		expect(calls).toBe(0);
	});

	test("reloads a verified view drawer in interactive Chrome within the active tenant", async () => {
		const seen: string[] = [];
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			mode: "interactive",
			signal: new AbortController().signal,
			fetch: (async url => {
				seen.push(new URL(String(url)).pathname);
				return new Response("<h1>Load Balancer</h1>", { headers: { "Content-Type": "text/html" } });
			}) as typeof fetch,
		});
		const path =
			"/web/workspaces/web-app-and-api-protection/namespaces/default/manage/load_balancers/http_loadbalancers";
		const overlay =
			"(overlay:object-editor;mode=view;name=sample;namespace=default;objectType=http_loadbalancer;initialActiveTab=Visualization)";
		expect((await local(active, prefix + path + overlay)).status).toBe(200);
		expect((await local(active, "/managed_tenant/foreign" + path + overlay)).status).toBe(403);
		expect(seen).toEqual([prefix + path]);
	});

	test("only marks public scoped scripts and styles fresh during surveys", async () => {
		const response = new Headers({
			"cache-control": "public, max-age=604800",
			"content-type": "application/javascript",
		});
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			signal: new AbortController().signal,
			mode: "survey",
			fetch: (async _url => new Response("fixture", { headers: response })) as typeof fetch,
		});
		const read = async (path: string, headers?: Record<string, string>) =>
			(await local(active!, path, { headers })).headers["cache-control"];
		const asset = "/cdn/fixture.js";
		expect(await read(asset)).toMatch(/^private, max-age=[1-9][0-9]*$/);
		expect(await read(prefix + HOME)).toBe("no-store");
		expect(await read(prefix + "/api/config/namespaces/default/http_loadbalancers")).toBe("no-store");
		expect(await read(asset + "?variant=1")).toBe("no-store");
		expect(await read(asset, { "if-none-match": '"example"' })).toBe("no-store");
		response.set("vary", "Authorization");
		expect(await read(asset)).toBe("no-store");
		response.set("vary", "Accept-Encoding");
		response.set("set-cookie", "fixture=1");
		expect(await read(asset)).toBe("no-store");
		response.delete("set-cookie");
		response.set("age", "604800");
		expect(await read(asset)).toBe("no-store");
		response.delete("age");
		response.set("cache-control", "public, max-age=604800, no-cache");
		expect(await read(asset)).toBe("no-store");
	});

	test("reports an HTML favicon fallback as missing and still refuses HTML at other asset paths", async () => {
		let type = "text/html; charset=utf-8";
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			signal: new AbortController().signal,
			mode: "survey",
			fetch: Object.assign(async () => new Response("fixture", { headers: { "content-type": type } }), {
				preconnect: fetch.preconnect,
			}),
		});
		const icon = await local(active, "/favicon.ico");
		expect(icon.status).toBe(404);
		expect(icon.text).not.toContain("fixture");
		expect((await local(active, "/cdn/app.js")).status).toBe(502);
		type = "image/x-icon";
		expect((await local(active, "/favicon.ico")).status).toBe(200);
	});

	test("forwards conditional and range headers while retaining private response handling", async () => {
		const file = prefix + "/api/data/namespaces/default/export";
		const up = ["range", "if-range", "if-modified-since", "if-unmodified-since"];
		const modified = "Wed, 30 Dec 2026 12:00:00 GMT";
		const observed: Headers[] = [];
		let upstream = new Response("abc", {
			status: 206,
			headers: {
				"Accept-Ranges": "bytes",
				"Content-Disposition": 'attachment; filename="example.csv"',
				"Content-Length": "3",
				"Content-Range": "bytes 0-2/12",
				"Content-Type": "text/csv",
				ETag: '"revision"',
				"Last-Modified": modified,
				Vary: "Accept",
				"Cache-Control": "public, max-age=300",
				"Set-Cookie": "secret=hidden",
			},
		});
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			mode: "interactive",
			signal: new AbortController().signal,
			fetch: (async (_url, init) => {
				observed.push(new Headers(init?.headers));
				return upstream;
			}) as typeof fetch,
		});
		const result = await local(active, file, {
			headers: {
				range: "bytes=0-2",
				"if-range": '"revision"',
				"if-modified-since": modified,
				"if-unmodified-since": modified,
			},
		});
		expect(up.map(header => observed[0]?.get(header))).toEqual(["bytes=0-2", '"revision"', modified, modified]);
		expect(observed[0]?.get("accept-encoding")).toBe("identity");
		expect(result.status).toBe(206);
		expect(result.text).toBe("abc");
		expect(result.headers).toMatchObject({
			"accept-ranges": "bytes",
			"cache-control": "no-store",
			"content-disposition": 'attachment; filename="example.csv"',
			"content-length": "3",
			"content-range": "bytes 0-2/12",
			"content-type": "text/csv",
			etag: '"revision"',
			"last-modified": modified,
			vary: "Accept",
		});
		expect(result.headers["set-cookie"]).toBeUndefined();
		upstream = new Response(null, { status: 304, headers: { ETag: '"revision"', "Last-Modified": modified } });
		const cached = await local(active, file, { headers: { "if-none-match": '"revision"' } });
		expect(cached.status).toBe(304);
		expect(cached.text).toBe("");
		expect(cached.headers["last-modified"]).toBe(modified);
		upstream = new Response(null, { status: 503, headers: { "Retry-After": "120" } });
		expect((await local(active, file)).headers["retry-after"]).toBe("120");
		upstream = new Response("decoded", { headers: { "Content-Encoding": "gzip", "Content-Length": "23" } });
		const decoded = await local(active, file);
		expect(decoded.text).toBe("decoded");
		expect(decoded.headers["content-length"]).toBeUndefined();
		expect(decoded.headers["content-encoding"]).toBeUndefined();
	});

	test("validates the redirect's follow-up method and scope", async () => {
		const like = prefix + waapReads[0]!;
		const admitted = prefix + waapReads[1]!;
		const mutation = prefix + "/api/config/namespaces/default/http_loadbalancers";
		let status = 307;
		let location = admitted;
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			mode: "preview",
			signal: new AbortController().signal,
			fetch: (async () =>
				new Response(null, { status, headers: { Location: location } })) as unknown as typeof fetch,
		});
		const post = {
			method: "POST",
			body: waapBody,
			headers: { origin: active.origin, "content-type": "application/json" },
		};
		const allowed = await local(active, like, post);
		expect(allowed.status).toBe(307);
		expect(allowed.headers.location).toBe(admitted);
		location = mutation;
		expect((await local(active, like, post)).status).toBe(502);
		status = 302; // Chrome follows POST 302 as GET.
		const get = await local(active, like, post);
		expect(get.status).toBe(302);
		expect(get.headers.location).toBe(mutation);
		location = "/managed_tenant/foreign" + waapReads[1];
		expect((await local(active, like, post)).status).toBe(502);
		location = "https://foreign.example" + admitted;
		expect((await local(active, like, post)).status).toBe(502);
	});

	test.each(["preview", "survey", "interactive"] as const)(
		"refuses upgrades and tunnels without forwarding a request (%s)",
		async mode => {
			let upstreamCalls = 0;
			active = await startConsoleProxy({
				upstream: support,
				prefix,
				token,
				mode,
				signal: new AbortController().signal,
				fetch: (async () => {
					upstreamCalls++;
					return Response.json({});
				}) as unknown as typeof fetch,
			});
			const proxy = active;
			const url = new URL(proxy.origin);
			const raw = (line: string, headers: string[]) =>
				new Promise<string>((resolve, reject) => {
					const socket = connect(Number(url.port), "127.0.0.1");
					let received = "";
					socket.setEncoding("utf8");
					socket.setTimeout(1500, () => socket.destroy(new Error("The proxy left the connection open.")));
					socket.once("connect", () => {
						socket.write(
							[
								line,
								`Host: ${url.host}`,
								`Origin: ${proxy.origin}`,
								`Cookie: ${SESSION_COOKIE}=${proxy.cookie}`,
								...headers,
								"",
								"",
							].join("\r\n"),
						);
					});
					socket.on("data", chunk => {
						received += chunk;
					});
					socket.once("error", reject);
					socket.once("close", () => resolve(received));
				});
			const websocket = await raw(`GET ${prefix}/api/data/namespaces/default/events HTTP/1.1`, [
				"Connection: Upgrade",
				"Upgrade: websocket",
				"Sec-WebSocket-Version: 13",
				`Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
			]);
			expect(websocket).toMatch(/^HTTP\/1\.1 501\b/);
			expect(websocket.toLowerCase()).toContain("connection: close");
			const tunnel = await raw("CONNECT fixture.example.test:443 HTTP/1.1", []);
			expect(tunnel).toMatch(/^HTTP\/1\.1 501\b/);
			expect(upstreamCalls).toBe(0);
		},
	);

	test("relays a chunk before upstream finishes and cancels when Chrome disconnects", async () => {
		const cancelled = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			mode: "preview",
			signal: new AbortController().signal,
			fetch: (async (_url, init) => {
				init?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(Buffer.from("first chunk"));
						},
						cancel() {
							cancelled.resolve();
						},
					}),
				);
			}) as typeof fetch,
		});
		const url = new URL(active.origin);
		const firstChunk = Promise.withResolvers<string>();
		const req = request(
			{
				hostname: "127.0.0.1",
				port: url.port,
				path: prefix + "/api/data/namespaces/default/export",
				headers: { host: url.host, cookie: `${SESSION_COOKIE}=${active.cookie}` },
			},
			res => {
				res.once("data", chunk => {
					firstChunk.resolve(chunk.toString());
					res.destroy();
				});
				res.on("error", firstChunk.reject);
			},
		);
		req.on("error", firstChunk.reject);
		req.end();
		try {
			expect(await firstChunk.promise).toBe("first chunk");
		} finally {
			req.destroy();
		}
		await aborted.promise;
		await cancelled.promise;
	});

	test("applied context changes revoke the old listener and abort in-flight forwarding", async () => {
		const settings = {};
		const admitted = consoleContextChangeSignal(settings);
		const started = Promise.withResolvers<AbortSignal>();
		active = await startConsoleProxy({
			upstream: support,
			prefix,
			token,
			signal: admitted,
			mode: "interactive",
			fetch: (async (_url, init) => {
				started.resolve(init!.signal!);
				return new Promise<Response>((_resolve, reject) =>
					init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }),
				);
			}) as typeof fetch,
		});
		const pending = local(active, prefix + HOME).catch(error => error as Error);
		const signal = await started.promise;
		setContextExecutionDelegatedTenant(settings, support);
		expect(signal.aborted).toBe(true);
		expect(await pending).toBeInstanceOf(Error);
		expect(consoleContextChangeSignal(settings).aborted).toBe(false);
	});
});

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"sandboxed Chrome preserves Audit Logs ranges and sends Console actions through the proxy",
	async () => {
		const controller = new AbortController();
		let browser: Awaited<ReturnType<typeof launchConsoleBrowser>> | undefined;
		const paths: string[] = [];
		const fixturePage = `${prefix}/web/workspaces/fixture`;
		const fixtureApi = `${prefix}/api/config/namespaces`;
		const changes: unknown[] = [];
		let externalRequests = 0;
		const forbidden = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				externalRequests++;
				return new Response();
			},
		});
		try {
			active = await startConsoleProxy({
				upstream: support,
				prefix,
				token,
				signal: controller.signal,
				mode: "interactive",
				fetch: (async (url, init) => {
					const path = new URL(String(url)).pathname;
					paths.push(path);
					if (path === prefix + HOME)
						return new Response("<h1>Console Home</h1>", { headers: { "content-type": "text/html" } });
					if (path === fixtureApi && init?.method === "POST") {
						if (new Headers(init.headers).get("authorization") !== `APIToken ${token}`) {
							return Response.json({}, { status: 403 });
						}
						changes.push(JSON.parse(Buffer.from(init.body as Uint8Array).toString()));
						return Response.json({}, { status: 201 });
					}
					if (path === fixturePage) {
						return new Response(
							`<h1>Fixture workspace</h1><button>Save</button><output></output><script>
								document.querySelector("button").addEventListener("click", async () => {
									const response = await fetch("${fixtureApi}", {
										method: "POST",
										headers: { "content-type": "application/json" },
										body: JSON.stringify({ metadata: { name: "fixture" } })
									});
									document.querySelector("output").textContent = String(response.status);
								});
							</script>`,
							{ headers: { "content-type": "text/html" } },
						);
					}
					if (path !== prefix + AUDIT_LOGS) return new Response(null, { status: 404 });
					return new Response(
						`<h1>Audit Logs</h1><button></button><script>
					document.querySelector("button").textContent =
						location.pathname.includes("604800") ? "Last 7 days" : "Last 24 hours";
					fetch("${forbidden.url}").catch(() => {});
				</script>`,
						{ headers: { "content-type": "text/html" } },
					);
				}) as typeof fetch,
			});
			browser = await launchConsoleBrowser({ signal: controller.signal, proxy: active });
			expect((await browser.page.goto(active.origin + prefix + HOME))?.status()).toBe(200);
			expect(await browser.page.$eval("h1", el => el.textContent)).toBe("Console Home");
			for (const [seconds, range] of [
				[86400, "Last 24 hours"],
				[604800, "Last 7 days"],
			] as const) {
				expect(
					(
						await browser.page.goto(`${active.origin}${prefix}${AUDIT_LOGS};dateTime=${seconds}?active=yes#range`)
					)?.status(),
				).toBe(200);
				expect(await browser.page.$eval("button", el => el.textContent)).toBe(range);
				expect((await browser.page.reload())?.status()).toBe(200);
				expect(await browser.page.$eval("button", el => el.textContent)).toBe(range);
				expect(browser.page.url()).toEndWith(`;dateTime=${seconds}?active=yes#range`);
			}
			expect(paths.filter(path => path === prefix + AUDIT_LOGS)).toHaveLength(4);

			await browser.page.$eval("button", element => {
				element.textContent = "Loading";
			});
			const pendingRange = readChromeConsoleEvidence(browser.page, controller.signal, "7 days");
			await Promise.race([pendingRange, Bun.sleep(1000)]);
			await browser.page.$eval("button", element => {
				element.textContent = "Last 7 days";
			});
			expect((await pendingRange).range).toBe("Last 7 days");
			expect((await browser.page.goto(active.origin + fixturePage))?.status()).toBe(200);
			await browser.page.click("button");
			await browser.page.waitForFunction('document.querySelector("output")?.textContent === "201"');
			expect(changes).toEqual([{ metadata: { name: "fixture" } }]);
			expect(externalRequests).toBe(0);
		} finally {
			controller.abort();
			try {
				await browser?.close();
			} finally {
				forbidden.stop(true);
			}
		}
	},
	60_000,
);

test.skipIf(process.platform !== "linux" || process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"shutdown during Chrome readiness releases the private Xvfb display and scratch profile",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-chrome-shutdown-test-"));
		const ready = join(root, "launch-started");
		const moduleUrl = new URL("../src/services/chrome-console/browser.ts", import.meta.url);
		let probe: ReturnType<typeof Bun.spawn> | undefined;
		try {
			await writeFile(
				join(root, "google-chrome"),
				'#!/bin/sh\n: > "$(dirname -- "$0")/launch-started"\nexec sleep 120\n',
				{
					mode: 0o700,
				},
			);
			probe = Bun.spawn(
				[
					process.execPath,
					"-e",
					`const { chromeConsoleHost } = await import(${JSON.stringify(moduleUrl.href)});
					try { await chromeConsoleHost.verify(); } catch { }`,
				],
				{
					env: {
						...process.env,
						PATH: `${root}:${process.env.PATH}`,
						TMPDIR: root,
						XCSH_CHROME_FIXTURE_READY: ready,
					},
					stdout: "ignore",
					stderr: "ignore",
				},
			);
			const deadline = performance.now() + 10_000;
			while (!(await Bun.file(ready).exists()) && probe.exitCode === null && performance.now() < deadline) {
				await Bun.sleep(25);
			}
			expect(await Bun.file(ready).exists()).toBe(true);
			const profiles = (await readdir(root)).filter(name => name.startsWith("xcsh-chrome-console-"));
			expect(profiles).toHaveLength(1);
			probe.kill("SIGTERM");
			expect(await probe.exited).toBe(143);
			expect((await readdir(root)).filter(name => name.startsWith("xcsh-chrome-console-"))).toEqual([]);
		} finally {
			if (probe?.exitCode === null) {
				probe.kill();
				await probe.exited;
			}
			await rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"names the Console view and distinguishes a delayed document from a stalled page load",
	async () => {
		const controller = new AbortController();
		const pending = Promise.withResolvers<void>();
		let browser: Awaited<ReturnType<typeof launchConsoleBrowser>> | undefined;
		try {
			active = await startConsoleProxy({
				upstream: support,
				prefix,
				token,
				signal: controller.signal,
				mode: "preview",
				fetch: (async url => {
					const path = new URL(String(url)).pathname;
					if (path === prefix + HOME || path === "/cdn/pending-script.js") await pending.promise;
					if (path === prefix + AUDIT_LOGS) {
						return new Response('<script src="/cdn/pending-script.js"></script>', {
							headers: { "content-type": "text/html" },
						});
					}
					return new Response(null, { status: 404 });
				}) as typeof fetch,
			});
			browser = await launchConsoleBrowser({ signal: controller.signal, proxy: active, headless: true });
			const page = browser.page;
			const app = active.origin + prefix;
			await expect(
				navigateChromeConsoleDocument(page, app + HOME, "Console Home", controller.signal, 2000),
			).rejects.toThrow("Chrome did not receive the document for Console Home.");
			await expect(
				navigateChromeConsoleDocument(page, app + AUDIT_LOGS, "Audit Logs", controller.signal, 2000),
			).rejects.toThrow("Chrome received the document for Audit Logs, but it did not finish loading.");
		} finally {
			controller.abort();
			pending.resolve();
			await browser?.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"headless Console renders the requested range before capturing the proxied viewport",
	async () => {
		const controller = new AbortController();
		let browser: Awaited<ReturnType<typeof launchConsoleBrowser>> | undefined;
		try {
			active = await startConsoleProxy({
				upstream: support,
				prefix,
				token,
				signal: controller.signal,
				mode: "interactive",
				fetch: (async url => {
					if (!new URL(String(url)).pathname.startsWith(prefix + AUDIT_LOGS))
						return new Response(null, { status: 404 });
					return new Response(
						'<h1>Audit Logs</h1><button>Loading</button><script>setTimeout(() => document.querySelector("button").textContent = "Last 7 days", 700)</script>',
						{ headers: { "content-type": "text/html" } },
					);
				}) as typeof fetch,
			});
			browser = await launchConsoleBrowser({ signal: controller.signal, proxy: active, headless: true });
			await browser.page.goto(active.origin + prefix + AUDIT_LOGS + ";dateTime=604800");
			const evidence = await readChromeConsoleEvidence(browser.page, controller.signal, "7 days");
			expect(evidence.range).toBe("Last 7 days");
			const png = Buffer.from(await settledViewport(browser.page, controller.signal));
			expect(png.subarray(1, 4).toString()).toBe("PNG");
			expect(browser.page.viewport()).toEqual({ width: 1365, height: 850 });
		} finally {
			controller.abort();
			await browser?.close();
		}
	},
	15_000,
);

test("reports failed walkthrough captures while keeping saved links and catalog steps", () => {
	const runId = "a".repeat(32);
	const captures: BrowserScreenshotRecord[] = [
		{ callId: "walkthrough", runId, order: 1, label: "Open WAAP Workspace", error: "settle" },
		{ callId: "walkthrough", runId, order: 2, label: "Open WAAP Configuration", error: "save" },
		{
			callId: "walkthrough",
			runId,
			order: 3,
			label: "Locate Load Balancers",
			path: "images/" + runId + "/003.png",
			project: "fixture",
			digest: "b".repeat(64),
		},
	];
	const explanation = formatLoadBalancerWalkthrough(captures, "The Console draft opened.");
	expect(explanation).toContain("Open WAAP Workspace did not settle before capture");
	expect(explanation).toContain("Open WAAP Configuration could not be saved");
	expect(explanation).toContain("[Locate Load Balancers](screenshot://" + runId + "/3)");
	expect(explanation).toContain("The Console draft opened.");
});

test.each(["New Load Balancer", "Balancer Draft"])("links saved %s captures with the full action caption", label => {
	const runId = "a".repeat(32);
	const record = {
		callId: "walkthrough",
		runId,
		order: 5,
		label,
		path: `images/${runId}/005.png`,
		project: "fixture",
		digest: "b".repeat(64),
	};
	const explanation = formatLoadBalancerWalkthrough([record]);
	expect(explanation).toContain("create an HTTP Load Balancer");
	expect(explanation).toContain(`[Create New Load Balancer](${browserScreenshotHref(record)})`);
});

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1").each(["Chrome closing the stream", "a context change"])(
	"relays and resumes EventSource, then cancels on %s",
	async reason => {
		const controller = new AbortController();
		const settings = {};
		const route = `${prefix}/api/data/namespaces/default/events`;
		const requests: (string | null)[] = [];
		const encoder = new TextEncoder();
		const initial = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
		const cancelled = Promise.withResolvers<void>();
		let browser: Awaited<ReturnType<typeof launchConsoleBrowser>> | undefined;
		try {
			active = await startConsoleProxy({
				upstream: support,
				prefix,
				token,
				mode: "preview",
				signal: AbortSignal.any([controller.signal, consoleContextChangeSignal(settings)]),
				fetch: (async (url, init) => {
					const path = new URL(String(url)).pathname;
					if (path === prefix + HOME)
						return new Response(
							`<output></output><button>Close stream</button><script>
						const stream = new EventSource(${JSON.stringify(route)});
						stream.onmessage = event => {
							document.querySelector("output").textContent += event.lastEventId + "/" + event.data + "|";
						};
						document.querySelector("button").onclick = () => stream.close();
					</script>`,
							{ headers: { "content-type": "text/html" } },
						);
					if (path !== route || init?.method !== "GET") return new Response(null, { status: 404 });
					const headers = new Headers(init.headers);
					if (headers.get("accept") !== "text/event-stream") return new Response(null, { status: 400 });
					requests.push(headers.get("last-event-id"));
					const first = requests.length === 1;
					const stream = new ReadableStream<Uint8Array>({
						start(stream) {
							if (first) initial.resolve(stream);
							stream.enqueue(
								encoder.encode(first ? "retry: 80\nid: 1\ndata: first\n\n" : "id: 2\ndata: resumed\n\n"),
							);
						},
						cancel() {
							if (!first) cancelled.resolve();
						},
					});
					return new Response(stream, { headers: { "content-type": "text/event-stream" } });
				}) as typeof fetch,
			});
			browser = await launchConsoleBrowser({ proxy: active, signal: controller.signal, headless: true });
			const page = browser.page;
			await page.goto(active.origin + prefix + HOME, { waitUntil: "domcontentloaded" });
			await (
				await page.waitForFunction('document.querySelector("output").textContent === "1/first|"', { timeout: 4000 })
			).dispose();
			expect(requests).toEqual([null]);
			(await initial.promise).close();
			await (
				await page.waitForFunction('document.querySelector("output").textContent === "1/first|2/resumed|"', {
					timeout: 4000,
				})
			).dispose();
			expect(requests).toEqual([null, "1"]);
			if (reason === "a context change") setContextExecutionDelegatedTenant(settings, support);
			else await page.click("button");
			await cancelled.promise;
		} finally {
			controller.abort();
			await browser?.close();
		}
	},
	12_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"reports a partial preview using fixed operation names and clears the report for a new navigation",
	async () => {
		const controller = new AbortController();
		let browser: Awaited<ReturnType<typeof launchConsoleBrowser>> | undefined;
		try {
			active = await startConsoleProxy({
				upstream: support,
				prefix,
				token,
				signal: controller.signal,
				mode: "preview",
				fetch: (async url => {
					const path = new URL(String(url)).pathname;
					if (path === prefix + HOME)
						return new Response("<h1>Fixture</h1>", { headers: { "content-type": "text/html" } });
					if (path === prefix + auditedReads[0])
						return Response.json({ internal: "private error" }, { status: 403 });
					if (path === prefix + auditedReads[1])
						return Response.json({}, { status: 429, headers: { "retry-after": "10" } });
					return Response.json({});
				}) as typeof fetch,
			});
			browser = await launchConsoleBrowser({ proxy: active, signal: controller.signal, headless: true });
			const page = browser.page;
			const observation = observeConsolePreviewReads(page, active.origin, prefix);
			await page.goto(active.origin + prefix + HOME);
			await page.evaluate(
				async paths => {
					await Promise.all(
						paths.map(path =>
							fetch(path, {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: "{}",
							}).then(response => response.text()),
						),
					);
				},
				auditedReads.map(path => prefix + path),
			);
			await page.waitForNetworkIdle({ idleTime: 100, timeout: 3000 });
			const warnings = observation.warnings();
			expect(warnings.sort()).toEqual([
				"Audit Log Aggregation was rate limited (HTTP 429). Wait before reopening the view.",
				"Audit Log Query failed (HTTP 403). Check the active /login and its API token permissions.",
			]);
			observation.reset();
			await page.goto(active.origin + prefix + HOME);
			expect(observation.warnings()).toEqual([]);
		} finally {
			controller.abort();
			await browser?.close();
		}
	},
	15_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"walks the WAAP menus and captures the filled load balancer preview without forwarding a write",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-lb-preview-"));
		const controller = new AbortController();
		const records: BrowserScreenshotRecord[] = [];
		const run = new BrowserScreenshotRun(root, controller.signal, record => records.push(record));
		const workspace = "/web/workspaces/web-app-and-api-protection";
		const list = workspace + "/namespaces/default/manage/load_balancers/http_loadbalancers";
		const api = "/api/config/namespaces/default/http_loadbalancers";
		const requests: string[] = [];
		const reads: { path: string; body: string }[] = [];
		let waapStatuses: string | undefined;
		let browser: Awaited<ReturnType<typeof launchConsoleBrowser>> | undefined;
		try {
			active = await startConsoleProxy({
				upstream: support,
				prefix: "",
				token,
				signal: controller.signal,
				mode: "preview",
				fetch: (async (url, input) => {
					const path = new URL(String(url)).pathname;
					requests.push(String(input?.method) + " " + path);
					if (waapReads.includes(path)) {
						reads.push({ path, body: Buffer.from(input?.body as Uint8Array).toString() });
						return Response.json({});
					}
					const body =
						path === HOME
							? '<a href="' + workspace + '">Web App &amp; API Protection</a>'
							: path === workspace
								? '<output id="waap-status"></output><script>' +
									"Promise.all(" +
									JSON.stringify(waapReads) +
									".map(path => fetch(path, {" +
									'method: "POST", headers: {"content-type": "application/json"}, body: ' +
									JSON.stringify(waapBody) +
									"}).then(response => response.status)))" +
									'.then(statuses => document.querySelector("#waap-status").textContent = statuses.join(","));</script>' +
									'<button aria-expanded="false" onclick="this.setAttribute(\x27aria-expanded\x27,\x27true\x27);manage.hidden=false">Manage</button>' +
									'<div id="manage" hidden><button onmouseenter="loadBalancers.hidden=false">Load Balancers</button></div>' +
									'<div id="loadBalancers" hidden><a href="' +
									list +
									'">HTTP Load Balancers</a></div>'
								: path === list
									? '<h1>HTTP Load Balancers</h1><button role="tab" onclick="editor.hidden=false">Add HTTP Load Balancer</button>' +
										'<form id="editor" hidden><label>Name <input></label><div class="card"><span class="tile-header__name">Domains</span><input type="text" id="domain"><button type="button" onclick="document.getElementById(&quot;domainValue&quot;).textContent=document.getElementById(&quot;domain&quot;).value">Add</button><div id="domainValue"></div></div>' +
										'<button type="submit">Save</button></form>' +
										`<script>
											document.querySelector("#editor").addEventListener("submit", event => {
												event.preventDefault();
												void fetch(${JSON.stringify(api)}, {
													method: "POST",
													headers: {"content-type": "application/json"},
													body: JSON.stringify({metadata: {name: "fixture"}}),
												});
											});
										</script>`
									: undefined;
					return body === undefined
						? Response.json({})
						: new Response(body, { headers: { "content-type": "text/html" } });
				}) as typeof fetch,
			});
			browser = await launchConsoleBrowser({ proxy: active, signal: controller.signal, headless: true });
			const page = browser.page;
			await page.goto(active.origin + HOME);
			const stoppedAt = await runLoadBalancerWalkthrough(
				page,
				list,
				async label => {
					if (label === "Open WAAP Workspace") {
						const status = await page.waitForFunction('document.querySelector("#waap-status")?.textContent', {
							timeout: 5000,
						});
						waapStatuses = String(await status.jsonValue());
						await status.dispose();
					}
					await run.capture("walkthrough", () => settledViewport(page, run.signal), { label });
				},
				run.signal,
				() => run.signal.throwIfAborted(),
			);
			expect(waapStatuses).toBe("200,200,200,200,200");
			expect(stoppedAt).toBeUndefined();
			expect(
				await page
					.locator("label input")
					.map(element => (element as { value: string }).value)
					.wait(),
			).toBe("example-load-balancer");
			expect(
				await page
					.locator("#domain")
					.map(element => (element as { value: string }).value)
					.wait(),
			).toBe("app.example");
			expect(
				await page
					.locator("#domainValue")
					.map(element => element.textContent)
					.wait(),
			).toBe("");
			const writeUrl = active.origin + api;
			const writeResponse = (response: { url(): string; request(): { method(): string } }) =>
				response.url() === writeUrl && response.request().method() === "POST";
			const keyboardWrite = page.waitForResponse(writeResponse);
			await page.focus("label input");
			await page.keyboard.down("Enter");
			await page.keyboard.down("Enter");
			await page.keyboard.up("Enter");
			expect((await keyboardWrite).status()).toBe(405);
			await page.waitForNetworkIdle({ idleTime: 120, timeout: 2000 });
			const pointerWrite = page.waitForResponse(writeResponse);
			await page.click('button[type="submit"]', { count: 2 });
			expect((await pointerWrite).status()).toBe(405);
			await page.waitForNetworkIdle({ idleTime: 120, timeout: 2000 });
			expect(requests.filter(request => !request.startsWith("GET ")).sort()).toEqual(
				waapReads.map(path => "POST " + path).sort(),
			);
			expect(reads.sort((left, right) => left.path.localeCompare(right.path))).toEqual(
				waapReads
					.map(path => ({ path, body: waapBody }))
					.sort((left, right) => left.path.localeCompare(right.path)),
			);
			expect(records.map(record => record.label)).toEqual([
				"Open WAAP Workspace",
				"Open WAAP Configuration",
				"Locate Load Balancers",
				"Show Load Balancers",
				"Create New Load Balancer",
				"Configure Load Balancer",
			]);
			const explanation = formatLoadBalancerWalkthrough(records);
			for (const record of records) {
				if (!record.path) throw new Error("Expected a saved walkthrough capture");
				const png = await readBrowserScreenshot(root, { ...record, path: record.path });
				expect(png.subarray(1, 4).toString()).toBe("PNG");
				expect(explanation).toContain("[" + record.label + "](" + browserScreenshotHref(record) + ")");
			}
		} finally {
			controller.abort();
			try {
				await browser?.close();
			} finally {
				await run.close();
				await rm(root, { recursive: true, force: true });
			}
		}
	},
	25_000,
);

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"reuses public survey assets while fetching the document and API again and separating proxy sessions",
	async () => {
		const routes = new Map<string, number>();
		const asset = "/cdn/public-fixture.js";
		const dynamic = "/cdn/private-fixture.js";
		const data = "/api/config/namespaces/default/fixtures";
		const controller = new AbortController();
		const open = async () =>
			startConsoleProxy({
				upstream: support,
				prefix: "",
				token,
				signal: controller.signal,
				mode: "survey",
				fetch: (async input => {
					const path = new URL(String(input)).pathname;
					routes.set(path, (routes.get(path) ?? 0) + 1);
					if (path === HOME)
						return new Response(
							`<script src="${asset}"></script><script src="${dynamic}"></script><script>fetch("${data}").then(() => {document.title="Ready";})</script>`,
							{ headers: { "content-type": "text/html", "cache-control": "public, max-age=604800" } },
						);
					if (path === data) return Response.json({}, { headers: { "cache-control": "public, max-age=604800" } });
					return new Response("void 0;", {
						headers: {
							"content-type": "application/javascript",
							"cache-control": path === asset ? "public, max-age=604800" : "no-store",
						},
					});
				}) as typeof fetch,
			});
		const visit = async (count: number) => {
			const proxy = await open();
			try {
				const browser = await launchConsoleBrowser({ proxy, signal: controller.signal });
				try {
					for (let index = 0; index < count; index++) {
						await browser.page.goto("about:blank");
						await browser.page.goto(proxy.origin + HOME);
						await browser.page.waitForFunction("document.title === 'Ready'");
					}
				} finally {
					await browser.close();
				}
			} finally {
				proxy.close();
			}
		};
		try {
			await visit(2);
			expect(routes.get(asset)).toBe(1);
			for (const path of [HOME, data, dynamic]) expect(routes.get(path)).toBe(2);
			await visit(1);
			expect(routes.get(asset)).toBe(2);
			for (const path of [HOME, data, dynamic]) expect(routes.get(path)).toBe(3);
		} finally {
			controller.abort();
		}
	},
	20_000,
);
