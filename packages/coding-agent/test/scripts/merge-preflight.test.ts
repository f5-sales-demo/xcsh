import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const preflight = new URL("../../../../scripts/merge-preflight.ts", import.meta.url).pathname;
const audit = "packages/coding-agent/scripts/audit-tui-source-boundaries.ts";
const evidence = "packages/coding-agent/test/evidence/source-boundary-audit-v2/audit.json";

describe("merge preflight", () => {
	test("validates the combined tree, reports stale test-only rows and conflicts, and releases worktrees", async () => {
		const directory = await mkdtemp(join(tmpdir(), "xcsh-preflight-test-"));
		const run = (...cmd: string[]) =>
			Bun.spawnSync(cmd, { cwd: directory, env: { ...process.env, TMPDIR: directory } });
		const git = (...args: string[]) => {
			const result = run(
				"git",
				"-c",
				"core.hooksPath=/dev/null",
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.com",
				...args,
			);
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			return result.stdout.toString().trim();
		};
		const put = (file: string, body: string) => writeFile(join(directory, file), body);
		try {
			git("init", "-q");
			await mkdir(join(directory, "packages/coding-agent/scripts"), { recursive: true });
			await mkdir(join(directory, "packages/coding-agent/test/evidence/source-boundary-audit-v2"), {
				recursive: true,
			});
			await put(
				audit,
				`
				const expected = JSON.stringify({audits:[{source:"src.ts",testCandidates:await Bun.file("test.ts").text()}]});
				const [arg] = process.argv.slice(2);
				if (arg === "--check") {
					if (await Bun.file("${evidence}").text() !== expected) throw new Error("Source-boundary audit is stale");
				} else await Bun.write(arg + "/audit.json", expected);
			`,
			);
			await put("test.ts", "old test");
			await put("conflict", "original");
			await put(evidence, JSON.stringify({ audits: [{ source: "src.ts", testCandidates: "old test" }] }));
			git("add", ".");
			git("commit", "-qm", "common");
			const common = git("rev-parse", "HEAD");
			await put("conflict", "base");
			git("add", ".");
			git("commit", "-qm", "base");
			const base = git("rev-parse", "HEAD");
			git("checkout", "--detach", common);
			await put("test.ts", "new test");
			git("add", ".");
			git("commit", "-qm", "stale");
			const stale = git("rev-parse", "HEAD");
			const failed = run(process.execPath, preflight, "--head", stale, "--base", base);
			expect(failed.exitCode).toBe(1);
			expect(failed.stderr.toString()).toContain("src.ts (testCandidates)");
			expect(failed.stdout.toString()).toContain(base);
			expect(failed.stdout.toString()).toContain(stale);
			await put(evidence, JSON.stringify({ audits: [{ source: "src.ts", testCandidates: "new test" }] }));
			git("add", ".");
			git("commit", "-qm", "corrected");
			const corrected = git("rev-parse", "HEAD");
			const clean = run(process.execPath, preflight, "--base", base, "--head", corrected);
			expect(clean.exitCode).toBe(0);
			await put("conflict", "head");
			git("add", ".");
			git("commit", "-qm", "conflicting");
			const conflict = run(process.execPath, preflight, "--head", git("rev-parse", "HEAD"), "--base", base);
			expect(conflict.exitCode).toBe(1);
			expect(conflict.stderr.toString()).toContain("CONFLICT");
			expect(conflict.stderr.toString()).toContain("conflict");
			expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
			expect(
				(await Array.fromAsync(new Bun.Glob("xcsh-merge-preflight-*").scan({ cwd: directory, onlyFiles: false })))
					.length,
			).toBe(0);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 20_000);
	test("rechecks both live SHAs before the only GitHub write", async () => {
		const directory = await mkdtemp(join(tmpdir(), "xcsh-preflight-submit-test-"));
		const gh = join(directory, "gh");
		const command = new URL("../../../../scripts/submit-merge-preflight.sh", import.meta.url).pathname;
		const base = "a".repeat(40);
		const head = "b".repeat(40);
		const moved = "c".repeat(40);
		const writes = join(directory, "writes");
		try {
			await writeFile(
				gh,
				`#!/usr/bin/env bash
case "$1 $2" in
  "pr checks") exit 0 ;;
  "api graphql") printf '%s\\n' "$SNAPSHOT" ;;
  "pr merge") printf '%s\\n' "$*" >> "$WRITES" ;;
  *) exit 1 ;;
esac
`,
				{ mode: 0o755 },
			);
			for (const [liveBase, liveHead, code] of [
				[moved, head, 75],
				[base, moved, 75],
				[base, head, 0],
			] as const) {
				const result = Bun.spawnSync(["bash", command, "42", base, head], {
					env: {
						...process.env,
						PATH: `${directory}:${process.env.PATH}`,
						WRITES: writes,
						SNAPSHOT: JSON.stringify({
							data: {
								repository: {
									defaultBranchRef: { name: "main", target: { oid: liveBase } },
									pullRequest: {
										state: "OPEN",
										isDraft: false,
										baseRefName: "main",
										headRefName: "fix/something",
										headRefOid: liveHead,
										mergeQueueEntry: null,
									},
								},
							},
						}),
					},
				});
				expect(result.exitCode).toBe(code);
				if (code !== 0) {
					expect(result.stderr.toString()).toContain("pair changed");
					expect(await Bun.file(writes).exists()).toBe(false);
				}
			}
			expect((await Bun.file(writes).text()).trim()).toBe(
				`pr merge --repo f5-sales-demo/xcsh 42 --match-head-commit ${head}`,
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
	test("generated PR submission repeats preflight after a base change", async () => {
		const directory = await mkdtemp(join(tmpdir(), "xcsh-generated-pr-test-"));
		const enqueue = new URL("../../../../scripts/enqueue-generated-pr.sh", import.meta.url).pathname;
		const head = "b".repeat(40);
		const base = "a".repeat(40);
		const moved = "c".repeat(40);
		const put = (file: string, content: string) => writeFile(join(directory, file), content, { mode: 0o755 });
		try {
			await mkdir(join(directory, "scripts"));
			await put(
				"gh",
				`#!/bin/sh
case "$1 $2" in
  "pr view") printf '%s\\n' '{"state":"OPEN","headRefOid":"${head}","headRefName":"generated","baseRefName":"main","isCrossRepository":false}' ;;
  "pr checks") printf '%s\\n' '[{"name":"Check linked issues","bucket":"pass"},{"name":"lint / Lint Code Base","bucket":"pass"},{"name":"lint / Shell Unit Tests","bucket":"pass"}]' ;;
  *) if test -f drifted; then printf '%s\\n' '${moved}'; else printf '%s\\n' '${base}'; fi ;;
esac
`,
			);
			await put("git", "#!/bin/sh\nexit 0\n");
			await put("bun", '#!/bin/sh\nprintf "%s\\n" "$*" >> preflights\n');
			await put(
				"scripts/submit-merge-preflight.sh",
				`#!/bin/sh
printf '%s\\n' "$*" >> submissions
if ! test -f drifted; then touch drifted; exit 75; fi
`,
			);
			const result = Bun.spawnSync(["bash", enqueue, "42", "generated"], {
				cwd: directory,
				env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect((await Bun.file(join(directory, "preflights")).text()).trim().split("\n")).toEqual([
				`scripts/merge-preflight.ts --head ${head} --base ${base}`,
				`scripts/merge-preflight.ts --head ${head} --base ${moved}`,
			]);
			expect((await Bun.file(join(directory, "submissions")).text()).trim().split("\n")).toEqual([
				`42 ${base} ${head}`,
				`42 ${moved} ${head}`,
			]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
