import { describe, expect, test } from "bun:test";
import {
	type CapabilityCandidate,
	capabilityInstallScope,
	isRestrictedCapabilityRequest,
	parseCapabilityLibrary,
	retrieveCapabilities,
	validateCapabilitySelection,
} from "../src/routing/capability-classification";
import { nativeClassifications } from "../src/routing/native-classifications";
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
