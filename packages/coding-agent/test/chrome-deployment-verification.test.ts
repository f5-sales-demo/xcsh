import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@f5-sales-demo/pi-utils";
import { fixtureScenarios } from "../src/services/chrome-diagnostics/fixture";
import { type DeploymentScenario, parseDeploymentScenario } from "../src/services/chrome-diagnostics/scenario";
import { ChromeDiagnosticsSession } from "../src/services/chrome-diagnostics/session";
import { loadChromeDeployment, verifyChromeDeployment } from "../src/services/chrome-diagnostics/verify";

const stub = {
	version: 1,
	phase: "baseline",
	origin: "http://127.0.0.1:12345",
	paths: [
		{ path: "/", checks: [{ id: "status", metric: "documentStatus", required: true, expect: { equals: 200 } }] },
	],
} satisfies DeploymentScenario;

test("validates scope, assertion types, and baseline requirements before launching Chrome", () => {
	expect(parseDeploymentScenario(stub)).toEqual(stub);
	for (const origin of [
		"http://example.test",
		"https://u:p@example.test",
		"https://example.test/?secret",
		"file:///tmp",
	]) {
		expect(() => parseDeploymentScenario({ ...stub, origin })).toThrow();
	}
	for (const path of ["//example.test", "/foo?secret=1", "/../hidden", "/x/%2F"]) {
		expect(() => parseDeploymentScenario({ ...stub, paths: [{ ...stub.paths[0], path }] })).toThrow();
	}
	for (const expectValue of [{ equals: true }, { equals: 200, atMost: 400 }, { baseline: "same" }]) {
		expect(() =>
			parseDeploymentScenario({
				...stub,
				phase: "candidate",
				paths: [{ path: "/", checks: [{ ...stub.paths[0].checks[0], expect: expectValue }] }],
			}),
		).toThrow();
	}
});

const sandboxed = process.env.XCSH_CHROME_CONSOLE_TEST === "1";

test.skipIf(!sandboxed)(
	"all shipped sandboxed fixtures repeat their semantic results",
	async () => {
		const session = new ChromeDiagnosticsSession();
		try {
			for (const scenario of Object.keys(fixtureScenarios) as (keyof typeof fixtureScenarios)[]) {
				const semantic = async () => {
					const { findings } = await session.execute({ action: "fixture", scenario });
					const result = findings as {
						checkoutRendered: { baseline: boolean; candidate: boolean };
						markerObserved?: boolean;
						domMarkerObserved?: { baseline: boolean; candidate: boolean };
						scripts: { added: string[]; removed: string[] };
						network: {
							baseline: { cacheHits: number; networkFailures: number; documents: { durationMs?: number }[] };
							candidate: { cacheHits: number; networkFailures: number; documents: { durationMs?: number }[] };
						};
						requestChanges: { after: { samples: { responseHeaders: { name: string; value: string }[] }[] } }[];
					};
					expect(result.checkoutRendered).toEqual({ baseline: true, candidate: scenario !== "offline" });
					const { baseline, candidate } = result.network;
					switch (scenario) {
						case "request-header":
							expect(result.markerObserved).toBeTrue();
							expect(result.domMarkerObserved).toEqual({ baseline: false, candidate: true });
							return [result.markerObserved, result.domMarkerObserved];
						case "response-cache": {
							const changed = result.requestChanges.some(change =>
								change.after.samples.some(sample =>
									sample.responseHeaders.some(
										header => header.name === "cache-control" && header.value === "public, max-age=60",
									),
								),
							);
							expect(changed).toBeTrue();
							return changed;
						}
						case "widget": {
							const added = result.scripts.added.map(url => new URL(url).pathname);
							expect(added).toEqual(["/widget-v2.js"]);
							return added;
						}
						case "cold-cache":
							expect(baseline.cacheHits).toBeGreaterThan(candidate.cacheHits);
							return baseline.cacheHits > candidate.cacheHits;
						case "slow-network": {
							const slow =
								(candidate.documents[0]?.durationMs ?? 0) >= (baseline.documents[0]?.durationMs ?? 0) + 150;
							expect(slow).toBeTrue();
							return slow;
						}
						case "offline":
							expect(candidate.networkFailures).toBeGreaterThan(0);
							return candidate.networkFailures > 0;
					}
				};
				const first = await semantic();
				expect(await semantic()).toEqual(first);
			}
		} finally {
			await session.reset();
		}
	},
	90_000,
);

