import { createHash } from "node:crypto";
import { appendFile, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HOME, withoutSurveyViewState } from "./routes";
import type { SurveyProgress } from "./survey-browser";

type Mode = "direct" | "managed_support";
type Route = {
	id?: string;
	template: string;
	labels: string[];
	kinds: string[];
	object_view?: boolean;
	evidence?: Partial<Record<Mode, { status: string }>>;
};
type Catalogue = {
	routes: Route[];
	controls: { type: string; label: string; destinations?: Partial<Record<Mode, string>> }[];
};
export type SurveyJob = { template: string; path?: string };
export type SurveyVisit = SurveyJob & { scan?: true };
export type SurveyFixture = { name: string; namespace: string };
export type SurveyFixtures = Record<string, SurveyFixture>;
export type SurveyOutcome =
	| "response-inspected"
	| "page-rendered"
	| "subject-verified"
	| "subject-unconfirmed"
	| "redirect"
	| "access-denied"
	| "unavailable"
	| "fixture-unavailable"
	| "policy-blocked"
	| "rate-limited"
	| "inconclusive";
export type SurveyCoverage = {
	interactions: "complete" | "pending" | "unavailable";
	responses: "complete" | "gap";
};
export type SurveyResult = {
	outcome: SurveyOutcome;
	landing?: string;
	replay?: SurveyOutcome;
	replayLanding?: string;
	replayConflict?: true;
	replayCoverage?: SurveyCoverage;
	coverage?: SurveyCoverage;
	rescan?: SurveyOutcome;
	rescanLanding?: string;
	rescanCoverage?: SurveyCoverage;
	retryAfterMs?: number;
	retryAt?: number;
};

const syntax = /[.*+?^${}()|[\]\\]/g;
const binding = /(\{ns\}|\{name\}|\{filters\})/g;
const builtInNamespace = /^(?:default|system|shared)$/;
const segment = /^[\w.-]+$/;
const syntheticFilter = encodeURIComponent(
	JSON.stringify([{ values: ["xcsh-catalog-survey"], key: "req_id", operator: "In" }]),
)
	.replaceAll("%3A", ":")
	.replaceAll("%2C", ",");

function matcher(template: string): RegExp {
	const pattern = template
		.split(binding)
		.map(part => {
			if (part === "{filters}") return "[^/;()]+";
			if (part === "{ns}" || part === "{name}") return "[\\w.-]+";
			return part.replace(syntax, "\\$&");
		})
		.join("");
	return new RegExp(`^${pattern}$`);
}

export class SurveyCatalog {
	readonly routes: Map<string, Route>;
	readonly #patterns: { template: string; pattern: RegExp }[];
	readonly #tiles: Catalogue["controls"];
	readonly #byId: Map<string | undefined, Route>;

	constructor(catalogue: Catalogue) {
		this.routes = new Map(catalogue.routes.map(route => [route.template, route]));
		this.#byId = new Map(catalogue.routes.map(route => [route.id, route]));
		this.#tiles = catalogue.controls.filter(control => control.type === "tile");
		this.#patterns = [...this.routes.keys()]
			.filter(template => template.includes("{"))
			.sort((a, b) => b.replace(binding, "").length - a.replace(binding, "").length)
			.map(template => ({ template, pattern: matcher(template) }));
	}

