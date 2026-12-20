import { expect, test } from "bun:test";
import { assessApplications } from "../src/services/waf-coverage";
import { CatalogSnapshot, parseSignatureIntent } from "../src/services/waf-signatures";
import fixture from "./fixtures/waf-verdicts.json";

const catalog = new CatalogSnapshot(
	fixture.base["/api/waf/attack-signatures"].version,
	fixture.base["/api/waf/attack-signatures"].attack_signatures,
);

test.each(fixture.cases)("WAF verdict matches independent evidence for $id", async ({ responses, expected }) => {
	const products = new Map(Object.entries({ ...fixture.base, ...responses }));
	const reads: string[] = [];
	const report = await assessApplications(
		fixture.namespace,
		catalog.find(fixture.signature),
		async (path, body) => {
			reads.push(path);
			if (path.startsWith("/api/ml/"))
				expect(body).toEqual({ namespace: fixture.namespace, vh_name: "fixture-host" });
			const response = products.get(path);
			if (response == null) throw Error("Fixture source unavailable");
			return response;
		},
		undefined,
		catalog.version,
		"http",
		fixture.application,
	);
	expect(report.rows.map(row => [row.kind, row.name])).toEqual([["http_loadbalancers", fixture.application]]);
	const row = report.rows[0]!;
	expect(row.verifiedSites).toEqual(expected.verifiedSites);
	expect(row.routes?.map(route => route.route)).toEqual(["Default"]);
	const match = row.routes?.[0]?.signatures[0];
	expect(match).toMatchObject({
		signature: { id: fixture.signature, accuracy: "High" },
		action: expected.configuredAction,
		status: expected.status,
		effectiveStatus: expected.effectiveStatus,
	});
	if (expected.reason) expect(match?.deploymentGap ?? match?.reason).toBe(expected.reason);
	const forbidden = new Set<string>(expected.forbiddenReads);
	expect(reads.filter(path => forbidden.has(path))).toEqual([]);
});

test("the signed replay prompt requests the same application, scope and literal signature", () => {
	expect(parseSignatureIntent(fixture.prompt)).toMatchObject({
		application: fixture.application,
		query: fixture.signature,
		scope: "http",
		coverage: true,
	});
});
