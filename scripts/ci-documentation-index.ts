import { copyFile, lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { documentationAssetSpecs, verifyAsset } from "./ensure-dev-documentation";

export async function documentationIndexCacheKey(root: string): Promise<string> {
	const specs = await documentationAssetSpecs(root);
	return "xcsh-documentation-index-v1-" + specs.map(({ pin }) => pin.gzipSha256).join("-");
}

export async function verifyDocumentationIndexes(root: string, staging: string): Promise<void> {
	if (!(await lstat(staging)).isDirectory()) {
		throw new Error("Documentation cache root must be a directory");
	}
	for (const { name, pin } of await documentationAssetSpecs(root)) {
		const file = path.join(staging, path.basename(name));
		if (!(await lstat(file)).isFile()) {
			throw new Error("Documentation cache payload must be a regular file: " + name);
		}
		await verifyAsset(file, pin);
		console.log("Verified documentation index: " + name);
	}
}

export async function stageDocumentationIndexes(root: string, staging: string): Promise<void> {
	const generated = path.join(root, "packages/coding-agent/src/internal-urls/.documentation-generated");
	await mkdir(staging);
	for (const { name } of await documentationAssetSpecs(root)) {
		await copyFile(path.join(generated, name), path.join(staging, path.basename(name)));
	}
	await verifyDocumentationIndexes(root, staging);
}

if (import.meta.main) {
	const root = path.resolve(import.meta.dir, "..");
	const [, , command, staging] = process.argv;
	if (command === "key") {
		console.log(await documentationIndexCacheKey(root));
	} else if (command === "verify" && staging) {
		await verifyDocumentationIndexes(root, staging);
	} else if (command === "stage" && staging) {
		await stageDocumentationIndexes(root, staging);
	} else {
		throw new Error("Usage: bun scripts/ci-documentation-index.ts key | (verify | stage) <directory>");
	}
}
