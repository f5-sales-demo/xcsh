import { describe, expect, it } from "bun:test";
import { InternalDocsProtocolHandler, InternalUrlRouter } from "../../src/internal-urls";
import { BLINDFOLD_OPERATIONS } from "../../src/services/blindfold-operations";

const router = new InternalUrlRouter();
router.register(new InternalDocsProtocolHandler());
describe("native Blindfold task routes", () => {
	it("serves a bounded index with task destinations", async () => {
		const index = await router.resolve("xcsh://blindfold/");
		expect(index.size).toBeLessThanOrEqual(2048);
		for (const route of ["encrypt", "certificate", "verify"])
			expect(index.content).toContain(`xcsh://blindfold/${route}`);
	});

	it("leads with native tool calls and retains versioned source identity", async () => {
		const sections = {
			encrypt: ["encrypt"],
			certificate: ["certificate", "create", "replace", "delete"],
			verify: ["inspect"],
		};
		for (const [route, operations] of Object.entries(sections)) {
			const resource = await router.resolve(`xcsh://blindfold/${route}`);
			expect(resource.contentType).toBe("text/markdown");
			expect(resource.content).toContain("Use `xcsh_blindfold`");
			expect(resource.content).toContain("Source:");
			expect(resource.content).toContain("Version:");
			expect(resource.content).toContain("https://github.com/f5-sales-demo/xcsh/");
			expect(resource.content).not.toContain("xcsh blindfold ");
			for (const operation of operations)
				expect(resource.content).toContain(`xcsh://blindfold/operations/${operation}`);
		}
	});

	it("serves the contract for every native tool operation", async () => {
		for (const operation of BLINDFOLD_OPERATIONS) {
			const { content } = await router.resolve(`xcsh://blindfold/operations/${operation}`);
			expect(content).toContain(`xcsh_blindfold operation: ${operation}`);
			expect(content).toContain("Arguments:");
			expect(content).toContain("Result:");
		}
	});

	it("rejects unknown destinations with valid routes", async () => {
		for (const url of [
			"xcsh://blindfold/delete",
			"xcsh://blindfold/encrypt?execute=1",
			"xcsh://blindfold/%2e%2e/encrypt",
			"xcsh://blindfold/operations/missing",
		])
			await expect(router.resolve(url)).rejects.toThrow("xcsh://blindfold/");
	});
});
