import { expect, test } from "bun:test";
import {
	fallbackHealthCheckAnalysis,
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
	probeSettings: { Probe: "HTTP GET /ready", "Response timeout": "3 s" },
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
		evidence: {
			...scope,
			dependencies: { ...scope.dependencies, partial: undefined },
			probeReports: { ...scope.probeReports, partial: undefined },
			probeResultText: "45 reporting sites passed.",
			usedByText: "Used by 1 origin pool (pool-fixture) and 2 HTTP load balancers.",
			localStatusText:
				"Local Status checked 42 of 45 reporting sites. All checked sites reported Validation Success.",
		},
	});
	expect(context.systemPrompt).toContain("A load balancer selects a policy or inherits it");
	expect(context.systemPrompt).toContain("reporting sites");
});

test("preserves partial dependency coverage when zero relationships are verified", () => {
	const incomplete = {
		dependencies: { partial: true, resourceCounts: {}, policyAttachments: [], subsetSelections: [] },
		probeReports: { partial: true, siteCounts: {} },
	};
	const output = '{"summary":"Probe reports are incomplete.","usedBy":"Deployment claim without evidence."}';
	const input = prepareHealthCheckAnalysis("Partial site and dependency coverage.", incomplete);
	expect(JSON.parse(String(input.messages[0]?.content)).evidence).toEqual({
		...incomplete,
		probeResultText: "Probe outcomes could not be verified. Probe coverage is partial.",
	});
	expect(renderHealthCheckAnalysis(output, [], incomplete)).toBe(
		"Probe reports are incomplete.\n\n- Dependency coverage is partial.",
	);
	expect(renderHealthCheckAnalysis('{"summary":"45 reporting sites passed."}', [], scope)).toBeUndefined();
});

test("grounds a single-site Local Status finding in the site's displayed conditions", () => {
	const report = [
		"### Local Status · edge-east",
		"|  |  |\n| --- | --- |\n| Validation | Success |\n| Operational | Incomplete · VER is not master |",
		"### Health checks by site",
		"Partial site coverage.",
	].join("\n\n");
	const input = prepareHealthCheckAnalysis(report, {});
	expect(JSON.parse(String(input.messages[0]?.content)).evidence.localStatusText).toBe(
		"edge-east reported Validation Success and Incomplete (VER is not master).",
	);
});

test("renders the deployment footprint alongside probe and Local Status findings", () => {
	const secrets = ["example-test-credential"];
	const markdown = renderHealthCheckAnalysis(
		JSON.stringify({
			summary: "45 reported probes pass.",
			usedBy: "The probe serves 1 origin pool and 2 HTTP load balancers.",
			relationships: "public-app uses edge-policy and selects pool-fixture with region=west.",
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
		"- public-app uses edge-policy and selects pool-fixture with region=west.",
		"- 3 s response timeout.",
		"- An \\[Redacted\\] \\[label\\]\\(\\<remote\\>\\)",
	]);
	expect(markdown).not.toMatch(/Utility model|example-test-credential/);
	expect(renderHealthCheckAnalysis('{"summary":"Fixture","usedBy":null}', secrets, {})).toBe("Fixture");
	expect(renderHealthCheckAnalysis("unstructured response", secrets, {})).toBeUndefined();
});

test("grounds a provider-independent fallback in each verified evidence population", () => {
	const report = fallbackHealthCheckAnalysis("## Health Check", ["hidden-token"], {
		probeReports: { partial: true, siteCounts: { passing: 2, failing: 1 }, failureReasons: ["timeout"] },
		probeSettings: { Probe: "HTTP GET /ready", Interval: "5 seconds", "Host header": "hidden-token" },
		localStatusSites: {
			reportingSites: 4,
			checkedSites: 1,
			unavailableSites: 3,
			conditionSiteCounts: [{ condition: "Operational", result: "Ready", sites: 1 }],
		},
	});
	expect(report).toContain("Reporting sites included 2 passing and 1 failing.");
	expect(report).toContain("Probe coverage is partial.");
	expect(report).toContain("Local Status checked 1 of 4 reporting sites.");
	expect(report).toContain("Probe: HTTP GET /ready");
	expect(report).toContain("\\[Redacted\\]");
	expect(report).not.toContain("hidden-token");
});

test("labels missing site-level outcomes as unavailable", () => {
	expect(fallbackHealthCheckAnalysis("## Health Check", [], {})).toBe("Site-level probe outcomes are unavailable.");
});
