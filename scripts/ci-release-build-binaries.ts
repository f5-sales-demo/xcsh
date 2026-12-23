#!/usr/bin/env bun

import { withPythonBundle } from "./python-bundle";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { $ } from "bun";
import { verifyReleaseCorpus } from "../packages/coding-agent/scripts/release-corpus-snapshot";
import { markitNativeBundlePlugin } from "./markit-native-bundle";
import { parseQmdSmokeOutput } from "./qmd-smoke-output";
import { prototypeBuildDefines } from "./prototype-build-identity";
import { vertexBuildDefines } from "./vertex-build-credentials";
import { smokeOfficePane } from "./smoke-office-pane";

interface BinaryTarget {
	platform: string;
	arch: string;
	target:
		| "bun-darwin-arm64"
		| "bun-darwin-x64"
		| "bun-linux-x64-modern"
		| "bun-linux-arm64"
		| "bun-windows-x64-modern";
	outfile: string;
}

const repoRoot = path.join(import.meta.dir, "..");
const binariesDir = path.join(repoRoot, "packages", "coding-agent", "binaries");
const entrypoint = "./packages/coding-agent/src/cli-bootstrap.ts";
const isDryRun = process.argv.includes("--dry-run");

// Parse --platform flag to filter targets (e.g. --platform darwin or --platform linux,win32)
const platformIdx = process.argv.indexOf("--platform");
const platformFilter = platformIdx !== -1 ? process.argv[platformIdx + 1]?.split(",") : null;

// Parse --arch flag to filter targets (e.g. --arch arm64 or --arch x64)
const archIdx = process.argv.indexOf("--arch");
const archFilter = archIdx !== -1 ? process.argv[archIdx + 1]?.split(",") : null;

const allTargets: BinaryTarget[] = [
	{
		platform: "darwin",
		arch: "arm64",
		target: "bun-darwin-arm64",
		outfile: "packages/coding-agent/binaries/xcsh-darwin-arm64",
	},
	{
		platform: "darwin",
		arch: "x64",
		target: "bun-darwin-x64",
		outfile: "packages/coding-agent/binaries/xcsh-darwin-x64",
	},
	{
		platform: "linux",
		arch: "x64",
		target: "bun-linux-x64-modern",
		outfile: "packages/coding-agent/binaries/xcsh-linux-x64",
	},
	{
		platform: "linux",
		arch: "arm64",
		target: "bun-linux-arm64",
		outfile: "packages/coding-agent/binaries/xcsh-linux-arm64",
	},
	{
		platform: "win32",
		arch: "x64",
		target: "bun-windows-x64-modern",
		outfile: "packages/coding-agent/binaries/xcsh-windows-x64.exe",
	},
];

const targets = allTargets
	.filter((t) => !platformFilter || platformFilter.includes(t.platform))
	.filter((t) => !archFilter || archFilter.includes(t.arch));

async function embedNative(target: BinaryTarget): Promise<void> {
	if (isDryRun) {
		console.log(`DRY RUN bun --cwd=packages/natives run embed:native [${target.platform}/${target.arch}]`);
		return;
	}

	await $`bun --cwd=packages/natives run embed:native`
		.cwd(repoRoot)
		.env({
			...Bun.env,
			TARGET_PLATFORM: target.platform,
			TARGET_ARCH: target.arch,
		});
}

async function buildBinary(target: BinaryTarget): Promise<void> {
	console.log(`Building ${target.outfile}...`);
	await embedNative(target);
	if (isDryRun) {
		console.log(`DRY RUN licensed Bun compile for ${target.target} -> ${target.outfile}`);
		return;
	}

	const buildDefines = await prototypeBuildDefines();
	const result = await withPythonBundle(target.platform, target.arch, false, python => Bun.build({
		entrypoints: [path.join(repoRoot, entrypoint)],
		compile: { target: target.target, outfile: path.join(repoRoot, target.outfile) },
		root: repoRoot,
		plugins: [python, markitNativeBundlePlugin(target.platform, target.arch)],
		external: ["mupdf", "node-llama-cpp", "@node-llama-cpp/*"],
		define: { PI_COMPILED: "true", ...vertexBuildDefines(Bun.env, true), ...buildDefines },
		throw: false,
	}));
	if (!result.success) {
		for (const log of result.logs) console.error(String(log));
		throw new Error(`Failed to compile ${target.outfile}`);
	}
}

