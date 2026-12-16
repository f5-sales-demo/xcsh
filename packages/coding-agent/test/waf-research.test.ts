import { expect, spyOn, test } from "bun:test";
import { researchSignatures } from "../src/services/waf-research";
import { parseSignatureIntent, SignatureCatalog } from "../src/services/waf-signatures";
import type { ToolSession } from "../src/tools";
import { signatureView, WafSignaturesTool } from "../src/tools/waf-signatures";

const id = "CVE-2025-12001";
const other = "CVE-2025-12002";
const advisory = "https://my.f5.com/manage/s/article/K12345678";
const published = (
	cveId: string,
	title: string,
	versions: Record<string, string>[] = [{ version: "4.2", status: "affected" }],
) => {
	const authority = {
		title,
		affected: [{ vendor: "Example", product: "River Server", versions }],
		references: [{ url: advisory, tags: ["vendor-advisory"] }],
	};
	return {
		cveMetadata: { cveId, state: "PUBLISHED" },
		containers: { cna: authority }, // codespell:ignore cna
	};
};
const snapshot = () =>
	new SignatureCatalog().refresh("test", async () => ({
		version: "current",
		attack_signatures: [
			{ id: "200000001", name: "River Server 4.2", references: [id] },
			{ id: "200000002", name: "Another signature", references: [advisory] },
			{ id: "200000003", name: "River Server 4.2 symptom" },
		],
	}));

test("route verbatim, multiword and version-qualified descriptions and retain follow-ups", () => {
	for (const [input, query, coverage] of [
		["am I protected for php2shell", "php2shell", true],
		["is there a signature to block the log4j vulnerabilty", "log4j", false], // codespell:ignore vulnerabilty
		[
			"find signatures for Example River Server 4.2 request parsing",
			"Example River Server 4.2 request parsing",
			false,
		],
		["is there a signature for River Server in our namespace private-lab?", "River Server", false],
	] as const)
		expect(parseSignatureIntent(input)).toMatchObject({ query, coverage, nickname: true });
	expect(parseSignatureIntent("is there a signature for it?")).toMatchObject({ previous: true });
});

test("correlate explicit, advisory and text evidence independently of description certainty", async () => {
	const result = await researchSignatures("River Server 4.2", {
		catalog: snapshot(),
		web: async () => ({
			sources: [],
			citations: [{ title: "River Server advisory", url: advisory, citedText: other }],
		}),
		keyword: async () => ({ total: 1, records: [published(id, "River Server vulnerability")] }),
		record: async cve => published(cve, "River Server vulnerability"),
	});
	expect(result.candidates.map(c => c.id).sort()).toEqual([id, other]);
	const first = result.candidates.find(c => c.id === id)!;
	expect(first.reason).toMatch(/4.2/);
	expect(first.associations.map(m => [m.signature.id, m.basis])).toEqual([
		["200000001", "Explicit CVE reference"],
		["200000002", "F5 advisory"],
		["200000003", "Catalog text"],
	]);
	expect(result.candidates.find(c => c.id === other)?.links).toContain(advisory);
});

test("one source failure keeps literal matches and published candidates from other sources", async () => {
	const unavailable = async () => {
		throw Error("disabled");
	};
	const result = await researchSignatures("River Server 4.2", {
		catalog: snapshot(),
		web: unavailable,
		keyword: async () => ({ total: 0, records: [] }),
		record: unavailable,
	});
	expect(result.literal.map(s => s.id)).toContain("200000003");
	expect(result.notes.join(" ")).toMatch(/web search.*unavailable/i);
	expect(result.notes.join(" ")).toContain("0 keyword");
	expect(result.notes.join(" ")).toContain("publication");
	const independent = await researchSignatures("River Server", {
		catalog: unavailable(),
		web: unavailable,
		keyword: async () => ({ total: 1, records: [published(id, "River Server")] }),
		record: async () => published(id, "River Server"),
	});
	expect(independent.candidates[0]?.id).toBe(id);
	expect(independent.notes.join(" ")).toMatch(/catalog.*unavailable/i);
});

