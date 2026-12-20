#!/usr/bin/env bun

import * as fs from "node:fs";
import * as path from "node:path";
import { $ } from "bun";
import { verifyReleaseCorpus } from "../packages/coding-agent/scripts/release-corpus-snapshot";
import { preparePrebuiltNpmIndex, remainingPinnedPrepack } from "./prepare-prebuilt-npm-index";

export interface PublishPackage {
	dir: string;
}

export interface PackageJson {
	name?: string;
	private?: boolean;
	version?: string;
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
}

export function resolveReleaseSourceRoot(sourceRoot?: string): string {
	if (sourceRoot === undefined || sourceRoot.length === 0) return path.join(import.meta.dir, "..");
	if (!path.isAbsolute(sourceRoot)) throw new Error("XCSH_RELEASE_SOURCE_ROOT must be an absolute path");
	return path.normalize(sourceRoot);
}

function readOption(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index === -1) return undefined;
	const value = args[index + 1];
	if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
	return value;
}

export function npmPublishArgs(distTag?: string, ignoreScripts: boolean = false): string[] {
	const args = ["npm", "publish", "--access", "public", "--provenance"];
	if (ignoreScripts) args.push("--ignore-scripts");
	if (distTag === undefined) return args;
	if (distTag === "latest") throw new Error("An explicit latest dist-tag is not allowed for release backfills");
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(distTag)) {
		throw new Error(`Malformed npm dist-tag: ${distTag}`);
	}
	return [...args, "--tag", distTag];
}

const repoRoot = resolveReleaseSourceRoot(process.env.XCSH_RELEASE_SOURCE_ROOT);
const isDryRun = process.argv.includes("--dry-run");
const publishTag = readOption(process.argv.slice(2), "--tag");
const prebuiltTerraform = process.argv.includes("--use-prebuilt-terraform-index");
if (prebuiltTerraform && publishTag === undefined) throw new Error("Prebuilt publication requires an explicit backfill dist-tag");
// Validate once before touching any package or registry.
npmPublishArgs(publishTag);

// Platform-specific native addon packages (published first so optionalDependencies resolve)
const platformPackageDirs: PublishPackage[] = [
	{ dir: "packages/natives/npm/linux-x64-gnu" },
	{ dir: "packages/natives/npm/linux-arm64-gnu" },
	{ dir: "packages/natives/npm/darwin-x64" },
	{ dir: "packages/natives/npm/darwin-arm64" },
	{ dir: "packages/natives/npm/win32-x64-msvc" },
];

export function isAlreadyPublished(output: string, version: string): boolean {
	const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return [
		new RegExp(`cannot publish over (?:the )?previously published versions?:?\\s*["']?${escapedVersion}["']?`, "i"),
		new RegExp(`cannot publish over (?:an )?existing version:?\\s*["']?${escapedVersion}["']?`, "i"),
		new RegExp(`cannot publish over (?:the )?previously staged version:?\\s*["']?${escapedVersion}["']?`, "i"),
	].some(pattern => pattern.test(output));
}

export function isExactRegistryVersion(output: string, version: string): boolean {
	try {
		return JSON.parse(output) === version;
	} catch {
		return false;
	}
}

export interface RegistryVisibilityOptions {
	lookup?: (packageName: string, version: string) => Promise<string | null>;
	sleep?: (delayMs: number) => Promise<void>;
	maxAttempts?: number;
	initialDelayMs?: number;
	maxDelayMs?: number;
}

async function lookupRegistryVersion(packageName: string, version: string): Promise<string | null> {
	const packageRef = `${packageName}@${version}`;
	const result = await $`npm view ${packageRef} version --json`.cwd(repoRoot).quiet().nothrow();
	if (result.exitCode !== 0) return null;
	return result.stdout.toString().trim();
}

