#!/usr/bin/env bun
import path from "node:path";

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
	const { refreshCorpusSources } = await import("./refresh-corpus-sources");
	const { preparePublicCitations } = await import("./prepare-public-citations");
	await prepareVerifiedCorpora({
		refresh: () => refreshCorpusSources(),
		generate: (name, arguments_) => run([process.execPath, "run", name, ...arguments_]),
		citations: () => preparePublicCitations(),
		// Load the new mapping in a separate process and verify the captured snapshot.
		// Later upstream releases are selected by the next preparation, not mixed in here.
		verify: () => runSnapshotCorpusCheck(),
	});
}
