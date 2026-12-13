import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

type Environment = Record<string, string>;
interface Step {
	run?: string;
	env?: Environment;
}
interface Workflow {
	env?: Environment;
	jobs: Record<string, { env?: Environment; steps?: Step[] }>;
}
const root = path.resolve(import.meta.dir, "../../../..");
const workflow = parse(await readFile(path.join(root, ".github/workflows/ci.yml"), "utf8")) as Workflow;
let covered = 0;
for (const [name, job] of Object.entries(workflow.jobs)) {
	for (const [index, step] of (job.steps ?? []).entries()) {
		if (!step.run?.includes("bash scripts/ci-bun-install.sh")) continue;
		covered++;
		test(`CI bootstrap ${name}/${index} provides the existing job-scoped identity to corpus discovery`, () => {
			const effective = { ...workflow.env, ...job.env, ...step.env };
			const token = effective.GITHUB_TOKEN ?? effective.GH_TOKEN;
			expect(typeof token).toBe("string");
			expect(token?.trim()).toBeTruthy();
			expect(token).toMatch(/\$\{\{\s*(?:secrets\.(?:GITHUB_TOKEN|RELEASE_TOKEN)|github\.token)\s*\}\}/);
		});
	}
}
test("the CI bootstrap contract covers actual workflow steps", () => {
	expect(covered).toBeGreaterThan(0);
});