export async function waitForRegistryVisibility(
	packageName: string,
	version: string,
	options: RegistryVisibilityOptions = {},
): Promise<number> {
	const lookup = options.lookup ?? lookupRegistryVersion;
	const sleep = options.sleep ?? Bun.sleep;
	// npm may accept a package before every registry edge can serve it. Keep the
	// wait bounded, but allow the normal propagation tail observed for large
	// release packages rather than failing immediately before it becomes visible.
	const maxAttempts = options.maxAttempts ?? 40;
	const maxDelayMs = options.maxDelayMs ?? 30_000;
	let delayMs = Math.min(options.initialDelayMs ?? 5_000, maxDelayMs);

	if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("maxAttempts must be a positive integer");
	if (delayMs < 0 || maxDelayMs < 0) throw new Error("registry visibility delays must be non-negative");

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const output = await lookup(packageName, version);
		if (output !== null && isExactRegistryVersion(output, version)) {
			console.log(`  Registry visibility confirmed for ${packageName}@${version} (${attempt}/${maxAttempts})`);
			return attempt;
		}
		if (attempt === maxAttempts) break;
		console.log(`  Waiting ${delayMs / 1000}s for ${packageName}@${version} registry visibility...`);
		await sleep(delayMs);
		delayMs = Math.min(delayMs * 2, maxDelayMs);
	}

	throw new Error(`${packageName}@${version} was not readable from npm after ${maxAttempts} checks`);
}

export interface PublishedPackage {
	name: string;
	version: string;
}

/**
 * Release publication is deliberately concurrent only within dependency-safe
 * waves.  A wave is not allowed to start until every package in the preceding
 * wave has been accepted by npm; registry visibility remains one final,
 * concurrent receipt for the complete release.
 */
export const publishWaves: readonly (readonly PublishPackage[])[] = [
	platformPackageDirs,
	[{ dir: "packages/utils" }, { dir: "packages/resource-management" }],
	[{ dir: "packages/natives" }, { dir: "packages/ai" }, { dir: "packages/f5-core" }],
	[{ dir: "packages/tui" }, { dir: "packages/agent" }, { dir: "packages/stats" }],
	[{ dir: "packages/coding-agent" }],
];

export async function publishInDependencyWaves(
	waves: readonly (readonly PublishPackage[])[],
	publish: (pkg: PublishPackage) => Promise<PublishedPackage | null>,
): Promise<PublishedPackage[]> {
	const published: PublishedPackage[] = [];
	for (const [index, wave] of waves.entries()) {
		if (wave.length === 0) throw new Error(`npm publication wave ${index + 1} is empty`);
		const dirs = wave.map(pkg => pkg.dir);
		if (new Set(dirs).size !== dirs.length) {
			throw new Error(`npm publication wave ${index + 1} contains duplicate package directories`);
		}
		console.log(`=== Publishing dependency wave ${index + 1}/${waves.length} ===`);
		const results = await Promise.all(wave.map(pkg => publish(pkg)));
		published.push(...results.filter((pkg): pkg is PublishedPackage => pkg !== null));
	}
	return published;
}

export async function waitForPublishedPackages(
	packages: PublishedPackage[],
	wait: (packageName: string, version: string) => Promise<unknown> = waitForRegistryVisibility,
): Promise<void> {
	await Promise.all(packages.map(pkg => wait(pkg.name, pkg.version)));
}

interface PublishAttemptResult {
	exitCode: number;
	output: string;
}

export interface PublishWithRetryOptions {
	lookupExisting?: () => Promise<string | null>;
	publish: () => Promise<PublishAttemptResult>;
	waitForVisibility: () => Promise<unknown>;
	sleep?: (delayMs: number) => Promise<void>;
	maxAttempts?: number;
	initialDelayMs?: number;
	maxDelayMs?: number;
}

/**
 * Retries publication until npm accepts the write or reports the exact version
 * as already staged.
 *
 * An accepted write must not serialize publication behind registry propagation;
 * the caller verifies all package versions together after every write is accepted.
 * A staged-version response still requires exact visibility before it is accepted.
 */
export async function publishWithRetry(
	packageName: string,
	version: string,
	options: PublishWithRetryOptions,
): Promise<number> {
	const sleep = options.sleep ?? Bun.sleep;
	const maxAttempts = options.maxAttempts ?? 7;
	const maxDelayMs = options.maxDelayMs ?? 30_000;
	let delayMs = Math.min(options.initialDelayMs ?? 5_000, maxDelayMs);

	if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("maxAttempts must be a positive integer");
	if (delayMs < 0 || maxDelayMs < 0) throw new Error("publish retry delays must be non-negative");

	const existing = await options.lookupExisting?.();
	if (existing !== undefined && existing !== null && isExactRegistryVersion(existing, version)) {
		console.log(`Skipping ${packageName}@${version}; exact version is already visible`);
		return 0;
	}

	let lastFailure: unknown;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		console.log("Publishing " + packageName + "... (attempt " + attempt + "/" + maxAttempts + ")");
		const result = await options.publish();
		if (result.output) console.log(result.output);

		if (result.exitCode === 0) {
			console.log(`  Publication accepted for ${packageName}@${version}`);
			return attempt;
		}

		if (isAlreadyPublished(result.output, version)) {
			console.log("Exact version already published or staged; checking visibility");
			try {
				await options.waitForVisibility();
				return attempt;
			} catch (error) {
				lastFailure = error;
				if (attempt === maxAttempts) break;
				console.log("  " + packageName + "@" + version + " is still processing; retrying publish and visibility");
			}
		} else {
			lastFailure = new Error(result.output || "npm publish exited with " + result.exitCode);
			if (attempt === maxAttempts) break;
			console.log("Publish failed; retrying publish and visibility");
		}

		await sleep(delayMs);
		delayMs = Math.min(delayMs * 2, maxDelayMs);
	}

	throw new Error(
		packageName +
			"@" +
			version +
			" did not complete publication and visibility after " +
			maxAttempts +
			" attempts",
		{ cause: lastFailure },
	);
}

