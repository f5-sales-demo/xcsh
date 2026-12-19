import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

const INSTALL_SMOKE = path.resolve(import.meta.dir, "../../../../scripts/install-tests/run-ci.sh");

test("install smoke uses the Actions workspace temp directory when available", async () => {
	const script = await Bun.file(INSTALL_SMOKE).text();

	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell interpolation contract
	expect(script).toContain('RUNNER_TEMP_ROOT="${RUNNER_TEMP%/}/xcsh-install-tests"');
	expect(script).toContain('mkdir -p "$RUNNER_TEMP_ROOT"');
	expect(script).toContain('export TMPDIR="$RUNNER_TEMP_ROOT"');
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell interpolation contract
	expect(script).toContain('WORK_DIR="$(mktemp -d "${TMPDIR%/}/xcsh-install-tests.XXXXXX")"');
});

test("tarball smoke seeds an isolated cache with the unpublished candidate binary", async () => {
	const script = await Bun.file(INSTALL_SMOKE).text();

	expect(script).toContain("candidate_version=$(node -p \"require('./packages/coding-agent/package.json').version\")");
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell interpolation contract
	expect(script).toContain('candidate_cache_dir="$candidate_cache/v${candidate_version}/${candidate_runtime}"');
	expect(script).toContain('cp "$BINARY_DIR/xcsh" "$candidate_cache_dir/$candidate_asset"');
	expect(script).toContain('XCSH_RELEASE_CACHE_DIR="$candidate_cache" smoke_cli ./node_modules/.bin/xcsh');
	expect(script).toContain("post-publish npm");
});

test("CI requires separate fresh-source and verified-binary paths for the installation status", async () => {
	const workflow = await Bun.file(path.resolve(import.meta.dir, "../../../../.github/workflows/ci.yml")).text();
	const jobs = (Bun.YAML.parse(workflow) as { jobs: Record<string, { needs: string[]; steps: unknown[] }> }).jobs;
	const source = jobs["install-source"];
	const binary = jobs["install-binary-tarball"];
	expect(source.needs).not.toContain("assemble-native-linux-x64");
	expect(JSON.stringify(source.steps)).toContain("ci:test:install-methods --source-only");
	expect(binary.needs).toContain("assemble-native-linux-x64");
	expect(JSON.stringify(binary.steps)).toContain("pi-natives-linux-x64-baseline-modern");
	expect(JSON.stringify(binary.steps)).toContain("ci:test:install-methods --verified-native");
	const aggregate = jobs.install_methods;
	expect(aggregate.needs).toContain("install-source");
	expect(aggregate.needs).toContain("install-binary-tarball");
	expect(JSON.stringify(aggregate.steps)).toContain('test \\"$SOURCE_RESULT\\" = success');
	expect(JSON.stringify(aggregate.steps)).toContain('test \\"$BINARY_TARBALL_RESULT\\" = success');
});

test("verified install smoke rejects a mismatched source SHA before any build", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "xcsh-install-native-contract-"));
	try {
		const scripts = path.join(root, "scripts");
		const manifest = path.join(root, "packages/natives/native/native-manifest.json");
		await mkdir(path.join(scripts, "install-tests"), { recursive: true });
		await mkdir(path.dirname(manifest), { recursive: true });
		const driver = path.join(scripts, "install-tests/run-ci.sh");
		await copyFile(INSTALL_SMOKE, driver);
		await copyFile(
			path.resolve(path.dirname(INSTALL_SMOKE), "../ci-native-manifest.ts"),
			path.join(scripts, "ci-native-manifest.ts"),
		);
		await writeFile(manifest, JSON.stringify({ schema_version: 1, source_sha: "a".repeat(40), files: [] }));

		const run = Bun.spawn(["bash", driver, "--verified-native"], {
			env: {
				...process.env,
				RUNNER_TEMP: root,
				GITHUB_SHA: "b".repeat(40),
				PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([run.exited, run.stdout.text(), run.stderr.text()]);
		expect(code).not.toBe(0);
		expect(stderr).toContain("native manifest source SHA");
		expect(stdout).not.toContain("Binary install smoke");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
