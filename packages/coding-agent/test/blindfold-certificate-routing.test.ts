import { expect, test } from "bun:test";
import { parseBlindfoldCli } from "../src/commands/blindfold-args";
import { InternalDocsProtocolHandler, InternalUrlRouter } from "../src/internal-urls";
import { classifyBlindfoldIntent } from "../src/internal-urls/blindfold-intent";
import { findXcshHelpRoutes } from "../src/tools/bash-cli-help";
import corpus from "./fixtures/blindfold/certificate-routing-v1.json";

const router = new InternalUrlRouter();
router.register(new InternalDocsProtocolHandler());

for (const entry of corpus) {
	test(entry.id, () => {
		expect(classifyBlindfoldIntent(entry.prompt, entry.previous ?? false)).toBe(entry.native);
		if (entry.command) {
			const firstRoute = findXcshHelpRoutes(entry.command).at(0);
			if (entry.route) expect(firstRoute).toBe(entry.route);
			else expect(firstRoute).toBeUndefined();
		}
	});
}

test("CLI help resources render leaf arguments and are read-only", async () => {
	const cert = await router.resolve("xcsh://cli/blindfold/certificate");
	expect(cert.content).toContain("--policy-document");
	const context = await router.resolve("xcsh://cli/context/validate");
	expect(context.content).toContain("context validate");
	expect(context.content).toContain("[SELECTOR]");
	expect(context.content).toContain("--json");
	expect(context.content).not.toContain("--source");
	await expect(router.resolve("xcsh://cli/context/validate?execute=1")).rejects.toThrow();
});

test("certificate accepts both offline public material files", () => {
	const args = ["certificate", "--cert", "cert", "--key", "key", "--name", "example", "--namespace", "demo"];
	expect(
		parseBlindfoldCli([...args, "--public-key", "pub", "--policy-document", "policy"], false, true),
	).toMatchObject({
		operation: "certificate",
		publicKey: "pub",
		policyDocument: "policy",
	});
	expect(() => parseBlindfoldCli([...args, "--public-key", "pub"], false, true)).toThrow("together");
});

test("native operation document includes the same arguments as the tool", async () => {
	const route = await router.resolve("xcsh://blindfold/operations/certificate");
	for (const word of ["xcsh_blindfold", "outputFile", "publicKey", "policyDocument", "namespace"]) {
		expect(route.content).toContain(word);
	}
});

test("Bash stops the entire compound help call before touching the working directory", async () => {
	const { BashTool } = await import("../src/tools/bash");
	const bash = new BashTool({ cwd: "/missing-xcsh-test-directory", settings: { get: () => undefined } } as never);
	const result = await bash.execute("help", {
		command: "touch marker && xcsh context validate --help && xcsh blindfold certificate --help",
	});
	expect(result).toMatchObject({
		details: { helpRoutes: ["xcsh://cli/context/validate", "xcsh://cli/blindfold/certificate"] },
	});
	expect(result.details?.execution).toBeUndefined();
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("No shell command ran.") });
});
