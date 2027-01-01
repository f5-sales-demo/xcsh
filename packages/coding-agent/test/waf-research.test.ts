import { expect, spyOn, test } from "bun:test";
import { cveCriteria, describeCriteria, readNvd } from "../src/services/waf-cve-criteria";
import { researchSignatures } from "../src/services/waf-research";
import { parseSignatureIntent, publicVulnerabilityQuery, SignatureCatalog } from "../src/services/waf-signatures";
import type { ToolSession } from "../src/tools";
import { signatureView, WafSignaturesTool } from "../src/tools/waf-signatures";
import * as sessionSearch from "../src/web/search";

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
		advisory: async () => `${id}: Signature ID 200000002. ${other}: Signature ID 200000002.`,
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
						: key === "xcsh.loginAuthority"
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
		advisory: async () => `${other}: Signature ID 200000003.`,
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
						: key === "xcsh.loginAuthority"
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

test("parse standalone research, named protection and compound catalog filters", async () => {
	const name = "demo-http-lb";
	for (const input of [
		`Is this ${name} load balancer protected against php2shell CVE vulnerabilities?`,
		`Does ${name} cover PHP2Shell?`,
		`Can the WAF on ${name} detect PHP2Shell?`,
	])
		expect(parseSignatureIntent(input)).toMatchObject({ application: name, coverage: true, scope: "load-balancers" });
	expect(parseSignatureIntent("Which CVEs are called PHP2Shell?")).toMatchObject({ query: "PHP2Shell" });
	const compare = parseSignatureIntent(
		`Compare Apache HTTP Server 2.4.49 and 2.4.50 for path-traversal CVEs and WAF coverage on ${name}.`,
	)!;
	expect(compare).toMatchObject({ application: name, coverage: true });
	expect(cveCriteria(compare.query)).toMatchObject({
		term: "Apache HTTP Server path-traversal",
		versions: ["2.4.49", "2.4.50"],
	});
	expect(parseSignatureIntent("What about 2.4.50?")).toMatchObject({ query: "2.4.50", previous: true });
	expect(parseSignatureIntent("What about the whole Log4j family?")).toMatchObject({ query: "Log4j", previous: true });
	const filter = parseSignatureIntent("Show High-accuracy, Medium-risk F5 signatures for SQL injection.")!;
	const catalog = await new SignatureCatalog().refresh("test", async () => ({
		version: "1",
		attack_signatures: [
			{ id: "1", name: "Match", accuracy: "High", risk: "Medium", attack_type: "SQL-Injection" },
			{ id: "4", name: "Enum", accuracy: "High", risk: "Medium", attack_type: "ATTACK_TYPE_SQL_INJECTION" },
			{ id: "2", name: "Wrong risk", accuracy: "High", risk: "High", attack_type: "SQL Injection" },
			{ id: "3", name: "Wrong attack type", accuracy: "High", risk: "Medium", attack_type: "Other" },
		],
	}));
	expect(catalog.find(filter.query).map(signature => signature.id)).toEqual(["1", "4"]);
});

test("research both published PHP2Shell IDs with configured discovery and evidence-backed F5 associations", async () => {
	const php = ["CVE-2026-109618", "CVE-2026-109619"];
	const queries: string[] = [];
	const request = parseSignatureIntent(
		"Is this synthetic-app-lb load balancer protected against php2shell CVE vulnerabilities?",
	);
	expect(request).toMatchObject({ query: "php2shell", application: "synthetic-app-lb", coverage: true });
	const result = await researchSignatures(request!.query, {
		catalog: new SignatureCatalog().refresh("test", async () => ({
			version: "test-version",
			attack_signatures: php.map((id, index) => ({ id: String(index), name: "PHP signature", references: [id] })),
		})),
		web: async query => {
			queries.push(query);
			return { sources: [] };
		},
		keyword: async () => ({ total: 0, records: [] }),
		record: async cve => published(cve, "PHP"),
	});
	expect(queries).toEqual(["php2shell"]);
	expect(result.literal).toHaveLength(0);
	expect(result.candidates.map(candidate => candidate.id)).toEqual(php);
	expect(
		result.candidates.every(
			candidate => candidate.matched && candidate.associations[0]?.basis === "Explicit CVE reference",
		),
	).toBe(true);
	expect(result.candidates.every(candidate => candidate.links.some(link => link.includes("wiz.io")))).toBe(true);
	expect(result.clarify).toBe(false);
});

