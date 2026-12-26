import { expect, test } from "bun:test";
import {
	type HealthCheckAnalysisEvidence,
	prepareHealthCheckAnalysis,
	renderHealthCheckAnalysis,
} from "../src/services/health-check-analysis";

const scope: HealthCheckAnalysisEvidence = {
	dependencies: {
		partial: false,
		resourceCounts: { "Origin Pools": 1, "HTTP Load Balancers": 2, "Service Policies": 1 },
		singleOriginPool: "pool-fixture",
		policyAttachments: [{ loadBalancer: "public-app", policy: "edge-policy", attachment: "selected" }],
		subsetSelections: [{ loadBalancer: "public-app", pool: "pool-fixture", labels: ["region=west"] }],
	},
	probeReports: { partial: false, siteCounts: { passing: 45 } },
	localStatusSites: {
		reportingSites: 45,
		checkedSites: 42,
		unavailableSites: 3,
		conditionSiteCounts: [{ condition: "Validation", result: "Success", sites: 42 }],
	},
};

test("sends every displayed Health Check section with separate scoped evidence", () => {
	const report = [
		"## [demo/ready](<https://example.console.ves.volterra.io/object>)",
		"### Used by\n\n|  |  |\n| --- | --- |\n| Origin Pools | [pool-fixture](<https://example.console.ves.volterra.io/pool>) |\n| HTTP Load Balancers | public-app, internal-app |\n| Service Policies | edge-policy |\n| Origin Server Subsets | public-app → pool-fixture · region=west |",
		"### Local Status\nChecked 42 of 45 reporting sites",
		"### Health checks by site\n45 passing",
		"| Probe | HTTP GET /ready |\n| Response timeout | 3 s |",
		"### Local Status by site\nfixture-site · 15 reports · 2026-12-30T02:33:14.000Z",
	].join("\n\n");
	const context = prepareHealthCheckAnalysis(report, scope);
	expect(context.tools).toBeUndefined();
	expect(context.messages).toHaveLength(1);
	const input = JSON.parse(String(context.messages[0]?.content));
	expect(input).toEqual({
		report: report
			.replace("[demo/ready](<https://example.console.ves.volterra.io/object>)", "demo/ready")
			.replace("[pool-fixture](<https://example.console.ves.volterra.io/pool>)", "pool-fixture"),
		evidence: scope,
	});
	expect(context.systemPrompt).toContain("Service policies are attached to the named load balancers");
	expect(context.systemPrompt).toContain("Dependency and probe coverage are independent");
});

test("preserves partial dependency coverage when zero relationships are verified", () => {
	const incomplete = {
		dependencies: { partial: true, resourceCounts: {}, policyAttachments: [], subsetSelections: [] },
		probeReports: { partial: true, siteCounts: {} },
	};
	const output = '{"summary":"Probe reports are incomplete.","usedBy":"Deployment claim without evidence."}';
	expect(renderHealthCheckAnalysis(output, [], incomplete)).toBe(
		"Probe reports are incomplete.\n\n- Dependency coverage is partial.",
	);
	expect(renderHealthCheckAnalysis('{"summary":"45 reporting sites passed."}', [], scope)).toBeUndefined();
});

test("renders the deployment footprint alongside probe and Local Status findings", () => {
	const secrets = ["example-test-credential"];
	const markdown = renderHealthCheckAnalysis(
		JSON.stringify({
			summary: "45 reported probes pass.",
			usedBy: "The probe serves 1 origin pool and 2 HTTP load balancers.",
			configuration: "3 s response timeout.",
			localStatus: "An example-test-credential [label](<remote>)",
		}),
		secrets,
		scope,
	);
	expect(markdown?.split("\n")).toEqual([
		"45 reported probes pass.",
		"",
		"- The probe serves 1 origin pool and 2 HTTP load balancers.",
		"- 3 s response timeout.",
		"- An \\[Redacted\\] \\[label\\]\\(\\<remote\\>\\)",
	]);
	expect(markdown).not.toMatch(/Utility model|example-test-credential/);
	expect(renderHealthCheckAnalysis('{"summary":"Fixture","usedBy":null}', secrets, {})).toBe("Fixture");
	expect(renderHealthCheckAnalysis("unstructured response", secrets, {})).toBeUndefined();
});
