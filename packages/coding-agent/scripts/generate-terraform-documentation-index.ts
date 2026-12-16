#!/usr/bin/env bun
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	buildTerraformIndex,
	parseTerraformPin,
	terraformAssetEnvelope,
	terraformHash,
	verifyTerraformSnapshot,
} from "../src/internal-urls/terraform-documentation";

import { assertSourceRecord, requireVerifiedCorpusSources } from "./corpus-sources";
import { formatTerraformIndex } from "./generate-terraform-index";
import { fetchTerraformSnapshot } from "./terraform-snapshot-download";
import { downloadVerifiedCorpusAsset } from "./verified-corpus-asset";

const root = path.join(import.meta.dir, "../../..");
const generated = path.join(import.meta.dir, "../src/internal-urls/.documentation-generated/terraform");
const loader = path.join(import.meta.dir, "../src/internal-urls/terraform-documentation-assets.generated.ts");
const pinPath = path.join(root, "tools/terraform-documentation-release.json");
const placeholder =
	'import type { TerraformEmbeddedAssets } from "./terraform-documentation";\nexport const EMBEDDED_TERRAFORM_DOCUMENTATION: TerraformEmbeddedAssets | null = null;\n';

export async function writeTerraformDocumentationLoader(
	destination: string,
	pin: ReturnType<typeof parseTerraformPin>,
): Promise<void> {
	await writeFile(
		destination,
		`import indexGzipPath from "./.documentation-generated/terraform/terraform-documentation.sqlite.gz" with { type: "file" };\nimport type { TerraformEmbeddedAssets } from "./terraform-documentation";\nexport const EMBEDDED_TERRAFORM_DOCUMENTATION = { indexGzipPath, pin: ${JSON.stringify(pin)} } satisfies TerraformEmbeddedAssets;\n`,
	);
	await formatTerraformIndex(destination);
}

export interface TerraformGenerationPaths {
	pinPath: string;
	generated: string;
	loader: string;
	inputDirectory?: string;
	useExisting?: boolean;
	updatePin?: boolean;
	reset?: boolean;
}

export interface TerraformGenerationOperations {
	fresh: typeof requireVerifiedCorpusSources;
	request: typeof fetchTerraformSnapshot;
	verify: typeof verifyTerraformSnapshot;
	build: typeof buildTerraformIndex;
	writeLoader: typeof writeTerraformDocumentationLoader;
}

interface GenerationArtifact {
	path: string;
	bytes: Uint8Array;
}

export class TerraformPublicationRecoveryRequired extends AggregateError {
	constructor(
		errors: unknown[],
		readonly directories: string[],
	) {
		super(
			errors,
			"Terraform publication rollback remains unresolved; preserve the generation lock and staged evidence",
		);
	}
}