test("apply every structured criterion with its own source", async () => {
	const query = "known-exploited CWE-22 CVEs with a CVSS v3.1 base score of at least 7.0";
	const criteria = cveCriteria(query);
	expect(describeCriteria(criteria)).toEqual(["CVSS v3.1 at least 7", "CWE-22", "CISA KEV"]);
	const metrics = (baseScore: number) => ({
		cvssMetricV31: [{ source: "nvd@nist.gov", cvssData: { version: "3.1", baseScore } }],
	});
	const weaknesses = [{ description: [{ value: "CWE-22" }] }];
	const result = await researchSignatures(query, {
		catalog: snapshot(),
		web: async () => ({ sources: [] }),
		keyword: async () => ({ total: 0, records: [] }),
		record: async id => published(id, "River Server"),
		nvd: async () => ({
			records: new Map([
				[id, { metrics: metrics(7.5), weaknesses }],
				[other, { metrics: metrics(6.5), weaknesses }],
			]),
			total: 2,
		}),
		kev: async () => new Set([id, other]),
	});
	expect(result.candidates.filter(candidate => candidate.matched).map(candidate => candidate.id)).toEqual([id]);
	expect(result.candidates[0]?.findings).toEqual([
		"CWE-22 (NVD)",
		"Listed in CISA KEV",
		"CVSS v3.1 7.5 (nvd@nist.gov)",
	]);
	expect(result.candidates[1]?.findings).toContain("Criterion unresolved: CVSS");
	expect(cveCriteria("critical PHP CVEs published in October 2026")).toMatchObject({
		products: { product: "PHP" },
		published: { start: "2026-10-01", end: "2026-10-31" },
		cvss: { severity: "CRITICAL" },
	});
});

test("bound discovery calls and keep tenant data out of public queries", async () => {
	const queries: string[] = [];
	const records: string[] = [];
	const result = await researchSignatures("One or Two or Three or Four", {
		catalog: snapshot(),
		web: async query => {
			queries.push(query);
			return { sources: [], answer: Array.from({ length: 12 }, (_, index) => `CVE-2025-${4100 + index}`).join(" ") };
		},
		keyword: async () => ({ total: 0, records: [] }),
		record: async id => {
			records.push(id);
			return published(id, "River Server");
		},
	});
	expect(queries).toEqual(["One", "Two", "Three"]);
	expect(records).toHaveLength(8);
	expect(result.candidates.every(candidate => !candidate.matched)).toBe(true);
	expect(result.notes.join(" ")).toContain("Results are partial");
	expect(
		publicVulnerabilityQuery("PHP2Shell private-listener private-ns training-tenant", [
			"http_loadbalancers/private-listener",
			"private-ns",
			"training-tenant",
		]),
	).toBe("PHP2Shell");
	expect(publicVulnerabilityQuery("PHP2Shell at https://private.example", [])).toBe("");
	expect(publicVulnerabilityQuery("PHP2Shell Bearer synthetic-secret", [])).toBe("");
});

const php = ["CVE-2026-109618", "CVE-2026-109619"];
const apache = ["CVE-2021-41773", "CVE-2021-42013"];
const log4shell = "CVE-2021-44228";
const application = "demo-web";
const privateNamespace = "private-ns";
const tenant = "demo-tenant.test";
const queryRoot = `/api/config/namespaces/${privateNamespace}/`;

const regressionPrompt = "is the laod balancer demo-web protected against php2shell CVE vulnerabilt\u0069es"; // codespell:ignore laod

