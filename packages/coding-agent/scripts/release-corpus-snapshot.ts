import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const releaseCorpusReceipt = "tools/release-corpus-snapshot.json";
export const stableReleaseTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const releaseCorpusFiles = [
	"tools/corpus-sources.json",
	"tools/documentation-release.json",
	"tools/spec-release.json",
	"tools/terraform-documentation-release.json",
	"packages/coding-agent/src/internal-urls/api-catalog-index.generated.ts",
	"packages/coding-agent/src/internal-urls/api-catalog-qmd-index.generated.ts",
	"packages/coding-agent/src/internal-urls/api-spec-index.generated.ts",
	"packages/coding-agent/src/internal-urls/documentation-assets.generated.ts",
	"packages/coding-agent/src/internal-urls/public-citation-destinations.generated.ts",
	"packages/coding-agent/src/internal-urls/terraform-documentation-assets.generated.ts",
	"packages/coding-agent/src/internal-urls/terraform-index.generated.ts",
	"packages/coding-agent/src/internal-urls/terraform-provider-pin.generated.ts",
	"packages/resource-management/src/defaults-metadata.generated.ts",
] as const;

async function digest(root: string, file: string): Promise<string> {
	return createHash("sha256")
		.update(await readFile(path.join(root, file)))
		.digest("hex");
}

/** Record the pins and derived content together after the release generators succeed. */
export async function recordReleaseCorpus(root: string, tag: string): Promise<void> {
	if (!stableReleaseTag.test(tag)) throw new Error("Invalid release corpus tag");
	const files = Object.fromEntries(
		await Promise.all(releaseCorpusFiles.map(async file => [file, await digest(root, file)])),
	);
	await writeFile(path.join(root, releaseCorpusReceipt), `${JSON.stringify({ schema: 1, tag, files }, null, "\t")}\n`);
}

/** Verify the recorded release inputs before using them in another build or publication job. */
export async function verifyReleaseCorpus(root: string, tag: string): Promise<void> {
	let raw: string;
	try {
		raw = await readFile(path.join(root, releaseCorpusReceipt), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error(`Missing release corpus receipt for ${tag}`, { cause: error });
		}
		throw error;
	}
	const receipt = JSON.parse(raw) as { schema?: number; tag?: string; files?: Record<string, unknown> } | null;
	if (
		!stableReleaseTag.test(tag) ||
		receipt?.schema !== 1 ||
		receipt.tag !== tag ||
		!receipt.files ||
		Object.keys(receipt.files).length !== releaseCorpusFiles.length
	) {
		throw new Error(`Invalid corpus receipt for release ${tag}`);
	}
	const { files } = receipt;
	for (const file of releaseCorpusFiles) {
		if (!Object.hasOwn(files, file) || files[file] !== (await digest(root, file))) {
			throw new Error(`Release corpus digest mismatch: ${file}`);
		}
	}
}
