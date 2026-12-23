import { afterEach, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { API_SPEC_DATA } from "../src/internal-urls/api-spec-index.generated";
import { ArtifactProtocolHandler } from "../src/internal-urls/artifact-protocol";
import { InternalUrlRouter } from "../src/internal-urls/router";
import { getThemeByName, initTheme } from "../src/modes/theme/theme";
import { setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import { SECURITY_METRIC_LABELS } from "../src/services/xcsh-security-telemetry";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { ReadTool } from "../src/tools/read";
import { XcshApiTool } from "../src/tools/xcsh-api";
import { xcshApiToolRenderer } from "../src/tools/xcsh-api-renderer";

const root = "/api/data/namespaces/lab/app_security";
const path = root + "/events";
const payload = {
	start_time: "2026-12-22T00:00:00Z",
	end_time: "2026-12-22T01:00:00Z",
	query: '{vh_name="checkout"}',
	limit: 500,
};
const cookie = "fixture-secret-cookie";
const token = "fixture-secret-token";
const cursor = "fixture-provider-cursor";
const event = (i: number) => ({
	time: "2026-12-22T00:00:00.000Z",
	sec_event_type: "waf_sec_event",
	action: "block",
	req_risk: "high",
	req_id: `request-${i}`,
	signatures: [{ id: "200001001", description: token }],
	req_headers: { cookie, authorization: token },
	nested: { response: cursor },
});

const disposers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of disposers.splice(0).reverse()) await dispose();
});

async function setup(response: (url: string, options?: RequestInit) => Response) {
	const cwd = await mkdtemp(join(tmpdir(), "xcsh-telemetry-test-"));
	disposers.push(() => rm(cwd, { recursive: true, force: true }));
	let manager = SessionManager.create(cwd, cwd);
	const settings = {
		get: (key: string) =>
			key === "xcsh.contextAuthority"
				? "context"
				: key === "bash.environment"
					? {
							XCSH_API_URL: "https://fixture.test",
							XCSH_API_TOKEN: "fixture-api-key",
							XCSH_NAMESPACE: "lab",
							XCSH_CONTEXT_NAME: "fixture",
						}
					: undefined,
	};
	const router = new InternalUrlRouter();
	router.register(
		new ArtifactProtocolHandler({
			getArtifactsDir: () => manager.getArtifactsDir(),
			getSessionId: () => manager.getSessionId(),
			readArtifact: id => manager.readToolOutputArtifact(id, manager.getSessionId()),
		}),
	);
	const session = {
		cwd,
		settings,
		getSessionManager: () => manager,
		getSessionFile: () => manager.getSessionFile(),
		internalRouter: router,
	} as ToolSession;
	const requests: { url: string; payload: unknown }[] = [];
	const mock = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, options?: RequestInit) => {
				requests.push({
					url: String(input),
					payload: options?.body ? JSON.parse(String(options.body)) : undefined,
				});
				return response(String(input), options);
			},
			{ preconnect() {} },
		),
	);
	disposers.push(() => mock.mockRestore());
	return {
		tool: new XcshApiTool(session),
		read: new ReadTool(session),
		settings,
		requests,
		manager: () => manager,
		resume: async () => {
			manager = await SessionManager.open(manager.getSessionFile()!, cwd);
		},
		switchSession: () => {
			manager = SessionManager.create(cwd, cwd);
		},
	};
}

function safe(text: string) {
	for (const value of [cookie, token, cursor, "req_headers", "authorization"])
		expect(text.includes(value)).toBe(false);
}

it("counts 500 events before previewing and opens a paginable redacted page after resume", async () => {
	const f = await setup(() =>
		Response.json({
			total_hits: "3480",
			scroll_id: cursor,
			events: Array.from({ length: 500 }, (_, i) => JSON.stringify(event(i))),
		}),
	);
	const result = await f.tool.execute("events", { method: "POST", path, payload, fresh: true });
	safe(JSON.stringify(result));
	expect(result.details?.securityEvents).toMatchObject({ returned: 500, matching: 3480, more: true, undecodable: 0 });
	expect(result.details?.securityEvents?.rows).toHaveLength(10);
	expect(result.details?.securityEvents?.artifactUrl).toBeDefined();
	await initTheme();
	const theme = (await getThemeByName("xcsh-dark"))!;
	const paint = (expanded: boolean, width: number) =>
		xcshApiToolRenderer
			.renderResult(result, { expanded, isPartial: false }, theme)
			.render(width)
			.map(stripVTControlCharacters)
			.join("\n");
	expect(paint(false, 120)).toContain("500 returned of 3,480 matching · More pages available");
	expect(paint(false, 38)).toContain("500 of 3,480 · More pages");
	for (const width of [38, 120]) {
		const expanded = paint(true, width);
		safe(expanded);
		for (const label of ["UTC time", "WAF", "Blocked", "High", "request-9", "Signature IDs", "Request evidence"]) {
			expect(expanded).toContain(label);
		}
		expect(expanded).not.toContain("request-10");
	}
	const artifact = result.details?.securityEvents?.artifactUrl ?? "";
	const manager = f.manager();
	await manager.ensureOnDisk();
	manager.appendMessage({ role: "user", content: "Read the synthetic events", timestamp: Date.now() });
	manager.appendMessage({
		role: "toolResult",
		toolName: "xcsh_api",
		toolCallId: "events",
		...result,
		isError: false,
		timestamp: Date.now(),
	});
	await manager.close();
	safe(await Bun.file(manager.getSessionFile()!).text());
	await f.resume();
	const page = await f.read.execute("open", { path: artifact, sel: "L500-L500" });
	const text = JSON.stringify(page);
	safe(text);
	expect(text).toContain("request-499");
	expect(text).not.toContain("request-498");
	f.switchSession();
	await f.manager().saveArtifact("other session artifact", "fixture");
	await expect(f.read.execute("wrong-session", { path: artifact })).rejects.toThrow("unavailable in this session");
});

