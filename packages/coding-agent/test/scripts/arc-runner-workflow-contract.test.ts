import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { parse } from "yaml";

interface WorkflowStep {
	run?: unknown;
	uses?: unknown;
	with?: { ref?: unknown; path?: unknown };
}

interface WorkflowJob {
	if?: unknown;
	"runs-on"?: unknown;
	needs?: unknown;
	steps?: WorkflowStep[];
}

interface WorkflowDocument {
	jobs?: Record<string, WorkflowJob>;
	permissions?: unknown;
}

interface LoadedWorkflow {
	document: WorkflowDocument;
	path: string;
	source: string;
}

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../../../..");
const WORKFLOW_ROOT = path.join(REPOSITORY_ROOT, ".github/workflows");
const WORKFLOW_DIRECTORIES = [
	WORKFLOW_ROOT,
	path.join(REPOSITORY_ROOT, ".github/workflows-disabled"),
	path.join(REPOSITORY_ROOT, ".github/disabled-workflows"),
];
const CACHE_SMOKE_WORKFLOW = path.join(WORKFLOW_ROOT, "self-hosted-runner-cache-smoke.yml");
const COMPATIBILITY_WORKFLOW = path.join(WORKFLOW_ROOT, "arc-compatibility.yml");

async function collectYamlFiles(directory: string): Promise<string[]> {
	if (!existsSync(directory)) return [];

	const files: string[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const candidate = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await collectYamlFiles(candidate)));
		} else if (/\.ya?ml$/.test(entry.name)) {
			files.push(candidate);
		}
	}
	return files.sort();
}

async function loadWorkflowInventory(): Promise<LoadedWorkflow[]> {
	const paths = (await Promise.all(WORKFLOW_DIRECTORIES.map(collectYamlFiles))).flat().sort();
	return await Promise.all(
		paths.map(async workflowPath => {
			const source = await Bun.file(workflowPath).text();
			return {
				document: parse(source) as WorkflowDocument,
				path: path.relative(REPOSITORY_ROOT, workflowPath),
				source,
			};
		}),
	);
}

function embeddedMatrixRows(source: string): Array<Record<string, unknown>> {
	const rows: Array<Record<string, unknown>> = [];
	for (const match of source.matchAll(/fromJSON\('(\[[\s\S]*?\])'\)/g)) {
		const parsed = JSON.parse(match[1] ?? "null");
		if (!Array.isArray(parsed)) throw new Error("fromJSON workflow matrix must be an array");
		for (const value of parsed) {
			if (typeof value !== "object" || value === null || Array.isArray(value)) {
				throw new Error("fromJSON workflow matrix row must be an object");
			}
			rows.push(value as Record<string, unknown>);
		}
	}
	return rows;
}

function jobUsesDocker(job: WorkflowJob): boolean {
	return (
		job.steps?.some(step => {
			if (typeof step.uses === "string" && step.uses.startsWith("docker/")) return true;
			if (typeof step.run !== "string") return false;
			return (
				/^\s*docker(?:\s|$)/m.test(step.run) || /scripts\/(?:tdd-docker|ci-verify-npm-debian)\.sh/.test(step.run)
			);
		}) ?? false
	);
}