async function readPackageJson(packageDir: string): Promise<PackageJson> {
	return (await Bun.file(path.join(repoRoot, packageDir, "package.json")).json()) as PackageJson;
}

export function alignNativeOptionalDependencies(packageJson: PackageJson): boolean {
	if (
		packageJson.name !== "@f5-sales-demo/pi-natives" ||
		typeof packageJson.version !== "string" ||
		packageJson.optionalDependencies === undefined
	) {
		return false;
	}

	let changed = false;
	for (const [name, version] of Object.entries(packageJson.optionalDependencies)) {
		if (name.startsWith("@f5-sales-demo/pi-natives-") && version !== packageJson.version) {
			packageJson.optionalDependencies[name] = packageJson.version;
			changed = true;
		}
	}
	return changed;
}

function resolvePublishDependencies(pkgJsonPath: string): (() => void) | null {
	const raw = fs.readFileSync(pkgJsonPath, "utf-8");
	const pkg = JSON.parse(raw) as PackageJson;
	let changed = false;
	for (const depKey of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const) {
		const deps = pkg[depKey];
		if (!deps) continue;
		for (const [name, version] of Object.entries(deps)) {
			if (typeof version === "string" && version.startsWith("workspace:")) {
				const depPkgPath = findWorkspacePackage(name);
				if (depPkgPath) {
					const depPkg = JSON.parse(fs.readFileSync(depPkgPath, "utf-8")) as PackageJson;
					deps[name] = depPkg.version ?? "0.0.0";
					changed = true;
				}
			}
		}
	}
	changed = alignNativeOptionalDependencies(pkg) || changed;
	if (!changed) return null;
	fs.writeFileSync(pkgJsonPath, JSON.stringify(pkg, null, "\t") + "\n");
	return () => fs.writeFileSync(pkgJsonPath, raw);
}

function findWorkspacePackage(name: string): string | null {
	const packagesDir = path.join(repoRoot, "packages");
	for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const pkgPath = path.join(packagesDir, entry.name, "package.json");
		if (!fs.existsSync(pkgPath)) continue;
		const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
		if (pkg.name === name) return pkgPath;
	}
	return null;
}

async function publishPackage(pkg: PublishPackage, env: NodeJS.ProcessEnv): Promise<PublishedPackage | null> {
	const packageJson = await readPackageJson(pkg.dir);
	const packageName = path.basename(pkg.dir);
	if (packageJson.private) {
		console.log(`Skipping ${packageName} (private)`);
		return null;
	}
	if (packageJson.name === undefined || packageJson.version === undefined) {
		throw new Error(`${pkg.dir}/package.json must declare name and version before publication`);
	}
	const publishedName = packageJson.name;
	const publishedVersion = packageJson.version;

	if (isDryRun) {
		console.log(`DRY RUN ${npmPublishArgs(publishTag).join(" ")} (${pkg.dir})`);
		return null;
	}

	const pkgJsonPath = path.join(repoRoot, pkg.dir, "package.json");
	const restore = resolvePublishDependencies(pkgJsonPath);
	if (restore) console.log(`  Prepared publish dependencies for ${packageName}`);

	let restoreIndex: (() => void) | undefined;
	let ignoreScripts = false;
	try {
		if (publishedName === "@f5-sales-demo/xcsh" && prebuiltTerraform) {
			const command = remainingPinnedPrepack(packageJson.scripts?.prepack ?? "");
			restoreIndex = preparePrebuiltNpmIndex(repoRoot);
			await $`bash -c ${command}`.cwd(path.join(repoRoot, pkg.dir)).env(env);
			ignoreScripts = true;
		}
		await publishWithRetry(publishedName, publishedVersion, {
			lookupExisting: () => lookupRegistryVersion(publishedName, publishedVersion),
			publish: async () => {
				const publishArgs = npmPublishArgs(publishTag, ignoreScripts);
				const result = await $`${publishArgs}`.cwd(path.join(repoRoot, pkg.dir)).env(env).quiet().nothrow();
				const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim();
				return { exitCode: result.exitCode, output };
			},
			waitForVisibility: () => waitForRegistryVisibility(publishedName, publishedVersion),
		});
	} finally {
		try {
			restoreIndex?.();
		} finally {
			restore?.();
		}
	}
	return { name: publishedName, version: publishedVersion };
}

