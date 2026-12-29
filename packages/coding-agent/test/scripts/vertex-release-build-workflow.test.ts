import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { parse } from "yaml";
import { readMacosSigningWorkflow, readNativeBuildWorkflow } from "../helpers/ci-workflows";

interface WorkflowStep {
	id?: string;
	name?: string;
	with?: Record<string, unknown>;
	env?: Record<string, string>;
	run?: string;
	"working-directory"?: string;
}

interface WorkflowJob {
	if?: string;
	environment?: string;
	permissions?: Record<string, string>;
	secrets?: Record<string, string>;
	steps?: WorkflowStep[];
}

interface WorkflowDocument {
	jobs?: Record<string, WorkflowJob>;
}

const workflowPath = path.resolve(import.meta.dir, "../../../../.github/workflows/ci.yml");
const expression = (secret: string): string => ["$", `{{ secrets.${secret} }}`].join("");

describe("Corporate Vertex release build credentials", () => {
	it("requires licensed defines in the release Bun compile", async () => {
		const compiler = await Bun.file(
			path.resolve(import.meta.dir, "../../../../scripts/ci-release-build-binaries.ts"),
		).text();
		expect(compiler).toMatch(/define:\s*\{[^}]*\.\.\.vertexBuildDefines\(Bun\.env, true\)/);
	});

	it("injects licensed credentials only into protected release binary build steps", async () => {
		const source = await Bun.file(workflowPath).text();
		const workflow = parse(source) as WorkflowDocument;
		const signing = parse(readMacosSigningWorkflow(source)) as WorkflowDocument;
		const secretNames = ["XCSH_VERTEX_OAUTH_CLIENT_ID", "XCSH_VERTEX_OAUTH_CLIENT_SECRET"];

		for (const secret of secretNames) {
			expect(workflow.jobs?.["build-sign-macos"]?.secrets?.[secret]).toBe(expression(secret));
		}
		for (const [document, protectedJobs] of [
			[workflow, ["build-release", "historical-qualification"]],
			[signing, ["sign-arm64", "sign-intel"]],
		] as const) {
			const protectedBuilds = new Set<WorkflowStep>();
			for (const name of protectedJobs) {
				const job = document.jobs?.[name];
				expect(job?.environment, name).toBe("release");
				const build = job?.steps?.find(step => step.run?.includes("ci-release-build-binaries.ts"));
				if (!build) throw new Error(`Release binary build step missing from ${name}`);
				for (const secret of secretNames) expect(build.env?.[secret], name).toBe(expression(secret));
				protectedBuilds.add(build);
			}
			for (const [name, job] of Object.entries(document.jobs ?? {})) {
				for (const step of job.steps ?? []) {
					if (protectedBuilds.has(step)) continue;
					for (const secret of secretNames) expect(step.env?.[secret], `${name}: ${step.name}`).toBeUndefined();
				}
			}
		}
	});
});

it("limits historical credentials to a main-only dispatch that verifies the immutable source", async () => {
	const workflow = parse(await Bun.file(workflowPath).text()) as WorkflowDocument;
	const job = workflow.jobs?.["historical-qualification"];
	expect(job?.if).toBe(
		"github.repository == 'f5-sales-demo/xcsh' && github.ref == 'refs/heads/main' && " +
			"github.event_name == 'workflow_dispatch' && " +
			"(inputs.historical_release_tag != '' || inputs.historical_source_run_id != '')",
	);
	expect(job?.permissions).toEqual({ actions: "read", contents: "read" });

	const steps = job?.steps ?? [];
	const bind = steps.find(step => step.id === "source");
	const checkout = steps.find(step => step.name === "Check out immutable release source");
	const verify = steps.find(step => step.name === "Verify checkout and version");
	const build = steps.find(step => step.run?.includes("ci-release-build-binaries.ts"));
	if (!bind || !checkout || !verify || !build) throw new Error("Historical source verification steps are missing");
	expect(bind.run).toContain('ci-historical-release-qualification.sh source "$TAG" "$SOURCE_RUN_ID"');
	const sourceSha = ["$", "{{ steps.source.outputs.sha }}"].join("");
	expect(checkout.with).toMatchObject({
		ref: sourceSha,
		path: ".release-source",
		"persist-credentials": false,
	});
	expect(verify.run).toContain('test "$(git rev-parse \'HEAD^{commit}\')" = "$SOURCE_SHA"');
	expect(verify.env?.SOURCE_SHA).toBe(sourceSha);
	expect(build["working-directory"]).toBe(".release-source");
	expect(build.run).toContain("--platform linux,win32");
	expect(steps.indexOf(bind)).toBeLessThan(steps.indexOf(checkout));
	expect(steps.indexOf(checkout)).toBeLessThan(steps.indexOf(verify));
	expect(steps.indexOf(verify)).toBeLessThan(steps.indexOf(build));
});

