import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CloudstatusReplayInput } from "../src/commands/cloudstatus-benchmark";
import type {
	CloudstatusModelResult,
	CloudstatusSummaryResult,
} from "../src/services/cloudstatus/anomaly-summary";
import { CLOUDSTATUS_SEED_REVISION } from "../src/services/cloudstatus/anomaly-summary";
import { type CloudstatusCase, developmentCases } from "./cloudstatus-fixtures";
import { median, nearestRankPercentile } from "./model-matrix-report";
import { benchmarkExecutableArgs } from "./model-scenarios";

type Assignment = {
	type: "assignment";
	family: string;
	seed: string;
	bound: boolean;
	unavailable: string[];
	configs: { id: string; model: string; api: string; tier: string; thinking: string; effort: string | null }[];
};

type Sample = Pick<CloudstatusSummaryResult, "text" | "picks"> & {
	type: "sample";
	case: string;
	config: string;
	round: number;
	warmup: boolean;
	model?: CloudstatusModelResult;
	eligible?: number;
	nativeReadMs: number;
	displayedMs: number;
};

type Grade = { recall: number; precision: number; critical: boolean };
type Measurement = ReturnType<typeof summarize>;

function average(values: number[]): number {
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function grade(fixture: CloudstatusCase, sample: Sample): Grade {
	const ids = new Set(sample.picks.map((item) => item.id));
	const missing = fixture.required.filter((id) => !ids.has(id));
	const irrelevant = [...ids].filter((id) => !fixture.relevant.includes(id));
	const wrongText =
		fixture.fragments?.some((fragment) => !sample.text.includes(fragment)) ||
		fixture.absent?.some((fragment) => sample.text.includes(fragment));
	const unexpectedText =
		!fixture.required.length && !fixture.relevant.length && !fixture.fragments?.length && Boolean(sample.text);
	const missingRequest = (sample.eligible ?? 0) > 0 && fixture.required.length <= 5 && !sample.model;
	const ineligibleRequest = !sample.eligible && Boolean(sample.model);
	const critical = Boolean(
		irrelevant.length || missing.length || wrongText || unexpectedText || ineligibleRequest,
	);
	return {
		recall:
			sample.model?.failure || missingRequest || wrongText
				? 0
				: fixture.required.length
					? 1 - missing.length / fixture.required.length
					: 1,
		precision:
			sample.model?.failure || missingRequest || wrongText
				? 0
				: ids.size
					? 1 - irrelevant.length / ids.size
					: 1,
		critical,
	};
}

function distribution(samples: Sample[], value: (sample: Sample) => number | undefined) {
	const values = samples
		.map(value)
		.filter((value): value is number => value !== undefined && Number.isFinite(value));
	return values.length ? { median: median(values), p95: nearestRankPercentile(values, 0.95) } : undefined;
}

function summarize(
	config: Assignment["configs"][number],
	samples: Sample[],
	cases: CloudstatusCase[],
	repeats: number,
) {
	const measured = samples.filter((sample) => sample.config === config.id && !sample.warmup);
	const pairs = cases.map((fixture) => {
		const matches = measured.filter((sample) => sample.case === fixture.id);
		const grades = matches.map((sample) => grade(fixture, sample));
		return {
			case: fixture.id,
			count: matches.length,
			recall: average(grades.map((grade) => grade.recall)),
			precision: average(grades.map((grade) => grade.precision)),
			critical: grades.filter((grade) => grade.critical).length,
		};
	});
	const complete = pairs.every((pair) => pair.count === repeats) && measured.length === cases.length * repeats;
	const recall = complete ? average(pairs.map((pair) => pair.recall)) : 0;
	const precision = complete ? average(pairs.map((pair) => pair.precision)) : 0;
	const critical = pairs.reduce((sum, pair) => sum + pair.critical, 0);
	const summaries = measured.filter((sample) => sample.text);
	return {
		...config,
		count: measured.length,
		complete,
		recall,
		precision,
		critical,
		pairs,
		passed: complete && !critical && recall >= 0.95 && precision >= 0.95,
		requests: measured.filter((sample) => sample.model).length,
		failures: measured.reduce<Record<string, number>>((counts, { model }) => {
			if (model?.failure) counts[model.failure] = (counts[model.failure] ?? 0) + 1;
			return counts;
		}, {}),
		actual: [...new Set(measured.flatMap((sample) => sample.model?.actual ?? []))],
		servedModels: [...new Set(measured.flatMap((sample) => sample.model?.servedModel ?? []))],
		reportedEfforts: [...new Set(measured.flatMap((sample) => sample.model?.reportedEffort ?? []))],
		firstTextMs: distribution(measured, (sample) => sample.model?.firstTextMs),
		nativeReadMs: distribution(measured, (sample) => sample.nativeReadMs),
		displayedMs: distribution(summaries, (sample) => sample.displayedMs),
		tokens: distribution(measured, (sample) => sample.model?.usage?.totalTokens),
	};
}

function compareQuality(a: Measurement, b: Measurement): number {
	return (
		Math.min(b.recall, b.precision) - Math.min(a.recall, a.precision) ||
		b.recall + b.precision - a.recall - a.precision ||
		compareLatency(a, b)
	);
}

function compareLatency(a: Measurement, b: Measurement): number {
	return (
		(a.displayedMs?.p95 ?? Number.MAX_VALUE) - (b.displayedMs?.p95 ?? Number.MAX_VALUE) ||
		(a.displayedMs?.median ?? Number.MAX_VALUE) - (b.displayedMs?.median ?? Number.MAX_VALUE)
	);
}

function lowerPairedBound(candidate: Measurement, leader: Measurement, metric: "recall" | "precision"): number {
	const byCase = new Map(leader.pairs.map((pair) => [pair.case, pair[metric]]));
	if (
		!candidate.complete ||
		!leader.complete ||
		candidate.pairs.length !== byCase.size ||
		candidate.pairs.some((pair) => !byCase.has(pair.case))
	)
		return -1;
	const deltas = candidate.pairs.map((pair) => pair[metric] - byCase.get(pair.case)!);
	// Resample whole paired cases. Repeats stay clustered within the case they measured.
	let random = 7225;
	const draws = Array.from({ length: 10_000 }, () =>
		average(
			deltas.map(() => {
				random ^= random << 13;
				random ^= random >>> 17;
				random ^= random << 5;
				return deltas[(random >>> 0) % deltas.length]!;
			}),
		),
	);
	return nearestRankPercentile(draws, 0.05);
}

function blindId(sample: Sample): string {
	return digest(JSON.stringify([sample.case, sample.text]));
}

function blindPacket(samples: Sample[], cases: CloudstatusCase[]) {
	const expected = new Map(cases.map((item) => [item.id, item]));
	return [
		...new Map(
			samples.map((sample) => {
				const fixture = expected.get(sample.case)!;
				return [
					blindId(sample),
					{
						id: blindId(sample),
						question: fixture.question,
						output: sample.text,
						required: fixture.required,
						relevant: fixture.relevant,
						fragments: fixture.fragments,
						absent: fixture.absent,
					},
				];
			}),
		).values(),
	].sort((a, b) => a.id.localeCompare(b.id));
}

function readReplay(path: string) {
	const events = readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Assignment | Sample);
	const assignment = events[0];
	if (assignment?.type !== "assignment" || assignment.seed !== CLOUDSTATUS_SEED_REVISION)
		throw new Error("Replay has a missing or stale seed assignment.");
	return { assignment, samples: events.filter((event): event is Sample => event.type === "sample") };
}