export interface PublicationFinalizationDependencies {
	waitForVisibility?(packageName: string, version: string): Promise<unknown>;
	readLatest?(): Promise<string>;
	setLatest?(version: string): Promise<void>;
	sleep?(delayMs: number): Promise<void>;
	maxAttempts?: number;
}

function stableVersionParts(version: string): number[] {
	if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
		throw new Error(`Invalid stable npm version: ${version}`);
	}
	const parts = version.split(".").map(Number);
	if (!parts.every(Number.isSafeInteger)) throw new Error(`Invalid stable npm version: ${version}`);
	return parts;
}

function versionAtLeast(candidate: string, minimum: string): boolean {
	const left = stableVersionParts(candidate);
	const right = stableVersionParts(minimum);
	for (let index = 0; index < 3; index++) {
		if (left[index] !== right[index]) return left[index] > right[index];
	}
	return true;
}

/** Complete exact-version visibility and canonical latest metadata without changing historical backfills. */
export async function finalizeNpmPublication(
	packages: PublishedPackage[],
	distTag?: string,
	deps: PublicationFinalizationDependencies = {},
): Promise<void> {
	await waitForPublishedPackages(packages, deps.waitForVisibility);
	if (distTag !== undefined) return;
	const xcsh = packages.find(pkg => pkg.name === "@f5-sales-demo/xcsh");
	if (!xcsh) return;
	stableVersionParts(xcsh.version);
	const readLatest = deps.readLatest ?? (async () => {
		const output = await $`npm view @f5-sales-demo/xcsh dist-tags.latest --json`.cwd(repoRoot).quiet().text();
		const value: unknown = JSON.parse(output);
		if (typeof value !== "string") throw new Error("npm latest tag did not contain a version");
		stableVersionParts(value);
		return value;
	});
	const setLatest = deps.setLatest ?? (async (version: string) => {
		await $`npm dist-tag add ${`@f5-sales-demo/xcsh@${version}`} latest`.cwd(repoRoot).quiet();
	});
	const current = await readLatest();
	if (versionAtLeast(current, xcsh.version)) return;
	// Exact visibility was verified above. Read latest immediately before its write to preserve newer releases.
	const refreshed = await readLatest();
	if (versionAtLeast(refreshed, xcsh.version)) return;
	await setLatest(xcsh.version);
	const maxAttempts = deps.maxAttempts ?? 40;
	if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("maxAttempts must be a positive integer");
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		if (versionAtLeast(await readLatest(), xcsh.version)) return;
		if (attempt + 1 < maxAttempts) await (deps.sleep ?? Bun.sleep)(15_000);
	}
	throw new Error(`npm latest tag did not reach ${xcsh.version}`);
}

async function main(): Promise<void> {
	const env = { ...process.env };
	const snapshotScript = path.join(repoRoot, "packages/coding-agent/scripts/release-corpus-snapshot.ts");
	if (!isDryRun && await Bun.file(snapshotScript).exists()) {
		const { version } = await readPackageJson("packages/coding-agent");
		const tag = env.GITHUB_REF_TYPE === "tag" ? env.GITHUB_REF_NAME! : `v${version}`;
		await verifyReleaseCorpus(repoRoot, tag);
		env.XCSH_RELEASE_CORPUS_TAG = tag;
	}
	const publishedPackages = await publishInDependencyWaves(publishWaves, pkg => publishPackage(pkg, env));

	if (publishedPackages.length > 0) {
		console.log("\n=== Verifying final registry visibility ===");
		await finalizeNpmPublication(publishedPackages, publishTag);
	}
}

if (import.meta.main) await main();
