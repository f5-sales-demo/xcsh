import { expect, test } from "bun:test";
import { healthCheckAnalysisContext, renderHealthCheckAnalysis } from "../src/services/health-check-analysis";

test("uses the whole Health Check report with its display labels as the only model input", () => {
	const report = [
		"## [demo/ready](<https://example.console.ves.volterra.io/object>)",
		"### Used by\npool-fixture",
		"### Local Status\nChecked 42 of 45 reporting sites",
		"### Health checks by site\n45 passing",
		"| Probe | HTTP GET /ready |",
		"### Local Status by site\nfixture-site · 15 reports · 2026-10-30T02:33:14.000Z",
	].join("\n\n");
	const context = healthCheckAnalysisContext(report);
	expect(context.tools).toBeUndefined();
	expect(context.messages).toHaveLength(1);
	const evidence = JSON.parse(String(context.messages[0]?.content));
	expect(evidence).toEqual({
		report: report.replace("[demo/ready](<https://example.console.ves.volterra.io/object>)", "demo/ready"),
	});
	expect(context.systemPrompt).toContain("Distinguish endpoint probe pass/fail results from Local Status");
});

test("renders structured analysis as escaped text and omits empty sections", () => {
	const secrets = ["example-test-credential"];
	const markdown = renderHealthCheckAnalysis(
		JSON.stringify({
			summary: "45 reported probes pass.",
			findings: ["An example-test-credential [label](<remote>)", 123],
		}),
		secrets,
		"demo-provider/fast",
	);
	expect(markdown).toContain("Utility model · demo-provider/fast");
	expect(markdown).toContain("45 reported probes pass.");
	expect(markdown).toContain("\\[Redacted\\]");
	expect(markdown).toContain("\\[label\\]\\(\\<remote\\>\\)");
	expect(markdown).not.toMatch(/example-test-credential|123/);
	expect(renderHealthCheckAnalysis('{"summary":"Fixture","findings":[]}', secrets, "demo-provider/fast")).toBe(
		"Fixture\n\nUtility model · demo-provider/fast",
	);
	expect(renderHealthCheckAnalysis("unstructured response", secrets, "demo-provider/fast")).toBeUndefined();
});