const wafPrompts = [
	{
		name: "three-turn inventory and misspelled PHP2Shell coverage",
		inventory: ["What load balancers are there?", "Which load balancers have WAF enabled?"],
		prompts: [regressionPrompt],
		findings: [
			`${php[0]} · 200000001`,
			`${php[1]} · 200000003`,
			"High accuracy · configured SIG_BLOCK",
			"Medium accuracy · configured SIG_REPORT",
			"Low accuracy · configured SIG_IGNORE",
		],
	},
	{
		name: "exact CVE action with failed inherited exclusion read",
		prompts: ["Would the WAF on demo-web block CVE-2026-109618 or just log it?"],
		findings: [
			"High accuracy · configured SIG_BLOCK",
			"Medium accuracy · configured SIG_REPORT",
			"exclusion evidence unavailable",
		],
	},
	{
		name: "casual scope and partial HTTP inventory",
		prompts: ["Are we covered for Log4Shell on our HTTP load balancers?"],
		findings: [log4shell, "http_loadbalancers inventory is incomplete", "WAF policy evidence unavailable"],
		httpOnly: true,
	},
	{
		name: "catalog signatures and documented default",
		prompts: ["Which signatures cover PHP2Shell? Would our default policy pick them up?"],
		findings: [
			"High accuracy · default SIG_BLOCK",
			"Medium accuracy · default SIG_BLOCK",
			"Low accuracy · default SIG_IGNORE",
			"Name the application",
		],
		catalogOnly: true,
	},
	{
		name: "custom settings and a route follow-up",
		prompts: [
			"We set medium to report and low to ignore. What does that mean for PHP2Shell on demo-web?",
			"Does that change on any route?",
		],
		findings: [
			"Application scope: demo-web",
			"Route 1",
			"Medium accuracy · configured SIG_REPORT",
			"Medium accuracy · configured SIG_BLOCK",
		],
	},
	{
		name: "Apache affected-version comparison",
		prompts: ["Compare WAF coverage on demo-web for the Apache HTTP Server 2.4.49 and 2.4.50 path-traversal CVEs."],
		findings: [...apache, "Version 2.4.49: affected", "Version 2.4.50: affected"],
	},
	{
		name: "observed blocking with missing request ID",
		prompts: ["Has the WAF actually blocked this on demo-web?"],
		findings: ["exact F5 request UUID", "matching security event"],
		noTenantReads: true,
	},
	{
		name: "public research with advisory citations",
		prompts: ["Which CVEs are called PHP2Shell? Cite the advisories."],
		findings: [...php, "wiz.io"],
		noTenantReads: true,
	},
	{
		name: "completed public lookup with no verified match",
		prompts: ["Which CVEs are called UnknownExampleShell?"],
		findings: ["No verified CVE matches"],
		noTenantReads: true,
	},
	{
		name: "disabled discovery with no independent match",
		prompts: ["Which CVEs are called UnknownExampleShell?"],
		findings: ["No CVE match verified · incomplete evidence", "Configured web search unavailable (disabled)"],
		noTenantReads: true,
		disabled: true,
	},
	{
		name: "partial web evidence with independent publication",
		prompts: ["Is the HTTP load balancer demo-web protected against PHP2Shell?"],
		findings: [...php, "Configured web search returned partial evidence"],
		partial: true,
		httpOnly: true,
	},
	{
		name: "missing F5 login profile preserves public CVEs",
		prompts: ["Does demo-web cover PHP2Shell?"],
		findings: [...php, "Select an F5 login profile"],
		noTenantReads: true,
		noContext: true,
	},
	{
		name: "missing application on a singular request",
		prompts: ["Is the load balancer protected against PHP2Shell?"],
		findings: ["Which application should I check?"],
		noTenantReads: true,
	},
];