it.each([
	{ events: [event(0)], total_hits: "1", returned: 1, undecodable: 0 },
	{ events: [], total_hits: "0", returned: 0, undecodable: 0 },
	{ events: ["bad-json", event(0), "[]"], total_hits: "3", returned: 3, undecodable: 2 },
])("preserves coverage and skips opaque rows when $returned events are returned", async fixture => {
	const f = await setup(() => Response.json({ events: fixture.events, total_hits: fixture.total_hits }));
	const result = await f.tool.execute("events", { method: "POST", path, payload, fresh: true });
	expect(result.details?.securityEvents).toMatchObject({
		returned: fixture.returned,
		matching: Number(fixture.total_hits),
		undecodable: fixture.undecodable,
	});
	expect(JSON.stringify(result)).not.toContain("bad-json");
	safe(JSON.stringify(result));
});

it("projects a legacy page by its journaled endpoint and preserves other event artifacts", async () => {
	const f = await setup(() => Response.json({}));
	const manager = f.manager();
	const bind = async (route: string, content: string) => {
		const id = await manager.saveArtifact(content, "xcsh_api");
		manager.appendMessage({
			role: "toolResult",
			toolName: "xcsh_api",
			toolCallId: `legacy-${id}`,
			content: [],
			details: { resolvedPath: route, meta: { truncation: { artifactId: id } } },
			isError: false,
			timestamp: Date.now(),
		});
		return id!;
	};
	const raw = `200 OK\n\n${JSON.stringify({ events: [JSON.stringify(event(9))], scroll_id: cursor })}\n\nQuery completed.`;
	const id = await bind(path, raw);
	const unrelated = await bind("/api/data/namespaces/lab/l7_ddos/incidents", raw);
	const malformed = await bind(path, `200 OK\n\n{${cookie}`);
	await manager.ensureOnDisk();
	await manager.close();
	await f.resume();
	const read = (id: string) => f.manager().readToolOutputArtifact(id, f.manager().getSessionId());
	const projected = (await read(id)) ?? "";
	safe(projected);
	expect(projected).toContain("Request ID: request-9");
	expect(projected).toContain("Signature IDs: 200001001");
	expect(await read(unrelated)).toBe(raw);
	expect(await read(malformed)).toContain("records are unavailable");
	safe((await read(malformed)) ?? "");
	expect(await f.manager().readToolOutputArtifact(id, "another-session")).toBeUndefined();
});

it("redeems each continuation once and rejects an expired or displaced continuation before any request", async () => {
	const f = await setup(url =>
		Response.json({
			events: [event(url.endsWith("/scroll") ? 1 : 0)],
			total_hits: "3",
			scroll_id: cursor,
		}),
	);
	const first = () => f.tool.execute("events", { method: "POST", path, payload, fresh: true });
	const next = (securityEventContinuation: string) =>
		f.tool.execute("next", { method: "POST", securityEventContinuation });
	const handle = (result: Awaited<ReturnType<typeof first>>) => result.details?.securityEvents?.continuation ?? "";
	const start = handle(await first());
	expect(start).toBeDefined();
	expect(f.requests[0]?.payload).toMatchObject({ ...payload, scroll: true });
	const page = await next(start);
	expect(f.requests.at(-1)).toMatchObject({
		url: `https://fixture.test${path}/scroll`,
		payload: { scroll_id: cursor },
	});
	expect(page.details?.securityEvents?.rows[0]).toContain("request-1");
	safe(JSON.stringify(page));
	expect((await next(start)).isError).toBe(true);
	const expiring = handle(page);
	const now = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(now + 120_001);
	try {
		expect((await next(expiring)).isError).toBe(true);
	} finally {
		clock.mockRestore();
	}
	const displaced = handle(await first());
	setContextExecutionDelegatedTenant(f.settings, "https://fixture.test", undefined);
	const count = f.requests.length;
	expect((await next(displaced)).isError).toBe(true);
	expect(
		(await f.tool.execute("raw", { method: "POST", path: path + "/scroll", payload: { scroll_id: cursor } })).isError,
	).toBe(true);
	expect(f.requests).toHaveLength(count);
});