test("the tool reuses one catalog and inventory while reporting distinct per-CVE configuration", async () => {
	const policy = "/api/config/namespaces/shared/app_firewalls/waf";
	const ns = "/api/config/namespaces/demo/";
	const signatures = [
		{ id: "200000001", name: "River Server", references: [id], accuracy: "High" },
		{ id: "200000002", name: "River Server", references: [other], accuracy: "Low" },
	];
	const inventory: Record<string, unknown> = {
		"/api/waf/attack-signatures": { version: "current", attack_signatures: signatures },
		[`${ns}http_loadbalancers`]: { items: [{ name: "shop" }, { name: "other-app" }] },
		[`${ns}cdn_loadbalancers`]: { items: [] },
		[`${ns}virtual_hosts`]: { items: [] },
		[`${ns}http_loadbalancers/shop`]: { spec: { app_firewall: { name: "waf", namespace: "shared" } } },
		[policy]: {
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
	const seen: string[] = [];
	const handler = async (...[input, init]: Parameters<typeof fetch>) => {
		const url = new URL(String(input));
		seen.push(url.pathname + url.search);
		if (url.host === "xc.test") return Response.json(inventory[url.pathname] ?? {});
		expect(new Headers(init?.headers).has("Authorization")).toBe(false);
		if (url.host === "search.cve.org") {
			expect(JSON.parse(String(init?.body)).keywordSearch).toBe("River Server");
			return Response.json({ status: "ok", pagination: { totalResults: 0 }, records: [] });
		}
		return Response.json(published(url.pathname.split("/").pop()!, "River Server"));
	};
	const requests = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(handler, { preconnect: fetch.preconnect }),
	);
	try {
		const tool = new WafSignaturesTool({
			settings: {
				get: (key: string) =>
					key === "bash.environment"
						? { XCSH_API_URL: "https://xc.test", XCSH_API_TOKEN: "fixture", XCSH_NAMESPACE: "demo" }
						: key === "xcsh.contextAuthority"
							? "context"
							: undefined,
			},
			getToolDefinition: () => undefined,
		} as unknown as ToolSession);
		const result = await tool.execute("test", { query: "River Server", coverage: true });
		const candidates = result.details!.candidates!;
		expect(candidates.find(c => c.id === id)?.coverage?.rows[0]?.status).toBe("Configured to block");
		expect(candidates.find(c => c.id === other)?.coverage?.rows[0]?.status).toBe(
			"WAF disabled or signature excluded",
		);
		for (const path of [
			policy,
			`${ns}http_loadbalancers`,
			`${ns}http_loadbalancers/shop`,
			"/api/waf/attack-signatures",
		])
			expect(seen.filter(p => p === path)).toHaveLength(1);
		seen.length = 0;
		await tool.execute("exact", { query: id });
		expect(seen).toEqual(["/api/waf/attack-signatures?known_version=current"]);
		const full = (await tool.execute("namespace", { query: id, coverage: true })).details!;
		expect(full.coverage?.rows.map(row => row.name)).toEqual(["shop", "other-app"]);
		const filtered = (
			await tool.execute("filtered", {
				query: id,
				coverage: true,
				application: "http_loadbalancers/shop",
			})
		).details!;
		expect(filtered.coverage?.rows).toEqual(full.coverage!.rows.filter(row => row.name === "shop"));
		expect(filtered.coverage?.scope).toMatchObject({
			namespace: "demo",
			application: "http_loadbalancers/shop",
			namespaceTotal: 2,
		});
		const filteredView = JSON.stringify(signatureView(filtered, false));
		expect(filteredView).toContain("Application scope: http_loadbalancers/shop");
		expect(filteredView).toContain("Namespace demo · 2 applications");
		expect(filteredView).not.toContain("other-app");
		const filteredResearch = (
			await tool.execute("filtered-research", {
				query: "River Server",
				coverage: true,
				application: "shop",
			})
		).details!;
		expect(filteredResearch.candidates?.map(candidate => candidate.coverage?.scope?.namespaceTotal)).toEqual([2, 2]);
		expect(filteredResearch.candidates?.every(candidate => candidate.coverage?.rows.length === 1)).toBe(true);
		const report = {
			...result.details!,
			candidates: [
				...candidates,
				{ ...candidates[0]!, id: "CVE-2025-12003" },
				{ ...candidates[1]!, id: "CVE-2025-12004" },
			],
		};
		expect(JSON.stringify(signatureView(report, false))).toContain("CVE-2025-12004");
		expect(JSON.stringify(signatureView(report, true))).toContain("CVE-2025-12004");
	} finally {
		requests.mockRestore();
	}
});

test("narrow a product-only fallback by published affected version ranges", async () => {
	const key = (cve: string, lower: string) =>
		published(cve, "River Server", [
			{ status: "affected", versionType: "semver", version: lower, lessThan: "4.3.0" },
		]);
	const calls: string[] = [];
	const result = await researchSignatures("River Server 4.2.1", {
		catalog: snapshot(),
		web: async () => ({ sources: [] }),
		keyword: async query => {
			calls.push(query);
			return query === "River Server"
				? { total: 2, records: [key(other, "4.2.5"), key(id, "4.0.0")] }
				: { total: 0, records: [] };
		},
		record: async cve => key(cve, cve === id ? "4.0.0" : "4.2.5"),
	});
	expect(calls).toEqual(["River Server 4.2.1", "River Server"]);
	expect(result.candidates[0]?.reason).toContain("includes version 4.2.1");
	expect(result.candidates[0]?.id).toBe(id);
	expect(result.candidates[1]?.reason).not.toContain("includes version");
});

test("a cited F5 advisory can identify a signature absent from the explicit CVE index", async () => {
	const result = await researchSignatures("River Server", {
		catalog: snapshot(),
		keyword: async () => ({ total: 0, records: [] }),
		web: async () => ({
			sources: [],
			citations: [{ url: advisory, title: "River Server advisory", citedText: `${other}: Signature ID 200000003.` }],
		}),
		record: async cve => published(cve, "River Server"),
	});
	expect(result.candidates.find(c => c.id === other)?.associations).toContainEqual(
		expect.objectContaining({
			signature: expect.objectContaining({ id: "200000003" }),
			basis: "F5 advisory",
			url: advisory,
		}),
	);
});

test("evaluates Apache's family advisories and keeps Log4Shell and scoped follow-ups exact", async () => {
	const log4Shell = "CVE-2021-44228";
	const another = "CVE-2021-45046";
	const legacy = "CVE-2021-4104";
	const ns = "/api/config/namespaces/demo/";
	const inventory: Record<string, unknown> = {
		"/api/waf/attack-signatures": {
			version: "current",
			attack_signatures: [{ id: "200000001", name: "Log4j", references: [log4Shell], accuracy: "High" }],
		},
		[`${ns}http_loadbalancers`]: { items: [] },
		[`${ns}cdn_loadbalancers`]: { items: [] },
		[`${ns}virtual_hosts`]: { items: [] },
	};
	const seen: string[] = [];
	const handler = async (...[input, init]: Parameters<typeof fetch>) => {
		const url = new URL(String(input));
		seen.push(url.pathname);
		if (url.host === "xc.test") return Response.json(inventory[url.pathname] ?? {});
		expect(new Headers(init?.headers).has("Authorization")).toBe(false);
		if (url.host === "logging.apache.org") {
			return new Response(
				url.pathname === "/cyclonedx/vdr.xml"
					? `<bom><components>
						<component bom-ref="log4j-core"><group>org.apache.logging.log4j</group></component>
						<component bom-ref="log4net"><name>Log4net</name></component>
					</components><vulnerabilities>
						${[log4Shell, another].map(id => `<vulnerability><id>${id}</id><affects><target><ref>log4j-core</ref></target></affects></vulnerability>`).join("")}
						<vulnerability><id>CVE-2018-1285</id><affects><target><ref>log4net</ref></target></affects></vulnerability>
					</vulnerabilities></bom>`
					: `<a href="https://www.cvedetails.com/cve/${legacy}/">Advisory</a>`,
			);
		}
		expect(url.host).toBe("cveawg.mitre.org");
		const cve = url.pathname.split("/").pop()!;
		return Response.json(published(cve, "Log4j"));
	};
	const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
	try {
		let namespace = "demo";
		const tool = new WafSignaturesTool({
			settings: {
				get: (key: string) =>
					key === "bash.environment"
						? { XCSH_API_URL: "https://xc.test", XCSH_API_TOKEN: "fixture", XCSH_NAMESPACE: namespace }
						: key === "xcsh.contextAuthority"
							? "context"
							: undefined,
			},
		} as unknown as ToolSession);
		const prompt = parseSignatureIntent("Are the load balancers protected from Log4j CVE attacks?")!;
		const family = (await tool.execute("family", prompt)).details!;
		expect(family.candidates?.map(candidate => candidate.id)).toEqual([log4Shell, legacy, another]);
		expect(family.candidates?.[0]?.associations[0]?.basis).toBe("Explicit CVE reference");
		expect(family.candidates?.find(candidate => candidate.id === another)?.coverageUnknown).toBe(true);
		expect(family.coverage?.collections).toEqual(["http_loadbalancers", "cdn_loadbalancers"]);
		seen.length = 0;
		const alias = (
			await tool.execute("alias", parseSignatureIntent("Are the HTTP load balancers protected from Log4Shell?")!)
		).details!;
		expect(alias.summary).toContain(log4Shell);
		expect(alias.coverage?.collections).toEqual(["http_loadbalancers"]);
		expect(seen).not.toContain(`${ns}cdn_loadbalancers`);
		const followup = parseSignatureIntent("Are we protected from that?")!;
		expect((await tool.execute("followup", followup)).details?.coverage?.collections).toEqual(["http_loadbalancers"]);
		namespace = "another";
		await expect(tool.execute("other-context", followup)).rejects.toThrow("Which CVE");
	} finally {
		mock.mockRestore();
	}
});
