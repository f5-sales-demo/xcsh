import { expect, test } from "bun:test";
import { PluginViewComponent } from "../src/modes/components/plugin-view";
import { initTheme } from "../src/modes/theme/theme";
import { lookupWafEvidence } from "../src/services/waf-evidence";
import { CatalogSnapshot, parseSignatureCommand } from "../src/services/waf-signatures";
import { type SignatureReport, signatureView } from "../src/tools/waf-signatures";

const namespace = "example";
const request = {
	requestId: "cdb48d27-77d9-40c9-bafb-67bc90e97765",
	start: "2026-01-01T10:00:00Z",
	end: "2026-01-01T10:10:00Z",
};
const application = "shop";
const host = "ves-io-http-loadbalancer-shop";
const readConfig = async (path: string) => {
	if (path.endsWith("/http_loadbalancers")) return { items: [{ name: application, namespace, uid: "lb-1" }] };
	if (path.endsWith("/cdn_loadbalancers")) return { items: [] };
	if (path.endsWith("/virtual_hosts"))
		return {
			items: [
				{
					name: host,
					namespace,
					owner_view: { kind: "http_loadbalancer", name: application, namespace, uid: "lb-1" },
				},
				{
					name: "unrelated",
					namespace,
					owner_view: { kind: "http_loadbalancer", name: application, namespace, uid: "lb-2" },
				},
			],
		};
	throw Error("Unexpected configuration read");
};
const catalog = async () =>
	new CatalogSnapshot("v1", [
		{
			id: "100000001",
			name: "Fixture signature",
			risk: "Medium",
			accuracy: "High",
			attack_type: "Fixture",
		},
	]);
const event = {
	namespace,
	req_id: request.requestId,
	vh_name: host,
	time: "2026-01-01T10:05:00.000Z",
	sec_event_type: "waf_sec_event",
	site: "test-site",
	action: "report",
	recommended_action: "block",
	req_risk: "high",
	risk_score_info: { score: 8.7, epss: 0, cve: "CVE-2021-44228", source: "CVSS", confidentiality_impact: "HIGH" },
	signatures: [
		{ id: "100000001", state: "Enabled", risk: "High" },
		{ id: "100000002", state: "Staged" },
	],
	violations: [{ name: "VIOL_FILETYPE", matching_info: "private-request-data" }],
};

test("requests exact namespace, request ID and owned virtual host in the supplied UTC window", async () => {
	const parsed = parseSignatureCommand(
		`evidence --app ${application} --request-id ${request.requestId} --start ${request.start} --end ${request.end}`,
	);
	expect(parsed).toEqual({ query: "", application, evidence: request });
	expect(() => parseSignatureCommand("evidence --app shop --app another")).toThrow();
	const evidence = await lookupWafEvidence(
		namespace,
		application,
		request,
		readConfig,
		async (path, body) => {
			expect(path).toBe("/api/data/namespaces/example/app_security/events");
			expect(body).toMatchObject({
				namespace,
				query: `{req_id="${request.requestId}",vh_name="${host}"}`,
				start_time: request.start,
				end_time: request.end,
			});
			return { events: [JSON.stringify(event)], total_hits: "1" };
		},
		catalog,
	);
	expect(evidence.status).toBe("observed");
	expect(evidence.event).toMatchObject({
		action: "report",
		recommendedAction: "block",
		requestRisk: "high",
		score: 8.7,
		scoreComponents: { EPSS: "0", "Confidentiality impact": "HIGH" },
		violations: ["VIOL_FILETYPE"],
		signatures: [
			{ id: "100000001", catalogRisk: "Medium", state: "Enabled" },
			{ id: "100000002", state: "Staged" },
		],
	});
	expect(JSON.stringify(evidence)).not.toContain("private-request-data");
	await initTheme(false);
	const report: SignatureReport = { summary: "Evidence", show: false, signatures: [], notes: [], evidence };
	for (const saved of [report, JSON.parse(JSON.stringify(report)) as SignatureReport]) {
		const card = new PluginViewComponent(() => signatureView(saved, false), false);
		for (const width of [77, 154]) {
			const rendered = Bun.stripANSI(card.render(width).join("\n")).replace(/\s+/g, " ");
			for (const finding of [
				"Actual action",
				"Recommended action",
				"Request risk level",
				"Security-event score",
				"Signature risk label Medium",
				"Catalog unresolved",
				"VIOL_FILETYPE",
			])
				expect(rendered).toContain(finding);
			expect(rendered).not.toContain("Lookup diagnostics");
		}
	}
	expect(JSON.stringify(signatureView(report, true))).toContain("Lookup diagnostics");
});

test("distinguishes missing, ambiguous and unavailable evidence without inferring action or score", async () => {
	const look = (readEvents: Parameters<typeof lookupWafEvidence>[4]) =>
		lookupWafEvidence(namespace, application, request, readConfig, readEvents, catalog);
	expect((await look(async () => ({ events: [{ ...event, vh_name: "unrelated" }], total_hits: 1 }))).status).toBe(
		"missing",
	);
	expect((await look(async () => ({ events: [event, event], total_hits: 2 }))).status).toBe("ambiguous");
	expect((await look(async () => ({ events: [event], total_hits: "3" }))).status).toBe("ambiguous");
	const timeout = await look(async () => {
		throw new DOMException("Request timeout", "TimeoutError");
	});
	expect(timeout.status).toBe("unavailable");
	expect(timeout.event).toBeUndefined();
	const missingRisk = await look(async () => ({
		events: [{ ...event, action: undefined, req_risk: undefined, risk_score_info: { score: "0" } }],
		total_hits: 1,
	}));
	expect(missingRisk.event?.action).toBeUndefined();
	expect(missingRisk.event?.requestRisk).toBeUndefined();
	expect(missingRisk.event?.score).toBeUndefined();
	await expect(
		lookupWafEvidence(
			namespace,
			application,
			{ ...request, start: "2026-02-31T00:00:00Z" },
			readConfig,
			async () => {
				throw Error("Must not read");
			},
			catalog,
		),
	).rejects.toThrow("UTC timestamps");
});

test("shows observed blocking when the exact owned request has a block action", async () => {
	const evidence = await lookupWafEvidence(
		namespace,
		application,
		request,
		readConfig,
		async () => ({
			events: [{ ...event, action: "block", recommended_action: "report" }],
			total_hits: 1,
		}),
		catalog,
	);
	expect(evidence.status).toBe("observed");
	expect(evidence.event?.action).toBe("block");
	expect(
		JSON.stringify(signatureView({ summary: "Evidence", show: false, signatures: [], notes: [], evidence }, false)),
	).toContain('"Actual action":"block"');
});

test.each([
	{ name: "malformed sibling record", events: [{ ...event, action: "block" }, null], total: 2 },
	{ name: "contradictory hit count", events: [{ ...event, action: "block" }], total: 0 },
	{ name: "malformed hit count", events: [{ ...event, action: "block" }], total: "unknown" },
])("withholds an observed verdict when the event page has a $name", async ({ events, total }) => {
	const evidence = await lookupWafEvidence(
		namespace,
		application,
		request,
		readConfig,
		async () => ({ events, total_hits: total }),
		catalog,
	);
	expect(evidence.status).toBe("unavailable");
	expect(evidence.event).toBeUndefined();
});