function describe(assignment: Assignment, samples: Sample[], cases: CloudstatusCase[], repeats: number) {
	return assignment.configs
		.filter((config) => samples.some((sample) => sample.config === config.id))
		.map((config) => summarize(config, samples, cases, repeats));
}

function digest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

async function runReplay(input: CloudstatusReplayInput, out: string, binary?: string) {
	// The same source/executable selection as the model scenario benchmarks.
	const cwd = resolve(import.meta.dir, "../../..");
	const handle = Bun.file(out).writer({ highWaterMark: 1 });
	const child = Bun.spawn([...benchmarkExecutableArgs(binary && resolve(binary)), "--cloudstatus-benchmark"], {
		cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
		env: { ...process.env, XCSH_CLOUDSTATUS_BENCHMARK: "1" },
	});
	const terminate = () => child.kill();
	process.once("SIGINT", terminate);
	process.once("SIGTERM", terminate);
	try {
		child.stdin.write(JSON.stringify(input));
		await child.stdin.end();
		for await (const bytes of child.stdout) handle.write(bytes);
		if (await child.exited) throw new Error("Cloudstatus replay exited unsuccessfully.");
	} finally {
		await handle.end();
		process.off("SIGINT", terminate);
		process.off("SIGTERM", terminate);
	}
}

const { values, positionals } = parseArgs({
	args: process.argv.slice(2),
	allowPositionals: true,
	options: {
		family: { type: "string" },
		binary: { type: "string" },
		out: { type: "string" },
		screen: { type: "string" },
		development: { type: "string" },
		holdout: { type: "string" },
		"holdout-sha": { type: "string" },
		review: { type: "string" },
	},
});
const action = positionals[0];
const development = developmentCases;
const screen = development.filter((fixture) => fixture.screen);
const fixtureInput = (cases: CloudstatusCase[]) =>
	cases.map(({ id, question, now, feeds }) => ({ id, question, now, feeds }));
