import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const releaseScript = resolve(import.meta.dir, "../../../../scripts/release.ts");
const fakeGitHub = [
	"#!/usr/bin/env bun",
	'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
	"const mode = process.env.RELEASE_WATCH_FIXTURE;",
	"const args = process.argv.slice(2);",
	'if (args[0] === "run" && args[1] === "list") {',
	'  const file = ".watch-query-count";',
	'  const count = existsSync(file) ? Number(readFileSync(file, "utf8")) + 1 : 1;',
	"  writeFileSync(file, String(count));",
	'  const run = { databaseId: 101, name: "CI", status: "completed", conclusion: "success" };',
	'  if (mode === "skipped") {',
	'    console.log(JSON.stringify([run, { databaseId: 102, name: "Tag on version bump", status: "completed", conclusion: "skipped" }]));',
	'  } else if (mode === "invalid-runs") {',
	'    console.log(JSON.stringify([{ status: "completed", conclusion: "success" }]));',
	'  } else if (mode === "failed-workflow") {',
	'    console.log(JSON.stringify([{ ...run, conclusion: "failure" }]));',
	"  } else {",
	'    console.log(JSON.stringify([{ ...run, status: count === 1 ? "in_progress" : "completed", conclusion: count === 1 ? "" : "success" }]));',
	"  }",
	'} else if (args[0] === "run" && args[1] === "view") {',
	'  if (args.includes("--log-failed")) console.log("Original failed job diagnostics");',
	'  else if (mode === "malformed-jobs") console.log("{");',
	'  else if (mode === "invalid-jobs") console.log(JSON.stringify({ jobs: [{}] }));',
	'  else if (mode === "failed-producer") { console.log(JSON.stringify({ jobs: [] })); process.exitCode = 12; }',
	'  else if (mode === "failed-job") console.log(JSON.stringify({ jobs: [{ databaseId: 201, name: "Build", status: "completed", conclusion: "failure" }] }));',
	"  else console.log(JSON.stringify({ jobs: [] }));",
	"} else process.exitCode = 64;",
].join("\n");

async function watchFixture(mode: string) {
	const root = await mkdtemp(join(tmpdir(), "release-watch-test-"));
	let completion: Promise<number> | undefined;
	try {
		const bin = join(root, "bin");
		await mkdir(bin);
		await writeFile(join(bin, "gh"), fakeGitHub);
		await chmod(join(bin, "gh"), 0o700);
		const env = {
			...process.env,
			PATH: [bin, dirname(process.execPath), process.env.PATH].join(":"),
			RELEASE_WATCH_FIXTURE: mode,
			GIT_AUTHOR_NAME: "Fixture",
			GIT_AUTHOR_EMAIL: "noreply@example.com",
			GIT_COMMITTER_NAME: "Fixture",
			GIT_COMMITTER_EMAIL: "noreply@example.com",
		};
		for (const cmd of [
			["git", "init", "-q", root],
			["git", "-C", root, "commit", "--allow-empty", "-q", "-m", "test: synthetic watcher"],
		]) {
			const git = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
			expect(await git.exited).toBe(0);
		}
		const child = Bun.spawn([process.execPath, releaseScript, "watch"], {
			cwd: root,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		completion = child.exited;
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { stdout, stderr, code, root };
	} finally {
		if (completion) await completion;
		await rm(root, { recursive: true, force: true });
	}
}

describe("supported release CI watcher", () => {
	test("successful CI and an expected skipped workflow finish successfully", async () => {
		const result = await watchFixture("skipped");
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("All CI checks passed");
		expect(existsSync(result.root)).toBe(false);
	}, 15000);

	for (const mode of ["malformed-jobs", "invalid-jobs", "failed-producer", "invalid-runs"]) {
		test(`${mode} cannot become a green result on a later poll`, async () => {
			const result = await watchFixture(mode);
			expect(result.code).toBe(1);
			expect(result.stdout).not.toContain("All CI checks passed");
			expect(existsSync(result.root)).toBe(false);
		}, 15000);
	}

	for (const mode of ["failed-job", "failed-workflow"]) {
		test(`${mode} retains the failed gate`, async () => {
			const result = await watchFixture(mode);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain(mode === "failed-job" ? "Build" : "CI");
			expect(existsSync(result.root)).toBe(false);
		}, 15000);
	}
});
