import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parse } from "yaml";
import { ensureTagReleaseRun } from "../../../../scripts/ci-ensure-tag-release-run";

/**
 * The tagging workflow's real post-condition (#2487).
 *
 * `git push origin <tag>` exiting 0 does NOT mean the release chain will fire.
 * On 2026-07-27 v19.96.0 was tagged and never released: the first push attempt
 * half-succeeded — GitHub wrote the ref, then failed with
 * `fatal error in commit_refs` and reported `[remote rejected]` — so **no push
 * event was emitted**. The retry five seconds later found the ref already there
 * and printed `Everything up-to-date`, which the `until` loop read as success.
 * The workflow exited 0 announcing a chain that never fired.
 *
 * Worse, the state is unrecoverable by re-running: the duplicate-tag guard sees
 * the tag on origin and skips the push, so nothing ever emits an event again.
 *
 * So the post-condition to wait on is not "push exited 0" but "a CI run exists
 * for refs/tags/<tag>" — and when it is missing, the chain must be dispatched
 * explicitly rather than assumed. Same rule as #2364/#2463: wait on the thing
 * you actually need, never on a proxy for it.
 */

type Call = string;

function harness(runCounts: number[], opts: { dispatchThrows?: boolean; afterDispatch?: number[] } = {}) {
	const calls: Call[] = [];
	const before = [...runCounts];
	const after = [...(opts.afterDispatch ?? [])];
	let dispatched = false;
	return {
		calls,
		deps: {
			countRuns: async () => {
				calls.push("count");
				const queue = dispatched ? after : before;
				return queue.length > 0 ? (queue.shift() as number) : 0;
			},
			dispatch: async () => {
				calls.push("dispatch");
				dispatched = true;
				if (opts.dispatchThrows) throw new Error("dispatch refused");
			},
			sleep: async () => {
				calls.push("sleep");
			},
			log: () => {},
		},
	};
}

const FAST = { pollAttempts: 3, pollDelayMs: 0, confirmAttempts: 2 };

describe("ensureTagReleaseRun waits on 'a run exists', not on 'push exited 0' (#2487)", () => {
	it("reports already-fired without dispatching when the run is already there", async () => {
		const h = harness([1]);
		const out = await ensureTagReleaseRun("v1.2.3", h.deps, FAST);
		expect(out.status).toBe("already-fired");
		expect(h.calls).not.toContain("dispatch");
	});

	it("tolerates event lag: polls until the run shows up, still without dispatching", async () => {
		// GitHub can take a moment to register the run; absence on the first look
		// is not yet evidence the event was dropped.
		const h = harness([0, 0, 1]);
		const out = await ensureTagReleaseRun("v1.2.3", h.deps, FAST);
		expect(out.status).toBe("already-fired");
		expect(h.calls).not.toContain("dispatch");
	});

	it("dispatches the chain when the push emitted no event at all", async () => {
		// The v19.96.0 case: tag present, zero runs, forever.
		const h = harness([0, 0, 0], { afterDispatch: [1] });
		const out = await ensureTagReleaseRun("v19.96.0", h.deps, FAST);
		expect(out.status).toBe("dispatched");
		expect(h.calls.filter(c => c === "dispatch")).toHaveLength(1);
	});

	it("fails loudly when even the dispatch produces no run", async () => {
		const h = harness([0, 0, 0], { afterDispatch: [0, 0] });
		const out = await ensureTagReleaseRun("v19.96.0", h.deps, FAST);
		expect(out.status).toBe("failed");
	});

	it("fails loudly when the dispatch itself is refused", async () => {
		const h = harness([0, 0, 0], { dispatchThrows: true });
		const out = await ensureTagReleaseRun("v19.96.0", h.deps, FAST);
		expect(out.status).toBe("failed");
		expect(out.detail).toContain("dispatch refused");
	});

	it("never dispatches twice", async () => {
		const h = harness([0, 0, 0], { afterDispatch: [0, 0] });
		await ensureTagReleaseRun("v19.96.0", h.deps, FAST);
		expect(h.calls.filter(c => c === "dispatch")).toHaveLength(1);
	});

	it("reports how many polls it took, so a slow event is visible in the log", async () => {
		const h = harness([0, 1]);
		const out = await ensureTagReleaseRun("v1.2.3", h.deps, FAST);
		expect(out.status).toBe("already-fired");
		expect(out.polls).toBe(2);
	});
});

