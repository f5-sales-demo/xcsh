import { expect, test } from "bun:test";
import { PluginViewComponent } from "../src/modes/components/plugin-view";
import { initTheme } from "../src/modes/theme/theme";
import { assessApplications } from "../src/services/waf-coverage";
import { researchSignatures } from "../src/services/waf-research";
import { parseSignatureCommand, parseSignatureIntent, SignatureCatalog } from "../src/services/waf-signatures";
import { signatureView } from "../src/tools/waf-signatures";

const cve = "CVE-2025-55182";
const signature = (id: string, reference: string) => ({
	id,
	name: `React signature ${id}`,
	accuracy: "High",
	risk: "High",
	attack_type: "Server Side Code Injection",
	systems: ["Node.js"],
	references: [reference],
});
const first = signature("200204048", `https://www.cve.org/CVERecord?id=${cve}`);
const second = signature("200204050", cve);
const catalog = { version: "v1", attack_signatures: [first, second, signature("200204051", `${cve}0`)] };

test("index exact CVEs and all matching records; revalidate only this context", async () => {
	const cache = new SignatureCatalog();
	const snapshot = await cache.refresh("one", async () => catalog);
	expect(snapshot.find(cve).map(s => s.id)).toEqual([first.id, second.id]);
	expect(snapshot.find("system:node.js")).toHaveLength(3);
	expect(snapshot.find(first.id)).toHaveLength(1);
	expect(
		await cache.refresh("one", async path => {
			expect(path).toContain("known_version=v1");
			return { not_modified: true, attack_signatures: [] };
		}),
	).toBe(snapshot);
	await expect(
		cache.refresh("two", async path => {
			expect(path).not.toContain("known_version");
			return { not_modified: true };
		}),
	).rejects.toThrow();
	await expect(
		cache.refresh("one", async () => {
			throw Error("HTTP 403");
		}),
	).rejects.toThrow("403");
});

test("keep the scope and input of lookup and coverage questions", () => {
	expect(parseSignatureIntent(`Am I protected against ${cve}?`)).toMatchObject({ coverage: true, query: cve });
	expect(parseSignatureIntent("Is there a signature for php2shell?")).toMatchObject({
		query: "php2shell",
		nickname: true,
	});
	expect(parseSignatureIntent(`Explain how to change a WAF policy for ${cve}`)).toBeUndefined();
	expect(parseSignatureCommand("search system:Node.js --page 2 --size 50")).toMatchObject({
		query: "system:Node.js",
		page: 2,
		size: 50,
	});
	expect(() => parseSignatureCommand("list --size 20")).toThrow();
});

test("retain both published candidates for an ambiguous nickname", async () => {
	const result = await researchSignatures("alias", {
		catalog: new SignatureCatalog().refresh("test", async () => catalog),
		web: async () => ({ sources: [{ title: `alias ${cve} and CVE-2025-66478`, url: "https://example.com/notice" }] }),
		keyword: async () => ({ total: 0, records: [] }),
		record: async id => ({
			cveMetadata: { cveId: id, state: "PUBLISHED" },
			containers: { cna: { title: "alias" } }, // codespell:ignore cna
		}),
	});
	expect(result.candidates.map(c => c.id)).toEqual([cve, "CVE-2025-66478"]);
	expect(result.clarify).toBe(true);
});

