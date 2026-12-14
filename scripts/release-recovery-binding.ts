import { createHash } from "node:crypto";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { usesStapledHomebrew } from "./ci-release-homebrew";

export interface RecoveryBinding {
	version: 1;
	tag: string;
	sourceSha: string;
	sourceRunId: string;
	controllerSha: string;
	arch: "x64";
	files: Record<string, string>;
}
const legacyNames = [
	"pi_natives.darwin-x64-baseline.node",
	"pi_natives.darwin-x64-modern.node",
	"xcsh-darwin-x64",
	"xcsh-darwin-x64.pkg",
	"xcsh-darwin-x64.provenance.json",
];
function expectedFiles(tag: string): string[] {
	const names = [...legacyNames];
	if (usesStapledHomebrew(tag.slice(1))) {
		names.push("xcsh-darwin-x64.dmg", "xcsh-darwin-x64.homebrew.provenance.json");
	}
	return names.sort();
}
export function validateRecoveryBinding(
	value: unknown,
	expected: { tag: string; sourceSha: string; sourceRunId: string; controllerSha: string },
): RecoveryBinding {
	const b = value as RecoveryBinding;
	if (
		!b ||
		b.version !== 1 ||
		b.arch !== "x64" ||
		!/^v\d+\.\d+\.\d+$/.test(b.tag) ||
		!/^[0-9a-f]{40}$/.test(b.sourceSha) ||
		!/^[0-9a-f]{40}$/.test(b.controllerSha) ||
		!/^[0-9]+$/.test(b.sourceRunId)
	)
		throw new Error("Invalid recovery receipt identity");
	for (const [key, value] of Object.entries(expected))
		if (b[key as keyof RecoveryBinding] !== value) throw new Error(`Recovery receipt ${key} mismatch`);
	if (
		!b.files ||
		JSON.stringify(Object.keys(b.files).sort()) !== JSON.stringify(expectedFiles(b.tag)) ||
		!Object.values(b.files).every(d => /^sha256:[a-f0-9]{64}$/.test(d))
	)
		throw new Error("Invalid recovery artifact membership or digest");
	return b;
}

export function validateRecoveryRun(run: unknown, jobs: unknown): string {
	const record = run as {
		id: number;
		event: string;
		head_branch: string;
		path: string;
		status: string;
		head_sha: string;
	};
	if (
		!record ||
		!Number.isSafeInteger(record.id) ||
		record.id < 1 ||
		record.event !== "workflow_dispatch" ||
		record.head_branch !== "main" ||
		record.path !== ".github/workflows/ci.yml" ||
		record.status !== "completed" ||
		!/^[a-f0-9]{40}$/.test(record.head_sha)
	)
		throw new Error("Invalid completed recovery controller run");
	const rows = (jobs as { jobs?: Array<{ name: string; run_id: number; status: string; conclusion: string }> })?.jobs;
	if (!Array.isArray(rows)) throw new Error("Missing recovery job evidence");
	const signed = rows.filter(
		job =>
			job.name === "Build and sign macOS (x64)" ||
			job.name === "Build and sign macOS (x64) / Sign Intel release",
	);
	if (
		signed.length !== 1 ||
		signed[0]!.run_id !== record.id ||
		signed[0]!.status !== "completed" ||
		signed[0]!.conclusion !== "success"
	)
		throw new Error("Recovery signing job is not verified successful");
	return record.head_sha;
}
async function fileDigests(root: string, names: string[]): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	for (const name of names) {
		const file = path.join(root, name);
		if (!(await lstat(file)).isFile()) throw new Error("Recovery artifact is not a regular file");
		files[name] = `sha256:${createHash("sha256")
			.update(await readFile(file))
			.digest("hex")}`;
	}
	return files;
}
export async function verifyRecoveryFiles(binding: RecoveryBinding, root: string): Promise<void> {
	const names = expectedFiles(binding.tag);
	const files = await fileDigests(root, names);
	for (const name of names)
		if (files[name] !== binding.files[name]) throw new Error(`Recovery artifact digest mismatch: ${name}`);
}
if (import.meta.main) {
	const [command, root, file] = process.argv.slice(2);
	if (!root || !file) throw new Error("Expected command, artifact directory, and receipt file");

	if (command === "verify-run") {
		console.log(
			validateRecoveryRun(JSON.parse(await readFile(root, "utf8")), JSON.parse(await readFile(file, "utf8"))),
		);
	} else {
		const expected = {
			tag: process.env.SOURCE_REF ?? process.env.TAG ?? "",
			sourceSha: process.env.SOURCE_SHA ?? "",
			sourceRunId: process.env.SOURCE_RUN_ID ?? "",
			controllerSha: process.env.CONTROLLER_SHA ?? "",
		};
		if (command === "create") {
			const names = expectedFiles(expected.tag);
			if (JSON.stringify((await readdir(root)).sort()) !== JSON.stringify(names))
				throw new Error("Unexpected files in recovery artifact directory");
			const b = validateRecoveryBinding(
				{ version: 1, arch: "x64", ...expected, files: await fileDigests(root, names) },
				expected,
			);
			await writeFile(file, `${JSON.stringify(b, null, 2)}\n`);
		} else if (command === "verify") {
			await verifyRecoveryFiles(validateRecoveryBinding(JSON.parse(await readFile(file, "utf8")), expected), root);
		} else throw new Error("Unknown recovery receipt command");
	}
}
