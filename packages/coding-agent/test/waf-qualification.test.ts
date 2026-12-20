import { expect, spyOn, test } from "bun:test";
import type { CoverageReport } from "../src/services/waf-coverage";
import type { WafEvidence } from "../src/services/waf-evidence";
import { type ProtectionTarget, qualifyWafProtection } from "../src/services/waf-qualification";
import { CatalogSnapshot, parseSignatureCommand } from "../src/services/waf-signatures";
import type { ToolSession } from "../src/tools";
import { signatureView, WafSignaturesTool } from "../src/tools/waf-signatures";
import fixture from "./fixtures/waf-verdicts.json";

const [signature] = new CatalogSnapshot("catalog", [{ id: "200000001", name: "fixture", accuracy: "High" }]).entries;
const targets: ProtectionTarget[] = [{ id: "CVE-2026-109618", signatures: [signature!] }];
const event: WafEvidence = {
	status: "observed",
	namespace: "example",
	application: "http_loadbalancers/shop",
	request: { requestId: "fixture", start: "fixture", end: "fixture" },
	diagnostics: [],
	event: {
		time: "2026-01-01T00:00:00Z",
		virtualHost: "fixture",
		site: "edge",
		type: "waf_sec_event",
		action: "block",
		signatures: [{ id: signature!.id }],
		scoreComponents: {},
		violations: [],
	},
};
const matching = {
	signature: signature!,
	action: "SIG_BLOCK",
	status: "Configured to block",
	reason: "blocking policy and selected accuracy",
};
const coverage: CoverageReport = {
	warnings: [],
	rows: [
		{
			name: "shop",
			kind: "http_loadbalancers",
			status: matching.status,
			evidence: [],
			verifiedSites: ["edge"],
			routes: [
				{
					route: "Default",
					policy: "example/policy",
					settings: {
						mode: "Blocking",
						selection: "Custom",
						actions: { high: "SIG_BLOCK", medium: "SIG_BLOCK", low: "SIG_IGNORE" },
						attackTypes: "Default",
						disabledTypes: [],
						staging: "Disabled",
						stagingDisabled: true,
						suppression: "Disabled",
						aiThreshold: "Disabled",
						warnings: [],
					},
					signatures: [matching],
				},
			],
		},
	],
};

test("qualify Yes when configuration and an actual matching block corroborate each other", () => {
	const result = qualifyWafProtection(coverage, event, targets);
	expect(result).toMatchObject({
		verdict: "yes",
		scope: "example · http_loadbalancers/shop · Default · edge",
		configuration: [expect.stringContaining("signature 200000001 · High SIG_BLOCK")],
		traffic: expect.stringContaining("actual WAF action block"),
	});
});

test("qualify No with remediation tied to the policy and actual report action", () => {
	const report = structuredClone(coverage);
	report.rows[0]!.routes![0]!.signatures = [
		{ ...matching, action: "SIG_REPORT", status: "Monitoring or staged", reason: "signature action is report only" },
	];
	const result = qualifyWafProtection(report, { ...event, event: { ...event.event!, action: "report" } }, targets);
	expect(result).toMatchObject({
		verdict: "no",
		traffic: expect.stringContaining("actual WAF action report"),
		remediation: ["Set the High accuracy action to Block on example/policy."],
	});
});

test.each([
	{ name: "recommended block alone", event: { ...event.event!, action: "report", recommendedAction: "block" } },
	{ name: "missing serving site", event: { ...event.event!, site: undefined } },
	{ name: "wrong signature", event: { ...event.event!, signatures: [{ id: "200000002" }] } },
	{ name: "non-WAF event", event: { ...event.event!, type: "other" } },
])("fail qualification for a $name", ({ event: observed }) => {
	expect(
		qualifyWafProtection(
			coverage,
			{ ...event, event: { ...observed, signatures: [...observed.signatures] } },
			targets,
		).verdict,
	).toBe("failed");
});

test("requires matching traffic for every requested CVE", () => {
	const [other] = new CatalogSnapshot("catalog", [{ id: "200000002", name: "other", accuracy: "High" }]).entries;
	expect(
		qualifyWafProtection(coverage, event, [...targets, { id: "CVE-2026-109619", signatures: [other!] }]).verdict,
	).toBe("failed");
});

const exactRequest = {
	requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	start: "2026-01-01T00:00:00Z",
	end: "2026-01-01T00:10:00Z",
};
const session = {
	getSessionId: () => "qualification-test",
	settings: {
		get: (key: string) =>
			key === "xcsh.contextAuthority"
				? "context"
				: key === "bash.environment"
					? {
							XCSH_API_URL: "https://tenant.test",
							XCSH_API_TOKEN: "fixture-only",
							XCSH_NAMESPACE: fixture.namespace,
						}
					: undefined,
	},
} as unknown as ToolSession;

test.each([
	{ expected: "yes", action: "block", site: "edge-a", configured: "SIG_BLOCK" },
	{ expected: "no", action: "report", site: "edge-a", configured: "SIG_REPORT" },
	{ expected: "failed", action: "block", site: undefined, configured: "SIG_BLOCK" },
])("qualifies $expected through the actual tool and card", async ({ expected, action, site, configured }) => {
	const products = new Map<string, unknown>(Object.entries(fixture.base));
	const root = `/api/config/namespaces/${fixture.namespace}`;
	const firewall = `${root}/app_firewalls/fixture-policy`;
	const policy = structuredClone(fixture.base["/api/config/namespaces/example-lab/app_firewalls/fixture-policy"]);
	products.set(firewall, {
		spec: {
			...policy.spec,
			detection_settings: {
				...policy.spec.detection_settings,
				signature_selection_setting: { signature_settings_by_accuracy: { high_accuracy_action: configured } },
			},
		},
	});
	const read = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const url = new URL(String(input));
		expect(url.hostname).toBe("tenant.test");
		if (url.pathname.endsWith("/app_security/events")) {
			const body = JSON.parse(String(init?.body));
			expect(body.query).toBe(`{req_id="${exactRequest.requestId}",vh_name="fixture-host"}`);
			return Response.json({
				events: [
					{
						namespace: fixture.namespace,
						req_id: exactRequest.requestId,
						vh_name: "fixture-host",
						time: "2026-01-01T00:05:00Z",
						sec_event_type: "waf_sec_event",
						action,
						site,
						authority: "fixture.test",
						method: "GET",
						req_path: "/fixture?private=value",
						signatures: [{ id: fixture.signature }],
					},
				],
				total_hits: 1,
			});
		}
		const payload = products.get(url.pathname + url.search);
		return payload ? Response.json(payload) : new Response(null, { status: 404 });
	};
	using mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(read, { preconnect: fetch.preconnect }));
	const tool = new WafSignaturesTool(session);
	const args = parseSignatureCommand(
		`qualify --app ${fixture.application} --request-id ${exactRequest.requestId} --start ${exactRequest.start} --end ${exactRequest.end} ${fixture.signature}`,
	);
	const result = await tool.execute("qualify-test", args);
	expect(result.details?.qualification?.verdict).toBe(expected);
	const terminal = JSON.stringify(signatureView(result.details!, false));
	expect(terminal).not.toContain("private=value");
	if (expected === "no") {
		expect(terminal).toContain("Set the High accuracy action to Block on example-lab/fixture-policy.");
		expect(JSON.stringify(result.content)).toContain("Remediation:");
	}
	if (expected === "yes") expect(terminal).toContain("actual WAF action block");
	if (expected === "failed") expect(terminal).toContain("Qualification failed");
	expect(mock).toHaveBeenCalled();
});
