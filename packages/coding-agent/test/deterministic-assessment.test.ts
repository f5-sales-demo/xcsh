import { expect, test, vi } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAssessment } from "../src/services/waf-assessment";
import type { AssessmentRequest } from "../src/services/waf-assessment-snapshot";

test("replays F5 evidence offline with the original evaluation time and scope", async () => {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-assessment-test-"));
	const snapshotOut = join(dir, "evidence.json");
	const input = {
		operation: "waf coverage",
		query: "10001",
		scope: { context: "demo-context", namespace: "demo", application: "http_loadbalancers/app" },
	} satisfies AssessmentRequest;
	const namespace = "/api/config/namespaces/demo";
	const replies: Record<string, unknown> = {
		"/api/waf/attack-signatures": {
			version: "demo-catalog",
			attack_signatures: [{ id: "10001", name: "Fixture rule", accuracy: "high" }],
		},
		[`${namespace}/http_loadbalancers`]: { items: [{ name: "app" }] },
		[`${namespace}/cdn_loadbalancers`]: { items: [] },
		[`${namespace}/virtual_hosts`]: { items: [] },
		[`${namespace}/http_loadbalancers/app`]: {
			spec: {
				app_firewall: { name: "policy" },
				waf_exclusion_rules: [
					{
						waf_skip_processing: {},
						any_domain: {},
						any_path: {},
						expiration_timestamp: "2025-01-02T00:00:00.000Z",
					},
				],
			},
		},
		[`${namespace}/app_firewalls/policy`]: {
			spec: {
				blocking: {},
				detection_settings: { disable_suppression: {}, disable_staging: {} },
			},
		},
	};
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("network disabled"));
	const read = vi.fn(async (path: string) => replies[path]);
	const resolver = vi.fn(async () => ({ read, privateValues: ["fixture-token"] }));
	try {
		const before = await runAssessment(
			input,
			{ snapshotOut },
			{
				now: () => Date.parse("2025-01-01T00:00:00.000Z"),
				resolveReader: resolver,
			},
		);
		expect(before.coverage?.rows[0]?.status).toBe("WAF disabled or signature excluded");
		const later = { now: () => Date.parse("2025-01-03T00:00:00.000Z"), resolveReader: resolver };
		const after = await runAssessment(input, { snapshotIn: snapshotOut }, later);
		expect(JSON.stringify(after)).toBe(JSON.stringify(before));
		expect(resolver).toHaveBeenCalledTimes(1);
		expect(fetch).not.toHaveBeenCalled();
		expect((await stat(snapshotOut)).mode & 0o077).toBe(0);
		expect(await readFile(snapshotOut, "utf8")).not.toContain("fixture-token");
		await expect(runAssessment({ ...input, query: "10002" }, { snapshotIn: snapshotOut })).rejects.toThrow(
			"criteria",
		);
		await expect(
			runAssessment({ ...input, scope: { ...input.scope, context: "other" } }, { snapshotIn: snapshotOut }),
		).rejects.toThrow("scope");
		await expect(
			runAssessment({ operation: "cve search", query: "10001" }, { snapshotIn: snapshotOut }),
		).rejects.toThrow("operation");
	} finally {
		fetch.mockRestore();
		await rm(dir, { recursive: true, force: true });
	}
});

test("CVE research uses public record evidence and can replay it without network access", async () => {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-cve-test-"));
	const snapshotOut = join(dir, "evidence.json");
	const id = "CVE-2099-10000";
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			Response.json({
				cveMetadata: { cveId: id, state: "PUBLISHED" },
				containers: { cna: { title: "Fixture CVE" } }, // codespell:ignore cna
			}),
		)
		.mockRejectedValue(Error("network disabled"));
	try {
		const request = { operation: "cve search", query: id } as const;
		const result = await runAssessment(request, { snapshotOut });
		expect(result.sources.cve).toBe("available");
		expect(result.candidates?.[0]).toMatchObject({ id, published: true, matched: true });
		expect(JSON.stringify(await runAssessment(request, { snapshotIn: snapshotOut }))).toEqual(JSON.stringify(result));
		expect(fetch).toHaveBeenCalledTimes(1);
	} finally {
		fetch.mockRestore();
		await rm(dir, { recursive: true, force: true });
	}
});
