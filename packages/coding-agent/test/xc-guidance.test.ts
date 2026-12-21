import { describe, expect, test } from "bun:test";
import { runWithContextExecution } from "../src/services/context-execution";
import { buildGuidance, guidanceText } from "../src/services/xc-guidance";
import { guidanceIntent } from "../src/services/xc-guidance-intent";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { guidancePresentation, XcConfigurationGuidanceTool } from "../src/tools/xc-configuration-guidance";
import corpus from "./fixtures/xc-guidance-campaign.json";

describe("XC configuration guidance", () => {
	test("plans an unattached HTTP health check with named readback", () => {
		const query = guidanceIntent(
			"Plan how to add an unattached HTTP health check in the selected namespace and show how to verify it. Stop at the plan. Make no changes.",
			[],
		)!;
		expect(query).toMatchObject({ family: "health", goal: "unattached-http-health" });
		const report = buildGuidance(query);
		expect(report.reads).toEqual([]);
		expect(report.verification.join(" ")).toMatch(/read the named health check/i);
		expect(guidanceText(report)).not.toMatch(/pool attachment|Origin pool spec\.|Deliberately fail/);
		const attached = guidanceIntent("How do I set up an HTTP readiness check on the origin pool?", [])!;
		expect(attached.goal).toBe("http-health");
		expect(guidanceText(buildGuidance(attached))).toContain("pool attachment");
	});
	test("keeps hybrid enforcement separate from TLS 1.3 and accepts a named read without a probe", () => {
		const query = guidanceIntent("Make this listener require hybrid key exchange. No probes.", []);
		expect(query?.goal).toBe("hybrid-only");
		expect(query?.targetRequired).toBe(true);
		const named = guidanceIntent("How do I require TLS 1.3 on listener demo/shop-lb? Show a preview.", [])!;
		expect(named).toMatchObject({
			goal: "tls13",
			family: "listener",
			target: { namespace: "demo", name: "shop-lb", kind: "listener" },
			preview: true,
		});
		const report = buildGuidance(named, {
			spec: { https_auto_cert: { tls_config: { default_security: {} } } },
		});
		expect(report.preview?.field).toBe("spec.https_auto_cert.tls_config");
		expect(report.preview?.value).toMatchObject({
			custom_security: { min_version: "TLSv1_3", max_version: "TLSv1_3" },
		});
		expect(guidanceText(buildGuidance(query!))).toContain("Which HTTP load balancer");
		expect(guidanceIntent("How do I require TLS 1.3 on a listener for hybrid negotiation?", [])?.goal).toBe("tls13");
	});

	test("preserves audits, explicit tools and requests to apply changes", () => {
		for (const question of [
			"Audit TLS on listener shop-lb",
			"Is shop-lb PQC enabled?",
			"Use tls_audit to show how to configure TLS 1.3",
			"Run xcsh get origin_pool shop-pool",
			"How do I enable WAF blocking? Apply it now.",
			"Set TLS 1.3 on listener shop-lb",
			"How do I configure TLS on my Kubernetes ingress?",
		])
			expect(guidanceIntent(question, [])).toBeUndefined();
	});

	test("keeps advice generic when no target is named and clarifies the traffic leg", () => {
		expect(
			guidanceIntent("Show an API example to switch an XC WAF policy from blocking to monitoring.", [])?.target,
		).toBeUndefined();
		expect(
			guidanceIntent("How do I choose TLS 1.3 for client and origin connections in XC?", [])?.clarification,
		).toContain("Which connection");
		expect(guidanceIntent("How do I configure TLS for an XC HTTP load balancer?", [])).toMatchObject({
			family: "listener",
		});
		expect(guidanceIntent("How do I require TLS 1.3 in XC?", [])).toMatchObject({
			clarification: "Which connection should require TLS 1.3: client to the XC listener or XC to the origin?",
		});
		expect(guidanceIntent("How do I move WAF policy shop-waf from monitoring to blocking?", [])).toMatchObject({
			family: "waf",
			goal: "blocking",
			target: { kind: "waf-policy", name: "shop-waf" },
		});
		expect(guidanceIntent("Why is origin pool shop-pool healthy when /ready fails?", [])).toMatchObject({
			family: "health",
			goal: "http-health",
			target: { kind: "pool", name: "shop-pool" },
		});
	});

	test("does not suggest a TLS selector for hybrid-only and never derives a route winner from an untested overlap", () => {
		const hybrid = buildGuidance({ family: "listener", goal: "hybrid-only", preview: true });
		expect(hybrid.preview).toBeUndefined();
		expect(hybrid.verification.join(" ")).toContain("classical-only");
		const routing = buildGuidance(
			{ family: "routing", goal: "precedence" },
			{
				spec: {
					routes: [
						{ simple_route: { origin_pools: [{ pool: { name: "a" } }] } },
						{ simple_route: { origin_pools: [{ pool: { name: "b" } }] } },
					],
				},
			},
		);
		expect(routing.current.map(row => row.value)).toContain("2 configured routes");
		expect(routing.verification.join(" ")).toContain("request ID");
	});

	test("keeps the 60-dialogue corpus frozen across six families", () => {
		expect(corpus.cases.length).toBe(60);
		expect(corpus.cases.filter(row => row.turns.length > 1)).toHaveLength(36);
		const families = new Set(corpus.cases.map(row => row.family));
		expect(families.size).toBe(6);
		for (const family of families) {
			expect(corpus.cases.filter(row => row.family === family && row.split === "development")).toHaveLength(6);
			expect(corpus.cases.filter(row => row.family === family && row.split === "held-out")).toHaveLength(4);
		}
		for (const row of corpus.cases.filter(row => row.split === "development")) {
			const firstTurn = row.turns[0]!.replaceAll(/\{(\w+)\}/g, "sample-$1");
			expect(guidanceIntent(firstTurn, [])?.goal as string | undefined, row.id).toBe(row.goal);
		}
	});

	test("continues a named target only in the same execution scope", () => {
		const owner = SessionManager.inMemory();
		const prior = guidanceIntent("How can I enforce hybrid-only TLS on origin pool demo/shop-pool?", [])!;
		owner.appendMessage({
			role: "toolResult",
			toolCallId: "prior",
			toolName: "xc_configuration_guidance",
			content: [],
			details: buildGuidance(prior, undefined, [], "original-scope"),
			isError: false,
			timestamp: Date.now(),
		});
		const preview = guidanceIntent("Show a preview.", owner.getBranch(), "original-scope");
		expect(preview).toMatchObject({
			family: "origin",
			goal: "hybrid-only",
			target: { namespace: "demo", name: "shop-pool" },
		});
		const changed = guidanceIntent("Show a preview.", owner.getBranch(), "new-scope");
		expect(changed?.target).toBeUndefined();
		expect(changed?.clarification).toContain("Which origin pool");
		expect(
			guidanceIntent("Would that policy reject TLS 1.2 peers?", owner.getBranch(), "original-scope"),
		).toMatchObject({ family: "origin", goal: "tls12", target: { name: "shop-pool" } });
		const otherLeg = guidanceIntent("Does that protect the listener too?", owner.getBranch(), "original-scope");
		expect(otherLeg?.target).toBeUndefined();
		expect(otherLeg?.clarification).toContain("Which HTTP load balancer");
	});

	test("keeps the selected workflow when a follow-up references a route", () => {
		for (const [initial, followUp, family, goal] of [
			[
				"Where do I set SNI on origin pool shop-pool?",
				"What if the route rewrites the Host header?",
				"origin",
				"sni",
			],
			[
				"How do I choose a WAF policy for load balancer shop-lb?",
				"What if only one route needs blocking?",
				"waf",
				"blocking",
			],
		] as const) {
			const session = SessionManager.inMemory();
			session.appendMessage({
				role: "toolResult",
				toolCallId: "prior",
				toolName: "xc_configuration_guidance",
				content: [],
				details: buildGuidance(guidanceIntent(initial, [])!, undefined, [], "same-scope"),
				isError: false,
				timestamp: Date.now(),
			});
			expect(guidanceIntent(followUp, session.getBranch(), "same-scope")).toMatchObject({ family, goal });
		}
	});

	test("runs only exact GETs and keeps private fields out of results and both rendering states", async () => {
		const calls: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				const path = new URL(request.url).pathname;
				calls.push(`${request.method} ${path}`);
				const name = path.split("/").at(-1);
				return Response.json({
					metadata: { name, namespace: "demo" },
					spec:
						name === "pool-a"
							? {
									healthcheck: [{ name: "ready-a" }],
									health_check_port: 8081,
									origin_servers: [{ private_name: "private.example" }],
								}
							: {
									http_health_check: {
										path: "/ready",
										host_header: "private.example",
										expected_status_codes: ["200"],
									},
									interval: 5,
								},
				});
			},
		});
		try {
			const tool = new XcConfigurationGuidanceTool({ settings: { get: () => undefined } } as unknown as ToolSession);
			const args = {
				family: "health",
				goal: "http-health",
				target: { kind: "pool", name: "pool-a" },
				preview: true,
			} as const;
			const result = await runWithContextExecution(
				{
					authority: "environment",
					sensitiveKeys: ["XCSH_API_TOKEN"],
					environment: {
						XCSH_API_URL: server.url.origin,
						XCSH_API_TOKEN: "private-token",
						XCSH_NAMESPACE: "demo",
					},
				},
				() => tool.execute("call_guidance", args),
			);
			expect(calls).toEqual([
				"GET /api/config/namespaces/demo/origin_pools/pool-a",
				"GET /api/config/namespaces/demo/healthchecks/ready-a",
			]);
			expect(result.details?.reads.map(row => row.outcome)).toEqual(["verified", "verified"]);
			expect(result.details?.preview).toBeUndefined();
			const view = (expanded: boolean) =>
				JSON.stringify(guidancePresentation.result?.(result, { expanded, isPartial: false }, args));
			expect(view(false)).toContain("demo/pool-a");
			expect(view(false)).not.toContain("/healthchecks/ready-a");
			expect(view(true)).toContain("/healthchecks/ready-a");
			for (const serialized of [JSON.stringify(result), view(false), view(true)]) {
				expect(serialized).not.toContain("private-token");
				expect(serialized).not.toContain("private.example");
			}
		} finally {
			server.stop(true);
		}
	});
});