it("validates metrics labels before I/O and uses the actual returned time step", async () => {
	const f = await setup(() =>
		Response.json({
			step: "1h",
			data: [
				{
					id: { vh_name: "checkout", sec_event_type: "WAF" },
					metric: Array.from({ length: 12 }, (_, i) => ({ timestamp: 1797897600 + i * 3600, value: "12" })),
				},
			],
		}),
	);
	const metrics = root + "/metrics";
	const query = (group_by: string[], label: string) =>
		f.tool.execute("metrics", {
			method: "POST",
			path: metrics,
			payload: {
				start_time: payload.start_time,
				end_time: payload.end_time,
				step: "10m",
				group_by,
				label_filter: [{ label, op: "EQ", value: "checkout" }],
			},
		});
	expect(JSON.stringify(await query(["VIRTUAL_HOST"], "VH_NAME"))).toContain("group_by[0]");
	const invalidFilter = JSON.stringify(await query(["SEC_EVENT_TYPE"], "VIRTUAL_HOST"));
	expect(invalidFilter).toContain("label_filter[0].label");
	expect(invalidFilter).toContain("VH_NAME");
	expect(f.requests).toHaveLength(0);
	const result = await query(["SEC_EVENT_TYPE"], "VH_NAME");
	expect(f.requests.at(-1)?.payload).toMatchObject({
		start_time: payload.start_time,
		end_time: payload.end_time,
		label_filter: [{ label: "VH_NAME", value: "checkout" }],
	});
	expect(result.details?.securityMetrics).toMatchObject({ step: "1h", series: 1, points: 12 });
	expect(result.details?.securityMetrics?.rows).toHaveLength(10);
	expect(JSON.stringify(result)).toContain("Configuration audit");
});

it("keeps the local metrics label validator in sync with the API schema", () => {
	const domain = API_SPEC_DATA.cdn as { components: { schemas: Record<string, { enum?: string[] }> } };
	expect(domain.components.schemas.metricsSecurityMetricLabel?.enum?.toSorted()).toEqual(
		[...SECURITY_METRIC_LABELS].sort(),
	);
});

it("allocates independent redacted pages for concurrent calls", async () => {
	let sequence = 0;
	const f = await setup(() => Response.json({ events: [event(sequence++)], total_hits: "1" }));
	const run = (id: string) => f.tool.execute(id, { method: "POST", path, payload, fresh: true });
	const [a, b] = await Promise.all([run("a"), run("b")]);
	const urls = [a, b].map(result => result.details?.securityEvents?.artifactUrl ?? "");
	expect(urls[0]).not.toBe(urls[1]);
	const pages = await Promise.all(urls.map(path => f.read.execute("open", { path, sel: "L1-L1" })));
	expect(JSON.stringify(pages[0])).toContain("request-0");
	expect(JSON.stringify(pages[1])).toContain("request-1");
});

it("projects security events and validates metrics on the managed tenant URL", async () => {
	const f = await setup(url =>
		Response.json({
			events: [JSON.stringify(event(url.endsWith("/scroll") ? 2 : 1))],
			total_hits: "2",
			...(url.endsWith("/scroll") ? {} : { scroll_id: cursor }),
		}),
	);
	const delegatedBase = "https://fixture.test/managed_tenant/delegated";
	setContextExecutionDelegatedTenant(f.settings, delegatedBase, {
		routeName: "delegated",
		tenantId: "managed-fixture",
	});
	const invalid = await f.tool.execute("metrics", {
		method: "POST",
		path: `${root}/metrics`,
		payload: { label_filter: [{ label: "VIRTUAL_HOST", value: "checkout" }] },
	});
	expect(invalid.isError).toBe(true);
	expect(f.requests).toHaveLength(0);
	const result = await f.tool.execute("events", { method: "POST", path, payload, fresh: true });
	expect(f.requests[0]?.url).toBe(delegatedBase + path);
	expect(result.details?.securityEvents).toMatchObject({ returned: 1, matching: 2, more: true });
	safe(JSON.stringify(result));
	const next = await f.tool.execute("next", {
		method: "POST",
		securityEventContinuation: result.details?.securityEvents?.continuation ?? "",
	});
	expect(f.requests[1]?.url).toBe(delegatedBase + path + "/scroll");
	expect(next.details?.securityEvents).toMatchObject({ returned: 1, matching: 2, more: false });
	safe(JSON.stringify(next));
});
