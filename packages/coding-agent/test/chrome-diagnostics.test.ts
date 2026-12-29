import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectCsd } from "../src/services/chrome-diagnostics/csd";
import {
	captureHar,
	NetworkCapture,
	requestLimit,
	safeHeaders,
	safeUrl,
} from "../src/services/chrome-diagnostics/evidence";
import { ChromeDiagnosticsSession } from "../src/services/chrome-diagnostics/session";
import { XCSHApiClient } from "../src/services/xcsh-api-client";

test("network evidence omits credentials, query values, and arbitrary header values", () => {
	expect(safeUrl("https://user:secret@example.test/asset.js?token=secret#secret")).toBe(
		"https://example.test/asset.js",
	);
	expect(
		safeHeaders({ Authorization: "secret", Cookie: "secret", "x-custom": "secret", "cache-control": "max-age=60" }),
	).toEqual([{ name: "cache-control", value: "max-age=60" }]);
});

test("HAR contains each redirect hop, browser failures, and an explicit interrupted state", () => {
	const capture = new NetworkCapture("https://example.test", "test");
	const event = {
		requestId: "1",
		frameId: "main",
		loaderId: "loader",
		documentURL: "https://example.test/",
		redirectHasExtraInfo: false,
		timestamp: 1,
		wallTime: 1_700_000_000,
		type: "Document" as const,
		initiator: { type: "other" as const },
		request: {
			url: "https://example.test/start?secret=redact",
			method: "GET",
			headers: { Cookie: "hidden" },
			postData: "hidden",
			initialPriority: "High" as const,
			referrerPolicy: "no-referrer" as const,
		},
	};
	capture.request(event);
	capture.request({
		...event,
		timestamp: 1.1,
		request: { ...event.request, url: "https://example.test/end" },
		redirectResponse: { status: 302, headers: { Location: "/end?token=redact" } } as never,
	});
	capture.fail({ requestId: "1", timestamp: 1.2, type: "Document", errorText: "net::ERR_CONNECTION_RESET" });
	capture.stop("interrupted");
	const har = captureHar(capture);
	expect(har.log.entries.map(entry => [entry.response.status, entry.response.redirectURL, entry._failure])).toEqual([
		[302, "https://example.test/end", undefined],
		[0, "", "net::ERR_CONNECTION_RESET"],
	]);
	expect(JSON.stringify(har)).not.toMatch(/token=redact|secret=redact|hidden|"Cookie"|postData/);
	expect(har.log._capture.state).toBe("interrupted");
});

test("stops recording when the request limit is reached", () => {
	const capture = new NetworkCapture("https://example.test", "test");
	for (let i = 0; i <= requestLimit; i++) {
		capture.request({
			requestId: String(i),
			loaderId: "main",
			documentURL: "https://example.test",
			timestamp: i,
			wallTime: 1_700_000_000 + i,
			redirectHasExtraInfo: false,
			initiator: { type: "other" },
			request: {
				url: "https://example.test",
				method: "GET",
				headers: {},
				initialPriority: "High",
				referrerPolicy: "no-referrer",
			},
		});
	}
	expect(capture.summary()).toMatchObject({ requests: requestLimit, state: "truncated" });
});

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"compares fresh sandboxed profiles for a header marker and reads sanitized redirect evidence",
	async () => {
		const workspace = new ChromeDiagnosticsSession();
		const outside = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("outside") });
		let outsideAccessed = false;
		outside.reload({
			fetch() {
				outsideAccessed = true;
				return new Response("outside");
			},
		});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const url = new URL(request.url);
				if (url.pathname === "/start")
					return Response.redirect(new URL("/result?value=xyz-private", url).href, 302);
				if (url.pathname === "/outside") return Response.redirect(outside.url.href, 302);
				if (url.pathname === "/performance") {
					return new Response(
						"<h1>Performance fixture</h1><script>const end=performance.now()+90; while(performance.now()<end) {}</script>",
						{ headers: { "Content-Type": "text/html" } },
					);
				}
				return new Response("<title>Scoped fixture</title><h1>Local</h1>", {
					headers: { "Content-Type": "text/html" },
				});
			},
		});
		try {
			const fixture = await workspace.execute({ action: "fixture", scenario: "request-header" });
			expect(fixture.findings).toMatchObject({
				markerObserved: true,
				checkoutRendered: { baseline: true, candidate: true },
			});
			const open = await workspace.execute({ action: "open", origin: server.url.origin });
			expect(open.state).toBe("awaiting-scoped-document");
			const sessionId = open.sessionId!;
			const started = await workspace.execute({ action: "capture-start", sessionId, path: "/start" });
			const captureId = started.captureId!;
			const network = await workspace.execute({
				action: "inspect",
				area: "network",
				id: captureId,
				filter: { type: "document" },
			});
			expect(network.findings).toMatchObject({
				matchingRequests: 2,
				requests: [{ status: 302, redirect: `${server.url.origin}/result` }, { status: 200 }],
			});
			expect(JSON.stringify(network)).not.toContain("xyz-private");
			const dom = await workspace.execute({ action: "inspect", area: "dom", id: sessionId });
			expect(dom.findings).toMatchObject({ counts: { h1: 1 } });
			await workspace.execute({ action: "capture-stop", captureId });
			const measurement = await workspace.execute({ action: "capture-start", sessionId, path: "/performance" });
			let observedLongTask = false;
			for (let attempt = 0; attempt < 20; attempt++) {
				const result = await workspace.execute({ action: "inspect", area: "performance", id: sessionId });
				const tasks = result.findings?.longTasks as { duration: number }[] | undefined;
				if (tasks?.some(task => task.duration >= 50)) {
					observedLongTask = true;
					break;
				}
				await Bun.sleep(50);
			}
			expect(observedLongTask).toBe(true);
			await workspace.execute({ action: "capture-stop", captureId: measurement.captureId! });
			const interrupted = await workspace.execute({ action: "capture-start", sessionId, path: "/outside" });
			expect(interrupted.state).toBe("interrupted");
			expect(outsideAccessed).toBe(false);
		} finally {
			await workspace.reset();
			await Promise.all([server.stop(true), outside.stop(true)]);
		}
	},
	45_000,
);

