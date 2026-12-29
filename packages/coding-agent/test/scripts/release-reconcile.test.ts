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
	const base = "a".repeat(40);
	const pr = { number: 42, head };
	const checks = ["Check linked issues", "lint / Lint Code Base", "lint / Shell Unit Tests"];
	const merge = ["pr", "merge", "42", "--match-head-commit", head];

	function snapshot({
		main = base,
		headRefOid = head,
		parent = base,
		count = 0,
		ready = true,
		autoMergeRequest = null as { enabledAt: string } | null,
		mergeQueueEntry = null as { id: string } | null,
	} = {}) {
		return {
			data: {
				repository: {
					defaultBranchRef: { name: "main", target: { oid: main } },
					mergeQueue: { entries: { totalCount: count } },
					pullRequest: {
						state: "OPEN",
						baseRefName: "main",
						headRefOid,
						autoMergeRequest,
						mergeQueueEntry,
						commits: {
							nodes: [
								{
									commit: {
										oid: headRefOid,
										parents: { totalCount: 1, nodes: [{ oid: parent }] },
										statusCheckRollup: {
											contexts: {
												nodes: checks.map(name => ({
													name,
													status: ready ? "COMPLETED" : "IN_PROGRESS",
													conclusion: ready ? "SUCCESS" : null,
													checkSuite: { app: { databaseId: 15368 } },
												})),
											},
										},
									},
								},
							],
						},
					},
				},
			},
		};
	}
	function fixture(responses: ReturnType<typeof snapshot>[]) {
		let now = 0;
		const mutations: string[][] = [];
		return {
			mutations,
			run: async (args: string[]) => {
				if (args[0] === "api") return JSON.stringify(responses.shift() ?? snapshot({ ready: false }));
				mutations.push(args);
				return "";
			},
			timing: {
				now: () => now,
				wait: async (milliseconds: number) => {
					now += milliseconds;
				},
			},
		};
	}

	it("waits for required checks and an empty queue, then submits the exact head", async () => {
		const { mutations, run, timing } = fixture([snapshot({ ready: false }), snapshot({ count: 1 }), snapshot()]);
		expect(await ensureReleaseMerge(pr, run, timing)).toBe("queued");
		expect(timing.now()).toBe(30_000);
		expect(mutations).toEqual([merge]);
	});

	it("does not enqueue a bump after the queued predecessor moves main", async () => {
		const current = "c".repeat(40);
		const { mutations, run, timing } = fixture([snapshot({ count: 1 }), snapshot({ main: current })]);
		expect(await ensureReleaseMerge(pr, run, timing)).toBe("stale");
		expect(mutations).toEqual([]);
		const replacement = fixture([snapshot({ main: current, parent: current })]);
		expect(await ensureReleaseMerge(pr, replacement.run, replacement.timing)).toBe("queued");
		expect(replacement.mutations).toEqual([merge]);
	});

	it("fails closed on a changed PR head", async () => {
		const { mutations, run, timing } = fixture([
			snapshot({ ready: false }),
			snapshot({ headRefOid: "c".repeat(40) }),
		]);
		await expect(ensureReleaseMerge(pr, run, timing)).rejects.toThrow("no longer at the verified head");
		expect(mutations).toEqual([]);
	});

	it("disables deferred auto-merge and preserves an existing exact queue entry", async () => {
		const { mutations, run, timing } = fixture([
			snapshot({ autoMergeRequest: { enabledAt: "2026-12-16" } }),
			snapshot({ mergeQueueEntry: { id: "queue-entry" } }),
		]);
		expect(await ensureReleaseMerge(pr, run, timing)).toBe("queued");
		expect(mutations).toEqual([["pr", "merge", "42", "--disable-auto", "--match-head-commit", head]]);
	});

	it("includes the PR, pair and blocked checks in the bounded timeout", async () => {
		const { mutations, run, timing } = fixture([]);
		await expect(ensureReleaseMerge(pr, run, timing)).rejects.toThrow(
			`Release PR #42: base=${base} head=${head} parent=${base}; 30-minute queue wait expired: required checks`,
		);
		expect(timing.now()).toBe(30 * 60_000);
		expect(mutations).toEqual([]);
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
