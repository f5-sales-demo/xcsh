import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contextRegression from "../bench/capability-routing/context-regression.json";
import development from "../bench/capability-routing/development.json";
import { MarketplaceManager } from "../src/extensibility/plugins/marketplace";
import consoleDocuments from "../src/internal-urls/console-release-documents.generated.json";
import { builtinCommandClassifications } from "../src/routing/builtin-command-classifications";
import {
	analyzeCapabilityRequest,
	type CapabilityCandidate,
	isRestrictedCapabilityRequest,
	parseCapabilityLibrary,
	prepareCapabilityNativeCall,
	prepareExactWorkspaceFind,
	retrieveCapabilities as retrieve,
	validateCapabilitySelection,
} from "../src/routing/capability-classification";
import { contextRequiredClauses, referencesPreviousResult } from "../src/routing/context-admission";
import {
	baseClassifications,
	nativeClassifications,
	tenantClassifications,
} from "../src/routing/native-classifications";
import { loadPluginClassifications } from "../src/routing/plugin-classifications";
import { BUILTIN_SLASH_COMMAND_DEFS } from "../src/slash-commands/builtin-registry";
import { BUILTIN_TOOLS, HIDDEN_TOOLS } from "../src/tools";

function plugin(name: string, anchors: string[], marketplace = "first-party"): CapabilityCandidate {
	return {
		id: `plugin:${name}@${marketplace}`,
		plugin: { name, marketplace, state: "absent", revision: "fixture" },
		intent: name,
		anchors,
	};
}

test("leaves definitions of a plugin and its aliases informational", () => {
	const candidate = plugin("reference-ledger", ["reference ledger"]);
	expect(retrieveCapabilities("Summarize what the reference ledger refers to.", [candidate])).toEqual([]);
	expect(retrieveCapabilities("Describe what reference-ledger means.", [candidate])).toEqual([]);
	const mixed = analyzeCapabilityRequest(
		"Summarize what the reference ledger refers to, then check reference-ledger readiness.",
	);
	expect(mixed.clauses.map(clause => clause.positive)).toEqual(["check reference-ledger readiness."]);
	expect(retrieveCapabilities("Summarize what the reference ledger returned today.", [candidate])).toEqual([
		candidate,
	]);
});

test("binds an explicit qualified plugin installation preview to its named scope", () => {
	const candidate = plugin("reference-ledger", ["reference ledger"]);
	const alternative = plugin("reference-ledger", ["reference ledger"], "other-market");
	const request = analyzeCapabilityRequest(
		"Prepare installation of reference-ledger@first-party in project scope and show the exact command for review.",
	);
	expect(request.clauses[0]).toMatchObject({
		scope: "project",
		pluginInstallPreview: true,
		pluginInstallReview: "reference-ledger@first-party",
	});
	expect(retrieve(request, [candidate, alternative]).clauses[0]?.candidates).toEqual([candidate]);
	expect(
		analyzeCapabilityRequest("Preview the installation of reference-ledger@first-party in user scope.").clauses[0],
	).toMatchObject({ scope: "user", pluginInstallReview: "reference-ledger@first-party" });
	expect(
		analyzeCapabilityRequest("Prepare installation of reference-ledger in project scope.").clauses[0],
	).not.toHaveProperty("pluginInstallReview");
	expect(
		analyzeCapabilityRequest("Should I prepare installation of reference-ledger@first-party in user scope?")
			.clauses[0],
	).not.toHaveProperty("pluginInstallReview");
});

test("marks plugin previews as read-only even when the scope needs clarification", () => {
	const vague = analyzeCapabilityRequest("Preview the installation of reference-ledger.");
	expect(vague.clauses[0]).toMatchObject({ pluginInstallPreview: true });
	expect(vague.clauses[0]).not.toHaveProperty("pluginInstallReview");
	const requested = analyzeCapabilityRequest("Install reference-ledger@first-party in project scope.");
	expect(requested.clauses[0]).not.toHaveProperty("pluginInstallPreview");
});

test.each([
	["Set up chart-ledger@first-party in project scope. What command should I run?", "project"],
	["I want to add chart-ledger@first-party in user scope and give me the next step only.", "user"],
	["Please install chart-ledger@first-party in project scope. Provide the exact setup command for review.", "project"],
	["Set up chart-ledger@first-party in user scope. Show the required next step.", "user"],
	["Set up chart-ledger@first-party in user scope and show the command without installing it.", "user"],
])("binds scoped setup guidance to the named plugin and consumes its command request: %s", (question, scope) => {
	const selected = plugin("chart-ledger", ["chart ledger"]);
	const namesake = plugin("chart-ledger", ["chart ledger"], "other-market");
	const request = analyzeCapabilityRequest(question);
	expect(request.clauses).toHaveLength(1);
	expect(request.clauses[0]).toMatchObject({
		scope,
		pluginInstallReview: "chart-ledger@first-party",
		pluginInstallPreview: true,
	});
	expect(retrieve(request, [selected, namesake]).candidates).toEqual([selected]);
});

test.each([".\n", ".\r\n", "!\n\n", ". \r\n\t\r\n", ". Then "])("binds adjacent setup guidance across %j", boundary => {
	const question =
		"We need to add docs-pipeline@first-party in project scope" +
		boundary +
		"Provide the required next step.\nRead status.txt.";
	const request = analyzeCapabilityRequest(question);
	expect(request.clauses).toHaveLength(2);
	expect(request.clauses[0]).toMatchObject({
		pluginInstallPreview: true,
		pluginInstallReview: "docs-pipeline@first-party",
		scope: "project",
	});
	expect(request.clauses[1]?.positive).toBe("Read status.txt.");
});

test("does not interpret F5 in a qualified Marketplace setup preview as a status request", () => {
	const request = analyzeCapabilityRequest(
		"Set up sales-engineer@f5-sales-demo-marketplace in project scope. Give the installation command first.",
	);
	expect(request.clauses).toHaveLength(1);
	expect(request.clauses[0]).toMatchObject({ pluginInstallPreview: true, scope: "project" });
	expect(request.clauses[0]).not.toHaveProperty("cloudstatus");
});

