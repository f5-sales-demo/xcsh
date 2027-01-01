import { expect, test } from "bun:test";
import { shouldContinueInstallAuthorizedSetup } from "../src/cli/plugin-cli";
import type { MarketplacePluginLifecycle } from "../src/extensibility/plugins/marketplace/types";
import { executeCatalogPrerequisites, IntegrationRegistry } from "../src/integrations";

const artex = {
	setupRequired: true,
	setupAuthorization: "install" as const,
	readiness: { kind: "integration" as const, id: "artex", action: "setup" as const },
};

test("direct interactive install admits ARTEX setup even with a readiness contract", () => {
	expect(
		shouldContinueInstallAuthorizedSetup({
			direct: true,
			json: false,
			inputTTY: true,
			outputTTY: true,
			lifecycle: artex,
			handleCount: 1,
		}),
	).toBe(true);
});

test("unattended, indirect and separately authorized installs never enter setup", () => {
	const base = { direct: true, json: false, inputTTY: true, outputTTY: true, lifecycle: artex, handleCount: 1 };
	for (const change of [
		{ direct: false },
		{ json: true },
		{ inputTTY: false },
		{ outputTTY: false },
		{ handleCount: 0 },
		{ lifecycle: { ...artex, setupAuthorization: "separate" as const } },
		{ lifecycle: { ...artex, setupRequired: false } },
	]) {
		expect(shouldContinueInstallAuthorizedSetup({ ...base, ...change })).toBe(false);
	}
});

test("scoped unattended admission runs only an exactly declared installer before login", async () => {
	const registry = new IntegrationRegistry();
	let installed = false;
	const argv = ["package-manager", "/fixture/scripts/setup.sh"];
	const lifecycle: MarketplacePluginLifecycle = {
		mode: "integrated",
		integrations: ["fixture"],
		requirements: [],
		setupAuthorization: "install",
		setupRequired: true,
		collectedData: [],
		pluginDependencies: [],
		readiness: { kind: "integration", id: "fixture", action: "setup" },
		setupEffects: [
			{
				kind: "install",
				argv: ["package-manager", "<plugin>/scripts/setup.sh"],
				description: "Install fixture CLI",
				unattended: true,
			},
		],
	};
	const handle = registry.register("synthetic", {
		id: "fixture",
		name: "Fixture",
		kind: "network",
		probe: async () => ({ state: "setup_required", reason: installed ? "not_authenticated" : "dependency_missing" }),
		setup: {
			profileFields: [],
			requiredEnvironment: [],
			pluginDependencies: [],
			steps: [
				{ kind: "install", argv, timeoutMs: 5000 },
				{ kind: "login", argv: ["fixture-cli", "auth"], timeoutMs: 5000, stdin: "inherit" },
			],
			verification: [],
		},
	});
	const calls: Array<readonly string[]> = [];
	const run = async (step: { argv: readonly string[] }) => {
		calls.push(step.argv);
		installed = true;
		return 0;
	};
	await expect(
		executeCatalogPrerequisites(
			handle,
			{
				...lifecycle,
				setupEffects: [{ ...lifecycle.setupEffects![0], argv: ["unexpected"] }],
			},
			run,
			"/fixture",
		),
	).rejects.toThrow("Prerequisite changed");
	expect(calls).toEqual([]);
	expect(await executeCatalogPrerequisites(handle, lifecycle, run, "/fixture")).toMatchObject({
		reason: "not_authenticated",
	});
	await executeCatalogPrerequisites(handle, lifecycle, run, "/fixture");
	expect(calls).toEqual([argv]);
});
