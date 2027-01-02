import { expect, test } from "bun:test";
import { request } from "node:http";
import { atiMonthlyQuery, confirmedAtiMonthlyCancellations } from "../src/services/chrome-console/ati-survey";
import {
	BILLING_USAGE_DETAIL,
	BILLING_USAGE_DETAILS,
	BILLING_USAGE_SUMMARY_READ,
	billingSummaryDuration,
	billingSummaryTypes,
	billingUsageFeature,
} from "../src/services/chrome-console/billing-usage-survey";
import { csdScriptReadQuery } from "../src/services/chrome-console/csd-survey";
import { type ConsoleReadResponse, startConsoleProxy } from "../src/services/chrome-console/proxy";
import {
	ACCESS_LOG_REPORT,
	accessLogQueryPaths,
	HOME,
	SESSION_COOKIE,
	siteMapGraphPaths,
	surveyConsoleRequest,
	withoutSurveyViewState,
} from "../src/services/chrome-console/routes";
import { SurveyCatalog } from "../src/services/chrome-console/survey-queue";
import { confirmedReadCancellations } from "../src/services/chrome-console/survey-read-cancellations";
import {
	TRANSIT_USAGE,
	TRANSIT_USAGE_LANDING,
	transitUsageReadPaths,
} from "../src/services/chrome-console/transit-usage-survey";

const upstream = "https://fixture.example.test";
const prefix = "/managed_tenant/fixture";

