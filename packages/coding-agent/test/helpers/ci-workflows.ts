import { resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dir, "../../../..");

/** Read the exact reusable workflow selected by the checked-out CI caller. */
function readPinnedWorkflow(ciWorkflow: string, job: string, filename: string): string {
	const workflow = Bun.YAML.parse(ciWorkflow) as { jobs?: Record<string, { uses?: string }> };
	const reference = workflow.jobs?.[job]?.uses ?? "";
	const workflowPath = `.github/workflows/${filename}`;
	const prefix = `f5-sales-demo/xcsh/${workflowPath}@`;
	const revision = reference.slice(prefix.length);
	if (!reference.startsWith(prefix) || !/^[a-f0-9]{40}$/.test(revision)) {
		throw new Error(`CI must call ${workflowPath} at a full commit SHA`);
	}

	const result = Bun.spawnSync(["git", "show", `${revision}:${workflowPath}`], { cwd: repositoryRoot });
	if (result.exitCode !== 0) {
		throw new Error(`Cannot read the pinned workflow ${reference}: ${result.stderr.toString()}`);
	}
	return result.stdout.toString();
}

export function readMacosSigningWorkflow(ciWorkflow: string): string {
	return readPinnedWorkflow(ciWorkflow, "build-sign-macos", "macos-release-signing.yml");
}

export function readNativeBuildWorkflow(ciWorkflow: string): string {
	return readPinnedWorkflow(ciWorkflow, "native", "native-build.yml");
}