it("qualifies the historical binary against its independently pinned conversation verifier", async () => {
	const workflow = parse(await Bun.file(workflowPath).text()) as WorkflowDocument;
	const steps = workflow.jobs?.["historical-qualification"]?.steps ?? [];
	const bind = steps.find(step => step.id === "source");
	const checkout = steps.find(step => step.name === "Check out the approved conversation verifier");
	const qualify = steps.find(step => step.name === "Qualify compiled Linux conversations");
	const receipt = steps.find(step => step.name === "Bind the qualified artifact to the exact tag and run attempt");
	if (!bind || !checkout || !qualify || !receipt) throw new Error("Historical verifier steps are missing");

	const verifierSha = ["$", "{{ steps.source.outputs.conversation_verifier_sha }}"].join("");
	expect(bind.run).toContain('ci-historical-release-qualification.sh conversation-verifier "$TAG" "$sha"');
	expect(checkout.with).toMatchObject({
		ref: verifierSha,
		path: ".conversation-verifier",
		"persist-credentials": false,
	});
	expect(qualify.env?.CONVERSATION_VERIFIER_SHA).toBe(verifierSha);
	expect(qualify["working-directory"]).toBe(".release-source");
	expect(qualify.run).toContain("rev-parse 'HEAD^{commit}'");
	expect(qualify.run).toContain('--executable "$PWD/packages/coding-agent/binaries/xcsh-linux-x64"');
	expect(qualify.run).toContain("--conversation-matrix");
	expect(receipt.env?.CONVERSATION_VERIFIER_SHA).toBe(verifierSha);
	expect(steps.indexOf(checkout)).toBeLessThan(steps.indexOf(qualify));
	expect(steps.indexOf(qualify)).toBeLessThan(steps.indexOf(receipt));
});

it("full native qualification builds licensed candidate binaries without publishing", async () => {
	const workflow = await Bun.file(workflowPath).text();
	for (const name of ["build-release", "build-sign-macos"]) {
		const job = workflow.split(`  ${name}:`)[1]!.split(/\n {2}[a-z][a-z0-9-]*:/)[0]!;
		expect(job).toContain("github.event_name == 'workflow_dispatch' && inputs.full_native_matrix");
	}
	for (const name of ["create-release", "publish-npm"]) {
		const job = workflow.split(`  ${name}:`)[1]!.split(/\n {2}[a-z][a-z0-9-]*:/)[0]!;
		expect(job).not.toContain("inputs.full_native_matrix");
	}
});

it("native sandbox tests reset optional Terraform loader before importing the source CLI", async () => {
	const source = await Bun.file(workflowPath).text();
	const workflow = parse(source) as WorkflowDocument;
	const native = parse(readNativeBuildWorkflow(source)) as WorkflowDocument;
	for (const job of [workflow.jobs?.["native-linux-x64-baseline"], native.jobs?.build]) {
		const steps = job?.steps ?? [];
		const reset = steps.findIndex(s => s.run?.includes("generate-terraform-documentation-index --reset"));
		const sandbox = steps.findIndex(s => s.run?.includes("sandbox-check.test.ts"));
		expect(reset).toBeGreaterThanOrEqual(0);
		expect(reset).toBeLessThan(sandbox);
	}
});

it("native-dependent source shard resets optional loader before CLI imports", async () => {
	const workflow = parse(await Bun.file(workflowPath).text()) as WorkflowDocument;
	const steps = workflow.jobs?.["test-typescript-native"]?.steps ?? [];
	const reset = steps.findIndex(s => s.run?.includes("generate-terraform-documentation-index --reset"));
	const test = steps.findIndex(s => s.run?.includes("--shard=native-dependent"));
	expect(reset).toBeGreaterThanOrEqual(0);
	expect(reset).toBeLessThan(test);
});

it("candidate Mac provenance uses the package version for branch dispatches", async () => {
	const workflow = await Bun.file(workflowPath).text();
	const signing = parse(readMacosSigningWorkflow(workflow)) as WorkflowDocument;
	for (const name of ["sign-arm64", "sign-intel"]) {
		const provenance = signing.jobs?.[name]?.steps?.find(
			step => step.name === "Capture immutable macOS payload provenance",
		);
		expect(provenance?.run, name).toContain("GITHUB_REF_TYPE");
		expect(provenance?.run, name).toContain("packages/coding-agent/package.json");
	}
});