test.each(wafPrompts)("WAF prompt matrix: $name", async scenario => {
	const reads: string[] = [];
	const search = spyOn(sessionSearch, "runSearchQuery").mockImplementation(async ({ query }) => {
		expect(query).not.toMatch(/demo-web|private-ns|demo-tenant|private-token/);
		const response = {
			provider: "openai" as const,
			sources: /php2shell/i.test(query) ? [{ url: advisory, title: "Unrelated public lead", snippet: id }] : [],
		};
		return scenario.partial
			? { content: [], details: { response, error: "output token limit reached" }, isError: true }
			: { content: [], details: { response } };
	});
	const applicationPolicy = {
		blocking: {},
		detection_settings: {
			disable_staging: {},
			disable_suppression: {},
			signature_selection_setting: {
				signature_settings_by_accuracy: {
					high_accuracy_action: "SIG_BLOCK",
					medium_accuracy_action: "SIG_REPORT",
					low_accuracy_action: "SIG_IGNORE",
				},
			},
		},
	};
	const bindings: [string, string][] = [
		[php[0]!, "High"],
		[php[0]!, "Medium"],
		[php[1]!, "Low"],
		[log4shell, "High"],
		[apache[0]!, "Medium"],
		[apache[1]!, "Low"],
	];
	const inventory: Record<string, unknown> = {
		"/api/waf/attack-signatures": {
			version: "fixture",
			attack_signatures: bindings.map(([cve, accuracy], i) => ({
				id: String(200000001 + i),
				name: "Fixture signature",
				accuracy,
				references: [cve],
			})),
		},
		[`${queryRoot}http_loadbalancers`]: {
			items: [{ name: application }, { name: "unreadable" }],
			next_page_token: "fixture",
		},
		[`${queryRoot}cdn_loadbalancers`]: { items: [] },
		[`${queryRoot}virtual_hosts`]: { items: [] },
		[`${queryRoot}http_loadbalancers/${application}`]: {
			spec: {
				app_firewall: { name: "custom" },
				service_policies_from_namespace: {},
				routes: [
					{ simple_route: { path: { prefix: "/api" }, advanced_options: { app_firewall: { name: "preset" } } } },
				],
			},
		},
		[`${queryRoot}http_loadbalancers/unreadable`]: { spec: { app_firewall: { name: "unreadable" } } },
		[`${queryRoot}app_firewalls/custom`]: { spec: applicationPolicy },
		[`${queryRoot}app_firewalls/preset`]: { spec: { blocking: {}, default_detection_settings: {} } },
	};
	const apacheRecord = (cve: string) => {
		const authority = {
			title: "Apache HTTP Server path-traversal",
			affected: [
				{
					vendor: "Apache Software Foundation",
					product: "Apache HTTP Server",
					versions: [{ version: cve === apache[0] ? "2.4.49" : "2.4.50", status: "affected" }],
				},
			],
		};
		return {
			cveMetadata: { cveId: cve, state: "PUBLISHED" },
			containers: { cna: authority }, // codespell:ignore cna
		};
	};
	const handler = async (...[input, init]: Parameters<typeof fetch>) => {
		const url = new URL(String(input));
		if (url.host === tenant) {
			reads.push(url.pathname);
			const fixture = inventory[url.pathname];
			return fixture ? Response.json(fixture) : new Response(null, { status: 404 });
		}
		expect(new Headers(init?.headers).has("Authorization")).toBe(false);
		if (url.host === "search.cve.org") {
			expect(String(init?.body)).not.toMatch(/demo-web|private-ns|demo-tenant|private-token/);
			const records = String(init?.body).includes("Apache HTTP Server") ? apache.map(apacheRecord) : [];
			return Response.json({ status: "ok", pagination: { totalResults: records.length }, records });
		}
		if (url.host === "services.nvd.nist.gov") return Response.json({ totalResults: 0, vulnerabilities: [] });
		if (url.hostname === "my.f5.com") return new Response("");
		expect(url.host).toBe("cveawg.mitre.org");
		const cve = url.pathname.split("/").at(-1)!;
		return Response.json(apache.includes(cve) ? apacheRecord(cve) : published(cve, "Published vulnerability"));
	};
	const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
	try {
		const tool = new WafSignaturesTool({
			getSessionId: () => scenario.name,
			getToolDefinition: scenario.disabled ? () => undefined : undefined,
			settings: {
				get: (key: string) =>
					key === "bash.environment" && !scenario.noContext
						? {
								XCSH_API_URL: `https://${tenant}`,
								XCSH_API_TOKEN: "private-token",
								XCSH_NAMESPACE: privateNamespace,
							}
						: key === "xcsh.loginAuthority"
							? "context"
							: undefined,
			},
		} as unknown as ToolSession);
		for (const inventoryPrompt of scenario.inventory ?? [])
			expect(parseSignatureIntent(inventoryPrompt)).toBeUndefined();
		for (const [turn, prompt] of scenario.prompts.entries()) {
			const request = parseSignatureIntent(prompt);
			expect(request).toBeDefined();
			const result = await tool.execute(String(turn), request!);
			const model = JSON.stringify(result.content);
			const card = JSON.stringify(signatureView(result.details!, false));
			for (const finding of scenario.findings) {
				expect(model).toContain(finding);
				expect(card).toContain(finding);
			}
			if (scenario.inventory) {
				expect(model).not.toContain(id);
				expect(card).not.toContain(id);
				expect(JSON.stringify(signatureView(result.details!, true))).toContain(id);
			}
		}
		if (scenario.noTenantReads) expect(reads).toEqual([]);
		if (scenario.catalogOnly) expect(reads).toEqual(["/api/waf/attack-signatures"]);
		if (scenario.httpOnly) expect(reads).not.toContain(`${queryRoot}cdn_loadbalancers`);
		if (scenario.partial) expect(search).toHaveBeenCalledTimes(1);
	} finally {
		mock.mockRestore();
		search.mockRestore();
	}
});

