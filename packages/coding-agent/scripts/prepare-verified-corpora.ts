#!/usr/bin/env bun
import path from "node:path";
import { stableReleaseTag } from "./release-corpus-snapshot";

export interface CorpusPreparationOperations {
	refresh: () => Promise<void>;
	generate: (name: string, arguments_: readonly string[]) => Promise<void>;
	citations: () => Promise<void>;
	verify: () => Promise<void>;
}

export async function prepareVerifiedCorpora(operations: CorpusPreparationOperations): Promise<void> {
	await operations.refresh();
	for (const [name, arguments_] of [
		["generate-api-spec-index", []],
		["generate-api-catalog-qmd-index", []],
		["generate-documentation-index", ["--update-pin"]],
		["generate-terraform-documentation-index", ["--update-pin"]],
		["generate-terraform-index", []],
	] as const)
		await operations.generate(name, arguments_);
	await operations.citations();
	await operations.verify();
}

const packageRoot = path.resolve(import.meta.dir, "..");
async function run(command: readonly string[], directory = packageRoot): Promise<void> {
	const child = Bun.spawn([...command], { cwd: directory, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	const code = await child.exited;
	if (code !== 0) throw new Error(`Corpus preparation failed (${code}): ${command.join(" ")}`);
}

export async function runFreshCorpusCheck(directory = packageRoot): Promise<void> {
	await run([process.execPath, "scripts/check-corpus-freshness.ts"], directory);
}

export async function runSnapshotCorpusCheck(directory = packageRoot): Promise<void> {
	await run([process.execPath, "scripts/check-corpus-freshness.ts", "--verified-snapshot"], directory);
}

if (import.meta.main) {
	const explicitTag = process.env.XCSH_RELEASE_CORPUS_TAG;
	const buildTag = process.env.XCSH_BUILD_TAG;
	const tag = explicitTag ?? (buildTag && stableReleaseTag.test(buildTag) ? buildTag : undefined);
	if (tag !== undefined) {
		await run([process.execPath, "scripts/check-corpus-freshness.ts", `--release-tag=${tag}`]);
		for (const [name, index] of [
			["generate-documentation-index", "documentation-index.sqlite.gz"],
			["generate-terraform-documentation-index", "terraform/terraform-documentation.sqlite.gz"],
		]) {
			const existing = await Bun.file(
				path.join(packageRoot, "src/internal-urls/.documentation-generated", index),
			).exists();
			await run([process.execPath, "run", name, ...(existing ? ["--use-existing"] : [])]);
		}
	} else {
		const { refreshCorpusSources } = await import("./refresh-corpus-sources");
		const { preparePublicCitations } = await import("./prepare-public-citations");
		await prepareVerifiedCorpora({
			refresh: () => refreshCorpusSources(),
			generate: (name, arguments_) => run([process.execPath, "run", name, ...arguments_]),
			citations: async () => {
				await run(
					[process.execPath, "scripts/generate-defaults.ts", "--verified-snapshot"],
					path.resolve(packageRoot, "../resource-management"),
				);
				await preparePublicCitations();
			},
			// Load the new mapping in a separate process and verify the captured snapshot.
			verify: () => runSnapshotCorpusCheck(),
		});
	}
}
