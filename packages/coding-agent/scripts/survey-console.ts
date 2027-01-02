import { link, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { type DelegatedTenant, discoverManagedTenants } from "@f5-sales-demo/xcsh-f5-core/login";
import { Settings } from "../src/config/settings";
import { consoleContext } from "../src/internal-urls/console-links";
import { alertsHistoryScope } from "../src/services/chrome-console/alerts-history-survey";
import { atiSurveyReads } from "../src/services/chrome-console/ati-survey";
import { auditLogSurveyScope } from "../src/services/chrome-console/audit-survey";
import {
	BILLING_USAGE_DETAIL,
	BILLING_USAGE_DETAILS,
	billingSummaryDuration,
	billingSummaryTypes,
	billingUsageFeature,
} from "../src/services/chrome-console/billing-usage-survey";
import { botDefenseSurveyRead } from "../src/services/chrome-console/bot-defense-survey";
import { botReportHistoryNamespace } from "../src/services/chrome-console/bot-report-history";
import { type ConsoleBrowser, launchConsoleBrowser } from "../src/services/chrome-console/browser";
import {
	CDN_DISTRIBUTION_PERFORMANCE_REPORT,
	cdnPerformanceNamespace,
	cdnRequestsView,
} from "../src/services/chrome-console/cdn-performance-survey";
import { csdSurveyScope } from "../src/services/chrome-console/csd-survey";
import { distributedAppsSurvey } from "../src/services/chrome-console/distributed-apps-survey";
import { dnsPerformanceRoute, dnsZoneMetricsLanding } from "../src/services/chrome-console/dns-performance-survey";
import { httpLoadBalancerSecurityView } from "../src/services/chrome-console/http-load-balancer-security-survey";
import { httpMonitorViewNamespace } from "../src/services/chrome-console/http-monitor-health-survey";
import { startConsoleProxy } from "../src/services/chrome-console/proxy";
import {
	ACCESS_LOG_REPORT,
	HOME,
	httpLoadBalancerListNamespace,
	siteMapNamespace,
} from "../src/services/chrome-console/routes";
import {
	maxSurveyPages,
	retryableSurveyStreamFailure,
	type SurveyCapturePhase,
	visitSurveyPage,
} from "../src/services/chrome-console/survey-browser";
import { loadSurveyCatalogue } from "../src/services/chrome-console/survey-catalog-release";
import {
	confirmProtectedDomainIdentityBoundary,
	PROTECTED_DOMAIN_DRAWER,
	prepareSurveyFixtures,
	qualifyCdnPerformanceFixture,
	qualifySurveyFixture,
	SurveyFixtureRateLimited,
} from "../src/services/chrome-console/survey-fixtures";
import {
	isNamespaceAlertPoliciesDrawer,
	NAMESPACE_DETAIL_TEMPLATE,
	qualifyNamespaceDetail,
	qualifySupportDetail,
	qualifyVirtualSiteDetail,
	SUPPORT_DETAIL_TEMPLATE,
	virtualSiteSubview,
	virtualSiteView,
} from "../src/services/chrome-console/survey-object-bindings";
import {
	digest,
	lockSurveyDirectory,
	openSurvey,
	retryAfterMs,
	SurveyCatalog,
	type SurveyFixtures,
	type SurveyIdentity,
	type SurveyResult,
	type SurveyScope,
	type SurveyVisit,
	surveyAttempts,
	surveyGap,
	surveySeedTemplates,
} from "../src/services/chrome-console/survey-queue";
import { visitSurveyResponse } from "../src/services/chrome-console/survey-response";
import { createSurveySession } from "../src/services/chrome-console/survey-session";
import { transitUsageLanding } from "../src/services/chrome-console/transit-usage-survey";
import { waapReportScope } from "../src/services/chrome-console/waap-survey";
import {
	captureNextContextExecution,
	consoleContextChangeSignal,
	isUnchangedConsoleExecution,
} from "../src/services/context-execution";
import { ContextService } from "../src/services/xcsh-context";
import { XCSH_API_TOKEN } from "../src/services/xcsh-env";

const usage =
	"bun packages/coding-agent/scripts/survey-console.ts --profile SELECTOR --tenant SLUG " +
	"--mode direct|managed_support --state-dir PRIVATE_DIRECTORY [--catalog PATH] " +
	"[--namespace NAME [--prepare-fixtures] | --tenant-wide | --inventory] [--seed-file PATH] [--responses | --bootstrap-reads] " +
	"[--fixtures PATH] [--screenshots] [--max-routes COUNT [--defer-inconclusive] | --route TEMPLATE [--route TEMPLATE ...] [--max-pages COUNT] [--rescan [--restart-controls]]]";

class SurveyError extends Error {}

type PlannedVisit =
	| { target: NonNullable<ReturnType<SurveyCatalog["plan"]>>; result?: never }
	| { target?: never; result: SurveyResult };

async function privateDirectory(path: string): Promise<string> {
	const directory = await realpath(path);
	let parent = directory;
	for (;;) {
		const git = await stat(resolve(parent, ".git")).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		if (git) throw new SurveyError("Keep the survey directory outside Git checkouts.");
		const next = dirname(parent);
		if (next === parent) return directory;
		parent = next;
	}
}

async function resolveTenant(
	profile: ReturnType<ContextService["selectProfile"]>,
	tenant: string,
	signal: AbortSignal,
): Promise<DelegatedTenant> {
	if (!profile.delegatedAccess) throw new SurveyError("The selected profile does not have Delegated Access.");
	const cursors = new Set<string>();
	const matches = new Map<string, DelegatedTenant>();
	let cursor: string | undefined;
	do {
		const page = await discoverManagedTenants(profile.apiUrl, profile.apiToken, tenant, cursor, signal);
		if (page.kind !== "available") throw new SurveyError("Unable to verify the requested managed tenant.");
		for (const item of page.tenants) {
			if (item.routeName === tenant) matches.set(item.tenantId, item);
		}
		cursor = page.next;
		if (!cursor) break;
		if (cursors.has(cursor)) throw new SurveyError("Managed tenant verification repeated a page cursor.");
		cursors.add(cursor);
	} while (cursor);
	const match = matches.size === 1 ? matches.values().next().value : undefined;
	if (!match) throw new SurveyError("The profile did not resolve the requested managed tenant uniquely.");
	return match;
}

async function run() {
	const { values } = parseArgs({
		options: {
			help: { type: "boolean" },
			profile: { type: "string" },
			tenant: { type: "string" },
			mode: { type: "string" },
			catalog: { type: "string" },
			"state-dir": { type: "string" },
			fixtures: { type: "string" },
			namespace: { type: "string" },
			"prepare-fixtures": { type: "boolean" },
			"tenant-wide": { type: "boolean" },
			"seed-file": { type: "string" },
			inventory: { type: "boolean" },
			screenshots: { type: "boolean" },
			responses: { type: "boolean" },
			"bootstrap-reads": { type: "boolean" },
			"max-routes": { type: "string" },
			"defer-inconclusive": { type: "boolean" },
			"max-pages": { type: "string" },
			route: { type: "string", multiple: true },
			rescan: { type: "boolean" },
			"restart-controls": { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(usage);
		return;
	}
	const { profile, tenant, mode, catalog: input, "state-dir": stateDir } = values;
	const limit = values["max-routes"];
	const maxPages = values["max-pages"] === undefined ? undefined : Number(values["max-pages"]);
	const max = values.route?.length ?? (limit === undefined ? Infinity : Number(limit));
	if (
		!profile ||
		!tenant ||
		!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant) ||
		(mode !== "direct" && mode !== "managed_support") ||
		!stateDir ||
		(values.namespace !== undefined && !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(values.namespace)) ||
		(values.namespace !== undefined && values["tenant-wide"]) ||
		(values.inventory && (values.route || limit || values.namespace !== undefined || values["tenant-wide"])) ||
		(values["prepare-fixtures"] &&
			(!values.namespace ||
				values.route ||
				limit ||
				values.inventory ||
				values.responses ||
				values["bootstrap-reads"])) ||
		(values.screenshots && (values.route?.length !== 1 || values.responses)) ||
		(values.route && limit) ||
		(values["defer-inconclusive"] && (!limit || values.responses)) ||
		(values.rescan && (!values.route || values.responses)) ||
		(values["restart-controls"] && !values.rescan) ||
		(maxPages !== undefined &&
			(!values.route ||
				values.responses ||
				!Number.isSafeInteger(maxPages) ||
				maxPages < 1 ||
				maxPages > maxSurveyPages)) ||
		(values.responses && values["bootstrap-reads"]) ||
		max < 1 ||
		(max !== Infinity && !Number.isSafeInteger(max))
	)
		throw new SurveyError(usage);

	const dir = await privateDirectory(stateDir);
	const { baseline, catalogue } = await loadSurveyCatalogue(input, AbortSignal.timeout(60_000)).catch(error => {
		throw new SurveyError(error instanceof Error ? error.message : "The Console catalogue could not be verified.");
	});
	const seedBytes = values["seed-file"] ? await readFile(values["seed-file"], "utf8") : undefined;
	const seeds = seedBytes === undefined ? [] : surveySeedTemplates(JSON.parse(seedBytes));
	const sweepScope: SurveyScope = values["tenant-wide"] ? null : values.namespace;
	const catalog = new SurveyCatalog(catalogue, sweepScope, seeds);
	const fixtureBytes = values.fixtures ? await readFile(values.fixtures, "utf8") : "{}";
	const fixtures = JSON.parse(fixtureBytes) as SurveyFixtures;
	if (
		!fixtures ||
		Array.isArray(fixtures) ||
		typeof fixtures !== "object" ||
		Object.values(fixtures).some(item => typeof item?.name !== "string" || typeof item.namespace !== "string")
	)
		throw new SurveyError("Each fixture must provide a name and namespace.");

	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	let service: ContextService | undefined;
	try {
		await Settings.init({ cwd: dir });
		const settings = Settings.instance;
		service = ContextService.forSettings(settings);
		await service.listContexts();
		const selected = service.selectProfile(profile);
		const origin = new URL(selected.apiUrl);
		const officialHost = /^[a-z0-9][a-z0-9-]{0,62}\.console\.ves\.volterra\.io$/;
		if (origin.protocol !== "https:" || !officialHost.test(origin.hostname) || `${origin.origin}/` !== origin.href)
			throw new SurveyError("The saved profile is not an operating Console origin.");
		if (mode === "direct" && origin.hostname !== `${tenant}.console.ves.volterra.io`)
			throw new SurveyError("The saved operating profile does not match the requested tenant.");
		const managed = mode === "managed_support" ? await resolveTenant(selected, tenant, controller.signal) : undefined;
		const scope = managed ? { kind: "managed" as const, ...managed } : { kind: "operating" as const };
		const verified = await service.prepareTenantContext({ name: selected.name }, scope, dir, origin.origin);
		controller.signal.throwIfAborted();
		verified.commit();
		service.stopRevalidation();
		const execution = captureNextContextExecution(settings);
		const context = consoleContext(execution);
		const token = execution.environment[XCSH_API_TOKEN];
		if (!context || !token || context.mode !== mode || !isUnchangedConsoleExecution(settings, execution))
			throw new SurveyError("The selected Console context changed before the survey.");
		const signal = AbortSignal.any([controller.signal, consoleContextChangeSignal(settings)]);
		const assertCurrent = () => {
			signal.throwIfAborted();
			if (!isUnchangedConsoleExecution(settings, execution)) {
				controller.abort();
				throw new SurveyError("The selected Console context changed during the survey.");
			}
		};
		let tenantIdentity = managed?.tenantId ?? selected.name;
		const verifiedNamespaces = new Set<string>();
		const client = service.getApiClient();
		const readVerifiedNamespaces = async () => {
			if (!client) throw new SurveyError("The verified tenant has no namespace inventory client.");
			const inventory = await client.readNamespaceInventory(signal);
			assertCurrent();
			const { tenantId } = inventory;
			if (!tenantId || (managed && tenantId !== managed.tenantId))
				throw new SurveyError("The namespace inventory does not match the verified tenant identity.");
			for (const name of inventory.names) verifiedNamespaces.add(name);
			return { inventory, tenantId, client };
		};
		if (values.inventory || sweepScope !== undefined) {
			const { inventory, tenantId, client: verifiedClient } = await readVerifiedNamespaces();
			tenantIdentity = tenantId;
			if (values.namespace !== undefined && !inventory.names.includes(values.namespace))
				throw new SurveyError("The requested namespace is absent from the verified inventory.");
			if (values["prepare-fixtures"] && values.namespace) {
				const close = await lockSurveyDirectory(dir).catch(error => {
					if (error instanceof Error && error.message.startsWith("The survey directory"))
						throw new SurveyError(error.message);
					throw error;
				});
				try {
					const existing = await stat(resolve(dir, "checkpoint.json")).catch((error: NodeJS.ErrnoException) => {
						if (error.code !== "ENOENT") throw error;
						return undefined;
					});
					if (existing) throw new SurveyError("Prepare namespace fixtures before creating its survey checkpoint.");
					const { fixtures: verified, outcomes } = await prepareSurveyFixtures(
						verifiedClient,
						catalog,
						mode,
						{ namespace: values.namespace, tenant, tenantId: tenantIdentity },
						fixtures,
						signal,
					);
					assertCurrent();
					const file = resolve(dir, "survey-fixtures.json");
					const pending = `${file}.${crypto.randomUUID()}.next`;
					try {
						await writeFile(pending, `${JSON.stringify(verified)}\n`, { mode: 0o600, flag: "wx" });
						await link(pending, file);
					} finally {
						await unlink(pending).catch((error: NodeJS.ErrnoException) => {
							if (error.code !== "ENOENT") throw error;
						});
					}
					console.log(JSON.stringify({ mode, fixtureQualification: outcomes }));
					return;
				} finally {
					await close();
				}
			}
			if (values.inventory) {
				await writeFile(resolve(dir, "namespace-inventory.json"), `${JSON.stringify(inventory)}\n`, {
					mode: 0o600,
					flag: "wx",
				});
				console.log(JSON.stringify({ mode, namespaceCount: inventory.names.length }));
				return;
			}
		}
		const namespace = sweepScope === undefined ? context.namespace : (sweepScope ?? undefined);
		const root = new URL(context.base);
		const prefix = root.pathname === "/" ? "" : root.pathname;
		const identity: SurveyIdentity = {
			mode,
			target: `${context.base}:${tenantIdentity}`,
			baseline,
			fixtureRevision: digest(JSON.stringify([namespace, fixtureBytes])),
			...(sweepScope !== undefined ? { namespace: sweepScope } : {}),
			...(seedBytes !== undefined ? { seedRevision: digest(seedBytes) } : {}),
			...(values.responses ? { responseAudit: true as const } : {}),
			...(values["bootstrap-reads"] ? { bootstrapReads: true as const } : {}),
		};
		const survey = await openSurvey(dir, identity, catalog).catch(error => {
			if (error instanceof Error && /^The survey (?:checkpoint|directory)/.test(error.message))
				throw new SurveyError(error.message);
			throw error;
		});
		try {
			if (Object.values(survey.state.results).some(result => result.retryAt && result.retryAt > Date.now()))
				throw new SurveyError("The saved rate-limit retry window has not ended.");
			const selectedJobs = values.route ? survey.selectVisits(values.route, values.rescan) : undefined;
			if (values.route && !selectedJobs)
				throw new SurveyError(
					values.rescan ? "The route has no pending discovery visit." : "The route is not in this survey queue.",
				);
			if (!selectedJobs && !survey.next()) {
				console.log(
					JSON.stringify({
						mode,
						completed: 0,
						pending: survey.state.jobs.filter(job => surveyGap(survey.state.results[job.template])).length,
						discoveryPassPending: survey.state.scan?.templates.length ?? 0,
						stalled: Boolean(survey.state.stalled),
						discoveryComplete: Boolean(survey.state.discoveryComplete),
						outcomes: counts(survey.state.results),
					}),
				);
				return;
			}
			const objectBindings = new Map<string, ReturnType<typeof qualifyNamespaceDetail>>();
			const fixtureReads = new Map<string, ReturnType<typeof qualifySurveyFixture>>();
			let botNamespaceInventory: ReturnType<typeof readVerifiedNamespaces> | undefined;
			let billingSummary: ReturnType<NonNullable<typeof client>["readDailyBillingUsageSummary"]> | undefined;
			let billingTypes = new Map<string, string>();
			const planVisit = async (job: SurveyVisit): Promise<PlannedVisit> => {
				const target = catalog.plan(job, namespace, fixtures);
				if (
					!target &&
					client &&
					typeof sweepScope === "string" &&
					verifiedNamespaces.has(sweepScope) &&
					job.template === PROTECTED_DOMAIN_DRAWER &&
					catalog.fixtureNamespace(job.template) === sweepScope
				) {
					const boundary = await confirmProtectedDomainIdentityBoundary(
						client,
						mode,
						{ namespace: sweepScope, tenant, tenantId: tenantIdentity },
						signal,
					);
					assertCurrent();
					if (boundary?.outcome === "rate-limited" || boundary?.outcome === "access-denied")
						return { result: boundary };
					if (boundary?.outcome === "policy-blocked") {
						await survey.trace({ mode, template: job.template, phase: "fixture-identity-boundary", ...boundary });
						return { result: { outcome: boundary.outcome, protectedDomainInventoryIdentityBoundary: true } };
					}
					if (boundary?.outcome === "fixture-unavailable") {
						const proof = { kind: "protected_domain", outcome: "empty" } as const;
						await survey.trace({ mode, template: job.template, phase: "fixture-qualification", ...proof });
						return { result: { outcome: boundary.outcome, fixtureCheck: proof } };
					}
				}
				const namedFeature = target ? billingUsageFeature(target.path) : undefined;
				const billingDetails =
					namedFeature !== undefined ||
					job.template === BILLING_USAGE_DETAIL ||
					job.template === BILLING_USAGE_DETAILS;
				if (billingDetails && client && sweepScope === null) {
					billingSummary ??= client.readDailyBillingUsageSummary(signal);
					const summary = await billingSummary;
					assertCurrent();
					if (summary.status === 429)
						return {
							result: {
								outcome: "rate-limited",
								retryAt: Date.now() + Math.max(1000, retryAfterMs(summary.retryAfter, 0)),
							},
						};
					billingTypes =
						summary.status === 200 && !summary.invalidBody ? billingSummaryTypes(summary.body) : new Map();
					const name = namedFeature ?? billingTypes.keys().next().value;
					const verified = name !== undefined && billingTypes.has(name);
					await survey.trace({
						mode,
						template: job.template,
						phase: "fixture-qualification",
						kind: "billing_feature",
						outcome: verified ? "verified" : "list-unverified",
					});
					if (verified) {
						const resolved =
							target ??
							catalog.plan(job, namespace, {
								...fixtures,
								[job.template]: { name, namespace: "system" },
							});
						if (resolved)
							return {
								target: namedFeature
									? {
											...resolved,
											subject: { name: namedFeature, namespace: "system", kind: resolved.subject?.kind },
										}
									: resolved,
							};
					}
					if (summary.status === 401 || summary.status === 403) return { result: { outcome: "access-denied" } };
					return { result: { outcome: "inconclusive" } };
				}
				if (!target && job.template === CDN_DISTRIBUTION_PERFORMANCE_REPORT && values.namespace && client) {
					const qualified = await qualifyCdnPerformanceFixture(
						client,
						{ namespace: values.namespace, tenant, tenantId: tenantIdentity },
						signal,
					);
					assertCurrent();
					await survey.trace({
						mode,
						template: job.template,
						phase: "fixture-qualification",
						kind: "cdn_loadbalancer",
						outcome:
							"fixture" in qualified
								? "verified"
								: qualified.result.outcome === "fixture-unavailable"
									? "empty"
									: qualified.result.outcome,
					});
					if ("result" in qualified)
						return qualified.result.outcome === "fixture-unavailable"
							? { result: { ...qualified.result, fixtureCheck: { kind: "cdn_loadbalancer", outcome: "empty" } } }
							: { result: qualified.result };
					const scoped = catalog.plan(job, namespace, { ...fixtures, [job.template]: qualified.fixture });
					return scoped ? { target: scoped } : { result: { outcome: "inconclusive" } };
				}
				const alertNamespaceDrawer = isNamespaceAlertPoliciesDrawer(job.template);
				if (target && !alertNamespaceDrawer) return { target };
				const boundNamespace = alertNamespaceDrawer ? catalog.fixtureNamespace(job.template) : undefined;
				if (alertNamespaceDrawer && (!boundNamespace || !verifiedNamespaces.has(boundNamespace)))
					return { result: { outcome: "inconclusive" } };
				const objectKind =
					job.template === NAMESPACE_DETAIL_TEMPLATE || alertNamespaceDrawer
						? "namespace"
						: job.template === SUPPORT_DETAIL_TEMPLATE && verifiedNamespaces.has("system")
							? "support_case"
							: virtualSiteSubview(job.template) !== undefined
								? "virtual_site"
								: undefined;
				if (objectKind && client && verifiedNamespaces.size) {
					const bindingKey = boundNamespace ? "namespace:" + boundNamespace : objectKind;
					const read =
						objectBindings.get(bindingKey) ??
						(objectKind === "namespace"
							? qualifyNamespaceDetail(
									client,
									boundNamespace ? new Set([boundNamespace]) : verifiedNamespaces,
									tenantIdentity,
									signal,
								)
							: objectKind === "support_case"
								? qualifySupportDetail(client, mode, tenant, tenantIdentity, signal)
								: qualifyVirtualSiteDetail(client, mode, verifiedNamespaces, tenant, tenantIdentity, signal));
					objectBindings.set(bindingKey, read);
					const qualified = await read;
					assertCurrent();
					await survey.trace({
						mode,
						template: job.template,
						phase: "fixture-qualification",
						kind: objectKind,
						outcome: qualified.outcome,
					});
					if (qualified.outcome === "verified") {
						const scoped = catalog.plan(job, namespace, { ...fixtures, [job.template]: qualified.fixture });
						if (scoped) return { target: scoped };
					}
					if (qualified.outcome === "rate-limited")
						return { result: { outcome: "rate-limited", retryAt: qualified.retryAt } };
					return { result: { outcome: "inconclusive" } };
				}
				const kind = catalog.fixtureKind(job.template);
				const fixtureNamespace = catalog.fixtureNamespace(job.template);
				if (!kind || !fixtureNamespace || !verifiedNamespaces.has(fixtureNamespace) || !client) {
					await survey.trace({
						mode,
						template: job.template,
						phase: "fixture-qualification",
						outcome: "binding-unverified",
					});
					return { result: { outcome: "inconclusive" } };
				}
				const key = [fixtureNamespace, kind].join(":");
				const read =
					fixtureReads.get(key) ??
					qualifySurveyFixture(
						client,
						kind,
						mode,
						{ namespace: fixtureNamespace, tenant, tenantId: tenantIdentity },
						signal,
					);
				fixtureReads.set(key, read);
				try {
					const qualified = await read;
					assertCurrent();
					if (qualified.outcome === "shared-ownership-boundary") {
						await survey.trace({
							mode,
							template: job.template,
							phase: "fixture-identity-boundary",
							kind,
							namespace: fixtureNamespace,
							...qualified,
						});
						return { result: { outcome: "policy-blocked", virtualSiteInventoryOwnershipBoundary: true } };
					}
					await survey.trace({
						mode,
						template: job.template,
						phase: "fixture-qualification",
						kind,
						outcome: qualified.outcome,
					});
					if (qualified.outcome === "verified") {
						const scopedTarget = catalog.plan(job, namespace, { ...fixtures, [job.template]: qualified.fixture });
						if (scopedTarget) return { target: scopedTarget };
					}
					if (qualified.outcome === "empty")
						return {
							result: {
								outcome: "fixture-unavailable",
								fixtureCheck: { kind, outcome: "empty" },
							},
						};
					if (qualified.outcome === "access-denied")
						return {
							result: {
								outcome: "access-denied",
								fixtureCheck: { kind, outcome: "access-denied" },
							},
						};
					return { result: { outcome: "inconclusive" } };
				} catch (error) {
					if (!(error instanceof SurveyFixtureRateLimited)) throw error;
					return { result: { outcome: "rate-limited", retryAt: error.retryAt } };
				}
			};
			const session = createSurveySession(
				async report => {
					let browser: ConsoleBrowser | undefined;
					const activeReport = report ? { path: report, currentPage: () => browser?.page.url() } : undefined;
					const proxy = await startConsoleProxy({
						upstream: root.origin,
						prefix,
						token,
						signal,
						mode: "survey",
						billingFeatureType: name => billingTypes.get(name),
						...(values["bootstrap-reads"] ? { bootstrapReads: true as const } : {}),
						...(activeReport &&
							(auditLogSurveyScope(activeReport.path)
								? { auditLogReport: activeReport }
								: waapReportScope(activeReport.path)
									? { waapReport: activeReport }
									: { scopedReport: activeReport })),
					});
					let closing = false;
					try {
						if (!values.responses)
							browser = await launchConsoleBrowser({
								proxy,
								signal,
								onClosed: () => {
									if (!closing) stop();
								},
							});
						return {
							proxy,
							browser,
							async close() {
								closing = true;
								try {
									await browser?.close();
								} finally {
									proxy.close();
								}
							},
						};
					} catch (error) {
						proxy.close();
						throw error;
					}
				},
				signal,
				replaying => survey.trace({ mode, event: "local-session-expired", replaying }),
			);
			try {
				if (values.responses) {
					let completed = 0;
					while (completed < max) {
						const job = selectedJobs ? selectedJobs[completed] : survey.next();
						if (!job) break;
						assertCurrent();
						const retryAt = survey.state.results[job.template]?.retryAt;
						if (retryAt && retryAt > Date.now())
							throw new SurveyError("The saved rate-limit retry window has not ended.");
						const planned: PlannedVisit = job.path ? { target: { path: job.path } } : await planVisit(job);
						if (planned.result) {
							await survey.record(job.template, planned.result);
							if (planned.result.outcome === "rate-limited")
								throw new SurveyError(
									"The fixture inventory was rate limited. Resume after the service permits reads.",
								);
						} else {
							const path = planned.target.path;
							const receipt = await surveyAttempts(
								async attempt =>
									session.use(async ({ proxy }) => {
										assertCurrent();
										const visit = await visitSurveyResponse({
											proxy,
											path,
											prefix,
											upstream: root.origin,
											catalog,
											signal,
										});
										assertCurrent();
										await survey.trace({
											mode,
											template: job.template,
											phase: "responses",
											attempt,
											...visit,
										});
										return visit;
									}),
								signal,
							);
							await survey.record(job.template, receipt.result, receipt.discovered);
							if (receipt.result.outcome === "rate-limited")
								throw new SurveyError(
									"The rate-limit retry budget was exhausted. Resume after the service permits reads.",
								);
							await delay(225, undefined, { signal });
						}
						completed++;
					}
					console.log(
						JSON.stringify({
							mode,
							completed,
							pending: survey.state.jobs.length - Object.keys(survey.state.results).length,
							outcomes: counts(survey.state.results),
						}),
					);
					return;
				}
				let completed = 0;
				const attempted = new Set<string>();
				while (completed < max) {
					const job = selectedJobs ? selectedJobs[completed] : survey.next(attempted);
					if (!job) break;
					attempted.add(job.scan ? `scan:${job.template}` : job.template);
					assertCurrent();
					const retryAt = survey.state.results[job.template]?.retryAt;
					if (retryAt && retryAt > Date.now())
						throw new SurveyError("The saved rate-limit retry window has not ended.");
					const planned = await planVisit(job);
					if (planned.result) {
						await survey.record(job.template, planned.result, [], job.scan);
						if (planned.result.outcome === "rate-limited")
							throw new SurveyError(
								"The fixture inventory was rate limited. Resume after the service permits reads.",
							);
						completed++;
						continue;
					}
					const target = planned.target;
					const visit = async (phase: "initial" | "replay" | "discovery") => {
						const progressByRoute = job.scan ? survey.state.scanProgress : survey.state.progress;
						const savedResult = survey.state.results[job.template];
						const retryFullCoverage =
							values["restart-controls"] ||
							(!job.scan &&
								savedResult?.coverage?.responses === "gap" &&
								savedResult.coverage.interactions === "complete");
						const botDefense = values["bootstrap-reads"] ? botDefenseSurveyRead(target.path, prefix) : undefined;
						const loadBalancerNamespace = httpLoadBalancerListNamespace(target.path);
						if (
							sweepScope === undefined &&
							(botDefense || (loadBalancerNamespace && loadBalancerNamespace !== "default"))
						) {
							botNamespaceInventory ??= readVerifiedNamespaces();
							await botNamespaceInventory;
						}
						const securityView =
							target.subject?.kind === "http_loadbalancer"
								? httpLoadBalancerSecurityView(target.path)
								: undefined;
						const virtualSite =
							target.subject?.kind === "virtual_site" ? virtualSiteView(target.path) : undefined;
						const scopedVirtualSite =
							virtualSite?.namespace === "default" ||
							(virtualSite &&
								virtualSite.namespace === target.subject?.namespace &&
								virtualSite.name === target.subject?.name &&
								verifiedNamespaces.has(virtualSite.namespace));
						const cdnRequest =
							target.subject?.kind === "cdn_loadbalancer" ? cdnRequestsView(target.path) : undefined;
						const scopedCdnRequest =
							cdnRequest &&
							cdnRequest.namespace === target.subject?.namespace &&
							cdnRequest.name === target.subject?.name &&
							verifiedNamespaces.has(cdnRequest.namespace);
						const report =
							values["bootstrap-reads"] &&
							(waapReportScope(target.path) ||
								auditLogSurveyScope(target.path) ||
								billingSummaryDuration(target.path) ||
								alertsHistoryScope(target.path) ||
								botReportHistoryNamespace(target.path) ||
								(botDefense && verifiedNamespaces.has(botDefense.namespace)) ||
								httpMonitorViewNamespace(target.path) ||
								atiSurveyReads(prefix, target.path) ||
								dnsPerformanceRoute(target.path) ||
								dnsZoneMetricsLanding(target.path) ||
								(securityView && verifiedNamespaces.has(securityView.namespace)) ||
								csdSurveyScope(target.path) ||
								cdnPerformanceNamespace(target.path) ||
								scopedCdnRequest ||
								transitUsageLanding(target.path) ||
								scopedVirtualSite ||
								siteMapNamespace(target.path) ||
								distributedAppsSurvey(target.path, prefix) ||
								(loadBalancerNamespace &&
									(loadBalancerNamespace === "default" || verifiedNamespaces.has(loadBalancerNamespace))) ||
								target.path === ACCESS_LOG_REPORT)
								? target.path
								: undefined;
						let restartAfterStreamFailure = false;
						let reopenAuthorizationSession = false;
						return surveyAttempts(
							async attempt => {
								if (reopenAuthorizationSession) {
									reopenAuthorizationSession = false;
									await session.close();
									await survey.trace({
										mode,
										template: job.template,
										phase,
										attempt,
										event: "upstream-authorization-reopen",
									});
								}
								return session.use(async ({ proxy, browser }) => {
									assertCurrent();
									if (!browser) throw new SurveyError("The survey browser was not opened.");
									await browser.page.goto("about:blank", { waitUntil: "domcontentloaded", signal });
									const receipt = await visitSurveyPage({
										...target,
										page: browser.page,
										proxy,
										prefix,
										template: job.template,
										catalog,
										mode,
										signal,
										...(client && sweepScope !== undefined
											? { inventoryContext: { client, tenant, tenantId: tenantIdentity } }
											: {}),
										discover: phase !== "replay",
										maxPages,
										...(values.screenshots &&
											phase !== "replay" && {
												capture: async (stage: SurveyCapturePhase) => {
													const data = await browser.page.screenshot();
													await writeFile(resolve(dir, `${phase}-${attempt}-${stage}.png`), data, {
														mode: 0o600,
													});
												},
											}),
										...(phase !== "replay"
											? {
													progress:
														retryFullCoverage || restartAfterStreamFailure
															? undefined
															: progressByRoute[job.template],
													onProgress: (progress, found) => survey.saveProgress(job, progress, found),
												}
											: {}),
									});
									assertCurrent();
									const { progress: _progress, ...trace } = receipt;
									await survey.trace({ mode, template: job.template, phase, attempt, ...trace });
									return receipt;
								}, report);
							},
							signal,
							{
								deferInconclusive:
									values["defer-inconclusive"] && phase === "initial" && !savedResult && job.template !== HOME,
								retryTransport: receipt => {
									reopenAuthorizationSession = receipt.bootstrapAuthorizationFailed === true;
									restartAfterStreamFailure =
										phase !== "discovery" && retryableSurveyStreamFailure(receipt, phase === "replay");
									return (
										reopenAuthorizationSession ||
										receipt.bootstrapScriptFailure === true ||
										restartAfterStreamFailure
									);
								},
							},
						);
					};
					const first = await visit(job.scan ? "discovery" : "initial");
					first.result.coverage = first.coverage;
					const discoveries = [...first.discovered];
					const needsReplay =
						!job.scan &&
						(first.result.tcpReportPolicyBoundary === true ||
							first.result.botCoveragePolicyBoundary === true ||
							[
								"page-rendered",
								"subject-verified",
								"subject-unconfirmed",
								"redirect",
								"unavailable",
								"fixture-unavailable",
							].includes(first.result.outcome));
					if (needsReplay) {
						const replay = await visit("replay");
						first.result.replay = replay.result.outcome;
						first.result.replayLanding = replay.result.landing;
						first.result.replayCoverage = replay.coverage;
						if (first.result.outcome !== replay.result.outcome || first.result.landing !== replay.result.landing)
							first.result.replayConflict = true;
						if (replay.result.retryAt) first.result.retryAt = replay.result.retryAt;
						discoveries.push(...replay.discovered);
					}
					await survey.record(job.template, first.result, discoveries, job.scan);
					completed++;
					if (!job.scan && job.template === HOME && first.result.outcome !== "page-rendered") {
						console.log(
							JSON.stringify({
								mode,
								completed,
								home: first.result.outcome,
								outcomes: counts(survey.state.results),
							}),
						);
						throw new SurveyError(
							"Console Home could not be verified. Inspect the private trace before continuing.",
						);
					}
					if (first.result.outcome === "rate-limited" || first.result.replay === "rate-limited")
						throw new SurveyError(
							"The rate-limit retry budget was exhausted. Resume after the service permits reads.",
						);
					await delay(225, undefined, { signal });
				}
				console.log(
					JSON.stringify({
						mode,
						completed,
						pending: survey.state.jobs.filter(job => surveyGap(survey.state.results[job.template])).length,
						retrySweepPending: survey.state.sweep?.retries.length ?? 0,
						discoveryPassPending: survey.state.scan?.templates.length ?? 0,
						stalled: Boolean(survey.state.stalled),
						discoveryComplete: Boolean(survey.state.discoveryComplete),
						outcomes: counts(survey.state.results),
					}),
				);
			} finally {
				await session.close();
			}
		} finally {
			await survey.close();
		}
	} finally {
		service?.stopRevalidation();
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

function counts(results: Record<string, { outcome: string }>) {
	const totals: Record<string, number> = {};
	for (const { outcome } of Object.values(results)) totals[outcome] = (totals[outcome] ?? 0) + 1;
	return totals;
}

await run().catch(error => {
	if (error instanceof SurveyFixtureRateLimited) {
		console.error("Namespace fixture qualification is rate-limited.");
		process.exitCode = 75;
		return;
	}
	console.error(
		error instanceof SurveyError ? error.message : "Console survey stopped. Check the private inputs and trace.",
	);
	process.exitCode = 1;
});
