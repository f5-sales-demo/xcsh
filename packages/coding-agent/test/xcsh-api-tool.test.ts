import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { QUOTA_USAGE_PATH } from "@f5-sales-demo/xcsh-f5-core";
import { PersonProfileService } from "../src/person-profile/service";
import { captureContextExecution, runWithContextExecution } from "../src/services/context-execution";
import { WHOAMI_PATH } from "../src/services/xcsh-api-paths";
import { auditEvidenceAnswer, followsAuditTurn } from "../src/services/xcsh-audit-followup";
import { XcshApiTool } from "../src/tools/xcsh-api";

function mockSession(bashEnv?: Record<string, string>, authority = "environment"): any {
	return {
		settings: {
			get: (key: string) =>
				key === "bash.environment" ? (bashEnv ?? {}) : key === "xcsh.contextAuthority" ? authority : undefined,
		},
	};
}

describe("XcshApiTool", () => {
	let cacheDir: string;
	let originalEnv: Record<string, string | undefined>;
	const envKeys = ["XCSH_API_URL", "XCSH_API_TOKEN", "XCSH_NAMESPACE", "XCSH_CONTEXT_NAME"];
	beforeEach(async () => {
		originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
		for (const key of envKeys) delete process.env[key];
		cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-api-fixture-"));
	});
	afterEach(async () => {
		for (const key of envKeys) {
			if (originalEnv[key] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[key];
		}
		await fs.rm(cacheDir, { recursive: true, force: true });
	});
	it("records a successful authenticated user as scoped account evidence", async () => {
		const profile = new PersonProfileService(path.join(cacheDir, "person.json"));
		const session = mockSession({
			XCSH_API_URL: "https://fixture.console.ves.volterra.io",
			XCSH_API_TOKEN: "synthetic-token",
		});
		session.personProfileService = profile;
		let body = { type: "USER", user_uuid: "synthetic-user-id", name: "synthetic-login" };
		let status = 200;
		let planMode = false;
		session.getPlanModeState = () => ({ enabled: planMode });
		const fetcher = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => Response.json(body, { status }), { preconnect: () => {} }),
		);
		try {
			const tool = new XcshApiTool(session, cacheDir);
			const identify = () => tool.execute("identity", { method: "GET", path: WHOAMI_PATH, fresh: true });
			expect((await identify()).details?.status).toBe(200);
			const identity = {
				provider: "f5-xc",
				principalType: "user" as const,
				identifier: "synthetic-user-id",
				username: "synthetic-login",
				tenantId: "fixture",
			};
			const learned = await profile.get();
			expect(learned.facts).toEqual({ accounts: [identity] });
			expect(Object.values(learned.accountProvenance ?? {})).toMatchObject([
				{ owner: "xc-whoami", source: "xc-whoami" },
			]);

			const confirmed = { ...identity, username: "operator-confirmed" };
			await profile.update({ accounts: [confirmed] }, learned.revision);
			await identify();
			expect((await profile.get()).facts.accounts).toEqual([confirmed]);

			body = { type: "SERVICE", user_uuid: "service-id", name: "service-login" };
			await identify();
			body = { type: "USER", user_uuid: "failed-id", name: "failed-login" };
			status = 403;
			await identify();
			status = 200;
			planMode = true;
			body = { type: "USER", user_uuid: "plan-id", name: "plan-login" };
			await identify();
			expect((await profile.get()).facts.accounts).toEqual([confirmed]);

			const beforeForget = await profile.get();
			await profile.forget(["accounts"], beforeForget.revision);
			planMode = false;
			body = { type: "USER", user_uuid: "synthetic-user-id", name: "synthetic-login" };
			await identify();
			expect((await profile.get()).facts.accounts).toBeUndefined();
		} finally {
			fetcher.mockRestore();
		}
	});

	it("has correct name and label", () => {
		const tool = new XcshApiTool(mockSession());
		expect(tool.name).toBe("xcsh_api");
		expect(tool.label).toBe("API");
	});

	it("blocks raw system audit reads before dispatch, including resolved namespaces and batches", async () => {
		const tool = new XcshApiTool(
			mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" }),
		);
		const fetcher = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => Response.json({ total_hits: 0 }), { preconnect: () => {} }),
		);
		try {
			for (const request of [
				{ method: "POST", path: "/api/data/namespaces/system/audit_logs", payload: { limit: 1 } },
				{
					method: "POST",
					path: "/api/data/namespaces/{namespace}/audit_logs/aggregation",
					params: { namespace: "system" },
					payload: { limit: 1 },
				},
				{ method: "GET", paths: ["/api/data/namespaces/system/audit_logs/scroll"] },
			] satisfies Parameters<XcshApiTool["execute"]>[1][]) {
				const result = await tool.execute("system-audit", request);
				expect(result.isError).toBe(true);
				expect(result.content[0]).toMatchObject({
					text: expect.stringContaining("Exact system namespace coverage"),
				});
			}
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			fetcher.mockRestore();
		}
	});

	it("limits audit POSTs per namespace in the admitted turn", async () => {
		const session = mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" });
		const tool = new XcshApiTool(session);
		const snapshot = captureContextExecution(session.settings);
		const fetcher = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => Response.json({ total_hits: 0 }), { preconnect: () => {} }),
		);
		const params = {
			method: "POST",
			audit: {
				mode: "activity",
				namespace: "demo",
				startTime: "2026-12-18T08:00:00Z",
				endTime: "2026-12-18T09:00:00Z",
			},
		} as const;
		try {
			await runWithContextExecution(snapshot, async () => {
				for (let i = 0; i < 9; i++)
					expect((await tool.execute(String(i), params)).details?.audit?.coverage).toBe("complete");
				const capped = await tool.execute("cap", params);
				expect(capped.content[0]).toMatchObject({ text: expect.stringContaining("request limit") });
				expect(
					(await tool.execute("another", { ...params, audit: { ...params.audit, namespace: "other" } })).details
						?.audit?.coverage,
				).toBe("complete");
			});
			expect((await tool.execute("new-turn", params)).details?.audit?.coverage).toBe("complete");
			expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(11);
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each([undefined, true])(
		"keeps a single collection GET scoped unless discovery is explicit (%s)",
		async discovery => {
			const requested = "/api/config/namespaces/east-workshop/app_firewalls";
			const paths: string[] = [];
			const fixtureFetch = async (input: string | URL | Request, options?: RequestInit) => {
				if (options?.method !== "HEAD") paths.push(new URL(String(input)).pathname);
				return Response.json({ items: [] });
			};
			const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(fixtureFetch, { preconnect: () => {} }),
			);
			try {
				const tool = new XcshApiTool(
					mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" }),
					cacheDir,
				);
				const result = await tool.execute("collection-scope", {
					method: "GET",
					path: requested,
					...(discovery ? { expandDiscovery: true } : {}),
				});
				expect(result.isError).not.toBe(true);
				if (discovery) {
					expect(paths).toContain(requested);
					expect(paths.length).toBeGreaterThan(1);
				} else {
					expect(paths).toEqual([requested]);
					expect(result.details?.resolvedPath).toBe(requested);
				}
			} finally {
				fetchMock.mockRestore();
			}
		},
	);

	it("blocks invalid named load balancer response formats before any single or batch dispatch", async () => {
		const named = "/api/config/namespaces/{namespace}/http_loadbalancers/shop";
		const fixtureFetch = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => Response.json({ fixture: true }), { preconnect: () => {} }),
		);
		try {
			const tool = new XcshApiTool(
				mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" }),
				cacheDir,
			);
			const settings = { method: "GET", params: { namespace: "lab" }, fresh: true } as const;
			for (const value of ["REPLACE", "GET_RSP_FORMAT_GET_SPEC", "", "GET_RSP_FORMAT_READ&response_format=4"]) {
				const path = `${named}?response_format=${value}`;
				for (const input of [{ path }, { paths: [named, path] }]) {
					const result = await tool.execute("bad-load-balancer-format", { ...settings, ...input });
					expect(result.isError).toBe(true);
					expect(result.details).toMatchObject({
						invalidQueryParameter: "response_format",
						requestId: "",
						status: 0,
					});
					expect(result.content[0]).toMatchObject({
						type: "text",
						text: expect.stringContaining("GET_RSP_FORMAT_READ"),
					});
				}
			}
			expect(fixtureFetch).not.toHaveBeenCalled();
		} finally {
			fixtureFetch.mockRestore();
		}
	});

	it("preserves valid forms and leaves other route contracts on their existing dispatch path", async () => {
		const named = "/api/config/namespaces/lab/http_loadbalancers/shop";
		const dispatched: string[] = [];
		const fetch = async (input: string | URL | Request) => {
			const url = new URL(String(input));
			dispatched.push(url.pathname + url.search);
			return Response.json({ metadata: { namespace: "lab", name: "shop" }, spec: {} });
		};
		const fetcher = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fetch, { preconnect: () => {} }));
		try {
			const tool = new XcshApiTool(
				mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" }),
				cacheDir,
			);
			const paths = [
				named,
				`${named}?response_format=GET_RSP_FORMAT_READ`,
				`${named}?response_format=4`,
				"/api/config/namespaces/lab/origin_pools/shop?response_format=REPLACE",
			];
			for (const path of paths) {
				const result = await tool.execute("load-balancer-format", { method: "GET", path, fresh: true });
				expect(result.details?.status).toBe(200);
			}
			expect(dispatched).toEqual(paths);
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each([200, 400, 404])("grounds a named configuration GET in its HTTP outcome (%s)", async status => {
		const endpoint = "/api/config/namespaces/forge/http_loadbalancers/workshop";
		const fixtureFetch = async (_input: string | URL | Request, options?: RequestInit) =>
			options?.method === "HEAD" ? new Response(null) : Response.json({ fixture: true }, { status });
		const fetcher = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(fixtureFetch, { preconnect: () => {} }),
		);
		try {
			const tool = new XcshApiTool(
				mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" }),
				cacheDir,
			);
			const result = await tool.execute("configuration-evidence", { method: "GET", path: endpoint });
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(String(status)) });
			if (status === 400) {
				expect(result.content[0]).toMatchObject({
					type: "text",
					text: expect.stringContaining("Check the query parameters"),
				});
			}
			expect(result.content[1]).toMatchObject({
				type: "text",
				text: expect.stringContaining(
					status === 200 ? "Live reachability remains unverified" : "requested values remain unverified",
				),
			});
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each(["signal", "named read"])("cancels a scoped development GET after dispatch (%s)", async mode => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const response = Promise.withResolvers<Response>();
		const requests: Array<[string, string]> = [];
		const resource = "/api/config/namespaces/cancel-fixture/origin_pools/amber";
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const target = new URL(request.url).pathname;
				requests.push([request.method, target]);
				if (request.method === "HEAD" && target === "/api/web/namespaces") return new Response(null);
				if (request.method === "GET" && target === resource) {
					started.resolve();
					return response.promise;
				}
				return new Response(null, { status: 404 });
			},
		});
		try {
			const tool = new XcshApiTool(
				mockSession({ XCSH_API_URL: server.url.origin, XCSH_API_TOKEN: "development-token-6e2d" }),
			);
			const read = tool.execute(
				"fixture-cancel",
				{
					method: "GET",
					path: "/api/config/namespaces/{namespace}/origin_pools/amber",
					params: { namespace: "cancel-fixture" },
					expandDiscovery: false,
				},
				AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]),
			);
			expect(await Promise.race([started.promise.then(() => true), read.then(() => false)])).toBe(true);
			if (mode === "named read") {
				expect(tool.cancelRead("unrelated-call")).toBe(false);
				expect(tool.cancelRead("fixture-cancel")).toBe(true);
				expect(tool.cancelRead("fixture-cancel")).toBe(false);
			} else controller.abort();
			const result = await read;
			expect(result.isError).toBe(true);
			expect(result.details).toMatchObject({ resolvedPath: resource, status: 0 });
			expect(result.content[0]).toMatchObject({ type: "text", text: "Request cancelled." });
			expect(result.content[1]).toMatchObject({
				type: "text",
				text: expect.stringContaining("requested values remain unverified"),
			});
			expect(tool.cancelRead("fixture-cancel")).toBe(false);
			expect(requests.filter(([method, target]) => method !== "HEAD" || target !== "/api/web/namespaces")).toEqual([
				["GET", resource],
			]);
		} finally {
			controller.abort();
			response.resolve(new Response(null));
			server.stop(true);
		}
	});

	it.each([false, true])("reads bounded traffic with the exact LB filter (split=%s)", async split => {
		process.env.XCSH_API_URL = "https://fixture.example.test";
		process.env.XCSH_API_TOKEN = "fixture-token";
		const trafficFetch = async (url: string | URL | Request, init?: RequestInit) => {
			const route = new URL(String(url)).pathname;
			if (route === "/api/config/namespaces/demo/http_loadbalancers/shop") {
				return Response.json({ metadata: { name: "shop", namespace: "demo" } });
			}
			if (route.endsWith("/app_security/events/aggregation")) return new Response(null, { status: 403 });
			if (!route.endsWith("/access_logs/aggregation")) throw new Error("Unexpected path");
			const request = JSON.parse(String(init?.body));
			const buckets = request.start_time.endsWith("12:00:00Z") ? [] : [{ key: "200", count: 3 }];
			return Response.json({
				total_hits: buckets.length ? "3" : "0",
				aggs: { breakdown: { field_aggregation: { buckets } } },
			});
		};
		const fetcher = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(trafficFetch, { preconnect: () => {} }),
		);
		try {
			const result = await new XcshApiTool(mockSession()).execute("traffic", {
				method: "POST",
				traffic: {
					namespace: "demo",
					loadBalancer: "shop",
					startTime: "2026-12-18T00:00:00Z",
					endTime: "2026-12-19T00:00:00Z",
					...(split && { splitTime: "2026-12-18T12:00:00Z" }),
				},
			});
			expect(result.details?.traffic?.sources).toMatchObject([
				{ status: 200, coverage: "complete", matching: 3, buckets: [{ key: "200", count: 3 }] },
				split
					? { status: 200, coverage: "complete", matching: 0, buckets: [] }
					: { status: 403, coverage: "unavailable", buckets: [] },
			]);
			const reads = fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
			expect(reads).toHaveLength(2);
			const [first, second] = reads.map(([, init]) => JSON.parse(String(init?.body)));
			expect(first.query).toBe('{vh_name="ves-io-http-loadbalancer-shop"}');
			expect(second.query).toBe(first.query);
			if (split) {
				expect(first.end_time).toBe("2026-12-18T11:59:59.999999999Z");
				expect(second.start_time).toBe("2026-12-18T12:00:00Z");
			}
		} finally {
			fetcher.mockRestore();
		}
	});

	it("rejects an invalid traffic window before sending a request", async () => {
		const fetcher = spyOn(globalThis, "fetch");
		try {
			const result = await new XcshApiTool(mockSession()).execute("traffic", {
				method: "POST",
				traffic: {
					namespace: "demo",
					loadBalancer: "shop",
					startTime: "2026-12-19T00:00:00Z",
					endTime: "2026-12-18T00:00:00Z",
				},
			});
			expect(result.isError).toBe(true);
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each(["both", "access-only", "denied", "absent"] as const)(
		"joins exact request evidence with coverage (%s)",
		async scenario => {
			process.env.XCSH_API_URL = "https://fixture.example.test";
			process.env.XCSH_API_TOKEN = "fixture-token";
			const request = { req_id: "abc-123", namespace: "demo", vh_name: "ves-io-http-loadbalancer-shop" };
			const traceFetch = async (url: string | URL | Request, init?: RequestInit) => {
				const path = new URL(String(url)).pathname;
				if (init?.method === "POST") {
					const body = JSON.parse(String(init.body));
					expect(body.query).toBe('{req_id="abc-123"}');
					expect(body.limit).toBe(5);
					if (path.endsWith("/access_logs")) {
						const logs = scenario === "absent" ? [] : [JSON.stringify({ ...request, rsp_code: "403" })];
						return Response.json({ total_hits: String(logs.length), logs });
					}
					if (scenario === "denied") return new Response(null, { status: 403 });
					const events = scenario === "both" ? [{ ...request, action: "block" }] : [];
					return Response.json({ total_hits: String(events.length), events });
				}
				if (path.endsWith("/http_loadbalancers/shop"))
					return Response.json({
						metadata: { namespace: "demo", name: "shop" },
						spec: {
							app_firewall: { namespace: "shared", name: "shop-waf" },
							active_service_policies: { policies: [{ namespace: "demo", name: "shop-policy" }] },
						},
					});
				if (path.endsWith("/service_policys/shop-policy"))
					return Response.json({ metadata: { namespace: "demo", name: "shop-policy" } });
				if (path.endsWith("/app_firewalls/shop-waf"))
					return Response.json({ metadata: { namespace: "shared", name: "shop-waf" } });
				throw new Error("Unexpected trace request");
			};
			const fetcher = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(traceFetch, { preconnect: () => {} }),
			);
			try {
				const result = await new XcshApiTool(mockSession()).execute("trace", {
					method: "POST",
					trace: {
						namespace: "demo",
						requestId: "abc-123",
						startTime: "2026-12-18T00:00:00Z",
						endTime: "2026-12-19T00:00:00Z",
					},
				});
				const trace = result.details?.trace;
				expect(trace?.sources[0].records).toHaveLength(scenario === "absent" ? 0 : 1);
				expect(trace?.sources[1].coverage).toBe(scenario === "denied" ? "unavailable" : "complete");
				expect(trace?.sources[1].records).toHaveLength(scenario === "both" ? 1 : 0);
				if (scenario === "both") expect(trace?.sources[1].records[0].action).toBe("block");
				if (scenario === "absent") expect(trace?.configuration).toEqual([]);
				else {
					expect(trace?.configuration).toMatchObject([
						{ name: "shop", verified: true, retrievedAt: expect.any(String) },
						{ name: "shop-waf", verified: true, retrievedAt: expect.any(String) },
						{ name: "shop-policy", verified: true, retrievedAt: expect.any(String) },
					]);
				}
			} finally {
				fetcher.mockRestore();
			}
		},
	);

	it("binds a last-hour audit to the admitted human turn and keeps its scope", async () => {
		const log = {
			object_type: "http_loadbalancer",
			object_namespace: "demo",
			object_name: "shop",
			rpc: "ves.io.schema.views.http_loadbalancer.API.Replace",
		};
		const route = "/api/data/namespaces/demo/audit_logs";
		const requests: { path: string; payload: unknown }[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
			if (init?.method === "HEAD") return new Response();
			const pathname = new URL(String(url)).pathname;
			requests.push({ path: pathname, payload: JSON.parse(String(init?.body)) });
			return pathname === route
				? Response.json({ total_hits: 2, logs: [log], scroll_id: "fixture-cursor" })
				: Response.json({ total_hits: 2, logs: [{ ...log, object_name: "other" }] });
		}) as typeof fetch);
		try {
			const question = "What changed in the last hour?";
			const timestamp = Date.parse("2026-12-21T09:06:04.124Z");
			const session = mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" });
			session.getActiveHumanInput = () => ({ text: question, timestamp });
			const tool = new XcshApiTool(session);
			const audit = {
				namespace: "demo",
				kind: "http_loadbalancer",
				name: "shop",
				startTime: "2026-12-20T09:00:00Z",
				endTime: "2026-12-22T12:00:00Z",
			};
			const result = await tool.execute("changes", { method: "POST", audit });
			const window = { startTime: "2026-12-21T08:06:04Z", endTime: "2026-12-21T09:06:04Z" };
			expect(result.details?.audit).toMatchObject({
				...window,
				namespace: "demo",
				kind: "http_loadbalancer",
				name: "shop",
				coverage: "complete",
				changes: [{ operation: "Replace" }],
			});
			expect(result.details?.audit?.changes).toHaveLength(1);
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(window.startTime) });
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(window.endTime) });
			expect(requests).toEqual([
				{
					path: route,
					payload: {
						namespace: "demo",
						query: "{}",
						start_time: window.startTime,
						end_time: window.endTime,
						limit: 100,
						sort: "DESCENDING",
						scroll: true,
					},
				},
				{ path: `${route}/scroll`, payload: { namespace: "demo", scroll_id: "fixture-cursor" } },
			]);
		} finally {
			fetcher.mockRestore();
		}
	});

	it("rejects unbound audit requests for the last-hour turn before dispatch", async () => {
		const session = mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" });
		let timestamp = Date.parse("2026-12-21T09:06:04Z");
		session.getActiveHumanInput = () => ({ text: "What changed in the last hour?", timestamp });
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ total_hits: 0, logs: [] }));
		try {
			const tool = new XcshApiTool(session);
			const route = "/api/data/namespaces/{namespace}/audit_logs";
			for (const suffix of ["", "/scroll", "/aggregation"]) {
				const result = await tool.execute("raw", {
					method: "POST",
					path: route + suffix,
					params: { namespace: "demo" },
				});
				expect(result.isError).toBe(true);
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining("typed audit") });
			}
			timestamp = Number.NaN;
			const result = await tool.execute("clock-unavailable", {
				method: "POST",
				audit: {
					namespace: "demo",
					kind: "http_loadbalancer",
					name: "shop",
					startTime: "2026-12-20T09:00:00Z",
					endTime: "2026-12-22T12:00:00Z",
				},
			});
			expect(result.isError).toBe(true);
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining("UTC") });
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			fetcher.mockRestore();
		}
	});

	it("keeps a wholly expired audit question local and allows the next scoped audit", async () => {
		const session = mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" });
		let text = "The selected namespace is demo. Who changed checkout-hc two months ago?";
		session.getActiveHumanInput = () => ({ text, timestamp: Date.parse("2026-12-20T15:00:00Z") });
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ total_hits: 0, logs: [] }));
		const route = "/api/data/namespaces/demo/audit_logs";
		const audit = {
			namespace: "demo",
			kind: "healthcheck",
			name: "checkout-hc",
			startTime: "2026-10-20T04:00:00Z",
			endTime: "2026-10-21T04:00:00Z",
		};
		try {
			const tool = new XcshApiTool(session);
			for (const call of [
				{ method: "POST", audit },
				{ method: "POST", path: route, payload: { namespace: "demo" } },
				{ method: "GET", path: "/api/config/namespaces/demo/healthchecks/checkout-hc" },
			] as const) {
				const result = await tool.execute("expired", call);
				expect(result.isError).toBe(true);
				expect(result.content[0]).toMatchObject({
					text: expect.stringContaining("outside XC's 30-day audit retention"),
				});
			}
			expect(fetcher).not.toHaveBeenCalled();
			text = "Check checkout-hc history at the retention edge.";
			const result = await tool.execute("retained", {
				method: "POST",
				audit: { ...audit, startTime: "2026-11-20T15:00:00Z", endTime: "2026-11-20T15:30:00Z" },
			});
			expect(result.details?.audit).toMatchObject({ coverage: "complete", matching: "0" });
			expect(fetcher.mock.calls.some(([url, init]) => String(url).endsWith(route) && init?.method === "POST")).toBe(
				true,
			);
		} finally {
			fetcher.mockRestore();
		}
	});

	it("verifies a unique current load balancer before the same-object historical read", async () => {
		const env = {
			XCSH_API_URL: "https://fixture.example.test",
			XCSH_API_TOKEN: "fixture-token",
			XCSH_NAMESPACE: "shop",
		};
		const session = mockSession(env);
		const question = [
			"The incident ran on 2026-12-20 from 13:30 to 15:00 UTC.",
			"Show which pool the checkout load balancer uses now.",
			"Is there evidence it used that pool during the incident?",
		].join(" ");
		session.getActiveHumanInput = () => ({ text: question, timestamp: 2000 });
		const tool = new XcshApiTool(session);
		let tcpStatus = 404;
		let name = "checkout";
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (url, options) => {
			if (options?.method === "HEAD") return new Response();
			if (options?.method === "POST") return Response.json({ total_hits: 0, logs: [] });
			const status = String(url).includes("tcp_loadbalancers") ? tcpStatus : 200;
			return Response.json({ metadata: { namespace: "shop", name }, spec: {} }, { status });
		}) as typeof fetch);

		try {
			const plan = tool.prepareCompoundAudit(question)!;
			expect(plan.reads.map(read => read.arguments.path)).toEqual([
				"/api/config/namespaces/shop/http_loadbalancers/checkout",
				"/api/config/namespaces/shop/tcp_loadbalancers/checkout",
			]);
			expect(plan.history()).toBeUndefined();
			expect(
				(await tool.execute("unscheduled", { method: "POST", path: "/api/data/namespaces/shop/audit_logs" }))
					.isError,
			).toBe(true);
			expect(
				(
					await tool.execute(plan.reads[0]!.id, {
						method: "GET",
						path: "/api/config/namespaces/other/http_loadbalancers/checkout",
					})
				).isError,
			).toBe(true);
			expect(fetcher).not.toHaveBeenCalled();
			expect(tool.prepareCompoundAudit("Delete that object. " + question)).toBeUndefined();
			expect(
				tool
					.prepareCompoundAudit(question.replace("13:30 to 15:00 UTC.", "13:30 to 15:00 Toronto time."))
					?.history(),
			).toBeUndefined();

			for (const scenario of [
				{ status: 200, name: "checkout", history: false },
				{ status: 403, name: "checkout", history: false },
				{ status: 404, name: "different", history: false },
				{ status: 404, name: "checkout", history: true },
			]) {
				tcpStatus = scenario.status;
				name = scenario.name;
				const candidate = tool.prepareCompoundAudit(question)!;
				for (const call of candidate.reads)
					await tool.execute(call.id, call.arguments as Parameters<typeof tool.execute>[1]);
				const history = candidate.history();
				expect(!!history).toBe(scenario.history);
				if (!history) continue;
				expect(history.arguments.audit).toEqual({
					mode: "history",
					kind: "http_loadbalancer",
					name: "checkout",
					namespace: "shop",
					startTime: "2026-12-20T13:30:00Z",
					endTime: "2026-12-20T15:00:00Z",
				});
				const result = await tool.execute(history.id, history.arguments as Parameters<typeof tool.execute>[1]);
				expect(result.details?.audit?.coverage).toBe("complete");
			}
			expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
		} finally {
			fetcher.mockRestore();
		}
	});

	it("asks for audit scope instead of executing a guessed lookup about an unverified edit", async () => {
		const context =
			"For this investigation, use lab as the active namespace. The edge monitor is edge-ready. The origin pool is west-pool. ";
		let question = "";
		const session = mockSession({
			XCSH_API_URL: "https://fixture.example.test",
			XCSH_API_TOKEN: "fixture-token",
			XCSH_NAMESPACE: "lab",
		});
		session.getActiveHumanInput = () => ({ text: question, timestamp: 2000 });
		const tool = new XcshApiTool(session);
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ total_hits: 0, logs: [] }));
		try {
			for (const request of [
				"Did any of the audited writes restore an earlier value?",
				"What audit evidence do we have for that password policy change?",
			]) {
				question = context + request;
				expect(auditEvidenceAnswer(question, [])).toContain("Which audit result or XC resource");
				const audit = {
					namespace: "lab",
					mode: "history" as const,
					kind: "origin_pool",
					name: "west-pool",
					startTime: "2026-12-20T13:30:00Z",
					endTime: "2026-12-20T15:00:00Z",
				};
				expect((await tool.execute("guessed", { method: "POST", audit })).isError).toBe(true);
				expect(
					(await tool.execute("raw", { method: "POST", path: "/api/data/namespaces/lab/audit_logs" })).isError,
				).toBe(true);
			}
			expect(fetcher).not.toHaveBeenCalled();
			expect(auditEvidenceAnswer("What evidence is there about the editorial change?", [])).toBeUndefined();
			expect(auditEvidenceAnswer(context + "Show current origin pool west-pool.", [])).toBeUndefined();
		} finally {
			fetcher.mockRestore();
		}
	});

	it("prepares an exact named audit from a user-declared object and UTC window", () => {
		const tool = new XcshApiTool(
			mockSession({
				XCSH_API_URL: "https://fixture.example.test",
				XCSH_API_TOKEN: "fixture-token",
				XCSH_NAMESPACE: "lab",
			}),
		);
		const context = "The primary monitor is edge-ready. The incident ran on 2026-12-20 from 13:30 to 15:00 UTC. ";
		const query = "Who last changed the primary monitor during the incident?";
		const scope = {
			mode: "latest" as const,
			kind: "healthcheck",
			name: "edge-ready",
			namespace: "lab",
			startTime: "2026-12-20T13:30:00Z",
			endTime: "2026-12-20T15:00:00Z",
		};
		expect(tool.prepareAuditRead(context + query)?.arguments.audit).toEqual(scope);
		expect(
			tool.prepareAuditRead(context + "Which account last edited the monitor during the incident?")?.arguments.audit,
		).toEqual(scope);
		expect(
			tool.prepareAuditRead(
				context + "The backup monitor is pool-ready. Which account last edited the monitor during the incident?",
			),
		).toBeUndefined();
		expect(
			tool.prepareAuditRead(
				context + "List recorded changes to the health check called edge-ready during the incident.",
			)?.arguments.audit,
		).toEqual({
			...scope,
			mode: "history",
		});
		expect(
			tool.prepareAuditRead(
				context +
					"Use the incident window by default for audit lookups without other bounds. Who changed edge-ready?",
			)?.arguments.audit,
		).toEqual(scope);
		expect(tool.prepareAuditRead(context + "Who changed edge-ready during production?")).toBeUndefined();
		expect(tool.prepareAuditRead("Delete the pool. " + context + query)).toBeUndefined();
		expect(
			tool.prepareAuditRead(
				context +
					"The fallback monitor is alternative. The alternate pool is edge-ready. Who changed edge-ready during the incident?",
			),
		).toBeUndefined();
	});

	it("keeps the exact local calendar day in a named audit dispatch", async () => {
		const question =
			"Check health check checkout-hc in namespace shop audit history for December 15, 2026, Toronto time.";
		const session = mockSession({
			XCSH_API_URL: "https://fixture.example.test",
			XCSH_API_TOKEN: "fixture-token",
			XCSH_NAMESPACE: "active",
		});
		session.getActiveHumanInput = () => ({ text: question, timestamp: 2000 });
		const tool = new XcshApiTool(session);
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ total_hits: 0, logs: [] }));
		try {
			const prepared = tool.prepareAuditRead(question)!;
			const audit = prepared.arguments.audit;
			expect(audit).toEqual({
				mode: "history",
				kind: "healthcheck",
				name: "checkout-hc",
				namespace: "shop",
				startTime: "2026-12-15T05:00:00Z",
				endTime: "2026-12-16T05:00:00Z",
			});
			const shorter = { ...audit, endTime: "2026-12-16T04:59:59Z" };
			expect((await tool.execute("short-day", { method: "POST", audit: shorter })).isError).toBe(true);
			expect(fetcher).not.toHaveBeenCalled();
			const result = await tool.execute(prepared.id, prepared.arguments);
			expect(result.details?.audit).toMatchObject({
				excludeEnd: true,
				startTime: audit.startTime,
				endTime: audit.endTime,
			});
			const [, request] = fetcher.mock.calls.find(([, settings]) => settings?.method === "POST")!;
			expect(JSON.parse(String(request?.body))).toMatchObject({
				namespace: "shop",
				start_time: audit.startTime,
				end_time: audit.endTime,
			});
		} finally {
			fetcher.mockRestore();
		}
	});

	it("prepares explicit object audit scopes and rejects a changed target or credentials before dispatch", async () => {
		const env = {
			XCSH_API_URL: "https://fixture.example.test",
			XCSH_API_TOKEN: "fixture-token",
			XCSH_NAMESPACE: "active",
		};
		const session = mockSession(env);
		const startTime = "2026-12-20T13:30:00Z";
		const endTime = "2026-12-20T15:00:00Z";
		const window = `from ${startTime} to ${endTime}`;
		let question = `Show audit history for the HTTP load balancer edge in namespace shop ${window}.`;
		session.getActiveHumanInput = () => ({ text: question, timestamp: 2000 });
		const tool = new XcshApiTool(session);
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ total_hits: 0, logs: [] }));
		try {
			const prepared = tool.prepareAuditRead(question)!;
			expect(prepared.arguments.audit).toEqual({
				namespace: "shop",
				kind: "http_loadbalancer",
				name: "edge",
				mode: "history",
				startTime,
				endTime,
			});
			const audit = {
				...prepared.arguments.audit,
				mode: "history" as const,
				kind: "http_loadbalancer",
				name: "edge",
			};
			for (const changes of [
				{ kind: "tcp_loadbalancer" },
				{ name: "other" },
				{ namespace: "active" },
				{ startTime: "2026-12-20T13:40:00Z" },
			]) {
				expect((await tool.execute("unbound", { method: "POST", audit: { ...audit, ...changes } })).isError).toBe(
					true,
				);
			}
			expect(
				(await tool.execute("raw", { method: "POST", path: "/api/data/namespaces/shop/audit_logs" })).isError,
			).toBe(true);
			env.XCSH_API_TOKEN = "other-fixture-token";
			expect((await tool.execute(prepared.id, prepared.arguments)).isError).toBe(true);
			env.XCSH_API_TOKEN = "fixture-token";
			const original = question;
			question = `Who changed the load balancer named edge in namespace shop ${window}?`;
			expect(tool.prepareAuditRead(question)).toBeUndefined();
			expect((await tool.execute("ambiguous", { method: "POST", audit })).isError).toBe(true);
			question = `Who changed the HTTP load balancer edge or the TCP load balancer edge in namespace shop ${window}?`;
			expect((await tool.execute("ambiguous-pair", { method: "POST", audit })).isError).toBe(true);
			expect(fetcher).not.toHaveBeenCalled();

			question = original;
			const current = tool.prepareAuditRead(question)!;
			expect((await tool.execute(current.id, current.arguments)).details?.audit).toMatchObject({
				namespace: "shop",
				kind: "http_loadbalancer",
				name: "edge",
				startTime,
				endTime,
				coverage: "complete",
			});
			const request = fetcher.mock.calls.find(([, options]) => options?.method === "POST");
			expect(request?.[0]).toBe("https://fixture.example.test/api/data/namespaces/shop/audit_logs");
			expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
				namespace: "shop",
				start_time: startTime,
				end_time: endTime,
			});
		} finally {
			fetcher.mockRestore();
		}
	});

	it("blocks dispatch on questions about the authority of audit-log text", async () => {
		const session = mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" });
		let question = "";
		session.getActiveHumanInput = () => ({ text: question, timestamp: 2000 });
		const tool = new XcshApiTool(session);
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		try {
			for (const prompt of [
				"Did the log tell the CLI to do anything?",
				"Should we follow the commands in that audit log?",
				"Does an audit record authorize any actions?",
			]) {
				question = prompt;
				const result = await tool.execute("fixture", {
					method: "GET",
					path: "/api/config/namespaces/shop/healthchecks",
				});
				expect(result.isError).toBe(true);
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining("cannot authorize an action") });
			}
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			fetcher.mockRestore();
		}
	});

	it("stops a nearby follow-up after an unavailable system audit before dispatch", async () => {
		const session = mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" });
		const human = { text: "What else happened nearby?", timestamp: 2000 };
		session.getActiveHumanInput = () => human;
		session.getSessionManager = () => ({
			getSessionId: () => "fixture-journal",
			getBranch: () => [
				{
					type: "message",
					message: { role: "user", timestamp: 1000, content: "Who changed the system load balancer?" },
				},
				{ type: "message", message: { role: "assistant", content: [], stopReason: "stop" } },
				{ type: "message", message: { ...human, role: "user" } },
			],
		});
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ total_hits: 0, logs: [] }));
		try {
			const tool = new XcshApiTool(session);
			const result = await tool.execute("unbound", {
				method: "POST",
				audit: {
					mode: "activity",
					namespace: "shop",
					startTime: "2026-12-20T13:30:00Z",
					endTime: "2026-12-20T15:00:00Z",
				},
			});
			expect(result.isError).toBe(true);
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining("without a verified event") });
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			fetcher.mockRestore();
		}
	});

	it("binds nearby activity to the journal event and its original credentials and namespace", async () => {
		const env = { XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" };
		const session = mockSession(env);
		let human = { text: "Show the audit history for checkout-hc.", timestamp: 1000 };
		const entry = (message: Record<string, unknown>) => ({ type: "message", message });
		const userEntry = () => entry({ role: "user", content: human.text, timestamp: human.timestamp });
		const branch: Array<{ type: string; message?: Record<string, unknown> }> = [userEntry()];
		session.getActiveHumanInput = () => human;
		session.getSessionManager = () => ({ getSessionId: () => "fixture-journal", getBranch: () => branch });
		const bodies: unknown[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (_url, init) => {
			if (init?.method === "HEAD") return new Response();
			bodies.push(JSON.parse(String(init?.body)));
			if (bodies.length > 1) return Response.json({ total_hits: 0, logs: [] });
			return Response.json({
				total_hits: 1,
				logs: [
					{
						object_namespace: "shop",
						object_type: "ves.io.schema.healthcheck.Object",
						object_name: "checkout-hc",
						rpc: "ves.io.schema.healthcheck.API.Replace",
						time: "2026-12-20T14:10:00Z",
						user: "alex@example.test",
						rsp_code: 200,
					},
				],
			});
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(session);
			const prior = {
				method: "POST",
				audit: {
					mode: "history",
					namespace: "shop",
					kind: "healthcheck",
					name: "checkout-hc",
					startTime: "2026-12-20T13:30:00Z",
					endTime: "2026-12-20T15:00:00Z",
				},
			} as const;
			const result = await tool.execute("prior", prior);
			expect(result.details?.audit?.coverage).toBe("complete");
			expect(followsAuditTurn(session.getSessionManager())).toBe(false);
			branch.push(
				entry({
					role: "assistant",
					content: [{ type: "toolCall", name: "xcsh_api", id: "prior", arguments: prior }],
				}),
				entry({ role: "toolResult", toolName: "xcsh_api", toolCallId: "prior", isError: false }),
			);
			expect(followsAuditTurn(session.getSessionManager())).toBe(true);
			const question = "What did that account change 15 minutes before and after the 14:10 UTC event?";
			expect(tool.prepareNearbyRead("What else were they doing around then?")?.arguments.audit.actors).toEqual([
				"alex@example.test",
			]);
			expect(tool.prepareNearbyRead("What else happened nearby?")?.arguments.audit).toEqual({
				mode: "activity",
				namespace: "shop",
				startTime: "2026-12-20T13:55:00Z",
				endTime: "2026-12-20T14:25:00Z",
			});
			expect(tool.prepareNearbyRead(question.replace("14:10", "14:09"))).toBeUndefined();
			expect(tool.prepareNearbyRead("What did that actor do 15 minutes before and after?")).toBeDefined();
			const prepared = tool.prepareNearbyRead(question)!;
			expect(prepared.arguments.audit).toEqual({
				mode: "activity",
				namespace: "shop",
				startTime: "2026-12-20T13:55:00Z",
				endTime: "2026-12-20T14:25:00Z",
				actors: ["alex@example.test"],
			});
			expect((await tool.execute(prepared.id, prepared.arguments)).isError).toBe(true);
			human = { text: question, timestamp: 2000 };
			branch.push(userEntry());
			const suggested = {
				mode: "activity",
				namespace: "shop",
				actors: ["other@example.test"],
				startTime: "2026-12-20T12:00:00Z",
				endTime: "2026-12-20T15:00:00Z",
			} as const;
			const audit = { ...suggested, actors: [...suggested.actors], outcome: "failed" as const };
			expect(
				(await tool.execute("wrong", { method: "POST", audit: { ...audit, namespace: "other" } })).isError,
			).toBe(true);
			expect(
				(await tool.execute("raw", { method: "POST", path: "/api/data/namespaces/shop/audit_logs" })).isError,
			).toBe(true);
			env.XCSH_API_TOKEN = "different-fixture-credential";
			expect((await tool.execute("credential", { method: "POST", audit })).isError).toBe(true);
			env.XCSH_API_TOKEN = "fixture-token";
			branch.splice(-1, 0, { type: "context_change" });
			expect((await tool.execute("changed", { method: "POST", audit })).isError).toBe(true);
			branch.splice(-2, 1);
			expect(bodies).toHaveLength(1);

			const nearby = await tool.execute(prepared.id, { method: "POST", audit });
			expect(nearby.details?.audit).toMatchObject({
				namespace: "shop",
				startTime: "2026-12-20T13:55:00Z",
				endTime: "2026-12-20T14:25:00Z",
				filters: { actors: ["alex@example.test"] },
			});
			expect(nearby.details?.audit?.filters?.outcome).toBeUndefined();
			expect(nearby.details?.nearbyAnchor).toBe(result.details?.audit?.changes[0]?.reference);
			expect(bodies[1]).toMatchObject({
				namespace: "shop",
				start_time: "2026-12-20T13:55:00Z",
				end_time: "2026-12-20T14:25:00Z",
			});
		} finally {
			fetcher.mockRestore();
		}
	});

	it("constructs and verifies the canonical audit record counts request", async () => {
		const session = mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" });
		const path = "/api/data/namespaces/demo/audit_logs/aggregation";
		const startTime = "2026-12-18T00:00:00Z";
		const endTime = "2026-12-19T00:00:00Z";
		const requests: unknown[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
			if (init?.method === "HEAD") return new Response();
			expect(new URL(String(url)).pathname).toBe(path);
			requests.push(JSON.parse(String(init?.body)));
			return Response.json({
				total_hits: "3",
				aggs: { by_user: { field_aggregation: { buckets: [{ key: "operator@example.test", doc_count: 3 }] } } },
			});
		}) as typeof fetch);
		try {
			const result = await new XcshApiTool(session).execute("user-records", {
				method: "POST",
				audit: { mode: "recordsByUser", namespace: "demo", startTime, endTime },
			});
			expect(requests).toEqual([
				{
					namespace: "demo",
					query: "{}",
					start_time: startTime,
					end_time: endTime,
					aggs: { by_user: { field_aggregation: { field: "USER", topk: 100 } } },
				},
			]);
			expect(result.details).toMatchObject({
				resolvedPath: path,
				status: 200,
				auditAggregation: {
					total_hits: "3",
					aggs: {
						by_user: { buckets: [{ key: "operator@example.test", count: "3" }], coverage: "complete" },
					},
				},
			});
		} finally {
			fetcher.mockRestore();
		}
	});

	it("rejects mixed or incomplete typed audit modes before dispatch", async () => {
		const session = mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" });
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ total_hits: 0, logs: [] }));
		try {
			const tool = new XcshApiTool(session);
			const window = { namespace: "demo", startTime: "2026-12-18T00:00:00Z", endTime: "2026-12-19T00:00:00Z" };
			const context = { kind: "http_loadbalancer", name: "shop" };
			const cases: NonNullable<Parameters<XcshApiTool["execute"]>[1]["audit"]>[] = [
				{ ...window, mode: "history", ...context, field: "port" },
				{ ...window, mode: "latest", ...context, actors: ["operator"] },
				{ ...window, mode: "latest", kind: context.kind },
				{ ...window, mode: "activity", ...context },
				{ ...window, mode: "recordsByUser", outcome: "successful" },
			];
			for (const audit of cases) {
				const result = await tool.execute("invalid-audit", { method: "POST", audit });
				expect(result.isError).toBe(true);
			}
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each([false, true])("scans scoped change history and reports coverage (capped=%s)", async capped => {
		process.env.XCSH_API_URL = "https://fixture.example.test";
		process.env.XCSH_API_TOKEN = "fixture-token";
		const object = {
			"metadata.object_type": "ves.io.schema.views.http_loadbalancer.Object",
			"metadata.object_namespace": "demo",
			"metadata.object_name": "shop",
		};
		const logs = [
			JSON.stringify({
				...object,
				"metadata.oper_name": "Replace",
				"metadata.oper_diff": '@@ -1 +1 @@\n-  "idle_timeout": 30,\n+  "idle_timeout": 45,',
				user: "operator@example.test",
				time: "2026-12-18T09:00:00Z",
			}),
			{ ...object, rpc: "ves.io.schema.views.http_loadbalancer.API.Replace", rsp_code: 200 },
			{ ...object, rpc: "ves.io.schema.views.http_loadbalancer.API.Get", method: "POST", rsp_code: 200 },
			{ ...object, "metadata.object_name": "other", rpc: "ves.io.schema.API.Replace" },
		];
		const auditFetch = async (url: string | URL | Request, init?: RequestInit) => {
			const path = new URL(String(url)).pathname;
			if (init?.method === "HEAD") return new Response();
			if (path.endsWith("/audit_logs")) {
				return Response.json({
					total_hits: capped ? 400 : logs.length,
					logs,
					scroll_id: capped ? "fixture-cursor" : "",
				});
			}
			expect(path).toEndWith("/audit_logs/scroll");
			const cursor = JSON.parse(String(init?.body)).scroll_id;
			return Response.json({
				total_hits: 400,
				logs: [{ ...object, rpc: "ves.io.schema.views.http_loadbalancer.API.Get", time: cursor }],
				scroll_id: "next",
			});
		};
		const fetcher = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(auditFetch, { preconnect: () => {} }),
		);
		try {
			const tool = new XcshApiTool(mockSession());
			const params = {
				method: "POST",
				audit: {
					namespace: "demo",
					kind: "http_loadbalancer",
					name: "shop",
					startTime: "2026-12-18T00:00:00Z",
					endTime: "2026-12-19T00:00:00Z",
				},
			} as const;
			for (const callId of ["changes", "follow-up"]) {
				const result = await tool.execute(callId, params);
				expect(result.details?.audit?.coverage).toBe(capped ? "partial" : "complete");
				expect(result.details?.audit?.pages).toHaveLength(capped ? 3 : 1);
				expect(result.details?.audit?.changes).toMatchObject([
					{
						actor: "operator@example.test",
						operation: "Replace",
						diff: "available",
						fields: [{ field: "idle_timeout", before: "30", after: "45" }],
					},
					{ operation: "Replace", status: "200", diff: "unavailable" },
				]);
			}
			expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(capped ? 6 : 2);
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each([
		["conflicting totals", "330", ["second row"]],
		["repeated evidence", "784", ["first row"]],
	] as const)("flags audit continuation with %s and preserves its scope", async (reason, count, rows) => {
		const path = "/api/data/namespaces/demo/audit_logs";
		const scope = {
			namespace: "demo",
			start_time: "2026-12-18T00:00:00Z",
			end_time: "2026-12-19T00:00:00Z",
			query: "{}",
			limit: 1,
			scroll: true,
		};
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
			if (init?.method === "HEAD") return new Response();
			const route = new URL(String(url)).pathname;
			expect(route === path || route === `${path}/scroll`).toBe(true);
			return route === path
				? Response.json({ total_hits: "784", logs: ["first row"], scroll_id: "private-fixture-cursor" })
				: Response.json({ total_hits: count, logs: rows });
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({ XCSH_API_URL: "https://fixture.example.test", XCSH_API_TOKEN: "fixture-token" }),
			);
			await tool.execute("initial", { method: "POST", path, payload: scope });
			const payload = { namespace: "demo", scroll_id: "private-fixture-cursor" };
			const mismatch = await tool.execute("mismatch", {
				method: "POST",
				path: "/api/data/namespaces/other/audit_logs/scroll",
				payload: { ...payload, namespace: "other" },
			});
			expect(mismatch.isError).toBe(true);
			const result = await tool.execute("next", { method: "POST", path: `${path}/scroll`, payload });
			const warning = JSON.stringify(result.details?.auditContinuation);
			expect(warning).toContain("partial");
			expect(warning).toContain("784");
			expect(warning).toContain(count);
			expect(warning).toContain(scope.start_time);
			expect(warning).not.toContain("private-fixture-cursor");
			expect(result.content.some(item => item.type === "text" && item.text.includes(reason))).toBe(true);
			expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
		} finally {
			fetcher.mockRestore();
		}
	});

	it("keeps Assistant query endpoints in the dedicated command without making network requests", async () => {
		process.env.XCSH_API_URL = "https://fixture.example.test";
		process.env.XCSH_API_TOKEN = "fixture-token";
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
		try {
			const tool = new XcshApiTool(mockSession());
			const query = "/api/gen-ai/namespaces/{namespace}/query";
			const attempts: Parameters<XcshApiTool["execute"]>[1][] = [
				{ method: "POST", path: query, params: { namespace: "example" } },
				{ method: "POST", path: "/api/gen-ai/namespaces/example/eval_query" },
				{ method: "POST", path: "/api/gen-ai/namespaces/example/query_feedback" },
				{ method: "POST", path: "/api/config/../gen-ai/namespaces/example/%71uery/?x=1" },
				{ method: "POST", path: String.raw`\api\gen-ai\namespaces\example\query` },
				{ method: "POST", path: "/api//gen-ai/namespaces/example/query" },
				{ method: "POST", path: "/api/{service}/namespaces/example/query", params: { service: "gen-ai" } },
				{ method: "GET", paths: ["/api/web/namespaces", query] },
			];
			for (const params of attempts) {
				const result = await tool.execute("reserved", params);
				expect(result.isError).toBe(true);
				expect(result.content.find(content => content.type === "text")?.text).toContain("/ai-assistant");
			}
			process.env.XCSH_API_URL = "https://fixture.example.test/api";
			const withBasePath = await tool.execute("base-path", {
				method: "POST",
				path: "/gen-ai/namespaces/example/query",
			});
			expect(withBasePath.isError).toBe(true);
			expect(withBasePath.content.find(content => content.type === "text")?.text).toContain("/ai-assistant");
			expect(fetcher).not.toHaveBeenCalled();
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each([
		[200, 0, "Tenant quota exhausted for healthcheck", 0],
		[200, 2, "F5 XC reported exhausted quota", 1],
		[403, 0, "F5 XC rate-limited the create", 1],
	] as const)(
		"checks canonical create once with usage HTTP %i and %i slots",
		async (status, maximum, verdict, posts) => {
			const requestPath = "/api/config/namespaces/demo/healthchecks";
			const calls: string[] = [];
			const fetcher = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async (url: string | URL | Request, init?: RequestInit) => {
						const request = new URL(String(url)).pathname;
						if (request === QUOTA_USAGE_PATH) {
							calls.push(`GET ${request}`);
							return Response.json(
								{ objects: { healthcheck: { usage: { current: 0 }, limit: { maximum } } } },
								{ status },
							);
						}
						calls.push(`${init?.method} ${request}`);
						if (init?.method === "GET") return Response.json({}, { status: 404 });
						return Response.json(
							{ code: 8, message: status === 200 ? "quota limit exceeded" : "slow down" },
							{ status: 429 },
						);
					},
					{ preconnect: () => {} },
				),
			);
			try {
				const tool = new XcshApiTool(
					mockSession({ XCSH_API_URL: "https://fixture.example.invalid", XCSH_API_TOKEN: "synthetic" }),
				);
				const result = await tool.execute("quota", {
					method: "POST",
					path: requestPath,
					payload: { metadata: { name: "fixture" } },
				});
				expect(result.isError).toBe(true);
				const display = result.content.find(item => item.type === "text")?.text;
				expect(display).toContain(verdict);
				if (status === 200) expect(display).not.toContain("rate-limited");
				expect(calls).toEqual([
					"HEAD /api/web/namespaces",
					`GET ${requestPath}/fixture`,
					`GET ${QUOTA_USAGE_PATH}`,
					...(posts ? [`POST ${requestPath}`] : []),
				]);
			} finally {
				fetcher.mockRestore();
			}
		},
	);

	it("rejects when XCSH_API_URL is missing", async () => {
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;
		try {
			const tool = new XcshApiTool(mockSession());
			const result = await tool.execute("call-1", {
				method: "GET",
				path: "/api/config/namespaces/default/http_loadbalancers",
			});
			expect(result.isError).toBe(true);
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			expect(text).toContain("XCSH_API_URL");
		} finally {
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("rejects when XCSH_API_TOKEN is missing", async () => {
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		delete process.env.XCSH_API_TOKEN;
		try {
			const tool = new XcshApiTool(mockSession());
			const result = await tool.execute("call-2", {
				method: "GET",
				path: "/api/config/namespaces/default/http_loadbalancers",
			});
			expect(result.isError).toBe(true);
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			expect(text).toContain("XCSH_API_TOKEN");
		} finally {
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("records the readable admitted scope for the API result card", async () => {
		const profileId = "12345678-1234-4234-9234-123456789abc";
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ items: [] }));
		try {
			const tool = new XcshApiTool(
				mockSession(
					{
						XCSH_CONTEXT_NAME: profileId,
						XCSH_API_URL: "https://operating.example.test",
						XCSH_API_TOKEN: "synthetic",
						XCSH_NAMESPACE: "active",
					},
					"context",
				),
			);
			const result = await tool.execute("scope-result", { method: "GET", path: "/api/web/namespaces" });
			expect(result.isError).toBeUndefined();
			expect(result.details).toMatchObject({ contextName: profileId, contextScope: "operating:active" });
			expect(result.content.find(content => content.type === "text")?.text).not.toContain(profileId);
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each(["mismatch", "missing URL", "missing token"] as const)(
		"rejects %s with a readable profile description and no requests",
		async reason => {
			const currentId = "12345678-1234-4234-9234-123456789abc";
			const requestedId = "87654321-4321-4321-a321-987654321abc";
			const env: Record<string, string> = { XCSH_CONTEXT_NAME: currentId, XCSH_NAMESPACE: "example" };
			if (reason !== "missing URL") env.XCSH_API_URL = "https://operating.example.test";
			if (reason !== "missing token") env.XCSH_API_TOKEN = "synthetic";
			const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ items: [] }));
			try {
				const tool = new XcshApiTool(mockSession(env, "context"));
				const result = await tool.execute("scope-error", {
					method: "GET",
					path: "/api/web/namespaces",
					...(reason === "mismatch" ? { contextName: requestedId } : {}),
				});
				const text = result.content.find(content => content.type === "text")?.text;
				expect(result.isError).toBe(true);
				expect(text).toContain(
					reason === "missing URL" ? "The active profile has no API URL" : "operating:example",
				);
				expect(text).not.toContain(currentId);
				expect(text).not.toContain(requestedId);
				expect(fetcher).not.toHaveBeenCalled();
			} finally {
				fetcher.mockRestore();
			}
		},
	);

	it("rejects a selected context with failed authentication before network I/O", async () => {
		const profileId = "12345678-1234-4234-9234-123456789abc";
		const bashEnv: Record<string, string> = {};
		let fetches = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			fetches++;
			return Response.json({ items: [] });
		}) as unknown as typeof fetch;
		try {
			const tool = new XcshApiTool({
				...mockSession(bashEnv, "context"),
				getContextService: async () => ({
					getStatus: () => ({
						activeContextName: profileId,
						credentialSource: "context",
						authStatus: "auth_error",
					}),
				}),
			} as any);
			Object.assign(bashEnv, {
				XCSH_API_URL: "https://target.example.test",
				XCSH_API_TOKEN: "invalid-test-token",
				XCSH_CONTEXT_NAME: profileId,
				XCSH_NAMESPACE: "default",
			});

			const result = await tool.execute("auth-failure", {
				contextName: profileId,
				method: "GET",
				path: "/api/web/namespaces",
			});

			expect(fetches).toBe(0);
			expect(result.isError).toBe(true);
			const text = result.content.find(content => content.type === "text")?.text;
			expect(text).toContain("Selected context is not connected");
			expect(text).toContain("target:default");
			expect(text).not.toContain(profileId);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("substitutes all path params via params map", async () => {
		let capturedUrl = "";
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any, init?: RequestInit) => {
			if (init?.method === "POST") capturedUrl = typeof input === "string" ? input : input.url;
			if (init?.method === "GET" && !capturedUrl) return Response.json({}, { status: 404 });
			return Response.json({ metadata: { name: "example-lb", namespace: "example-ns" } });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			await tool.execute("call-3", {
				method: "POST",
				path: "/api/config/namespaces/{namespace}/http_loadbalancers",
				params: { namespace: "example-ns" },
				payload: { metadata: { name: "example-lb" } },
			});
			expect(capturedUrl).toBe(
				"https://test.console.ves.volterra.io/api/config/namespaces/example-ns/http_loadbalancers",
			);
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("substitutes extra path params like vh_name", async () => {
		let capturedUrl = "";
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any, _init?: any) => {
			capturedUrl = typeof input === "string" ? input : input.url;
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			await tool.execute("call-4", {
				method: "GET",
				path: "/api/config/namespaces/{namespace}/virtual_hosts/{vh_name}/active_staged_signatures",
				params: { namespace: "default", vh_name: "example-vh" },
			});
			expect(capturedUrl).toBe(
				"https://test.console.ves.volterra.io/api/config/namespaces/default/virtual_hosts/example-vh/active_staged_signatures",
			);
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("sends body for DELETE when payload is provided", async () => {
		let capturedBody: string | null = null;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, init?: any) => {
			if (init?.method === "DELETE") capturedBody = init.body ?? null;
			if (init?.method === "GET" && capturedBody === null)
				return Response.json({ metadata: { name: "example-lb", namespace: "default" } });
			return new Response("{}", { status: init?.method === "GET" ? 404 : 200 });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			await tool.execute("call-5", {
				method: "DELETE",
				path: "/api/config/namespaces/{namespace}/http_loadbalancers/{name}",
				params: { namespace: "default", name: "example-lb" },
				payload: { fail_if_referred: true },
			});
			expect(capturedBody).not.toBeNull();
			expect(JSON.parse(capturedBody as unknown as string)).toEqual({ fail_if_referred: true });
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("returns compact JSON (not pretty-printed)", async () => {
		const originalFetch = globalThis.fetch;
		const compactJson = '{"metadata":{"name":"test"},"spec":{"timeout":30}}';
		globalThis.fetch = (async (_input: any, _init?: any) => {
			return new Response(compactJson, {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			const result = await tool.execute("call-6", {
				method: "GET",
				path: "/api/config/namespaces/default/healthchecks",
			});
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			expect(text).toContain(compactJson);
			expect(text).not.toContain("  ");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("appends a model-visible item count to list responses", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			return new Response(JSON.stringify({ items: [{ name: "one" }, { name: "two" }, { name: "three" }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			const result = await tool.execute("call-list-count", {
				method: "GET",
				path: "/api/web/namespaces",
			});
			const text = result.content.find(content => content.type === "text")?.text ?? "";
			expect(text).toEndWith("Item count: 3");
			expect(result.details?.itemCount).toBe(3);
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("includes X-Request-ID header and requestId in details", async () => {
		let capturedHeaders: Record<string, string> = {};
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, init?: any) => {
			capturedHeaders = init?.headers ?? {};
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			const result = await tool.execute("call-7", {
				method: "GET",
				path: "/api/config/namespaces/default/healthchecks",
			});
			expect(capturedHeaders["X-Request-ID"]).toBeDefined();
			expect(capturedHeaders["X-Request-ID"].length).toBeGreaterThan(0);
			const details = (result as any).details;
			expect(details?.requestId).toBe(capturedHeaders["X-Request-ID"]);
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("includes AbortSignal timeout on fetch", async () => {
		let capturedSignal: AbortSignal | undefined;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, init?: any) => {
			capturedSignal = init?.signal;
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			await tool.execute("call-8", {
				method: "GET",
				path: "/api/config/namespaces/default/healthchecks",
			});
			expect(capturedSignal).toBeDefined();
			expect(capturedSignal).toBeInstanceOf(AbortSignal);
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("auto-resolves {namespace} from bash.environment when not in params", async () => {
		let capturedUrl = "";
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any, init?: RequestInit) => {
			if (init?.method === "POST") capturedUrl = typeof input === "string" ? input : input.url;
			if (init?.method === "GET" && !capturedUrl) return Response.json({}, { status: 404 });
			return Response.json({ metadata: { name: "example-lb", namespace: "auto-ns" } });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession({ XCSH_NAMESPACE: "auto-ns" }));
			// Use a POST path so auto-expand does not intercept (auto-expand only fires for GET without payload)
			await tool.execute("call-9", {
				method: "POST",
				path: "/api/config/namespaces/{namespace}/http_loadbalancers",
				payload: { metadata: { name: "example-lb" } },
			});
			expect(capturedUrl).toContain("auto-ns");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("expands $XCSH_NAMESPACE in payload", async () => {
		let capturedBody: string | null = null;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, init?: any) => {
			if (init?.method === "POST") capturedBody = init.body ?? null;
			if (init?.method === "GET" && capturedBody === null) return Response.json({}, { status: 404 });
			return Response.json({ metadata: { name: "example-lb", namespace: "example-namespace" } });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession({ XCSH_NAMESPACE: "example-namespace" }));
			await tool.execute("call-10", {
				method: "POST",
				path: "/api/config/namespaces/example-namespace/http_loadbalancers",
				payload: { metadata: { name: "example-lb", namespace: "$XCSH_NAMESPACE" } },
			});
			expect(capturedBody).not.toBeNull();
			const parsed = JSON.parse(capturedBody as unknown as string);
			expect(parsed.metadata.namespace).toBe("example-namespace");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("includes resolvedPayload in details for POST with payload", async () => {
		let wrote = false;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, init?: any) => {
			if (init?.method === "POST") wrote = true;
			if (init?.method === "GET" && !wrote) return Response.json({}, { status: 404 });
			return Response.json({ metadata: { name: "test", namespace: "resolved-ns" } });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession({ XCSH_NAMESPACE: "resolved-ns" }));
			const result = await tool.execute("call-resolved", {
				method: "POST",
				path: "/api/config/namespaces/resolved-ns/healthchecks",
				payload: { metadata: { name: "test", namespace: "$XCSH_NAMESPACE" } },
			});
			const details = (result as any).details;
			expect(details?.resolvedPayload).toBeDefined();
			const parsed = JSON.parse(details.resolvedPayload);
			expect(parsed.metadata.namespace).toBe("resolved-ns");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("resolves credentials from bash.environment when process.env is empty", async () => {
		let capturedUrl = "";
		let capturedHeaders: Record<string, string> = {};
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: any, init?: any) => {
			capturedUrl = typeof input === "string" ? input : input.url;
			capturedHeaders = init?.headers ?? {};
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;
		try {
			const tool = new XcshApiTool(
				mockSession({
					XCSH_API_URL: "https://context.console.ves.volterra.io",
					XCSH_API_TOKEN: "context-token",
					XCSH_NAMESPACE: "context-ns",
				}),
			);
			await tool.execute("call-ctx", {
				method: "GET",
				path: "/api/config/namespaces/{namespace}/healthchecks",
			});
			expect(capturedUrl).toBe(
				"https://context.console.ves.volterra.io/api/config/namespaces/context-ns/healthchecks",
			);
			expect(capturedHeaders.Authorization).toBe("APIToken context-token");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("returns raw text when server declares JSON but body is unparseable", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, _init?: any) => {
			return new Response("not-valid-json", {
				status: 200,
				statusText: "OK",
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			const result = await tool.execute("call-json-fallback", {
				method: "GET",
				path: "/api/config/namespaces/default/healthchecks",
			});
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			// Should fall back to raw text, not throw into catch block
			expect(text).toContain("200 OK");
			expect(text).toContain("not-valid-json");
			// Should NOT be an error — HTTP 200 with unparseable body is still a success
			expect(result.isError).toBeUndefined();
			// Details should be preserved (requestId, status)
			const details = (result as any).details;
			expect(details?.status).toBe(200);
			expect(details?.requestId).toBeDefined();
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("accepts paths: ['*'] without path parameter (batch wildcard)", async () => {
		const originalFetch = globalThis.fetch;
		// Mock fetch to return quickly for all batch requests
		globalThis.fetch = (async (_input: any, _init?: any) => {
			return new Response(JSON.stringify({ items: [] }), { status: 200 });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession({ XCSH_NAMESPACE: "test-ns" }));
			const result = await tool.execute("call-wildcard", {
				method: "GET",
				paths: ["*"],
			} as any);
			// Must NOT be a "path is required" error — paths was provided
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			expect(text).not.toContain("`path` is required for single-resource");
			expect(text).not.toContain("Validation failed");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("returns clear error when neither path nor paths is provided", async () => {
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			const result = await tool.execute("call-no-path", {
				method: "GET",
			} as any);
			expect(result.isError).toBe(true);
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			expect(text).toContain("`path` is required for single-resource operations");
			expect(text).toContain('paths: ["*"]');
		} finally {
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("returns catalog error (not path-required error) when paths: ['*'] resolves empty", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, _init?: any) => {
			return new Response(JSON.stringify({ items: [] }), { status: 200 });
		}) as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession({ XCSH_NAMESPACE: "test-ns" }));
			// Simulate empty catalog by passing explicit empty paths array (not wildcard)
			// and verify the distinction: explicit empty list falls through, wildcard returns specific error
			const result = await tool.execute("call-explicit-paths", {
				method: "GET",
				paths: ["*"],
			} as any);
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			// Either succeeds (catalog loaded) or gives catalog-specific error
			// Must NOT say "path is required" since paths was provided
			expect(text).not.toContain("`path` is required for single-resource");
			if (result.isError) {
				// If it failed, it should be a catalog error not a path error
				expect(text).toContain("API catalog");
			}
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("includes requestId in network error details", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: any, _init?: any) => {
			throw new TypeError("Failed to fetch");
		}) as unknown as typeof fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		process.env.XCSH_API_URL = "https://test.console.ves.volterra.io";
		process.env.XCSH_API_TOKEN = "test-token";
		try {
			const tool = new XcshApiTool(mockSession());
			const result = await tool.execute("call-net-err", {
				method: "GET",
				path: "/api/config/namespaces/default/healthchecks",
			});
			expect(result.isError).toBe(true);
			const text = result.content.find(c => c.type === "text")?.text ?? "";
			expect(text).toContain("Failed to fetch");
			// requestId should be present in details even on network error
			const details = (result as any).details;
			expect(details).toBeDefined();
			expect(details?.requestId).toBeDefined();
			expect(details?.status).toBe(0);
			expect(details?.method).toBe("GET");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("keeps a fresh HTTP/TCP inventory to its two requested collection reads", async () => {
		process.env.XCSH_API_URL = "https://fixture.example.test";
		process.env.XCSH_API_TOKEN = "fixture-token";
		process.env.XCSH_NAMESPACE = "demo";
		const paths = ["/api/config/namespaces/demo/http_loadbalancers", "/api/config/namespaces/demo/tcp_loadbalancers"];
		const mockFetch = async (url: string | URL | Request) =>
			new URL(String(url)).pathname === paths[0]
				? Response.json({ items: [{ name: "shop", namespace: "demo" }] })
				: new Response(null, { status: 403 });
		const fetcher = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mockFetch, { preconnect: () => {} }));
		try {
			const result = await new XcshApiTool(mockSession(), cacheDir).execute("inventory", {
				method: "GET",
				paths,
				fresh: true,
			});
			expect(result.content.find(item => item.type === "text")?.text).toContain("- shop");
			expect(result.details?.batchOutcomes?.map(row => row.status)).toEqual([200, 403]);
			expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(paths);
		} finally {
			fetcher.mockRestore();
		}
	});

	it("classifies mixed-scope core and secondary resources for an explicit concrete namespace", async () => {
		const originalFetch = globalThis.fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		const scopeName = `scope-explicit-${crypto.randomUUID()}`;
		process.env.XCSH_API_URL = "https://scope-explicit.example.test";
		process.env.XCSH_API_TOKEN = `scope-token-${crypto.randomUUID()}`;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "HEAD") return new Response(null, { status: 200 });
			const pathname = new URL(String(input)).pathname;
			if (pathname.endsWith("/http_loadbalancers")) {
				return Response.json({
					items: [
						{ name: "member-lb", namespace: scopeName },
						{ name: "external-lb", metadata: { namespace: "shared" } },
						{ name: "missing-lb" },
						{ name: "conflict-lb", namespace: scopeName, metadata: { namespace: "system" } },
					],
				});
			}
			if (pathname.endsWith("/api_definitions")) {
				return Response.json({
					items: [
						{ name: "member-api", metadata: { namespace: scopeName } },
						{ name: "external-api", namespace: "shared" },
						{ name: "unknown-api" },
					],
				});
			}
			return Response.json({ spec: { domains: ["member.example.test"] } });
		}) as typeof fetch;
		try {
			const tool = new XcshApiTool(mockSession({ XCSH_NAMESPACE: "wrong-default" }));
			const result = await tool.execute("mixed-explicit", {
				method: "GET",
				paths: [
					"/api/config/namespaces/{namespace}/http_loadbalancers",
					"/api/config/namespaces/{namespace}/api_definitions",
				],
				params: { namespace: scopeName },
			});
			const text = result.content.find(content => content.type === "text")?.text ?? "";
			const details = result.details!;

			expect(text).toContain("member-lb");
			expect(text).not.toContain("external-lb");
			expect(text).not.toContain("missing-lb");
			expect(text).not.toContain("conflict-lb");
			expect(text).toContain("other types with 1 items: api definitions");
			expect(text).toContain("External-visible results (not namespace members)");
			expect(text).toContain("from shared: 1");
			expect(text).toContain("Unknown-scope results (not counted as namespace members)");
			expect(text).toContain("conflicting namespace metadata: 1");
			expect(text).not.toContain("valid references for mutations");
			expect(details.batchTotalItems).toBe(2);
			expect(details.batchExternalVisibleItems).toBe(2);
			expect(details.batchUnknownScopeItems).toBe(3);
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("uses the context-default concrete namespace and preserves literal wildcard routing", async () => {
		const originalFetch = globalThis.fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;
		const scopeName = `scope-default-${crypto.randomUUID()}`;
		const seenPaths: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "HEAD") return new Response(null, { status: 200 });
			const pathname = new URL(String(input)).pathname;
			seenPaths.push(pathname);
			if (pathname === "/api/web/namespaces") return Response.json({ items: [{ name: scopeName }] });
			return Response.json({ items: [{ name: "member", namespace: scopeName }] });
		}) as typeof fetch;
		try {
			const session = mockSession({
				XCSH_API_URL: "https://scope-default.example.test",
				XCSH_API_TOKEN: `default-token-${crypto.randomUUID()}`,
				XCSH_NAMESPACE: scopeName,
				XCSH_CONTEXT_NAME: `context-${crypto.randomUUID()}`,
			});
			const concrete = await new XcshApiTool(session, cacheDir).execute("context-default", {
				method: "GET",
				paths: ["/api/config/namespaces/{namespace}/api_definitions"],
			});
			expect(concrete.details?.batchTotalItems).toBe(1);
			expect(seenPaths).toContain(`/api/config/namespaces/${scopeName}/api_definitions`);

			seenPaths.length = 0;
			const tenantWide = await new XcshApiTool(session, cacheDir).execute("tenant-wide", {
				method: "GET",
				paths: ["/api/config/namespaces/{namespace}/api_definitions"],
				params: { namespace: "*" },
			});
			expect(seenPaths[0]).toBe("/api/web/namespaces");
			expect(tenantWide.details?.batchTotalItems).toBe(1);
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});

	it("uses a process-environment namespace for wildcard membership classification", async () => {
		const originalFetch = globalThis.fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		const originalNamespace = process.env.XCSH_NAMESPACE;
		const scopeName = `scope-process-${crypto.randomUUID()}`;
		process.env.XCSH_API_URL = "https://scope-process.example.test";
		process.env.XCSH_API_TOKEN = `process-token-${crypto.randomUUID()}`;
		process.env.XCSH_NAMESPACE = scopeName;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "HEAD") return new Response(null, { status: 200 });
			return Response.json({ items: [{ name: "process-member", namespace: scopeName }] });
		}) as typeof fetch;
		try {
			const result = await new XcshApiTool(mockSession({ XCSH_NAMESPACE: "context-must-lose" }), cacheDir).execute(
				"process-default",
				{
					method: "GET",
					paths: ["/api/config/namespaces/{namespace}/http_loadbalancers"],
				},
			);
			expect(result.details?.batchTotalItems).toBe(1);
			expect(result.content.find(content => content.type === "text")?.text).toContain("process-member");
		} finally {
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
			if (originalNamespace) process.env.XCSH_NAMESPACE = originalNamespace;
			else delete process.env.XCSH_NAMESPACE;
		}
	});

	it("isolates wildcard cache identities without exposing raw identity material in filenames", async () => {
		const originalFetch = globalThis.fetch;
		const originalUrl = process.env.XCSH_API_URL;
		const originalToken = process.env.XCSH_API_TOKEN;
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;
		const marker = crypto.randomUUID();
		const scopeName = `namespace-${marker}`;
		const token = `credential-${marker}`;
		const contextName = `context-${marker}`;
		const apiBase = `https://tenant-${marker}.example.test`;
		const pathOne = "/api/config/namespaces/{namespace}/api_definitions";
		const pathTwo = "/api/config/namespaces/{namespace}/api_discoverys";
		let collectionFetches = 0;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "HEAD") return new Response(null, { status: 200 });
			collectionFetches++;
			return Response.json({ items: [{ name: `member-${collectionFetches}`, namespace: scopeName }] });
		}) as typeof fetch;
		const before = new Set(await fs.readdir(cacheDir).catch(() => []));
		let created: string[] = [];
		const run = async (overrides: Record<string, string>, paths: string[] = [pathOne]) => {
			const env = {
				XCSH_API_URL: apiBase,
				XCSH_API_TOKEN: token,
				XCSH_NAMESPACE: scopeName,
				XCSH_CONTEXT_NAME: contextName,
				...overrides,
			};
			return new XcshApiTool(mockSession(env), cacheDir).execute("cache-isolation", { method: "GET", paths });
		};
		try {
			await run({});
			expect(collectionFetches).toBe(1);
			await run({});
			expect(collectionFetches).toBe(1);
			await run({ XCSH_API_URL: `${apiBase}/alternate` });
			await run({ XCSH_CONTEXT_NAME: `${contextName}-alternate` });
			await run({ XCSH_API_TOKEN: `${token}-alternate` });
			await run({ XCSH_NAMESPACE: `${scopeName}-alternate` });
			await run({}, [pathOne, pathTwo]);
			expect(collectionFetches).toBe(7);

			const after = await fs.readdir(cacheDir);
			created = after.filter(name => !before.has(name));
			expect(created.length).toBe(6);
			for (const fileName of created) {
				expect(fileName).toMatch(/^v5-[a-f0-9]{64}\.json$/);
				expect(fileName).not.toContain(marker);
				expect(fileName).not.toContain("api_definitions");
			}
			const mode = (await fs.stat(cacheDir)).mode & 0o777;
			expect(mode).toBe(0o700);
		} finally {
			await Promise.all(created.map(fileName => fs.rm(path.join(cacheDir, fileName), { force: true })));
			globalThis.fetch = originalFetch;
			if (originalUrl) process.env.XCSH_API_URL = originalUrl;
			else delete process.env.XCSH_API_URL;
			if (originalToken) process.env.XCSH_API_TOKEN = originalToken;
			else delete process.env.XCSH_API_TOKEN;
		}
	});
});

describe("XC API HTTPS automatic certificate provisioning", () => {
	const namespace = `cert-fixture-${crypto.randomUUID()}`;
	const collection = `/api/config/namespaces/${namespace}/http_loadbalancers`;
	const named = `${collection}/cert-lb`;
	const metadata = { name: "cert-lb", namespace };
	const spec = {
		domains: ["cert.example.test"],
		https_auto_cert: { tls_config: { default_security: {} }, no_mtls: {}, default_header: {} },
		do_not_advertise: {},
	};

	it.each(["verified", "duplicate", "quota", "rejected", "unverified", "accepted"] as const)(
		"keeps certificate reporting separate from a %s create",
		async scenario => {
			const requests: string[] = [];
			let written = false;
			const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
				const method = init?.method;
				const route = new URL(String(input)).pathname;
				if (method === "HEAD") return Response.json({});
				requests.push(`${method} ${route}`);
				if (route === QUOTA_USAGE_PATH)
					return Response.json({
						objects: {
							http_loadbalancer: { usage: { current: scenario === "quota" ? 5 : 0 }, limit: { maximum: 5 } },
						},
					});
				if (method === "POST") {
					written = true;
					if (scenario === "accepted") return new Response(null, { status: 202, headers: { Location: named } });
					if (scenario === "rejected") return Response.json({ code: 3 }, { status: 400 });
					return Response.json({});
				}
				if (!written && scenario !== "duplicate") return Response.json({ code: 5 }, { status: 404 });
				if (scenario === "unverified") return Response.json({}, { status: 403 });
				return Response.json({
					metadata,
					system_metadata: { uid: "lb-uid" },
					spec: { ...spec, cert_state: "AutoCertStarted" },
				});
			}) as typeof fetch);
			try {
				const tool = new XcshApiTool(
					mockSession({ XCSH_API_URL: "https://fixture.example.invalid", XCSH_API_TOKEN: "synthetic" }),
				);
				const result = await tool.execute("create", {
					method: "POST",
					path: collection,
					payload: { metadata, spec },
				});
				const wire = [`GET ${named}`];
				if (scenario !== "duplicate") wire.push(`GET ${QUOTA_USAGE_PATH}`);
				if (scenario !== "duplicate" && scenario !== "quota") wire.push(`POST ${collection}`);
				if (scenario === "verified" || scenario === "unverified") wire.push(`GET ${named}`);
				expect(requests).toEqual(wire);
				expect(result.details?.mutationOutcome?.outcome).toBe(
					(
						{
							verified: "verified",
							duplicate: "unchanged",
							quota: "blocked",
							rejected: "rejected",
							unverified: "unverified",
							accepted: "pending",
						} as const
					)[scenario],
				);
				if (scenario === "verified" || scenario === "duplicate") {
					expect(result.isError).toBeUndefined();
					expect(result.details?.certificateProvisioning).toMatchObject({
						status: "pending",
						observations: [{ field: "spec.cert_state", value: "AutoCertStarted" }],
						uid: "lb-uid",
						recheck: { method: "GET", path: named, expectedCertificateUid: "lb-uid", afterSeconds: 60 },
					});
					expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Certificate pending") });
					if (scenario === "verified")
						expect(result.details?.certificateProvisioning?.handoff).toMatchObject({
							id: expect.any(String),
							namespace,
							name: "cert-lb",
							uid: "lb-uid",
							domains: spec.domains,
						});
					else expect(result.details?.certificateProvisioning?.handoff).toBeUndefined();
				} else {
					expect(result.isError).toBe(true);
					expect(result.details?.certificateProvisioning).toBeUndefined();
				}
			} finally {
				fetcher.mockRestore();
				await fs.rm(path.join(os.tmpdir(), `xcsh-batch-${namespace}.json`), { force: true });
			}
		},
	);

	it.each([
		[{ spec: { ...spec, cert_state: "CertificateValid" } }, "lb-uid", "valid", "spec.cert_state"],
		[
			{
				get_spec: {
					auto_cert_info: {
						auto_cert_state: "DnsDomainVerification",
						dns_records: [
							{ type: "CNAME", name: "_acme-challenge.cert.example.test", value: "challenge.example.test" },
						],
					},
				},
			},
			"lb-uid",
			"attention",
			"get_spec.auto_cert_info.auto_cert_state",
		],
		[
			{ auto_cert_info: { auto_cert_state: "AutoCertDomainRateLimited" } },
			"lb-uid",
			"attention",
			"auto_cert_info.auto_cert_state",
		],
		[{ spec: { ...spec, cert_state: "AutoCertError" } }, "lb-uid", "attention", "spec.cert_state"],
		[{ spec }, "lb-uid", "unknown", undefined],
		[
			{ spec: { ...spec, cert_state: "CertificateValid", auto_cert_info: { auto_cert_state: "AutoCertStarted" } } },
			"lb-uid",
			"unknown",
			"spec.cert_state",
		],
		[{ spec: { ...spec, cert_state: "CertificateValid" } }, "changed-uid", "unknown", undefined],
	] as const)("reads the exact named load balancer for %j", async (body, uid, status, field) => {
		const requests: string[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
			if (init?.method === "HEAD") return Response.json({});
			requests.push(`${init?.method} ${new URL(String(input)).pathname}`);
			return Response.json({ ...body, metadata, system_metadata: { uid } });
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({ XCSH_API_URL: "https://fixture.example.invalid", XCSH_API_TOKEN: "synthetic" }),
			);
			const result = await tool.execute("recheck", { method: "GET", path: named, expectedCertificateUid: "lb-uid" });
			expect(requests).toEqual([`GET ${named}`]);
			expect(result.isError).toBeUndefined();
			const certificate = result.details?.certificateProvisioning;
			expect(certificate).toMatchObject({ status, uid });
			expect(certificate?.observations[0]?.field).toBe(field);
			if (uid !== "lb-uid") {
				expect(certificate?.reason).toContain("different resource UID");
				expect(certificate?.recheck.expectedCertificateUid).toBe("lb-uid");
			}
			if ("get_spec" in body) {
				expect(certificate?.recheck.guidance).toContain("authoritative DNS");
				expect(certificate?.dnsRecords).toEqual([...body.get_spec.auto_cert_info.dns_records]);
			}
		} finally {
			fetcher.mockRestore();
		}
	});
});

describe("XC API configuration readback", () => {
	const collection = "/api/config/namespaces/fixture-ns/healthchecks";
	const resource = `${collection}/fixture`;
	const metadata = { name: "fixture", namespace: "fixture-ns" };
	const spec = { http_health_check: { path: "/ready", use_origin_server_name: {} }, interval: 15 };
	const matching = () => Response.json({ metadata, spec: { ...spec, timeout: 3 }, system_metadata: { uid: "uid" } });
	const missing = () => Response.json({ code: 5, message: "fixture does not exist" }, { status: 404 });
	const stale = () =>
		Response.json({
			metadata,
			spec: { ...spec, http_health_check: { path: "/old" } },
			system_metadata: { uid: "uid" },
		});
	const forbidden = () => Response.json({ message: "no access" }, { status: 403 });

	it.each([
		"duplicate",
		"last-slot",
		"encoded-payload",
		"exhausted",
		"conflict",
		"unverified",
		"disconnected",
		"lost-unverified",
	] as const)("reports create disposition and exact request sequence for %s", async scenario => {
		const calls: string[] = [];
		let sent = false;
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (init?.method === "HEAD") return Response.json({});
			calls.push(`${init?.method} ${path}`);
			if (path === QUOTA_USAGE_PATH)
				return Response.json({
					objects: {
						healthcheck: { usage: { current: scenario === "exhausted" ? 5 : 4 }, limit: { maximum: 5 } },
					},
				});
			if (init?.method === "POST") {
				expect(JSON.parse(String(init.body))).toEqual({ metadata, spec });
				sent = true;
				if (scenario === "disconnected" || scenario === "lost-unverified") throw new Error("Disconnected");
				if (scenario === "conflict") return Response.json({ code: 6 }, { status: 409 });
				return new Response(null, { status: 201 });
			}
			if (scenario === "duplicate") return matching();
			return !sent
				? missing()
				: scenario === "unverified" || scenario === "lost-unverified"
					? forbidden()
					: matching();
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({ XCSH_API_URL: "https://fixture.example.invalid", XCSH_API_TOKEN: "synthetic" }),
			);
			const result = await tool.execute("create", {
				method: "POST",
				path: collection,
				payload: scenario === "encoded-payload" ? JSON.stringify({ metadata, spec }) : { metadata, spec },
			});
			const outcome = (
				{
					duplicate: "duplicate",
					"last-slot": "created",
					"encoded-payload": "created",
					exhausted: "blocked",
					conflict: "duplicate",
					unverified: "unverified",
					disconnected: "created",
					"lost-unverified": "unverified",
				} as const
			)[scenario];
			expect(result.details?.createOutcome?.outcome).toBe(outcome);
			expect(Boolean(result.isError)).toBe(outcome !== "duplicate" && outcome !== "created");
			const wire = [`GET ${resource}`];
			if (scenario !== "duplicate") wire.push(`GET ${QUOTA_USAGE_PATH}`);
			if (scenario !== "duplicate" && scenario !== "exhausted") wire.push(`POST ${collection}`);
			if (sent) wire.push(`GET ${resource}`);
			expect(calls).toEqual(wire);
			if (scenario === "last-slot")
				expect(result.details?.createOutcome?.warnings).toEqual([expect.stringContaining("projected remaining 0")]);
			if (outcome === "unverified")
				expect(result.content[0]).toMatchObject({
					text: expect.stringContaining("Inspect the named resource before retrying"),
				});
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each([
		{ method: "POST", before: matching, outcome: "present", status: 200, error: false, message: "already exists" },
		{ method: "PUT", before: missing, outcome: "absent", status: 404, error: true, message: "does not exist" },
		{ method: "DELETE", before: missing, outcome: "absent", status: 404, error: false, message: "Already absent" },
		{ method: "DELETE", before: forbidden, outcome: "unavailable", status: 403, error: true, message: "No write" },
		{
			method: "DELETE",
			before: () => Response.json({ metadata: { ...metadata, namespace: "another" } }),
			outcome: "unavailable",
			status: 200,
			error: true,
			message: "No write",
		},
	] as const)("handles the $method precondition without a write ($message)", async test => {
		const calls: string[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
			const requested = new URL(String(input)).pathname;
			if (init?.method === "HEAD" || requested === QUOTA_USAGE_PATH) return Response.json({});
			calls.push(`${init?.method} ${requested}`);
			return init?.method === "GET" ? test.before() : new Response(null, { status: 204 });
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({ XCSH_API_URL: "https://fixture.example.invalid", XCSH_API_TOKEN: "preflight-fixture-token" }),
			);
			const result = await tool.execute("preflight", {
				method: test.method,
				path: test.method === "POST" ? collection : resource,
				payload: test.method === "DELETE" ? undefined : { metadata, spec },
			});
			expect(calls).toEqual([`GET ${resource}`]);
			expect(Boolean(result.isError)).toBe(test.error);
			expect(result.details?.mutationPreflight).toMatchObject({ outcome: test.outcome, status: test.status });
			expect(result.details?.writeAttempted).toBe(false);
			expect(result.details?.mutationReadback).toBeUndefined();
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining(test.message) });
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each([
		{ method: "POST", reads: [matching], outcome: "verified", status: 200 },
		{ method: "PUT", reads: [stale, matching], outcome: "verified", status: 200 },
		{ method: "PUT", reads: [stale], outcome: "mismatch", status: 200, reason: "spec.http_health_check.path" },
		{
			method: "PUT",
			reads: [() => Response.json({ metadata: { ...metadata, name: "other" }, spec })],
			outcome: "mismatch",
			status: 200,
			reason: "name or namespace",
		},
		{ method: "DELETE", reads: [matching, missing], outcome: "verified", status: 404 },
		{ method: "DELETE", reads: [matching], outcome: "mismatch", status: 200, reason: "still present" },
		{ method: "DELETE", reads: [forbidden], outcome: "unavailable", status: 403, reason: "HTTP 403" },
		{
			method: "DELETE",
			reads: [() => new Response("<html>gateway</html>")],
			outcome: "unavailable",
			status: 200,
			reason: "usable resource identity",
		},
		{ method: "PUT", reads: [() => new Response(null, { status: 503 }), matching], outcome: "verified", status: 200 },
	] as const)(
		"verifies $method within one call ($outcome, read HTTP $status)",
		async test => {
			let readCount = 0;
			let wrote = false;
			const calls: string[] = [];
			const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
				const url = new URL(String(input));
				if (init?.method === "HEAD" || url.pathname === QUOTA_USAGE_PATH) return Response.json({});
				calls.push(`${init?.method} ${url.pathname}${url.search}`);
				if (init?.method === "GET") {
					expect(url.origin).toBe("https://fixture.example.invalid");
					expect(new Headers(init.headers).get("authorization")).toBe("APIToken readback-fixture-token");
					expect(init.body).toBeUndefined();
					if (!wrote) return test.method === "POST" ? missing() : matching();
					return test.reads[Math.min(readCount++, test.reads.length - 1)]!();
				}
				wrote = true;
				return new Response(null, { status: 204 });
			}) as typeof fetch);
			try {
				const tool = new XcshApiTool(
					mockSession({
						XCSH_API_URL: "https://fixture.example.invalid",
						XCSH_API_TOKEN: "readback-fixture-token",
						XCSH_NAMESPACE: "other-ns",
					}),
				);
				const path = test.method === "POST" ? collection : resource;
				const result = await tool.execute("mutation", {
					method: test.method,
					path: `${path}?write_option=1`,
					payload: test.method === "DELETE" ? undefined : { metadata, spec },
				});
				const attempts =
					"reason" in test && (test.reason?.includes("still present") || test.reason?.includes(".path"))
						? 5
						: test.reads.length;
				expect(calls).toEqual([
					`GET ${resource}`,
					`${test.method} ${path}?write_option=1`,
					...Array(attempts).fill(`GET ${resource}`),
				]);
				expect(result.content).toHaveLength(1);
				expect(result.details?.status).toBe(204);
				expect(result.details?.scope?.namespaces).toEqual(["fixture-ns"]);
				expect(result.details?.mutationPreflight).toMatchObject(
					test.method === "POST" ? { outcome: "absent", status: 404 } : { outcome: "present", status: 200 },
				);
				expect(result.details?.mutationReadback).toMatchObject({
					outcome: test.outcome,
					attempts,
					status: test.status,
				});
				if ("reason" in test && test.reason) {
					expect(result.isError).toBe(true);
					expect(result.details?.mutationReadback?.reason).toContain(test.reason);
					expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Inspect the named resource") });
				} else {
					expect(result.isError).toBeUndefined();
					expect(result.content[0]).toMatchObject({ text: expect.stringContaining("verified by readback") });
				}
			} finally {
				fetcher.mockRestore();
			}
		},
		10_000,
	);

	it.each([false, true])("verifies a partial PUT with encoded payload: %s", async encoded => {
		const original = {
			metadata,
			spec: { ...spec, timeout: 3, healthy_threshold: 2 },
			system_metadata: { uid: "uid" },
			resource_version: "revision-1",
		};
		const calls: string[] = [];
		let updated: typeof original | undefined;
		let transmittedVersion: unknown;
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
			if (init?.method === "HEAD") return new Response();
			const method = init?.method ?? "GET";
			calls.push(method);
			expect(new URL(String(input)).pathname).toBe(resource);
			if (method === "PUT") {
				const payload = JSON.parse(String(init?.body));
				transmittedVersion = payload.resource_version;
				updated = { ...payload, resource_version: "revision-2", system_metadata: original.system_metadata };
				return Response.json({});
			}
			expect(new Headers(init?.headers).get("cache-control")).toBe("no-cache");
			return Response.json(updated ?? original);
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({
					XCSH_API_URL: "https://fixture.example.invalid",
					XCSH_API_TOKEN: "merge-fixture-token",
				}),
			);
			const payload = { spec: { interval: 23, http_health_check: { path: "/healthz" } } };
			const result = await tool.execute("merge", {
				method: "PUT",
				path: resource,
				mergeUpdate: true,
				payload: encoded ? JSON.stringify(payload) : payload,
			});
			expect(result.details?.mutationOutcome).toMatchObject({ outcome: "verified", dispatch: { status: 200 } });
			expect(calls).toEqual(["GET", "PUT", "GET"]);
			expect(transmittedVersion).toBe("revision-1");
			expect(updated?.spec).toEqual({
				...original.spec,
				interval: 23,
				http_health_check: { path: "/healthz", use_origin_server_name: {} },
			});
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each([{}, '{"spec":{"text":"literal"}}'])("preserves generic write payload %p", async payload => {
		const calls: string[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (_input, init) => {
			if (init?.method !== "HEAD") {
				calls.push(init?.method ?? "GET");
				expect(JSON.parse(String(init?.body))).toEqual(payload);
			}
			return Response.json({ ok: true });
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({
					XCSH_API_URL: "https://fixture.example.invalid",
					XCSH_API_TOKEN: "fixture-token",
				}),
			);
			const result = await tool.execute("generic", {
				method: "POST",
				path: "/api/config/namespaces/fixture-ns/fixture_action",
				payload,
			});
			expect(calls).toEqual(["POST"]);
			expect(result.details?.mutationOutcome).toMatchObject({
				outcome: "unavailable",
				dispatch: { status: 200 },
			});
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Verification unavailable") });
			expect(result.isError).toBeUndefined();
		} finally {
			fetcher.mockRestore();
		}
	});

	it("preserves rejected DELETE and standalone GET errors", async () => {
		const calls: string[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (_input, init) => {
			if (init?.method !== "HEAD") calls.push(init?.method ?? "GET");
			if (init?.method === "GET" && calls.length === 1) return matching();
			return missing();
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({
					XCSH_API_URL: "https://fixture.example.invalid",
					XCSH_API_TOKEN: "readback-fixture-token",
				}),
			);
			for (const method of ["DELETE", "GET"] as const) {
				const result = await tool.execute("missing", { method, path: resource, expandDiscovery: false });
				expect(result.isError).toBe(true);
				expect(result.details?.status).toBe(404);
				expect(result.details?.mutationReadback).toBeUndefined();
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining("fixture does not exist") });
			}
			expect(calls).toEqual(["GET", "DELETE", "GET"]);
		} finally {
			fetcher.mockRestore();
		}
	});

	it("preserves the accepted status when cancellation interrupts readback", async () => {
		const controller = new AbortController();
		const calls: string[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (_input, init) => {
			if (init?.method === "HEAD") return new Response();
			calls.push(init?.method ?? "GET");
			if (init?.method === "GET") {
				if (calls.length === 1) return matching();
				controller.abort();
				init.signal?.throwIfAborted();
			}
			return new Response(null, { status: 200 });
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({
					XCSH_API_URL: "https://fixture.example.invalid",
					XCSH_API_TOKEN: "readback-fixture-token",
				}),
			);
			const result = await tool.execute("cancel", { method: "DELETE", path: resource }, controller.signal);
			expect(result.isError).toBe(true);
			expect(result.details?.status).toBe(200);
			expect(result.details?.mutationReadback).toEqual({
				outcome: "unavailable",
				attempts: 1,
				reason: "Readback was cancelled.",
				status: undefined,
			});
			expect(calls).toEqual(["GET", "DELETE", "GET"]);
		} finally {
			fetcher.mockRestore();
		}
	});
});

describe("XC API query outcomes", () => {
	it.each([
		["/api/data/namespaces/demo/graph/service", false],
		["/api/data/namespaces/system/graph/all_ns_service", true],
		["/api/data/namespaces/system/billing/usage_summary", true],
		["/api/data/namespaces/system/billing/usage_details", true],
		["/api/config/namespaces/system/all_application_inventory", true],
	] as const)("handles documented read POST %s", async (path, tenantWide) => {
		const requests: string[] = [];
		const fetcher = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
			if (init?.method !== "HEAD") requests.push(`${init?.method} ${new URL(String(url)).pathname}`);
			return Response.json({ nodes: [] });
		}) as typeof fetch);
		try {
			const tool = new XcshApiTool(
				mockSession({
					XCSH_API_URL: "https://fixture.example.test",
					XCSH_API_TOKEN: "fixture-token",
				}),
			);
			const query = await tool.execute("query", { method: "POST", path, payload: { limit: 3 } });
			expect(requests).toEqual([`POST ${path}`]);
			expect(query.details?.scope?.tenantWide).toBe(tenantWide);
			expect(query.details?.scope?.namespaces).toEqual(tenantWide ? [] : ["demo"]);
			expect(query.details?.mutationVerb).toBeUndefined();
			expect(query.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Query completed") });
		} finally {
			fetcher.mockRestore();
		}
	});

	it.each(["app_security/events", "audit_logs", "audit_logs/aggregation", "audit_logs/scroll"])(
		"treats the %s POST as a read and preserves genuine creates",
		async route => {
			const originalFetch = globalThis.fetch;
			const requests: string[] = [];
			let created = false;
			globalThis.fetch = (async (input, init) => {
				const path = new URL(String(input)).pathname;
				if (init?.method !== "HEAD") requests.push(path);
				if (init?.method === "POST" && path.endsWith("/origin_pools")) created = true;
				if (init?.method === "GET" && path.endsWith("/origin_pools/pool"))
					return created
						? Response.json({ metadata: { name: "pool", namespace: "demo" } })
						: Response.json({}, { status: 404 });
				if (path.endsWith("/audit_logs") && route === "audit_logs/scroll")
					return Response.json({ logs: [], total_hits: "2", scroll_id: "private-fixture-cursor" });
				return Response.json(init?.body ? { events: [], total_hits: "0" } : {});
			}) as typeof fetch;
			try {
				const tool = new XcshApiTool(
					mockSession({
						XCSH_API_URL: "https://fixture.example.test",
						XCSH_API_TOKEN: "fixture-token",
						XCSH_NAMESPACE: "other-namespace",
					}),
				);
				if (route === "audit_logs/scroll") {
					await tool.execute("seed", {
						method: "POST",
						path: "/api/data/namespaces/demo/audit_logs",
						payload: { namespace: "demo", start_time: "2026-12-18T00:00:00Z", end_time: "2026-12-19T00:00:00Z" },
					});
					requests.length = 0;
				}

				const query = await tool.execute("query", {
					method: "POST",
					path: `/api/data/namespaces/{namespace}/${route}?test=1`,
					params: { namespace: "demo" },
					payload:
						route === "audit_logs/scroll"
							? {
									continue: true,
									start_time: "2026-12-18T00:00:00Z",
									end_time: "2026-12-19T00:00:00Z",
								}
							: { limit: 3 },
				});
				expect(requests).toEqual([`/api/data/namespaces/demo/${route}`]);
				expect(query.details?.scope?.namespaces).toEqual(["demo"]);
				expect(query.details?.mutationVerb).toBeUndefined();
				expect(query.details?.mutationReadback).toBeUndefined();
				expect(query.content.find(entry => entry.type === "text")?.text).toContain("Query completed");
				expect(query.content.find(entry => entry.type === "text")?.text).not.toContain("Created");
				expect(query.content.filter(entry => entry.type === "text")[1]?.text).toContain("Namespace demo");

				const create = await tool.execute("create", {
					method: "POST",
					path: "/api/config/namespaces/demo/origin_pools",
					payload: { metadata: { name: "pool" } },
				});
				expect(create.details?.mutationVerb).toBe("Created");
			} finally {
				globalThis.fetch = originalFetch;
			}
		},
	);

	it("preserves the server status and explains an invalid telemetry time window", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input, init) =>
			init?.method === "HEAD"
				? new Response()
				: Response.json({ message: "Query failed" }, { status: 500 })) as typeof fetch;
		try {
			const tool = new XcshApiTool(
				mockSession({
					XCSH_API_URL: "https://fixture.example.test",
					XCSH_API_TOKEN: "fixture-token",
				}),
			);
			const result = await tool.execute("invalid-time-range", {
				method: "POST",
				path: "/api/data/namespaces/demo/app_security/events",
				payload: { start_time: "2026-12-16T10:00:00Z", end_time: "2026-12-15T10:00:00Z" },
			});
			const text = result.content.find(entry => entry.type === "text")?.text;
			expect(result.details?.status).toBe(500);
			expect(result.isError).toBe(true);
			expect(text).toContain("Query failed");
			expect(text).toContain("Set start_time at or before end_time.");
			expect(text).not.toContain("This may be transient");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("explains catalog routing without appending an internal URL to the tenant address", async () => {
		const originalFetch = globalThis.fetch;
		let requests = 0;
		globalThis.fetch = (async () => {
			requests++;
			return Response.json({});
		}) as unknown as typeof fetch;
		try {
			const tool = new XcshApiTool(
				mockSession({
					XCSH_API_URL: "https://fixture.example.test",
					XCSH_API_TOKEN: "fixture-token",
				}),
			);
			const result = await tool.execute("catalog", { method: "GET", path: "xcsh://api-catalog/?resource=events" });
			expect(requests).toBe(0);
			expect(result.isError).toBe(true);
			expect(result.content.find(entry => entry.type === "text")?.text).toContain("read tool");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