test("fold owned hosts and evaluate shared policy, overrides, exclusions, staging and partial reads", async () => {
	const root = "/api/config/namespaces/demo/";
	const policy = "/api/config/namespaces/shared/app_firewalls/protect";
	const ref = { name: "protect", namespace: "shared" };
	const seen: string[] = [];
	const data: Record<string, unknown> = {
		[`${root}http_loadbalancers`]: { items: [{ name: "shop" }, { name: "restricted" }, { name: "single" }] },
		[`${root}cdn_loadbalancers`]: { items: [], errors: ["incomplete"] },
		[`${root}virtual_hosts`]: {
			items: [{ name: "generated", owner_view: { kind: "http_loadbalancer", name: "shop", namespace: "demo" } }],
		},
		[`${root}http_loadbalancers/shop`]: {
			spec: { app_firewall: ref, routes: [{ simple_route: { advanced_options: { disable_waf: {} } } }] },
		},
		[`${root}http_loadbalancers/single`]: {
			spec: {
				app_firewall: ref,
				waf_exclusion_rules: [
					{
						any_domain: {},
						any_path: {},
						app_firewall_detection_control: { exclude_signature_contexts: [{ signature_id: first.id }] },
					},
				],
			},
		},
		[`${root}virtual_hosts/generated/active_staged_signatures`]: {
			release_signatures: [{ added_signature_ids: [second.id] }],
		},
		[policy]: {
			spec: {
				blocking: {},
				detection_settings: {
					signature_selection_setting: { only_high_accuracy_signatures: {} },
					stage_new_signatures: {},
					disable_suppression: {},
				},
			},
		},
	};
	const report = await assessApplications("demo", [first, second], async p => {
		seen.push(p);
		if (!(p in data)) throw Error("HTTP 403");
		return data[p];
	});
	expect(report.rows).toHaveLength(3);
	expect(report.warnings.length).toBeGreaterThan(0);
	const shop = report.rows.find(r => r.name === "shop")!;
	expect(shop.status).toBe("Mixed by route or signature");
	expect(shop.evidence.join(" ")).toContain("staged");
	expect(report.rows.find(r => r.name === "restricted")?.status).toBe("Unknown");
	expect(report.rows.find(r => r.name === "single")?.evidence.join(" ")).toContain("exclu");
	expect(seen.filter(p => p === policy)).toHaveLength(1);
});

test("route the transcript's vulnerability nickname and context-bound follow-up", () => {
	expect(parseSignatureIntent("is there a signature available for the php2shell vulnerability")).toMatchObject({
		query: "php2shell",
		nickname: true,
	});
	expect(parseSignatureIntent("Am I protected?")).toMatchObject({ coverage: true, previous: true });
	expect(parseSignatureIntent("show git signatures")).toBeUndefined();
	expect(parseSignatureCommand("coverage CVE-2025-55182 --app store")).toMatchObject({ application: "store" });
});

test("distinguish an explicit alias from a search-only candidate or alias substring", async () => {
	const reason = async (title: string) =>
		(
			await researchSignatures("Alias", {
				catalog: new SignatureCatalog().refresh("test", async () => catalog),
				web: async () => ({ sources: [{ url: "https://example.org/advisory", title: "Alias CVE-2025-55182" }] }),
				keyword: async () => ({ total: 0, records: [] }),
				record: async () => ({ cveMetadata: { cveId: cve, state: "PUBLISHED" }, containers: { cna: { title } } }), // codespell:ignore cna
			})
		).candidates[0]?.reason;
	expect(await reason("Issue also called Alias")).toContain("names");
	expect(await reason("Different vulnerability")).toContain("web search");
	expect(await reason("AliasTwo vulnerability")).toContain("web search");
});

test("verify deployment only for a reporting application site at the exact successful catalog version", async () => {
	const root = "/api/config/namespaces/demo/";
	const status = "?response_format=GET_RSP_FORMAT_STATUS";
	const cdn = `${root}cdn_loadbalancers/store`;
	const fixtures: Record<string, unknown> = {
		[`${root}cdn_loadbalancers`]: { items: [{ name: "store" }] },
		[`${root}virtual_hosts`]: { items: [] },
		[`${root}http_loadbalancers`]: { items: [] },
		[cdn]: { spec: { app_firewall: { name: "shared", namespace: "shared" } } },
		[cdn + status]: {
			status: ["a", "b", "c"].map(site => ({ cdn_site_status: { site, status: "DEPLOYMENT_STATUS_DEPLOYED" } })),
		},
		"/api/config/namespaces/shared/app_firewalls/shared": {
			spec: {
				blocking: {},
				detection_settings: {
					signature_selection_setting: { signature_settings_by_accuracy: { high_accuracy_action: "SIG_REPORT" } },
					disable_staging: {},
					disable_suppression: {},
				},
			},
		},
	};
	for (const [site, version, state] of [
		["a", "v1", "SUCCESS"],
		["b", "v0", "SUCCESS"],
		["c", "v1", "IN_PROGRESS"],
	]) {
		fixtures[`/api/config/namespaces/system/sites/${site}${status}`] = {
			status: [{ waf_signatures_status: { deployment_state: state, deployed_version: version } }],
		};
	}
	const result = await assessApplications("demo", [first], async p => fixtures[p], undefined, "v1");
	expect(result.rows[0]?.verifiedSites).toEqual(["a"]);
	expect(result.rows[0]?.status).toBe("Monitoring or staged");
});

