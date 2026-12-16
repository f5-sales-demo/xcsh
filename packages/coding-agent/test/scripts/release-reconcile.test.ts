import { describe, expect, it } from "bun:test";
import {
	ensureReleaseMerge,
	listOpenReleasePRs,
	planReleaseReconcile,
	planStaleReleaseInvalidation,
} from "../../../../scripts/release";

/**
 * Idempotent auto-release reconcile (#deterministic-ci).
 *
 * `auto-release` runs `release.ts auto` on each non-chore main push. Running it for
 * a fix (→ patch) and then a feat (→ minor) used to leave TWO release branches
 * (e.g. v19.62.1 AND v19.63.0); when the patch merged first, the minor was stranded
 * as a CONFLICTING phantom. There must be exactly ONE canonical next version (or
 * none), so `planReleaseReconcile` closes every open release PR that isn't the
 * target and creates the target only when it isn't already open. Pure + deterministic:
 * the same (open PRs, target) always yields the same plan, so re-running converges.
 */
describe("planReleaseReconcile", () => {
	const currentMainOid = "main-current";
	const openReleasePR = (version: string, baseRefOid = currentMainOid) => ({ version, baseRefOid });

	it("closes stale phantom release PRs, keeps/creates only the canonical target", () => {
		// The exact bug: v19.63.0 stranded after v19.62.1 shipped the same commits.
		expect(
			planReleaseReconcile({
				openReleasePRs: [openReleasePR("19.63.0")],
				target: "19.62.2",
				currentMainOid,
			}),
		).toEqual({
			toCreate: "19.62.2",
			toClose: ["19.63.0"],
		});
	});

	it("creates the target when no release PR is open", () => {
		expect(planReleaseReconcile({ openReleasePRs: [], target: "19.62.2", currentMainOid })).toEqual({
			toCreate: "19.62.2",
			toClose: [],
		});
	});

	it("is idempotent when the target PR was created from current main", () => {
		expect(
			planReleaseReconcile({
				openReleasePRs: [openReleasePR("19.62.2")],
				target: "19.62.2",
				currentMainOid,
			}),
		).toEqual({
			toCreate: null,
			toClose: [],
		});
	});

	it("closes and recreates a same-target PR created from stale main", () => {
		expect(
			planReleaseReconcile({
				openReleasePRs: [openReleasePR("19.62.2", "main-before-new-fix")],
				target: "19.62.2",
				currentMainOid,
			}),
		).toEqual({
			toCreate: "19.62.2",
			toClose: ["19.62.2"],
		});
	});

	it("no releasable commits (target null) → closes ALL open release PRs (phantoms), creates nothing", () => {
		expect(
			planReleaseReconcile({
				openReleasePRs: [openReleasePR("19.63.0"), openReleasePR("19.62.2")],
				target: null,
				currentMainOid,
			}),
		).toEqual({
			toCreate: null,
			toClose: ["19.63.0", "19.62.2"],
		});
	});

	it("closes multiple stale versions while keeping the canonical one open", () => {
		expect(
			planReleaseReconcile({
				openReleasePRs: [openReleasePR("19.62.2"), openReleasePR("19.63.0"), openReleasePR("20.0.0")],
				target: "19.62.2",
				currentMainOid,
			}),
		).toEqual({ toCreate: null, toClose: ["19.63.0", "20.0.0"] });
	});
});

describe("planStaleReleaseInvalidation", () => {
	it("closes only release PRs created from an older main commit", () => {
		expect(
			planStaleReleaseInvalidation({
				openReleasePRs: [
					{ version: "19.105.4", baseRefOid: "main-before-fix" },
					{ version: "19.105.5", baseRefOid: "main-current" },
				],
				currentMainOid: "main-current",
			}),
		).toEqual(["19.105.4"]);
	});

	it("is a no-op when every open release PR is based on current main", () => {
		expect(
			planStaleReleaseInvalidation({
				openReleasePRs: [{ version: "19.105.5", baseRefOid: "main-current" }],
				currentMainOid: "main-current",
			}),
		).toEqual([]);
	});
});

describe("release queue handoff", () => {
	const head = "b".repeat(40);
	const pr = { number: 42, head };

	for (const [description, autoMergeRequest, mergeQueueEntry] of [
		["new or stranded", null, null],
		["auto-merge pending", { enabledAt: "2026-12-16T00:00:00Z" }, null],
		["already queued", null, { id: "queue-entry" }],
	] as const) {
		it(`handles a ${description} release PR at its verified head`, async () => {
			const mutations: string[][] = [];
			await ensureReleaseMerge(pr, async args => {
				if (args[0] === "api") {
					return JSON.stringify({
						data: {
							repository: {
								pullRequest: { state: "OPEN", headRefOid: head, autoMergeRequest, mergeQueueEntry },
							},
						},
					});
				}
				mutations.push(args);
				return "";
			});
			expect(mutations).toEqual(
				autoMergeRequest || mergeQueueEntry
					? []
					: [["pr", "merge", "42", "--squash", "--auto", "--match-head-commit", head]],
			);
		});
	}

	it("rejects a closed PR or changed head before enqueueing", async () => {
		for (const pullRequest of [
			{ state: "CLOSED", headRefOid: head },
			{ state: "OPEN", headRefOid: "c".repeat(40) },
		]) {
			await expect(
				ensureReleaseMerge(pr, async args => {
					expect(args[0]).toBe("api");
					return JSON.stringify({ data: { repository: { pullRequest } } });
				}),
			).rejects.toThrow("no longer open");
		}
	});

	it("reconciles against the authenticated bump commit's parent", async () => {
		const current = "a".repeat(40);
		const parent = "c".repeat(40);
		const release = {
			number: 42,
			headRefName: "release/v26.14.1",
			headRefOid: head,
			isCrossRepository: false,
			author: { login: "release-bot" },
			title: "chore: bump version to v26.14.1",
			body: "Automated release PR generated by `scripts/release.ts`.",
			baseRefOid: current,
		};
		const commits: string[] = [];
		const openReleasePRs = await listOpenReleasePRs(async args => {
			if (args[0] === "pr") {
				return JSON.stringify([
					release,
					{ ...release, number: 43, isCrossRepository: true },
					{ ...release, number: 44, author: { login: "other" } },
				]);
			}
			commits.push(args[1]!);
			return JSON.stringify({ sha: head, parents: [{ sha: parent }] });
		}, "release-bot");
		expect(commits).toEqual([`repos/{owner}/{repo}/git/commits/${head}`]);
		expect(openReleasePRs).toEqual([{ number: 42, version: "26.14.1", head, baseRefOid: parent }]);
		expect(planReleaseReconcile({ openReleasePRs, target: "26.14.1", currentMainOid: current })).toEqual({
			toClose: ["26.14.1"],
			toCreate: "26.14.1",
		});
	});
});