	seeds(): SurveyJob[] {
		const workspaces = this.#tiles.map(
			tile => this.#byId.get(tile.destinations?.direct ?? tile.destinations?.managed_support)?.template,
		);
		return [...new Set([HOME, ...workspaces.filter(template => template !== undefined), ...this.routes.keys()])].map(
			template => ({ template }),
		);
	}

	workspaceLabels(): string[] {
		return this.#tiles.map(tile => tile.label);
	}

	labels(template: string, mode: Mode): string[] {
		const route = this.routes.get(template);
		const tile = route?.id && this.#tiles.find(control => control.destinations?.[mode] === route.id);
		return [...(route?.labels ?? []), ...(tile ? [tile.label] : [])];
	}

	normalize(path: string): string {
		path = withoutSurveyViewState(path);
		if (this.routes.has(path)) return path;
		const known = this.#patterns.find(({ pattern }) => pattern.test(path));
		if (known) return known.template;
		return path
			.replace(/(\/namespaces\/)([\w.-]+)/g, (whole, base: string, namespace: string) =>
				builtInNamespace.test(namespace) ? whole : `${base}{ns}`,
			)
			.replace(/(\(overlay:object-editor;mode=view;name=)[\w.-]+(;namespace=)[\w.-]+/, "$1{name}$2{ns}")
			.replace(/(;logsFilter=)[^/;()]+/, "$1{filters}");
	}

	plan(job: SurveyJob, namespace: string | undefined, fixtures: SurveyFixtures) {
		const route = this.routes.get(job.template);
		const kind = route?.kinds.length === 1 ? route.kinds[0] : /;objectType=([\w.-]+)\)$/.exec(job.template)?.[1];
		const fixture = fixtures[job.template] ?? (kind ? fixtures[kind] : undefined);
		const [page, overlay] = job.template.split("(overlay:", 2);
		const object = Boolean(route?.object_view || job.template.includes("{name}") || overlay);
		const ns = object ? fixture?.namespace : namespace;
		if (object && (!fixture || !segment.test(fixture.name) || !segment.test(fixture.namespace))) return undefined;
		if (ns && !segment.test(ns)) return undefined;
		const fixedNamespace = /\/namespaces\/([^/;(){}]+)/.exec(page!)?.[1];
		const fixedSubjectNamespace = /;namespace=([^;{}]+)/.exec(overlay ?? "")?.[1];
		const expectedNamespace = overlay ? fixedSubjectNamespace : fixedNamespace;
		if (object && expectedNamespace && expectedNamespace !== ns) return undefined;
		const fill = (part: string, scope: string | undefined) =>
			part
				.replaceAll("{ns}", scope ?? "{ns}")
				.replaceAll("{name}", fixture?.name ?? "{name}")
				.replaceAll("{filters}", syntheticFilter);
		const path =
			!object && job.path && !job.template.includes("{filters}") && this.normalize(job.path) === job.template
				? job.path
				: fill(page!, overlay ? namespace : ns) + (overlay ? `(overlay:${fill(overlay, ns)}` : "");
		if (/[{}]/.test(path)) return undefined;
		return { path, ...(object ? { subject: { ...fixture!, kind } } : {}) };
	}
}

export function retryAfterMs(value: string | undefined, attempt: number, now = Date.now()): number {
	if (value && /^\d+$/.test(value)) return Number(value) * 1000;
	const date = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(date) ? Math.max(date - now, 0) : 1000 * 2 ** Math.min(attempt, 4);
}

export async function surveyAttempts<T extends { result: SurveyResult }>(
	visit: (attempt: number) => Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		const receipt = await visit(attempt);
		const { result } = receipt;
		if (result.outcome !== "rate-limited" && result.outcome !== "inconclusive") return receipt;
		const wait = Math.max(retryAfterMs(undefined, attempt), result.retryAfterMs ?? 0);
		if (attempt === 2 || wait > 60_000) {
			if (result.outcome === "rate-limited") result.retryAt = Date.now() + wait;
			return receipt;
		}
		await delay(wait, undefined, { signal });
	}
}

export type SurveyIdentity = {
	mode: Mode;
	target: string;
	baseline: string;
	fixtureRevision: string;
	responseAudit?: true;
	bootstrapReads?: true;
};
type State = {
	version: 2;
	identity: SurveyIdentity;
	jobs: SurveyJob[];
	results: Record<string, SurveyResult>;
	legacyResults?: Record<string, SurveyResult>;
	progress: Record<string, SurveyProgress>;
	scanProgress: Record<string, SurveyProgress>;
	discoveryComplete?: true;
	scan?: { templates: string[]; added: number };
};
export function surveyGap(result: SurveyResult | undefined): boolean {
	return (
		!result ||
		result.outcome === "rate-limited" ||
		result.outcome === "inconclusive" ||
		result.coverage?.interactions === "pending" ||
		result.coverage?.responses === "gap" ||
		result.replayCoverage?.responses === "gap" ||
		result.replay === "rate-limited" ||
		result.replay === "inconclusive" ||
		Boolean(result.retryAt && result.retryAt > Date.now())
	);
}

export function digest(contents: string | Uint8Array): string {
	return createHash("sha256").update(contents).digest("hex");
}