async function generateBundle(): Promise<void> {
	if (isDryRun) {
		console.log("DRY RUN bun --cwd=packages/stats scripts/generate-client-bundle.ts --generate");
		console.log("DRY RUN bun --cwd=packages/office-pane scripts/generate-client-bundle.ts --generate");
		return;
	}
	await $`bun --cwd=packages/stats scripts/generate-client-bundle.ts --generate`.cwd(repoRoot);
	// Embed the Office task-pane bundle too, else `xcsh office` ships an empty
	// placeholder and fails "Compiled office-pane bundle missing" at runtime.
	await $`bun --cwd=packages/office-pane scripts/generate-client-bundle.ts --generate`.cwd(repoRoot);
}

async function generateDocumentationIndex(): Promise<void> {
	const usePrebuilt = Bun.env.XCSH_DOCUMENTATION_INDEX_MODE === "prebuilt";
	if (isDryRun) {
		console.log(
			`DRY RUN bun --cwd=packages/coding-agent run generate-documentation-index${usePrebuilt ? " --use-existing" : ""}`,
		);
		return;
	}
	if (usePrebuilt) {
		await $`bun --cwd=packages/coding-agent run generate-documentation-index --use-existing`.cwd(repoRoot);
		await $`bun --cwd=packages/coding-agent run generate-terraform-documentation-index --use-existing`.cwd(repoRoot);
	} else {
		await $`bun --cwd=packages/coding-agent run generate-documentation-index`.cwd(repoRoot);
		await $`bun --cwd=packages/coding-agent run generate-terraform-documentation-index`.cwd(repoRoot);
	}
}

async function resetArtifacts(): Promise<void> {
	if (isDryRun) {
		console.log("DRY RUN bun --cwd=packages/natives run embed:native --reset");
		console.log("DRY RUN bun --cwd=packages/stats scripts/generate-client-bundle.ts --reset");
		console.log("DRY RUN bun --cwd=packages/office-pane scripts/generate-client-bundle.ts --reset");
		console.log("DRY RUN bun --cwd=packages/coding-agent run generate-documentation-index --reset");
		return;
	}
	await $`bun --cwd=packages/natives run embed:native --reset`.cwd(repoRoot);
	await $`bun --cwd=packages/stats scripts/generate-client-bundle.ts --reset`.cwd(repoRoot);
	await $`bun --cwd=packages/office-pane scripts/generate-client-bundle.ts --reset`.cwd(repoRoot);
	await $`bun --cwd=packages/coding-agent run generate-documentation-index --reset`.cwd(repoRoot);
	await $`bun --cwd=packages/coding-agent run generate-terraform-documentation-index --reset`.cwd(repoRoot);
}

