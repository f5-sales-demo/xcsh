import { expect, test } from "bun:test";
import { shouldContinueInstallAuthorizedSetup } from "../src/cli/plugin-cli";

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
