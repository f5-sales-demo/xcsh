import { createHash } from "node:crypto";
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import { object } from "./waf-signatures";

type Source = "f5" | "cve" | "keyword" | "nvd" | "kev" | "family" | "advisory";
type Observation = { status: "unavailable" } | { status: "available"; value: unknown };
type Evidence = Record<string, Observation>;

export type AssessmentRequest =
	| { operation: "cve search"; query: string }
	| { operation: "waf coverage"; query: string; scope: { context: string; namespace: string; application: string } };

export function assessmentBinding(input: AssessmentRequest): string {
	return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export class AssessmentEvidence {
	readonly #observations = new Map<string, Promise<Observation>>();
	readonly #missing = new Set<string>();

	constructor(private readonly replay?: Evidence) {}

	async read(source: Source, id: string, fetch: () => Promise<unknown>): Promise<unknown> {
		const key = `${source}:${id}`;
		let pending = this.#observations.get(key);
		if (!pending) {
			if (this.replay) {
				const saved = Object.hasOwn(this.replay, key) && this.replay[key];
				if (!saved) this.#missing.add(key);
				pending = Promise.resolve(saved || { status: "unavailable" });
			} else {
				pending = Promise.resolve()
					.then(fetch)
					.then(
						value => ({ status: "available", value: value ?? null }),
						() => ({ status: "unavailable" }),
					);
			}
			this.#observations.set(key, pending);
		}
		const observation = await pending;
		if (observation.status === "unavailable") throw new Error(`${source} source unavailable`);
		return observation.value;
	}

	async evidence(): Promise<Evidence> {
		if (this.#missing.size || (this.replay && Object.keys(this.replay).length !== this.#observations.size))
			throw new CliUsageError("Snapshot evidence does not match the requested assessment.");
		const keys = [...this.#observations.keys()].sort();
		return Object.fromEntries(await Promise.all(keys.map(async key => [key, await this.#observations.get(key)!])));
	}
}

export async function readAssessmentSnapshot(file: string, request: AssessmentRequest) {
	let parsed: unknown;
	const text = await readFile(file, "utf8");
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new CliUsageError("Invalid assessment snapshot JSON.");
	}
	const snapshot = object(parsed);
	const time = typeof snapshot.assessmentTime === "string" ? Date.parse(snapshot.assessmentTime) : NaN;
	if (
		snapshot.version !== 1 ||
		(snapshot.evidenceRevision !== undefined && snapshot.evidenceRevision !== 2) ||
		snapshot.binding !== assessmentBinding(request) ||
		!Number.isFinite(time) ||
		new Date(time).toISOString() !== snapshot.assessmentTime ||
		!snapshot.evidence ||
		typeof snapshot.evidence !== "object" ||
		Array.isArray(snapshot.evidence)
	)
		throw new CliUsageError("Invalid snapshot version, assessment time, operation, criteria, or scope.");
	const evidence = object(snapshot.evidence);
	for (const raw of Object.values(evidence)) {
		const entry = object(raw);
		if (entry.status === "available" && Object.hasOwn(entry, "value")) continue;
		if (entry.status === "unavailable" && Object.keys(entry).length === 1) continue;
		throw new CliUsageError("Invalid snapshot source observation.");
	}
	return { time, evidence: evidence as Evidence, legacyWafEvidence: snapshot.evidenceRevision === undefined };
}

export async function writeAssessmentSnapshot(
	file: string,
	request: AssessmentRequest,
	assessmentTime: string,
	evidence: Evidence,
): Promise<void> {
	const target = resolve(file);
	const stage = await mkdtemp(join(dirname(target), ".xcsh-assessment-"));
	try {
		const source = join(stage, "snapshot.json");
		await writeFile(
			source,
			`${JSON.stringify({ version: 1, evidenceRevision: 2, binding: assessmentBinding(request), assessmentTime, evidence })}\n`,
			{
				flag: "wx",
				mode: 0o600,
			},
		);
		await link(source, target);
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}
