#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { type MacOsProvenanceManifest, verifyMacOsProvenance } from "./macos-release-provenance";

const repoRoot = path.join(import.meta.dir, "..");
const binariesDir = path.join(repoRoot, "packages", "coding-agent", "binaries");
const repo = "f5-sales-demo/xcsh";
const tapRepo = "f5-sales-demo/homebrew-tap";

interface ArchiveTarget {
	binary: string;
	archive: string;
	arch: "arm64" | "x64";
}

const archiveTargets: ArchiveTarget[] = [
	{ binary: "xcsh-darwin-arm64", archive: "xcsh-darwin-arm64.zip", arch: "arm64" },
	{ binary: "xcsh-darwin-x64", archive: "xcsh-darwin-x64.zip", arch: "x64" },
];

const isDryRun = process.argv.includes("--dry-run");
const packageOnly = process.argv.includes("--package-only");
const updateTapOnly = process.argv.includes("--update-tap");

export interface CreateArchivesOptions {
	binariesDir?: string;
	dryRun?: boolean;
	sourceDateEpoch?: string;
	onArchiveStart?: (arch: "arm64" | "x64") => void | Promise<void>;
}

export interface ComputeChecksumsOptions {
	binariesDir?: string;
	dryRun?: boolean;
}

function getVersion(): string {
	const ref = process.env.GITHUB_REF_NAME || "";
	if (ref.startsWith("v")) return ref.slice(1);
	try {
		const pkg = require(path.join(repoRoot, "packages", "coding-agent", "package.json"));
		return pkg.version;
	} catch {
		throw new Error("Cannot determine version: set GITHUB_REF_NAME or ensure packages/coding-agent/package.json exists");
	}
}

function getTag(): string {
	return process.env.GITHUB_REF_NAME || `v${getVersion()}`;
}

function parseSourceDateEpoch(value: string | undefined): number {
	if (!value || !/^\d+$/.test(value)) {
		throw new Error("SOURCE_DATE_EPOCH is required for deterministic release archives");
	}
	const seconds = Number(value);
	if (!Number.isSafeInteger(seconds)) {
		throw new Error("SOURCE_DATE_EPOCH must be a safe integer");
	}
	return seconds;
}

