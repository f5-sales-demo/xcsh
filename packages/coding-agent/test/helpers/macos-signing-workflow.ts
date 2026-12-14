import { resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dir, "../../../..");

/** Read the controller selected by CI, including when main contains a newer copy. */
export function readMacosSigningWorkflow(ciWorkflow: string): string {
	const workflow = Bun.YAML.parse(ciWorkflow) as { jobs?: Record<string, { uses?: string }> };
	const reference = workflow.jobs?.["build-sign-macos"]?.uses ?? "";
	const pin = /^f5-sales-demo\/xcsh\/(\.github\/workflows\/macos-release-signing\.yml)@([a-f0-9]{40})$/.exec(
		reference,
	);
	if (!pin) throw new Error("CI must call macos-release-signing.yml at a full commit SHA");

	const result = Bun.spawnSync(["git", "show", `${pin[2]}:${pin[1]}`], { cwd: repositoryRoot });
	if (result.exitCode !== 0) {
		throw new Error(`Cannot read the pinned macOS signing controller ${reference}: ${result.stderr.toString()}`);
	}
	return result.stdout.toString();
}
