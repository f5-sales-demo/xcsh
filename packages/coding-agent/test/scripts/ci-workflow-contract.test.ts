import { expect, test } from "bun:test";
import * as path from "node:path";
import { parse } from "yaml";
import { readMacosSigningWorkflow, readNativeBuildWorkflow } from "../helpers/ci-workflows";

interface WorkflowJob {
	name?: unknown;
	if?: string;
	uses?: string;
	with?: { intel_on_imac?: boolean | string; release_arch?: string };
	strategy?: { matrix?: { os?: string[]; arch?: string[] } };
}

interface WorkflowDocument {
	jobs?: Record<string, WorkflowJob>;
}

const CI_WORKFLOW = path.resolve(import.meta.dir, "../../../../.github/workflows/ci.yml");
const RUST_SETUP_ACTION = path.resolve(import.meta.dir, "../../../../.github/actions/setup-rust/action.yml");

test("protected CI jobs expose the exact required check-run names", async () => {
	const workflow = parse(await Bun.file(CI_WORKFLOW).text()) as WorkflowDocument;

	expect(workflow.jobs?.check?.name).toBe("check");
	expect(workflow.jobs?.test?.name).toBe("test");
});

test("CI installs cross targets into the repository-selected Rust toolchain", async () => {
	const ciWorkflow = await Bun.file(CI_WORKFLOW).text();
	const nativeWorkflow = readNativeBuildWorkflow(ciWorkflow);
	const setupAction = await Bun.file(RUST_SETUP_ACTION).text();

	for (const source of [ciWorkflow, nativeWorkflow]) {
		expect(source).not.toMatch(/nightly-\d{4}-\d{2}-\d{2}/);
		expect(source.match(/uses: \$\/\.github\/actions\/setup-rust/g)).toHaveLength(1);
		expect(source).toContain("run: bash scripts/verify-self-hosted-tools.sh full");
	}
	expect(ciWorkflow).toMatch(/target: \$\{\{ matrix\.target \|\| '' \}\}/);
	expect(nativeWorkflow).toMatch(/target: \$\{\{ inputs\.target \}\}/);
	expect(setupAction).toContain("Shared Rust selection is required");
	expect(setupAction).toContain('rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --no-self-update');
	expect(setupAction).toContain('rustup target add "$TARGET_TO_ADD" --toolchain "$RUSTUP_TOOLCHAIN"');
	expect(setupAction).not.toContain("rustup toolchain install --profile minimal --no-self-update");
});

test("macOS release signing uses the protected iMac qualification route", async () => {
	const source = await Bun.file(CI_WORKFLOW).text();
	const workflow = parse(source) as WorkflowDocument;
	expect(workflow.jobs?.["image-runtime"]?.strategy?.matrix?.os).toContain("xcode-27");
	const signingJob = workflow.jobs?.["build-sign-macos"];
	expect(signingJob?.strategy?.matrix?.arch).toEqual(["x64", "arm64"]);
	expect(signingJob?.with?.intel_on_imac).toBe("$" + "{{ vars.XCSH_IMAC_INTEL_SIGNING == 'true' }}");
	const rehearsal = workflow.jobs?.["qualify-intel-signing"];
	expect(rehearsal?.uses).toBe(signingJob?.uses);
	expect(rehearsal?.if).toContain("github.event_name == 'workflow_dispatch'");
	expect(rehearsal?.if).toContain("github.ref == 'refs/heads/main' && inputs.qualify_intel_signing");
	expect(rehearsal?.with).toMatchObject({ release_arch: "x64", intel_on_imac: true });
	const signing = readMacosSigningWorkflow(source);
	expect(signing).toContain("group: xcsh-imac-release");
	const native = readNativeBuildWorkflow(source);
	expect(native).toContain("Verify native Apple runner architecture");
	expect(native).toContain("arm64:arm64|x64:x86_64");
});