test("imports HAR 1.2 with the same secret scrubbing and no live CSD claim", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-chrome-har-test-"));
	const workspace = new ChromeDiagnosticsSession();
	try {
		const path = join(root, "fixture.har");
		await writeFile(
			path,
			JSON.stringify({
				log: {
					version: "1.2",
					entries: [
						{
							startedDateTime: "2026-01-01T01:02:03Z",
							time: 12,
							_resourceType: "script",
							request: {
								method: "GET",
								url: "https://example.test/asset.js?auth=imported-secret#secret",
								headers: [
									{ name: "Authorization", value: "imported-secret" },
									{ name: "cache-control", value: "no-cache" },
								],
								postData: { text: "imported-secret" },
							},
							response: {
								status: 200,
								headers: [{ name: "Set-Cookie", value: "imported-secret" }],
								content: { text: "imported-secret" },
							},
						},
					],
				},
			}),
		);
		const imported = await workspace.importHar("https://example.test", path);
		expect(imported).toMatchObject({ state: "complete", requests: 1, startedAt: "2026-01-01T01:02:03.000Z" });
		const result = await workspace.execute({ action: "inspect", id: imported.captureId!, area: "network" });
		expect(result.findings).toMatchObject({
			matchingRequests: 1,
			requests: [
				{
					url: "https://example.test/asset.js",
					requestHeaders: [{ name: "cache-control", value: "no-cache" }],
					responseHeaders: [],
				},
			],
		});
		expect(JSON.stringify(result)).not.toContain("imported-secret");
		const csd = await workspace.execute({ action: "inspect", id: imported.captureId!, area: "csd" });
		expect(csd.findings).toMatchObject({ conclusion: "inconclusive" });
	} finally {
		await workspace.reset();
		await rm(root, { recursive: true, force: true });
	}
});

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"replays loopback widget, cache, and network variants",
	async () => {
		const workspace = new ChromeDiagnosticsSession();
		try {
			const widget = await workspace.execute({ action: "fixture", scenario: "widget" });
			expect(widget.findings).toMatchObject({
				checkoutRendered: { baseline: true, candidate: true },
				scripts: {
					added: [expect.stringContaining("/widget-v2.js")],
					removed: [expect.stringContaining("/widget-v1.js")],
				},
			});
			const cache = await workspace.execute({ action: "fixture", scenario: "response-cache" });
			expect(JSON.stringify(cache.findings)).toContain("public, max-age=60");
			const cold = await workspace.execute({ action: "fixture", scenario: "cold-cache" });
			expect(cold.findings).toMatchObject({ checkoutRendered: { baseline: true, candidate: true } });
			const slow = await workspace.execute({ action: "fixture", scenario: "slow-network" });
			expect(slow.findings).toMatchObject({ checkoutRendered: { baseline: true, candidate: true } });
			const offline = await workspace.execute({ action: "fixture", scenario: "offline" });
			expect(offline.findings).toMatchObject({ checkoutRendered: { baseline: true, candidate: false } });
			expect(JSON.stringify(offline.findings)).toContain("ERR_INTERNET_DISCONNECTED");
		} finally {
			await workspace.reset();
		}
	},
	45_000,
);

