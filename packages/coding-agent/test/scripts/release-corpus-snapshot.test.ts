import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stagedPathsOutsideVersionBump } from "../../../../scripts/release";
import {
	recordReleaseCorpus,
	releaseCorpusFiles,
	releaseCorpusReceipt,
	verifyReleaseCorpus,
} from "../../scripts/release-corpus-snapshot";

test("a release reuses its selected corpus and rejects changed bytes or another tag", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "xcsh-release-corpus-"));
	try {
		await expect(verifyReleaseCorpus(root, "v26.22.0")).rejects.toThrow("Missing release corpus receipt");
		for (const file of releaseCorpusFiles) {
			const destination = path.join(root, file);
			await mkdir(path.dirname(destination), { recursive: true });
			await writeFile(destination, file);
		}
		await recordReleaseCorpus(root, "v26.22.0");
		await verifyReleaseCorpus(root, "v26.22.0");
		await expect(verifyReleaseCorpus(root, "v26.22.1")).rejects.toThrow("Invalid corpus receipt");
		await writeFile(path.join(root, releaseCorpusFiles[0]), "unreviewed content");
		await expect(verifyReleaseCorpus(root, "v26.22.0")).rejects.toThrow("Release corpus digest mismatch");
	} finally {
		await rm(root, { recursive: true });
	}
});

test("only the verified corpus preparation adds an exact allowlist to release staging", () => {
	const staged = ["package.json", ...releaseCorpusFiles, releaseCorpusReceipt, ".github/workflows/ci.yml"];
	expect(stagedPathsOutsideVersionBump(staged)).toEqual(staged.slice(1));
	expect(stagedPathsOutsideVersionBump(staged, true)).toEqual([".github/workflows/ci.yml"]);
});

test("publication verifies captured inputs after a newer upstream release appears", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "xcsh-publication-corpus-"));
	try {
		for (const file of releaseCorpusFiles) {
			const destination = path.join(root, file);
			await mkdir(path.dirname(destination), { recursive: true });
			await writeFile(destination, file);
		}
		const scripts = path.join(root, "packages/coding-agent/scripts");
		await mkdir(scripts, { recursive: true });
		const releaseScripts = path.resolve(import.meta.dir, "../../scripts");
		for (const file of ["check-corpus-freshness.ts", "release-corpus-snapshot.ts"]) {
			await copyFile(path.join(releaseScripts, file), path.join(scripts, file));
		}
		await writeFile(
			path.join(scripts, "corpus-sources.ts"),
			`
			export async function requireFreshPublicCitationSources() {
				throw new Error("a newer upstream corpus is available");
			}
			export async function requireVerifiedPublicCitationSources() {}
		`,
		);
		const run = (...args: string[]) =>
			Bun.spawnSync([process.execPath, path.join(scripts, "check-corpus-freshness.ts"), ...args]);
		expect(run("--release-tag=v26.22.0").stderr.toString()).toContain("Missing release corpus receipt");
		await recordReleaseCorpus(root, "v26.22.0");
		expect(run("--release-tag=v26.22.0").exitCode).toBe(0);
		expect(run().stderr.toString()).toContain("a newer upstream corpus is available");
	} finally {
		await rm(root, { recursive: true });
	}
});
