import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TUI } from "@f5-sales-demo/pi-tui";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";
import { setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import { parseConsoleArgs } from "../src/slash-commands/console";
import type { ToolSession } from "../src/tools";
import { XcshApiTool } from "../src/tools/xcsh-api";
import { consoleCardLinks } from "../src/tools/xcsh-api-console";
import { XcshConsoleTool } from "../src/tools/xcsh-console";
import { applyHyperlinkSetting } from "../src/tui/hyperlink";

const origin = "https://synthetic.console.ves.volterra.io";
const collection = "/api/config/namespaces/apps/origin_pools";
const path = `${collection}/same-name`;
const route = "route-3b23ae11599a32886224";
let cache: string;
beforeEach(async () => {
	cache = await mkdtemp(join(tmpdir(), "xcsh-console-test-"));
});
afterEach(async () => {
	await rm(cache, { recursive: true, force: true });
	applyHyperlinkSetting("auto");
});

function setup() {
	const owner = { getSessionId: () => "local-session" };
	const env = {
		XCSH_API_URL: origin,
		XCSH_API_TOKEN: "synthetic-token",
		XCSH_NAMESPACE: "apps",
		XCSH_CONTEXT_NAME: "synthetic",
	};
	const settings = {
		get: (key: string) =>
			key === "bash.environment" ? env : key === "xcsh.contextAuthority" ? "context" : undefined,
	};
	const session = { settings, hasUI: true, getSessionManager: () => owner } as unknown as ToolSession;
	return { owner, settings, session };
}

test("batch, cache, named read, explicit tool, and slash arguments agree without extra requests", async () => {
	const { session, owner } = setup();
	const calls: string[] = [];
	const confirmed = { name: "same-name", namespace: "apps" };
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, options?: RequestInit) => {
				const url = new URL(String(input));
				if (options?.method === "HEAD") return new Response(null);
				calls.push(url.pathname);
				return Response.json(
					url.pathname === collection
						? { items: [confirmed, { ...confirmed, namespace: "other" }, { name: "unknown" }] }
						: { metadata: confirmed },
				);
			},
			{ preconnect: () => {} },
		),
	);
	try {
		const tool = new XcshApiTool(session, cache);
		const batch = await tool.execute("batch", { method: "GET", paths: [collection] });
		const first = consoleCardLinks(owner, "local-session", "batch", batch.details?.requestId);
		expect(first?.rows.map(row => row.label)).toEqual(["apps/same-name"]);
		const cached = await tool.execute("cache", { method: "GET", paths: [collection] });
		expect(cached.details?.cacheHit).toBe(true);
		expect(consoleCardLinks(owner, "local-session", "cache", cached.details?.requestId)).toEqual(first);
		const named = await tool.execute("named", { method: "GET", path });
		const presentation = consoleCardLinks(owner, "local-session", "named", named.details?.requestId);
		expect(presentation?.named?.routeId).toBe(route);
		expect(JSON.stringify(named)).not.toContain("(overlay:object-editor");
		const explicit = new XcshConsoleTool(session);
		const intent = { action: "link" as const, query: route, name: "same-name" };
		const slash = parseConsoleArgs(`link ${route} same-name --namespace apps`);
		expect((await explicit.execute("explicit", intent)).details.links[0]?.url).toBe(presentation!.named!.url);
		expect((await explicit.execute("slash", slash)).details.links[0]?.url).toBe(presentation!.named!.url);
		expect(calls.filter(call => call === collection)).toHaveLength(1);
		// The existing batch summary reads the named resource once for relationship evidence.
		expect(calls.filter(call => call === path)).toHaveLength(2);

		await initTheme();
		const component = new ToolExecutionComponent(
			"xcsh_api",
			{ method: "GET", path },
			{},
			undefined,
			{ requestRender() {} } as TUI,
			"/tmp",
			"named",
		);
		applyHyperlinkSetting("always");
		component.updateResult(named, false, "named", presentation);
		expect(component.render(32).join("\n")).toContain(`\x1b]8;;${presentation?.named?.url}\x07`);
		applyHyperlinkSetting("off");
		expect(component.render(120).join("\n")).not.toContain("Open in Console");
		component.setDisclosure(true, false, "alt+o");
		expect(component.render(240).join("\n")).toContain(presentation!.named!.url);
		component.updateResult(named);
		const withoutLinks = component.render(240);
		component.updateResult(named, false, "named", undefined);
		expect(component.render(240)).toEqual(withoutLinks);
	} finally {
		fetcher.mockRestore();
	}
});

test("a delegated switch during a read discards the late link and the following turn recovers", async () => {
	const { session, owner, settings } = setup();
	const managed = { routeName: "managed", tenantId: "immutable-managed" };
	let settle: (response: Response) => void = () => {};
	const pending = new Promise<Response>(resolve => {
		settle = resolve;
	});
	let dispatched: () => void = () => {};
	const started = new Promise<void>(resolve => {
		dispatched = resolve;
	});
	const urls: string[] = [];
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, options?: RequestInit) => {
				if (options?.method === "HEAD") return new Response(null);
				urls.push(String(input));
				if (urls.length === 1) {
					dispatched();
					return pending;
				}
				return Response.json({ metadata: { name: "same-name", namespace: "apps" } });
			},
			{ preconnect: () => {} },
		),
	);
	try {
		const tool = new XcshApiTool(session, cache);
		const late = tool.execute("late", { method: "GET", path });
		await started;
		setContextExecutionDelegatedTenant(settings, `${origin}/managed_tenant/managed`, managed);
		settle(Response.json({ metadata: { name: "same-name", namespace: "apps" } }));
		expect(consoleCardLinks(owner, "local-session", "late", (await late).details?.requestId)).toBeUndefined();
		const followup = await tool.execute("followup", { method: "GET", path });
		const links = consoleCardLinks(owner, "local-session", "followup", followup.details?.requestId);
		expect(links?.named?.url).toStartWith(`${origin}/managed_tenant/managed/web/`);
		expect(urls).toEqual([origin + path, `${origin}/managed_tenant/managed${path}`]);
		expect(consoleCardLinks(owner, "other-session", "followup", followup.details?.requestId)).toBeUndefined();
	} finally {
		fetcher.mockRestore();
	}
});

test("failed and redirected named reads leave local Console presentation empty", async () => {
	const { session, owner } = setup();
	let response = new Response(null, { status: 403 });
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (_input: string | URL | Request, options?: RequestInit) =>
				options?.method === "HEAD" ? new Response(null) : response,
			{ preconnect: () => {} },
		),
	);
	try {
		const tool = new XcshApiTool(session, cache);
		for (const status of [403, 404]) {
			response = Response.json({ code: status === 404 ? 5 : 7 }, { status });
			const id = `failure-${status}`;
			const result = await tool.execute(id, { method: "GET", path });
			expect(result.details?.status).toBe(status);
			expect(consoleCardLinks(owner, "local-session", id, result.details?.requestId)).toBeUndefined();
		}
		response = Response.json({ metadata: { name: "same-name", namespace: "apps" } });
		Object.defineProperty(response, "redirected", { value: true });
		const result = await tool.execute("redirect", { method: "GET", path });
		expect(result.details?.status).toBe(200);
		expect(consoleCardLinks(owner, "local-session", "redirect", result.details?.requestId)).toBeUndefined();
	} finally {
		fetcher.mockRestore();
	}
});
