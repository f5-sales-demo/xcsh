import { expect, test } from "bun:test";
import { Container, setTerminalHyperlinks, TERMINAL, type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { PluginViewComponent } from "../src/modes/components/plugin-view";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme, theme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
import { assessApplications, policySettings } from "../src/services/waf-coverage";
import { researchSignatures } from "../src/services/waf-research";
import { parseSignatureCommand, parseSignatureIntent, SignatureCatalog } from "../src/services/waf-signatures";
import { SessionManager } from "../src/session/session-manager";
import { runSignatureCommand } from "../src/slash-commands/signatures";
import { type SignatureReport, signatureView } from "../src/tools/waf-signatures";
import wafIntentCases from "./fixtures/waf-intents.json";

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

const intentCases = wafIntentCases as [string, Record<string, unknown> | null][];

test.each(intentCases)("routes WAF prompt %s", (prompt, expected) => {
	const request = parseSignatureIntent(prompt);
	if (expected) expect(request).toMatchObject(expected);
	else expect(request).toBeUndefined();
});

const tierActions = ["SIG_BLOCK", "SIG_REPORT", "SIG_IGNORE"] as const;
const actionCombinations = tierActions.flatMap(high =>
	tierActions.flatMap(medium => tierActions.map(low => ({ high, medium, low }))),
);

test.each(actionCombinations)("preserves custom accuracy actions $high/$medium/$low in either mode", actions => {
	for (const mode of ["Blocking", "Monitoring"]) {
		const settings = policySettings({
			[mode.toLowerCase()]: {},
			detection_settings: {
				signature_selection_setting: {
					signature_settings_by_accuracy: Object.fromEntries(
						Object.entries(actions).map(([level, action]) => [`${level}_accuracy_action`, action]),
					),
				},
			},
		});
		expect(settings.mode).toBe(mode);
		expect(settings.actions).toEqual(actions);
	}
});

test("inventory reporting stays outside WAF signature intent", () => {
	for (const prompt of [
		"Compare the HTTP load balancers uat-scope-alpha-7b1f and uat-scope-beta-7b1f in namespace default in the currently selected XC tenant. Use one exact read-only GET per name and report when they are absent. Leave configuration unchanged.",
		"List the HTTP load balancers and log the names.",
		"Read both CDN load balancers and report whether each exists.",
	]) {
		expect(parseSignatureIntent(prompt)).toBeUndefined();
	}
	expect(parseSignatureIntent("Do the HTTP load balancers report Log4Shell?")).toMatchObject({
		coverage: true,
		query: "Log4Shell",
		scope: "http",
	});
});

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

test("routes load-balancer protection and follow-up questions before model inference", () => {
	expect(parseSignatureIntent("Are the load balancers protected from Log4j CVE attacks?")).toEqual({
		query: "Log4j",
		coverage: true,
		scope: "load-balancers",
		nickname: true,
	});
	expect(parseSignatureIntent("Are our HTTP load balancers protected from Log4Shell?")).toMatchObject({
		query: "Log4Shell",
		scope: "http",
	});
	expect(parseSignatureIntent("Are the CDN load balancers protected from that?")).toMatchObject({
		previous: true,
		scope: "cdn",
	});
	expect(parseSignatureIntent(`Are my HTTP load balancers protected from ${cve}?`)).toMatchObject({
		query: cve,
		scope: "http",
	});
	expect(parseSignatureCommand("coverage attack_type:Server Side Code Injection --scope http")).toMatchObject({
		query: "attack_type:Server Side Code Injection",
		scope: "http",
		nickname: false,
	});
});

test.each([
	["Would the CDN load balancer demo-web detect PHP2Shell?", "cdn", "demo-web"],
	["Can our demo-web HTTP load balancer block PHP2Shell?", "http", "demo-web"],
	["Is the demo-web load-balancer protected against PHP2Shell?", "load-balancers", "demo-web"],
	["Would the HTTP load balancer laod-balancer detect PHP2Shell?", "http", "laod-balancer"], // codespell:ignore laod
] as const)("recognizes named load balancer in %s", (prompt, scope, application) => {
	expect(parseSignatureIntent(prompt)).toMatchObject({
		scope,
		query: "PHP2Shell",
		application,
		coverage: true,
	});
});

test.each([
	["default_signature_setting", "SIG_BLOCK", "SIG_IGNORE"],
	["only_high_accuracy_signatures", "SIG_IGNORE", "SIG_IGNORE"],
	["high_medium_accuracy_signatures", "SIG_BLOCK", "SIG_IGNORE"],
	["high_medium_low_accuracy_signatures", "SIG_BLOCK", "SIG_BLOCK"],
] as const)("evaluates the %s accuracy preset", (preset, medium, low) => {
	expect(policySettings({ detection_settings: { signature_selection_setting: { [preset]: {} } } }).actions).toEqual({
		high: "SIG_BLOCK",
		medium,
		low,
	});
});

test.each([
	["SIG_BLOCK", "SIG_BLOCK"],
	["SIG_REPORT", "Unknown"],
])("multiple returned accuracy selections keep actions they agree on (%s)", (customMedium, expectedMedium) => {
	const settings = policySettings({
		detection_settings: {
			signature_selection_setting: {
				high_medium_low_accuracy_signatures: {},
				signature_settings_by_accuracy: {
					high_accuracy_action: "SIG_BLOCK",
					medium_accuracy_action: customMedium,
					low_accuracy_action: "SIG_BLOCK",
				},
			},
		},
	});
	expect(settings.selection).toBe("Multiple selections");
	expect(settings.actions).toEqual({ high: "SIG_BLOCK", medium: expectedMedium, low: "SIG_BLOCK" });
	expect(settings.warnings).toContain("Multiple accuracy selections returned. Only agreed actions are known.");
});

test("surfaces the actual accuracy settings, attack-type selection and AI threshold", () => {
	const settings = policySettings({
		blocking: {},
		detection_settings: {
			signature_selection_setting: {
				signature_settings_by_accuracy: {
					high_accuracy_action: "SIG_BLOCK",
					medium_accuracy_action: "SIG_REPORT",
					low_accuracy_action: "SIG_IGNORE",
				},
				attack_type_settings: { disabled_attack_types: ["ATTACK_TYPE_SQL_INJECTION"] },
			},
			stage_new_signatures: { staging_period: 5 },
		},
		enable_ai_enhancements: { mitigate_high_medium_risk_action: {} },
	});
	expect(settings).toMatchObject({
		mode: "Blocking",
		selection: "Custom",
		actions: { high: "SIG_BLOCK", medium: "SIG_REPORT", low: "SIG_IGNORE" },
		attackTypes: "Custom · all except ATTACK_TYPE_SQL_INJECTION",
		staging: "New signatures · 5 days",
		aiThreshold: "High and medium risk",
	});
	expect(policySettings({})).toMatchObject({
		mode: "Monitoring",
		aiThreshold: "Disabled",
		actions: { high: "SIG_BLOCK", medium: "SIG_BLOCK", low: "SIG_IGNORE" },
	});
	expect(policySettings({ enable_ai_enhancements: {} }).aiThreshold).toBe("High risk");
	expect(
		policySettings({ monitoring: {}, blocking: {}, enable_ai_enhancements: {}, disable_ai_enhancements: {} }),
	).toMatchObject({ mode: "Unknown", aiThreshold: "Unknown" });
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
		"/api/ml/data/namespaces/demo/virtual_hosts/generated/staged_signatures": {
			staged_signatures: [{ id: second.id, state: "Staged" }],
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
		"/api/ml/data/namespaces/demo/virtual_hosts/plain/staged_signatures": { staged_signatures: [] },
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

test("show each signature's metadata, description and references before expansion", async () => {
	await initTheme();
	const signatures = [
		{ ...first, description: "First signature description." },
		{ ...second, description: "Second signature description." },
	];
	const report = { summary: "2 matching signatures", notes: [], show: false, signatures };
	const component = (expanded: boolean) => new PluginViewComponent(() => signatureView(report, expanded), expanded);
	for (const width of [40, 77, 154]) {
		const lines = component(false).render(width);
		const text = Bun.stripANSI(lines.join("\n"));
		for (const { id, description } of signatures) {
			expect(text).toContain(`Description · ${id}`);
			expect(text).toContain(`References · ${id}`);
			expect(text).toContain(description);
		}
		expect(text).toContain("Last update");
		expect(component(true).render(width)).toEqual(lines);
	}
	const lastPage = signatureView({ ...report, signatures: [second], totalMatches: 11 }, false);
	expect(lastPage.sections?.some(section => section.title === `Description · ${second.id}`)).toBe(true);
	expect(lastPage.hasHiddenDetails).toBe(false);
});

test("restored WAF reports share the tool frame and expansion binding", async () => {
	await initTheme(false, "ascii");
	const chatContainer = new Container();
	const helpers = new UiHelpers({
		chatContainer,
		ui: { requestRender() {} },
		toolOutputExpanded: false,
		sessionManager: { getCwd: () => "/tmp" },
	} as unknown as InteractiveModeContext);
	const content = "Saved WAF report text";
	const details = {
		summary: "2 matching signatures",
		notes: ["CVE Program: 2 keyword results"],
		show: false,
		signatures: [first, second],
	};
	helpers.addMessageToChat({
		role: "custom",
		customType: "WAF signatures",
		content,
		details,
		display: true,
		timestamp: 0,
	});
	const preview = chatContainer.render(40);
	expect(preview.every(line => visibleWidth(line) <= 40)).toBe(true);
	expect(Bun.stripANSI(preview.join("\n"))).toMatch(/\+-+ WAF signatures/);
	expect(Bun.stripANSI(preview.join("\n"))).toContain(`Description · ${first.id}`);
	expect(Bun.stripANSI(preview.join("\n"))).not.toContain("keyword results");
	expect(Bun.stripANSI(preview.join("\n")).match(/for details/g)).toHaveLength(1);
	(chatContainer.children.at(-1) as { setExpanded(expanded: boolean): void } | undefined)?.setExpanded(true);
	const expanded = Bun.stripANSI(chatContainer.render(40).join("\n"));
	expect(expanded).toContain("keyword results");
	expect(expanded.match(/Description · /g)).toHaveLength(2);

	chatContainer.clear();
	helpers.addMessageToChat({
		role: "custom",
		customType: "WAF signatures",
		content,
		details: { summary: "Legacy report" },
		display: true,
		timestamp: 0,
	});
	expect(Bun.stripANSI(chatContainer.render(40).join("\n"))).toContain(content);
});

test("WAF keeps its transcript frame across themes and terminal widths", async () => {
	const content = [{ type: "text", text: "Original model-facing text" }];
	const source = `https://www.cve.org/CVERecord?id=${cve}`;
	const other = "CVE-2025-55183";
	const description = [
		"This fixture contains a literal pipe | and **asterisks** in its description.",
		"It is intentionally long enough to wrap across multiple terminal lines.",
		"The final words must stay visible at each supported terminal width.",
	].join(" ");
	const longReference = "https://example.org/reference/long-advisory-url-for-the-fixture";
	const literalReference = "Example advisory | archived";
	const described = { ...first, description, references: [source, longReference, literalReference] };
	const details: SignatureReport = {
		summary: "Example Server · 2 possible CVE matches",
		notes: [
			"Configured web search unavailable.",
			"http_loadbalancers inventory is incomplete",
			"CVE Program: 2 keyword results",
		],
		signatures: [described, second],
		show: false,
		clarification: "Which vendor advisory identifies the vulnerability?",
		candidates: [
			{
				id: cve,
				published: true,
				reason: "CVE names Example Server",
				links: [source],
				associations: [{ signature: described, basis: "Explicit CVE reference", url: source }],
				coverage: {
					warnings: [],
					rows: [
						{
							name: "shop",
							kind: "http_loadbalancer",
							status: "Configured to block",
							evidence: [
								"Default · Configured to block · blocking policy and selected accuracy",
								"Verified signature catalog current deployed at application site edge",
							],
							verifiedSites: ["edge"],
						},
					],
				},
			},
			{
				id: other,
				published: true,
				reason: "Affected product Example Server",
				links: [],
				associations: [],
				coverage: {
					warnings: [],
					rows: [
						{
							name: "shop",
							kind: "http_loadbalancer",
							status: "Monitoring or staged",
							evidence: ["Default · Monitoring or staged · WAF monitoring"],
						},
					],
				},
			},
		],
	};
	const ui = { requestRender() {} } as TUI;
	const savedLinks = TERMINAL.hyperlinks;
	try {
		for (const appearance of ["dark", "light"] as const) {
			for (const symbols of ["unicode", "ascii", "nerd"] as const) {
				await initTheme(false, symbols, false, undefined, undefined, appearance);
				const waf = new ToolExecutionComponent("waf_signatures", { query: "Example Server" }, {}, undefined, ui);
				waf.updateResult({ content, details });
				const defaultFields = new PluginViewComponent(
					() => ({ sections: [{ kind: "fields", values: { Default: description } }] }),
					false,
				);
				for (const width of [40, 70, 76, 120, 153]) {
					const margin = `${theme.boxSharp.vertical} `;
					const innerText = (line: string) => line.slice(margin.length, -theme.boxSharp.vertical.length).trimEnd();
					setTerminalHyperlinks(false);
					waf.setExpanded(false);
					const lines = waf.render(width);
					const text = Bun.stripANSI(lines.join("\n"));
					const top = theme.fg("border", theme.boxSharp.topLeft + theme.boxSharp.horizontal.repeat(3));
					expect(lines[0]).toContain(top);
					expect(lines.every(line => visibleWidth(line) === width)).toBe(true);
					for (const value of [
						cve,
						other,
						first.id,
						second.id,
						"incomplete",
						"unavailable.",
						"Which vendor advisory",
					])
						expect(text).toContain(value);
					expect(text.match(/WAF signatures/g)).toHaveLength(1);
					const previewRows = text.split("\n");
					const heading = previewRows.findIndex(line => line.startsWith(`${margin}${cve} · Published`));
					expect(heading).toBeGreaterThan(0);
					expect(innerText(previewRows[heading + 1]!)).toBe("Match: CVE names Example Server");
					expect(innerText(previewRows[heading + 2]!)).toStartWith(`Explicit CVE reference: ${first.id}`);
					expect(
						previewRows
							.slice(heading + 2, heading + 4)
							.map(innerText)
							.join(" "),
					).toContain(`${first.accuracy} accuracy`);
					expect(text).toContain("Configured posture");
					expect(text.match(/for details/g)).toHaveLength(1);
					expect(text).toContain("Policy reasons");
					expect(text).toContain("Verified serving sites");
					expect(text).toContain("Serving-site deployment");
					expect(text).not.toContain("Original model-facing text");
					expect(text).not.toContain("keyword results");
					setTerminalHyperlinks(true);
					const linked = waf.render(width).join("\n");
					expect(linked).toContain(`\x1b]8;;${source}\x07`);
					expect(linked).toContain(`\x1b]8;;${longReference}\x07`);
					waf.setExpanded(true);
					const expandedLines = waf.render(width);
					const expanded = Bun.stripANSI(expandedLines.join("\n"));
					expect(expanded).toContain("keyword results");
					const descriptionHeading = `Description · ${first.id}`;
					expect(expanded.split(descriptionHeading)).toHaveLength(2);
					const descriptionRows = expanded.split("\n").map(innerText);
					const beginning = descriptionRows.indexOf(descriptionHeading);
					const end = descriptionRows.indexOf(`References · ${first.id}`);
					expect(descriptionRows.slice(beginning + 1, end).join(" ")).toBe(description);
					expect(
						defaultFields.render(width).every(line => Bun.stripANSI(line).startsWith(`${theme.tree.vertical} `)),
					).toBe(true);
					expect(expandedLines.every(line => visibleWidth(line) === width)).toBe(true);
					for (const value of [
						"Application",
						"http_loadbalancer",
						"Policy reasons",
						"Verified serving sites",
						"edge",
					])
						expect(expanded).toContain(value);
					expect(expanded).not.toContain("for details");
				}
			}
		}
	} finally {
		setTerminalHyperlinks(savedLinks);
		await initTheme();
	}
});

test.each([true, false])("single signature uses one red table with show=%j", async show => {
	const description =
		"This fixture contains a literal pipe | and **asterisks** in its description. The final words remain visible.";
	const reference = "https://example.org/reference/long-advisory-url-for-the-fixture";
	const report: SignatureReport = {
		summary: `1 matching signature for ${first.id} · catalog fixture-v1 · 1 total`,
		notes: [],
		show,
		signatures: [
			{
				...first,
				name: "Log4Shell fixture signature",
				description,
				systems: ["Java", "Apache Log4j"],
				references: [reference, "Example advisory | archived"],
			},
		],
	};
	const section = signatureView(report, false).sections?.[0];
	expect(section?.kind).toBe("table");
	if (section?.kind === "table") {
		expect(section.layout).toBe("spans");
		expect(section.spanRows?.slice(-2).map(row => row.label)).toEqual(["Description", "References"]);
	}
	const ui = { requestRender() {} } as TUI;
	const savedLinks = TERMINAL.hyperlinks;
	try {
		for (const appearance of ["dark", "light"] as const) {
			for (const symbols of ["unicode", "ascii", "nerd"] as const) {
				await initTheme(false, symbols, false, undefined, undefined, appearance);
				const card = new ToolExecutionComponent("waf_signatures", { query: first.id, show }, {}, undefined, ui);
				card.updateResult({ content: [{ type: "text", text: "Stored model-facing result" }], details: report });
				for (const width of [40, 76, 120, 153]) {
					setTerminalHyperlinks(true);
					const lines = card.render(width);
					const raw = lines.join("\n");
					const plain = Bun.stripANSI(raw);
					const rows = plain.split("\n");
					expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
					expect(lines[0]).toContain(
						theme.fg("border", `${theme.boxSharp.topLeft}${theme.boxSharp.horizontal.repeat(2)}`),
					);
					expect(plain.match(/WAF signatures/g)).toHaveLength(1);
					expect(plain).not.toContain("Arguments");
					for (const value of [
						first.id,
						"Log4Shell",
						"signature",
						"Attack",
						"type",
						"High",
						"Java",
						"Apache",
						"Log4j",
						"fixture-v1",
						"Example advisory | archived",
					])
						expect(plain).toContain(value);
					const descriptionRow = rows.findIndex(row => row.includes("Description"));
					const referencesRow = rows.findIndex(row => row.includes("References"));
					expect(descriptionRow).toBeGreaterThan(0);
					expect(referencesRow).toBeGreaterThan(descriptionRow);
					const descriptionText = rows
						.slice(descriptionRow + 1, referencesRow)
						.filter(row => row.includes(theme.boxSharp.vertical))
						.map(row =>
							row
								.slice(row.indexOf(theme.boxSharp.vertical) + 1, row.lastIndexOf(theme.boxSharp.vertical))
								.trim(),
						)
						.join(" ");
					expect(descriptionText).toBe(description);
					for (const index of [descriptionRow, referencesRow])
						expect(rows[index]!.split(theme.boxSharp.vertical).length - 1).toBe(2);
					if (width >= 70)
						expect(
							rows.some(row => row.includes("Signature") && row.split(theme.boxSharp.vertical).length > 4),
						).toBe(true);
					expect(raw).toContain(`\x1b]8;;${reference}\x07`);
					card.setExpanded(true);
					expect(Bun.stripANSI(card.render(width).join("\n")).match(/WAF signatures/g)).toHaveLength(1);
				}
			}
		}
	} finally {
		setTerminalHyperlinks(savedLinks);
		await initTheme();
	}
});

test("unresolved coverage leads with namespace posture while empty catalog results stay definitive", () => {
	const empty = { summary: "0 matching signatures for unmatched name", notes: [], signatures: [], show: false };
	expect(signatureView(empty, false)).toMatchObject({ summary: empty.summary, hasHiddenDetails: false });
	const unresolved = signatureView(
		{
			...empty,
			summary: "Unresolved vulnerability · CVE identity unverified",
			candidates: [],
			notes: [
				"F5 catalog unavailable; signature counts unknown.",
				"Namespace demo: No visible applications. CVE-specific enforcement unknown. Expand for application evidence.",
			],
			coverage: { rows: [], warnings: [] },
			clarification: "Which product or version identifies the vulnerability?",
		},
		false,
	);
	expect(unresolved.summary).toStartWith("Namespace demo: No visible applications. CVE-specific enforcement unknown.");
	expect(unresolved.warnings).toContain("F5 catalog unavailable; signature counts unknown.");
	expect(unresolved.sections).toContainEqual({
		kind: "code",
		text: "Which product or version identifies the vulnerability?",
	});
	expect(unresolved.hasHiddenDetails).toBe(false);
});

test("WAF running arguments and unavailable catalog warning use plain fields once", () => {
	const call = new ToolExecutionComponent("waf_signatures", { query: "Log4j", coverage: true }, {}, undefined, {
		requestRender() {},
	} as TUI);
	const running = Bun.stripANSI(call.render(76).join("\n"));
	expect(running).toContain("Query: Log4j");
	expect(running).toContain("coverage: true");
	expect(running).not.toContain(`${theme.boxSharp.vertical} ${theme.tree.vertical} Query:`);
	const view = signatureView(
		{
			summary: "Log4j · 1 possible CVE match",
			notes: ["F5 catalog unavailable; signature counts unknown."],
			signatures: [],
			show: false,
			catalogUnavailable: true,
			candidates: [{ id: cve, published: true, reason: "Named in advisory", associations: [], links: [] }],
		},
		false,
	);
	expect(view.warnings).toEqual(["F5 catalog unavailable; signature counts unknown."]);
	expect(JSON.stringify(view.sections)).not.toContain("F5 catalog unavailable");
});

test("restored filtered coverage labels namespace totals and keeps read diagnostics in expansion", () => {
	const report: SignatureReport = {
		summary: "2 matching signatures",
		notes: [
			"demo · 3 applications observed (incomplete inventory) · 3 Unknown",
			"virtual_hosts inventory incomplete: F5 read failed for /api/inventory (HTTP 403)",
		],
		signatures: [first, second],
		show: true,
		coverage: {
			warnings: ["virtual_hosts inventory incomplete: F5 read failed for /api/inventory (HTTP 403)"],
			rows: [
				{
					kind: "http_loadbalancers",
					name: "shop",
					status: "Unknown",
					evidence: [
						`Default · /api/policy · ${first.id} · Unknown · staging evidence unavailable`,
						`Route 1 · /api/policy · ${second.id} · Unknown · staging evidence unavailable`,
						`Route 2 · Unknown · F5 read failed for /api/route (HTTP 403)`,
						"Deployment status unavailable: HTTP 403",
					],
				},
			],
		},
	};
	const preview = JSON.stringify(signatureView(report, false));
	expect(preview).toContain("Application scope: shop");
	expect(preview).toContain("Namespace demo · 3 applications observed");
	expect(preview.match(/staging evidence unavailable/g)).toHaveLength(1);
	expect(preview).toContain('"Serving-site deployment":"Unverified"');
	expect(preview).not.toContain("HTTP 403");
	expect(signatureView(report, false).hasHiddenDetails).toBe(true);
	const expanded = JSON.stringify(signatureView(report, true));
	expect(expanded).toContain("F5 read failed for /api/route");
	expect(expanded).toContain("Route 1");
	expect(expanded.match(/Description · /g)).toHaveLength(2);
});

test("restored WAF web sources are visible before search counters", () => {
	const report = {
		summary: "Log4j · CVE identity unverified",
		notes: [
			"F5 catalog v1: 3 literal matches",
			"CVE Program: 2 keyword results",
			"Web sources: https://example.com/a https://example.com/b",
		],
		signatures: [],
		show: false,
	};
	const view = signatureView(report, false);
	expect(view.hasHiddenDetails).toBe(true);
	expect(JSON.stringify(view.sections)).not.toContain("keyword results");
	expect(JSON.stringify(signatureView(report, true).sections)).toContain("2 keyword results");
	const sources = view.sections?.find(section => section.kind === "list" && section.title === "Web sources");
	expect(sources?.kind).toBe("list");
	if (sources?.kind === "list") {
		expect(sources.items).toHaveLength(2);
		expect(sources.items[0]).toContain("https://example.com/a");
		expect(sources.items[1]).toContain("https://example.com/b");
	}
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
		[`${root}active_service_policies`]: { service_policies: [{ name: "policy", namespace: "shared" }] },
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

test("persist and restore a completed WAF report before the first assistant turn", async () => {
	using workspace = TempDir.createSync("xcsh-waf-resume-");
	const manager = SessionManager.create(workspace.path(), workspace.path());
	const report: SignatureReport = { summary: "Published CVE record", notes: [], signatures: [], show: false };
	const errors: string[] = [];
	try {
		const ctx = {
			settings: { get: () => undefined },
			session: {
				sessionId: manager.getSessionId(),
				sessionManager: manager,
				getActiveToolNames: () => ["waf_signatures"],
				getToolByName: () => ({
					execute: async () => ({ content: [{ type: "text", text: report.summary }], details: report }),
				}),
				sendCustomMessage: async (message: {
					customType: string;
					content: string;
					display: boolean;
					details: SignatureReport;
				}) =>
					manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details),
			},
			editor: { addToHistory() {}, setText() {} },
			rebuildChatFromMessages() {},
			showError: (message: string) => errors.push(message),
		} as unknown as InteractiveModeContext;
		await runSignatureCommand(ctx, "Which CVEs are called ExampleShell?", {
			query: "ExampleShell",
			nickname: true,
			publicOnly: true,
		});
		expect(errors).toEqual([]);
		const restored = await SessionManager.open(manager.getSessionFile()!);
		try {
			expect(restored.getBranch().at(-1)).toMatchObject({
				type: "custom_message",
				customType: "WAF signatures",
				details: report,
			});
		} finally {
			await restored.close();
		}
	} finally {
		await manager.close();
	}
});

test("leaves source-directed public CVE requests to web search", () => {
	expect(parseSignatureIntent("Find Log4Shell CVE-2021-44228 from Apache, CISA, and NVD sources.")).toBeUndefined();
	expect(parseSignatureIntent(`Find ${cve} and cite official advisories.`)).toBeUndefined();
	expect(parseSignatureIntent(`Search the web for ${cve}.`)).toBeUndefined();
	expect(parseSignatureIntent(`Find WAF signatures for ${cve} and cite sources.`)).toMatchObject({ query: cve });
	expect(
		parseSignatureIntent(`Are our applications protected from ${cve} according to the configured WAF policy?`),
	).toMatchObject({ query: cve, coverage: true });
	expect(parseSignatureIntent(cve)).toMatchObject({ query: cve });
});

test("select a matching request route and retain uncertainty when selectors are missing", async () => {
	const root = "/api/config/namespaces/demo/";
	const read = async (path: string) => fixtures[path];
	const fixtures: Record<string, unknown> = {
		[`${root}http_loadbalancers`]: { items: [{ name: "shop" }] },
		[`${root}virtual_hosts`]: { items: [] },
		[`${root}http_loadbalancers/shop`]: {
			spec: {
				app_firewall: { name: "policy" },
				routes: [
					{
						simple_route: {
							path: { prefix: "/api" },
							http_method: "POST",
							advanced_options: { disable_waf: {} },
						},
					},
					{ simple_route: { path: { prefix: "/api" }, advanced_options: {} } },
				],
				waf_exclusion_rules: [
					{ exact_value: "api.example.test", path_prefix: "/api", methods: ["GET"], waf_skip_processing: {} },
				],
			},
		},
		[`${root}app_firewalls/policy`]: {
			spec: { blocking: {}, detection_settings: { disable_staging: {}, disable_suppression: {} } },
		},
	};
	const lookup = async (request: { path: string; host?: string; method?: string }) => {
		const result = await assessApplications(
			"demo",
			[first],
			read,
			undefined,
			undefined,
			"http",
			"shop",
			undefined,
			request,
		);
		return result.rows[0];
	};
	const disabled = await lookup({ path: "/api", method: "POST" });
	expect(disabled?.routes?.map(route => route.route)).toEqual(["Route 1"]);
	expect(disabled?.routes?.[0]?.signatures[0]).toMatchObject({ status: "WAF disabled or signature excluded" });
	const ambiguous = await lookup({ path: "/api" });
	expect(ambiguous?.status).toBe("Unknown");
	expect(ambiguous?.policyReasons?.join(" ")).toContain("HTTP method");
	const excluded = await lookup({ path: "/api", method: "GET", host: "api.example.test" });
	expect(excluded?.routes?.map(route => route.route)).toEqual(["Route 2"]);
	expect(excluded?.routes?.[0]?.signatures[0]).toMatchObject({ action: "SIG_BLOCK", reason: "excluded by WAF rule" });
	const incomplete = await lookup({ path: "/api", method: "GET" });
	expect(incomplete?.routes?.[0]?.signatures[0]).toMatchObject({ action: "SIG_BLOCK", status: "Unknown" });
	const defaultRoute = await lookup({ path: "/public", method: "GET" });
	expect(defaultRoute?.routes?.[0]?.signatures[0]).toMatchObject({
		action: "SIG_BLOCK",
		status: "Configured to block",
		effectiveStatus: "Unknown",
	});
});

const modifierPairs = Array.from({ length: 8 }, (_, index) => {
	const [a, b, c] = [1, 2, 4].map(bit => Boolean(bit & index));
	return {
		attached: a,
		override: b,
		staged: c,
		excluded: a !== b,
		suppression: b !== c,
		deployed: a !== c,
	};
});

test.each(modifierPairs)("combines WAF modifiers %j", async fixture => {
	const root = "/api/config/namespaces/demo/";
	const paths: Record<string, unknown> = {
		[`${root}http_loadbalancers`]: { items: [{ name: "shop" }] },
		[`${root}virtual_hosts`]: { items: [{ name: "vh", owner_view: { kind: "http_loadbalancer", name: "shop" } }] },
		[`${root}http_loadbalancers/shop`]: {
			spec: {
				...(fixture.attached && { app_firewall: { name: "policy" } }),
				routes: [{ simple_route: { advanced_options: fixture.override ? { disable_waf: {} } : {} } }],
				...(fixture.excluded && {
					waf_exclusion_rules: [{ any_path: {}, any_domain: {}, waf_skip_processing: {} }],
				}),
			},
		},
		[`${root}app_firewalls/policy`]: {
			spec: {
				blocking: {},
				detection_settings: { [fixture.suppression ? "enable_suppression" : "disable_suppression"]: {} },
			},
		},
		[`${root}http_loadbalancers/shop?response_format=GET_RSP_FORMAT_STATUS`]: {
			status: [{ cdn_site_status: { site: "edge", status: "DEPLOYMENT_STATUS_DEPLOYED" } }],
		},
		"/api/config/namespaces/system/sites/edge?response_format=GET_RSP_FORMAT_STATUS": {
			status: [
				{
					waf_signatures_status: {
						deployment_state: "SUCCESS",
						deployed_version: fixture.deployed ? "fixture" : "old",
					},
				},
			],
		},
		"/api/ml/data/namespaces/demo/virtual_hosts/vh/staged_signatures": {
			staged_signatures: fixture.staged ? [{ id: first.id, state: "Staged" }] : [],
		},
	};
	const report = await assessApplications(
		"demo",
		[first],
		async (path, body) => {
			if (path.endsWith("/staged_signatures")) expect(body).toEqual({ namespace: "demo", vh_name: "vh" });
			return paths[path];
		},
		undefined,
		"fixture",
		"http",
		"shop",
	);
	const row = report.rows[0];
	const outcome = !fixture.attached
		? "No WAF attachment"
		: fixture.excluded
			? "WAF disabled or signature excluded"
			: fixture.staged
				? "Monitoring or staged"
				: fixture.suppression
					? "Unknown"
					: "Configured to block";
	expect(row?.routes?.[0]?.signatures[0]).toMatchObject({
		action: fixture.attached ? "SIG_BLOCK" : "Unknown",
		status: outcome,
	});
	expect(row?.routes?.[1]?.signatures[0]?.status).toBe(
		fixture.override ? "WAF disabled or signature excluded" : outcome,
	);
	expect(row?.verifiedSites).toEqual(fixture.deployed ? ["edge"] : []);
});