export async function openSurvey(dir: string, identity: SurveyIdentity, catalog: SurveyCatalog) {
	const info = await stat(dir);
	if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
		throw new Error("The survey directory must be user-owned and private (0700).");
	const location = join(dir, "checkpoint.json");
	const lockPath = join(dir, "survey.lock");
	const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "EEXIST") throw new Error("The survey directory is already in use.");
		throw error;
	});
	const close = async () => {
		await lock.close();
		await rm(lockPath);
	};
	try {
		await lock.writeFile(`${String(process.pid)}\n`);
		const existing = await readFile(location, "utf8").catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		const loaded = existing ? (JSON.parse(existing) as Omit<State, "version"> & { version: number }) : undefined;
		if (
			loaded &&
			(![1, 2].includes(loaded.version) ||
				loaded.identity.responseAudit !== identity.responseAudit ||
				loaded.identity.bootstrapReads !== identity.bootstrapReads ||
				!Object.entries(identity).every(([key, value]) => loaded.identity[key as keyof SurveyIdentity] === value))
		) {
			throw new Error("The survey checkpoint has a different identity.");
		}
		const state: State =
			loaded?.version === 2
				? { ...loaded, version: 2 }
				: {
						version: 2,
						identity,
						jobs: loaded?.jobs ?? catalog.seeds(),
						results: identity.responseAudit ? (loaded?.results ?? {}) : {},
						...(loaded && !identity.responseAudit ? { legacyResults: loaded.results } : {}),
						progress: {},
						scanProgress: {},
					};
		const queued = new Map(state.jobs.map(job => [job.template, job]));
		const save = async () => {
			const next = `${location}.next`;
			try {
				await writeFile(next, `${JSON.stringify(state)}\n`, { mode: 0o600 });
				await rename(next, location);
			} finally {
				await rm(next, { force: true });
			}
		};
		if (loaded?.version !== 2) await save();
		const eligibleForScan = (result: SurveyResult | undefined) =>
			["page-rendered", "subject-verified", "redirect", "unavailable"].includes(result?.outcome ?? "");
		const next = (attempted = new Set<string>()): SurveyVisit | undefined => {
			const unvisited = state.jobs.find(job => !state.results[job.template]);
			if (
				unvisited &&
				!(!identity.responseAudit && state.results[HOME] && state.results[HOME].outcome !== "page-rendered")
			)
				return unvisited;
			if (identity.responseAudit)
				return state.jobs.find(job => state.results[job.template]?.outcome === "rate-limited");
			const home = state.results[HOME];
			if (home?.outcome !== "page-rendered") return attempted.has(HOME) ? undefined : queued.get(HOME);
			const pending = state.jobs.find(job => !attempted.has(job.template) && surveyGap(state.results[job.template]));
			if (pending) return pending;
			if (state.discoveryComplete) return undefined;
			state.scan ??= {
				templates: state.jobs.filter(job => eligibleForScan(state.results[job.template])).map(job => job.template),
				added: 0,
			};
			const template = state.scan.templates.find(route => !attempted.has(`scan:${route}`));
			const job = template ? queued.get(template) : undefined;
			return job && { ...job, scan: true };
		};
		const addDiscovered = (discovered: SurveyJob[]) => {
			let added = 0;
			for (const job of discovered) {
				const prior = queued.get(job.template);
				if (prior) {
					if (identity.responseAudit && job.path && !prior.path) {
						prior.path = job.path;
						if (state.results[job.template]?.outcome === "fixture-unavailable")
							delete state.results[job.template];
					}
					continue;
				}
				queued.set(job.template, job);
				state.jobs.push(job);
				delete state.discoveryComplete;
				added++;
			}
			if (state.scan) state.scan.added += added;
			return added;
		};
		return {
			state,
			next,
			trace: (entry: object) => appendFile(join(dir, "trace.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
			async saveProgress(job: SurveyVisit, progress: SurveyProgress, discovered: SurveyJob[]) {
				(job.scan ? state.scanProgress : state.progress)[job.template] = structuredClone(progress);
				addDiscovered(discovered);
				await save();
			},
			async record(template: string, result: SurveyResult, discovered: SurveyJob[] = [], scan?: true) {
				if (scan && !state.scan?.templates.includes(template)) throw new Error("Unexpected discovery pass route.");
				const added = addDiscovered(discovered);
				if (scan) {
					const discovery = state.scan!;
					const original = state.results[template]!;
					original.rescan = result.outcome;
					original.rescanLanding = result.landing;
					original.rescanCoverage = result.coverage;
					if (result.retryAt) original.retryAt = result.retryAt;
					if (!surveyGap(result)) {
						discovery.templates = discovery.templates.filter(route => route !== template);
						delete state.scanProgress[template];
					}
					if (discovery.templates.length === 0) {
						if (discovery.added === 0 && state.jobs.every(job => !surveyGap(state.results[job.template])))
							state.discoveryComplete = true;
						delete state.scan;
					}
				} else {
					state.results[template] = result;
					if (surveyGap(result)) delete state.discoveryComplete;
					if (!surveyGap(result)) delete state.progress[template];
				}
				await save();
				return added;
			},
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