async function smokeTestHostBinary(): Promise<void> {
	const hostPlatform = process.platform;
	const hostArch = process.arch;
	const hostTarget = targets.find((t) => t.platform === hostPlatform && t.arch === hostArch);
	if (!hostTarget) {
		console.log(`Skipping compiled binary smoke test (no target for ${hostPlatform}-${hostArch})`);
		return;
	}

	const binaryPath = path.join(repoRoot, hostTarget.outfile);
	try {
		await fs.stat(binaryPath);
	} catch {
		console.log(`Skipping compiled binary smoke test (${hostTarget.outfile} not found)`);
		return;
	}

	console.log(`Smoke-testing ${hostTarget.outfile}...`);
	const result = Bun.spawnSync([binaryPath, "--version"], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...Bun.env, HOME: await fs.mkdtemp(path.join(repoRoot, ".tmp-smoke-")), PI_DEV: "1" },
	});

	const stderr = result.stderr.toString();
	if (result.exitCode !== 0) {
		console.error(`FAIL: compiled binary exited with code ${result.exitCode}`);
		console.error(stderr);
		throw new Error("Compiled binary smoke test failed — native addon may not be embedded correctly");
	}

	const stdout = result.stdout.toString().trim();
	console.log(`  ${stdout}`);
	if (stderr.includes("Failed to load pi_natives")) {
		console.error(`FAIL: compiled binary could not load native addon`);
		console.error(stderr);
		throw new Error("Compiled binary smoke test failed — native addon loading error detected");
	}
	const pythonHome = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-python-smoke-"));
	try {
		const python = Bun.spawn([binaryPath, "--xcsh-python-smoke"], {
			cwd: pythonHome,
			stdout: "inherit",
			stderr: "inherit",
			env: {
				...Bun.env,
				HOME: pythonHome,
				USERPROFILE: pythonHome,
				PI_CODING_AGENT_DIR: pythonHome,
				XDG_CACHE_HOME: pythonHome,
				PI_DEV: "1",
				XCSH_CONTAINER: undefined,
				PATH: "",
			},
			signal: AbortSignal.timeout(90_000),
		});
		if (await python.exited) throw Error("Compiled binary Python smoke failed");
	} finally {
		await fs.rm(pythonHome, { recursive: true, force: true });
	}

	const specResult = Bun.spawnSync([binaryPath], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...Bun.env, HOME: await fs.mkdtemp(path.join(repoRoot, ".tmp-smoke-spec-")), PI_DEV: "1", XCSH_SMOKE_TEST_SPECS: "1" },
	});
	const specStdout = specResult.stdout.toString().trim();
	if (specResult.exitCode !== 0) {
		console.error(`FAIL: compiled binary has no embedded API specs`);
		console.error(specStdout);
		throw new Error("Compiled binary smoke test failed — API specs not embedded");
	}
	console.log(`  ${specStdout}`);

	const qmdHome = await fs.mkdtemp(path.join(repoRoot, ".tmp-smoke-qmd-"));
	try {
		const qmdResult = Bun.spawnSync([binaryPath], {
			stdout: "pipe",
			stderr: "pipe",
			env: { ...Bun.env, HOME: qmdHome, PI_DEV: "1", XCSH_SMOKE_TEST_QMD: "1" },
		});
		const qmdStdout = qmdResult.stdout.toString().trim();
		const qmdStderr = qmdResult.stderr.toString().trim();
		let qmdTraceError: unknown;
		try {
			parseQmdSmokeOutput(qmdStdout);
		} catch (error) {
			qmdTraceError = error;
		}
		if (qmdResult.exitCode !== 0 || qmdTraceError || qmdStderr.length > 0) {
			console.error(`FAIL: compiled binary QMD smoke exited with code ${qmdResult.exitCode}`);
			if (qmdStdout) console.error(qmdStdout);
			if (qmdStderr) console.error(qmdStderr);
			if (qmdTraceError) console.error(qmdTraceError);
			throw new Error("Compiled binary QMD BM25 smoke test failed");
		}
		console.log(`  ${qmdStdout}`);
		const terraformResult = Bun.spawnSync([binaryPath], {
			stdout: "pipe",
			stderr: "pipe",
			env: { ...Bun.env, HOME: qmdHome, PI_DEV: "1", XCSH_SMOKE_TEST_TERRAFORM_DOCUMENTATION: "1" },
		});
		const terraformOutput = terraformResult.stdout.toString().trim();
		if (
			terraformResult.exitCode !== 0 ||
			terraformResult.stderr.length ||
			!terraformOutput.endsWith("XCSH_TERRAFORM_DOCUMENTATION_SMOKE_OK")
		) {
			throw new Error(`Compiled Terraform documentation smoke failed: ${terraformResult.stderr.toString()}`);
		}
		console.log(`  ${terraformOutput}`);
	} finally {
		await fs.rm(qmdHome, { recursive: true, force: true });
	}

	await smokeOfficePane(binaryPath);
	console.log(`Smoke test passed for ${hostTarget.outfile}`);
}

async function generateBuildInfo(): Promise<void> {
	if (isDryRun) {
		console.log("DRY RUN bun --cwd=packages/coding-agent run generate-build-info");
		return;
	}
	await $`bun --cwd=packages/coding-agent run generate-build-info`.cwd(repoRoot);
}