test("workflow inventories reject retired labels and scope the iMac MDM runner", async () => {
	const workflows = await loadWorkflowInventory();
	const retiredRoutes = [
		["self-hosted", "Linux", "X64", "xcsh", "ubuntu-24.04"],
		["self-hosted", "Linux", "X64", "xcsh", "container-build"],
	];
	const candidateRoutes = new Set(["xcsh-compute-16-vcpu-candidate", "xcsh-compute-32-vcpu-density-candidate"]);
	const observedRoutes = new Set<string>();

	expect(workflows.length).toBeGreaterThan(0);
	for (const workflow of workflows) {
		for (const [jobId, job] of Object.entries(workflow.document.jobs ?? {})) {
			const route = job["runs-on"];
			if (typeof route === "string" && route.startsWith("xcsh-")) {
				observedRoutes.add(route);
				if (candidateRoutes.has(route)) {
					expect(workflow.path).toBe(".github/workflows/compute-benchmark.yml");
				}
				if (route === "xcsh-imac-arm64") {
					expect(job.if).toContain("github.repository == 'f5-sales-demo/xcsh'");
					if (workflow.path === ".github/workflows/ci.yml") {
						expect(jobId).toBe("verify-macos-pkg");
						expect(job.if).toContain("github.event_name == 'push'");
						expect(job.if).toContain("startsWith(github.ref, 'refs/tags/v')");
					} else {
						expect(workflow.path).toBe(".github/workflows/mdm-package-qualification.yml");
						expect(jobId).toBe("verify-arm64-package");
						expect(job.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
					}
				}
				if (route === "xcsh-container-build-arm64") {
					expect(workflow.path).toBe(".github/workflows/container.yml");
					expect(["container-build-arm64", "publish-ghcr-arm64"]).toContain(jobId);
				}
			}
			for (const retiredRoute of retiredRoutes) expect(route, workflow.path).not.toEqual(retiredRoute);
		}
		for (const row of embeddedMatrixRows(workflow.source)) {
			const route = row.runner;
			if (typeof route === "string" && route.startsWith("xcsh-")) observedRoutes.add(route);
			if (route === "xcsh-imac-arm64") {
				expect(workflow.path).toBe(".github/workflows/mdm-package-qualification.yml");
			}
			for (const retiredRoute of retiredRoutes) expect(route, workflow.path).not.toEqual(retiredRoute);
			if (row.os === "ubuntu-24.04" && typeof route === "string") {
				expect(["xcsh-socketless", "xcsh-compute"], workflow.path).toContain(route);
			}
		}
	}

	expect(observedRoutes).toEqual(
		new Set([
			"xcsh-compute",
			"xcsh-container-build",
			"xcsh-container-build-arm64",
			"xcsh-imac-arm64",
			"xcsh-socketless",
		]),
	);
});

test("compute qualification is manual, frozen-source, and derives bounded numeric file workers", async () => {
	const source = await Bun.file(path.join(WORKFLOW_ROOT, "compute-benchmark.yml")).text();
	const actionSource = await Bun.file(
		path.join(REPOSITORY_ROOT, ".github/actions/runner-optimization-profile/action.yml"),
	).text();
	const profilerSource = await Bun.file(path.join(REPOSITORY_ROOT, "scripts/runner-optimization-profile.sh")).text();
	const runnerSource = await Bun.file(path.join(REPOSITORY_ROOT, "scripts/run-ts-tests.ts")).text();

	expect(source).toContain("workflow_dispatch:");
	for (const input of ["source_sha:", "experiment:", "cache_state:", "file_workers:", "pair_id:", "burst_slots:"]) {
		expect(source).toContain(input);
	}
	expect(source).toContain('[[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ ]]');
	const qualification = parse(source) as WorkflowDocument;
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
	const frozenRef = "${{ inputs.source_sha }}";
	for (const name of [
		"workload",
		"dag-control",
		"dag-candidate-native",
		"dag-candidate-rust",
		"dag-candidate-typescript",
	]) {
		const checkouts = qualification.jobs?.[name]?.steps?.filter(
			step => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@"),
		);
		expect(
			checkouts?.map(step => step.with?.ref),
			name,
		).toEqual([frozenRef, frozenRef]);
		expect(
			checkouts?.map(step => step.with?.path),
			name,
		).toEqual([undefined, ".qualification-harness"]);
	}
	expect(source).toContain("xcsh-compute-16-vcpu-candidate");
	expect(source).toContain("xcsh-compute-32-vcpu-density-candidate");
	expect(source).not.toContain("xcsh-compute-f32-candidate");
	expect(source).toContain("dkr\\.ecr\\.us-east-1\\.amazonaws\\.com");
	expect(source).not.toContain("xcsh-compute-bun-candidate");
	expect(source).not.toContain("pull_request:");
	expect(source).not.toContain("types: [labeled]");
	expect(source).toContain("d16-parallel|f32-parallel)");
	expect(source).not.toContain("f32-burst)");
	expect(source).toContain('[[ "$FILE_WORKERS" =~ ^([1-9]|[12][0-9]|3[0-9]|40)$ ]]');
	expect(profilerSource).toContain("((file_workers > 40))");
	expect(source).not.toContain("d16-parallel-2");
	expect(runnerSource).toContain('throw new Error("--concurrent is not supported');
	expect(runnerSource).not.toContain('flags.push("--concurrent")');
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal TypeScript source
	expect(runnerSource).toContain("flags.push(`--parallel=${fileWorkers}`)");
	expect(actionSource).toContain("EXPECTED_IMAGE_DIGEST");
	expect(source).toContain("'{include:[{\"sample\":$pair}]}'");
	expect(source).toContain('[[ "$max_parallel" =~ ^[46]$ ]]');
	expect(source).toContain('--argjson slots "$max_parallel"');
	expect(source).toContain("'{include:[range(1; $slots + 1) | {sample:($pair + \"-slot-\" + tostring)}]}'");
});

test("DAG qualification holds image and hardware constant while measuring the real dependency graph", async () => {
	const source = await Bun.file(path.join(WORKFLOW_ROOT, "compute-benchmark.yml")).text();
	const workflow = parse(source) as WorkflowDocument;

	expect(source).toContain("image-candidate|d16-serial|d16-parallel|d16-hardware|dag-control|dag-candidate");
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
	expect(workflow.jobs?.["dag-control"]?.["runs-on"]).toBe("${{ needs.prepare.outputs.runner_label }}");
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
	expect(workflow.jobs?.["dag-candidate-native"]?.["runs-on"]).toBe("${{ needs.prepare.outputs.runner_label }}");
	expect(workflow.jobs?.["dag-candidate-rust"]?.needs).toEqual(["toolchains", "prepare"]);
	expect(workflow.jobs?.["dag-candidate-typescript"]?.needs).toEqual([
		"toolchains",
		"prepare",
		"dag-candidate-native",
	]);
	expect(workflow.jobs?.["dag-candidate-test"]?.needs).toEqual(["dag-candidate-typescript", "dag-candidate-rust"]);
	expect(source).toContain("ci-native-manifest.ts verify");
	expect(source).toContain("collect-dag-profile.ts");
});

test("CI reuses source-bound Linux natives and aggregates independent TypeScript and Rust tests", async () => {
	const source = await Bun.file(path.join(WORKFLOW_ROOT, "ci.yml")).text();
	const workflow = parse(source) as WorkflowDocument;

	expect(workflow.jobs?.["test-typescript-independent"]?.needs).toEqual(["toolchains", "prepare-documentation-index"]);
	expect(workflow.jobs?.["test-typescript-native"]?.needs).toEqual([
		"toolchains",
		"assemble-native-linux-x64",
		"prepare-documentation-index",
	]);
	expect(workflow.jobs?.["test-rust"]?.needs).toEqual(["toolchains"]);
	expect(workflow.jobs?.test?.needs).toEqual(["test-typescript-independent", "test-typescript-native", "test-rust"]);
	expect(source).toContain("native-manifest.json");
	expect(source).toContain("ci-native-manifest.ts verify");
	expect(source).not.toContain("sudo apt-get install --yes --no-install-recommends llvm");
	expect(source).not.toContain("taiki-e/install-action@");
	expect(source).toContain("uses: $/.github/actions/setup-bun");
	expect(source).not.toContain("--concurrent");
});

test("Docker consumers use the container pool and every trust gate is socketless", async () => {
	const workflows = await loadWorkflowInventory();
	const trustGates: string[] = [];
	const dockerConsumers: string[] = [];

	for (const workflow of workflows) {
		for (const [jobId, job] of Object.entries(workflow.document.jobs ?? {})) {
			const location = `${workflow.path}:${jobId}`;
			if (
				[
					".github/workflows/container.yml:publish-ghcr-arm64",
					".github/workflows/container.yml:container-build-arm64",
				].includes(location)
			) {
				dockerConsumers.push(location);
				expect(job["runs-on"], location).toBe("xcsh-container-build-arm64");
				continue;
			}
			if (jobId === "trust-gate") {
				trustGates.push(location);
				expect(job["runs-on"], location).toBe("xcsh-socketless");
				continue;
			}
			if (jobUsesDocker(job)) {
				dockerConsumers.push(location);
				expect(job["runs-on"], location).toBe("xcsh-container-build");
			}
		}
	}

	expect(trustGates.sort()).toEqual([
		".github/workflows/ci.yml:trust-gate",
		".github/workflows/container.yml:trust-gate",
		".github/workflows/self-hosted-runner-cache-smoke.yml:trust-gate",
	]);
	expect(dockerConsumers).toContain(".github/workflows/ci.yml:verify-npm-debian");
	expect(dockerConsumers).toContain(".github/workflows/container.yml:container-build");
	expect(dockerConsumers).toContain(".github/workflows/container.yml:container-build-arm64");
	expect(dockerConsumers).toContain(".github/workflows/container.yml:publish-ghcr-amd64");
	expect(dockerConsumers).toContain(".github/workflows/container.yml:publish-ghcr-arm64");
	expect(dockerConsumers).toContain(".github/workflows/container.yml:publish-ghcr");
	expect(dockerConsumers).toContain(".github/workflows/self-hosted-runner-cache-smoke.yml:container-build-smoke");
	expect(dockerConsumers).toContain(".github/workflows/arc-compatibility.yml:container");
});

test("managed callers use socketless ARC except for the GitHub-hosted linked-issue check", async () => {
	const expectedJobs: Record<string, string[]> = {
		"auto-merge.yml": ["require-token"],
		"semgrep.yml": ["semgrep"],
		"super-linter.yml": ["linked-issue"],
		"translation-audit.yml": ["audit"],
		"workflow-security-audit.yml": ["audit"],
	};
	const optionalRetiredJobs: Record<string, string[]> = {
		"dependabot-auto-merge.yml": ["auto-merge"],
	};

	for (const [workflowName, jobIds] of Object.entries({ ...expectedJobs, ...optionalRetiredJobs })) {
		const workflowPath = path.join(WORKFLOW_ROOT, workflowName);
		if (optionalRetiredJobs[workflowName] && !existsSync(workflowPath)) continue;
		const document = parse(await Bun.file(workflowPath).text()) as WorkflowDocument;
		for (const jobId of jobIds) {
			const expectedRoute =
				workflowName === "super-linter.yml"
					? `\${{ github.repository == 'f5-sales-demo/xcsh' && 'ubuntu-latest' || 'managed-socketless' }}`
					: "xcsh-socketless";
			expect(document.jobs?.[jobId]?.["runs-on"], `${workflowName}:${jobId}`).toBe(expectedRoute);
		}
	}
});

test("cache smoke requires and validates the ARC-provided Unix Docker endpoint", async () => {
	const source = await Bun.file(CACHE_SMOKE_WORKFLOW).text();

	expect(source).toMatch(/\$\{DOCKER_HOST:\?ARC DinD must provide DOCKER_HOST\}/);
	expect(source).toMatch(/\$\{DOCKER_HOST#unix:\/\/\}/);
	expect(source).toContain('test -S "$docker_socket"');
	expect(source).toContain('test "$docker_socket" != /run/docker.sock');
	expect(source).not.toContain("${DOCKER_HOST:=");
	expect(source).toContain("docker version");
	expect(source).toContain("docker buildx version");
	expect(source).toContain("docker compose version");
	expect(source).toContain("docker build --tag");
	expect(source).toContain('docker image inspect "$image"');
});

test("release Docker jobs remain tag-only and preserve their release dependencies", async () => {
	const releaseCondition = "startsWith(github.ref, 'refs/tags/v')";
	const containerWorkflow = parse(
		await Bun.file(path.join(WORKFLOW_ROOT, "container.yml")).text(),
	) as WorkflowDocument;
	const ciWorkflow = parse(await Bun.file(path.join(WORKFLOW_ROOT, "ci.yml")).text()) as WorkflowDocument;

	expect(containerWorkflow.jobs?.["publish-ghcr"]?.if).toContain(releaseCondition);
	expect(containerWorkflow.jobs?.["publish-ghcr"]?.needs).toEqual([
		"container-test",
		"publish-ghcr-amd64",
		"publish-ghcr-arm64",
	]);
	expect(containerWorkflow.jobs?.["publish-ghcr-amd64"]?.needs).toEqual([
		"release-toolchains",
		"trust-gate",
		"marketplace-materialization",
	]);
	expect(containerWorkflow.jobs?.["publish-ghcr-arm64"]?.needs).toEqual([
		"release-toolchains",
		"trust-gate",
		"marketplace-materialization",
	]);
	expect(ciWorkflow.jobs?.["trust-gate"]?.if).toBe(releaseCondition);
	expect(ciWorkflow.jobs?.["trust-gate"]?.needs).toBe("verify-npm-install");
	expect(ciWorkflow.jobs?.["verify-npm-debian"]?.if).toBe(releaseCondition);
	expect(ciWorkflow.jobs?.["verify-npm-debian"]?.needs).toEqual(["toolchains", "verify-npm-install", "trust-gate"]);
});

test("manual ARC compatibility covers both profiles without publication mutation", async () => {
	const source = await Bun.file(COMPATIBILITY_WORKFLOW).text();
	const workflow = parse(source) as WorkflowDocument;

	expect(workflow.jobs?.compute?.["runs-on"]).toBe("xcsh-compute");
	expect(workflow.jobs?.container?.["runs-on"]).toBe("xcsh-container-build");
	expect(source).toContain("Verify selected Bun");
	expect(source).not.toContain("oven-sh/setup-bun@");
	expect(source).toContain("uses: $/.github/actions/setup-toolchains");
	expect(source).toContain('tools: "bun,rust,zig"');
	expect(source).toContain("aarch64-unknown-linux-gnu");
	expect(source).toContain("TARGET_ARCH=x64");
	expect(source).toContain("TARGET_ARCH=arm64");
	expect(source).toMatch(/\$\{DOCKER_HOST:\?ARC DinD must provide DOCKER_HOST\}/);
	expect(source).toContain("docker buildx version");
	expect(source).toContain("docker compose version");
	expect(source).toContain("scripts/ci-verify-npm-debian.sh");
	expect(source).toContain("scripts/test-uat-podman-arm64.sh");
	expect(source).not.toMatch(
		/docker\/login-action|docker\/build-push-action|npm publish|gh release|git tag|push: true/,
	);
	expect(workflow.permissions).toEqual({ contents: "read" });
});