test("macOS signing restores source-bound documentation before bootstrap", async () => {
	const file = path.resolve(path.dirname(CI_WORKFLOW), "macos-release-signing.yml");
	const source = await Bun.file(file).text();
	const identity = source.indexOf("name: Verify source and canonical artifact identity");
	const general = source.indexOf("name: Download canonical documentation index");
	const terraform = source.indexOf("name: Download canonical Terraform documentation index");
	const bootstrap = source.indexOf("name: Install dependencies");
	expect(identity).toBeGreaterThanOrEqual(0);
	expect(general).toBeGreaterThan(identity);
	expect(terraform).toBeGreaterThan(general);
	expect(bootstrap).toBeGreaterThan(terraform);
	const downloads = source.slice(general, source.indexOf("\n      - name:", terraform));
	expect(downloads.match(/run-id: \$\{\{ inputs\.macos_recovery_run_id \|\| github\.run_id \}\}/g)).toHaveLength(2);
	expect(downloads.match(/-\$\{\{ env\.SOURCE_SHA \}\}/g)).toHaveLength(2);
});

test("release Linux routing delegates only to the matching automatic tag run", async () => {
	const source = await Bun.file(CI_WORKFLOW).text();
	const workflow = Bun.YAML.parse(source) as {
		jobs: Record<string, { if: string; needs: string[]; steps: { with: { script: string } }[] }>;
	};
	const route = workflow.jobs["release-linux-route"];
	expect(route.if).toContain("github.ref == 'refs/heads/main'");
	for (const job of ["image-runtime", "prepare-documentation-index", "test-rust"]) {
		expect(workflow.jobs[job].needs).toContain("release-linux-route");
	}

	const sha = "1".repeat(40);
	const tag = "v26.21.0";
	const repo = { owner: "f5-sales-demo", repo: "xcsh" };
	const matchingRun = {
		id: 500,
		path: ".github/workflows/ci.yml",
		head_branch: tag,
		head_sha: sha,
		event: "push",
		head_repository: { full_name: "f5-sales-demo/xcsh" },
		status: "in_progress",
		conclusion: null as string | null,
	};
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
	const check = new AsyncFunction("github", "context", "core", "Date", "setTimeout", route.steps[0].with.script);
	const cases = [
		{ name: "push run", runs: [matchingRun], expected: true },
		{
			name: "successful run",
			runs: [{ ...matchingRun, status: "completed", conclusion: "success" }],
			expected: true,
		},
		{ name: "absent run", runs: [] },
		{ name: "wrong revision", runs: [{ ...matchingRun, head_sha: "2".repeat(40) }] },
		{ name: "wrong tag", runs: [{ ...matchingRun, head_branch: "v26.20.0" }] },
		{ name: "wrong workflow", runs: [{ ...matchingRun, path: ".github/workflows/container.yml" }] },
		{ name: "dispatch", runs: [{ ...matchingRun, event: "workflow_dispatch" }] },
		{ name: "failed run", runs: [{ ...matchingRun, status: "completed", conclusion: "failure" }] },
		{ name: "cancelled run", runs: [{ ...matchingRun, status: "completed", conclusion: "cancelled" }] },
		{ name: "wrong package version", runs: [matchingRun], packageVersion: "26.20.0" },
		{ name: "wrong tag target", runs: [matchingRun], target: "2".repeat(40) },
		{ name: "inexact subject", runs: [matchingRun], message: "chore: bump version to v26.21.0 draft" },
	];
	for (const scenario of cases) {
		let now = 0;
		let delegated = false;
		const github = {
			rest: {
				repos: {
					getContent: async () => ({
						data: {
							encoding: "base64",
							content: Buffer.from(
								JSON.stringify({ version: scenario.packageVersion ?? tag.slice(1) }),
							).toString("base64"),
						},
					}),
				},
				git: {
					getRef: async () => ({
						data: { ref: "refs/tags/" + tag, object: { type: "commit", sha: scenario.target ?? sha } },
					}),
				},
				actions: { listWorkflowRuns: async () => ({ data: { workflow_runs: scenario.runs } }) },
			},
		};
		await check(
			github,
			{
				sha,
				repo,
				payload: {
					head_commit: {
						id: sha,
						message: scenario.message ?? "chore: bump version to v26.21.0 (#6136)\n\nCloses #1",
					},
				},
			},
			{
				info() {},
				warning() {},
				setOutput(name: string, value: string) {
					delegated = name === "delegate" && value === "true";
				},
			},
			{ now: () => now },
			(resolve: () => void, delay: number) => {
				now += delay;
				resolve();
			},
		);
		expect(delegated, scenario.name).toBe(scenario.expected ?? false);
		if (scenario.name === "absent run") expect(now).toBe(240_000);
	}
});
