import { expect, test } from "bun:test";
import * as path from "node:path";
import { parse } from "yaml";
import { readMacosSigningWorkflow } from "../helpers/macos-signing-workflow";

interface WorkflowJob {
	name?: unknown;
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
	const setupAction = await Bun.file(RUST_SETUP_ACTION).text();

	expect(ciWorkflow).not.toMatch(/nightly-\d{4}-\d{2}-\d{2}/);
	expect(ciWorkflow).toContain("uses: $/.github/actions/setup-rust");

	expect(ciWorkflow.match(/uses: \$\/\.github\/actions\/setup-rust/g)).toHaveLength(2);
	expect(ciWorkflow).toContain("run: bash scripts/verify-self-hosted-tools.sh full");
	expect(ciWorkflow).toContain(`target: \${{ matrix.target }}`);
	expect(setupAction).toContain("Shared Rust selection is required");
	expect(setupAction).toContain('rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --no-self-update');
	expect(setupAction).toContain('rustup target add "$TARGET_TO_ADD" --toolchain "$RUSTUP_TOOLCHAIN"');
	expect(setupAction).not.toContain("rustup toolchain install --profile minimal --no-self-update");
});

test("current macOS ARM qualification and signing use the explicit supported route", async () => {
	const source = await Bun.file(CI_WORKFLOW).text();
	const workflow = parse(source) as WorkflowDocument;
	expect(workflow.jobs?.["image-runtime"]?.strategy?.matrix?.os).toContain("xcode-27");
	expect(workflow.jobs?.["build-sign-macos"]?.strategy?.matrix?.arch).toEqual(["x64", "arm64"]);
	const signing = readMacosSigningWorkflow(source);
	expect(signing).toContain("group: xcsh-imac-release");
	expect(signing).toContain("runs-on: macos-26-intel");
	expect(source).toContain("Verify native Apple runner architecture");
	expect(source).toContain("arm64:arm64|x64:x86_64");
});