test("keeps guided setup read-only and keeps a neighboring operation", () => {
	const request = analyzeCapabilityRequest(
		"Set up chart-ledger in project scope. Show me the installation command. Then read status.txt.",
	);
	expect(request.clauses).toHaveLength(2);
	expect(request.clauses[0]).toMatchObject({ scope: "project", pluginInstallPreview: true });
	expect(request.clauses[0]).not.toHaveProperty("pluginInstallReview");
	expect(request.clauses[1]?.positive).toBe("read status.txt.");
	for (const text of [
		"Set up chart-ledger@first-party in project scope.",
		"Install chart-ledger@first-party in project scope. Verify it is ready.",
		"A teammate wrote: “Set up chart-ledger@first-party in project scope.” Show me the command.",
		"Explain how to set up chart-ledger@first-party in project scope.",
		"I want to add a section to the guide. Show me the command.",
	]) {
		expect(analyzeCapabilityRequest(text).clauses.some(clause => clause.pluginInstallPreview)).toBe(false);
	}
});

test("a scoped setup preview never substitutes a different catalog identity", () => {
	const request = analyzeCapabilityRequest(
		"Set up chart-ledger@missing-market in user scope. Give the installation command first.",
	);
	expect(request.clauses[0]?.pluginInstallReview).toBe("chart-ledger@missing-market");
	const namesake = plugin("chart-ledger", ["chart ledger"]);
	const unrelated = plugin("setup-guide", ["installation command", "scope"]);
	expect(retrieve(request, [namesake, unrelated]).candidates).toEqual([]);
});

test.each([
	"A teammate wrote “Add docs-pipeline@first-party in user scope.” Explain what that sentence means.",
	"Someone wrote: `xcsh plugin install docs-pipeline@first-party`. What does that command mean?",
	"What does 'Please set up docs-pipeline@first-party in project scope' mean?",
])("does not retrieve a Marketplace plugin from quoted operational text: %s", question => {
	const candidate = plugin("docs-pipeline", ["docs pipeline"]);
	expect(retrieveCapabilities(question, [candidate])).toEqual([]);
});

test("keeps a separate operation and a quoted plugin argument", () => {
	const question =
		"A teammate wrote “Add docs-pipeline@first-party in user scope.” Then " +
		"set up `chart-ledger@first-party` in project scope. Show the exact command.";
	const reported = plugin("docs-pipeline", ["docs pipeline"]);
	const requested = plugin("chart-ledger", ["chart ledger"]);
	const result = retrieve(analyzeCapabilityRequest(question), [reported, requested]);
	expect(result.candidates).toEqual([requested]);
	expect(result.clauses[0]?.clause).toMatchObject({
		pluginInstallReview: "chart-ledger@first-party",
		scope: "project",
	});
});

test("rejects evidence taken only from a quoted Marketplace command while preserving an actual read", () => {
	const question = "Check docs-pipeline readiness with the note “Add docs-pipeline@first-party in user scope.”";
	const candidate = plugin("docs-pipeline", ["docs pipeline"]);
	const result = retrieve(analyzeCapabilityRequest(question), [candidate]);
	expect(result.candidates).toEqual([candidate]);
	const proposal = (evidence: string) =>
		validateCapabilitySelection(result, JSON.stringify({ operations: [{ clause: 1, id: candidate.id, evidence }] }));
	expect(proposal("Add docs-pipeline@first-party in user scope.").reason).toBe("ungrounded");
	expect(proposal("Check docs-pipeline readiness").reason).toBe("accepted");
});

test("prepares only exact basename searches confined to the current workspace", () => {
	expect(
		prepareExactWorkspaceFind(
			"Find and report the exact file scope-catalog.txt in the current project. Return the filename.",
		),
	).toEqual({ name: "find", arguments: { pattern: "**/scope-catalog.txt" } });
	expect(prepareExactWorkspaceFind("Could you find the file named `scope-catalog.ts` in this workspace?")).toEqual({
		name: "find",
		arguments: { pattern: "**/scope-catalog.ts" },
	});
	for (const question of [
		"Find *.txt in the current project.",
		"Find ../scope-catalog.txt in the current project.",
		"Find scope-catalog.txt in the current project and show its contents.",
		"Find scope-catalog.txt in /tmp.",
		"Find scope-catalog.txt or scope-inventory.txt in the current project.",
	]) {
		expect(prepareExactWorkspaceFind(question)).toBeUndefined();
	}
});

function retrieveCapabilities(question: string, candidates: readonly CapabilityCandidate[]) {
	return retrieve(analyzeCapabilityRequest(question), candidates).candidates;
}

function select(
	question: string,
	candidates: readonly CapabilityCandidate[],
	operations: readonly { clause: number; id: string; evidence: string }[],
) {
	return validateCapabilitySelection(
		retrieve(analyzeCapabilityRequest(question), candidates),
		JSON.stringify({ operations }),
	);
}

