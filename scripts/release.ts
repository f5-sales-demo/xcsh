#!/usr/bin/env bun
/**
 * Release script for pi-mono
 *
 * Usage:
 *   bun scripts/release.ts <version>   Open a release PR that bumps to <version>
 *   bun scripts/release.ts auto        Detect version from conventional commits + open release PR
 *   bun scripts/release.ts watch       Watch CI for current commit
 *
 * Release flow (since enforce_admins + required_status_checks blocks direct
 * push to main): this script creates a release/vX.Y.Z branch, commits the
 * version bump there, opens a PR, and waits to enqueue it. Once the PR
 * squash-merges to main, `.github/workflows/tag-on-version-bump.yml` pushes
 * the git tag, which triggers the downstream build / sign / publish chain.
 */

import { $, Glob } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	recordReleaseCorpus,
	releaseCorpusFiles,
	releaseCorpusReceipt,
	verifyReleaseCorpus,
} from "../packages/coding-agent/scripts/release-corpus-snapshot";

const changelogGlob = new Glob("packages/*/CHANGELOG.md");
const packageJsonGlob = new Glob("packages/*/package.json");
const platformPackageJsonGlob = new Glob("packages/natives/npm/*/package.json");
const cargoTomlGlob = new Glob("crates/*/Cargo.toml");
const bunLauncher = "packages/coding-agent/bin/xcsh.ts";
const tuiLedgerScript = "packages/coding-agent/scripts/reconcile-tui-ledger.ts";
const tuiAuditScript = "packages/coding-agent/scripts/audit-tui-source-boundaries.ts";
const releaseTuiEvidenceFiles = [
	"packages/coding-agent/test/evidence/tui-implementation-ledger.json",
	"packages/coding-agent/test/evidence/source-boundary-audit-v2/audit.json",
];

// =============================================================================
// Shared functions
// =============================================================================

interface ReleaseCICheck {
	name: string;
	databaseId: number;
	status: string;
	conclusion: string | null;
}

const ciStatuses = new Set(["queued", "requested", "pending", "waiting", "in_progress", "completed"]);
const ciConclusions = new Set(["success", "skipped", "failure", "cancelled", "timed_out", "neutral", "action_required", "stale", "startup_failure"]);

function isCIObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isCICheck(value: unknown): value is ReleaseCICheck {
	if (!isCIObject(value) ||
			typeof value.name !== "string" || !value.name.trim() ||
			typeof value.databaseId !== "number" || !Number.isSafeInteger(value.databaseId) || value.databaseId <= 0 ||
			typeof value.status !== "string" || !ciStatuses.has(value.status)) return false;
	return value.status === "completed"
		? typeof value.conclusion === "string" && ciConclusions.has(value.conclusion)
		: value.conclusion === null || value.conclusion === "";
}

function decodeCIResponse(raw: string, kind: "workflow" | "job"): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		throw new Error(`Invalid release CI ${kind} response`);
	}
}

function readCIWorkflows(raw: string): ReleaseCICheck[] {
	const value = decodeCIResponse(raw, "workflow");
	if (!Array.isArray(value) || !value.every(isCICheck))
		throw new Error("Invalid release CI workflow rows");
	return value;
}

function readCIJobs(raw: string): ReleaseCICheck[] {
	const value = decodeCIResponse(raw, "job");
	const jobs = isCIObject(value) ? value.jobs : undefined;
	if (!Array.isArray(jobs) || !jobs.every(isCICheck))
		throw new Error("Invalid release CI job rows");
	return jobs;
}

function successfulCICheck(check: ReleaseCICheck): boolean {
	return check.conclusion === "success" || check.conclusion === "skipped";
}

async function watchCI(): Promise<boolean> {
	const commitSha = (await $`git rev-parse HEAD`.text()).trim();
	console.log(`  Commit: ${commitSha.slice(0, 8)}`);

	while (true) {
		const runs = readCIWorkflows(await $`gh run list --commit ${commitSha} --event push --json databaseId,status,conclusion,name`.text());
		if (runs.length === 0) {
			console.log("  Waiting for CI to start...");
			await Bun.sleep(3000);
			continue;
		}

		const failedJobs: Array<{ workflow: string; job: string; jobId: number; conclusion: string }> = [];
		const inProgressRuns = runs.filter(run => run.status !== "completed");
		for (const run of inProgressRuns) {
			const jobs = readCIJobs(await $`gh run view ${run.databaseId} --json jobs`.quiet().text());
			for (const job of jobs) {
				if (job.status === "completed" && !successfulCICheck(job)) {
					failedJobs.push({ workflow: run.name, job: job.name, jobId: job.databaseId, conclusion: job.conclusion ?? "unknown" });
				}
			}
		}

		if (failedJobs.length > 0) {
			console.error("\nCI job failed:");
			for (const failure of failedJobs) {
				console.error(`  - ${failure.workflow} / ${failure.job} (job ${failure.jobId}): ${failure.conclusion}`);
				const log = await $`gh run view --job ${failure.jobId} --log-failed`.quiet().nothrow().text();
				if (log.trim()) {
					const tail = log.trimEnd().split("\n").slice(-20).join("\n");
					console.error(`\n--- Last 20 lines of ${failure.job} ---\n${tail}\n`);
				}
			}
			return false;
		}

		const pending = runs.filter(run => run.status !== "completed");
		const failed = runs.filter(run => run.status === "completed" && !successfulCICheck(run));
		const passed = runs.filter(run => run.status === "completed" && run.conclusion === "success");
		const skipped = runs.filter(run => run.status === "completed" && run.conclusion === "skipped");
		console.log(`  ${passed.length} passed, ${skipped.length} skipped, ${pending.length} pending, ${failed.length} failed`);

		if (failed.length > 0) {
			console.error("\nCI failed:");
			for (const run of failed) {
				console.error(`  - ${run.name}: ${run.conclusion}`);
				const jobs = readCIJobs(await $`gh run view ${run.databaseId} --json jobs`.quiet().text());
				for (const job of jobs) {
					if (job.status === "completed" && !successfulCICheck(job)) {
						const log = await $`gh run view --job ${job.databaseId} --log-failed`.quiet().nothrow().text();
						if (log.trim()) {
							const tail = log.trimEnd().split("\n").slice(-20).join("\n");
							console.error(`\n--- Last 20 lines of ${job.name} (job ${job.databaseId}) ---\n${tail}\n`);
						}
					}
				}
			}
			return false;
		}

		if (pending.length === 0) {
			console.log("  All CI checks passed!\n");
			return true;
		}
		await Bun.sleep(5000);
	}
}