test("named coverage stays bound across resume and reports application ambiguity before reading policy", async () => {
	const ns = "/api/config/namespaces/demo/";
	const shop = "synthetic-app-lb";
	const scope = { query: id, application: shop, scope: "load-balancers", coverage: true } as const;
	const reads: string[] = [];
	let namespace = "demo";
	let sessionId = "resumable";
	let contextChanged = false;
	let modelLookup = false;
	let duplicate = false;
	let prior: unknown;
	const handler = async (input: Parameters<typeof fetch>[0]) => {
		const url = new URL(String(input));
		if (url.host === "cveawg.mitre.org") return Response.json(published(id, "River Server"));
		expect(url.host).toBe("xc.test");
		reads.push(url.pathname);
		if (url.pathname === "/api/waf/attack-signatures")
			return Response.json({
				version: "test",
				attack_signatures: [{ id: "200000001", name: "River Server", references: [id] }],
			});
		if (url.pathname === `${ns}http_loadbalancers`)
			return Response.json({ items: [{ name: shop }, { name: "other" }] });
		if (url.pathname === `${ns}cdn_loadbalancers`) return Response.json({ items: duplicate ? [{ name: shop }] : [] });
		if (url.pathname === `${ns}virtual_hosts`) return Response.json({ items: [] });
		if (url.pathname === `${ns}http_loadbalancers/${shop}`) return Response.json({ spec: { disable_waf: {} } });
		throw Error("Unexpected private read");
	};
	const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
	try {
		const session = {
			getSessionId: () => sessionId,
			getSessionManager: () => ({
				getBranch: () => [
					modelLookup
						? { type: "message", message: { role: "toolResult", toolName: "waf_signatures", details: prior } }
						: { type: "custom_message", customType: "WAF signatures", details: prior },
					...(contextChanged ? [{ type: "login_change", id: "new-binding" }] : []),
				],
			}),
			settings: {
				get: (key: string) =>
					key === "bash.environment"
						? { XCSH_API_URL: "https://xc.test", XCSH_API_TOKEN: "fixture", XCSH_NAMESPACE: namespace }
						: key === "xcsh.loginAuthority"
							? "context"
							: undefined,
			},
		} as unknown as ToolSession;
		const tool = new WafSignaturesTool(session);
		const result = await tool.execute("first", {
			...scope,
			evidence: { requestId: "", start: "", end: "" },
		});
		await expect(
			tool.execute("explicit", { ...scope, evidence: { requestId: "invalid", start: "", end: "" } }),
		).rejects.toThrow("exact F5 request UUID");
		prior = result.details;
		expect(result.details?.coverage?.rows.map(row => row.name)).toEqual([shop]);
		expect(reads).not.toContain(`${ns}http_loadbalancers/other`);
		const resumed = await new WafSignaturesTool(session).execute("resume", { previous: true });
		expect(resumed.details?.coverage?.scope?.application).toBe(shop);
		modelLookup = true;
		const modelResumed = await new WafSignaturesTool(session).execute("resume-model", { previous: true });
		expect(modelResumed.details?.coverage?.scope?.application).toBe(shop);
		sessionId = "new-session";
		await expect(tool.execute("new-session", { previous: true })).rejects.toThrow("Which CVE");
		sessionId = "resumable";
		contextChanged = true;
		await expect(tool.execute("context-switch", { previous: true })).rejects.toThrow("Which CVE");
		contextChanged = false;
		namespace = "other";
		await expect(new WafSignaturesTool(session).execute("changed", { previous: true })).rejects.toThrow("Which CVE");
		namespace = "demo";
		duplicate = true;
		reads.length = 0;
		const ambiguous = await new WafSignaturesTool(session).execute("ambiguous", scope);
		expect(ambiguous.details?.coverage?.rows).toEqual([]);
		expect(ambiguous.details?.notes.join(" ")).toContain("Application name is ambiguous");
		expect(reads).not.toContain(`${ns}http_loadbalancers/${shop}`);
	} finally {
		mock.mockRestore();
	}
});