describe("shared capability classification", () => {
	test("covers every factory and keeps hidden factories internal", () => {
		expect(Object.keys(nativeClassifications).sort()).toEqual(
			Object.keys({ ...BUILTIN_TOOLS, ...HIDDEN_TOOLS }).sort(),
		);
		for (const name of Object.keys(HIDDEN_TOOLS)) expect(nativeClassifications[name]).toBeNull();
	});

	test("audits every built-in slash command and keeps only mixed operations in both catalogs", () => {
		expect(Object.keys(builtinCommandClassifications).sort()).toEqual(
			BUILTIN_SLASH_COMMAND_DEFS.map(({ name }) => name).sort(),
		);
		expect(
			Object.keys(tenantClassifications)
				.filter(name => name in baseClassifications)
				.sort(),
		).toEqual(["tls_audit", "waf_signatures", "xc_configuration_guidance", "xcsh_blindfold", "xcsh_console"]);
	});

	test("retrieves and validates the native Support capability for plain ticket questions", () => {
		const [intent, ...anchors] = nativeClassifications.xcsh_support!;
		const support = { id: "native:xcsh_support", nativeTool: "xcsh_support", intent, anchors };
		for (const question of [
			"Are there any open tickets?",
			"Show me my tickets",
			"Which tickets mention Client Side Defense?",
		]) {
			expect(retrieveCapabilities(question, [support])).toEqual([support]);
			expect(select(question, [support], [{ clause: 1, id: support.id, evidence: question }])).toMatchObject({
				reason: "accepted",
				operations: [{ candidate: support }],
			});
		}
	});

	test("keeps explicit bundled reference reads out of marketplace capability routing", () => {
		for (const request of [
			"Use the read tool on xcsh://terraform-workflow. Report how to check an exact schema field.",
			"Use the read tool on xcsh://api-tool-reference, then say what API resource a SecureMesh Site v2 creation targets.",
			"Please use `read` to open 'xcsh://api-tool-reference' and summarize the API guidance.",
			"Read xcsh://terraform-workflow and summarize it.",
		]) {
			expect(analyzeCapabilityRequest(request, true)).toEqual({ reason: "explicit-command", clauses: [] });
		}
		expect(analyzeCapabilityRequest("Read xcsh://api-spec/sample").reason).toBe("admitted");
	});

	test("separates Terraform from an Azure operation", () => {
		const terraform = plugin("terraform", ["terraform"]);
		const azure = plugin("azure", ["azure"]);
		const question = "Run Terraform plan for Azure";
		const candidates = retrieveCapabilities(question, [terraform, azure]);
		expect(candidates.map(candidate => candidate.id)).toEqual([terraform.id]);
		expect(select(question, candidates, [{ clause: 1, id: terraform.id, evidence: question }])).toMatchObject({
			reason: "accepted",
			operations: [{ candidate: terraform }],
		});
	});

	test("rejects unsupported, ungrounded, canceled and explanatory proposals", () => {
		const github = plugin("github", ["github", "pull requests"]);
		for (const question of [
			"What are GitHub pull requests?",
			"Do not list GitHub pull requests",
			"Show the weather",
		]) {
			expect(select(question, [github], [{ clause: 1, id: github.id, evidence: question }]).reason).not.toBe(
				"accepted",
			);
		}
		const question = "List GitHub pull requests";
		for (const operation of [
			{ clause: 1, id: "unknown", evidence: question },
			{ clause: 2, id: github.id, evidence: question },
			{ clause: 1, id: github.id, evidence: "GitHub pull requests" },
			{ clause: 1, id: github.id, evidence: "List" },
		])
			expect(select(question, [github], [operation]).reason).not.toBe("accepted");
	});

	test("retains duplicate catalog candidates beyond the model packet for explicit user choice", () => {
		const question = "List open GitHub pull requests";
		const github = plugin("github", ["github", "pull requests"]);
		const mirrors = Array.from({ length: 12 }, (_, i) => plugin("github", ["github"], `mirror-${i}`));
		const retrieval = retrieve(analyzeCapabilityRequest(question), [github, ...mirrors]);
		expect(retrieval.candidates).toHaveLength(10);
		expect(select(question, [github, ...mirrors], [{ clause: 1, id: github.id, evidence: question }])).toMatchObject({
			reason: "accepted",
			operations: [{ candidate: github, alternatives: expect.arrayContaining(mirrors) }],
		});
	});

	test("accepts data-only libraries and rejects arbitrary references and fields", () => {
		const entry = {
			id: "list",
			intent: "Read existing records",
			examples: ["List existing records"],
			capability: { kind: "integration" as const, name: "fixture" },
		};
		expect(parseCapabilityLibrary({ version: 1, entries: [entry] })).toEqual([entry]);
		expect(parseCapabilityLibrary({ version: 2, entries: [entry] })).toBeUndefined();
		expect(parseCapabilityLibrary({ version: 1, entries: [{ ...entry, exec: "fixture" }] })).toBeUndefined();
		expect(
			parseCapabilityLibrary({
				version: 1,
				entries: [{ ...entry, capability: { kind: "skill", name: "../escape" } }],
			}),
		).toBeUndefined();
	});
});

test("requires the current catalog qualification and scope", () => {
	const github = plugin("github", ["github", "pull requests"]);
	const mirror = plugin("github", ["github"], "mirror");
	const question = "List pull requests on github@mirror in this project only";
	expect(retrieveCapabilities(question, [github, mirror]).map(candidate => candidate.id)).toEqual([mirror.id]);
	expect(analyzeCapabilityRequest(question).clauses[0]?.scope).toBe("project");
	expect(analyzeCapabilityRequest("List GitHub pull requests for the project x").clauses[0]?.scope).toBe("user");
	expect(retrieveCapabilities("Show me how to list GitHub PRs", [github])).toEqual([]);
	expect(isRestrictedCapabilityRequest("ARTEX restricted operation fixture")).toBe(true);
});

test("uses a separate clause for a distinct cloud operation", () => {
	const terraform = plugin("terraform", ["terraform"]);
	const azure = plugin("azure", ["azure"]);
	const question = "Run Terraform plan for Azure, then list Azure resource groups.";
	const candidates = retrieveCapabilities(question, [terraform, azure]);
	expect(
		select(question, candidates, [
			{ clause: 1, id: terraform.id, evidence: "Run Terraform plan for Azure" },
			{ clause: 2, id: azure.id, evidence: "list Azure resource groups" },
		]),
	).toMatchObject({ reason: "accepted", operations: [{ candidate: terraform }, { candidate: azure }] });
	expect(
		select(question, candidates, [{ clause: 1, id: azure.id, evidence: "list Azure resource groups" }]).reason,
	).toBe("unknown-selection");
});