/** Stage every file before promotion; hard links retain rollback bytes without copying old artifacts. */
export async function publishTerraformGeneration(
	artifacts: GenerationArtifact[],
	move: typeof rename = rename,
	journalPath?: string,
): Promise<void> {
	const staged: Array<{ path: string; directory: string; existed: boolean; promoted: boolean }> = [];
	const journal = async () => {
		if (journalPath)
			await writeFile(
				journalPath,
				JSON.stringify({
					owner: "terraform-documentation-generator",
					pid: process.pid,
					purpose: "Original publication targets and rollback references",
					releaseCondition:
						"Remove after successful publication or verified rollback; retain for interrupted publication",
					artifacts: staged,
				}),
				{ mode: 0o600 },
			);
	};
	const release = async (errors: unknown[] = []) => {
		const results = await Promise.allSettled(
			staged.map(item => rm(item.directory, { recursive: true, force: true })),
		);
		for (const result of results) if (result.status === "rejected") errors.push(result.reason);
		if (errors.length) {
			const remaining: string[] = [];
			for (const item of staged) {
				try {
					await lstat(item.directory);
					remaining.push(item.directory);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
						remaining.push(item.directory);
						errors.push(error);
					}
				}
			}
			throw new TerraformPublicationRecoveryRequired(errors, remaining);
		}
	};
	try {
		for (const artifact of artifacts) {
			let existing: Buffer | undefined;
			try {
				existing = await readFile(artifact.path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			if (existing?.equals(Buffer.from(artifact.bytes))) continue;
			await mkdir(path.dirname(artifact.path), { recursive: true });
			const directory = await mkdtemp(path.join(path.dirname(artifact.path), ".terraform-publish-"));
			const item = { path: artifact.path, directory, existed: existing !== undefined, promoted: false };
			staged.push(item);
			await journal();
			await writeFile(
				path.join(directory, "retention.json"),
				JSON.stringify({
					owner: "terraform-documentation-generator",
					pid: process.pid,
					purpose: "Staged current artifact and rollback reference",
					releaseCondition:
						"Remove after successful publication or verified rollback; retain if recovery is unresolved",
					target: artifact.path,
					existed: item.existed,
					candidateSha256: terraformHash(artifact.bytes),
					previousSha256: existing ? terraformHash(existing) : null,
				}),
				{ mode: 0o600 },
			);
			if (item.existed) await link(artifact.path, path.join(directory, "previous"));
			await writeFile(path.join(directory, "next"), artifact.bytes, { mode: 0o600 });
		}
		for (const item of staged) {
			await move(path.join(item.directory, "next"), item.path);
			item.promoted = true;
			await journal();
		}
	} catch (failure) {
		const errors: unknown[] = [failure];
		for (const item of [...staged].reverse()) {
			if (!item.promoted) continue;
			try {
				if (item.existed) await move(path.join(item.directory, "previous"), item.path);
				else await rm(item.path, { force: true });
				item.promoted = false;
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length > 1)
			throw new TerraformPublicationRecoveryRequired(
				errors,
				staged.map(item => item.directory),
			);
		await release().catch(error => {
			throw new TerraformPublicationRecoveryRequired([failure, error], error.directories);
		});
		throw failure;
	}
	await release();
}

function verifyCompressedIndex(compressed: Uint8Array, pin: ReturnType<typeof parseTerraformPin>): void {
	if (
		!pin.index ||
		compressed.length !== pin.index.gzip_size_bytes ||
		terraformHash(compressed) !== pin.index.gzip_sha256
	)
		throw new Error("Terraform prebuilt index verification failed");
	const bytes = gunzipSync(compressed, { maxOutputLength: pin.index.size_bytes });
	if (bytes.length !== pin.index.size_bytes || terraformHash(bytes) !== pin.index.sha256)
		throw new Error("Terraform prebuilt SQLite verification failed");
}

export async function generateTerraformDocumentationIndex(
	paths: TerraformGenerationPaths,
	operations: TerraformGenerationOperations = {
		fresh: requireVerifiedCorpusSources,
		request: fetchTerraformSnapshot,
		verify: verifyTerraformSnapshot,
		build: buildTerraformIndex,
		writeLoader: writeTerraformDocumentationLoader,
	},
): Promise<void> {
	const { generated, loader, pinPath } = paths;
	if (paths.reset && (paths.inputDirectory !== undefined || paths.useExisting || paths.updatePin))
		throw new Error("--reset cannot be combined with generation flags");
	if (paths.useExisting && (paths.inputDirectory !== undefined || paths.updatePin))
		throw new Error("--use-existing cannot be combined with --input-dir or --update-pin");
	if (paths.inputDirectory !== undefined && (!paths.inputDirectory || paths.inputDirectory.startsWith("--")))
		throw new Error("--input-dir requires an explicit directory");
	await mkdir(generated, { recursive: true });
	const lockPath = path.join(generated, ".generation.lock");
	const lock = await open(lockPath, "wx", 0o600).catch(error => {
		if ((error as NodeJS.ErrnoException).code === "EEXIST")
			throw new Error("Terraform documentation generation already owns its lock");
		throw error;
	});
	let lockIdentity: { dev: number; ino: number } | undefined;
	let workspace: string | undefined;
	let recoveryRequired = false;
	let lockChanged = false;
	const errors: unknown[] = [];
	const assertLock = async () => {
		try {
			const current = await lstat(lockPath);
			if (!lockIdentity || current.dev !== lockIdentity.dev || current.ino !== lockIdentity.ino)
				throw new Error("Terraform generation lock identity changed; preserve the foreign lock");
		} catch (error) {
			lockChanged = true;
			throw error;
		}
	};
	try {
		lockIdentity = await lock.stat();
		workspace = await mkdtemp(path.join(tmpdir(), "xcsh-terraform-generation-"));
		await lock.writeFile(
			JSON.stringify({
				owner: "terraform-documentation-generator",
				pid: process.pid,
				workspace,
				purpose: "Original generation ownership and staged capture",
				releaseCondition:
					"Remove after original process closes and publication/rollback is verified; never steal an unresolved lock",
			}),
		);
		await writeFile(
			path.join(workspace, "retention.json"),
			JSON.stringify({
				owner: "terraform-documentation-generator",
				pid: process.pid,
				lockPath,
				purpose: "Original generation scratch and publication recovery journal",
				releaseCondition: "Remove after original process closes and publication/rollback is verified",
			}),
			{ mode: 0o600 },
		);
		const gzipPath = path.join(generated, "terraform-documentation.sqlite.gz");
		if (paths.reset) {
			await assertLock();
			await publishTerraformGeneration(
				[{ path: loader, bytes: Buffer.from(placeholder) }],
				rename,
				path.join(workspace, "publication.json"),
			);
			await rm(gzipPath, { force: true });
		} else {
			const pin = parseTerraformPin(JSON.parse(await readFile(pinPath, "utf8")));
			const sources = await operations.fresh();
			assertSourceRecord(sources.terraform, pin);
			let compressed: Uint8Array;
			if (paths.useExisting) compressed = await readFile(gzipPath);
			else {
				const input = paths.inputDirectory ?? path.join(workspace, "downloads");
				if (paths.inputDirectory === undefined) {
					await mkdir(input);
					const identityResponse = await operations.request(
						`https://api.github.com/repos/${pin.source_repository}/releases/tags/${pin.release_tag}`,
						{
							headers: {
								Accept: "application/vnd.github+json",
								...((process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN)
									? { Authorization: `Bearer ${process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN}` }
									: {}),
							},
						},
					);
					if (!identityResponse.ok) throw new Error("Terraform release identity lookup failed");
					const release = (await identityResponse.json()) as {
						tag_name: string;
						draft: boolean;
						prerelease: boolean;
						immutable: boolean;
						assets: Array<{ name: string; size: number; digest: string }>;
					};
					if (release.tag_name !== pin.release_tag || release.draft || release.prerelease || !release.immutable)
						throw new Error("Terraform release must be published and immutable");
					if (!terraformAssetEnvelope(release.assets.map(a => a.name)))
						throw new Error("Terraform release asset membership mismatch");
					for (const asset of release.assets)
						if (
							asset.size !== pin.assets[asset.name]!.size_bytes ||
							asset.digest !== `sha256:${pin.assets[asset.name]!.sha256}`
						)
							throw new Error("Terraform GitHub asset provenance mismatch");
					for (const name of Object.keys(pin.assets))
						await writeFile(
							path.join(input, name),
							await downloadVerifiedCorpusAsset(sources.terraform, name, operations.request, {
								retryOnTimeout: true,
							}),
						);
				}
				const documents = await operations.verify(input, pin);
				const output = path.join(workspace, "terraform-documentation.sqlite");
				await operations.build(documents, pin, output);
				const bytes = await readFile(output);
				const encoded = gzipSync(bytes, { level: 9 });
				encoded[9] = 255;
				const index = {
					sha256: terraformHash(bytes),
					size_bytes: bytes.length,
					gzip_sha256: terraformHash(encoded),
					gzip_size_bytes: encoded.length,
				};
				if (paths.updatePin) pin.index = index;
				else if (JSON.stringify(index) !== JSON.stringify(pin.index))
					throw new Error("Terraform generated index differs from reviewed pin");
				compressed = encoded;
			}
			verifyCompressedIndex(compressed, pin);
			const stagedLoader = path.join(workspace, "loader.ts");
			await operations.writeLoader(stagedLoader, pin);
			const provider = path.join(path.dirname(loader), "terraform-provider-pin.generated.ts");
			await assertLock();
			await publishTerraformGeneration(
				[
					{ path: gzipPath, bytes: compressed },
					{
						path: provider,
						bytes: Buffer.from(
							`// Generated by generate-terraform-documentation-index.ts from the reviewed build-time pin.\nexport const EMBEDDED_PROVIDER_VERSION = ${JSON.stringify(pin.provider_version.replace(/^v/, ""))};\n`,
						),
					},
					...(paths.updatePin
						? [{ path: pinPath, bytes: Buffer.from(`${JSON.stringify(pin, null, "\t")}\n`) }]
						: []),
					{ path: loader, bytes: await readFile(stagedLoader) },
				],
				rename,
				path.join(workspace, "publication.json"),
			);
			console.log(JSON.stringify({ providerVersion: pin.provider_version, ...pin.index }));
		}
	} catch (error) {
		recoveryRequired = error instanceof TerraformPublicationRecoveryRequired;
		errors.push(error);
	} finally {
		if (!recoveryRequired && workspace) {
			try {
				await rm(workspace, { recursive: true, force: true });
			} catch (error) {
				errors.push(error);
				recoveryRequired = true;
			}
		}
		try {
			await lock.close();
		} catch (error) {
			errors.push(error);
			recoveryRequired = true;
		}
		if (!recoveryRequired && !lockChanged) {
			try {
				await assertLock();
				await unlink(lockPath);
			} catch (error) {
				errors.push(error);
			}
		}
	}
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1)
		throw new AggregateError(errors, "Terraform generation failed; preserve original and cleanup evidence");
}

async function main(): Promise<void> {
	const inputIndex = process.argv.indexOf("--input-dir");
	if (inputIndex >= 0 && (!process.argv[inputIndex + 1] || process.argv[inputIndex + 1]!.startsWith("--")))
		throw new Error("--input-dir requires an explicit directory");
	await generateTerraformDocumentationIndex({
		generated,
		loader,
		pinPath,
		inputDirectory: inputIndex < 0 ? undefined : process.argv[inputIndex + 1],
		useExisting: process.argv.includes("--use-existing"),
		updatePin: process.argv.includes("--update-pin"),
		reset: process.argv.includes("--reset"),
	});
}

if (import.meta.main) await main();
