import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { parse } from "yaml";

type Workflow = {
	jobs?: Record<string, { uses?: unknown; with?: { rust_edition?: unknown } }>;
};

const SUPER_LINTER_WORKFLOW = path.resolve(import.meta.dir, "../../../../.github/workflows/super-linter.yml");
const IMMUTABLE_GOVERNED_SUPER_LINTER =
	/^f5-sales-demo\/docs-control\/\.github\/workflows\/super-linter\.yml@[0-9a-f]{40}$/;
const RUST_EDITION = `\${{ github.repository == 'f5-sales-demo/xcsh' && '2024' || '2021' }}`;

function isGovernedSuperLinterPin(value: unknown): boolean {
	return typeof value === "string" && IMMUTABLE_GOVERNED_SUPER_LINTER.test(value);
}

describe("Super-Linter workflow", () => {
	it("pins both canonical lint jobs immutably with the workspace Rust edition", async () => {
		const workflow = parse(await Bun.file(SUPER_LINTER_WORKFLOW).text()) as Workflow;
		for (const jobId of ["lint", "lint-xcsh"]) {
			const job = workflow.jobs?.[jobId];
			expect(isGovernedSuperLinterPin(job?.uses)).toBe(true);
			expect(job?.with?.rust_edition).toBe(RUST_EDITION);
		}
	});

	it("accepts pin rolls while rejecting mutable or noncanonical references", () => {
		const fullSha = "0".repeat(40);
		expect(isGovernedSuperLinterPin(`f5-sales-demo/docs-control/.github/workflows/super-linter.yml@${fullSha}`)).toBe(
			true,
		);

		const invalidCallers = [
			"f5-sales-demo/docs-control/.github/workflows/super-linter.yml@main",
			"f5-sales-demo/docs-control/.github/workflows/super-linter.yml@a334c5f",
			`example/docs-control/.github/workflows/super-linter.yml@${fullSha}`,
			`f5-sales-demo/docs-control/.github/workflows/super-linter.yaml@${fullSha}`,
		];

		for (const caller of invalidCallers) {
			expect(isGovernedSuperLinterPin(caller)).toBe(false);
		}
	});
});