describe("the tagging workflow is wired to the check (#2487)", () => {
	const workflow = async () =>
		await fs.readFile(path.join(import.meta.dir, "../../../../.github/workflows/tag-on-version-bump.yml"), "utf8");

	it.each([
		["ordinary main push", "push", "chore: retire the Intel benchmark", false],
		["version-bump push", "push", "chore: bump version to v1.2.3 (#123)", true],
		["manual dispatch", "workflow_dispatch", undefined, true],
	] as const)("%s gates both toolchain selection and tagging", async (_, event, message, shouldRun) => {
		const { on, jobs } = parse(await workflow()) as {
			on: { push: { branches: string[] }; workflow_dispatch?: object };
			jobs: Record<"toolchains" | "tag", { if?: string }>;
		};
		expect(on.push.branches).toEqual(["main"]);
		expect(on).toHaveProperty("workflow_dispatch");

		// Read the two operands from each job's actual Actions condition.
		const guard =
			/^github\.event_name == '(?<dispatch>[^']+)' \|\| startsWith\(github\.event\.head_commit\.message, '(?<prefix>[^']+)'\)$/;
		for (const job of ["toolchains", "tag"] as const) {
			const operands = jobs[job].if?.match(guard)?.groups;
			if (!operands?.dispatch || !operands.prefix)
				throw new Error(`Missing or unexpected scheduling condition for ${job}`);
			const matchesBump = message?.toLowerCase().startsWith(operands.prefix.toLowerCase()) ?? false;
			expect(event === operands.dispatch || matchesBump).toBe(shouldRun);
		}
	});

	it("invokes the verification script", async () => {
		expect(await workflow()).toContain("bun scripts/ci-ensure-tag-release-run.ts");
	});

	it("runs the verification even when the duplicate-tag guard skipped the push", async () => {
		// The unrecoverable state IS the skip path: tag on origin, no event, and a
		// re-run skips the push and emits nothing. Gating the check on
		// `skip != 'true'` would reintroduce exactly the trap it exists to catch.
		const src = await workflow();
		const step = src.slice(src.indexOf("Verify the release chain actually fired"));
		expect(step).not.toContain("steps.guard.outputs.skip");
	});

	it("provisions the selected Bun release runtime in the bare checkout job", async () => {
		const source = await workflow();
		const setupAction = await fs.readFile(
			path.join(import.meta.dir, "../../../../.github/actions/setup-bun/action.yml"),
			"utf8",
		);
		expect(source).toContain("uses: $/.github/actions/setup-toolchains");
		expect(source).toContain("needs: [toolchains]");
		expect(source).toContain('tools: "bun"');
		expect(setupAction).toContain("scripts/install_selected_toolchain.py bun");
	});

	it("no longer claims the chain will fire merely because the push exited 0", async () => {
		expect(await workflow()).not.toContain("tag-gated release chain will now fire");
	});

	it("passes the tag through env rather than interpolating it into the shell", async () => {
		// Workflow-injection hygiene: the tag must reach the command as a quoted
		// shell variable supplied via `env:`, never as a GitHub expression expanded
		// directly into the run: body. Written as regexes so the assertion itself
		// does not embed a literal `${...}` (which reads as a broken JS template).
		const src = await workflow();
		const step = src.slice(src.indexOf("Verify the release chain actually fired"));
		expect(step).toMatch(/bun scripts\/ci-ensure-tag-release-run\.ts "\$\{TAG\}"/);
		expect(step.slice(0, step.indexOf("run:"))).toMatch(/env:\s*\n\s*GH_TOKEN:/);
		// No `${{ ... }}` inside the run: body.
		expect(step.slice(step.indexOf("run:"))).not.toMatch(/\$\{\{/);
	});
});

it("release Linux routing delegates only to the matching automatic tag run", async () => {
	const source = await fs.readFile(path.resolve(import.meta.dir, "../../../../.github/workflows/ci.yml"), "utf8");
	const workflow = Bun.YAML.parse(source) as {
		jobs: Record<
			string,
			{
				if?: string;
				needs: string[];
				outputs?: Record<string, string>;
				steps: { id?: string; if?: string; with: { script: string } }[];
			}
		>;
	};
	const toolchains = workflow.jobs.toolchains;
	const route = toolchains.steps.find(step => step.id === "tag-run");
	expect(toolchains.if).toBe("inputs.historical_release_tag == '' && inputs.historical_source_run_id == ''");
	expect(toolchains.outputs?.delegate).toContain("steps.tag-run.outputs.delegate");
	expect(route?.if).toContain("github.ref == 'refs/heads/main'");
	if (!route) throw new Error("The toolchain job must contain the release-only routing step");
	for (const job of ["image-runtime", "prepare-documentation-index", "test-rust"]) {
		expect(workflow.jobs[job].needs).toContain("toolchains");
	}

	const sha = "1".repeat(40);
	const tag = "v26.21.0";
	const repo = { owner: "f5-sales-demo", repo: "xcsh" };
	const matchingRun = {
		id: 500,
		path: ".github/workflows/ci.yml",
		head_branch: tag,
		head_sha: sha,
		event: "push",
		head_repository: { full_name: "f5-sales-demo/xcsh" },
		status: "in_progress",
		conclusion: null as string | null,
	};
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
	const check = new AsyncFunction("github", "context", "core", "Date", "setTimeout", route.with.script);
	const cases = [
		{ name: "push run", runs: [matchingRun], expected: true },
		{
			name: "successful run",
			runs: [{ ...matchingRun, status: "completed", conclusion: "success" }],
			expected: true,
		},
		{ name: "absent run", runs: [] },
		{ name: "wrong revision", runs: [{ ...matchingRun, head_sha: "2".repeat(40) }] },
		{ name: "wrong tag", runs: [{ ...matchingRun, head_branch: "v26.20.0" }] },
		{ name: "wrong workflow", runs: [{ ...matchingRun, path: ".github/workflows/container.yml" }] },
		{ name: "dispatch", runs: [{ ...matchingRun, event: "workflow_dispatch" }] },
		{ name: "failed run", runs: [{ ...matchingRun, status: "completed", conclusion: "failure" }] },
		{ name: "cancelled run", runs: [{ ...matchingRun, status: "completed", conclusion: "cancelled" }] },
		{ name: "wrong package version", runs: [matchingRun], packageVersion: "26.20.0" },
		{ name: "wrong tag target", runs: [matchingRun], target: "2".repeat(40) },
		{ name: "inexact subject", runs: [matchingRun], message: "chore: bump version to v26.21.0 draft" },
	];
	for (const scenario of cases) {
		let now = 0;
		let delegated = false;
		const github = {
			rest: {
				repos: {
					getContent: async () => ({
						data: {
							encoding: "base64",
							content: Buffer.from(
								JSON.stringify({ version: scenario.packageVersion ?? tag.slice(1) }),
							).toString("base64"),
						},
					}),
				},
				git: {
					getRef: async () => ({
						data: { ref: "refs/tags/" + tag, object: { type: "commit", sha: scenario.target ?? sha } },
					}),
				},
				actions: { listWorkflowRuns: async () => ({ data: { workflow_runs: scenario.runs } }) },
			},
		};
		await check(
			github,
			{
				sha,
				repo,
				payload: {
					head_commit: {
						id: sha,
						message: scenario.message ?? "chore: bump version to v26.21.0 (#6136)\n\nCloses #1",
					},
				},
			},
			{
				info() {},
				warning() {},
				setOutput(name: string, value: string) {
					delegated = name === "delegate" && value === "true";
				},
			},
			{ now: () => now },
			(resolve: () => void, delay: number) => {
				now += delay;
				resolve();
			},
		);
		expect(delegated, scenario.name).toBe(scenario.expected ?? false);
		if (scenario.name === "absent run") expect(now).toBe(240_000);
	}
});