const specIndexPath = path.join(repoRoot, "packages", "coding-agent", "src", "internal-urls", "api-spec-index.generated.ts");
const catalogIndexPath = path.join(repoRoot, "packages", "coding-agent", "src", "internal-urls", "api-catalog-index.generated.ts");

async function capturedReleaseTag(): Promise<string | undefined> {
	const { GITHUB_REF_TYPE, GITHUB_REF_NAME, SOURCE_SHA, GITHUB_SHA } = Bun.env;
	if (GITHUB_REF_TYPE === "tag") {
		if (!GITHUB_REF_NAME) throw new Error("Missing release tag for tagged binary build");
		return GITHUB_REF_NAME;
	}
	if (!SOURCE_SHA) return undefined;

	// Signing rehearsals use the workflow SHA. Recovery checks out a release tag.
	const { version } = await Bun.file(path.join(repoRoot, "packages/coding-agent/package.json")).json();
	const tag = `v${version}`;
	if (SOURCE_SHA !== GITHUB_SHA) return tag;
	const tagged = await $`git rev-parse --verify ${`refs/tags/${tag}^{commit}`}`.cwd(repoRoot).quiet().nothrow();
	return tagged.exitCode === 0 && tagged.stdout.toString().trim() === SOURCE_SHA ? tag : undefined;
}

async function generateApiSpecIndex(): Promise<void> {
	if (isDryRun) {
		console.log("DRY RUN bun --cwd=packages/coding-agent run generate-api-spec-index");
		return;
	}
	await $`bun --cwd=packages/coding-agent run generate-api-spec-index`.cwd(repoRoot);

	const missing: string[] = [];
	for (const p of [specIndexPath, catalogIndexPath]) {
		try {
			await fs.stat(p);
		} catch {
			missing.push(path.relative(repoRoot, p));
		}
	}
	if (missing.length > 0) {
		throw new Error(`API spec generation succeeded but output files missing:\n  ${missing.join("\n  ")}`);
	}
	console.log("API spec index generated and verified.");
}

const consoleCatalogPath = path.join(repoRoot, "packages", "coding-agent", "src", "internal-urls", "console-catalog.generated.ts");

async function generateConsoleCatalog(): Promise<void> {
	if (isDryRun) {
		console.log("DRY RUN bun --cwd=packages/coding-agent run generate-console-catalog");
		return;
	}
	await $`bun --cwd=packages/coding-agent run generate-console-catalog`.cwd(repoRoot);

	try {
		await fs.stat(consoleCatalogPath);
	} catch {
		throw new Error(`Console catalog generation succeeded but output file missing:\n  ${path.relative(repoRoot, consoleCatalogPath)}`);
	}
	const generatedCatalog = (await import(`${pathToFileURL(consoleCatalogPath).href}?generated=${Date.now()}`)) as {
		CONSOLE_CATALOG_DATA?: { workflows?: Record<string, unknown> };
	};
	const workflowCount = Object.keys(generatedCatalog.CONSOLE_CATALOG_DATA?.workflows ?? {}).length;
	if (workflowCount === 0) {
		throw new Error("Generated console catalog contains no workflows");
	}
	console.log("Console catalog generated and verified.");
}

async function main(): Promise<void> {
	try {
		await fs.mkdir(binariesDir, { recursive: true });
		await generateBuildInfo();
		const releaseTag = isDryRun ? undefined : await capturedReleaseTag();
		if (releaseTag) await verifyReleaseCorpus(repoRoot, releaseTag);
		else await generateApiSpecIndex();
		await generateConsoleCatalog();
		if (!isDryRun)
			await $`bun packages/coding-agent/scripts/generate-console-links.ts --check`.cwd(repoRoot);
		await generateDocumentationIndex();
		await generateBundle();
		for (const target of targets) {
			await buildBinary(target);
		}
		if (!isDryRun) {
			await smokeTestHostBinary();
		}
	} finally {
		await resetArtifacts();
	}
}

await main();
