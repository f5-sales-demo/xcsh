import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import development from "../bench/capability-routing/development.json";
import { MarketplaceManager } from "../src/extensibility/plugins/marketplace";
import {
	type CapabilityCandidate,
	capabilityInstallScope,
	isRestrictedCapabilityRequest,
	parseCapabilityLibrary,
	retrieveCapabilities,
	validateCapabilitySelection,
} from "../src/routing/capability-classification";
import { nativeClassifications } from "../src/routing/native-classifications";
import { loadPluginClassifications } from "../src/routing/plugin-classifications";
import { BUILTIN_TOOLS, HIDDEN_TOOLS } from "../src/tools";

function plugin(name: string, anchors: string[], marketplace = "first-party"): CapabilityCandidate {
	return {
		id: `plugin:${name}@${marketplace}`,
		plugin: { name, marketplace, state: "absent", revision: "fixture" },
		intent: name,
		anchors,
	};
}

describe("shared capability classification", () => {
	test("covers every factory and keeps hidden factories internal", () => {
		expect(Object.keys(nativeClassifications).sort()).toEqual(
			Object.keys({ ...BUILTIN_TOOLS, ...HIDDEN_TOOLS }).sort(),
		);
		for (const name of Object.keys(HIDDEN_TOOLS)) expect(nativeClassifications[name]).toBeNull();
	});

	test("separates Terraform from an Azure operation", () => {
		const terraform = plugin("terraform", ["terraform"]);
		const azure = plugin("azure", ["azure"]);
		const question = "Run Terraform plan for Azure";
		const candidates = retrieveCapabilities(question, [terraform, azure]);
		expect(candidates.map(candidate => candidate.id)).toEqual([terraform.id]);
		expect(
			validateCapabilitySelection(
				question,
				candidates,
				JSON.stringify({
					operations: [{ id: terraform.id, evidence: question }],
				}),
			),
		).toEqual([terraform]);
	});

	test("rejects unsupported, ungrounded, canceled and explanatory proposals", () => {
		const github = plugin("github", ["github", "pull requests"]);
		for (const question of [
			"What are GitHub pull requests?",
			"Do not list GitHub pull requests",
			"Show the weather",
		]) {
			expect(
				validateCapabilitySelection(
					question,
					[github],
					JSON.stringify({
						operations: [{ id: github.id, evidence: question }],
					}),
				),
			).toBeUndefined();
		}
		expect(
			validateCapabilitySelection(
				"List GitHub pull requests",
				[github],
				JSON.stringify({
					operations: [{ id: "unknown", evidence: "List GitHub pull requests" }],
				}),
			),
		).toBeUndefined();
	});

	test("retains duplicate catalog candidates for explicit user choice", () => {
		const question = "List open GitHub pull requests";
		const github = plugin("github", ["github", "pull requests"]);
		const mirror = plugin("github", ["github"], "mirror");
		const candidates = retrieveCapabilities(question, [github, mirror]);
		expect(
			validateCapabilitySelection(
				question,
				candidates,
				JSON.stringify({
					operations: [{ id: github.id, evidence: question }],
				}),
			),
		).toEqual([github, mirror]);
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
	expect(capabilityInstallScope(question)).toBe("project");
	expect(capabilityInstallScope("List GitHub pull requests for the project x")).toBe("user");
	expect(retrieveCapabilities("Show me how to list GitHub PRs", [github])).toEqual([]);
	expect(isRestrictedCapabilityRequest("ARTEX restricted operation fixture")).toBe(true);
});

test("uses a separate clause for a distinct cloud operation", () => {
	const terraform = plugin("terraform", ["terraform"]);
	const azure = plugin("azure", ["azure"]);
	const question = "Run Terraform plan for Azure, then list Azure resource groups.";
	const candidates = retrieveCapabilities(question, [terraform, azure]);
	expect(
		validateCapabilitySelection(
			question,
			candidates,
			JSON.stringify({
				operations: [
					{ id: terraform.id, evidence: "Run Terraform plan for Azure" },
					{ id: azure.id, evidence: "list Azure resource groups" },
				],
			}),
		),
	).toEqual([terraform, azure]);
});

test("development prompts retrieve every routable native factory", () => {
	const native = Object.entries(nativeClassifications).flatMap(([name, entry]) =>
		entry ? [{ id: name, intent: entry[0], anchors: entry.slice(1), nativeTool: name }] : [],
	);
	expect(Object.keys(development.native).sort()).toEqual(native.map(candidate => candidate.id).sort());
	for (const [id, question] of Object.entries(development.native)) {
		expect(
			retrieveCapabilities(question, native).map(candidate => candidate.id),
			question,
		).toContain(id);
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
		for (const [name, question] of Object.entries(development.marketplace)) {
			if (name === "artex") expect(isRestrictedCapabilityRequest(question)).toBe(true);
			else
				expect(
					retrieveCapabilities(question, candidates).map(candidate => candidate.plugin?.name),
					question,
				).toContain(name);
		}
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
