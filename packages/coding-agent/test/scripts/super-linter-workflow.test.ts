import { describe, expect, it } from "bun:test";
import * as path from "node:path";

const SUPER_LINTER_WORKFLOW = path.resolve(import.meta.dir, "../../../../.github/workflows/super-linter.yml");
const IMMUTABLE_GOVERNED_SUPER_LINTER =
	/^f5-sales-demo\/docs-control\/\.github\/workflows\/super-linter\.yml@[0-9a-f]{40}$/;
const RUST_EDITION = `\${{ github.repository == 'f5-sales-demo/xcsh' && '2024' || '2021' }}`;

type LintJob = {
	uses?: string;
	with?: { rust_edition?: string };
};

function hasImmutableGovernedSuperLinter(reference: string | undefined): boolean {
	return typeof reference === "string" && IMMUTABLE_GOVERNED_SUPER_LINTER.test(reference);
}

describe("Super-Linter workflow", () => {
	it("pins the canonical governance workflow immutably with the workspace Rust edition", async () => {
		const source = await Bun.file(SUPER_LINTER_WORKFLOW).text();
		const workflow = Bun.YAML.parse(source) as { jobs?: Record<string, LintJob> };

		for (const name of ["lint", "lint-xcsh"]) {
			const job = workflow.jobs?.[name];
			expect(hasImmutableGovernedSuperLinter(job?.uses)).toBe(true);
			expect(job?.with?.rust_edition).toBe(RUST_EDITION);
		}
	});

	it("accepts pin rolls while rejecting mutable or noncanonical references", () => {
		const fullSha = "0".repeat(40);
		expect(
			hasImmutableGovernedSuperLinter(`f5-sales-demo/docs-control/.github/workflows/super-linter.yml@${fullSha}`),
		).toBe(true);

		const invalidCallers = [
			"f5-sales-demo/docs-control/.github/workflows/super-linter.yml@main",
			"f5-sales-demo/docs-control/.github/workflows/super-linter.yml@a334c5f",
			`example/docs-control/.github/workflows/super-linter.yml@${fullSha}`,
			`f5-sales-demo/docs-control/.github/workflows/super-linter.yaml@${fullSha}`,
		];

		for (const caller of invalidCallers) {
			expect(hasImmutableGovernedSuperLinter(caller)).toBe(false);
		}
	});
});
