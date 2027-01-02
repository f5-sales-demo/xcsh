import { createHash } from "node:crypto";
import { appendFile, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BILLING_USAGE_DETAIL, billingUsageFeature, validBillingFeatureName } from "./billing-usage-survey";
import { httpLoadBalancerSecurityView } from "./http-load-balancer-security-survey";
import { HOME, surveyConsoleRequest, surveyFilter, withoutSurveyViewState } from "./routes";
import type { SurveyProgress } from "./survey-browser";
import {
	isScopedVirtualSiteTemplate,
	NAMESPACE_DETAIL_TEMPLATE,
	SUPPORT_DETAIL_TEMPLATE,
	virtualSiteSubview,
} from "./survey-object-bindings";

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
// Undefined preserves the original single-context survey. Null selects the
// tenant-wide and fixed routes. A name selects only parameterized routes.
export type SurveyScope = string | null | undefined;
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
export type SurveyFixtureCheck = { kind: string; outcome: "empty" | "access-denied" };
export type SurveyResult = {
	botDefaultNamespaceBoundary?: true;
	botInfrastructureSuggestPolicyBoundary?: true;
	protectedDomainInventoryIdentityBoundary?: true;
	virtualSiteInventoryOwnershipBoundary?: true;
	cdnDefaultNamespaceBoundary?: true;
	csdDefaultNamespaceBoundary?: true;
	siteMapDefaultNamespaceBoundary?: true;
	httpMonitorDefaultNamespaceBoundary?: true;
	tcpReportPolicyBoundary?: true;
	botCoveragePolicyBoundary?: true;
	namespaceAlertPolicyDrawerBoundary?: true;
	botDetectionRuleDrawerBoundary?: true;
	cdnRequestsConfigurationBoundary?: true;
	distributedAppsGraphBoundary?: true;
	outcome: SurveyOutcome;
	landing?: string;
	replay?: SurveyOutcome;
	replayLanding?: string;
	replayConflict?: true;
	replayCoverage?: SurveyCoverage;
	coverage?: SurveyCoverage;
	fixtureCheck?: SurveyFixtureCheck;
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
const namespaceBinding = "/namespaces/{ns}";
const pageNamespace = /\/namespaces\/([^/;(){}]+)/;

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

export function surveySeedTemplates(value: unknown): string[] {
	if (!Array.isArray(value)) throw new Error("Survey seeds must be an array of read-only Console route templates.");
	return [
		...new Set(
			value.map((template: unknown) => {
				if (typeof template !== "string" || !template.startsWith("/web/"))
					throw new Error("Survey seeds must be read-only Console route templates.");
				const path = template
					.replaceAll("{ns}", "default")
					.replaceAll("{name}", "sample")
					.replaceAll("{filters}", "sample");
				if (!surveyConsoleRequest("GET", path, "", true) || /[{}?#]/.test(path))
					throw new Error("Survey seeds must be read-only Console route templates.");
				return withoutSurveyViewState(template);
			}),
		),
	];
}

export class SurveyCatalog {
	readonly routes: Map<string, Route>;
	readonly #patterns: { template: string; pattern: RegExp }[];
	readonly #tiles: Catalogue["controls"];
	readonly #byId: Map<string | undefined, Route>;

	constructor(
		catalogue: Catalogue,
		private readonly scope?: SurveyScope,
		private readonly extraSeeds: readonly string[] = [],
	) {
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
		return [
			...new Set([
				HOME,
				...workspaces.filter(template => template !== undefined),
				...this.routes.keys(),
				...this.extraSeeds,
			]),
		]
			.map(template => ({ template }))
			.filter(job => this.inScope(job));
	}

	inScope(job: SurveyJob): boolean {
		if (this.scope === undefined) return true;
		const parameterized = job.template.includes(namespaceBinding);
		if (this.scope === null) return !parameterized;
		return parameterized && (!job.path || pageNamespace.exec(job.path)?.[1] === this.scope);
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
		if (this.routes.has(BILLING_USAGE_DETAIL) && path.endsWith("/details") && billingUsageFeature(path))
			return BILLING_USAGE_DETAIL;
		const known = this.#patterns.find(({ pattern }) => pattern.test(path));
		if (known) return known.template;
		return path
			.replace(/(\/namespaces\/)([\w.-]+)/g, (whole, base: string, namespace: string) =>
				builtInNamespace.test(namespace) ? whole : `${base}{ns}`,
			)
			.replace(/(\(overlay:object-editor;mode=view;name=)[\w.-]+(;namespace=)[\w.-]+/, "$1{name}$2{ns}")
			.replace(/(;logsFilter=)[^/;()]+/, "$1{filters}");
	}

	fixtureKind(template: string) {
		if (template === NAMESPACE_DETAIL_TEMPLATE) return "namespace";
		if (template === SUPPORT_DETAIL_TEMPLATE) return "support_case";
		if (virtualSiteSubview(template) !== undefined || isScopedVirtualSiteTemplate(template)) return "virtual_site";
		const route = this.routes.get(template);
		if (route?.kinds.length === 0 && httpLoadBalancerSecurityView(template)) return "http_loadbalancer";
		return route?.kinds.length === 1 ? route.kinds[0] : /;objectType=([\w.-]+)\)$/.exec(template)?.[1];
	}

	fixtureNamespace(template: string) {
		const [page, overlay] = template.split("(overlay:", 2);
		if (overlay)
			return /;namespace=([^;{}]+)/.exec(overlay)?.[1] ?? (typeof this.scope === "string" ? this.scope : undefined);
		return pageNamespace.exec(page!)?.[1] ?? (typeof this.scope === "string" ? this.scope : undefined);
	}

	plan(job: SurveyJob, namespace: string | undefined, fixtures: SurveyFixtures) {
		const route = this.routes.get(job.template);
		const billingDetail = job.template === BILLING_USAGE_DETAIL;
		const virtualSite = virtualSiteSubview(job.template) !== undefined;
		const kind = this.fixtureKind(job.template);
		const fixtureNamespace = typeof this.scope === "string" ? this.scope : undefined;
		const routeFixture = fixtures[job.template];
		const fixture =
			(!fixtureNamespace || routeFixture?.namespace === fixtureNamespace ? routeFixture : undefined) ??
			(fixtureNamespace && kind ? fixtures[`${fixtureNamespace}:${kind}`] : undefined) ??
			(kind ? fixtures[kind] : undefined);
		const [page, overlay] = job.template.split("(overlay:", 2);
		const object = Boolean(route?.object_view || job.template.includes("{name}") || overlay);
		const ns = object ? fixture?.namespace : namespace;
		if (
			object &&
			(!fixture ||
				!segment.test(fixture.namespace) ||
				!(billingDetail
					? fixture.namespace === "system" && validBillingFeatureName(fixture.name)
					: segment.test(fixture.name)))
		)
			return undefined;
		if (ns && !segment.test(ns)) return undefined;
		if (object && fixtureNamespace && fixture?.namespace !== fixtureNamespace) return undefined;
		const fixedNamespace = pageNamespace.exec(page!)?.[1];
		const fixedSubjectNamespace = /;namespace=([^;{}]+)/.exec(overlay ?? "")?.[1];
		const expectedNamespace = overlay ? fixedSubjectNamespace : fixedNamespace;
		if (object && expectedNamespace && expectedNamespace !== ns && !(virtualSite && ns === "shared"))
			return undefined;
		const fill = (part: string, scope: string | undefined) =>
			part
				.replaceAll("{ns}", scope ?? "{ns}")
				.replaceAll(
					"{name}",
					fixture ? (billingDetail ? encodeURIComponent(fixture.name) : fixture.name) : "{name}",
				)
				.replaceAll("{filters}", surveyFilter);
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
	options: { deferInconclusive?: boolean; retryTransport?: (receipt: T) => boolean } = {},
): Promise<T> {
	let retriedTransport = false;
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		const receipt = await visit(attempt);
		const { result } = receipt;
		const retryTransport = !retriedTransport && options.retryTransport?.(receipt) === true;
		const retryOutcome =
			result.outcome === "rate-limited" || (result.outcome === "inconclusive" && !options.deferInconclusive);
		if (!retryOutcome && !retryTransport) return receipt;
		if (retryTransport) retriedTransport = true;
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
	namespace?: SurveyScope;
	seedRevision?: string;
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
	scan?: { templates: string[]; added: number; unfinished?: string[] };
	sweep?: { retries: string[]; discoveryTurn: boolean; progressAtStart: Record<string, number>; improved?: true };
	stalled?: true;
};
export function surveyGap(result: SurveyResult | undefined): boolean {
	return (
		!result ||
		result.outcome === "rate-limited" ||
		result.outcome === "inconclusive" ||
		result.outcome === "subject-unconfirmed" ||
		(result.outcome === "fixture-unavailable" &&
			result.coverage?.responses !== "complete" &&
			result.fixtureCheck?.outcome !== "empty") ||
		result.coverage?.interactions === "pending" ||
		result.coverage?.responses === "gap" ||
		result.replayCoverage?.responses === "gap" ||
		((result.tcpReportPolicyBoundary === true || result.botCoveragePolicyBoundary === true) &&
			(result.replay !== "policy-blocked" || result.replayCoverage?.responses !== "complete")) ||
		result.replay === "rate-limited" ||
		result.replay === "inconclusive" ||
		result.replay === "subject-unconfirmed" ||
		result.replayConflict === true ||
		Boolean(result.retryAt && result.retryAt > Date.now())
	);
}

export function digest(contents: string | Uint8Array): string {
	return createHash("sha256").update(contents).digest("hex");
}

export async function lockSurveyDirectory(dir: string) {
	const info = await stat(dir);
	if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
		throw new Error("The survey directory must be user-owned and private (0700).");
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
		return close;
	} catch (error) {
		await close();
		throw error;
	}
}

export async function openSurvey(dir: string, identity: SurveyIdentity, catalog: SurveyCatalog) {
	const close = await lockSurveyDirectory(dir);
	const location = join(dir, "checkpoint.json");
	try {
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
				!Object.entries({ ...loaded.identity, ...identity }).every(
					([key]) => loaded.identity[key as keyof SurveyIdentity] === identity[key as keyof SurveyIdentity],
				))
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
		const requiresHome = queued.has(HOME) && !identity.responseAudit;
		const save = async () => {
			const next = `${location}.next`;
			try {
				await writeFile(next, `${JSON.stringify(state)}\n`, { mode: 0o600 });
				await rename(next, location);
			} finally {
				await rm(next, { force: true });
			}
		};
		if (
			!identity.responseAudit &&
			state.discoveryComplete &&
			state.jobs.some(job => surveyGap(state.results[job.template]))
		) {
			delete state.discoveryComplete;
			await save();
		} else if (loaded?.version !== 2) await save();
		const eligibleForScan = (result: SurveyResult | undefined) =>
			["page-rendered", "subject-verified", "redirect", "unavailable"].includes(result?.outcome ?? "");
		const progressCounts = (): Record<string, number> => ({
			...Object.fromEntries(
				Object.entries(state.progress).map(([route, progress]) => [route, progress.done.length]),
			),
			...Object.fromEntries(
				Object.entries(state.scanProgress).map(([route, progress]) => [`scan:${route}`, progress.done.length]),
			),
		});
		const next = (attempted = new Set<string>()): SurveyVisit | undefined => {
			const unvisited = state.jobs.find(job => !state.results[job.template]);
			if (unvisited && !(requiresHome && state.results[HOME] && state.results[HOME].outcome !== "page-rendered"))
				return unvisited;
			if (identity.responseAudit)
				return state.jobs.find(job => state.results[job.template]?.outcome === "rate-limited");
			const home = state.results[HOME];
			if (requiresHome && home?.outcome !== "page-rendered")
				return attempted.has(HOME) ? undefined : queued.get(HOME);
			if (state.discoveryComplete || state.stalled) return undefined;
			state.sweep ??= {
				retries: state.jobs.filter(job => surveyGap(state.results[job.template])).map(job => job.template),
				discoveryTurn: false,
				progressAtStart: progressCounts(),
			};
			state.scan ??= {
				templates: state.jobs.filter(job => eligibleForScan(state.results[job.template])).map(job => job.template),
				added: 0,
			};
			const retry = state.sweep.retries.find(route => !attempted.has(route));
			const scan = state.scan.templates.find(route => !attempted.has(`scan:${route}`));
			if (retry && (!scan || !state.sweep.discoveryTurn)) return queued.get(retry);
			const job = scan ? queued.get(scan) : undefined;
			return job && { ...job, scan: true };
		};
		const finishSweep = () => {
			const { scan, sweep } = state;
			if (
				!scan ||
				!sweep ||
				scan.templates.length ||
				sweep.retries.length ||
				state.jobs.some(job => !state.results[job.template])
			)
				return;
			delete state.sweep;
			if (scan.added > 0) {
				// A new route invalidates the fixed-point pass. Start another full discovery pass.
				delete state.scan;
				return;
			}
			const unfinished = scan.unfinished ?? [];
			if (!unfinished.length && state.jobs.every(job => !surveyGap(state.results[job.template]))) {
				state.discoveryComplete = true;
				delete state.scan;
				return;
			}
			// Carry forward the branches that still need evidence. Completed discovery
			// visits remain valid until a subsequent pass finds another route.
			state.scan = { templates: unfinished, added: 0 };
			const advanced = Object.entries(progressCounts()).some(
				([key, count]) => count > (sweep.progressAtStart[key] ?? 0),
			);
			if (!sweep.improved && !advanced) state.stalled = true;
		};
		const addDiscovered = (discovered: SurveyJob[]) => {
			let added = 0;
			for (const job of discovered) {
				if (!catalog.inScope(job)) continue;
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
				delete state.stalled;
				added++;
			}
			if (state.scan) state.scan.added += added;
			return added;
		};
		const pendingDiscovery = (template: string): SurveyVisit | undefined => {
			const job = queued.get(template);
			const scan = state.scan;
			if (job && scan && (scan.templates.includes(template) || scan.unfinished?.includes(template)))
				return { ...job, scan: true };
			return undefined;
		};
		return {
			state,
			next,
			pendingDiscovery,
			selectVisits(templates: readonly string[], scan = false): SurveyVisit[] | undefined {
				const visits: SurveyVisit[] = [];
				for (const template of new Set(templates)) {
					const visit = scan ? pendingDiscovery(template) : queued.get(template);
					if (!visit) return undefined;
					visits.push(visit);
				}
				return visits;
			},
			trace: (entry: object) => appendFile(join(dir, "trace.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
			async saveProgress(job: SurveyVisit, progress: SurveyProgress, discovered: SurveyJob[]) {
				(job.scan ? state.scanProgress : state.progress)[job.template] = structuredClone(progress);
				addDiscovered(discovered);
				await save();
			},
			async record(template: string, result: SurveyResult, discovered: SurveyJob[] = [], scan?: true) {
				if (scan && !pendingDiscovery(template)) throw new Error("Unexpected discovery pass route.");
				const added = addDiscovered(discovered);
				const previous = state.results[template];
				const rateLimited = result.outcome === "rate-limited" || result.replay === "rate-limited";
				const incomplete = surveyGap(result);
				if (scan) {
					const discovery = state.scan!;
					if (
						!incomplete &&
						(previous?.rescanCoverage?.interactions === "pending" ||
							previous?.rescanCoverage?.responses === "gap" ||
							previous?.rescan === "inconclusive")
					)
						if (state.sweep) state.sweep.improved = true;
					previous!.rescan = result.outcome;
					previous!.rescanLanding = result.landing;
					previous!.rescanCoverage = result.coverage;
					if (result.retryAt) previous!.retryAt = result.retryAt;
					if (!rateLimited) {
						discovery.templates = discovery.templates.filter(route => route !== template);
						if (discovery.unfinished)
							discovery.unfinished = discovery.unfinished.filter(route => route !== template);
						if (incomplete) {
							discovery.unfinished ??= [];
							discovery.unfinished.push(template);
						} else delete state.scanProgress[template];
						if (state.sweep) state.sweep.discoveryTurn = false;
					}
				} else {
					if (previous?.rescan) {
						result.rescan = previous.rescan;
						result.rescanLanding = previous.rescanLanding;
						result.rescanCoverage = previous.rescanCoverage;
					}
					state.results[template] = result;
					if (incomplete) delete state.discoveryComplete;
					else delete state.progress[template];
					if (previous && surveyGap(previous) && !incomplete) {
						delete state.stalled;
						if (state.sweep) state.sweep.improved = true;
					}
					if (state.sweep?.retries.includes(template) && !rateLimited) {
						state.sweep.retries = state.sweep.retries.filter(route => route !== template);
						state.sweep.discoveryTurn = true;
					}
				}
				finishSweep();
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