test("resolve standalone virtual-host routes, inherited settings and all-signature exclusions", async () => {
	const root = "/api/config/namespaces/demo/";
	const fixtures: Record<string, unknown> = {
		[`${root}http_loadbalancers`]: { items: [] },
		[`${root}cdn_loadbalancers`]: { items: [] },
		[`${root}virtual_hosts`]: { items: [{ name: "plain" }, { name: "tcp" }] },
		[`${root}virtual_hosts/plain`]: {
			spec: {
				type: "HTTP_LOAD_BALANCER",
				routes: [{ name: "routes", namespace: "shared" }],
				waf_type: { app_firewall: { app_firewall: [{ name: "policy" }] } },
			},
		},
		[`${root}virtual_hosts/tcp`]: { spec: { type: "TCP_LOAD_BALANCER" } },
		[`${root}virtual_hosts/plain/active_staged_signatures`]: { release_signatures: [] },
		[`${root}app_firewalls/policy`]: {
			spec: {
				blocking: {},
				detection_settings: {
					signature_selection_setting: { default_signature_setting: {} },
					disable_staging: {},
					disable_suppression: {},
				},
			},
		},
		"/api/config/namespaces/shared/routes/routes": {
			spec: {
				routes: [{ waf_type: { inherit_waf: {} }, waf_exclusion_policy: { name: "skip", namespace: "shared" } }],
			},
		},
		"/api/config/namespaces/shared/waf_exclusion_policys/skip": {
			spec: {
				waf_exclusion_rules: [
					{
						any_domain: {},
						any_path: {},
						app_firewall_detection_control: { exclude_signature_contexts: [{ signature_id: 0 }] },
					},
				],
			},
		},
	};
	const report = await assessApplications("demo", [first], async path => fixtures[path]);
	expect(report.rows).toHaveLength(1);
	expect(report.rows[0]?.status).toBe("Mixed by route or signature");
	expect(report.rows[0]?.evidence.join(" ")).toContain("Configured to block");
	expect(report.rows[0]?.evidence.join(" ")).toContain("excluded by WAF rule");
});

test("show full IDs at narrow widths and reveal details on expansion", async () => {
	await initTheme();
	const report = { summary: "2 matching signatures", notes: [], show: false, signatures: [first, second] };
	const component = (expanded: boolean) =>
		new PluginViewComponent(width => signatureView(report, expanded, width), expanded);
	for (const width of [40, 72, 148]) {
		const lines = component(false).render(width);
		expect(lines.join("\n")).toContain(first.id);
		expect(lines.join("\n")).toContain(second.id);
		expect(lines.join("\n")).not.toContain("Last update");
	}
	expect(component(true).render(72).join("\n")).toContain("Last update");
});

test("inherited service policies and shared legacy rule reads preserve uncertainty", async () => {
	const root = "/api/config/namespaces/demo/";
	const fixtures: Record<string, unknown> = {
		[`${root}http_loadbalancers`]: { items: [{ name: "store" }] },
		[`${root}cdn_loadbalancers`]: { items: [] },
		[`${root}virtual_hosts`]: { items: [] },
		[`${root}http_loadbalancers/store`]: {
			spec: { app_firewall: { name: "policy" }, service_policies_from_namespace: {} },
		},
		[`${root}service_policy_sets`]: { items: [{ name: "set" }] },
		[`${root}service_policy_sets/set`]: { spec: { policies: [{ name: "policy", namespace: "shared" }] } },
		"/api/config/namespaces/shared/service_policys/policy": {
			spec: { legacy_rule_list: { rules: [{ name: "exception" }] } },
		},
		"/api/config/namespaces/shared/service_policy_rules/exception": {
			spec: { waf_action: { waf_skip_processing: {} } },
		},
		[`${root}app_firewalls/policy`]: {
			spec: {
				blocking: {},
				detection_settings: {
					signature_selection_setting: { only_high_accuracy_signatures: {} },
					disable_staging: {},
					disable_suppression: {},
				},
			},
		},
	};
	const result = await assessApplications("demo", [first], async path => fixtures[path]);
	expect(result.rows[0]?.status).toBe("Unknown");
	expect(result.rows[0]?.evidence.join(" ")).toContain("Service policy policy");
});
