import { expect, test } from "bun:test";
import { request } from "node:http";
import {
	BILLING_USAGE_DETAIL,
	BILLING_USAGE_DETAILS,
	BILLING_USAGE_SUMMARY_READ,
	billingSummaryTypes,
} from "../src/services/chrome-console/billing-usage-survey";
import { startConsoleProxy } from "../src/services/chrome-console/proxy";
import {
	ACCESS_LOG_REPORT,
	accessLogQueryPaths,
	HOME,
	SESSION_COOKIE,
	siteMapGraphPaths,
} from "../src/services/chrome-console/routes";
import { SurveyCatalog } from "../src/services/chrome-console/survey-queue";
import {
	TRANSIT_USAGE,
	TRANSIT_USAGE_LANDING,
	transitUsageReadPaths,
} from "../src/services/chrome-console/transit-usage-survey";

const upstream = "https://fixture.example.test";
const prefix = "/managed_tenant/fixture";

test("the survey proxy forwards only scoped GET and HEAD and strips view-only URL state", async () => {
	const forwarded: string[] = [];
	let redirect: string | undefined;
	const controller = new AbortController();
	const proxy = await startConsoleProxy({
		upstream,
		prefix,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		fetch: (async (url, init) => {
			forwarded.push(`${init?.method} ${url}`);
			return redirect
				? new Response(null, { status: 302, headers: { location: redirect } })
				: new Response(null, { status: 204 });
		}) as typeof fetch,
	});
	const send = (path: string, method = "GET") =>
		new Promise<number | undefined>((resolve, reject) => {
			const origin = new URL(proxy.origin);
			const req = request(
				{
					host: "127.0.0.1",
					port: origin.port,
					path,
					method,
					headers: {
						host: origin.host,
						origin: proxy.origin,
						cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
						accept: "text/html",
					},
				},
				response => {
					response.resume();
					response.on("end", () => resolve(response.statusCode));
				},
			);
			req.on("error", reject);
			req.end();
		});
	try {
		const list = `${prefix}/web/workspaces/fixture/namespaces/default/items`;
		const overlay = "(overlay:object-editor;mode=view;name=fixture;namespace=default;objectType=example)";
		const api = `${prefix}/api/config/namespaces`;
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
			expect(await send(api, method)).toBe(405);
		}
		expect(await send(`/managed_tenant/other${HOME}`)).toBe(403);
		expect(await send(`${prefix}/web/managed_tenant/other`)).toBe(403);
		expect(await send(list + overlay.replace("mode=view", "mode=edit"))).toBe(403);
		expect(await send(`${list}/create`)).toBe(403);
		const drawerTab = (tab: string) => `${overlay.slice(0, -1)};initialActiveTab=${tab})`;
		expect(await send(list + drawerTab("EDIT"))).toBe(403);
		expect(await send(list + drawerTab("JSON").replace("mode=view", "mode=edit"))).toBe(403);
		expect(await send(list + overlay)).toBe(204);
		expect(await send(list + drawerTab("JSON"))).toBe(204);
		expect(await send(list + drawerTab("Form"))).toBe(204);
		expect(await send(api, "HEAD")).toBe(204);
		expect(forwarded).toEqual([...Array(3).fill(`GET ${upstream}${list}`), `HEAD ${upstream}${api}`]);
		expect(await send(list + drawerTab("Visualization"))).toBe(403);
		const loadBalancerView = drawerTab("Visualization").replace("objectType=example", "objectType=http_loadbalancer");
		expect(await send(list + loadBalancerView)).toBe(204);
		expect(forwarded.at(-1)).toBe(`GET ${upstream}${list}`);
		expect(await send(list + loadBalancerView.replace("mode=view", "mode=edit"))).toBe(403);
		const alerts = `${prefix}/web/workspaces/fixture/namespaces/default/notifications/alerts`;
		expect(await send(`${alerts};scope=all`)).toBe(204);
		expect(await send(`${alerts};scope=active`)).toBe(204);
		expect(forwarded.slice(-2)).toEqual([`GET ${upstream}${alerts}`, `GET ${upstream}${alerts}`]);
		const workspaceAlerts = `${prefix}/web/workspaces/fixture/notifications/alerts`;
		expect(await send(`${workspaceAlerts};scope=all`)).toBe(204);
		expect(forwarded.at(-1)).toBe(`GET ${upstream}${workspaceAlerts}`);
		expect(await send(`${workspaceAlerts};scope=other`)).toBe(403);
		expect(await send(`${alerts};scope=other`)).toBe(403);
		expect(await send(`${list};scope=all`)).toBe(403);
		expect(await send(`${alerts.replace(prefix, "/managed_tenant/other")};scope=all`)).toBe(403);
		expect(await send(`${alerts};scope=all`, "POST")).toBe(405);
		for (const location of ["https://other.example.test/web/home", `/managed_tenant/other${HOME}`]) {
			redirect = location;
			expect(await send(prefix + HOME)).toBe(502);
		}
		redirect = list + overlay;
		expect(await send(prefix + HOME)).toBe(302);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each([
	{ scope: "", enableGraph: true, enableAccessLogs: false },
	{ scope: prefix, enableGraph: true, enableAccessLogs: false },
	{ scope: prefix, enableGraph: false, enableAccessLogs: true },
	{ scope: prefix, enableGraph: false, enableAccessLogs: false },
	{ scope: "", enableGraph: false, enableAccessLogs: true },
])("read-only survey operations are limited to the enabled scope (%o)", async options => {
	const { scope, enableGraph, enableAccessLogs } = options;
	const reportPath = enableGraph
		? "/web/workspaces/distributed-apps/namespaces/default/sites/site_map"
		: enableAccessLogs
			? ACCESS_LOG_REPORT
			: undefined;
	let active = false;
	const controller = new AbortController();
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: reportPath && {
			path: reportPath,
			currentPage: (): string => (active ? proxy.origin + scope + reportPath : proxy.origin + scope + HOME),
		},
		fetch: (async (url, init) => {
			forwarded.push([init?.method, new URL(String(url)).pathname].join(" "));
			return Response.json({});
		}) as typeof fetch,
	});
	const send = (method: string, path: string, body = "{}", contentType = "application/json", foreign = false) =>
		new Promise<number | undefined>((resolve, reject) => {
			const url = new URL(proxy.origin);
			const req = request(
				{
					host: "127.0.0.1",
					port: url.port,
					path,
					method,
					headers: {
						host: url.host,
						origin: foreign ? "https://other.example.test" : proxy.origin,
						cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
						"content-type": contentType,
					},
				},
				response => {
					response.resume();
					response.once("end", () => resolve(response.statusCode));
				},
			);
			req.on("error", reject);
			req.end(body);
		});
	try {
		const evaluate = `${scope}/api/web/namespaces/system/evaluate-api-access`;
		const catalogs = `${scope}/api/web/namespaces/system/catalogs`;
		expect(await send("POST", evaluate)).toBe(200);
		expect(await send("PUT", catalogs)).toBe(200);
		expect(await send("PUT", evaluate)).toBe(405);
		expect(await send("POST", catalogs)).toBe(405);
		expect(await send("PUT", `${catalogs}?unsafe=1`)).toBe(405);
		expect(await send("PUT", "/managed_tenant/other/api/web/namespaces/system/catalogs")).toBe(405);
		expect(await send("POST", `${scope}/api/config/namespaces`)).toBe(405);
		expect(await send("DELETE", catalogs)).toBe(405);
		expect(await send("PUT", catalogs, "[]")).toBe(400);
		expect(await send("PUT", catalogs, "{}", "text/plain")).toBe(415);
		expect(await send("POST", evaluate, "{}", "application/json", true)).toBe(403);
		const [site, service] = siteMapGraphPaths(scope, "default");
		const body = JSON.stringify({ field_selector: {}, step: "60s", namespace: "default" });
		expect(await send("POST", site, body)).toBe(405);
		active = true;
		expect(await send("POST", site, body)).toBe(enableGraph ? 200 : 405);
		expect(await send("POST", service, body)).toBe(enableGraph ? 200 : 405);
		expect(await send("POST", site.replace("/default/", "/system/"), body)).toBe(405);
		expect(await send("POST", `${site}?namespace=system`, body)).toBe(405);
		expect(await send("POST", siteMapGraphPaths("/managed_tenant/other", "default")[0], body)).toBe(405);
		if (enableGraph) {
			expect(await send("POST", site, JSON.stringify({ field_selector: {}, namespace: "system" }))).toBe(400);
			expect(await send("POST", site, JSON.stringify({ field_selector: {}, tenant: "other" }))).toBe(400);
			expect(await send("POST", site, "{}", "application/json")).toBe(400);
			expect(await send("POST", site, "", "application/json")).toBe(400);
			expect(await send("POST", site, body, "text/plain")).toBe(415);
			expect(await send("POST", site, body, "application/json", true)).toBe(403);
		}
		const [query, aggregation] = accessLogQueryPaths(scope);
		const requestBody = {
			query: "{}",
			namespace: "default",
			aggs: {},
			start_time: "2024-01-01T00:00:00Z",
			end_time: "2024-01-01T01:00:00Z",
		};
		const logBody = JSON.stringify(requestBody);
		active = false;
		expect(await send("POST", query, logBody)).toBe(405);
		active = true;
		expect(await send("POST", query, logBody)).toBe(enableAccessLogs ? 200 : 405);
		expect(await send("POST", aggregation, logBody)).toBe(enableAccessLogs ? 200 : 405);
		expect(await send("POST", query.replace("/default/", "/system/"), logBody)).toBe(405);
		expect(await send("POST", accessLogQueryPaths("/managed_tenant/other")[0], logBody)).toBe(405);
		expect(await send("POST", `${query}?namespace=system`, logBody)).toBe(405);
		expect(await send("PUT", query, logBody)).toBe(405);
		if (enableAccessLogs) {
			for (const invalid of [
				{ namespace: "system" },
				{ tenant: "other" },
				{ scroll: true },
				{ query: null },
				{ aggs: [] },
				{ end_time: "2024-01-01T02:00:00Z" },
				{ start_time: "1704067200" },
			]) {
				expect(await send("POST", query, JSON.stringify({ ...requestBody, ...invalid }))).toBe(400);
			}
			expect(await send("POST", query, "")).toBe(400);
			expect(await send("POST", aggregation, logBody, "text/plain")).toBe(415);
			expect(await send("POST", query, logBody, "application/json", true)).toBe(403);
		}
		expect(forwarded).toEqual([
			`POST ${evaluate}`,
			`PUT ${catalogs}`,
			...(enableGraph ? [`POST ${site}`, `POST ${service}`] : []),
			...(enableAccessLogs ? [`POST ${query}`, `POST ${aggregation}`] : []),
		]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix])("limits Transit Usage metrics and peer reads to the selected view (%s)", async scope => {
	const controller = new AbortController();
	const [metrics, peers] = transitUsageReadPaths(scope);
	const query = {
		namespace: "system",
		start_time: "1700000000",
		end_time: "1700086400",
		step: "15m",
		group_by: ["CIRCUIT_ID"],
		field_selector: [
			"IN_THROUGHPUT_BYTES",
			"OUT_THROUGHPUT_BYTES",
			"IN_THROUGHPUT_PACKETS",
			"OUT_THROUGHPUT_PACKETS",
		],
	};
	let active = TRANSIT_USAGE;
	let changePage = false;
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: {
			path: TRANSIT_USAGE,
			currentPage: (): string => {
				const page = proxy.origin + scope + active;
				if (changePage) active = HOME;
				return page;
			},
		},
		fetch: (async url => {
			forwarded.push(String(url));
			return Response.json({ items: [] });
		}) as typeof fetch,
	});
	const send = async (target: string, body: unknown, method = "POST") => {
		const response = await fetch(proxy.origin + target, {
			method,
			headers: {
				origin: proxy.origin,
				cookie: SESSION_COOKIE + "=" + proxy.cookie,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		await response.arrayBuffer();
		return response.status;
	};
	try {
		expect(await send(metrics, query)).toBe(405);
		active = TRANSIT_USAGE_LANDING;
		expect(await send(metrics, query)).toBe(200);
		expect(await send(peers, { namespace: "system" })).toBe(200);
		expect(await send(metrics, { ...query, end_time: "1700086401" })).toBe(400);
		expect(await send(metrics, { ...query, namespace: "default" })).toBe(400);
		expect(await send(metrics, { ...query, filter: [] })).toBe(400);
		expect(await send(peers, { namespace: "system", filters: [] })).toBe(400);
		expect(await send(metrics + "?alternate=true", query)).toBe(405);
		expect(await send(metrics.replace("/system/", "/default/"), query)).toBe(405);
		expect(await send(metrics, query, "PUT")).toBe(405);
		changePage = true;
		expect(await send(peers, { namespace: "system" })).toBe(405);
		expect(forwarded).toEqual([upstream + metrics, upstream + peers]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each([
	["", "/web/workspaces/audit-logs-and-alerts/notifications/alerts", "system"],
	[prefix, "/web/workspaces/big-ip-utilities/notifications/alerts", "system"],
	["", "/web/workspaces/bot-defense/namespaces/fixture/notifications/alerts", "fixture"],
	[prefix, "/web/workspaces/bot-defense/namespaces/fixture/notifications/alerts", "fixture"],
])(
	"binds Alerts History aggregation to the selected tenant and active history view (%s, %s, %s)",
	async (scope, path, namespace) => {
		const controller = new AbortController();
		const aggregation = `/api/data/namespaces/${namespace}/alerts/history/aggregation`;
		const payload = {
			namespace,
			start_time: "2026-12-31T22:30:00Z",
			end_time: namespace === "system" ? "2026-12-31T22:35:00Z" : "2026-12-31T23:30:00Z",
			filter: "",
			aggs: {
				dateAggregation_auto: {
					date_aggregation: {
						step: "auto",
						sub_aggs: { SEVERITY_: { field_aggregation: { field: "SEVERITY" } } },
					},
				},
			},
		};
		let current = path;
		const forwarded: string[] = [];
		const proxy = await startConsoleProxy({
			upstream,
			prefix: scope,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path, currentPage: (): string => `${proxy.origin}${scope}${current}` },
			fetch: (async (url, init) => {
				forwarded.push(`${init?.method} ${url}`);
				return Response.json({ aggregations: {} });
			}) as typeof fetch,
		});
		const send = async (url: string, body: unknown = payload, method = "POST") => {
			const reply = await fetch(proxy.origin + url, {
				method,
				headers: {
					origin: proxy.origin,
					cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			});
			await reply.arrayBuffer();
			return reply.status;
		};
		try {
			expect(await send(scope + aggregation)).toBe(405);
			current = `${path};scope=active`;
			expect(await send(scope + aggregation)).toBe(405);
			current = `${path};scope=all`;
			expect(await send(scope + aggregation)).toBe(200);
			expect(await send(scope + aggregation.replace(`/${namespace}/`, "/other/"))).toBe(405);
			expect(await send(scope + aggregation, { ...payload, namespace: "other" })).toBe(400);
			expect(await send(scope + aggregation, { ...payload, end_time: "2026-12-31T22:36:00Z" })).toBe(400);
			expect(await send(scope + aggregation, { ...payload, filter: "unverified" })).toBe(400);
			expect(await send(scope + aggregation, { ...payload, aggs: { ...payload.aggs, extra: {} } })).toBe(400);
			expect(await send(scope + aggregation, { ...payload, aggs: {} })).toBe(400);
			expect(await send(scope + aggregation, payload, "PUT")).toBe(405);
			expect(await send(`${scope}${aggregation}?other=true`)).toBe(405);
			expect(await send(`/managed_tenant/other${aggregation}`)).toBe(405);
			current = `${HOME};scope=all`;
			expect(await send(scope + aggregation)).toBe(405);
			expect(forwarded).toEqual([`POST ${upstream}${scope}${aggregation}`]);
		} finally {
			controller.abort();
			proxy.close();
		}
	},
);

test.each([
	["", "form-fields", "form-fields/list", "formFields"],
	[prefix, "network", "network/all-domains", "detectedDomains"],
])("binds Client-Side Defense list reads to the active report (%s, %s)", async (scope, alias, landing, operation) => {
	const controller = new AbortController();
	const monitor = "/web/workspaces/client-side-defense/namespaces/fixture/monitoring";
	const target = `${scope}/api/shape/csd/namespaces/fixture/${operation}`;
	const payload = { start_time: "1798670100", end_time: "1798756500", page_size: 50, page_number: 1, page_token: "" };
	let view = alias;
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: {
			path: `${monitor}/${alias}`,
			currentPage: (): string => `${proxy.origin}${scope}${monitor}/${view}`,
		},
		fetch: (async (url, init) => {
			forwarded.push(`${init?.method} ${url}`);
			return Response.json({ items: [] });
		}) as typeof fetch,
	});
	const send = async (url: string, body: unknown = payload, method = "POST") => {
		const reply = await fetch(proxy.origin + url, {
			method,
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		await reply.arrayBuffer();
		return reply.status;
	};
	try {
		expect(await send(target)).toBe(405);
		view = landing;
		expect(await send(target)).toBe(200);
		expect(await send(target, { ...payload, page_number: 2, namespace: "fixture" })).toBe(200);
		for (const invalid of [
			{ namespace: "foreign" },
			{ end_time: "1798756501" },
			{ page_size: 51 },
			{ page_number: 0 },
			{ page_token: "unknown-cursor" },
			{ filters: {} },
			{ tenant: "other" },
		])
			expect(await send(target, { ...payload, ...invalid })).toBe(400);
		expect(await send(target.replace("/fixture/", "/foreign/"))).toBe(405);
		expect(await send(`${target}?scope=other`)).toBe(405);
		expect(await send(target, payload, "PUT")).toBe(405);
		expect(await send(`/managed_tenant/other/api/shape/csd/namespaces/fixture/${operation}`)).toBe(405);
		view = "other-view";
		expect(await send(target)).toBe(405);
		expect(forwarded).toEqual([`POST ${upstream}${target}`, `POST ${upstream}${target}`]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test("binds the Client-Side Defense dashboard's high-risk read to its active namespace", async () => {
	const controller = new AbortController();
	const view = "/web/workspaces/client-side-defense/namespaces/default/monitoring/dashboard";
	const target = prefix + "/api/shape/csd/namespaces/default/detectedDomains";
	const payload = {
		start_time: "1700000000",
		end_time: "1700086400",
		page_size: 50,
		page_number: 1,
		page_token: "",
		risk: "high",
	};
	let page = view;
	let move = false;
	const seen: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: {
			path: view,
			currentPage: (): string => {
				const active = proxy.origin + prefix + page;
				if (move) page = HOME;
				return active;
			},
		},
		fetch: (async url => {
			seen.push(String(url));
			return Response.json({ items: [] });
		}) as typeof fetch,
	});
	const send = async (url: string, body: unknown) => {
		const reply = await fetch(proxy.origin + url, {
			method: "POST",
			headers: {
				origin: proxy.origin,
				cookie: SESSION_COOKIE + "=" + proxy.cookie,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		await reply.arrayBuffer();
		return reply.status;
	};
	try {
		expect(await send(target, payload)).toBe(200);
		expect(await send(target, { ...payload, risk: "low" })).toBe(400);
		expect(await send(target, { ...payload, namespace: "foreign" })).toBe(400);
		expect(await send(target.replace("/default/", "/foreign/"), payload)).toBe(405);
		expect(await send(target + "?other=true", payload)).toBe(405);
		move = true;
		expect(await send(target, payload)).toBe(405);
		expect(seen).toEqual([upstream + target]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test("Billing Usage preserves the canonical label in the scoped page and published template", () => {
	const name = "Example – Usage";
	expect(
		billingSummaryTypes({
			usage_summary_items: [
				{ name: "../unsafe", usage_type: "UNSAFE" },
				{ name, usage_type: "EXAMPLE_USAGE" },
				{ name: "Ambiguous", usage_type: "FIRST" },
				{ name: "Ambiguous", usage_type: "SECOND" },
			],
		}),
	).toEqual(new Map([[name, "EXAMPLE_USAGE"]]));
	const catalogue = new SurveyCatalog(
		{
			routes: [{ template: BILLING_USAGE_DETAIL, labels: [], kinds: [], object_view: true }],
			controls: [],
		},
		null,
	);
	const path = BILLING_USAGE_DETAILS + "/" + encodeURIComponent(name) + "/details";
	expect(catalogue.normalize(path)).toBe(BILLING_USAGE_DETAIL);
	expect(
		catalogue.plan({ template: BILLING_USAGE_DETAIL }, undefined, {
			[BILLING_USAGE_DETAIL]: { name, namespace: "system" },
		}),
	).toMatchObject({ path, subject: { name, namespace: "system" } });
});

test("Billing Usage admits its verified daily summary only on the active details report", async () => {
	const controller = new AbortController();
	const details = BILLING_USAGE_DETAILS + "/" + encodeURIComponent("Example – Usage") + "/details";
	const summary = prefix + BILLING_USAGE_SUMMARY_READ;
	const body = { start_time: "2025-11-01T00:00:00Z", end_time: "2025-11-02T00:00:00Z" };
	let destination = details;
	let changed = false;
	const seen: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: {
			path: BILLING_USAGE_DETAILS,
			currentPage: (): string => {
				const page = proxy.origin + prefix + destination;
				if (changed) destination = HOME;
				return page;
			},
		},
		fetch: (async url => {
			seen.push(String(url));
			return String(url).endsWith(BILLING_USAGE_SUMMARY_READ)
				? Response.json({ usage_summary_items: [] })
				: new Response("<main>Billing</main>", { headers: { "content-type": "text/html" } });
		}) as typeof fetch,
	});
	const send = async (target: string, query?: unknown) => {
		const response = await fetch(proxy.origin + target, {
			method: query ? "POST" : "GET",
			headers: {
				origin: proxy.origin,
				cookie: SESSION_COOKIE + "=" + proxy.cookie,
				"content-type": "application/json",
				accept: "text/html",
			},
			body: query ? JSON.stringify(query) : undefined,
		});
		await response.arrayBuffer();
		return response.status;
	};
	try {
		expect(await send(prefix + details)).toBe(200);
		expect(await send(summary, body)).toBe(200);
		expect(await send(summary, { ...body, end_time: "2025-11-03T00:00:00Z" })).toBe(400);
		expect(await send(prefix + BILLING_USAGE_DETAILS + "/Unknown%2FLabel/details")).toBe(403);
		expect(await send(prefix + "/web/workspaces/example/Example%20Usage/details")).toBe(403);
		expect(await send(details)).toBe(403);
		changed = true;
		expect(await send(summary, body)).toBe(405);
		expect(await send(summary, body)).toBe(405);
		expect(seen).toEqual([upstream + prefix + details, upstream + summary]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each([
	["", "", 86_400],
	["", ";dateTime=604800", 604_800],
	[prefix, "", 86_400],
	[prefix, ";dateTime=604800", 604_800],
])("binds Billing Usage Overview to its selected summary window (%s, %s)", async (scope, suffix, seconds) => {
	const controller = new AbortController();
	const report = "/web/workspaces/billing/usage/usage_overview" + suffix;
	const operation = "/api/data/namespaces/system/billing/usage_summary";
	const end = new Date().toISOString();
	const body = { start_time: new Date(Date.parse(end) - seconds * 1000).toISOString(), end_time: end };
	let current = report;
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: { path: report, currentPage: (): string => `${proxy.origin}${scope}${current}` },
		fetch: (async (url, init) => {
			forwarded.push(`${init?.method} ${url}`);
			return Response.json({ usage_summary_items: [] });
		}) as typeof fetch,
	});
	const send = async (path: string, query: unknown = body, method = "POST") => {
		const reply = await fetch(proxy.origin + scope + path, {
			method,
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(query),
		});
		await reply.arrayBuffer();
		return reply.status;
	};
	try {
		expect(await send(operation)).toBe(200);
		expect(
			await send(operation, { ...body, start_time: new Date(Date.parse(body.start_time) + 3600_000).toISOString() }),
		).toBe(400);
		expect(await send(operation, { ...body, filters: [] })).toBe(400);
		expect(await send(operation + "?outside=true")).toBe(405);
		expect(await send(operation, body, "PUT")).toBe(405);
		current = HOME;
		expect(await send(operation)).toBe(405);
		expect(forwarded).toEqual([`POST ${upstream}${scope}${operation}`]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix])("binds Billing Usage Details to the verified active feature (%s)", async scope => {
	const controller = new AbortController();
	const feature = "Example – Usage";
	const path = BILLING_USAGE_DETAILS + "/" + encodeURIComponent(feature) + "/details";
	const endpoint = "/api/data/namespaces/system/billing/usage_details";
	const type = "EXAMPLE_USAGE";
	const body = {
		start_time: "2026-12-31T00:00:00Z",
		end_time: "2027-01-01T00:00:00Z",
		filters: [{ usage_type: type }],
	};
	let current = path;
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: { path: BILLING_USAGE_DETAILS, currentPage: (): string => `${proxy.origin}${scope}${current}` },
		billingFeatureType: name => (name === feature ? type : undefined),
		fetch: (async (url, init) => {
			forwarded.push(`${init?.method} ${url}`);
			return Response.json({ usage_detail_items: [] });
		}) as typeof fetch,
	});
	const send = async (target: string, request: unknown = body, method = "POST") => {
		const reply = await fetch(proxy.origin + scope + target, {
			method,
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(request),
		});
		await reply.arrayBuffer();
		return reply.status;
	};
	try {
		expect(await send(endpoint)).toBe(200);
		expect(await send(endpoint, { ...body, filters: [{ usage_type: "OTHER" }] })).toBe(400);
		expect(await send(endpoint, { ...body, filters: [...body.filters, ...body.filters] })).toBe(400);
		expect(await send(endpoint, { ...body, end_time: "2027-01-01T01:00:00Z" })).toBe(400);
		expect(await send(endpoint, body, "PUT")).toBe(405);
		expect(await send(endpoint.replace("/system/", "/outside/"))).toBe(405);
		expect(await send(endpoint + "?outside=true")).toBe(405);
		current = BILLING_USAGE_DETAILS + "/Other/details";
		expect(await send(endpoint)).toBe(405);
		current = HOME;
		expect(await send(endpoint)).toBe(405);
		expect(forwarded).toEqual([`POST ${upstream}${scope}${endpoint}`]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix])("binds Virtual Site graphs to the verified object's Site Map (%s)", async scope => {
	const controller = new AbortController();
	const detail = "/web/workspaces/distributed-apps/namespaces/default/applications/virtual_sites/fixture";
	const siteMap = detail + "/site_map";
	const endpoint = "/api/data/namespaces/default/graph/site";
	const body = {
		field_selector: { node: { metric: { upstream: ["REQUEST_RATE"] } } },
		start_time: "2026-12-31T16:00:00Z",
		end_time: "2026-12-31T17:00:00Z",
		step: "300s",
	};
	let current = detail;
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: { path: detail, currentPage: (): string => `${proxy.origin}${scope}${current}` },
		fetch: (async (url, init) => {
			forwarded.push(`${init?.method} ${url}`);
			return Response.json({ nodes: [], edges: [] });
		}) as typeof fetch,
	});
	const send = async (path: string, payload: unknown = body, method = "POST") => {
		const reply = await fetch(proxy.origin + scope + path, {
			method,
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(payload),
		});
		await reply.arrayBuffer();
		return reply.status;
	};
	try {
		expect(await send(endpoint)).toBe(405);
		current = siteMap;
		expect(await send(endpoint)).toBe(200);
		expect(await send(endpoint.replace(/site$/, "service"), { ...body, group_by: ["SERVICE", "SITE"] })).toBe(200);
		expect(await send(endpoint, { ...body, namespace: "outside" })).toBe(400);
		expect(await send(endpoint, { ...body, field_selector: "invalid" })).toBe(400);
		expect(await send(endpoint + "?outside=true")).toBe(405);
		expect(await send(endpoint.replace("/default/", "/outside/"))).toBe(405);
		expect(await send(endpoint, body, "PUT")).toBe(405);
		current = detail + "/config_map";
		expect(await send(endpoint)).toBe(405);
		current = siteMap.replace("/fixture/", "/other/");
		expect(await send(endpoint)).toBe(405);
		expect(forwarded).toEqual([
			`POST ${upstream}${scope}${endpoint}`,
			`POST ${upstream}${scope}${endpoint.replace(/site$/, "service")}`,
		]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix])("binds Virtual Site metrics to the verified object's selected subview (%s)", async scope => {
	const controller = new AbortController();
	const detail = "/web/workspaces/distributed-apps/namespaces/default/applications/virtual_sites/fixture";
	const pod = "/api/data/namespaces/default/workloads/usage";
	const pvc = "/api/data/namespaces/default/virtual_k8s/pvc/metrics";
	const end = Math.floor(Date.now() / 1000);
	const window = { start_time: String(end - 3600), end_time: String(end), step: "5m", filter: "" };
	const workload = {
		...window,
		group_by: ["POD"],
		include_system_workloads: false,
		field_selector: ["CPU_USAGE", "MEMORY_USAGE"],
	};
	const volume = {
		...window,
		namespace: "default",
		group_by: ["PVC"],
		field_selector: ["PVC_USAGE", "PVC_CAPACITY"],
	};
	let current = detail + "/config_map";
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: { path: current, currentPage: (): string => `${proxy.origin}${scope}${current}` },
		fetch: (async (url, init) => {
			forwarded.push(`${init?.method} ${url}`);
			return Response.json({ metrics: [] });
		}) as typeof fetch,
	});
	const send = async (path: string, body: unknown, method = "POST") => {
		const reply = await fetch(proxy.origin + scope + path, {
			method,
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		await reply.arrayBuffer();
		return reply.status;
	};
	try {
		expect(await send(pod, workload)).toBe(405);
		current = detail + "/pod";
		expect(await send(pod, workload)).toBe(200);
		expect(await send(pod, { ...workload, include_system_workloads: true })).toBe(400);
		expect(await send(pod, { ...workload, group_by: ["OTHER"] })).toBe(400);
		expect(await send(pod.replace("/default/", "/outside/"), workload)).toBe(405);
		expect(await send(pvc, volume)).toBe(405);
		current = detail + "/persistent_volume_claim";
		expect(await send(pvc, { ...volume, step: "3600s" })).toBe(200);
		expect(await send(pvc, { ...volume, start_time: String(end - 7200) })).toBe(400);
		expect(await send(pvc, { ...volume, namespace: "outside" })).toBe(400);
		expect(await send(pvc, volume, "PUT")).toBe(405);
		expect(await send(pvc + "?outside=true", volume)).toBe(405);
		current = current.replace("/fixture/", "/other/");
		expect(await send(pvc, volume)).toBe(405);
		expect(forwarded).toEqual([`POST ${upstream}${scope}${pod}`, `POST ${upstream}${scope}${pvc}`]);
	} finally {
		controller.abort();
		proxy.close();
	}
});