const family = values.family;
const holdout = () => {
	if (!values.holdout || !values["holdout-sha"])
		throw new Error("Supply the sealed holdout and its recorded SHA-256.");
	const raw = readFileSync(values.holdout, "utf8");
	if (digest(raw) !== values["holdout-sha"]) throw new Error("Holdout digest changed.");
	const cases = JSON.parse(raw) as CloudstatusCase[];
	if (cases.length !== 24 || new Set([...development, ...cases].map((item) => item.id)).size !== 48)
		throw new Error("The holdout must have 24 unique cases disjoint from development.");
	return cases;
};
function screened(path: string) {
	const { assignment, samples } = readReplay(path);
	const rows = describe(assignment, samples, screen, 2);
	const passing = rows.filter((row) => row.tier !== "plan" && row.passed);
	const qualityLeader = [...passing].sort(compareQuality)[0];
	const selected = [
		...new Set([
			...passing
				.sort(compareLatency)
				.slice(0, 2)
				.map((row) => row.id),
			...(qualityLeader ? [qualityLeader.id] : []),
		]),
	];
	return { assignment, rows, selected };
}

// Make any raw output owner-only even when the caller has a permissive umask.
process.umask(0o077);
if (action === "screen" && family && values.out) {
	await runReplay({ family, stage: "screen", fixtures: fixtureInput(screen) }, values.out, values.binary);
} else if (action === "screen-report" && values.screen) {
	console.log(JSON.stringify(screened(values.screen), null, 2));
} else if (action === "confirm" && values.screen && values.out) {
	const { assignment, selected, rows } = screened(values.screen);
	if (!selected.length) throw new Error("No screen candidate passed the quality gates.");
	const cases = values.holdout ? holdout() : development;
	if (values.holdout) {
		if (!values.development) throw new Error("Complete development confirmation before opening the holdout.");
		const confirmed = readReplay(values.development);
		if (
			confirmed.assignment.family !== assignment.family ||
			!selected.every((id) => confirmed.samples.filter((sample) => sample.config === id).length === 72)
		)
			throw new Error("The frozen candidates did not complete development confirmation.");
	}
	const configurations = [...selected, ...rows.filter((row) => row.tier === "plan").map((row) => row.id)];
	await runReplay(
		{ family: assignment.family, stage: "confirm", configurations, fixtures: fixtureInput(cases) },
		values.out,
		values.binary,
	);
} else if (action === "blind" && values.development && values.out) {
	const dev = readReplay(values.development);
	const final = readReplay(values.out);
	console.log(
		JSON.stringify(blindPacket([...dev.samples, ...final.samples], [...development, ...holdout()]), null, 2),
	);
} else if (action === "report" && values.development && values.screen && values.out) {
	const { assignment, selected } = screened(values.screen);
	const dev = readReplay(values.development);
	const final = readReplay(values.out);
	if (
		JSON.stringify(dev.assignment) !== JSON.stringify(final.assignment) ||
		JSON.stringify(assignment) !== JSON.stringify(final.assignment)
	)
		throw new Error("Assignments changed during the campaign.");
	const devResults = describe(assignment, dev.samples, development, 3);
	const finalResults = describe(assignment, final.samples, holdout(), 3);
	const leader = devResults.filter((row) => selected.includes(row.id) && row.passed).sort(compareQuality)[0];
	const finalLeader = finalResults.find((row) => row.id === leader?.id);
	const review = values.review
		? (JSON.parse(readFileSync(values.review, "utf8")) as Record<string, boolean>)
		: {};
	const candidates = finalResults
		.filter((row) => selected.includes(row.id))
		.map((row) => {
			const devRow = devResults.find((candidate) => candidate.id === row.id)!;
			const bounds =
				leader && finalLeader
					? {
							development: {
								recall: lowerPairedBound(devRow, leader, "recall"),
								precision: lowerPairedBound(devRow, leader, "precision"),
							},
							holdout: {
								recall: lowerPairedBound(row, finalLeader, "recall"),
								precision: lowerPairedBound(row, finalLeader, "precision"),
							},
						}
					: undefined;
			const reviewSamples = [...dev.samples, ...final.samples].filter((sample) => sample.config === row.id);
			const blindReviewed =
				reviewSamples.length > 0 && reviewSamples.every((sample) => review[blindId(sample)] === true);
			return {
				...row,
				holdoutDisplayedMs: row.displayedMs,
				displayedMs: distribution(
					reviewSamples.filter((sample) => sample.text),
					(sample) => sample.displayedMs,
				),
				bounds,
				blindReviewed,
				qualified: Boolean(
					devRow.passed &&
					row.passed &&
					bounds &&
					blindReviewed &&
					Object.values(bounds)
						.flatMap(Object.values)
						.every((bound) => bound >= -0.05),
				),
			};
		});
	console.log(
		JSON.stringify(
			{
				assignment,
				holdoutSha256: values["holdout-sha"],
				developmentSha256: digest(JSON.stringify(development)),
				leader: leader?.id,
				select: candidates.filter((row) => row.qualified).sort(compareLatency)[0]?.id,
				development: devResults,
				holdout: finalResults,
				candidates,
			},
			null,
			2,
		),
	);
} else {
	throw new Error(
		"Use screen, screen-report, confirm, blind, or report. See the Cloudstatus benchmark instructions.",
	);
}