test("use NVD product identity for date-filtered PHP core discovery", async () => {
	let search: URL | undefined;
	const handler = async (input: Parameters<typeof fetch>[0]) => {
		search = new URL(String(input));
		return Response.json({ vulnerabilities: [], totalResults: 0 });
	};
	const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
	try {
		await readNvd(cveCriteria("critical PHP CVEs published in October 2026"));
		expect(search?.searchParams.get("virtualMatchString")).toBe("cpe:2.3:a:php:php");
		expect(search?.searchParams.get("keywordSearch")).toBeNull();
		expect(search?.searchParams.get("pubEndDate")).toBe("2026-10-31T23:59:59.999");
		await readNvd(cveCriteria("known-exploited CWE-22 CVEs"));
		expect(search?.searchParams.get("resultsPerPage")).toBe("200");
		expect(search?.searchParams.has("hasKev")).toBe(true);
	} finally {
		mock.mockRestore();
	}
});

test("show source failures and one partial-result notice while retaining independent matches", async () => {
	const ids = Array.from({ length: 77 }, (_, i) => `CVE-2025-${6100 + i}`);
	const metadata = {
		metrics: { cvssMetricV31: [{ source: "test", cvssData: { version: "3.1", baseScore: 9 } }] },
		weaknesses: [{ description: [{ value: "CWE-22" }] }],
	};
	const sources = {
		catalog: Promise.reject<never>(Error("No context")),
		catalogConfigured: false,
		web: async () => {
			throw Error("Web search deadline exceeded");
		},
		keyword: async () => ({ total: 0, records: [] }),
		record: async (id: string) => published(id, "River Server"),
		nvd: async () => ({ records: new Map(ids.map(id => [id, metadata])), total: 77 }),
		kev: async () => new Set(ids),
	};
	const query = "known-exploited CWE-22 CVEs with a CVSS v3.1 base score of at least 7.0";
	const result = await researchSignatures(query, sources);
	expect(result.candidates.filter(candidate => candidate.matched)).toHaveLength(8);
	expect(result.notes).toContain("Select an F5 login profile to check signature associations.");
	expect(result.notes).toContain("Configured web search timed out.");
	expect(result.notes.filter(note => note.startsWith("Results are partial."))).toEqual([
		"Results are partial. Checked up to 8 of 77 discovered CVE IDs.",
	]);
	const failed = await researchSignatures(query, {
		...sources,
		catalog: Promise.reject(Error("F5 read failed for a private path (HTTP 403)")),
		catalogConfigured: true,
		web: async () => ({
			sources: [],
			partial: true,
			error: "Responses search did not complete (output token limit reached).",
		}),
	});
	expect(failed.notes).toContain("F5 catalog failed (HTTP 403). Signature associations are unknown.");
	expect(failed.notes).toContain("Configured web search returned partial evidence (output token limit reached).");
	expect(failed.notes.join(" ")).not.toContain("private path");
});

test("prioritize verified CVEs on first render and keep other leads on expansion", () => {
	const report = {
		summary: "One verified CVE match",
		notes: ["Select an F5 login profile to check signature associations."],
		signatures: [],
		show: false,
		criteria: ["River Server"],
		catalogUnavailable: true,
		candidates: [
			{ id, matched: true, published: true, reason: "Affected product", associations: [], links: [] },
			{ id: other, matched: false, published: true, reason: "Unverified lead", associations: [], links: [] },
		],
	};
	const preview = signatureView(report, false);
	expect(JSON.stringify(preview.sections)).toContain(id);
	expect(JSON.stringify(preview.sections)).not.toContain(other);
	expect(preview.warnings).toEqual(["Select an F5 login profile to check signature associations."]);
	expect(preview.hasHiddenDetails).toBe(true);
	expect(JSON.stringify(signatureView(report, true).sections)).toContain(other);
});
