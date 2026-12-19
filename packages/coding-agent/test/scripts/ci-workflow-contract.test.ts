import { expect, test } from "bun:test";
import * as path from "node:path";
import { parse } from "yaml";
import { readMacosSigningWorkflow, readNativeBuildWorkflow } from "../helpers/ci-workflows";

interface WorkflowStep {
	id?: string;
	name?: string;
	if?: string;
	run?: string;
	"continue-on-error"?: boolean;
}

interface WorkflowJob {
	steps?: WorkflowStep[];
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
		expect(source).toContain("run: bash scripts/verify-self-hosted-tools.sh full");
	}
	expect(nativeWorkflow.match(/uses: \$\/\.github\/actions\/setup-rust/g)).toHaveLength(1);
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

test("the documentation producer verifies exact cache restores and regenerates rejected entries", async () => {
	const source = await Bun.file(CI_WORKFLOW).text();
	const job = source.split("  prepare-documentation-index:\n")[1].split("  build-release:\n")[0];
	expect(job).toContain("steps.restore-index-cache.outputs.cache-hit == 'true'");
	expect(job).not.toContain("restore-keys:");
	const discarded = job.indexOf("name: Discard unverified cache contents");
	const fallback = job.indexOf("name: Generate canonical documentation indexes");
	const staged = job.indexOf("name: Stage and verify generated indexes");
	const uploaded = job.indexOf("name: Upload canonical documentation index");
	const saved = job.indexOf("name: Save verified documentation indexes");
	expect(discarded).toBeGreaterThan(0);
	expect(fallback).toBeGreaterThan(discarded);
	expect(staged).toBeGreaterThan(fallback);
	expect(uploaded).toBeGreaterThan(staged);
	expect(saved).toBeGreaterThan(uploaded);
	expect(job.slice(saved)).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
});

test("a protected-main documentation reuse miss enables the pinned cache on every event", async () => {
	const workflow = parse(await Bun.file(CI_WORKFLOW).text()) as WorkflowDocument;
	const steps = workflow.jobs?.["prepare-documentation-index"]?.steps ?? [];
	const byId = (id: string) => steps.find(step => step.id === id);
	expect(steps.indexOf(byId("reuse-indexes")!)).toBeLessThan(steps.indexOf(byId("index-cache-key")!));
	expect(byId("index-cache-key")?.if).toBe("steps.reuse-indexes.outputs.reused != 'true'");
	expect(byId("restore-index-cache")?.if).toBe("steps.index-cache-key.outputs.key != ''");
	expect(byId("verify-index-cache")?.if).toBe(
		"steps.restore-index-cache.outcome == 'success' && steps.restore-index-cache.outputs.cache-hit == 'true'",
	);
	expect(steps.find(step => step.name === "Generate canonical documentation indexes")?.if).toBe(
		"steps.reuse-indexes.outputs.reused != 'true' && steps.verify-index-cache.outcome != 'success'",
	);
});

test("toolchain selection uploads on the first attempt and requires the artifact on retries", async () => {
	const file = path.resolve(path.dirname(CI_WORKFLOW), "../actions/select-toolchains/action.yml");
	const action = parse(await Bun.file(file).text()) as { runs: { steps: WorkflowStep[] } };
	const restore = action.runs.steps.find(step => step.name === "Reuse this run's selection on a retry");
	const resolve = action.runs.steps.find(step => step.id === "selection");
	const upload = action.runs.steps.find(step => step.name === "Publish the immutable run selection");
	expect(restore?.if).toBe("github.run_attempt != '1'");
	expect(restore?.["continue-on-error"]).toBeUndefined();
	expect(resolve?.run).toContain("--require-existing");
	expect(upload?.if).toBe("github.run_attempt == '1'");
});