function acceptsGroundedCandidate(question: string, candidates: readonly CapabilityCandidate[], id: string): boolean {
	const retrieval = retrieve(analyzeCapabilityRequest(question), candidates);
	return retrieval.clauses.some(
		({ clause, candidates: options }) =>
			options.some(candidate => candidate.id === id) &&
			validateCapabilitySelection(
				retrieval,
				JSON.stringify({
					operations: [{ clause: clause.id, id, evidence: clause.text }],
				}),
			).reason === "accepted",
	);
}

test("development prompts retrieve and ground every routable native factory", () => {
	const native = Object.entries(nativeClassifications).flatMap(([name, entry]) =>
		entry ? [{ id: name, intent: entry[0], anchors: entry.slice(1), nativeTool: name }] : [],
	);
	expect(Object.keys(development.native).sort()).toEqual(native.map(candidate => candidate.id).sort());
	expect(Object.keys(development.nativeParaphrases).sort()).toEqual(Object.keys(development.native).sort());
	for (const [id, question] of [
		...Object.entries(development.native),
		...Object.entries(development.nativeParaphrases),
	]) {
		expect(acceptsGroundedCandidate(question, native, id), question).toBe(true);
	}
});

test("development prompts cover every plugin in the embedded catalog without a registry write", async () => {
	const home = await mkdtemp(join(tmpdir(), "xcsh-classification-corpus-"));
	try {
		const marketplacesRegistryPath = join(home, "marketplaces.json");
		const manager = new MarketplaceManager({
			marketplacesRegistryPath,
			installedRegistryPath: join(home, "installed_plugins.json"),
			marketplacesCacheDir: join(home, "markets"),
			pluginsCacheDir: join(home, "plugins"),
		});
		const { candidates } = await loadPluginClassifications(home, () => [], undefined, manager, home);
		expect(Object.keys(development.marketplace).sort()).toEqual(
			[...candidates.flatMap(candidate => candidate.plugin?.name ?? []), "artex"].sort(),
		);
		expect(Object.keys(development.marketplaceIndirect).sort()).toEqual(Object.keys(development.marketplace).sort());
		for (const [name, question] of [
			...Object.entries(development.marketplace),
			...Object.entries(development.marketplaceIndirect),
		]) {
			if (name === "artex") expect(isRestrictedCapabilityRequest(question)).toBe(true);
			else
				expect(
					acceptsGroundedCandidate(question, candidates, `plugin:${name}@f5-sales-demo-marketplace`),
					question,
				).toBe(true);
		}
		for (const name of Object.keys(development.marketplace)) {
			const question = `Do not use ${name}. Explain how this integration works.`;
			expect(retrieveCapabilities(question, candidates), question).toEqual([]);
		}
		const console = retrieveCapabilities(
			"Use the Chrome Console tool chrome_console to open XC Console Home",
			candidates,
		);
		expect(console).toEqual([
			expect.objectContaining({
				id: "plugin:chrome@f5-sales-demo-marketplace",
				plugin: expect.objectContaining({ state: "absent" }),
			}),
		]);
		expect(console[0]?.capability).toBeUndefined();
		expect(await Bun.file(marketplacesRegistryPath).exists()).toBe(false);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("retrieves indirect and qualified operational wording", () => {
	const azure = plugin("azure", ["resource groups"]);
	const terraform = plugin("terraform", ["terraform"]);
	const zoom = plugin("zoom", ["zoom"]);
	const questions = [
		["Which subscriptions can I see, and which resource groups are visible?", azure],
		["Run Terraform plan for Azure without applying any changes.", terraform],
		["What's the status of my Zoom meeting?", zoom],
	] as const;
	for (const [question, candidate] of questions)
		expect(retrieveCapabilities(question, [candidate]), question).toEqual([candidate]);
	expect(isRestrictedCapabilityRequest("ARTEX test refusal fixture")).toBe(true);
});

test("recognizes independent operational clauses and ignores their local exclusions", () => {
	const azure = plugin("azure", ["Azure", "resource groups", "az"]);
	const terraform = plugin("terraform", ["Terraform"]);
	const github = plugin("github", ["GitHub", "pull requests"]);
	const cases = [
		["Using az only, no Terraform, which resource groups are visible?", [azure.id]],
		["Show what a Terraform plan would change for Azure, but don't apply anything.", [terraform.id]],
		["Which pull requests are still open on the remote GitHub repo?", [github.id]],
		["Do not use GitHub. Which Azure resource groups do I have?", [azure.id]],
		["Terraform plan for Azure, then which GitHub pull requests are still open?", [terraform.id, github.id]],
	] as const;
	for (const [question, expected] of cases)
		expect(
			retrieveCapabilities(question, [azure, terraform, github])
				.map(candidate => candidate.id)
				.sort(),
			question,
		).toEqual([...expected].sort());
});

test("grounds follow-up questions about the collection and indirect brand review", () => {
	const azure = plugin("azure", ["az", "resource groups"]);
	const brand = plugin("brand", ["brand guidelines"]);
	const question = "Using az, no Terraform, which subscriptions can I see and what resource groups sit in them?";
	expect(
		select(
			question,
			[azure],
			[
				{ clause: 1, id: azure.id, evidence: "Using az, no Terraform, which subscriptions can I see" },
				{ clause: 2, id: azure.id, evidence: "what resource groups sit in them?" },
			],
		).reason,
	).toBe("accepted");
	const review = "Take a look at this slide and tell me whether it follows the brand guidelines.";
	expect(
		select(
			review,
			[brand],
			[{ clause: 2, id: brand.id, evidence: "tell me whether it follows the brand guidelines." }],
		).reason,
	).toBe("accepted");
});

test("validates the exact clause ordinal when a provider serializes it as text", () => {
	const evidence = "Which pull requests are still open on the remote GitHub repo?";
	const github = plugin("github", ["GitHub", "pull requests"]);
	const retrieval = retrieve(analyzeCapabilityRequest(evidence), [github]);
	const proposal = (clause: string | number, quote = evidence) =>
		validateCapabilitySelection(
			retrieval,
			JSON.stringify({ operations: [{ clause, id: github.id, evidence: quote }] }),
		);
	expect(proposal("1").reason).toBe("accepted");
	expect(proposal(1).reason).toBe("accepted");
	for (const clause of ["01", " 1", "2", "1.0", 1.1]) expect(proposal(clause).reason).toBe("unknown-selection");
	expect(proposal("1", "Show GitHub issues.").reason).toBe("ungrounded");
});

test("retains exact spans, scopes and evidence when constraints follow a request", () => {
	const question =
		"  Plan Terraform for Azure in this workspace only, but don't apply any changes. List Azure resource groups.";
	const terraform = plugin("terraform", ["Terraform"]);
	const azure = plugin("azure", ["Azure", "resource groups"]);
	const request = analyzeCapabilityRequest(question);
	expect(request.clauses.map(clause => [question.slice(clause.start, clause.end), clause.scope])).toEqual([
		["Plan Terraform for Azure in this workspace only, but don't apply any changes", "project"],
		["List Azure resource groups.", "user"],
	]);
	expect(
		select(
			question,
			[terraform, azure],
			[
				{ clause: 1, id: terraform.id, evidence: "Plan Terraform for Azure" },
				{ clause: 2, id: azure.id, evidence: "List Azure resource groups" },
			],
		).reason,
	).toBe("accepted");
});

test("reserves space for a second operation and verifies tool search matches against the quote", () => {
	const question = "List GitHub pull requests, then show the value of 2 plus 2.";
	const mirrors = Array.from({ length: 11 }, (_, i) => plugin("github", ["GitHub"], `mirror-${i}`));
	const calc = { id: "native:calc", nativeTool: "calc", intent: "arithmetic", anchors: [] };
	const retrieval = retrieve(analyzeCapabilityRequest(question), [...mirrors, calc], query =>
		query.includes("2 plus 2") ? ["calc"] : [],
	);
	expect(retrieval.candidates).toHaveLength(10);
	expect(retrieval.candidates).toContain(calc);
	expect(
		validateCapabilitySelection(
			retrieval,
			JSON.stringify({ operations: [{ clause: 2, id: calc.id, evidence: "show the value of 2 plus 2" }] }),
		).reason,
	).toBe("accepted");
	expect(
		validateCapabilitySelection(
			retrieval,
			JSON.stringify({ operations: [{ clause: 2, id: calc.id, evidence: "show the value" }] }),
		).reason,
	).toBe("ungrounded");
});

test("retrieves and prepares a direct read of one named local file", () => {
	const [intent, ...anchors] = nativeClassifications.read!;
	const read = { id: "native:read", nativeTool: "read", intent, anchors };
	const question = "Please read read-acceptance.txt and return its exact contents.";
	const result = select(question, [read], [{ clause: 1, id: read.id, evidence: question }]);
	expect(result.reason).toBe("accepted");
	if (result.reason !== "accepted") throw new Error("Missing grounded named file read");
	expect(prepareCapabilityNativeCall(result.operations[0]!)).toEqual({
		name: "read",
		arguments: { path: "read-acceptance.txt" },
	});
	for (const other of [
		"Read report.txt or notes.txt.",
		"Read report.txt or a different file.",
		"Read report.txt alongside notes.txt.",
		"Read ../private.txt.",
		"Read https://example.com/report.txt.",
		"Edit report.txt.",
		"Read report.txt but do not use read.",
	]) {
		expect(retrieveCapabilities(other, [read]), other).toEqual([]);
	}
});

test("rejects a quote taken from an excluded span", () => {
	const terraform = plugin("terraform", ["Terraform"]);
	const question = "Show a Terraform plan for Azure, without applying this Terraform plan.";
	expect(select(question, [terraform], [{ clause: 1, id: terraform.id, evidence: "Terraform plan." }]).reason).toBe(
		"ungrounded",
	);
});

const chrome = plugin("chrome", ["chrome", "console", "audit logs"], "f5-sales-demo-marketplace");
const chromeConsole: CapabilityCandidate = {
	...chrome,
	id: `${chrome.id}:open-console`,
	plugin: { ...chrome.plugin!, state: "ready", scope: "user" },
	intent: "Operate the active XC Console in Chrome",
	examples: ["open XC Console Home", "show XC Audit Logs for the last 7 days in Chrome"],
	capability: { kind: "tool", name: "chrome_console" },
};
const chromeDiagnostics: CapabilityCandidate = {
	...chromeConsole,
	id: `${chrome.id}:network-evidence`,
	intent: "Inspect Chrome network evidence",
	capability: { kind: "tool", name: "xcsh_chrome" },
};
const chromeNeighbors: CapabilityCandidate[] = [
	...["xcsh_console", "xcsh_api", "browser"].map(name => {
		const [intent, ...anchors] = nativeClassifications[name]!;
		return { id: `native:${name}`, nativeTool: name, intent, anchors };
	}),
	chrome,
	chromeDiagnostics,
];
const rankChromeTools = () => ["xcsh_console", "xcsh_api", "browser", "xcsh_chrome", "chrome_console"];

describe("Chrome Console routing", () => {
	test("plans the missing bundled Chrome dependency for explicit read-only navigation", () => {
		const question =
			"Use the Chrome Console tool chrome_console to open XC Console Home and then Audit Logs for the past week. " +
			"Take a screenshot after each navigation. Use read-only navigation and include both saved links.";
		const request = analyzeCapabilityRequest(question);
		expect(request.clauses[0]?.text).toBe(
			"Use the Chrome Console tool chrome_console to open XC Console Home and then Audit Logs for the past week",
		);
		const retrieval = retrieve(request, chromeNeighbors, rankChromeTools);
		expect(retrieval.clauses[0]?.candidates).toEqual([chrome]);
		expect(retrieval.clauses[0]?.candidates[0]?.capability).toBeUndefined();
		expect(
			validateCapabilitySelection(
				retrieval,
				JSON.stringify({ operations: [{ clause: 1, id: chrome.id, evidence: request.clauses[0]?.text }] }),
			),
		).toMatchObject({ reason: "accepted" });
		expect(retrieve(request, [...chromeNeighbors, chromeConsole], rankChromeTools).clauses[0]?.candidates).toEqual([
			chromeConsole,
		]);
	});
	test.each([
		'"Use chrome_console to open XC Console Home" and then Audit Logs for the past week.',
		"Do not use chrome_console to open XC Console Home and then Audit Logs for the past week.",
		"Use chrome_console to open XC Console Home and then Audit Logs link for the past week.",
		"Use chrome_console to open XC Console Home and then list GitHub pull requests.",
	])("preserves the clause boundary for %s", question => {
		expect(analyzeCapabilityRequest(question).clauses.every(clause => !clause.text.includes(" and then "))).toBe(
			true,
		);
	});

	test.each([
		"Could you bring up the F5 Distributed Cloud Console home page?",
		"Take me to XC Console Home in Chrome",
		"Show XC Audit Logs in Chrome for the past day",
		"Open the last 24 hours of XC Audit Logs in Chrome",
		"Could you pull up the Audit Logs from the past week in Chrome?",
		"Show me XC Audit Logs for the past month in Chrome",
		"Look at the current Chrome Console page",
		"Could you follow link 4-2 from the latest inspection?",
		"Follow the link from the last Chrome Console inspection",
		"Please close the Chrome Console",
	])("offers only the installed Console tool for %s", question => {
		const request = analyzeCapabilityRequest(question);
		const candidates = [...chromeNeighbors, chromeConsole];
		const retrieval = retrieve(request, candidates, rankChromeTools);
		expect(retrieval.candidates).toEqual([chromeConsole]);
		expect(
			validateCapabilitySelection(
				retrieval,
				JSON.stringify({ operations: [{ clause: 1, id: chromeConsole.id, evidence: question }] }),
			),
		).toMatchObject({ reason: "accepted", operations: [{ candidate: chromeConsole }] });
	});

	test.each([
		"Inspect the current Chrome Console",
		"Follow link 4-2 from the latest inspection",
		"Close the Chrome Console",
	])("does not install a plugin for an existing-session action: %s", question => {
		expect(retrieve(analyzeCapabilityRequest(question), chromeNeighbors, rankChromeTools).candidates).toEqual([]);
	});

	test("preserves lifecycle guidance when the owning plugin is disabled or has no registered tool", () => {
		const request = analyzeCapabilityRequest("Use chrome_console to open XC Console Home");
		for (const state of ["disabled", "ready", "incompatible", "unsupported-platform"] as const) {
			const catalog = { ...chrome, plugin: { ...chrome.plugin!, state } };
			expect(retrieve(request, [catalog], rankChromeTools).candidates).toEqual([catalog]);
		}
	});

	test.each([
		["Find the URL for XC Console Home", "native:xcsh_console"],
		["Summarize XC Audit Logs using the F5 XC API", "native:xcsh_api"],
		["Open the website in the browser", "native:browser"],
		["Inspect Chrome network requests for the Console page", chromeDiagnostics.id],
		["Install chrome@f5-sales-demo-marketplace so I can open XC Console Home", chrome.id],
		["Enable the Chrome plugin", chrome.id],
	])("keeps the neighboring route for %s", (question, id) => {
		const { candidates } = retrieve(
			analyzeCapabilityRequest(question),
			[...chromeNeighbors, chromeConsole],
			rankChromeTools,
		);
		expect(candidates.map(candidate => candidate.id)).toContain(id);
		expect(candidates).not.toContain(chromeConsole);
	});

	test.each([
		"Do not open XC Console Home",
		"Could you please not close the Chrome Console?",
		'Someone wrote: "Open XC Console Home, then close the Chrome Console."',
		"Explain how to open XC Console Home in Chrome",
	])("does not admit a Console operation for %s", question => {
		const { candidates } = retrieve(analyzeCapabilityRequest(question), [chrome, chromeConsole], rankChromeTools);
		expect(candidates).toEqual([]);
	});

	test("requires grounded evidence of an unquoted action and its target", () => {
		const question = 'Open XC Console Home. The note says "Close the Chrome Console".';
		const retrieval = retrieve(analyzeCapabilityRequest(question), [chrome, chromeConsole], rankChromeTools);
		expect(retrieval.clauses).toHaveLength(1);
		for (const evidence of ["XC Console Home", "Open", "Close the Chrome Console"]) {
			expect(
				validateCapabilitySelection(
					retrieval,
					JSON.stringify({ operations: [{ clause: 1, id: chromeConsole.id, evidence }] }),
				).reason,
			).toBe("ungrounded");
		}
		const mixed = 'Open XC Console Home with the note "Close the Chrome Console".';
		expect(
			select(mixed, [chromeConsole], [{ clause: 1, id: chromeConsole.id, evidence: "Close the Chrome Console" }])
				.reason,
		).toBe("ungrounded");
	});

	test("does not admit a namesake registration from another marketplace", () => {
		const namesake = { ...chromeConsole, plugin: { ...chromeConsole.plugin!, marketplace: "private-market" } };
		expect(
			retrieve(analyzeCapabilityRequest("Open XC Console Home"), [namesake], rankChromeTools).candidates,
		).toEqual([]);
	});
});

describe("conversational Console guidance", () => {
	const [intent, ...anchors] = nativeClassifications.xcsh_console!;
	const navigation = { id: "native:xcsh_console", nativeTool: "xcsh_console", intent, anchors };
	const navigate = "Where do I click to find rate limiting";
	const audit = "could you show XC Audit Logs in Chrome for the past week?";

	test.each(["ready", "absent", "disabled", "setup"] as const)(
		"keeps the catalog answer and gates the Chrome clause when the plugin is %s",
		state => {
			const candidate = state === "ready" ? chromeConsole : { ...chrome, plugin: { ...chrome.plugin!, state } };
			const request = analyzeCapabilityRequest([navigate, audit].join(" and "));
			const retrieval = retrieve(
				request,
				[
					navigation,
					...chromeNeighbors.filter(entry => entry.id !== navigation.id && entry.id !== chrome.id),
					candidate,
				],
				rankChromeTools,
			);
			expect(retrieval.clauses.map(row => row.candidates.map(entry => entry.id))).toEqual([
				[navigation.id],
				[candidate.id],
			]);
			const proposal = [
				{ clause: 1, id: navigation.id, evidence: navigate },
				{ clause: 2, id: candidate.id, evidence: audit },
			];
			const result = validateCapabilitySelection(retrieval, JSON.stringify({ operations: proposal }));
			expect(result.reason).toBe("accepted");
			if (result.reason !== "accepted") throw new Error("Expected accepted operations");
			expect(prepareCapabilityNativeCall(result.operations[0]!)).toEqual({
				name: "xcsh_console",
				arguments: { action: "navigate", query: "rate limiting" },
			});
		},
	);

	test("routes both navigation and documentation from separate clauses", () => {
		const [docsIntent, ...docsAnchors] = nativeClassifications.xcsh_docs!;
		const docs = { id: "native:xcsh_docs", nativeTool: "xcsh_docs", intent: docsIntent, anchors: docsAnchors };
		const request = analyzeCapabilityRequest(navigate + " and explain how F5 XC rate limiting works.");
		expect(
			retrieve(request, [navigation, docs, chromeConsole]).clauses.map(row => row.candidates.map(entry => entry.id)),
		).toEqual([[navigation.id], [docs.id]]);
	});

	test("grounded follow-ups keep their prior destination and recheck Chrome availability", () => {
		const followUp = "What about in Multi-Cloud App Connect?";
		const context = { consoleNavigation: { query: "rate limiting" }, previousChromeView: "audit-logs" };
		const request = analyzeCapabilityRequest(followUp, false, false, context);
		expect(request.clauses[0]?.consoleNavigation).toEqual({
			query: "rate limiting",
			workspace: "multi-cloud-app-connect",
		});
		expect(retrieve(request, [navigation, chromeConsole]).candidates).toEqual([navigation]);
		const range = analyzeCapabilityRequest("Can you show me the last 24 hours instead?", false, false, context);
		expect(retrieve(range, [navigation, chromeConsole]).candidates).toEqual([chromeConsole]);
		expect(retrieve(range, [navigation, ...chromeNeighbors]).candidates).toEqual([]);
		expect(
			analyzeCapabilityRequest("Can you show me the last 24 hours instead?").clauses[0]?.chromeConsoleFollowup,
		).toBeUndefined();
	});
});

describe("catalog-backed Console paraphrases", () => {
	const [intent, ...anchors] = nativeClassifications.xcsh_console!;
	const native = { id: "native:xcsh_console", nativeTool: "xcsh_console", intent, anchors };

	test("grounds a conversational request without an exact navigation lead", () => {
		const text = "I'm trying to track down the Origin Pools screen. What's the menu path?";
		const request = analyzeCapabilityRequest(text);
		const guidance = request.clauses.find(clause => clause.consoleNavigationCandidates?.length);
		expect(guidance?.consoleNavigationCandidates).toContainEqual({ query: "origin-pool", label: "Origin Pools" });
		const retrieval = retrieve(request, [native, chromeConsole], rankChromeTools);
		expect(retrieval.clauses.find(row => row.clause.id === guidance?.id)?.candidates).toEqual([native]);
		const result = validateCapabilitySelection(
			retrieval,
			JSON.stringify({
				operations: [
					{ clause: guidance?.id, id: native.id, evidence: guidance?.text, destinations: ["origin-pool"] },
				],
			}),
		);
		expect(result.reason).toBe("accepted");
		if (result.reason !== "accepted") throw new Error("Expected accepted navigation");
		expect(prepareCapabilityNativeCall(result.operations[0]!)).toEqual({
			name: "xcsh_console",
			arguments: { action: "navigate", query: "origin-pool" },
		});
	});

	test("retrieves catalog resources across a generated matrix of conversational wording", () => {
		const templates = [
			(label: string) => `I'm trying to track down the ${label} screen.`,
			(label: string) => `Could you direct me to the ${label} page?`,
			(label: string) => `I need the breadcrumb for ${label}.`,
			(label: string) => `My team needs a shortcut to ${label} in the XC Console.`,
			(label: string) => `I forgot which menu contains ${label}.`,
			(label: string) => `The ${label} tab is hiding from me.`,
		];
		let count = 0;
		for (const [id, resource] of Object.entries(consoleDocuments.resources)) {
			if (!resource.label || !("menu_path" in resource.console) || !resource.console.menu_path.length) continue;
			for (const phrase of templates) {
				const prompt = phrase(resource.label);
				const request = analyzeCapabilityRequest(prompt);
				const clause = request.clauses.find(clause =>
					clause.consoleNavigationCandidates?.some(option => option.query === id),
				);
				expect(clause, prompt).toBeDefined();
				const routing = retrieve(request, [native, chromeConsole]);
				const selection = validateCapabilitySelection(
					routing,
					JSON.stringify({
						operations: [{ clause: clause!.id, id: native.id, evidence: clause!.text, destinations: [id] }],
					}),
				);
				expect(selection.reason, prompt).toBe("accepted");
				count++;
			}
			for (const prompt of [
				`List my current ${resource.label}.`,
				`I need a shortcut to ${resource.label} in the Azure portal.`,
			]) {
				expect(
					analyzeCapabilityRequest(prompt).clauses.every(
						clause => !clause.consoleNavigation && !clause.consoleNavigationCandidates,
					),
					prompt,
				).toBe(true);
				count++;
			}
		}
		expect(count).toBeGreaterThanOrEqual(400);
	});

	test.each([
		["I'm not sure which menu contains TLS Certificates", "certificate"],
		['I don\'t know which tab has the "Origin Pools" screen', "origin-pool"],
		["I'm after a link to Multi-Cloud App Connect Audit Logs", "Audit Logs"],
		[
			"Could you point me to the rate limiting menu in workspace Multi-Cloud App Connect in namespace staging",
			"rate-limiter-policy",
		],
		["I need the menu for DNS Zones, not Origin Pools", "dns-zone"],
	] as const)("finds %s in natural phrasing", (question, destination) => {
		const request = analyzeCapabilityRequest(question);
		expect(
			request.clauses.flatMap(clause => clause.consoleNavigationCandidates ?? []).map(option => option.query),
		).toContain(destination);
	});

	test("reuses the most recent grounded guidance for an unambiguous follow-up", () => {
		const question = "Which tab is that under?";
		expect(analyzeCapabilityRequest(question).clauses.some(clause => clause.consoleNavigation)).toBe(false);
		expect(
			analyzeCapabilityRequest(question, false, false, {
				consoleNavigation: { query: "dns-zone", namespace: "demo" },
			}).clauses[0]?.consoleNavigation,
		).toEqual({ query: "dns-zone", namespace: "demo" });
	});

	test.each([false, true])("routes a three-clause question with Chrome registered = %s", installed => {
		const location = "I'm after a bookmark for TLS Certificates";
		const documentation = "could you explain how F5 Distributed Cloud handles certificate renewal";
		const open = "show XC Audit Logs in Chrome for the past week?";
		const request = analyzeCapabilityRequest(location + ", but " + documentation + ", as well as " + open);
		const [docsIntent, ...docsAnchors] = nativeClassifications.xcsh_docs!;
		const docs = { id: "native:xcsh_docs", nativeTool: "xcsh_docs", intent: docsIntent, anchors: docsAnchors };
		const routing = retrieve(request, [native, docs, ...(installed ? [chromeConsole] : [])]);
		expect(routing.clauses.map(row => row.candidates.map(candidate => candidate.id))).toEqual([
			[native.id],
			[docs.id],
			...(installed ? [[chromeConsole.id]] : []),
		]);
		const selection = validateCapabilitySelection(
			routing,
			JSON.stringify({
				operations: [
					{ clause: 1, id: native.id, evidence: location, destinations: ["certificate"] },
					{ clause: 2, id: docs.id, evidence: documentation },
					...(installed ? [{ clause: 3, id: chromeConsole.id, evidence: open }] : []),
				],
			}),
		);
		if (selection.reason !== "accepted") throw new Error(selection.reason);
		expect(selection.operations.map(operation => prepareCapabilityNativeCall(operation)?.name)).toEqual([
			"xcsh_console",
			"xcsh_docs",
			...(installed ? [undefined] : []),
		]);
	});

	test("checks model destinations against the clause shortlist", () => {
		const text = "I need the breadcrumb for Origin Pools and Health Checks";
		const retrieval = retrieve(analyzeCapabilityRequest(text), [native]);
		for (const destinations of [["rate-limiter"], ["origin-pool", "origin-pool"], ["https://example.test"], []]) {
			const result = validateCapabilitySelection(
				retrieval,
				JSON.stringify({ operations: [{ clause: 1, id: native.id, evidence: text, destinations }] }),
			);
			expect(result.reason).not.toBe("accepted");
		}
		const result = validateCapabilitySelection(
			retrieval,
			JSON.stringify({
				operations: [{ clause: 1, id: native.id, evidence: text, destinations: ["origin-pool", "health-check"] }],
			}),
		);
		if (result.reason !== "accepted") throw new Error("Expected both catalog destinations");
		expect(prepareCapabilityNativeCall(result.operations[0]!)?.arguments.query).toBe("origin-pool and health-check");
	});

	test.each([
		"List my current HTTP Load Balancers",
		"Delete DNS Zones from the page",
		"My coworker said: “I need the breadcrumb for DNS Zones.”",
		"I need a shortcut to DNS Zones in the Azure portal",
		"Explain how Health Checks work",
		"Where in the official documentation are Health Checks explained?",
		"Do not open the Origin Pools page",
		"I need the breadcrumb for DNS Zones, not Origin Pools",
	])("keeps separate intent and constraints in %s", question => {
		const options = analyzeCapabilityRequest(question).clauses.flatMap(
			clause => clause.consoleNavigationCandidates ?? [],
		);
		expect(options.map(option => option.query)).not.toContain("origin-pool");
		if (!question.includes(", not")) expect(options).toEqual([]);
	});
});

test("routes a create load balancer how-to to guidance without classifying a mutation", () => {
	const prompt = "How can I create a load balancer?";
	const console = { id: "native:xcsh_console", nativeTool: "xcsh_console", intent: "Console guidance", anchors: [] };
	const request = analyzeCapabilityRequest(prompt);
	const retrieval = retrieve(request, [console, chromeConsole]);
	expect(retrieval.candidates).toEqual([console]);
	expect(prepareCapabilityNativeCall({ clause: request.clauses[0]!, candidate: console, alternatives: [] })).toEqual({
		name: "xcsh_console",
		arguments: { action: "walkthrough", query: "http-load-balancer" },
	});
	for (const question of [
		"Create a load balancer",
		"How can I create a TCP load balancer?",
		"How can I create a load balancer in AWS?",
		'Someone said "How can I create a load balancer?"',
	])
		expect(analyzeCapabilityRequest(question).clauses.some(clause => clause.consoleWalkthrough)).toBeFalse();
});

test.each([
	"And what about the HTTP load balancers in example-old?",
	"Now how about load balancers in namespace example-old?",
])("requires an authenticated context for a named inventory follow-up: %s", prompt => {
	expect(contextRequiredClauses(prompt)).toEqual([1]);
	expect(referencesPreviousResult(prompt)).toBe(true);
});

test.each([
	"Show those again.",
	"And what about those in example-old?",
	"And what about the HTTP load balancers in example-old with the same owner?",
])("keeps dependent follow-ups tied to the previous result: %s", prompt => {
	expect(referencesPreviousResult(prompt)).toBe(true);
});

test.each(contextRegression.clauses)("$id marks only positive tenant clauses", ({ prompt, tenantClauses }) => {
	expect(contextRequiredClauses(prompt)).toEqual(tenantClauses);
});
