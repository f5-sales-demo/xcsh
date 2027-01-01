import { getProjectDir, getXCSHConfigDir } from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import { SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { Settings } from "../config/settings";
import {
	AssessmentEvidence,
	type AssessmentRequest,
	readAssessmentSnapshot,
	writeAssessmentSnapshot,
} from "./waf-assessment-snapshot";
import { assessApplications, configPath } from "./waf-coverage";
import { readKev, readNvd } from "./waf-cve-criteria";
import { readF5Advisory, readLog4jDisclosures, researchSignatures, searchCveKeywords } from "./waf-research";
import {
	addResearchCoverage,
	type CandidateReport,
	type ResearchCoverage,
	scopeCoverage,
} from "./waf-research-coverage";
import {
	isSignatureFilter,
	type JsonObject,
	publicVulnerabilityQuery,
	publishedRecord,
	type ReadApi,
	SignatureCatalog,
} from "./waf-signatures";
import { ContextService } from "./xcsh-context";
import { assertDelegatedRequest } from "./xcsh-delegated-access";

// Project F5 responses to the fields consumed by the catalog and policy evaluator.
// Inventory errors and page tokens are represented only by their presence.
const evidenceFields = new Set(
	`
	version not_modified attack_signatures id name accuracy risk attack_type systems references description last_update
	status items errors next_page_token owner_view kind namespace spec metadata system_metadata uid disable disabled
	vtrp_stale cdn_site_status site error waf_signatures_status deployment_state deployed_version
	release_signatures added_signature_ids updated_signature_ids staged_signatures state active_service_policies service_policies policies service_policies_from_namespace
	rule_list legacy_rule_list rules waf_action expiration_timestamp policy
	waf_skip_processing app_firewall_detection_control exclude_signature_contexts exclude_attack_type_contexts
	signature_id exclude_attack_type any_domain any_path methods context_name context
	waf_exclusion waf_exclusion_policy waf_exclusion_rules waf_exclusion_inline_rules
	type proxy waf_type app_firewall disable_waf inherit_waf routes route_state_disabled custom_route_object route_ref
	simple_route advanced_options redirect_route direct_response_route blocking monitoring detection_settings
	signature_selection_setting default_signature_setting signature_settings_by_accuracy only_high_accuracy_signatures
	high_medium_accuracy_signatures high_medium_low_accuracy_signatures default_detection_settings high_accuracy_action
	medium_accuracy_action low_accuracy_action attack_type_settings default_attack_type_settings disabled_attack_types
	disable_staging stage_new_signatures stage_new_and_updated_signatures staging_period enable_suppression disable_suppression
	enable_ai_enhancements disable_ai_enhancements mitigate_high_medium_risk_action mitigate_high_risk_action
`
		.trim()
		.split(/\s+/),
);

function f5Evidence(value: unknown, token: string): unknown {
	if (Array.isArray(value)) return value.map(entry => f5Evidence(entry, token));
	if (typeof value === "string") return token ? value.replaceAll(token, "[redacted]") : value;
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => evidenceFields.has(key))
			.map(([key, entry]) => {
				if (key === "errors") return [key, Array.isArray(entry) && entry.length ? [true] : []];
				if (key === "next_page_token" || key === "error") return [key, Boolean(entry)];
				return [key, f5Evidence(entry, token)];
			}),
	);
}

async function resolveReader(selector: string, signal: AbortSignal) {
	const cwd = getProjectDir();
	await Settings.init({ cwd, inMemory: true });
	const service = ContextService.init(getXCSHConfigDir());
	const { apiToken, apiUrl, delegatedTenant, name } = service.selectProfile(selector);
	if (!apiToken) throw Error("The selected F5 login profile has no API credential.");
	const base = apiUrl.replace(/\/+$/, "");
	const transport = new SingleAttemptTransport(
		apiToken,
		signal,
		delegatedTenant ? requestUrl => assertDelegatedRequest(base, requestUrl) : undefined,
	);
	const read: ReadApi = async (path, body) => {
		const response = await transport.request({ url: base + path, method: body ? "POST" : "GET", body });
		if (response.httpStatus < 200 || response.httpStatus >= 300) throw Error("F5 source rejected the read.");
		return f5Evidence(response.body, apiToken);
	};
	return { read, privateValues: [base, apiToken, name, delegatedTenant?.routeName] };
}

type Options = { snapshotOut?: string; snapshotIn?: string };
type Dependencies = { now?: () => number; resolveReader?: typeof resolveReader };