test.each(["", prefix])(
	"binds Security Monitoring report reads to the selected HTTP load balancer (%s)",
	async scope => {
		const namespace = "fixture";
		const name = "fixture-lb";
		const host = "ves-io-http-loadbalancer-fixture-lb";
		const base = `/web/workspaces/distributed-apps/namespaces/${namespace}/load_balancers/http/${host}/security_monitoring`;
		const data = `/api/data/namespaces/${namespace}`;
		const config = `/api/config/namespaces/${namespace}`;
		const timeRange = { namespace, start_time: "2027-01-02T15:00:00Z", end_time: "2027-01-02T15:05:00Z" };
		const cases = [
			{
				view: "endpoints",
				endpoint: `${config}/http_loadbalancers/get_security_config`,
				body: { namespace, http_loadbalancers_list: { http_loadbalancer: [name] } },
			},
			{
				view: "ddos",
				landing: "ddos;data_view=MAP",
				endpoint: `${data}/graph/service`,
				body: {
					start_time: "1798902000",
					end_time: "1798902300",
					field_selector: { node: { metric: { downstream: ["HTTP_INGRESS_REQUEST_RATE"] } } },
					group_by: ["VHOST", "NAMESPACE"],
					label_filter: [{ label: "LABEL_VHOST", op: "EQ", value: host }],
					step: "auto",
				},
			},
			{
				view: "ddos",
				landing: "ddos;view=auto_mitigations",
				endpoint: `${data}/app_security/events`,
				body: {
					...timeRange,
					aggs: {},
					query: `{vh_name="${host}",sec_event_type=~"ddos_sec_event|dos_sec_event"}`,
				},
			},
			{
				view: "request",
				endpoint: `${data}/access_logs`,
				body: {
					...timeRange,
					aggs: {},
					query: `{vh_name="${host}",vh_type="HTTP-LOAD-BALANCER",user_agent!="Envoy/HC",rsp_code_class=~"1xx|2xx|3xx|4xx|5xx"}`,
				},
			},
			{
				view: "security_analytics",
				landing: "security_analytics/events",
				endpoint: `${config}/filter_sets/find`,
				body: { namespace, context_keys: ["security_monitoring_http_analytics_events"] },
			},
			{
				view: "security_analytics/incidents",
				endpoint: `${data}/app_security/incidents`,
				body: { ...timeRange, query: `{vh_name="${host}"}` },
			},
			{
				view: "malicious_users",
				endpoint: `${data}/app_security/suspicious_user_logs`,
				body: {
					...timeRange,
					aggs: {},
					query: `{vh_name="${host}",messageid="00000000-0000-0000-0000-000000000001"}`,
				},
			},
		];
		const controller = new AbortController();
		const forwarded: string[] = [];
		let path = "";
		let current = "";
		const proxy = await startConsoleProxy({
			upstream,
			prefix: scope,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: {
				get path() {
					return path;
				},
				currentPage: (): string => proxy.origin + scope + current,
			},
			fetch: (async input => {
				forwarded.push(new URL(String(input)).pathname);
				return Response.json({ items: [] });
			}) as typeof fetch,
		});
		const post = (endpoint: string, body: Record<string, unknown>) =>
			fetch(proxy.origin + scope + endpoint, {
				method: "POST",
				headers: {
					cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
					origin: proxy.origin,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			});
		try {
			for (const { view, landing, endpoint, body } of cases) {
				path = `${base}/${view}`;
				current = `${base}/${landing ?? view}`;
				if (view === "ddos") {
					expect(surveyConsoleRequest("GET", scope + current, scope, true)?.kind).toBe("page");
					expect(withoutSurveyViewState(current)).toBe(path);
					for (const state of [";view=detections", ";data_view=CHART"]) {
						expect(surveyConsoleRequest("GET", scope + path + state, scope, true)?.kind).toBe("page");
						expect(withoutSurveyViewState(path + state)).toBe(path);
					}
					expect(surveyConsoleRequest("GET", scope + path + ";data_view=OVERRIDE", scope, true)).toBeUndefined();
				}
				expect((await post(endpoint, body)).status).toBe(200);
				if (view === "malicious_users" && "query" in body && typeof body.query === "string") {
					const unbound = await post(endpoint, { ...body, query: body.query.replace(host, "undefined") });
					expect(unbound.status).toBe(400);
					expect(unbound.headers.get("x-xcsh-console-boundary")).toBe("missing-subject");
				}
				expect((await post(endpoint, { ...body, namespace: "another" })).status).toBe(400);
				const wrongSubject = JSON.parse(JSON.stringify(body).replaceAll(name, "other-lb"));
				if (JSON.stringify(wrongSubject) !== JSON.stringify(body))
					expect((await post(endpoint, wrongSubject)).status).toBe(400);
				current = current.replace(host, "ves-io-http-loadbalancer-other-lb");
				expect((await post(endpoint, body)).status).toBe(405);
			}
			expect(forwarded).toEqual(cases.map(({ endpoint }) => scope + endpoint));
		} finally {
			controller.abort();
			proxy.close();
		}
	},
);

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

test.each(["", prefix])("binds CDN metrics to the active survey report (%s)", async scope => {
	const controller = new AbortController();
	const path = "/web/workspaces/content-delivery-network/namespaces/default/monitoring/performance";
	const endpoint = `${scope}/api/cdn/namespaces/default/cdn_loadbalancer/metrics`;
	const payload = {
		start_time: "1700000000",
		end_time: "1700000900",
		namespace: "default",
		filter: [],
		field_selector: ["REQUEST_TOTAL_SUM"],
		group_by: ["HTTP_VERSION"],
		step: "900s",
	};
	let page = HOME;
	let disappear = false;
	let responseIsJson = true;
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: {
			path,
			currentPage: (): string => {
				const current = page;
				if (disappear) page = HOME;
				return proxy.origin + scope + current;
			},
		},
		fetch: (async url => {
			forwarded.push(String(url));
			return responseIsJson ? Response.json({}) : new Response("invalid");
		}) as typeof fetch,
	});
	const send = async (target = endpoint, body: unknown = payload, method = "POST") => {
		const reply = await fetch(proxy.origin + target, {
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
		expect(await send()).toBe(405);
		page = path.replace("/performance", "/overview");
		expect(await send()).toBe(405);
		page = path;
		expect(await send()).toBe(200);
		const { group_by, ...ungrouped } = payload;
		expect(
			await send(endpoint, {
				...ungrouped,
				field_selector: [
					"REQUEST_2XX_SUM",
					"REQUEST_3XX_SUM",
					"REQUEST_4XX_SUM",
					"REQUEST_5XX_SUM",
					"REQUEST_TOTAL_SUM",
				],
			}),
		).toBe(200);
		expect(await send(endpoint, { ...payload, group_by: ["CACHE_HIT_TYPE"], step: "auto" })).toBe(200);
		expect(
			await send(endpoint, {
				...payload,
				group_by: ["CACHE_HIT_TYPE"],
				field_selector: ["DATA_OUT_SUM", "LATENCY_MEAN", "REQUEST_TOTAL_SUM"],
			}),
		).toBe(200);
		expect(
			await send(endpoint, {
				...ungrouped,
				field_selector: [
					"DATA_OUT_SUM",
					"REQUEST_2XX_SUM",
					"REQUEST_3XX_SUM",
					"REQUEST_4XX_SUM",
					"REQUEST_5XX_SUM",
					"REQUEST_TOTAL_SUM",
				],
			}),
		).toBe(200);
		expect(
			await send(endpoint, {
				...payload,
				field_selector: ["DATA_OUT_SUM", "REQUEST_TOTAL_SUM"],
				group_by: ["CACHE_HIT_TYPE"],
				step: "auto",
			}),
		).toBe(200);
		for (const invalid of [
			{ namespace: "other" },
			{ tenant: "other" },
			{ filter: [{ value: "example" }] },
			{ group_by: [...group_by, "TLS_VERSION"] },
			{ field_selector: ["LATENCY_MEAN"] },
			{ field_selector: ["DATA_OUT_SUM", "REQUEST_TOTAL_SUM"] },
			{ end_time: "1700000901" },
			{ end_time: 1700000900 },
			{ step: "auto" },
		]) {
			expect(await send(endpoint, { ...payload, ...invalid })).toBe(400);
		}
		expect(await send(`${endpoint}?scope=other`)).toBe(405);
		expect(await send(endpoint.replace("/default/", "/other/"))).toBe(405);
		expect(await send("/managed_tenant/other/api/cdn/namespaces/default/cdn_loadbalancer/metrics")).toBe(405);
		expect(await send(endpoint, payload, "PUT")).toBe(405);
		disappear = true;
		expect(await send()).toBe(405);
		disappear = false;
		page = path;
		responseIsJson = false;
		expect(await send()).toBe(502);
		expect(forwarded).toEqual(Array(7).fill(upstream + endpoint));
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

test.each(["", prefix])("binds standalone CDN Requests to the selected object and active view (%s)", async scope => {
	const controller = new AbortController();
	const namespace = "fixture";
	const name = "sample";
	const path = `/web/workspaces/content-delivery-network/namespaces/${namespace}/monitoring/performance/cdn/${name}/requests`;
	const logs = `${scope}/api/data/namespaces/${namespace}/access_logs`;
	const lookup = `${scope}/api/config/namespaces/${namespace}/filter_sets/find`;
	const filter = { namespace, context_keys: ["performance_monitoring_cdn_request"] };
	const body = {
		namespace,
		query: `{vh_name="ves-io-cdn-loadbalancer-${name}",vh_type="CDN-LOAD-BALANCER",rsp_code_class=~"1xx|2xx|3xx|4xx|5xx"}`,
		start_time: "2027-01-01T00:00:00Z",
		end_time: "2027-01-01T00:05:00Z",
		aggs: {},
	};
	const facets = Object.fromEntries(
		["COUNTRY", "ASN", "SRC_IP", "TLS_FINGERPRINT"].map(field => [
			`fieldAggregation_${field}_10`,
			{ field_aggregation: { field, topk: 10 } },
		]),
	);
	const timed = {
		...facets,
		dateAggregation_auto: {
			date_aggregation: {
				step: "auto",
				sub_aggs: { RSP_CODE_CLASS_: { field_aggregation: { field: "RSP_CODE_CLASS" } } },
			},
		},
	};
	const forwarded: string[] = [];
	let current = path;
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: { path, currentPage: (): string => proxy.origin + scope + current },
		fetch: (async url => {
			forwarded.push(new URL(String(url)).pathname);
			return Response.json({});
		}) as typeof fetch,
	});
	const send = async (endpoint: string, payload: unknown) => {
		const response = await fetch(proxy.origin + endpoint, {
			method: "POST",
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(payload),
		});
		await response.arrayBuffer();
		return response.status;
	};
	try {
		expect(await send(lookup, filter)).toBe(200);
		expect(await send(logs, body)).toBe(200);
		expect(await send(logs + "/aggregation", { ...body, aggs: facets })).toBe(200);
		expect(await send(logs + "/aggregation", { ...body, aggs: timed })).toBe(200);
		expect(await send(lookup, { ...filter, context_keys: ["other"] })).toBe(400);
		expect(await send(logs, { ...body, query: body.query.replace(name, "other") })).toBe(400);
		expect(await send(logs, { ...body, namespace: "other" })).toBe(400);
		expect(await send(logs, { ...body, end_time: "2027-01-01T00:06:00Z" })).toBe(400);
		expect(await send(logs, { ...body, aggs: facets })).toBe(400);
		expect(await send(logs + "/aggregation", { ...body, aggs: { ...facets, other: { filter: "{}" } } })).toBe(400);
		expect(await send(logs.replace(`/${namespace}/`, "/other/"), body)).toBe(405);
		expect(await send(`/managed_tenant/other/api/data/namespaces/${namespace}/access_logs`, body)).toBe(405);
		current = path.replace("/sample/", "/other/");
		expect(await send(logs, body)).toBe(405);
		current = path.replace("/requests", "/overview");
		expect(await send(lookup, filter)).toBe(405);
		expect(forwarded).toEqual([lookup, logs, logs + "/aggregation", logs + "/aggregation"]);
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
	["", "/web/workspaces/content-delivery-network/namespaces/fixture/notifications/alerts", "fixture"],
	[prefix, "/web/workspaces/content-delivery-network/namespaces/fixture/notifications/alerts", "fixture"],
])(
	"binds Alerts History aggregation to the selected tenant and active history view (%s, %s, %s)",
	async (scope, path, namespace) => {
		const controller = new AbortController();
		const aggregation = `/api/data/namespaces/${namespace}/alerts/history/aggregation`;
		const payload = {
			namespace,
			start_time: "2026-12-31T22:30:00Z",
			end_time: path.includes("/bot-defense/") ? "2026-12-31T23:30:00Z" : "2026-12-31T22:35:00Z",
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
	[
		"",
		"manage/saved_filters",
		"/api/config/namespaces/fixture/filter_sets/find",
		{ context_keys: ["fixture"] },
		{ context_keys: [1] },
	],
	[
		prefix,
		"overview/insights",
		"/api/shape/bot/namespaces/fixture/reporting/insight/credential-stuffing-attack",
		{ date: "2027-01-01", region: "fixture" },
		{ region: null },
	],
	[
		prefix,
		"report/peer-comparison",
		"/api/shape/bot/namespaces/fixture/v2/reporting/peers/check",
		{},
		{ region: "fixture" },
	],
])("binds Bot Defense reads to the exact active view (%s, %s)", async (scope, view, endpoint, fields, invalid) => {
	const controller = new AbortController();
	const path = `/web/workspaces/bot-defense/namespaces/fixture/${view}`;
	const target = scope + endpoint;
	const payload = { ...fields, namespace: "fixture" };
	let current = `${path}/other`;
	let leaveAfterCheck = false;
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: {
			path,
			currentPage: (): string => {
				const active = proxy.origin + scope + current;
				if (leaveAfterCheck) current = HOME;
				return active;
			},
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
		current = path;
		expect(await send(target)).toBe(200);
		expect(await send(target, { ...payload, ...invalid })).toBe(400);
		expect(await send(target, { namespace: "foreign" })).toBe(400);
		expect(await send(target, fields)).toBe(400);
		expect(await send(target, { ...payload, other: "bad" })).toBe(400);
		expect(await send(target.replace("/namespaces/fixture/", "/namespaces/default/"))).toBe(405);
		expect(await send(`${target}?scope=other`)).toBe(405);
		expect(await send(`/managed_tenant/other${endpoint}`)).toBe(405);
		expect(await send(target, payload, "PUT")).toBe(405);
		leaveAfterCheck = true;
		expect(await send(target)).toBe(405);
		expect(forwarded).toEqual([`POST ${upstream}${target}`]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each([
	["", "form-fields", "form-fields/list", "formFields"],
	[prefix, "network", "network/all-domains", "detectedDomains"],
	["", "script-list", "script-list/list", "scripts"],
	[prefix, "script-list", "script-list/list", "scripts"],
])("binds Client-Side Defense list reads to the active report (%s, %s)", async (scope, alias, landing, operation) => {
	const controller = new AbortController();
	const monitor = "/web/workspaces/client-side-defense/namespaces/fixture/monitoring";
	const target = `${scope}/api/shape/csd/namespaces/fixture/${operation}`;
	const payload = { start_time: "1798670100", end_time: "1798756500", page_size: 50, page_number: 1, page_token: "" };
	let view = alias === landing ? "other-view" : alias;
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

test.each([86_400, 604_800])("recognizes an exact Billing Usage Details window (%d seconds)", seconds => {
	const label = "Example – Usage";
	const detail = BILLING_USAGE_DETAILS + "/" + encodeURIComponent(label) + "/details";
	const path = detail + ";dateTime=" + seconds;
	const catalogue = new SurveyCatalog(
		{ routes: [{ template: BILLING_USAGE_DETAIL, labels: [], kinds: [], object_view: true }], controls: [] },
		null,
	);
	expect(billingUsageFeature(path)).toBe(label);
	expect(billingSummaryDuration(path)).toBe(seconds);
	expect(catalogue.normalize(detail)).toBe(BILLING_USAGE_DETAIL);
	expect(catalogue.normalize(path)).toBe(path);
	expect(billingUsageFeature(path + ";extra=true")).toBeUndefined();
	expect(billingUsageFeature(detail + ";dateTime=3600")).toBeUndefined();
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

test.each([
	["", "", 86_400],
	[prefix, "", 86_400],
	["", ";dateTime=86400", 86_400],
	[prefix, ";dateTime=86400", 86_400],
	["", ";dateTime=604800", 604_800],
	[prefix, ";dateTime=604800", 604_800],
] as const)("binds Billing Usage Details to the verified active feature (%s, %s)", async (scope, suffix, seconds) => {
	const controller = new AbortController();
	const feature = "Example – Usage";
	const path = BILLING_USAGE_DETAILS + "/" + encodeURIComponent(feature) + "/details" + suffix;
	const endpoint = "/api/data/namespaces/system/billing/usage_details";
	const type = "EXAMPLE_USAGE";
	const start = "2026-12-01T00:00:00Z";
	const end = (span: number) => new Date(Date.parse(start) + span * 1000).toISOString();
	const wrongWindow = seconds === 86_400 ? 604_800 : 86_400;
	const body = {
		start_time: start,
		end_time: end(seconds),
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
		scopedReport: {
			path: suffix ? path : BILLING_USAGE_DETAILS,
			currentPage: (): string => `${proxy.origin}${scope}${current}`,
		},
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
		expect(await send(endpoint, { ...body, end_time: end(wrongWindow) })).toBe(400);
		expect(await send(endpoint, body, "PUT")).toBe(405);
		expect(await send(endpoint.replace("/system/", "/outside/"))).toBe(405);
		expect(await send(endpoint + "?outside=true")).toBe(405);
		current = path + ";unexpected=true";
		expect(await send(endpoint)).toBe(405);
		current = BILLING_USAGE_DETAILS + "/Other/details" + suffix;
		expect(await send(endpoint)).toBe(405);
		current = HOME;
		expect(await send(endpoint)).toBe(405);
		expect(forwarded).toEqual([`POST ${upstream}${scope}${endpoint}`]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix])("permits the exact Billing and Device Intelligence document state (%s)", scope => {
	const billing = "/web/workspaces/billing/catalog/workspaces";
	const device = "/web/workspaces/bot-defense/namespaces/example/overview/device-intelligence";
	const billingState = ";id=distributed-cloud";
	const trafficFilter = ";trafficTypeFilter=%5B%22Human%22%5D";
	for (const [page, state] of [
		[billing, billingState],
		[device, trafficFilter],
	]) {
		expect(surveyConsoleRequest("GET", scope + page + state, scope, true)).toEqual({
			path: scope + page,
			query: "",
			kind: "page",
		});
		expect(surveyConsoleRequest("HEAD", scope + page + state, scope, true)?.path).toBe(scope + page);
		expect(surveyConsoleRequest("GET", scope + page + state, scope, false)).toBeUndefined();
		expect(surveyConsoleRequest("POST", scope + page + state, scope, true)).toBeUndefined();
		expect(surveyConsoleRequest("GET", "/managed_tenant/foreign" + page + state, scope, true)).toBeUndefined();
		expect(surveyConsoleRequest("GET", scope + page + state + ";other=true", scope, true)).toBeUndefined();
	}
	for (const target of [
		scope + billing + ";id=../other",
		scope + billing + ";id=%2Fweb",
		scope + device + ";trafficTypeFilter=%5B%22other%22%5D",
		scope + device + billingState,
		scope + billing + trafficFilter,
		scope + "/web/workspaces/billing/catalog/create" + billingState,
	]) {
		expect(surveyConsoleRequest("GET", target, scope, true)).toBeUndefined();
	}
});

test.each(["", prefix])("scopes the Bot Defense report history read (%s)", async scope => {
	const controller = new AbortController();
	const page = "/web/workspaces/bot-defense/namespaces/example/manage/reports/report_history";
	const api = "/api/report/namespaces/example/report_configs/list-reports-history";
	const forwarded: string[] = [];
	let current = page;
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: { path: page, currentPage: (): string => proxy.origin + scope + current },
		fetch: (async (url, init) => {
			forwarded.push(`${init?.method} ${url}`);
			return Response.json({ reports: [] });
		}) as typeof fetch,
	});
	const body = { namespace: "example", include_all: true };
	const send = async (path: string, value: unknown = body, method = "POST") => {
		const response = await fetch(proxy.origin + path, {
			method,
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(value),
		});
		await response.arrayBuffer();
		return response.status;
	};
	try {
		expect(await send(scope + api)).toBe(200);
		expect(await send(scope + api, { ...body, namespace: "outside" })).toBe(400);
		expect(await send(scope + api, { ...body, include_all: false })).toBe(400);
		expect(await send(scope + api, { ...body, extra: true })).toBe(400);
		expect(await send(scope + api, [body])).toBe(400);
		expect(await send(scope + api.replace("/example/", "/outside/"))).toBe(405);
		expect(await send(scope + api + "?extra=true")).toBe(405);
		expect(await send(scope + api, body, "PUT")).toBe(405);
		expect(await send("/managed_tenant/outside" + api)).toBe(405);
		current = HOME;
		expect(await send(scope + api)).toBe(405);
		expect(forwarded).toEqual([`POST ${upstream}${scope}${api}`]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix])("qualifies ATI report queries and inspects decoded replies (%s)", async scope => {
	const controller = new AbortController();
	const api = scope + "/api/shape/dip/namespaces/system/";
	const pages = "/web/workspaces/ati/monitoring/";
	const dashboard = { _updatedAt: 1_798_794_000_000, timeSpan: "24h" };
	const bot = {
		_updatedAt: dashboard._updatedAt,
		endTime: 1_798_794_000,
		timeSpan: "1d",
		itemUnit: "h",
		update: true,
		updateThreshold: 60,
	};
	const encode = (data: unknown) => ({ body: Buffer.from(JSON.stringify(data)).toString("base64") });
	const envelope = { ...encode({ links: [scope + HOME, "https://outside.example.test/web/home"] }), status: "200" };
	let response: unknown = envelope;
	let selected = pages + "dashboard";
	let current = selected;
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: {
			get path() {
				return selected;
			},
			currentPage: (): string => proxy.origin + scope + current,
		},
		fetch: (async url => {
			forwarded.push(String(url));
			return Response.json(response);
		}) as typeof fetch,
	});
	let observed = Promise.withResolvers<ConsoleReadResponse>();
	const stop = proxy.observeResponses?.((_source, method) =>
		method === "POST" ? view => observed.resolve(view) : undefined,
	);
	const send = async (path: string, body: unknown, method = "POST") => {
		const reply = await fetch(proxy.origin + path, {
			method,
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		return { status: reply.status, body: await reply.text() };
	};
	const reads: [string, Record<string, unknown>][] = [
		["dashboard/unique", {}],
		["dashboard/unique", { ...dashboard, itemUnit: "h" }],
		["dashboard/country", dashboard],
		["dashboard/asn", { ...dashboard, numItems: 11 }],
		["dashboard/ua", { ...dashboard, numItems: 11 }],
		["dashboard/age", { ...dashboard, itemUnit: "w", numItems: 11 }],
		["dashboard/session", { ...dashboard, itemUnit: "5m", numItems: 13 }],
		["bot/asn", bot],
		["bot/urls", bot],
		["bot/transactions", bot],
		["bot/transactions", { ...bot, timeSpan: "30d", itemUnit: "d" }],
	];
	try {
		for (const [operation, data] of reads) {
			selected = pages + (operation.startsWith("bot/") ? "bot-assessment" : "dashboard");
			current = selected;
			observed = Promise.withResolvers<ConsoleReadResponse>();
			expect(await send(api + operation, encode({ data }))).toEqual({ status: 200, body: JSON.stringify(envelope) });
			expect(await observed.promise).toMatchObject({ status: 200, jsonReferences: [scope + HOME] });
		}
		const transaction = api + "bot/transactions";
		const query = encode({ data: bot });
		for (const body of [
			{ body: query.body + "=" },
			{ ...query, extra: true },
			encode({ data: [], other: true }),
			encode({ data: { ...bot, timeSpan: "30d" } }),
			encode({ data: { ...bot, endTime: "1798794000" } }),
			encode({ data: { ...bot, unexpected: true } }),
		])
			expect((await send(transaction, body)).status).toBe(400);
		expect((await send(transaction, query, "PUT")).status).toBe(405);
		expect((await send(transaction + "?extra=true", query)).status).toBe(405);
		expect((await send(transaction.replace("/system/", "/outside/"), query)).status).toBe(405);
		expect(
			(await send("/managed_tenant/outside/api/shape/dip/namespaces/system/bot/transactions", query)).status,
		).toBe(405);
		expect((await send(api + "dashboard/unique", encode({ data: {} }))).status).toBe(405);
		current = HOME;
		expect((await send(transaction, query)).status).toBe(405);
		current = selected;
		for (const [fixture, valid] of [
			[encode("not an object"), false],
			[{ body: "invalid" }, false],
			[{ ...envelope, status: "403" }, false],
			[encode({ data: [{}, 42] }), true],
		] as const) {
			response = fixture;
			observed = Promise.withResolvers<ConsoleReadResponse>();
			expect((await send(transaction, query)).status).toBe(200);
			const evidence = await observed.promise;
			if (valid) expect(evidence.jsonReferences).toEqual([]);
			else expect(evidence.gap).toBe("parse-failed");
		}
		expect(forwarded).toHaveLength(reads.length + 4);
	} finally {
		stop?.();
		controller.abort();
		proxy.close();
	}
});

test("ATI cancellations require a later inspected replacement of the same monthly report", () => {
	const endTime = 1_798_794_000;
	const query = { timeSpan: "30d", itemUnit: "d", endTime };
	const encode = (data: unknown) => JSON.stringify({ body: Buffer.from(JSON.stringify({ data })).toString("base64") });
	const provisional = atiMonthlyQuery(encode(query));
	const completed = atiMonthlyQuery(
		encode({ ...query, _updatedAt: endTime * 1000, update: true, updateThreshold: 60 }),
	);
	expect(provisional).toEqual({ endTime, provisional: true });
	expect(completed).toEqual({ endTime, provisional: false });
	expect(atiMonthlyQuery(encode({ ...query, extra: true }))).toBeUndefined();
	const draft = { sequence: 1, navigation: 2, action: "navigation", query: provisional, cancelledAfter: 3 };
	const later = { sequence: 4, navigation: 2, action: "navigation", query: completed, inspected: true } as const;
	expect([...confirmedAtiMonthlyCancellations([draft, later])]).toEqual([1]);
	expect([...confirmedAtiMonthlyCancellations([draft, { ...draft, sequence: 2 }, later])]).toEqual([1]);
	for (const invalid of [
		{ ...later, sequence: 3 },
		{ ...later, navigation: 3 },
		{ ...later, action: "other-control" },
		{ ...later, query: { endTime: endTime - 1, provisional: false } },
		{ ...later, query: provisional },
		{ ...later, inspected: undefined },
	])
		expect(confirmedAtiMonthlyCancellations([draft, invalid]).size).toBe(0);
	expect(confirmedAtiMonthlyCancellations([{ ...draft, cancelledAfter: undefined }, later]).size).toBe(0);
});

test("List Scripts cancellations require a later inspected equivalent query on the same visit action", () => {
	const query = { start_time: "1798670100", end_time: "1798756500", page_size: 50, page_number: 1, page_token: "" };
	const parse = (body: unknown) => csdScriptReadQuery(JSON.stringify(body), "fixture");
	const original = parse(query);
	expect(original).toBeString();
	const reordered = {
		page_token: "",
		page_number: 1,
		page_size: 50,
		end_time: "1798756500",
		start_time: "1798670100",
	};
	expect(parse(reordered)).toBe(original);
	expect(parse({ ...query, namespace: "foreign" })).toBeUndefined();
	expect(parse({ ...query, filters: {} })).toBeUndefined();
	expect(parse({ ...query, page_size: 51 })).toBeUndefined();
	const first = { sequence: 1, navigation: 2, action: "navigation", cancelledAfter: 2, query: original };
	const replacement = {
		sequence: 3,
		navigation: 2,
		action: "navigation",
		query: parse(reordered),
		inspected: true,
	} as const;
	const match = (a: string, b: string) => a === b;
	expect([...confirmedReadCancellations([first, replacement], match)]).toEqual([1]);
	expect([...confirmedReadCancellations([first, { ...first, sequence: 2 }, replacement], match)]).toEqual([1]);
	for (const unrelated of [
		{ ...replacement, sequence: 2 },
		{ ...replacement, navigation: 3 },
		{ ...replacement, action: "pagination" },
		{ ...replacement, query: parse({ ...query, page_number: 2 }) },
		{ ...replacement, query: parse({ ...query, namespace: "fixture" }) },
		{ ...replacement, inspected: undefined },
	]) {
		expect(confirmedReadCancellations([first, unrelated], match).size).toBe(0);
	}
	expect(confirmedReadCancellations([{ ...first, inspected: true }, replacement], match).size).toBe(0);
});

test.each(["", prefix])("binds HTTP Monitor Health to the active All Monitors view (%s)", async scope => {
	const controller = new AbortController();
	const dashboard = "/web/workspaces/observability/namespaces/default/synthetic-monitors/http-monitors/dashboard";
	const monitors = dashboard.replace(/dashboard$/, "all-monitors");
	const read = scope + "/api/observability/synthetic_monitor/namespaces/default/http-monitors-health";
	const query = { monitor_names: ["monitor-a", "monitor-b"] };
	let current = dashboard;
	const forwarded: Array<{ method: string | undefined; url: string }> = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: { path: dashboard, currentPage: (): string => proxy.origin + scope + current },
		fetch: (async (url, init) => {
			forwarded.push({ method: init?.method, url: String(url) });
			return Response.json({ items: [{ monitor_name: "monitor-a", health: "healthy" }] });
		}) as typeof fetch,
	});
	const send = async (path = read, value: unknown = query, method = "POST", contentType = "application/json") => {
		const reply = await fetch(proxy.origin + path, {
			method,
			headers: { origin: proxy.origin, cookie: `${SESSION_COOKIE}=${proxy.cookie}`, "content-type": contentType },
			body: method === "GET" || method === "HEAD" ? undefined : JSON.stringify(value),
		});
		await reply.arrayBuffer();
		return reply.status;
	};
	try {
		expect(await send()).toBe(405);
		current = monitors;
		expect(await send()).toBe(200);
		expect(await send(read, { monitor_names: [] })).toBe(400);
		expect(await send(read, { monitor_names: [1] })).toBe(400);
		expect(await send(read, { monitor_names: ["outside/path"] })).toBe(400);
		expect(await send(read, { ...query, namespace: "foreign" })).toBe(400);
		expect(await send(read, query, "POST", "text/plain")).toBe(415);
		expect(await send(read, query, "GET")).toBe(405);
		expect(await send(read, query, "HEAD")).toBe(405);
		expect(await send(read, query, "PUT")).toBe(405);
		expect(await send(read + "?extra=true")).toBe(405);
		expect(await send(read + "/")).toBe(405);
		expect(await send(read.replace("/default/", "/foreign/"))).toBe(405);
		expect(await send(read.replace(scope, "/managed_tenant/other"))).toBe(405);
		current = monitors.replace("/default/", "/foreign/");
		expect(await send()).toBe(405);
		expect(forwarded).toEqual([{ method: "POST", url: upstream + read }]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix].flatMap(scope => ["primary", "secondary"].map(view => ({ scope, view }))))(
	"limits DNS Zones metrics to the selected %s",
	async ({ scope, view }) => {
		const controller = new AbortController();
		const alias = "/web/workspaces/dns-management/overview/dns_zones";
		const landing = `${alias}/${view}`;
		const sibling = `${alias}/${view === "primary" ? "secondary" : "primary"}`;
		const endpoint = `${scope}/api/data/namespaces/system/dns_zones/metrics`;
		let current = alias;
		const forwarded: string[] = [];
		const proxy = await startConsoleProxy({
			upstream,
			prefix: scope,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: {
				path: view === "primary" ? alias : landing,
				currentPage: (): string => proxy.origin + scope + current,
			},
			fetch: (async url => {
				forwarded.push(String(url));
				return Response.json({ items: [] });
			}) as typeof fetch,
		});
		const end = Math.floor(Date.now() / 1000);
		const query = {
			namespace: "system",
			start_time: String(end - 86_400),
			end_time: String(end),
			step: "86400s",
			filter: "",
			group_by: ["DNS_ZONE_NAME"],
		};
		const send = async (path: string, body: unknown = query) => {
			const reply = await fetch(proxy.origin + path, {
				method: "POST",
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
			expect(await send(endpoint)).toBe(405);
			current = sibling;
			expect(await send(endpoint)).toBe(405);
			current = landing;
			expect(await send(endpoint)).toBe(200);
			expect(await send(endpoint, { ...query, namespace: "default" })).toBe(400);
			expect(await send(endpoint, { ...query, start_time: String(end - 3600) })).toBe(400);
			expect(await send(endpoint, { ...query, filter: "fixture" })).toBe(400);
			expect(await send(endpoint, { ...query, group_by: ["COUNTRY_CODE"] })).toBe(400);
			expect(await send(endpoint, { ...query, step: "auto" })).toBe(400);
			expect(await send(endpoint, { ...query, limit: 1 })).toBe(400);
			expect(await send(endpoint.replace("/system/", "/default/"))).toBe(405);
			expect(await send(`${endpoint}?other=true`)).toBe(405);
			current = "/web/workspaces/dns-management/overview/performance/dashboard";
			expect(await send(endpoint)).toBe(405);
			expect(forwarded).toEqual([upstream + endpoint]);
		} finally {
			controller.abort();
			proxy.close();
		}
	},
);

test.each([
	["", "distributed-apps", "load_balancers/http"],
	[prefix, "multi-cloud-app-connect", "overview/applications/http"],
	[prefix, "web-app-and-api-protection", "overview/security/http"],
])(
	"limits Application Inventory and chart reads to the exact App Firewall subject (%s, %s)",
	async (scope, workspace, segment) => {
		const controller = new AbortController();
		const base = `/web/workspaces/${workspace}/namespaces/fixture/${segment}/ves-io-http-loadbalancer-demo/security_monitoring`;
		const view = `${base}/app_firewall`;
		const endpoint = `${scope}/api/config/namespaces/fixture/application_inventory`;
		let current = `${base}/alerts`;
		const forwarded: string[] = [];
		const proxy = await startConsoleProxy({
			upstream,
			prefix: scope,
			token: "fixture",
			signal: controller.signal,
			mode: "survey",
			bootstrapReads: true,
			scopedReport: { path: view, currentPage: (): string => proxy.origin + scope + current },
			fetch: (async url => {
				forwarded.push(String(url));
				return Response.json({ items: [] });
			}) as typeof fetch,
		});
		const send = async (path: string, body: unknown = {}, method = "POST") => {
			const reply = await fetch(proxy.origin + path, {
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
			expect(await send(endpoint)).toBe(405);
			current = view;
			expect(await send(endpoint)).toBe(200);
			expect(await send(endpoint, { namespace: "fixture" })).toBe(400);
			expect(await send(endpoint, [])).toBe(400);
			expect(await send(endpoint, {}, "PUT")).toBe(405);
			expect(await send(endpoint.replace("/fixture/application_inventory", "/default/application_inventory"))).toBe(
				405,
			);
			expect(await send(`${endpoint}?other=true`)).toBe(405);
			const reads = `${scope}/api/data/namespaces/fixture/app_security/events`;
			const stats = `${scope}/api/ml/data/namespaces/fixture/api_endpoints/stats`;
			const filters = `${scope}/api/config/namespaces/fixture/filter_sets/find`;
			const host = "ves-io-http-loadbalancer-demo";
			const query = {
				namespace: "fixture",
				query: `{sec_event_type=~"waf_sec_event|api_sec_event",api_endpoint!="UNKNOWN",vh_name="${host}"}`,
				aggs: {},
				start_time: "2027-01-01T00:00:00Z",
				end_time: "2027-01-01T01:00:00Z",
			};
			const classifier = {
				namespace: "fixture",
				vhosts_filter: [host],
				vhosts_types_filter: [],
				include_per_vhost_stats: true,
			};
			expect(await send(`${reads}/aggregation`, query)).toBe(200);
			expect(await send(`${reads}/aggregation`, { ...query, namespace: "default" })).toBe(400);
			expect(await send(`${reads}/aggregation`, { ...query, query: query.query.replace(host, "other") })).toBe(400);
			expect(
				await send(`${reads}/aggregation`, { ...query, query: query.query.replace("sec_event_type", "other") }),
			).toBe(400);
			expect(await send(reads, { ...query, limit: 20 })).toBe(200);
			expect(await send(reads, query)).toBe(400);
			expect(await send(stats, classifier)).toBe(200);
			expect(await send(stats, { ...classifier, vhosts_filter: [host, "other"] })).toBe(400);
			expect(
				await send(filters, { namespace: "fixture", context_keys: ["security_monitoring_http_dashboard"] }),
			).toBe(200);
			expect(await send(filters, { namespace: "fixture", context_keys: ["other"] })).toBe(400);
			current = view.replace("loadbalancer-demo", "loadbalancer-other");
			expect(await send(endpoint)).toBe(405);
			expect(await send(`${reads}/aggregation`, query)).toBe(405);
			expect(forwarded).toEqual(
				[endpoint, `${reads}/aggregation`, reads, stats, filters].map(path => upstream + path),
			);
		} finally {
			controller.abort();
			proxy.close();
		}
	},
);

test.each(["", prefix])("binds DNS Performance reads to the exact system view (%s)", async scope => {
	const controller = new AbortController();
	const path = "/web/workspaces/dns-management/overview/performance/dashboard";
	const requests = path.replace(/dashboard$/, "requests");
	const endpoint = "/api/data/namespaces/system/dns_zones/metrics";
	const logs = "/api/data/namespaces/system/dns_zones/request_logs";
	const end = Math.floor(Date.now() / 1000);
	const payload = {
		namespace: "system",
		start_time: String(end - 86_400),
		end_time: String(end),
		step: "86400s",
		filter: "",
		group_by: ["DNS_ZONE_NAME"],
	};
	const requestChart = { ...payload, step: "0s", group_by: ["RESPONSE_CODE"] };
	const requestLogs = {
		namespace: payload.namespace,
		start_time: payload.start_time,
		end_time: payload.end_time,
		filter: '{RESPONSE_CODE=~"NOERROR|SERVFAIL|NXDOMAIN|REFUSED|FORMERR|NOTAUTH"}',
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
			return Response.json({ metrics: [] });
		}) as typeof fetch,
	});
	const send = async (target: string, body: unknown = payload, method = "POST") => {
		const reply = await fetch(proxy.origin + target, {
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
		expect(await send(scope + endpoint)).toBe(200);
		expect(await send(scope + endpoint, { ...payload, step: "auto", group_by: ["QUERY_TYPE"], limit: 6 })).toBe(200);
		expect(await send(scope + endpoint, { ...payload, limit: 100 })).toBe(400);
		expect(await send(scope + endpoint, { ...payload, namespace: "other" })).toBe(400);
		expect(await send(scope + endpoint, { ...payload, filter: "unsupported" })).toBe(400);
		expect(await send(scope + endpoint, { ...payload, start_time: String(end - 172_800) })).toBe(400);
		expect(await send(scope + endpoint, { ...payload, group_by: ["NAME"] })).toBe(400);
		expect(await send(scope + endpoint, payload, "PUT")).toBe(405);
		expect(await send(scope + endpoint.replace("/system/", "/other/"))).toBe(405);
		expect(await send(scope + endpoint + "?outside=true")).toBe(405);
		expect(await send(scope + logs, requestLogs)).toBe(405);
		expect(await send(scope + endpoint, requestChart)).toBe(400);
		current = requests;
		expect(await send(scope + endpoint, requestChart)).toBe(200);
		expect(await send(scope + endpoint, payload)).toBe(400);
		expect(await send(scope + logs, requestLogs)).toBe(200);
		expect(await send(scope + logs, { ...requestLogs, filter: "" })).toBe(400);
		expect(await send(scope + logs, { ...requestLogs, limit: 100 })).toBe(400);
		current = HOME;
		expect(await send(scope + endpoint)).toBe(405);
		expect(await send(scope + logs, requestLogs)).toBe(405);
		expect(forwarded).toEqual([
			...Array(3).fill(`POST ${upstream}${scope}${endpoint}`),
			`POST ${upstream}${scope}${logs}`,
		]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix])("binds workspace Audit Logs and Platform Events reads (%s)", async scope => {
	const controller = new AbortController();
	const time = { start_time: "2026-12-31T21:30:00Z", end_time: "2026-12-31T22:30:00Z" };
	const cases = [
		{
			path: "/web/workspaces/big-ip-utilities/notifications/audit_logs",
			endpoint: "/api/data/namespaces/system/audit_logs",
			body: { ...time, namespace: "system", sort: "DESCENDING", aggs: {} },
		},
		{
			path: "/web/workspaces/bot-defense/namespaces/fixture/notifications/audit-logs",
			endpoint: "/api/data/namespaces/fixture/audit_logs",
			body: { ...time, namespace: "fixture", sort: "DESCENDING", query: '{dst=~"S:sed|S:josef"}', aggs: {} },
		},
		{
			path: "/web/workspaces/audit-logs-and-alerts/notifications/events",
			endpoint: "/api/data/namespaces/system/platform_events",
			body: { ...time, namespace: "system", sort: "DESCENDING", query: '{internal="false"}' },
		},
	];
	let selected = "";
	let current = "";
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		auditLogReport: {
			get path() {
				return selected;
			},
			currentPage: (): string => `${proxy.origin}${scope}${current}`,
		},
		fetch: (async (url, init) => {
			forwarded.push(`${init?.method} ${url}`);
			return Response.json({ rows: [] });
		}) as typeof fetch,
	});
	const send = async (operation: string, body: unknown, method = "POST") => {
		const reply = await fetch(proxy.origin + scope + operation, {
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
		const expected: string[] = [];
		for (const { path, endpoint, body } of cases) {
			selected = path;
			current = path;
			expect(await send(endpoint, body)).toBe(200);
			expected.push(`POST ${upstream}${scope}${endpoint}`);
			expect(await send(endpoint, { ...body, namespace: "outside" })).toBe(400);
			expect(await send(endpoint, { ...body, query: '{fixture="outside"}' })).toBe(400);
			expect(await send(endpoint, body, "PUT")).toBe(405);
			expect(await send(endpoint + "?outside=true", body)).toBe(405);
			expect(await send(endpoint.replace(`/${body.namespace}/`, "/outside/"), body)).toBe(405);
			if (endpoint.endsWith("/audit_logs")) {
				const { sort: _sort, ...summary } = body;
				const aggregation = {
					...summary,
					aggs: { dateAggregation_auto: { date_aggregation: { step: "auto" } } },
				};
				expect(await send(endpoint + "/aggregation", aggregation)).toBe(200);
				expected.push(`POST ${upstream}${scope}${endpoint}/aggregation`);
			}
			current = HOME;
			expect(await send(endpoint, body)).toBe(405);
		}
		expect(forwarded).toEqual(expected);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test.each(["", prefix].flatMap(scope => ["default", "fixture-scope"].map(namespace => ({ scope, namespace }))))(
	"binds Virtual Site graphs to the verified object's Site Map (%s)",
	async ({ scope, namespace }) => {
		const controller = new AbortController();
		const detail = `/web/workspaces/distributed-apps/namespaces/${namespace}/applications/virtual_sites/fixture`;
		const siteMap = detail + "/site_map";
		const endpoint = `/api/data/namespaces/${namespace}/graph/site`;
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
			expect(await send(endpoint.replace(`/${namespace}/`, "/outside/"))).toBe(405);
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
	},
);

test.each([
	{ scope: "", namespace: "default" },
	{ scope: prefix, namespace: "default" },
	{ scope: "", namespace: "fixture-scope" },
	{ scope: prefix, namespace: "fixture-scope" },
])("binds Virtual Site metrics to the exact namespace and object subview (%s)", async ({ scope, namespace }) => {
	const controller = new AbortController();
	const detail = `/web/workspaces/distributed-apps/namespaces/${namespace}/applications/virtual_sites/fixture`;
	const pod = `/api/data/namespaces/${namespace}/workloads/usage`;
	const pvc = `/api/data/namespaces/${namespace}/virtual_k8s/pvc/metrics`;
	const end = Math.floor(Date.now() / 1000);
	const window = { start_time: String(end - 3600), end_time: String(end), step: "5m", filter: "" };
	const workload = {
		...window,
		group_by: ["POD"],
		include_system_workloads: false,
		field_selector: ["CPU_USAGE", "MEMORY_USAGE"],
	};
	const collection = detail.slice(0, detail.lastIndexOf("/"));
	const siteUsage = {
		...window,
		filter: '{SITE="fixture-site"}',
		step: "3600s",
		group_by: ["SITE"],
		field_selector: ["CPU_USAGE", "MEMORY_USAGE"],
	};
	const volume = {
		...window,
		namespace,
		group_by: ["PVC"],
		field_selector: ["PVC_USAGE", "PVC_CAPACITY"],
	};
	let current = detail + "/config_map";
	const activeReport = { path: current, currentPage: (): string => `${proxy.origin}${scope}${current}` };
	const forwarded: string[] = [];
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: activeReport,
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
		expect(await send(pod, siteUsage)).toBe(405);
		current = collection;
		expect(await send(pod, siteUsage)).toBe(200);
		expect(await send(pod, workload)).toBe(400);
		expect(await send(pod, { ...siteUsage, filter: '{SITE=~".*"}' })).toBe(400);
		expect(await send(pod, { ...siteUsage, namespace: "outside" })).toBe(400);
		expect(await send(pod.replace("/" + namespace + "/", "/outside/"), siteUsage)).toBe(405);
		current = detail + "/pod";
		if (namespace !== "default") expect(await send(pod, workload)).toBe(405);
		activeReport.path = current;
		expect(await send(pod, workload)).toBe(200);
		expect(await send(pod, { ...workload, include_system_workloads: true })).toBe(400);
		expect(await send(pod, { ...workload, group_by: ["OTHER"] })).toBe(400);
		expect(await send(pod.replace(`/${namespace}/`, "/outside/"), workload)).toBe(405);
		expect(await send(pvc, volume)).toBe(405);
		current = detail + "/persistent_volume_claim";
		activeReport.path = current;
		expect(await send(pvc, { ...volume, step: "3600s" })).toBe(200);
		expect(await send(pvc, { ...volume, start_time: String(end - 7200) })).toBe(400);
		expect(await send(pvc, { ...volume, namespace: "outside" })).toBe(400);
		expect(await send(pvc, volume, "PUT")).toBe(405);
		expect(await send(pvc + "?outside=true", volume)).toBe(405);
		current = current.replace("/fixture/", "/other/");
		expect(await send(pvc, volume)).toBe(405);
		expect(forwarded).toEqual([
			`POST ${upstream}${scope}${pod}`,
			`POST ${upstream}${scope}${pod}`,
			`POST ${upstream}${scope}${pvc}`,
		]);
	} finally {
		controller.abort();
		proxy.close();
	}
});

test("recognizes only the supported Alert scopes on the HTTP load balancer view", () => {
	const path =
		"/web/workspaces/distributed-apps/namespaces/default/load_balancers/http/ves-io-http-loadbalancer-fixture/security_monitoring/alerts";
	for (const scope of ["all", "active"]) {
		const scoped = `${path};scope=${scope}`;
		expect(surveyConsoleRequest("GET", prefix + scoped, prefix, true)?.kind).toBe("page");
		expect(withoutSurveyViewState(scoped)).toBe(path);
	}
	expect(surveyConsoleRequest("GET", prefix + path + ";scope=hidden", prefix, true)).toBeUndefined();
	expect(
		surveyConsoleRequest("GET", prefix + path.replace("/alerts", "/app_firewall") + ";scope=all", prefix, true),
	).toBeUndefined();
});

test.each(["", prefix])("binds load balancer alert history to the All Alerts control and subject", async scope => {
	const controller = new AbortController();
	const namespace = "fixture";
	const name = "fixture-lb";
	const path = `/web/workspaces/distributed-apps/namespaces/${namespace}/load_balancers/http/ves-io-http-loadbalancer-${name}/security_monitoring/alerts`;
	const endpoint = `${scope}/api/data/namespaces/${namespace}/alerts/history/aggregation`;
	let activeView = path;
	let forwarded = 0;
	const proxy = await startConsoleProxy({
		upstream,
		prefix: scope,
		token: "fixture",
		signal: controller.signal,
		mode: "survey",
		bootstrapReads: true,
		scopedReport: { path, currentPage: () => proxy.origin + scope + activeView },
		fetch: (async (_url: Parameters<typeof fetch>[0]) => {
			forwarded++;
			return Response.json({ items: [] });
		}) as typeof fetch,
	});
	const end = new Date();
	const history = {
		namespace,
		filter: `{vh_name="ves-io-http-loadbalancer-${name}"}`,
		start_time: new Date(end.getTime() - 300_000).toISOString(),
		end_time: end.toISOString(),
		aggs: {
			dateAggregation_auto: {
				date_aggregation: { step: "auto", sub_aggs: { SEVERITY_: { field_aggregation: { field: "SEVERITY" } } } },
			},
		},
	};
	const send = (value = history, target = endpoint) =>
		fetch(proxy.origin + target, {
			method: "POST",
			headers: {
				origin: proxy.origin,
				cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(value),
		});
	try {
		expect((await send()).status).toBe(405);
		activeView = `${path};scope=active`;
		expect((await send()).status).toBe(405);
		activeView = `${path};scope=all`;
		expect((await send()).status).toBe(200);
		expect((await send({ ...history, namespace: "foreign" })).status).toBe(400);
		expect((await send({ ...history, filter: "" })).status).toBe(400);
		expect((await send({ ...history, filter: history.filter.replace(name, "other-lb") })).status).toBe(400);
		expect((await send(history, endpoint.replace("/fixture/", "/foreign/"))).status).toBe(405);
		expect(forwarded).toBe(1);
	} finally {
		proxy.close();
		controller.abort();
	}
});
