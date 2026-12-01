import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	isAlreadyPublished,
	isExactRegistryVersion,
	npmPublishArgs,
	publishInDependencyWaves,
	publishWithRetry,
	resolveReleaseSourceRoot,
	waitForPublishedPackages,
	waitForRegistryVisibility,
} from "../../../../scripts/ci-release-publish";

const root = path.resolve(import.meta.dir, "../../../..");
const nativesPackageRoot = path.join(root, "packages/natives");
const ciWorkflowPath = path.join(root, ".github/workflows/ci.yml");
const workflowPath = path.join(root, ".github/workflows/release-npm-backfill.yml");
const runnerPolicyPath = path.join(root, ".github/config/self-hosted-runner-policy.json");
const sourceJobsPath = path.join(root, "scripts/ci-release-source-jobs.jq");
const npmInstallerPath = path.join(root, "scripts/ci-install-release-npm.sh");

describe("release npm backfill publish semantics", () => {
	it("keeps platform binaries out of the umbrella native package", async () => {
		const packRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-native-pack-"));
		try {
			await fs.mkdir(path.join(packRoot, "native"));
			await fs.copyFile(path.join(nativesPackageRoot, "package.json"), path.join(packRoot, "package.json"));
			await fs.copyFile(path.join(nativesPackageRoot, "README.md"), path.join(packRoot, "README.md"));
			for (const filename of ["embedded-addon.js", "index.d.ts", "index.js"]) {
				await fs.copyFile(
					path.join(nativesPackageRoot, "native", filename),
					path.join(packRoot, "native", filename),
				);
			}
			await fs.writeFile(path.join(packRoot, "native", "native-manifest.json"), "{}\n");
			await fs.writeFile(path.join(packRoot, "native", "pi_natives.linux-x64-modern.node"), "native addon");

			const packed = Bun.spawnSync(["npm", "pack", "--dry-run", "--json"], {
				cwd: packRoot,
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(packed.exitCode).toBe(0);
			const [manifest] = JSON.parse(packed.stdout.toString()) as Array<{ files: Array<{ path: string }> }>;
			const files = manifest.files.map(file => file.path);
			expect(files).toContain("native/index.js");
			expect(files).toContain("native/index.d.ts");
			expect(files).toContain("native/native-manifest.json");
			expect(files.some(file => file.endsWith(".node"))).toBe(false);
		} finally {
			await fs.rm(packRoot, { recursive: true, force: true });
		}
	});

	it("does not misclassify a lower-than-latest dist-tag rejection as already published", () => {
		const output =
			'npm error Cannot implicitly apply the "latest" tag because previously published version 20.19.3 is higher than the new version 20.13.1. You must specify a tag using --tag.';
		expect(isAlreadyPublished(output, "20.13.1")).toBe(false);
	});

	it("recognizes only an exact existing-version conflict", () => {
		const output = "npm error EPUBLISHCONFLICT Cannot publish over previously published version 20.13.1.";
		expect(isAlreadyPublished(output, "20.13.1")).toBe(true);
		expect(isAlreadyPublished(output, "20.15.0")).toBe(false);
	});

	it("recognizes the exact version when npm reports it is still staged", () => {
		const output = 'npm error 409 Conflict - Cannot publish over previously staged version "21.11.1".';
		expect(isAlreadyPublished(output, "21.11.1")).toBe(true);
		expect(isAlreadyPublished(output, "21.11.0")).toBe(false);
	});

	it("adds an explicit non-latest dist-tag for backfills", () => {
		expect(npmPublishArgs()).toEqual(["npm", "publish", "--access", "public", "--provenance"]);
		expect(npmPublishArgs("backfill")).toEqual([
			"npm",
			"publish",
			"--access",
			"public",
			"--provenance",
			"--tag",
			"backfill",
		]);
	});

	it("rejects malformed or latest backfill tags", () => {
		expect(() => npmPublishArgs("latest")).toThrow(/latest/);
		expect(() => npmPublishArgs("bad tag")).toThrow(/dist-tag/);
	});

	it("does not begin a dependency wave before its predecessor settles", async () => {
		const started: string[] = [];
		const published = await publishInDependencyWaves(
			[[{ dir: "platform" }], [{ dir: "umbrella" }, { dir: "consumer" }]],
			async pkg => {
				started.push(pkg.dir);
				if (pkg.dir === "platform") await Bun.sleep(5);
				return { name: pkg.dir, version: "1.0.0" };
			},
		);
		expect(started).toEqual(["platform", "umbrella", "consumer"]);
		expect(published.map(pkg => pkg.name)).toEqual(["platform", "umbrella", "consumer"]);
	});

	it("requires an absolute isolated release-source root", () => {
		expect(resolveReleaseSourceRoot("/tmp/release-source")).toBe("/tmp/release-source");
		expect(() => resolveReleaseSourceRoot("release-source")).toThrow(/absolute/);
	});

	it("accepts only the exact registry version response", () => {
		expect(isExactRegistryVersion('"21.0.0"', "21.0.0")).toBe(true);
		expect(isExactRegistryVersion('"20.22.3"', "21.0.0")).toBe(false);
		expect(isExactRegistryVersion("not-json", "21.0.0")).toBe(false);
		expect(isExactRegistryVersion('{"version":"21.0.0"}', "21.0.0")).toBe(false);
	});

	it("skips publishing an exact version that is already visible", async () => {
		let publishes = 0;
		let visibilityChecks = 0;
		const attempt = await publishWithRetry("@f5-sales-demo/pi-utils", "21.43.3", {
			lookupExisting: async () => '"21.43.3"',
			publish: async () => {
				publishes++;
				return { exitCode: 1, output: "must not publish" };
			},
			waitForVisibility: async () => {
				visibilityChecks++;
			},
		});

		expect(attempt).toBe(0);
		expect(publishes).toBe(0);
		expect(visibilityChecks).toBe(0);
	});

	it("continues immediately after npm accepts a missing exact version", async () => {
		for (const existing of [null, '"21.43.2"']) {
			let publishes = 0;
			let visibilityChecks = 0;
			const attempt = await publishWithRetry("@f5-sales-demo/pi-utils", "21.43.3", {
				lookupExisting: async () => existing,
				publish: async () => {
					publishes++;
					return { exitCode: 0, output: "package accepted" };
				},
				waitForVisibility: async () => {
					visibilityChecks++;
				},
			});

			expect(attempt).toBe(1);
			expect(publishes).toBe(1);
			expect(visibilityChecks).toBe(0);
		}
	});

	it("waits for exact registry visibility before returning", async () => {
		const responses = [null, '"20.22.3"', '"21.0.0"'];
		const sleeps: number[] = [];
		const attempts = await waitForRegistryVisibility("@f5-sales-demo/pi-agent-core", "21.0.0", {
			lookup: async () => responses.shift() ?? null,
			sleep: async delayMs => {
				sleeps.push(delayMs);
			},
			initialDelayMs: 5,
			maxDelayMs: 10,
			maxAttempts: 3,
		});

		expect(attempts).toBe(3);
		expect(sleeps).toEqual([5, 10]);
	});

	it("allows registry visibility after the previous 20-attempt bound", async () => {
		let lookups = 0;
		const attempts = await waitForRegistryVisibility("@f5-sales-demo/pi-agent-core", "21.0.0", {
			lookup: async () => {
				lookups++;
				return lookups === 21 ? '"21.0.0"' : null;
			},
			sleep: async () => {},
		});

		expect(attempts).toBe(21);
	});

	it("identifies the exact package and version on registry timeout", async () => {
		expect(
			waitForRegistryVisibility("@f5-sales-demo/pi-agent-core", "21.0.0", {
				lookup: async () => null,
				sleep: async () => {},
				maxAttempts: 2,
			}),
		).rejects.toThrow("@f5-sales-demo/pi-agent-core@21.0.0");
	});

	it("keeps the extended registry visibility window finite", async () => {
		let lookups = 0;
		await expect(
			waitForRegistryVisibility("@f5-sales-demo/pi-agent-core", "21.0.0", {
				lookup: async () => {
					lookups++;
					return null;
				},
				sleep: async () => {},
			}),
		).rejects.toThrow("after 40 checks");
		expect(lookups).toBe(40);
	});

	it("retries an exact staged-version conflict until it is visible", async () => {
		let publishes = 0;
		let visibilityChecks = 0;
		const sleeps: number[] = [];
		const attempt = await publishWithRetry("@f5-sales-demo/pi-natives-linux-arm64-gnu", "21.11.1", {
			publish: async () => {
				publishes++;
				return { exitCode: 1, output: 'Cannot publish over previously staged version "21.11.1".' };
			},
			waitForVisibility: async () => {
				visibilityChecks++;
				if (visibilityChecks === 1) throw new Error("not visible");
			},
			sleep: async delayMs => {
				sleeps.push(delayMs);
			},
			initialDelayMs: 5,
			maxAttempts: 3,
		});

		expect(attempt).toBe(2);
		expect(publishes).toBe(2);
		expect(visibilityChecks).toBe(2);
		expect(sleeps).toEqual([5]);
	});

	it("bounds repeated publish failures", async () => {
		const sleeps: number[] = [];
		await expect(
			publishWithRetry("@f5-sales-demo/pi-utils", "21.11.1", {
				publish: async () => ({ exitCode: 1, output: "temporary registry failure" }),
				waitForVisibility: async () => {
					throw new Error("must not run");
				},
				sleep: async delayMs => {
					sleeps.push(delayMs);
				},
				initialDelayMs: 5,
				maxDelayMs: 10,
				maxAttempts: 3,
			}),
		).rejects.toThrow("after 3 attempts");
		expect(sleeps).toEqual([5, 10]);
	});

	it("waits for every accepted package at one final visibility barrier", async () => {
		const checked: string[] = [];
		await waitForPublishedPackages(
			[
				{ name: "@f5-sales-demo/pi-natives-linux-arm64-gnu", version: "21.11.1" },
				{ name: "@f5-sales-demo/pi-utils", version: "21.11.1" },
			],
			async (packageName, version) => {
				checked.push(`${packageName}@${version}`);
				return 1;
			},
		);

		expect(checked).toEqual(["@f5-sales-demo/pi-natives-linux-arm64-gnu@21.11.1", "@f5-sales-demo/pi-utils@21.11.1"]);
	});
});

describe("release npm backfill workflow contract", () => {
	it("uses token-authenticated provenance publishing with a selected Node and verified npm", async () => {
		const workflow = await fs.readFile(ciWorkflowPath, "utf8");
		const jobStart = workflow.indexOf("  publish-npm:");
		const jobEnd = workflow.indexOf("\n  verify-npm-install:", jobStart);
		expect(jobStart).toBeGreaterThan(-1);
		expect(jobEnd).toBeGreaterThan(jobStart);
		const publishJob = workflow.slice(jobStart, jobEnd);
		expect(publishJob).toContain("runs-on: ubuntu-22.04");
		expect(publishJob).toContain("timeout-minutes: 90");
		expect(publishJob).toContain("id-token: write");
		expect(publishJob).toContain("actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
		expect(publishJob).toContain("node-version: ${{ env.NODE_VERSION }}");
		expect(publishJob).toContain("bash scripts/ci-install-release-npm.sh");
		expect(publishJob).toContain("NPM_TOKEN");
		expect(publishJob).toContain("NODE_AUTH_TOKEN");
		expect(publishJob).toContain("_authToken");

		const backfillWorkflow = await fs.readFile(workflowPath, "utf8");
		expect(backfillWorkflow).toContain("runs-on: ubuntu-22.04");
		expect(backfillWorkflow).toContain("timeout-minutes: 90");
		expect(backfillWorkflow).toContain("id-token: write");
		expect(backfillWorkflow).toContain("actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
		expect(backfillWorkflow).toContain("node-version: ${{ env.NODE_VERSION }}");
		expect(backfillWorkflow).toContain("bash scripts/ci-install-release-npm.sh");
		expect(backfillWorkflow).toContain("NPM_TOKEN");
		expect(backfillWorkflow).toContain("NODE_AUTH_TOKEN");
		expect(backfillWorkflow).toContain("_authToken");

		const npmInstaller = await fs.readFile(npmInstallerPath, "utf8");
		const npmInstallerStat = await fs.stat(npmInstallerPath);
		expect(npmInstallerStat.mode & 0o111).not.toBe(0);
		expect(npmInstaller).toContain("set -euo pipefail");
		expect(npmInstaller).toContain("npm install --global npm@11.19.1");

		const runnerPolicy = JSON.parse(await fs.readFile(runnerPolicyPath, "utf8"));
		const xcshHosted = runnerPolicy.hosted_exceptions["f5-sales-demo/xcsh"];
		expect(xcshHosted[".github/workflows/ci.yml"]["publish-npm"].runs_on).toBe("ubuntu-22.04");
		expect(xcshHosted[".github/workflows/release-npm-backfill.yml"].backfill.runs_on).toBe("ubuntu-22.04");
	});

	it("binds a manual backfill to an immutable tag and original run", async () => {
		const workflow = await fs.readFile(workflowPath, "utf8");
		expect(workflow).toContain("workflow_dispatch:");
		expect(workflow).toContain("tag:");
		expect(workflow).toContain("source_run_id:");
		expect(workflow).toContain('event == "push"');
		expect(workflow).toContain("head_branch == $tag");
		expect(workflow).toContain("head_sha == $tag_sha");
		expect(workflow).toContain(".immutable == true");

		expect(workflow).toContain(
			'bash scripts/ci-qualify-release-source.sh "$REPOSITORY" "$SOURCE_RUN_ID" "$last_attempt"',
		);
		expect(workflow).toContain(".run_attempt");

		const sourceJobs = await fs.readFile(sourceJobsPath, "utf8");
		expect(sourceJobs).toContain('"check"');
		expect(sourceJobs).toContain('"test"');
		expect(sourceJobs).toContain('"Test installation methods"');
		expect(sourceJobs).toContain('startswith("Native build (")');
		expect(sourceJobs).toContain('.conclusion == "success"');
	});

	it("publishes from the isolated tag checkout without moving latest", async () => {
		const workflow = await fs.readFile(workflowPath, "utf8");
		expect(workflow).toContain("path: .release-source");
		expect(workflow).toContain("XCSH_RELEASE_SOURCE_ROOT:");
		expect(workflow).toContain("bun scripts/ci-release-publish.ts --tag backfill");
		expect(workflow).toContain("NPM_TOKEN");
		expect(workflow).toContain("dist-tags.latest");
		expect(workflow).toContain("LATEST_BEFORE");
		expect(workflow).toContain("@f5-sales-demo/xcsh@");
	});
});

describe("qualified prebuilt corpus publication", () => {
	it("retains all package preparation except mutable corpus generation", async () => {
		const { remainingPinnedPrepack } = await import("../../../../scripts/prepare-prebuilt-npm-index");
		expect(
			remainingPinnedPrepack(
				"bun prepare-a && bun prepare-b && bun scripts/generate-terraform-documentation-index.ts",
			),
		).toBe("bun prepare-a && bun prepare-b");
		expect(() => remainingPinnedPrepack("bun unknown")).toThrow();
	});
	it("verifies compressed and uncompressed bytes before staging and restores source", async () => {
		const { preparePrebuiltNpmIndex } = await import("../../../../scripts/prepare-prebuilt-npm-index");
		const { gzipSync } = await import("node:zlib");
		const { createHash } = await import("node:crypto");
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-pinned-index-"));
		try {
			const internal = path.join(dir, "packages/coding-agent/src/internal-urls");
			const generated = path.join(internal, ".documentation-generated/terraform");
			await fs.mkdir(generated, { recursive: true });
			await fs.mkdir(path.join(dir, "tools"));
			const bytes = Buffer.from("synthetic qualified index");
			const compressed = gzipSync(bytes);
			const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
			const pin = {
				provider_version: "v1.0.0",
				index: {
					sha256: hash(bytes),
					size_bytes: bytes.length,
					gzip_sha256: hash(compressed),
					gzip_size_bytes: compressed.length,
				},
			};
			await fs.writeFile(path.join(dir, "tools/terraform-documentation-release.json"), JSON.stringify(pin));
			const loader = path.join(internal, "terraform-documentation-assets.generated.ts");
			await fs.writeFile(loader, "original loader");
			const asset = path.join(generated, "terraform-documentation.sqlite.gz");
			await fs.writeFile(asset, compressed);
			const restore = preparePrebuiltNpmIndex(dir);
			expect(await fs.readFile(loader, "utf8")).toContain(hash(bytes));
			restore();
			expect(await fs.readFile(loader, "utf8")).toBe("original loader");
			const invalidPin = { ...pin, index: { ...pin.index, sha256: "0".repeat(64) } };
			await fs.writeFile(path.join(dir, "tools/terraform-documentation-release.json"), JSON.stringify(invalidPin));
			expect(() => preparePrebuiltNpmIndex(dir)).toThrow("SQLite");
			await fs.writeFile(path.join(dir, "tools/terraform-documentation-release.json"), JSON.stringify(pin));
			await fs.writeFile(asset, "tampered");
			expect(() => preparePrebuiltNpmIndex(dir)).toThrow();
			expect(await fs.readFile(loader, "utf8")).toBe("original loader");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

it("keeps the immutable tag's API snapshots during pinned publication", async () => {
	const { remainingPinnedPrepack } = await import("../../../../scripts/prepare-prebuilt-npm-index");
	const preparation =
		"bun scripts/generate-docs-index.ts && bun scripts/generate-api-spec-index.ts && bun scripts/generate-api-catalog-qmd-index.ts && bun scripts/generate-build-info.ts && bun scripts/generate-console-catalog.ts && bun scripts/generate-terraform-documentation-index.ts";
	expect(remainingPinnedPrepack(preparation)).toBe(
		"bun scripts/generate-docs-index.ts && bun scripts/generate-build-info.ts && bun scripts/generate-console-catalog.ts",
	);
});

it("writes exact newline-terminated npm auth records at publication and verification boundaries", async () => {
	const workflow = await fs.readFile(workflowPath, "utf8");
	const formats = [...workflow.matchAll(/^\s*printf '([^']+)' .*_authToken/gm)].map(match => match[1]!);
	expect(formats).toHaveLength(2);
	const record = "synthetic authentication record";
	for (const format of formats) {
		const child = Bun.spawnSync(["bash", "-c", 'printf "$1" "$2"', "_", format, record]);
		expect(child.exitCode).toBe(0);
		expect(child.stdout.toString()).toBe(`${record}\n`);
	}
});
