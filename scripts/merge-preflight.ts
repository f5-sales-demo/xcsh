#!/usr/bin/env bun
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const audit = "packages/coding-agent/scripts/audit-tui-source-boundaries.ts";
const evidence = "packages/coding-agent/test/evidence/source-boundary-audit-v2/audit.json";
const sha = /^[0-9a-f]{40}$/;
type AuditRow = Record<string, unknown> & { source: string };

function git(args: string[], cwd?: string) {
	return Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd });
}

function requireGit(args: string[], cwd?: string): string {
	const result = git(args, cwd);
	if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `git ${args[0]} failed`);
	return result.stdout.toString().trim();
}

async function readRows(path: string): Promise<Map<string, AuditRow>> {
	const { audits } = (await Bun.file(path).json()) as { audits: AuditRow[] };
	return new Map(audits.map(row => [row.source, row]));
}

async function explainAuditDiff(worktree: string, directory: string): Promise<void> {
	const output = join(directory, "expected");
	const generated = Bun.spawnSync([process.execPath, audit, output], { cwd: worktree });
	if (generated.exitCode !== 0) return;
	const expected = await readRows(join(output, "audit.json"));
	const persisted = await readRows(join(worktree, evidence));
	let changedRows = 0;
	for (const source of [...new Set([...expected.keys(), ...persisted.keys()])].sort()) {
		const before = persisted.get(source);
		const after = expected.get(source);
		if (!before || !after) {
			console.error(`  ${source} (${before ? "obsolete" : "missing"})`);
			changedRows++;
			continue;
		}
		const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
			field => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
		);
		if (fields.length > 0) {
			console.error(`  ${source} (${fields.join(", ")})`);
			changedRows++;
		}
	}
	if (changedRows === 0) console.error("  Audit rows match. Check the fingerprint and audit metadata.");
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const options = new Map<string, string>();
	for (let index = 0; index < args.length; index += 2) {
		const option = args[index]!;
		const value = args[index + 1] ?? "";
		if ((option !== "--base" && option !== "--head") || options.has(option) || !sha.test(value)) break;
		options.set(option, value);
	}
	const base = options.get("--base");
	const head = options.get("--head");
	if (args.length !== 4 || !base || !head) {
		throw new Error("Usage: bun scripts/merge-preflight.ts --head <40-character SHA> --base <40-character SHA>");
	}
	console.log(`Merge preflight base=${base} head=${head}`);
	const repo = requireGit(["rev-parse", "--show-toplevel"]);
	for (const oid of [base, head]) {
		if (requireGit(["cat-file", "-t", oid], repo) !== "commit") throw new Error(`${oid} is not a commit`);
	}
	const merge = git(["merge-tree", "--write-tree", base, head], repo);
	if (merge.exitCode !== 0) {
		const details = [merge.stdout.toString().trim(), merge.stderr.toString().trim()].filter(Boolean).join("\n");
		throw new Error(`Git could not combine the base and head:\n${details}`);
	}
	const tree = merge.stdout.toString().trim();
	const directory = mkdtempSync(join(tmpdir(), "xcsh-merge-preflight-"));
	const worktree = join(directory, "worktree");
	try {
		requireGit(["worktree", "add", "--detach", "--quiet", worktree, base], repo);
		requireGit(["read-tree", "--reset", "-u", tree], worktree);
		const check = Bun.spawnSync([process.execPath, audit, "--check"], {
			cwd: worktree,
			stdout: "inherit",
			stderr: "inherit",
		});
		if (check.exitCode !== 0) {
			try {
				await explainAuditDiff(worktree, directory);
			} catch (error) {
				console.error("Could not compare audit rows:", error);
			}
			throw new Error("Combined TUI audit check failed. Regenerate the audit on a branch that includes the base.");
		}
		console.log(`Combined TUI audit passed (tree=${tree}).`);
	} finally {
		if (existsSync(join(worktree, ".git"))) requireGit(["worktree", "remove", "--force", worktree], repo);
		rmSync(directory, { recursive: true, force: true });
	}
}

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