test.skipIf(!sandboxed)(
	"gates a deployment change, passes restoration, and confines browser requests",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-deployment-test-"));
		const priorAgent = getAgentDir();
		const priorAgentEnv = process.env.PI_CODING_AGENT_DIR;
		const priorTmp = process.env.TMPDIR;
		const scratch = join(root, "tmp");
		await mkdir(scratch);
		process.env.TMPDIR = scratch;
		setAgentDir(join(root, "agent"));
		let variant = false;
		let outsideHits = 0;
		let writeHits = 0;
		const outside = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				outsideHits++;
				return new Response("");
			},
		});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const { pathname } = new URL(request.url);
				if (request.method === "POST") {
					writeHits++;
					return new Response(null, { status: 204 });
				}
				if (pathname === "/start") return Response.redirect(new URL("/page?token=private-value", request.url).href);
				if (pathname === "/outside") return Response.redirect(outside.url.href);
				if (pathname === "/wait")
					await new Promise<void>(resolve =>
						request.signal.addEventListener("abort", () => resolve(), { once: true }),
					);
				if (pathname === "/one.js")
					return new Response(
						"localStorage.setItem('private-value', 'private-value'); console.log('private-value'); fetch('/write', {method:'POST'}).catch(() => {});",
						{ headers: { "Content-Type": "text/javascript" } },
					);
				if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
				return new Response(
					`<main><h1>Fixture</h1>${variant ? "<h1>Candidate marker</h1>" : ""}<script src="/one.js"></script><img src="${outside.url.href}">`,
					{
						headers: {
							"Content-Type": "text/html",
							"X-Content-Type-Options": "nosniff",
							"Set-Cookie": "test=private-value",
						},
					},
				);
			},
		});
		const scenario = {
			...stub,
			origin: server.url.origin,
			exportHar: true,
			paths: [
				{
					path: "/start",
					checks: [
						...stub.paths[0].checks,
						{ id: "redirects", metric: "redirectCount", required: true, expect: { equals: 1 } },
						{ id: "destination", metric: "finalPath", required: true, expect: { equals: "/page" } },
						{ id: "heading", metric: "domCount", target: "h1", required: true, expect: { baseline: "same" } },
						{ id: "ax", metric: "axCount", target: "heading", required: true, expect: { baseline: "same" } },
						{ id: "storage", metric: "localStorageCount", required: true, expect: { equals: 1 } },
						{
							id: "nosniff",
							metric: "securityHeader",
							target: "x-content-type-options",
							required: true,
							expect: { equals: true },
						},
						{
							id: "script",
							metric: "scriptPresent",
							target: "/one.js",
							required: true,
							expect: { equals: true },
						},
					],
				},
				{
					path: "/outside",
					checks: [{ id: "blocked", metric: "documentStatus", required: false, expect: { equals: 200 } }],
				},
			],
		} satisfies DeploymentScenario;
		const deadline = new AbortController();
		const filename = join(root, "scenario.json");
		const baselineName = "baseline.json";
		const run = async (input: DeploymentScenario, signal = deadline.signal) => {
			await writeFile(filename, JSON.stringify(input));
			return verifyChromeDeployment(await loadChromeDeployment(filename, signal), undefined, signal);
		};
		const clean = async () =>
			expect((await readdir(scratch)).filter(name => name.startsWith("xcsh-chrome-"))).toEqual([]);
		try {
			const baseline = await run(scenario);
			expect(baseline.checks.map(({ id, outcome }) => [id, outcome])).toEqual([
				["status", "pass"],
				["redirects", "pass"],
				["destination", "pass"],
				["heading", "pass"],
				["ax", "pass"],
				["storage", "pass"],
				["nosniff", "pass"],
				["script", "pass"],
				["blocked", "inconclusive"],
			]);
			expect(baseline.accepted).toBeTrue();
			await clean();
			expect(baseline.evidence[0].scope).toEqual({ outsideOrigin: 1, restrictedMethod: 1 });
			const artifact = baseline.evidence[0]?.har;
			expect(artifact).toBeDefined();
			expect(await Bun.file(artifact!.path).text()).not.toContain("private-value");
			const offline = new ChromeDiagnosticsSession();
			try {
				const imported = await offline.importHar(scenario.origin, artifact!.path);
				expect(imported.state).toBe("complete");
				expect(imported.requests).toBe(baseline.evidence[0].requests);
			} finally {
				await offline.reset();
			}
			await writeFile(join(root, baselineName), JSON.stringify(baseline));
			variant = true;
			const candidate = await run({ ...scenario, phase: "candidate", baseline: baselineName });
			expect(candidate.accepted).toBeFalse();
			expect(candidate.checks.filter(check => check.outcome === "fail").map(check => check.id)).toEqual([
				"heading",
				"ax",
			]);
			variant = false;
			const restoration = await run({ ...scenario, phase: "restoration", baseline: baselineName });
			expect(restoration.accepted).toBeTrue();
			expect(restoration.checks.find(check => check.id === "heading")?.comparison).toBe("same");
			const waiting = { ...stub, origin: scenario.origin, paths: [{ ...stub.paths[0], path: "/wait" }] };
			const timeout = await run({ ...waiting, timeoutMs: 1500 });
			expect(timeout.checks[0]).toMatchObject({ outcome: "inconclusive", reason: "Observation deadline exceeded" });
			await clean();
			const cancellation = new AbortController();
			const timer = setTimeout(() => cancellation.abort(), 1000);
			const cancelled = await run(waiting, cancellation.signal).finally(() => clearTimeout(timer));
			expect(cancelled).toMatchObject({
				accepted: false,
				checks: [{ outcome: "inconclusive", reason: "Verification cancelled" }],
			});
			expect(outsideHits).toBe(0);
			expect(writeHits).toBe(0);
			await clean();
		} finally {
			setAgentDir(priorAgent);
			if (priorAgentEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = priorAgentEnv;
			if (priorTmp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = priorTmp;
			await Promise.all([server.stop(true), outside.stop(true)]);
			await rm(root, { recursive: true, force: true });
		}
	},
	90_000,
);