function hasUnreleasedContent(content: string): boolean {
	const unreleasedMatch = content.match(/## \[Unreleased\]\s*\n([\s\S]*?)(?=## \[\d|$)/);
	if (!unreleasedMatch) return false;
	const sectionContent = unreleasedMatch[1].trim();
	return sectionContent.length > 0;
}

function removeEmptyVersionEntries(content: string): string {
	// Remove version entries that have no content (just whitespace until next ## [ or EOF)
	return content.replace(/## \[\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2}\s*\n(?=## \[|\s*$)/g, "");
}

async function updateChangelogsForRelease(version: string): Promise<void> {
	const date = new Date().toISOString().split("T")[0];

	for await (const changelog of changelogGlob.scan(".")) {
		let content = await Bun.file(changelog).text();

		if (!content.includes("## [Unreleased]")) {
			console.log(`  Skipping ${changelog}: no [Unreleased] section`);
			continue;
		}

		// Only create version entry if [Unreleased] has content
		if (hasUnreleasedContent(content)) {
			content = content.replace("## [Unreleased]", `## [${version}] - ${date}`);
			content = content.replace(/^(# Changelog\n\n)/, `$1## [Unreleased]\n\n`);
		}

		// Clean up any existing empty version entries
		content = removeEmptyVersionEntries(content);

		await Bun.write(changelog, content);
		console.log(`  Updated ${changelog}`);
	}
}

// =============================================================================
// Subcommands
// =============================================================================

async function cmdWatch(): Promise<void> {
	console.log("\n=== Watching CI ===\n");
	const success = await watchCI();
	process.exit(success ? 0 : 1);
}

function parseVersion(v: string): [number, number, number] {
	const match = v.replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
	if (!match) throw new Error(`Invalid version: ${v}`);
	return [parseInt(match[1]), parseInt(match[2]), parseInt(match[3])];
}

function compareVersions(a: string, b: string): number {
	const [aMajor, aMinor, aPatch] = parseVersion(a);
	const [bMajor, bMinor, bPatch] = parseVersion(b);
	if (aMajor !== bMajor) return aMajor - bMajor;
	if (aMinor !== bMinor) return aMinor - bMinor;
	return aPatch - bPatch;
}

async function applyVersionBumpToFiles(version: string): Promise<void> {
	// Update package versions
	console.log(`Updating package versions to ${version}…`);
	const pkgJsonPaths = await Array.fromAsync(packageJsonGlob.scan("."));

	// Filter out private packages
	const publicPkgPaths: string[] = [];
	for (const pkgPath of pkgJsonPaths) {
		const pkgJson = await Bun.file(pkgPath).json();
		if (pkgJson.private) {
			console.log(`  Skipping ${pkgJson.name} (private)`);
			continue;
		}
		publicPkgPaths.push(pkgPath);
	}

	for (const pkgPath of publicPkgPaths) {
		const content = await Bun.file(pkgPath).text();
		await Bun.write(pkgPath, content.replace(/"version": "[^"]+"/, `"version": "${version}"`));
	}

	// Update platform-specific native addon packages
	const platformPkgPaths = await Array.fromAsync(platformPackageJsonGlob.scan("."));
	for (const pkgPath of platformPkgPaths) {
		const content = await Bun.file(pkgPath).text();
		await Bun.write(pkgPath, content.replace(/"version": "[^"]+"/, `"version": "${version}"`));
	}

	// Keep pi-natives optional dependencies on the last published platform
	// packages while the release PR is tested. Publishing aligns them to the
	// new version only after those platform packages have been published.

	// Verify
	console.log("  Verifying versions:");
	for (const pkgPath of publicPkgPaths) {
		const pkgJson = await Bun.file(pkgPath).json();
		console.log(`    ${pkgJson.name}: ${pkgJson.version}`);
	}
	for (const pkgPath of platformPkgPaths) {
		const pkgJson = await Bun.file(pkgPath).json();
		console.log(`    ${pkgJson.name}: ${pkgJson.version}`);
	}
	console.log();

	// 3. Update Rust workspace version
	console.log(`Updating Rust workspace version to ${version}…`);
	const cargoContent = await Bun.file("Cargo.toml").text();
	await Bun.write("Cargo.toml", cargoContent.replace(/^version = "[^"]+"/m, `version = "${version}"`));

	// Verify
	const cargoToml = await Bun.file("Cargo.toml").text();
	const versionMatch = cargoToml.match(/^\[workspace\.package\][\s\S]*?^version = "([^"]+)"/m);
	if (versionMatch) {
		console.log(`  workspace: ${versionMatch[1]}`);
	}

	// List crates using workspace version
	for await (const cargoPath of cargoTomlGlob.scan(".")) {
		const content = await Bun.file(cargoPath).text();
		if (content.includes("version.workspace = true")) {
			const nameMatch = content.match(/^name = "([^"]+)"/m);
			if (nameMatch) {
				console.log(`  ${nameMatch[1]}: ${version} (workspace)`);
			}
		}
	}
	console.log();

	// 4. Update lockfiles (preserve existing resolutions to avoid pulling
	// newer transitive deps that diverge from the tested main branch).
	// `cargo update --workspace` only relocks the bumped workspace members and
	// leaves registry deps untouched. Do NOT regenerate the lockfile from
	// scratch here: a full re-resolve both defeats the stated intent above AND
	// fails when a locked dependency has since been yanked from crates.io
	// (e.g. tree-sitter-perl-next 0.1.0/0.1.1 are both yanked).
	console.log("Updating lockfiles...");
	await $`bun install`;
	await restoreKnownBunLauncherMode();
	await $`cargo update --workspace`;
	console.log();

	// 5. Update changelogs
	console.log("Updating CHANGELOGs...");
	await updateChangelogsForRelease(version);
	console.log();
}

/**
 * Bun marks package bin launchers executable during installation. This source
 * launcher is intentionally tracked as mode 100644, so restore only the exact
 * mode-only change before the release guard stages the version bump. Content
 * changes and every other path stay visible to that guard.
 */
async function restoreKnownBunLauncherMode(): Promise<void> {
	const summary = (await $`git diff --summary -- ${bunLauncher}`.text()).trim();
	const numstat = (await $`git diff --numstat -- ${bunLauncher}`.text()).trim();
	if (isKnownBunLauncherModeOnlyChange(summary, numstat)) {
		await $`chmod 0644 ${bunLauncher}`;
	}
}

type RunGitHub = (args: string[]) => Promise<string>;

const runGitHub: RunGitHub = args => $`gh ${args}`.text();

async function withGitHubBody(args: string[], body: string, run: RunGitHub): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "xcsh-release-issue-"));
	try {
		const file = join(directory, "body.md");
		await Bun.write(file, body);
		return await run([...args, "--body-file", file]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

function validIssueNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function ensureReleaseIssue(
	version: string,
	commits: string[],
	run: RunGitHub = runGitHub,
): Promise<number> {
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid release version");
	const title = `Release preparation v${version}`;
	const response: unknown = JSON.parse(
		await run(["issue", "list", "--state", "open", "--search", `in:title "${title}"`, "--limit", "100", "--json", "number,title"]),
	);
	if (!Array.isArray(response)) throw new Error("Malformed release issue discovery");
	const matches: number[] = [];
	for (const item of response) {
		if (!item || typeof item.title !== "string" || !validIssueNumber(item.number)) {
			throw new Error("Malformed release issue discovery");
		}
		if (item.title === title) matches.push(item.number);
	}
	if (matches.length > 1) throw new Error("Ambiguous release preparation issues");
	if (matches.length === 1) return matches[0]!;
	const body = [
		"## Problem and scope",
		"",
		`Prepare the coordinated public package and Cargo version bump to v${version} through the owning release PR workflow.`,
		"",
		"Publication, installed behavior and CE UAT acceptance remain separate and are not accepted by closing this preparation issue.",
		"",
		"## Acceptance Criteria",
		"",
		"- [ ] Prepare the coordinated version bump and changelogs without unrelated source changes.",
		"- [ ] Link the release PR to this issue with a Closes reference.",
		"- [ ] Pass required source/CI checks and merge the release preparation PR.",
		"",
		"## Releasable commits",
		"",
		...(commits.length ? commits.map(commit => `- ${commit}`) : ["Manual release invocation; no commit list captured."]),
	].join("\n");
	const url = (await withGitHubBody(["issue", "create", "--title", title], body, run)).trim();
	const number = Number(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/([1-9]\d*)$/.exec(url)?.[1]);
	if (!validIssueNumber(number)) throw new Error("Malformed release issue creation response");
	return number;
}

export function releasePRBody(version: string, commits: string[], issueNumber: number): string {
	if (!validIssueNumber(issueNumber)) throw new Error("Release PR requires a valid closing issue");
	const commitList = commits.length
		? `### Releasable commits (${commits.length})\n\n${commits.map(c => `- ${c}`).join("\n")}`
		: "_No commit list captured (manual invocation)._";
	return [
		"Automated release PR generated by `scripts/release.ts`.",
		"",
		`Closes #${issueNumber}`,
		"",
		`Bumps every public package and the Cargo workspace to \`v${version}\`, updates CHANGELOGs, and captures the verified corpus used by the release builds.`,
		"",
		`Once this PR squash-merges to \`main\`, \`.github/workflows/tag-on-version-bump.yml\` pushes the \`v${version}\` git tag, which triggers the downstream release chain (build → sign → publish).`,
		"",
		commitList,
		"",
		"See `docs-control`'s onboarding note \"Release automation: release PR pattern\" for the governance rationale.",
	].join("\n");
}

async function prepareReleaseCorpus(): Promise<void> {
	const directory = join(process.cwd(), "packages/coding-agent");
	// A new release resolves current sources before qualification; release consumers
	// use only the verified snapshot that this preparation records.
	const env = { ...process.env };
	delete env.XCSH_BUILD_TAG;
	delete env.XCSH_RELEASE_CORPUS_TAG;
	await $`${process.execPath} scripts/prepare-verified-corpora.ts`.cwd(directory).env(env);
}

async function prepareReleaseTuiEvidence(): Promise<void> {
	await $`${process.execPath} ${tuiLedgerScript}`;
	const audit = await $`${process.execPath} ${tuiAuditScript} --check`.nothrow().quiet();
	if (audit.exitCode !== 0) {
		await $`${process.execPath} ${tuiAuditScript}`;
		await $`${process.execPath} ${tuiAuditScript} --check`;
	}
}

async function openReleasePR(version: string, commits: string[]): Promise<void> {
	const branch = `release/v${version}`;

	const existing = (await $`git ls-remote --heads origin ${branch}`.text()).trim();
	if (existing) throw new Error(`Release branch ${branch} exists without a verified open release PR`);

	// Configure git identity in CI (local invocations use the user's own config)
	if (process.env.CI) {
		await $`git config user.name ${"github-actions[bot]"}`;
		await $`git config user.email ${"github-actions[bot]@users.noreply.github.com"}`;
	}

	console.log(`Creating release branch ${branch}…`);
	await $`git checkout -b ${branch}`;
	// Detect a no-op version bump before corpus generation adds staged changes.
	if (!(await $`git diff HEAD --name-only`.text()).trim()) {
		console.log(bumpedUntaggedGuidance(version));
		await $`git checkout main`;
		await $`git branch -D ${branch}`;
		return;
	}
	await prepareReleaseCorpus();

	// Run checks (skip in CI — already validated by prerequisite jobs)
	if (process.env.CI) {
		console.log("Skipping local checks (CI already validated).\n");
	} else {
		console.log("Running checks...");
		await $`bun run check`;
		console.log();
	}

	// Match the pre-commit hook's formatting before hashing the generated files.
	await $`./node_modules/.bin/biome check --write --no-errors-on-unmatched ${releaseCorpusFiles}`;
	await recordReleaseCorpus(process.cwd(), `v${version}`);

	await prepareReleaseTuiEvidence();

	console.log("Committing version bump and verified evidence…");
	await $`git add .`;
	const staged = (await $`git diff --cached --name-only`.text()).trim();
	// Only version changes and evidence verified by release preparation may be staged.
	const unexpected = stagedPathsOutsideVersionBump(staged.split("\n"), true, true);
	if (unexpected.length > 0) {
		console.error("Error: the version bump staged files outside the version bump and verified release evidence allowlist:");
		for (const changedPath of unexpected) console.error(`  ${changedPath}`);
		console.error("\nInspect the unexpected paths before generating a new release commit.");
		console.error("a generator run by `bun run check` has probably rewritten committed content.");
		await $`git reset`;
		await $`git checkout main`;
		await $`git branch -D ${branch}`;
		process.exit(1);
	}

	const issueNumber = await ensureReleaseIssue(version, commits);
	await $`git commit -m ${`chore: bump version to v${version}\n\nCloses #${issueNumber}`}`;

	// Verify the committed content after hooks have had a chance to change it.
	await $`git diff --exit-code HEAD -- ${releaseCorpusReceipt} ${releaseCorpusFiles}`;
	await verifyReleaseCorpus(process.cwd(), `v${version}`);
	await $`${process.execPath} ${tuiLedgerScript}`;
	await $`git diff --exit-code HEAD -- ${releaseTuiEvidenceFiles}`;
	await $`${process.execPath} ${tuiAuditScript} --check`;

	console.log(`Pushing ${branch} to origin…`);
	await $`git push --set-upstream origin ${branch}`;

	console.log("Opening release PR…");
	const body = releasePRBody(version, commits, issueNumber);
	const title = `chore: bump version to v${version}`;
	const prUrl = (
		await withGitHubBody(["pr", "create", "--base", "main", "--head", branch, "--title", title], body, runGitHub)
	).trim();
	console.log(`  ${prUrl}`);

	const number = Number(/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/([1-9]\d*)$/.exec(prUrl)?.[1]);
	if (!validIssueNumber(number)) throw new Error("Malformed release PR creation response");
	const head = (await $`git rev-parse HEAD`.text()).trim();
	await ensureReleaseMerge({ number, head });
	console.log();
	console.log(`=== Release PR opened for v${version} ===`);
	console.log("Once CI passes and the PR squash-merges, tag-on-version-bump.yml will push the git tag,");
	console.log("triggering the downstream release chain.");
}

async function cmdRelease(
	version: string,
	commits: string[] = [],
	reconciled = false,
): Promise<void> {
	console.log("\n=== Release Script ===\n");

	// 1. Pre-flight checks
	console.log("Pre-flight checks...");

	const branch = await $`git branch --show-current`.text();
	if (branch.trim() !== "main") {
		console.error(`Error: Must be on main branch (currently on '${branch.trim()}')`);
		process.exit(1);
	}
	console.log("  On main branch");

	const status = await $`git status --porcelain`.text();
	if (status.trim()) {
		console.error("Error: Uncommitted changes detected. Commit or stash first.");
		console.error(status);
		process.exit(1);
	}
	console.log("  Working directory clean");

	const latestTag = (await $`git describe --tags --abbrev=0 --match ${"v*"}`.text().catch(() => "")).trim();
	if (latestTag) {
		if (compareVersions(version, latestTag) <= 0) {
			console.error(`Error: Version ${version} must be greater than latest tag ${latestTag}`);
			process.exit(1);
		}
		console.log(`  Version ${version} > ${latestTag}\n`);
	} else {
		console.log(`  No existing tags found. Creating initial release v${version}\n`);
	}

	if (!reconciled) {
		const [open, mainOid] = await Promise.all([listOpenReleasePRs(), readDefaultBranchOid()]);
		const existing = open.find(pr => pr.version === version);
		if (existing) {
			if (existing.baseRefOid !== mainOid) throw new Error(`Release PR #${existing.number} must be regenerated from main`);
			await ensureReleaseMerge(existing);
			return;
		}
		if ((await $`git rev-parse HEAD`.text()).trim() !== mainOid) {
			throw new Error("Release preparation requires the current main commit");
		}
	}

	// 2. Apply file mutations (package.json, Cargo.toml, lockfiles, CHANGELOGs)
	await applyVersionBumpToFiles(version);

	// 3. Open release PR (branch, commit, push, gh pr create, auto-merge)
	await openReleasePR(version, commits);
}

// =============================================================================
// Auto version detection from conventional commits
// =============================================================================

type BumpType = "major" | "minor" | "patch" | "none";

function classifyCommit(message: string): BumpType {
	const firstLine = message.split("\n")[0]!;

	// Check for breaking changes (! after type or BREAKING CHANGE in body)
	if (/^[a-z]+(\(.+\))?!:/.test(firstLine) || message.includes("BREAKING CHANGE")) {
		return "major";
	}

	const typeMatch = firstLine.match(/^([a-z]+)(\(.+\))?:/);
	if (!typeMatch) return "none";

	const type = typeMatch[1]!;
	switch (type) {
		case "feat":
			return "minor";
		case "fix":
		case "perf":
			return "patch";
		default:
			return "none";
	}
}

function bumpVersion(current: string, bump: BumpType): string {
	const [major, minor, patch] = parseVersion(current);
	switch (bump) {
		case "major":
			return `${major + 1}.0.0`;
		case "minor":
			return `${major}.${minor + 1}.0`;
		case "patch":
			return `${major}.${minor}.${patch + 1}`;
		default:
			return current;
	}
}

async function detectVersionBump(): Promise<{ version: string; bump: BumpType; commits: string[] } | null> {
	let latestTag = (await $`git describe --tags --abbrev=0 --match ${"v*"}`.text().catch(() => "")).trim();
	let currentVersion: string;
	let hasRealTag = false;

	if (latestTag) {
		currentVersion = latestTag.replace(/^v/, "");
		hasRealTag = true;
	} else {
		// No reachable tags — bootstrap from package.json version
		const codingAgentPkg = await Bun.file("packages/coding-agent/package.json").json();
		currentVersion = codingAgentPkg.version;
		latestTag = `v${currentVersion}`;
		console.log(`No reachable tags found. Bootstrapping from package.json version: ${currentVersion}`);
	}

	const logRange = hasRealTag ? `${latestTag}..HEAD` : "HEAD~50..HEAD";
	const log = (await $`git log ${logRange} --format=%B---COMMIT_SEP---`.text()).trim();

	if (!log) {
		return null;
	}

	const commitMessages = log
		.split("---COMMIT_SEP---")
		.map(m => m.trim())
		.filter(Boolean);

	let highestBump: BumpType = "none";
	const releasableCommits: string[] = [];

	for (const msg of commitMessages) {
		const bump = classifyCommit(msg);
		if (bump !== "none") {
			releasableCommits.push(msg.split("\n")[0]!);
			if (bump === "major" || (bump === "minor" && highestBump !== "major") || (bump === "patch" && highestBump === "none")) {
				highestBump = bump;
			}
		}
	}

	if (highestBump === "none") {
		return null;
	}

	return {
		version: bumpVersion(currentVersion, highestBump),
		bump: highestBump,
		commits: releasableCommits,
	};
}

/** Self-healing auto-release decision. A transient tag-push failure (e.g. HTTP 500 on
 * `git push origin v<target>`) can leave the repo bumped-in-tree but UNTAGGED. On the
 * next push `auto-release` recomputes the same `target`, the version bump is a no-op,
 * and the empty `git commit` would crash-loop the release job. This pure function maps
 * (target, inRepoVersion, tagExists) to the action the auto-release path should take:
 *   - "release"          → target advances past the in-repo version; do the bump + PR.
 *   - "already-released" → target already shipped (bumped AND tagged); nothing to do.
 *   - "bumped-untagged"  → bumped in-tree but tag missing; the tag workflow needs a
 *                          re-run — do NOT open an empty release PR. */
export type ReleaseAction = "release" | "already-released" | "bumped-untagged";
export function classifyReleaseAction(opts: {
	target: string; // computed next version, no leading v
	inRepoVersion: string; // current packages/coding-agent/package.json version
	tagExists: boolean; // whether tag v<target> already exists (local or origin)
}): ReleaseAction {
	if (opts.target !== opts.inRepoVersion) return "release";
	return opts.tagExists ? "already-released" : "bumped-untagged";
}

export type OpenReleasePR = {
	version: string;
	baseRefOid: string;
};

/** Idempotent reconcile plan for the set of open `release/vX.Y.Z` PRs. There must be
 * exactly ONE canonical next version (or none): any open release PR whose version
 * isn't `target`, or whose recorded base no longer matches the default branch, is a
 * stale/superseded phantom and must be closed. The target is created only when a
 * current target PR isn't already open. Pure + deterministic — running it repeatedly
 * on the same inputs always yields the same plan, so `auto-release` converges instead
 * of retaining a release generated before newer commits merged. */
export function planReleaseReconcile(opts: {
	openReleasePRs: OpenReleasePR[];
	target: string | null;
	currentMainOid: string;
}): {
	toCreate: string | null;
	toClose: string[];
} {
	const currentTargetOpen = opts.openReleasePRs.some(
		pr => pr.version === opts.target && pr.baseRefOid === opts.currentMainOid,
	);
	const toClose = opts.openReleasePRs
		.filter(pr => pr.version !== opts.target || pr.baseRefOid !== opts.currentMainOid)
		.map(pr => pr.version);
	const toCreate = opts.target && !currentTargetOpen ? opts.target : null;
	return { toCreate, toClose };
}

/** Release PRs that can no longer represent current main and must be invalidated
 * before their already-green checks allow auto-merge. */
export function planStaleReleaseInvalidation(opts: {
	openReleasePRs: OpenReleasePR[];
	currentMainOid: string;
}): string[] {
	return opts.openReleasePRs.filter(pr => pr.baseRefOid !== opts.currentMainOid).map(pr => pr.version);
}

/** Current in-repo version from the canonical package.json (no leading v). */
async function readInRepoVersion(): Promise<string> {
	const pkg = await Bun.file("packages/coding-agent/package.json").json();
	return String(pkg.version).replace(/^v/, "");
}

/** Whether tag `v<version>` already exists locally or on origin (best-effort). */
async function tagExists(version: string): Promise<boolean> {
	const local = await $`git rev-parse -q --verify refs/tags/v${version}`.quiet().nothrow();
	if (local.exitCode === 0) return true;
	const remote = (await $`git ls-remote --tags origin refs/tags/v${version}`.quiet().nothrow().text()).trim();
	return remote.length > 0;
}

/** Actionable guidance when the repo is bumped-in-tree but tag `v<version>` is missing
 * (a likely transient tag-push failure). Printed by both the auto-release guard and the
 * openReleasePR empty-stage defense so the operator sees the same remediation either way. */
function bumpedUntaggedGuidance(version: string): string {
	return [
		`v${version} is already bumped in-tree but tag v${version} is missing`,
		"  (likely a transient tag-push failure in tag-on-version-bump.yml).",
		"  Remediate: re-run the \"Tag on version bump\" workflow via workflow_dispatch",
		`  with commit_sha set to the "chore: bump version to v${version}" bump commit.`,
		"  Not opening an empty release PR.",
	].join("\n");
}

type ReleaseCandidate = OpenReleasePR & { number: number; head: string };

const releaseQueueQuery = `query($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		defaultBranchRef { name target { oid } }
		mergeQueue(branch: "main") { entries(first: 1) { totalCount } }
		pullRequest(number: $number) {
			state
			headRefOid
			baseRefName
			autoMergeRequest { enabledAt }
			mergeQueueEntry { id }
			commits(last: 1) { nodes { commit {
				oid
				parents(first: 1) { totalCount nodes { oid } }
				statusCheckRollup { contexts(first: 100) {
					pageInfo { hasNextPage }
					nodes {
						... on CheckRun { name status conclusion checkSuite { app { databaseId } } }
					}
				} }
			} } }
		}
	}
}`;

const releaseQueueBudget = 30 * 60_000;
const releaseRequiredChecks = ["Check linked issues", "lint / Lint Code Base", "lint / Shell Unit Tests"];
const passingCheckConclusions = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

type QueueCheck = {
	name?: string;
	status?: string;
	conclusion?: string;
	checkSuite?: { app?: { databaseId?: number } };
};

export async function ensureReleaseMerge(
	pr: Pick<ReleaseCandidate, "number" | "head">,
	run: RunGitHub = runGitHub,
	timing = { now: Date.now, wait: (milliseconds: number) => Bun.sleep(milliseconds) },
): Promise<"queued" | "stale"> {
	const deadline = timing.now() + releaseQueueBudget;
	while (true) {
		const { data } = JSON.parse(await run([
			"api", "graphql", "-f", `query=${releaseQueueQuery}`,
			"-F", "owner={owner}", "-F", "repo={repo}", "-F", `number=${pr.number}`,
		]));
		const repository = data?.repository;
		const current = repository?.pullRequest;
		if (!current || current.headRefOid !== pr.head || current.baseRefName !== "main") {
			throw new Error(`Release PR #${pr.number} is no longer at the verified head ${pr.head} on main`);
		}
		if (current.state === "MERGED") return "queued";
		if (current.state !== "OPEN") throw new Error(`Release PR #${pr.number} is no longer open at ${pr.head}`);
		const base = repository.defaultBranchRef?.target?.oid;
		const queued = repository.mergeQueue?.entries?.totalCount;
		const commit = current.commits?.nodes?.[0]?.commit;
		if (repository.defaultBranchRef?.name !== "main" || !base || !Number.isSafeInteger(queued) ||
			queued < 0 || commit?.oid !== pr.head || !Number.isSafeInteger(commit.parents?.totalCount)) {
			throw new Error(`Cannot verify queue, main, and bump commit for release PR #${pr.number} at ${pr.head}`);
		}
		const parent = commit.parents.totalCount === 1 ? commit.parents.nodes?.[0]?.oid : undefined;
		const receipt = `Release PR #${pr.number}: base=${base} head=${pr.head} parent=${parent ?? "no sole parent"}`;
		// Cancel legacy deferred submission paths. A new release enters only after the final read below.
		if (current.autoMergeRequest && !current.mergeQueueEntry) {
			await run(["pr", "merge", String(pr.number), "--disable-auto", "--match-head-commit", pr.head]);
		}
		if (parent !== base) {
			console.log(`${receipt}; stale bump handed to reconciliation on current main.`);
			return "stale";
		}
		if (current.mergeQueueEntry) {
			console.log(`${receipt}; already queued.`);
			return "queued";
		}
		const contexts = commit.statusCheckRollup?.contexts;
		if (contexts?.pageInfo?.hasNextPage) {
			throw new Error(`${receipt}; required checks could not be verified within the check response.`);
		}
		const nodes: QueueCheck[] = contexts?.nodes ?? [];
		const waiting = releaseRequiredChecks.filter(name => {
			const checks = nodes.filter(check => check?.name === name && check.checkSuite?.app?.databaseId === 15368);
			return checks.length === 0 || checks.some(check =>
				check.status !== "COMPLETED" || !passingCheckConclusions.has(check.conclusion ?? ""),
			);
		});
		const remaining = deadline - timing.now();
		if (remaining > 0 && !current.autoMergeRequest && queued === 0 && waiting.length === 0) {
			console.log(`${receipt}; enqueueing the verified head.`);
			await run(["pr", "merge", String(pr.number), "--match-head-commit", pr.head]);
			return "queued";
		}
		const reason = [
			queued > 0 ? `${queued} queue entries ahead` : "",
			waiting.length ? `required checks awaiting success: ${waiting.join(", ")}` : "",
			current.autoMergeRequest ? "legacy auto-merge request was being disabled" : "",
		].filter(Boolean).join("; ");
		if (remaining <= 0) throw new Error(`${receipt}; 30-minute queue wait expired: ${reason || "readiness arrived after the deadline"}`);
		await timing.wait(Math.min(15_000, remaining));
	}
}

/** Use the bump commit's single parent. GitHub's reported PR base moves with main. */
export async function listOpenReleasePRs(
	run: RunGitHub = runGitHub,
	configuredLogin = process.env.RELEASE_AUTOMATION_LOGIN,
): Promise<ReleaseCandidate[]> {
	const prs = JSON.parse(await run([
		"pr", "list", "--base", "main", "--state", "open", "--limit", "100",
		"--json", "number,headRefName,headRefOid,isCrossRepository,author,title,body",
	])) as {
		number: number;
		headRefName: string;
		headRefOid: string;
		isCrossRepository: boolean;
		author: { login: string } | null;
		title: string;
		body: string;
	}[];
	const sameRepo = prs.filter(pr => !pr.isCrossRepository && /^release\/v\d+\.\d+\.\d+$/.test(pr.headRefName));
	if (sameRepo.length === 0) return [];
	const login = configuredLogin || (await run(["api", "user", "--jq", ".login"])).trim();
	return Promise.all(sameRepo.filter(pr => pr.author?.login === login).map(async pr => {
		const version = pr.headRefName.slice("release/v".length);
		if (pr.title !== `chore: bump version to v${version}` ||
			!pr.body.startsWith("Automated release PR generated by `scripts/release.ts`.")) {
			throw new Error(`Release PR #${pr.number} has invalid generated release metadata`);
		}
		const commit = JSON.parse(await run(["api", `repos/{owner}/{repo}/git/commits/${pr.headRefOid}`]));
		if (commit.sha !== pr.headRefOid || !Array.isArray(commit.parents)) {
			throw new Error(`Could not verify release PR #${pr.number} commit ${pr.headRefOid}`);
		}
		return {
			version, number: pr.number, head: pr.headRefOid,
			baseRefOid: commit.parents.length === 1 ? commit.parents[0].sha : "",
		};
	}));
}

/** Current default-branch commit queried from GitHub, independent of local checkout state. */
async function readDefaultBranchOid(): Promise<string> {
	const endpoint = "repos/{owner}/{repo}/branches/main";
	const oid = (await $`gh api ${endpoint} --jq .commit.sha`.text()).trim();
	if (!oid) throw new Error("GitHub returned an empty default-branch commit OID");
	return oid;
}

/** Close a stale/superseded release PR and delete its branch before replacement. */
async function closeStaleReleasePR(pr: ReleaseCandidate): Promise<void> {
	console.log(`Superseding stale release PR #${pr.number} (release/v${pr.version})…`);
	const head = (await $`gh pr view ${pr.number} --json headRefOid --jq .headRefOid`.text()).trim();
	if (head !== pr.head) throw new Error(`Release PR #${pr.number} changed during reconciliation`);
	await $`gh pr close ${pr.number} --delete-branch --comment ${"Superseded by the canonical auto-release target (idempotent reconcile); these commits are covered by a newer release PR or an already-published tag."}`;
}

async function cmdInvalidateStaleReleasePRs(): Promise<void> {
	console.log("\n=== Invalidate Stale Release PRs ===\n");
	const [openReleasePRs, currentMainOid] = await Promise.all([listOpenReleasePRs(), readDefaultBranchOid()]);
	const staleVersions = planStaleReleaseInvalidation({ openReleasePRs, currentMainOid });
	if (staleVersions.length === 0) {
		console.log("No stale release PRs found.");
		return;
	}
	for (const pr of openReleasePRs) {
		if (staleVersions.includes(pr.version)) await closeStaleReleasePR(pr);
	}
}

async function cmdAutoRelease(): Promise<void> {
	console.log("\n=== Auto Release Detection ===\n");

	const result = await detectVersionBump();
	const target = result?.version ?? null;

	// Idempotent reconcile: converge to exactly one canonical release PR (or none),
	// closing any stale/phantom release PRs a prior run left behind. Deterministic —
	// re-running with the same repo state yields the same open-release-PR set, so a
	// stranded conflicting release branch is cleaned programmatically, not by hand.
	const [openReleasePRs, currentMainOid] = await Promise.all([listOpenReleasePRs(), readDefaultBranchOid()]);
	if ((await $`git rev-parse HEAD`.text()).trim() !== currentMainOid) {
		console.log("A newer main commit owns release reconciliation.");
		return;
	}
	const plan = planReleaseReconcile({ openReleasePRs, target, currentMainOid });
	for (const pr of openReleasePRs) {
		if (plan.toClose.includes(pr.version)) await closeStaleReleasePR(pr);
	}

	if (!result) {
		console.log("No releasable changes since last tag. No release PR needed.");
		process.exit(0);
	}

	console.log(`Detected ${result.bump} bump → v${result.version}`);
	console.log(`Releasable commits (${result.commits.length}):`);
	for (const c of result.commits) {
		console.log(`  - ${c}`);
	}
	console.log();

	// Self-heal: if the computed target already equals the in-repo version, the bump was
	// already applied. Either it fully shipped (tag present → nothing to do) or the tag
	// push failed transiently (tag missing → guide the operator, never open an empty PR).
	const inRepoVersion = await readInRepoVersion();
	const action = classifyReleaseAction({
		target: result.version,
		inRepoVersion,
		tagExists: await tagExists(result.version),
	});
	if (action === "already-released") {
		console.log(`v${result.version} already released — nothing to do.`);
		process.exit(0);
	}
	if (action === "bumped-untagged") {
		console.log(bumpedUntaggedGuidance(result.version));
		process.exit(0);
	}

	if (plan.toCreate) {
		await cmdRelease(result.version, result.commits, true);
	} else {
		const current = openReleasePRs.find(pr => pr.version === result.version && pr.baseRefOid === currentMainOid);
		if (!current) throw new Error("Release reconciliation did not identify the current PR");
		await ensureReleaseMerge(current);
	}
}

// =============================================================================
// Main
// =============================================================================

// Guarded so the module can be imported by tests (planReleaseReconcile) without
// running the CLI dispatch; only executes when invoked directly (`bun scripts/…`).
if (import.meta.main) {
	const arg = process.argv[2];

	if (!arg) {
		console.error("Usage:");
		console.error("  bun scripts/release.ts <version>   Open a release PR that bumps to <version>");
		console.error("  bun scripts/release.ts auto        Detect version from conventional commits + open release PR");
		console.error("  bun scripts/release.ts invalidate-stale  Close release PRs not based on current main");
		console.error("  bun scripts/release.ts watch       Watch CI for current commit");
		process.exit(1);
	}

	if (arg === "watch") {
		await cmdWatch();
	} else if (arg === "invalidate-stale") {
		await cmdInvalidateStaleReleasePRs();
	} else if (arg === "auto") {
		await cmdAutoRelease();
	} else if (/^\d+\.\d+\.\d+/.test(arg)) {
		await cmdRelease(arg);
	} else {
		console.error(`Unknown command or invalid version: ${arg}`);
		console.error("Usage:");
		console.error("  bun scripts/release.ts <version>   Open a release PR that bumps to <version>");
		console.error("  bun scripts/release.ts auto        Detect version from conventional commits + open release PR");
		console.error("  bun scripts/release.ts invalidate-stale  Close release PRs not based on current main");
		console.error("  bun scripts/release.ts watch       Watch CI for current commit");
		process.exit(1);
	}
}

/**
 * Staged paths a version bump has no business touching.
 *
 * The bump rewrites version fields in manifests and whatever the lockfiles then need. Anything else in a
 * release commit arrived by accident — in practice from a generator that `bun run check` runs just before
 * `git add .` (#2578).
 *
 * Allowed by shape rather than by an enumerated list, so adding a workspace package does not need a change
 * here: manifests (`package.json`, `Cargo.toml`), lockfiles, and changelogs, at any depth.
 * Only release preparation can add verified corpus and TUI evidence.
 */
export function stagedPathsOutsideVersionBump(
	stagedPaths: readonly string[],
	verifiedCorpus = false,
	verifiedTuiEvidence = false,
): string[] {
	const allowed = new Set<string>(verifiedCorpus ? [...releaseCorpusFiles, releaseCorpusReceipt] : []);
	if (verifiedTuiEvidence) for (const path of releaseTuiEvidenceFiles) allowed.add(path);
	return stagedPaths.map(entry => entry.trim()).filter(entry => entry !== "" && !isVersionBumpPath(entry) && !allowed.has(entry));
}

export function isKnownBunLauncherModeOnlyChange(summary: string, numstat: string): boolean {
	return (
		summary.trim() === `mode change 100644 => 100755 ${bunLauncher}` &&
		numstat.trim() === `0\t0\t${bunLauncher}`
	);
}

function isVersionBumpPath(stagedPath: string): boolean {
	const normalized = stagedPath.replace(/\\/g, "/");
	const fileName = normalized.slice(normalized.lastIndexOf("/") + 1);
	return [
		"package.json",
		"Cargo.toml",
		"Cargo.lock",
		"bun.lock",
		"bun.lockb",
		"package-lock.json",
		"CHANGELOG.md",
	].includes(fileName);
}
