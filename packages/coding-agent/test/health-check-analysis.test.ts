import { expect, test } from "bun:test";
import { prepareHealthCheckAnalysis, renderHealthCheckAnalysis } from "../src/services/health-check-analysis";

test("sends every displayed Health Check section and flags populated dependencies", () => {
	const report = [
		"## [demo/ready](<https://example.console.ves.volterra.io/object>)",
		"### Used by\n\n|  |  |\n| --- | --- |\n| Origin Pools | [pool-fixture](<https://example.console.ves.volterra.io/pool>) |\n| HTTP Load Balancers | public-app, internal-app |\n| Service Policies | edge-policy |\n| Origin Server Subsets | public-app → pool-fixture · region=west |",
		"### Local Status\nChecked 42 of 45 reporting sites",
		"### Health checks by site\n45 passing",
		"| Probe | HTTP GET /ready |\n| Response timeout | 3 s |",
		"### Local Status by site\nfixture-site · 15 reports · 2026-10-30T02:33:14.000Z",
	].join("\n\n");
	const { context, hasDependencies } = prepareHealthCheckAnalysis(report);
	expect(hasDependencies).toBe(true);
	expect(context.tools).toBeUndefined();
	expect(context.messages).toHaveLength(1);
	const evidence = JSON.parse(String(context.messages[0]?.content));
	expect(evidence).toEqual({
		report: report
			.replace("[demo/ready](<https://example.console.ves.volterra.io/object>)", "demo/ready")
			.replace("[pool-fixture](<https://example.console.ves.volterra.io/pool>)", "pool-fixture"),
		hasDependencies: true,
	});
	expect(context.systemPrompt).toContain("Use every substantive section of the report");
	expect(context.systemPrompt).toContain("Distinguish endpoint probe pass/fail results from Local Status");
});

test("requires a Used by finding only when the report lists resources", () => {
	const { hasDependencies } = prepareHealthCheckAnalysis(
		"## demo/ready\n\n### Used by\n\nPartial resource coverage. Some references could not be verified.",
	);
	expect(hasDependencies).toBe(false);
	const output = '{"summary":"45 reporting sites passed.","usedBy":"Deployment claim without evidence."}';
	expect(renderHealthCheckAnalysis(output, [], hasDependencies)).toBe("45 reporting sites passed.");
	expect(renderHealthCheckAnalysis('{"summary":"45 reporting sites passed."}', [], true)).toBeUndefined();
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
		true,
	);
	expect(markdown?.split("\n")).toEqual([
		"45 reported probes pass.",
		"",
		"- The probe serves 1 origin pool and 2 HTTP load balancers.",
		"- 3 s response timeout.",
		"- An \\[Redacted\\] \\[label\\]\\(\\<remote\\>\\)",
	]);
	expect(markdown).not.toMatch(/Utility model|example-test-credential/);
	expect(renderHealthCheckAnalysis('{"summary":"Fixture","usedBy":null}', secrets, false)).toBe("Fixture");
	expect(renderHealthCheckAnalysis("unstructured response", secrets, false)).toBeUndefined();
});