export async function runAssessment(request: AssessmentRequest, options: Options, dependencies: Dependencies = {}) {
	if (options.snapshotIn !== undefined && options.snapshotOut !== undefined)
		throw new CliUsageError("Choose either --snapshot-in or --snapshot-out.");
	if (options.snapshotIn === "" || options.snapshotOut === "") throw new CliUsageError("Snapshot path is required.");
	const scope = request.operation === "waf coverage" ? request.scope : undefined;
	const isLiteral = Boolean(scope && (/^\d+$/.test(request.query) || isSignatureFilter.test(request.query)));
	if (scope) {
		const app = /^(?:(http_loadbalancers|cdn_loadbalancers|virtual_hosts)\/)?([^/]+)$/.exec(scope.application);
		if (!scope.context || !app || scope.application.length > 253)
			throw new CliUsageError("Invalid context or application.");
		try {
			configPath(scope.namespace, app[1] ?? "http_loadbalancers", app[2]);
		} catch {
			throw new CliUsageError("Invalid namespace or application.");
		}
	}
	if (!request.query || request.query.length > 200 || /[\x00-\x1f]/.test(request.query))
		throw new CliUsageError("Supply a non-empty query of at most 200 characters.");
	const localTerms = isLiteral
		? request.query
		: publicVulnerabilityQuery(request.query, [scope?.application, scope?.namespace, scope?.context]);
	if (!localTerms) throw new CliUsageError("Supply vulnerability terms without private identifiers or URLs.");

	const snapshot = options.snapshotIn ? await readAssessmentSnapshot(options.snapshotIn, request) : undefined;
	const time = snapshot?.time ?? (dependencies.now ?? Date.now)();
	const assessmentTime = new Date(time).toISOString();
	const evidence = new AssessmentEvidence(snapshot?.evidence);
	const signal = AbortSignal.timeout(60_000);
	const binding =
		scope && !snapshot ? await (dependencies.resolveReader ?? resolveReader)(scope.context, signal) : undefined;
	const query = isLiteral ? localTerms : publicVulnerabilityQuery(localTerms, binding?.privateValues ?? []);
	// Require the same terms for replay and keep resolved private context values out of public queries.
	if (query !== localTerms) throw new CliUsageError("Supply vulnerability terms without private identifiers.");
	const read: ReadApi = (path, body) => evidence.read("f5", path, () => binding!.read(path, body));
	if (snapshot?.legacyWafEvidence) read.legacyWafEvidence = true;
	const catalogPromise = scope
		? new SignatureCatalog().refresh("assessment", read)
		: Promise.reject(Error("F5 catalog is not in scope"));
	const result: ResearchCoverage & {
		candidates?: CandidateReport[];
		criteria?: string[];
		signatures?: unknown[];
	} = { notes: [] };
	let catalogVersion: string | null = null;
	let catalogAvailable = false;
	if (scope && isLiteral) {
		const catalog = await catalogPromise;
		catalogAvailable = true;
		catalogVersion = catalog.version;
		const signatures = catalog.find(query);
		if (signatures.length > 100) throw new CliUsageError("Narrow coverage to at most 100 signatures.");
		result.signatures = signatures;
		result.coverage = scopeCoverage(
			await assessApplications(
				scope.namespace,
				signatures,
				read,
				signal,
				catalog.version,
				undefined,
				scope.application,
				time,
			),
			scope.namespace,
			scope.application,
		);
	} else {
		const research = await researchSignatures(
			query,
			{
				catalog: catalogPromise,
				catalogConfigured: Boolean(scope),
				keyword: async term =>
					(await evidence.read("keyword", term, () => searchCveKeywords(term, signal))) as Awaited<
						ReturnType<typeof searchCveKeywords>
					>,
				record: id => evidence.read("cve", id, () => publishedRecord(id, signal)),
				nvd: async criteria => {
					const { records, total } = (await evidence.read("nvd", query, async () => {
						const found = await readNvd(criteria, signal);
						return { total: found.total, records: [...found.records] };
					})) as { records: [string, JsonObject][]; total: number };
					return { records: new Map(records), total };
				},
				kev: async () =>
					new Set((await evidence.read("kev", "catalog", async () => [...(await readKev(signal))])) as string[]),
				family: async term => {
					const found = (await evidence.read("family", term, async () => {
						const { ids, notes } = await readLog4jDisclosures(term, signal);
						return { ids: [...ids].map(([id, links]) => [id, [...links]]), notes };
					})) as { ids: [string, string[]][]; notes: string[] };
					return { ids: new Map(found.ids.map(([id, links]) => [id, new Set(links)])), notes: found.notes };
				},
				advisory: async url => (await evidence.read("advisory", url, () => readF5Advisory(url, signal))) as string,
			},
			signal,
		);
		catalogAvailable = Boolean(research.catalog);
		catalogVersion = research.catalog?.version ?? null;
		result.candidates = research.candidates;
		result.criteria = research.criteria;
		result.notes = research.notes;
		if (research.clarify) result.clarification = "Supply a product, version, or vendor advisory.";
		if (scope) {
			result.combinedCoverage = true;
			await addResearchCoverage(
				result,
				result.candidates,
				scope.namespace,
				read,
				scope.application,
				research.catalog?.version,
				signal,
				undefined,
				time,
			);
		}
	}
	const observations = await evidence.evidence();
	const sources = Object.fromEntries(
		["cve", "keyword", "nvd", "kev", "family", "advisory", "f5"].map(source => {
			const entries = Object.entries(observations).filter(([key]) => key.startsWith(`${source}:`));
			const available = entries.filter(([, entry]) => entry.status === "available").length;
			return [
				source,
				!entries.length
					? "not-queried"
					: !available
						? "unavailable"
						: available === entries.length
							? "available"
							: "partial",
			];
		}),
	);
	if (options.snapshotOut) await writeAssessmentSnapshot(options.snapshotOut, request, assessmentTime, observations);
	return { ...request, assessmentTime, catalogVersion, catalogAvailable, sources, ...result };
}