test("CSD inventory uses the admitted namespace and an epoch-second window in a read-only query", async () => {
	const calls: { path: string; method?: string; redirect?: string; body?: unknown }[] = [];
	const api = new XCSHApiClient({
		apiUrl: "https://xc.example.test",
		apiToken: "fixture-only",
		fetch: async (url, init) => {
			const path = new URL(String(url));
			calls.push({
				path: path.pathname + path.search,
				method: init?.method,
				redirect: init?.redirect,
				body: init?.body,
			});
			return Response.json({ scripts: [] });
		},
	});
	const signal = AbortSignal.timeout(1000);
	await expect(
		api.readClientSideDefense("client-side-defense", "scripts", signal, {
			startTime: "1700000010",
			endTime: "1700000019",
		}),
	).resolves.toMatchObject({ status: 200 });
	expect(calls).toEqual([
		{
			path: "/api/shape/csd/namespaces/client-side-defense/scripts?startTime=1700000010&endTime=1700000019",
			method: "GET",
			redirect: "error",
			body: undefined,
		},
	]);
	expect(() => api.readClientSideDefense("client-side-defense", "scripts", signal)).toThrow("observation window");
	expect(() => api.readClientSideDefense("../another", "status", signal)).toThrow("active XC namespace");
});

test("deployment CSD correlates first-party instrumentation and windowed XC inventory without a beacon", async () => {
	const origin = "https://staging.example.test";
	const namespace = "deployment";
	const script = `${origin}/__imp_apg__/js/monitor.js`;
	const capture = new NetworkCapture(origin, "Chrome/test");
	const event = {
		requestId: "document",
		loaderId: "main",
		documentURL: origin,
		redirectHasExtraInfo: false,
		timestamp: 1,
		wallTime: Date.now() / 1000,
		type: "Document" as const,
		initiator: { type: "other" as const },
		request: {
			url: origin,
			method: "GET",
			headers: {},
			initialPriority: "High" as const,
			referrerPolicy: "no-referrer" as const,
		},
	};
	for (const [requestId, type, url] of [
		["document", "Document", origin],
		["script", "Script", script],
	] as const) {
		capture.request({ ...event, requestId, type, request: { ...event.request, url } });
		capture.response({ requestId, type, response: { status: 200, headers: {}, encodedDataLength: 1 } } as never);
		capture.finish({ requestId, timestamp: 2, encodedDataLength: 1 });
	}
	capture.stop("complete");
	let bound = true;
	let inventory = true;
	const respond = async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
		expect(init?.method).toBe("GET");
		const url = new URL(String(input));
		expect(url.origin).toBe("https://xc.example.test");
		switch (url.pathname.split("/").at(-1)) {
			case namespace:
				return Response.json({ metadata: { name: namespace }, system_metadata: { tenant: "fixture-tenant" } });
			case "protected_domains":
				return Response.json({ items: bound ? [{ name: "staging.example.test", namespace }] : [] });
			case "scripts":
				expect(url.searchParams.get("startTime")).toBe(String(Math.floor(Date.parse(capture.startedAt) / 1000)));
				expect(url.searchParams.get("endTime")).toBe(String(Math.ceil(Date.parse(capture.endedAt!) / 1000)));
				return Response.json({
					scripts: inventory ? [{ script_name: script, protected_domain: "staging.example.test" }] : [],
				});
			default:
				return Response.json({ items: [] });
		}
	};
	const fetch = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
	);
	const settings = {
		get(key: string) {
			if (key === "xcsh.contextAuthority") return "context";
			if (key === "bash.environment")
				return {
					XCSH_API_URL: "https://xc.example.test",
					XCSH_API_TOKEN: "fixture-token",
					XCSH_NAMESPACE: namespace,
					XCSH_CONTEXT_NAME: "fixture",
				};
		},
	};
	const signal = AbortSignal.timeout(5000);
	try {
		expect((await inspectCsd(capture, settings, signal)).conclusion).toBe("inconclusive");
		capture.verificationScope = { outsideOrigin: 0, restrictedMethod: 0 };
		expect((await inspectCsd(capture, settings, signal)).conclusion).toBe(
			"browser-and-windowed-xc-inventory-observed",
		);
		inventory = false;
		expect((await inspectCsd(capture, settings, signal)).conclusion).toBe("inconclusive");
		inventory = true;
		bound = false;
		expect((await inspectCsd(capture, settings, signal)).conclusion).toBe("inconclusive");
	} finally {
		fetch.mockRestore();
	}
});