export async function createArchives(options: CreateArchivesOptions = {}): Promise<void> {
	console.log("Creating macOS archives for Homebrew concurrently: arm64, x64");
	const outputDir = options.binariesDir ?? binariesDir;
	const dryRun = options.dryRun ?? isDryRun;
	const sourceDateEpoch = options.sourceDateEpoch ?? process.env.SOURCE_DATE_EPOCH;
	const epochSeconds = dryRun ? undefined : parseSourceDateEpoch(sourceDateEpoch);

	await Promise.all(
		archiveTargets.map(async target => {
			await options.onArchiveStart?.(target.arch);
		const binaryPath = path.join(outputDir, target.binary);
		const archivePath = path.join(outputDir, target.archive);

		try {
			await fs.stat(binaryPath);
		} catch {
			console.log(`  Skipping ${target.binary} (not found)`);
			return;
		}

		const nativePrefix = `pi_natives.darwin-${target.arch}`;
		const manifestPath = path.join(outputDir, `xcsh-darwin-${target.arch}.provenance.json`);
		const manifest = (await Bun.file(manifestPath).json()) as MacOsProvenanceManifest;
		if (manifest.arch !== target.arch) throw new Error(`Provenance architecture mismatch for ${target.archive}`);
		await verifyMacOsProvenance({ manifest, rootDir: outputDir, layout: "release", inspectSignature: false });
		const nativeNames = (await fs.readdir(outputDir))
			.filter(name => name.startsWith(nativePrefix) && name.endsWith(".node"))
			.sort();
		if (nativeNames.length === 0) throw new Error(`No native addons found for darwin-${target.arch}`);

		const tmpDir = await fs.mkdtemp(path.join(repoRoot, ".tmp-homebrew-"));
		try {
			const stagedBinary = path.join(tmpDir, "bin", "xcsh");
			await fs.mkdir(path.dirname(stagedBinary), { recursive: true });
			await fs.copyFile(binaryPath, stagedBinary);
			await fs.chmod(stagedBinary, 0o755);

			const stagedFiles = [stagedBinary];
			for (const name of nativeNames) {
				const stagedAddon = path.join(tmpDir, "libexec", name);
				await fs.mkdir(path.dirname(stagedAddon), { recursive: true });
				await fs.copyFile(path.join(outputDir, name), stagedAddon);
				stagedFiles.push(stagedAddon);
			}
			const stagedManifest = path.join(tmpDir, "provenance", "manifest.json");
			await fs.mkdir(path.dirname(stagedManifest), { recursive: true });
			await fs.copyFile(manifestPath, stagedManifest);
			stagedFiles.push(stagedManifest);
			await fs.rm(archivePath, { force: true });

			const archiveEntries = ["bin/xcsh", ...nativeNames.map(name => `libexec/${name}`), "provenance/manifest.json"];
			if (dryRun) {
				console.log(`  DRY RUN: zip -X ${archivePath} ${archiveEntries.join(" ")}`);
				return;
			}

			if (epochSeconds === undefined) throw new Error("SOURCE_DATE_EPOCH was not resolved");
			for (const stagedFile of stagedFiles) await fs.utimes(stagedFile, epochSeconds, epochSeconds);
			await verifyMacOsProvenance({
				manifest,
				rootDir: tmpDir,
				layout: "homebrew",
				inspectSignature: false,
				rejectUnexpected: true,
			});
			await $`zip -X ${archivePath} ${archiveEntries}`.cwd(tmpDir).quiet();
			console.log(`  Created ${target.archive}`);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
		}),
	);
}

export async function computeChecksums(options: ComputeChecksumsOptions = {}): Promise<Map<string, string>> {
	const outputDir = options.binariesDir ?? binariesDir;
	const dryRun = options.dryRun ?? isDryRun;
	const checksums = new Map<string, string>();

	for (const target of [...archiveTargets, ...archiveTargets.map(target => ({ ...target, archive: target.archive.replace(/\.zip$/, ".dmg") }))]) {
		const archivePath = path.join(outputDir, target.archive);
		try {
			await fs.stat(archivePath);
		} catch {
			continue;
		}

		if (dryRun) {
			checksums.set(target.archive, "0".repeat(64));
			console.log(`  DRY RUN: sha256 ${target.archive}`);
			continue;
		}

		const bytes = await fs.readFile(archivePath);
		const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		checksums.set(target.archive, sha);
		console.log(`  ${target.archive}: ${sha}`);
	}

	return checksums;
}

export function usesStapledHomebrew(version: string): boolean {
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid release version");
	const [major, minor, patch] = version.split(".").map(Number);
	return major > 25 || (major === 25 && (minor > 2 || (minor === 2 && patch >= 4)));
}

export function generateCask(version: string, tag: string, checksums: Map<string, string>): string {
	if (tag !== `v${version}`) throw new Error(`Release tag ${tag} does not match version ${version}`);
	const requiredChecksum = (archive: string): string => {
		const checksum = checksums.get(archive);
		if (!checksum || !/^[a-f0-9]{64}$/.test(checksum)) {
			throw new Error(`Missing or invalid SHA-256 for ${archive}`);
		}
		return checksum;
	};
	const app = usesStapledHomebrew(version);
	const extension = app ? "dmg" : "zip";
	const executable = app ? "xcsh.app/Contents/MacOS/xcsh-darwin-#{arch}" : "bin/xcsh";
	// InstallSteps::DSL has no arch method. Resolve the app path on the outer
	// cask receiver and let both artifact and postflight blocks capture it.
	const binaryArtifact = app
		? `executable_path = "${executable}"\n\n  binary executable_path, target: "xcsh"`
		: `binary "${executable}"`;
	const postflightExecutable = app ? "executable_path" : `"${executable}"`;
	const armSha = requiredChecksum(`xcsh-darwin-arm64.${extension}`);
	const intelSha = requiredChecksum(`xcsh-darwin-x64.${extension}`);
	return `cask "xcsh" do
  arch arm: "arm64", intel: "x64"

  version "${version}"
  sha256 arm:   "${armSha}",
         intel: "${intelSha}"

  url "https://github.com/${repo}/releases/download/v#{version}/xcsh-darwin-#{arch}.${extension}"
  name "xcsh"
  desc "AI coding agent for the terminal"
  homepage "https://github.com/${repo}"

  ${binaryArtifact}

  postflight_steps do
    run ${postflightExecutable}, args: ["chrome", "recycle"], base: :staged_path,
                    sudo: false, must_succeed: false
    run ${postflightExecutable}, args: ["office", "recycle"], base: :staged_path,
                    sudo: false, must_succeed: false
  end
end
`;
}

export async function replaceTapDefinitions(tapDir: string, cask: string): Promise<void> {
	await Bun.write(path.join(tapDir, "Casks", "xcsh.rb"), cask);
	await fs.rm(path.join(tapDir, "xcsh.rb"), { force: true });
}

async function updateTap(version: string, tag: string, checksums: Map<string, string>): Promise<void> {
	const ghToken = process.env.GH_TOKEN;
	if (!ghToken && !isDryRun) {
		throw new Error("GH_TOKEN is required to push to the Homebrew tap");
	}

	const cask = generateCask(version, tag, checksums);

	if (isDryRun) {
		console.log("\nGenerated cask:\n");
		console.log(cask);
		console.log("DRY RUN: would replace Casks/xcsh.rb, delete xcsh.rb, and push to", tapRepo);
		return;
	}

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-homebrew-tap-"));
	const tapDir = path.join(tmpDir, "tap");
	try {
		console.log(`Cloning ${tapRepo}...`);
		await $`git clone https://x-access-token:${ghToken}@github.com/${tapRepo}.git ${tapDir}`;

		await replaceTapDefinitions(tapDir, cask);

		const changed = (await $`git -C ${tapDir} status --porcelain -- xcsh.rb Casks/xcsh.rb`.text()).trim();
		if (!changed) {
			console.log("No changes to tap cask — skipping push");
			return;
		}

		await $`git -C ${tapDir} config user.name "github-actions[bot]"`;
		await $`git -C ${tapDir} config user.email "41898282+github-actions[bot]@users.noreply.github.com"`;
		// `xcsh.rb` is deliberately absent after the clean-break cask migration.
		// Stage its tracked deletion and the cask without passing an absent pathspec.
		await $`git -C ${tapDir} add --all`;
		await $`git -C ${tapDir} commit -m ${"Update xcsh cask to " + tag}`;
		await $`git -C ${tapDir} push`;
		console.log(`Pushed updated cask to ${tapRepo}`);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
}

async function main(): Promise<void> {
	const version = getVersion();
	const tag = getTag();
	console.log(`Homebrew release: version=${version} tag=${tag}`);

	if (!updateTapOnly) {
		await createArchives();
	}

	if (!packageOnly) {
		console.log("\nComputing checksums...");
		const checksums = await computeChecksums();
		await updateTap(version, tag, checksums);
	}
}

if (import.meta.main) await main();
