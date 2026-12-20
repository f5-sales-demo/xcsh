import { mapWithConcurrencyLimit } from "../task/parallel";
import {
	array,
	type CoverageScope,
	type JsonObject,
	normalizeAttackType,
	object,
	type ReadApi,
	type Signature,
	type WafRequestScope,
} from "./waf-signatures";

const BLOCK = "Configured to block";
const MONITOR = "Monitoring or staged";
const OFF = "WAF disabled or signature excluded";
const UNATTACHED = "No WAF attachment";
const MIXED = "Mixed by route or signature";
const UNKNOWN = "Unknown";

type Assessment = { status: string; reason: string };
const accuracyLevels = ["high", "medium", "low"] as const;
type Accuracy = (typeof accuracyLevels)[number];

interface PolicySettings {
	mode: string;
	selection: string;
	actions: Record<Accuracy, string>;
	attackTypes: string;
	disabledTypes: string[];
	staging: string;
	stagingDisabled: boolean;
	suppression: string;
	aiThreshold: string;
	warnings: string[];
}

interface RoutePosture {
	route: string;
	match?: string;
	policy?: string;
	attachment?: string;
	settings?: PolicySettings;
	exclusions?: string;
	signatures: Array<
		Assessment & { signature: Signature; action: string; effectiveStatus?: string; deploymentGap?: string }
	>;
}
type Application = { kind: string; name: string; item: JsonObject; hosts: string[] };
export interface CoverageRow {
	kind: string;
	name: string;
	status: string;
	evidence: string[];
	policyReasons?: string[];
	verifiedSites?: string[];
	reportedSitesVerified?: boolean;
	routes?: RoutePosture[];
}
export interface CoverageReport {
	rows: CoverageRow[];
	warnings: string[];
	collections?: string[];
	inventoryTotal?: number;
}

export function configPath(ns: string, kind: string, name?: string): string {
	const segment = (s: string) => {
		if (!s || s === "." || s === ".." || /[/\\\x00-\x1f]/.test(s)) throw Error("Invalid object reference");
		return encodeURIComponent(s);
	};
	return `/api/config/namespaces/${segment(ns)}/${kind}${name ? `/${segment(name)}` : ""}`;
}

function aggregate(statuses: string[]): string {
	const known = new Set(statuses.filter(s => s !== UNKNOWN));
	if (known.size > 1 || known.has(MIXED)) return MIXED;
	return statuses.includes(UNKNOWN) || !known.size ? UNKNOWN : statuses[0]!;
}

function choices(value: JsonObject, keys: string[]): string[] {
	return keys.filter(key => value[key] !== null && value[key] !== undefined && value[key] !== false);
}

export function policySettings(policy: JsonObject): PolicySettings {
	const warnings: string[] = [];
	const conflict = (name: string) => warnings.push(`Conflicting ${name} settings`);
	const modeChoice = choices(policy, ["blocking", "monitoring"]);
	if (modeChoice.length > 1) conflict("enforcement mode");
	const mode = modeChoice.length > 1 ? "Unknown" : modeChoice[0] === "blocking" ? "Blocking" : "Monitoring";

	const settings = object(policy.detection_settings);
	const selection = object(settings.signature_selection_setting);
	const accuracy = choices(selection, [
		"default_signature_setting",
		"signature_settings_by_accuracy",
		"only_high_accuracy_signatures",
		"high_medium_accuracy_signatures",
		"high_medium_low_accuracy_signatures",
	]);
	const detection = policy.detection_settings;
	const rawSelection = settings.signature_selection_setting;
	const custom = selection.signature_settings_by_accuracy;
	const malformedObject = (value: unknown) => value != null && (typeof value !== "object" || Array.isArray(value));
	const detectionConflict =
		choices(policy, ["default_detection_settings", "detection_settings"]).length > 1 ||
		[detection, rawSelection, custom].some(malformedObject);
	if (detectionConflict) conflict("detection");
	if (accuracy.length > 1) warnings.push("Multiple accuracy selections returned. Only agreed actions are known.");
	const selectors = accuracy.length ? accuracy : ["default_signature_setting"];
	const configured = object(selection.signature_settings_by_accuracy);
	const actions = { high: "Unknown", medium: "Unknown", low: "Unknown" };
	for (const level of accuracyLevels) {
		if (detectionConflict) continue;
		const candidates = selectors.map(selector => {
			if (selector === "signature_settings_by_accuracy")
				return configured[`${level}_accuracy_action`] ?? "SIG_BLOCK";
			const selected =
				selector === "high_medium_low_accuracy_signatures" ||
				level === "high" ||
				(level === "medium" && selector !== "only_high_accuracy_signatures");
			return selected ? "SIG_BLOCK" : "SIG_IGNORE";
		});
		const [action] = candidates;
		if (!candidates.every(candidate => candidate === action)) continue;
		if (action === "SIG_BLOCK" || action === "SIG_REPORT" || action === "SIG_IGNORE") actions[level] = action;
		else warnings.push(`Unrecognized ${level} accuracy action`);
	}

	const attack = choices(selection, ["attack_type_settings", "default_attack_type_settings"]);
	const types = object(selection.attack_type_settings).disabled_attack_types;
	const disabledTypes = array(types).filter((value): value is string => typeof value === "string");
	const attackConflict =
		attack.length > 1 || (types != null && (!Array.isArray(types) || disabledTypes.length !== types.length));
	if (attackConflict) conflict("attack type selection");
	const attackTypes =
		attackConflict || detectionConflict
			? "Unknown"
			: attack[0] === "attack_type_settings"
				? disabledTypes.length
					? `Custom · all except ${disabledTypes.join(", ")}`
					: "Custom · all attack types"
				: "Default · all attack types";

	const stagingChoice = choices(settings, [
		"disable_staging",
		"stage_new_signatures",
		"stage_new_and_updated_signatures",
	]);
	if (stagingChoice.length > 1) conflict("staging");
	const stagingDisabled = !detectionConflict && stagingChoice.length === 1 && stagingChoice[0] === "disable_staging";
	const staging =
		detectionConflict || stagingChoice.length > 1
			? "Unknown"
			: stagingDisabled
				? "Disabled"
				: stagingChoice[0]
					? `${stagingChoice[0] === "stage_new_signatures" ? "New" : "New and updated"} signatures · ${object(settings[stagingChoice[0]]).staging_period ?? 7} days`
					: "Unspecified · check active staging";

	const tuning = choices(settings, ["enable_suppression", "disable_suppression"]);
	if (tuning.length > 1) conflict("automatic suppression");
	const suppression =
		detectionConflict || tuning.length > 1 ? "Unknown" : tuning[0] === "disable_suppression" ? "Disabled" : "Enabled";

	const ai = choices(policy, ["enable_ai_enhancements", "disable_ai_enhancements"]);
	const mitigation = choices(object(policy.enable_ai_enhancements), [
		"mitigate_high_medium_risk_action",
		"mitigate_high_risk_action",
	]);
	if (ai.length > 1 || mitigation.length > 1) conflict("AI mitigation");
	return {
		mode,
		selection: detectionConflict
			? "Unknown"
			: accuracy.length > 1
				? "Multiple selections"
				: accuracy[0] === "signature_settings_by_accuracy"
					? "Custom"
					: "Preset",
		actions,
		attackTypes,
		disabledTypes,
		staging,
		stagingDisabled,
		suppression,
		aiThreshold:
			ai.length > 1 || mitigation.length > 1
				? "Unknown"
				: ai[0] !== "enable_ai_enhancements"
					? "Disabled"
					: mitigation[0] === "mitigate_high_medium_risk_action"
						? "High and medium risk"
						: "High risk",
		warnings,
	};
}

export function configuredAction(settings: PolicySettings, signature: Signature): string {
	const level = signature.accuracy.toLowerCase() as Accuracy;
	return settings.actions[level] ?? "Unknown";
}

function signatureAction(settings: PolicySettings, signature: Signature, action: string): Assessment {
	if (settings.attackTypes === "Unknown") return { status: UNKNOWN, reason: "unresolved attack type selection" };
	if (settings.disabledTypes.length && !signature.attack_type)
		return { status: UNKNOWN, reason: "missing signature attack type" };
	if (settings.disabledTypes.some(t => normalizeAttackType(t) === normalizeAttackType(signature.attack_type)))
		return { status: OFF, reason: "excluded attack type" };
	if (action === "SIG_IGNORE") return { status: OFF, reason: "accuracy excluded" };
	if (action === "SIG_REPORT") return { status: MONITOR, reason: "signature action is report only" };
	if (action !== "SIG_BLOCK") return { status: UNKNOWN, reason: "unresolved signature selection or action" };
	if (settings.mode === "Monitoring") return { status: MONITOR, reason: "WAF monitoring" };
	if (settings.mode !== "Blocking") return { status: UNKNOWN, reason: "unresolved WAF mode" };
	return { status: BLOCK, reason: "blocking policy and selected accuracy" };
}

type Match = "yes" | "no" | "unknown";
function selectorsMatch(selectors: Match[]): Match {
	return selectors.includes("no") ? "no" : selectors.includes("unknown") ? "unknown" : "yes";
}

function equals(value: string | undefined, expected: unknown): Match {
	return typeof expected !== "string" || value === undefined ? "unknown" : value === expected ? "yes" : "no";
}

function prefix(value: string | undefined, expected: unknown): Match {
	return typeof expected !== "string" || value === undefined ? "unknown" : value.startsWith(expected) ? "yes" : "no";
}

function exclusionMatch(rule: JsonObject, request: WafRequestScope): Match {
	const domain = rule.any_domain
		? "yes"
		: equals(
				request.host?.toLowerCase(),
				typeof rule.exact_value === "string" ? rule.exact_value.toLowerCase() : undefined,
			);
	const path = rule.any_path
		? "yes"
		: rule.path_prefix
			? prefix(request.path, rule.path_prefix)
			: equals(request.path, rule.exact_path);
	const methods = array(rule.methods);
	const method =
		!methods.length || methods.includes("ANY")
			? "yes"
			: !request.method
				? "unknown"
				: methods.includes(request.method)
					? "yes"
					: "no";
	return selectorsMatch([domain, path, method]);
}

function routeMatch(route: JsonObject, request: WafRequestScope): Match {
	const path = object(route.path);
	const selectors: Match[] = [];
	if (path.path) selectors.push(equals(request.path, path.path));
	if (path.prefix) selectors.push(prefix(request.path, path.prefix));
	if (path.regex || selectors.length > 1 || (route.path && !Object.keys(path).length)) return "unknown";
	if (route.http_method && route.http_method !== "ANY") selectors.push(equals(request.method, route.http_method));
	if (array(route.headers).length || (route.incoming_port && !object(route.incoming_port).no_port_match))
		selectors.push("unknown");
	return selectorsMatch(selectors);
}

function ruleEffect(
	rules: unknown[],
	s: Signature,
	assessmentTime: number,
	request?: WafRequestScope,
): Assessment | undefined {
	let partial: Assessment | undefined;
	for (const raw of rules) {
		const rule = object(raw);
		const expiration = rule.expiration_timestamp ? Date.parse(String(rule.expiration_timestamp)) : undefined;
		if (expiration !== undefined && expiration <= assessmentTime) continue;
		const control = object(rule.app_firewall_detection_control);
		const contexts = [
			...array(control.exclude_signature_contexts)
				.map(object)
				.filter(v => ["0", s.id].includes(String(v.signature_id))),
			...array(control.exclude_attack_type_contexts)
				.map(object)
				.filter(v => normalizeAttackType(v.exclude_attack_type) === normalizeAttackType(s.attack_type)),
		];
		if (!rule.waf_skip_processing && !contexts.length) continue;
		const match = request
			? exclusionMatch(rule, request)
			: rule.any_domain && rule.any_path && !array(rule.methods).length
				? "yes"
				: "unknown";
		if (match === "no") continue;
		if (expiration !== undefined && !Number.isFinite(expiration)) {
			partial = { status: UNKNOWN, reason: "WAF exclusion has an invalid expiration" };
			continue;
		}
		const whole =
			rule.waf_skip_processing || contexts.some(v => !v.context_name && (!v.context || v.context === "CONTEXT_ANY"));
		if (whole && match === "yes" && !rule.policy) return { status: OFF, reason: "excluded by WAF rule" };
		if (request && match === "unknown" && !rule.policy) {
			partial = {
				status: UNKNOWN,
				reason: "WAF exclusion applicability unverified. Supply the request host, path, and method.",
			};
			continue;
		}
		partial = rule.policy
			? {
					status: UNKNOWN,
					reason: `Service policy ${rule.policy} can exclude matching requests; rule applicability unverified`,
				}
			: { status: MIXED, reason: "WAF exclusion applies to matching requests or inspection contexts" };
	}
	return partial;
}

function failure(err: unknown): string {
	return err instanceof Error ? err.message : "API read failed";
}

type GetObject = (path: string, body?: JsonObject) => Promise<JsonObject>;

function refPath(raw: unknown, kind: string, ns: string): string {
	const ref = object(raw);
	if (typeof ref.name !== "string" || !ref.name) throw Error(`Missing ${kind} reference`);
	return configPath(typeof ref.namespace === "string" && ref.namespace ? ref.namespace : ns, kind, ref.name);
}

export async function verifyDeployedCatalog(site: string, version: string, read: ReadApi): Promise<boolean> {
	const status = object(await read(`${configPath("system", "sites", site)}?response_format=GET_RSP_FORMAT_STATUS`));
	const reports = array(status.status)
		.map(object)
		.filter(row => row.waf_signatures_status != null);
	return (
		!status.next_page_token &&
		!array(status.errors).length &&
		reports.length > 0 &&
		reports.every(row => {
			const report = object(row.waf_signatures_status);
			return (
				!object(row.metadata).vtrp_stale &&
				report.deployment_state === "SUCCESS" &&
				report.deployed_version === version
			);
		})
	);
}

async function readDeployment(
	ns: string,
	app: Application,
	catalogVersion: string,
	get: GetObject,
	verifiedSites: string[],
	evidence: string[],
): Promise<boolean> {
	let status: JsonObject;
	try {
		status = await get(`${configPath(ns, app.kind, app.name)}?response_format=GET_RSP_FORMAT_STATUS`);
	} catch (error) {
		evidence.push(`Deployment status unavailable: ${failure(error)}`);
		return false;
	}
	const sites = new Map<string, boolean>();
	let complete = Array.isArray(status.status) && !status.next_page_token && !array(status.errors).length;
	for (const raw of array(status.status)) {
		const entry = object(raw);
		if (entry.cdn_site_status == null) continue;
		const cdn = object(entry.cdn_site_status);
		if (typeof cdn.site !== "string" || !cdn.site) {
			complete = false;
			continue;
		}
		const deployed = !object(entry.metadata).vtrp_stale && cdn.status === "DEPLOYMENT_STATUS_DEPLOYED" && !cdn.error;
		sites.set(cdn.site, sites.get(cdn.site) !== false && deployed);
	}
	for (const [site, deployed] of sites) {
		try {
			if (deployed && (await verifyDeployedCatalog(site, catalogVersion, get))) {
				verifiedSites.push(site);
				evidence.push(`Verified signature catalog ${catalogVersion} deployed at application site ${site}`);
				continue;
			}
		} catch (error) {
			evidence.push(`Deployment status unavailable at ${site}: ${failure(error)}`);
		}
		evidence.push(`Signature deployment unverified at ${site}`);
	}
	return complete && sites.size > 0 && verifiedSites.length === sites.size;
}

function activeSignatureIds(response: JsonObject): Set<string> {
	if (!Array.isArray(response.release_signatures) || response.next_page_token)
		throw Error("Incomplete active staging response");
	const values = response.release_signatures.flatMap(raw => {
		const release = object(raw);
		const groups = [release.added_signature_ids, release.updated_signature_ids];
		if (!Object.keys(release).length || groups.some(group => group != null && !Array.isArray(group)))
			throw Error("Malformed active staging entry");
		return groups.flatMap(array).map(String);
	});
	if (values.some(id => !/^\d+$/.test(id))) throw Error("Invalid active staged signature ID");
	return new Set(values);
}

async function readStaging(ns: string, app: Application, get: GetObject, legacy?: boolean) {
	return Promise.all(
		[...new Set(app.hosts)].map(async host => {
			try {
				let ids: Set<string>;
				try {
					ids = activeSignatureIds(await get(`${configPath(ns, "virtual_hosts", host)}/active_staged_signatures`));
				} catch (err) {
					if (legacy) throw err;
					const path = `/api/ml/data/namespaces/${encodeURIComponent(ns)}/virtual_hosts/${encodeURIComponent(host)}/staged_signatures`;
					const stage = await get(path, { namespace: ns, vh_name: host });
					if (!Array.isArray(stage.staged_signatures) || stage.next_page_token)
						throw Error("Incomplete staged signatures response");
					const states = new Map<string, string>();
					ids = new Set<string>();
					for (const entry of stage.staged_signatures.map(object)) {
						const id = String(entry.id ?? "");
						const state = String(entry.state ?? "").toLowerCase();
						if (!/^\d+$/.test(id) || !["staged", "enforced"].includes(state))
							throw Error("Unrecognized staged signature ID or state");
						if (states.has(id) && states.get(id) !== state) throw Error("Contradictory staged signature states");
						states.set(id, state);
						if (state === "staged") ids.add(id);
					}
				}
				return { ids, host, error: undefined };
			} catch (err) {
				return { ids: new Set<string>(), host, error: failure(err) };
			}
		}),
	);
}

function stagingAssessment(
	id: string,
	results: Awaited<ReturnType<typeof readStaging>>,
	completeInventory: boolean,
): Assessment | undefined {
	const staged = results.filter(entry => entry.ids.has(id));
	const complete = completeInventory && results.length > 0 && !results.some(entry => entry.error);
	if (staged.length) {
		return {
			status: !complete ? UNKNOWN : staged.length === results.length ? MONITOR : MIXED,
			reason: `staged on ${staged.map(entry => entry.host).join(", ")}${complete ? "" : "; other staging evidence unavailable"}`,
		};
	}
	if (!complete) return { status: UNKNOWN, reason: "staging evidence unavailable" };
}

async function serviceExclusions(
	cfg: JsonObject,
	ns: string,
	get: GetObject,
	spec: GetObject,
	legacy?: boolean,
): Promise<unknown[]> {
	const local = object(cfg.active_service_policies).policies;
	if (cfg.active_service_policies && !Array.isArray(local))
		throw Error("Incomplete application active service policies");
	const refs = [...array(local)];
	if (cfg.service_policies_from_namespace && legacy) {
		const sets = await get(configPath(ns, "service_policy_sets"));
		if (!Array.isArray(sets.items) || array(sets.errors).length || sets.next_page_token)
			throw Error("Incomplete namespace service policy inventory");
		for (const item of sets.items.map(object)) {
			if (item.owner_view || item.disabled) continue;
			const set = await spec(refPath(item, "service_policy_sets", ns));
			refs.push(...array(set.policies));
		}
	} else if (cfg.service_policies_from_namespace) {
		const active = await get(configPath(ns, "active_service_policies"));
		if (!Array.isArray(active.service_policies) || array(active.errors).length || active.next_page_token)
			throw Error("Incomplete namespace active service policies");
		refs.push(...active.service_policies);
	}
	const actions: unknown[] = [];
	for (const raw of refs) {
		const reference = object(raw);
		const policy = await spec(refPath(reference, "service_policys", ns));
		const inline = object(policy.rule_list).rules;
		const legacy = object(policy.legacy_rule_list).rules;
		if ((inline != null && !Array.isArray(inline)) || (legacy != null && !Array.isArray(legacy)))
			throw Error("Malformed service policy rules");
		const rules = array(inline).map(rule => {
			const spec = object(rule).spec;
			if (!spec || typeof spec !== "object" || Array.isArray(spec))
				throw Error("Missing inline service rule specification");
			return object(spec);
		});
		for (const ref of array(legacy)) {
			rules.push(await spec(refPath(ref, "service_policy_rules", String(reference.namespace || ns))));
		}
		for (const rule of rules) {
			const action = object(rule.waf_action);
			if (action.waf_skip_processing || action.app_firewall_detection_control)
				actions.push({ ...action, expiration_timestamp: rule.expiration_timestamp, policy: reference.name });
		}
	}
	return actions;
}

async function exclusionRules(scope: JsonObject, ns: string, spec: GetObject, evidence: string[]): Promise<unknown[]> {
	const waf = object(scope.waf_exclusion);
	const ref = scope.waf_exclusion_policy ?? waf.waf_exclusion_policy;
	const rules = [...array(scope.waf_exclusion_rules), ...array(object(waf.waf_exclusion_inline_rules).rules)];
	if (ref) {
		const path = refPath(ref, "waf_exclusion_policys", ns);
		const policy = await spec(path);
		if (!Array.isArray(policy.waf_exclusion_rules)) throw Error(`Missing exclusion rules in ${path}`);
		rules.push(...policy.waf_exclusion_rules);
		evidence.push(`Exclusion policy ${path}`);
	}
	return rules;
}

export async function prepareApplicationAssessment(
	ns: string,
	read: ReadApi,
	signal?: AbortSignal,
	catalogVersion?: string,
	scope?: CoverageScope,
	application?: string,
	assessmentTime = Date.now(),
	request?: WafRequestScope,
	requireUnique?: boolean,
) {
	if (!ns) throw Error("Select a default namespace before checking coverage.");
	const warnings: string[] = [];
	const applications = new Map<string, Application>();
	const cached = new Map<string, Promise<JsonObject>>();
	const get: GetObject = (path, body) => {
		let pending = cached.get(path);
		if (!pending) {
			pending = read(path, body).then(object);
			cached.set(path, pending);
		}
		return pending;
	};
	const spec = async (path: string, ref?: JsonObject) => {
		const result = await get(path);
		if (!result.spec || typeof result.spec !== "object" || Array.isArray(result.spec))
			throw Error(`Missing specification for ${path}`);
		const metadata = object(result.metadata);
		const uid = object(result.system_metadata).uid ?? metadata.uid;
		const namespace = path.split("/")[4];
		const name = path.split("/")[6];
		if (
			(metadata.name && metadata.name !== decodeURIComponent(name ?? "")) ||
			(metadata.namespace && metadata.namespace !== decodeURIComponent(namespace ?? "")) ||
			(ref?.uid && uid && ref.uid !== uid)
		)
			throw Error(`Resource identity did not match ${path}`);
		if (metadata.disable === true || metadata.disabled === true) throw Error(`Disabled resource ${path}`);
		return object(result.spec);
	};

	const qualifiedKind = application?.includes("/") ? application.split("/")[0] : undefined;
	const kinds = ["http_loadbalancers", "cdn_loadbalancers", "virtual_hosts"];
	if (
		qualifiedKind &&
		(!kinds.includes(qualifiedKind) ||
			(scope === "http" && qualifiedKind !== kinds[0]) ||
			(scope === "cdn" && qualifiedKind !== kinds[1]))
	)
		throw Error("Application kind conflicts with the requested WAF scope.");
	const collections = [
		...(scope === "cdn" ? [] : ["http_loadbalancers"]),
		...(scope === "http" ? [] : ["cdn_loadbalancers"]),
	];
	const inventoryKinds =
		qualifiedKind && !read.legacyWafEvidence
			? [...new Set([qualifiedKind, "virtual_hosts"])]
			: [...collections, "virtual_hosts"];
	const incomplete = new Set<string>();
	for (const kind of inventoryKinds) {
		try {
			const result = await get(configPath(ns, kind));
			if (!Array.isArray(result.items)) throw Error("missing item list");
			if (array(result.errors).length || result.next_page_token) {
				incomplete.add(kind);
				warnings.push(`${kind} inventory is incomplete`);
			}
			for (const raw of result.items) {
				const item = object(raw),
					owner = object(item.owner_view);
				if (typeof item.name !== "string" || !item.name) {
					incomplete.add(kind);
					warnings.push(`Unnamed ${kind} inventory item`);
					continue;
				}
				if (item.namespace && item.namespace !== ns) continue;
				if (kind === "virtual_hosts" && ["http_loadbalancer", "cdn_loadbalancer"].includes(String(owner.kind))) {
					const parent = applications.get(`${String(owner.kind)}s/${owner.name}`);
					if (
						parent &&
						(!owner.namespace || owner.namespace === ns) &&
						(!parent.item.uid || parent.item.uid === owner.uid)
					)
						parent.hosts.push(item.name);
					else if (collections.includes(`${String(owner.kind)}s`) && (!owner.namespace || owner.namespace === ns))
						warnings.push(`Parent application missing for ${item.name}`);
					continue;
				}
				if (scope && kind === "virtual_hosts" && qualifiedKind !== kind) continue;
				applications.set(`${kind}/${item.name}`, {
					kind,
					name: item.name,
					item,
					hosts: kind === "virtual_hosts" ? [item.name] : [],
				});
			}
		} catch (err) {
			incomplete.add(kind);
			warnings.push(`${kind} inventory incomplete: ${failure(err)}`);
		}
	}

	const selected = [...applications.values()].filter(
		app => !application || app.name === application || `${app.kind}/${app.name}` === application,
	);
	if (application && selected.length > 1)
		warnings.push(
			`Application name is ambiguous. Specify ${selected.map(app => `${app.kind}/${app.name}`).join(" or ")}.`,
		);
	if (application && !selected.length)
		warnings.push(
			warnings.some(warning => /inventory.*incomplete/i.test(warning))
				? "Application could not be resolved because the inventory is incomplete."
				: "Application not found in the visible inventory.",
		);
	const couldHideDuplicate = inventoryKinds.some(
		kind =>
			incomplete.has(kind) &&
			(kind !== "virtual_hosts" || !scope) &&
			(requireUnique || (application && !qualifiedKind && selected.length === 1 && kind !== selected[0]!.kind)),
	);
	if (selected.length === 1 && couldHideDuplicate)
		warnings.push(
			"Application identity could not be verified because the inventory is incomplete. Specify the application kind.",
		);
	if (requireUnique && selected.length !== 1)
		warnings.push("Which application should I check? Specify a name in the requested listener kind.");
	const targets = ((application || requireUnique) && selected.length !== 1) || couldHideDuplicate ? [] : selected;

	return async (signatures: Signature[]): Promise<CoverageReport> => {
		const assess = async (app: Application): Promise<CoverageRow | undefined> => {
			const evidence: string[] = [];
			const verifiedSites: string[] = [];
			const statuses: string[] = [];
			const reasons = new Set<string>();
			const routes: RoutePosture[] = [];
			let deploymentVerified = false;
			const record = (where: string, outcome: Assessment, diagnostic?: string) => {
				statuses.push(outcome.status);
				reasons.add(outcome.reason);
				evidence.push(`${where} · ${outcome.status} · ${diagnostic ?? outcome.reason}`);
			};
			try {
				if (app.item.disabled === true || app.item.disable === true) throw Error("Application disabled");
				const cfg = await spec(configPath(ns, app.kind, app.name), app.item);
				if (
					app.kind === "virtual_hosts" &&
					(/^(?:TCP|UDP)_/.test(String(cfg.type)) ||
						/(?:^|_)(?:TCP|UDP|DNS|SMA|ZTNA|UZTNA)_PROXY$/.test(String(cfg.proxy)))
				)
					return;
				if (signatures.length && catalogVersion && app.kind !== "virtual_hosts")
					deploymentVerified = await readDeployment(ns, app, catalogVersion, get, verifiedSites, evidence);
				let staging: ReturnType<typeof readStaging> | undefined;
				if (signatures.length && read.legacyWafEvidence) staging = readStaging(ns, app, get, true);
				let serviceRules: Promise<unknown[]> | undefined;
				const evaluate = async (
					route: string,
					scope: JsonObject,
					exclusions: JsonObject,
					policyNs = ns,
					exclusionNs = ns,
					match?: string,
				) => {
					const posture: RoutePosture = { route, ...(match && { match }), signatures: [] };
					const unknownOrDisabled = (status: string, reason: string) => {
						for (const signature of signatures)
							posture.signatures.push({ signature, action: UNKNOWN, status, reason });
						record(route, { status, reason });
					};
					routes.push(posture);
					try {
						const firewall = object(scope.waf_type);
						const nested = object(firewall.app_firewall).app_firewall;
						const refs = [
							...(scope.app_firewall ? [scope.app_firewall] : []),
							...(Array.isArray(nested) ? nested : nested ? [nested] : []),
						];
						const disabled = scope.disable_waf || firewall.disable_waf;
						if (
							refs.length > 1 ||
							(refs.length && disabled) ||
							(firewall.app_firewall && !refs.length) ||
							(scope.waf_type && !disabled && !refs.length)
						) {
							posture.attachment = "Conflicting or incomplete WAF attachment";
							unknownOrDisabled(UNKNOWN, posture.attachment);
							return;
						}
						if (disabled || !refs.length) {
							posture.attachment = disabled ? "WAF disabled" : UNATTACHED;
							unknownOrDisabled(disabled ? OFF : UNATTACHED, posture.attachment);
							return;
						}
						const path = refPath(refs[0], "app_firewalls", policyNs);
						const ref = object(refs[0]);
						posture.policy = `${ref.namespace || policyNs}/${ref.name}`;
						const policy = await spec(path, ref);
						const settings = policySettings(policy);
						posture.settings = settings;
						const where = `${route} · ${path}`;
						let rules: unknown[] = [];
						let exclusionError: string | undefined;
						try {
							rules = await exclusionRules(exclusions, exclusionNs, spec, evidence);
							serviceRules ??= serviceExclusions(cfg, ns, get, spec, read.legacyWafEvidence);
							rules.push(...(await serviceRules));
							posture.exclusions = rules.length ? `${rules.length} configured rule(s)` : "None found";
						} catch (err) {
							exclusionError = failure(err);
							posture.exclusions = "Exclusion evidence unavailable";
							evidence.push(`${route} · exclusion read failed: ${exclusionError}`);
						}
						if (!signatures.length) {
							record(where, {
								status: settings.mode === "Unknown" ? UNKNOWN : `${settings.mode} WAF attached`,
								reason: "CVE-specific enforcement unverified",
							});
							return;
						}
						for (const signature of signatures) {
							const key = `${where} · ${signature.id}`;
							const action = configuredAction(settings, signature);
							let result = signatureAction(settings, signature, action);
							if (result.status === BLOCK || result.status === MONITOR) {
								const exclusion = ruleEffect(rules, signature, assessmentTime, request);
								result =
									exclusionError && exclusion?.status !== OFF
										? { status: UNKNOWN, reason: "exclusion evidence unavailable" }
										: (exclusion ?? result);
							}
							if (result.status === BLOCK && !settings.stagingDisabled) {
								staging ??= readStaging(ns, app, get, read.legacyWafEvidence);
								result =
									stagingAssessment(
										signature.id,
										await staging,
										app.kind === "virtual_hosts" || !incomplete.has("virtual_hosts"),
									) ?? result;
							}
							if (result.status === BLOCK && settings.suppression !== "Disabled")
								result = {
									status: UNKNOWN,
									reason: "blocking selected; automatic tuning or suppression exceptions unverified",
								};
							const deploymentGap =
								result.status === BLOCK && !deploymentVerified
									? "Serving-site signature deployment unverified"
									: undefined;
							posture.signatures.push({
								...result,
								signature,
								action,
								effectiveStatus: deploymentGap ? UNKNOWN : result.status,
								...(deploymentGap && { deploymentGap }),
							});
							record(key, result);
						}
					} catch (err) {
						posture.attachment = "WAF policy evidence unavailable";
						unknownOrDisabled(UNKNOWN, posture.attachment);
						evidence.push(`${route} · policy read failed: ${failure(err)}`);
					}
				};
				if (!request) await evaluate("Default", cfg, cfg);
				const routeScope = async (label: string, options: JsonObject, ownerNs = ns, match?: string) => {
					const own = Boolean(
						options.app_firewall ||
							options.disable_waf ||
							(options.waf_type && !object(options.waf_type).inherit_waf),
					);
					const ownExclusions =
						options.waf_exclusion_policy || options.waf_exclusion || options.waf_exclusion_rules;
					await evaluate(
						label,
						own ? options : cfg,
						ownExclusions ? options : cfg,
						own ? ownerNs : ns,
						ownExclusions ? ownerNs : ns,
						match,
					);
				};
				let matched = false;
				let indeterminate = false;
				const evaluateRoute = async (label: string, matchers: JsonObject, options: JsonObject, ownerNs = ns) => {
					const path = object(matchers.path);
					const match =
						typeof path.path === "string"
							? path.path
							: typeof path.prefix === "string"
								? `Prefix ${path.prefix}`
								: undefined;
					if (request) {
						const outcome = routeMatch(matchers, request);
						if (outcome === "no") return;
						if (outcome === "unknown") {
							indeterminate = true;
							record(label, {
								status: UNKNOWN,
								reason: "Route match unverified. Supply the request path, host, and HTTP method.",
							});
							return;
						}
						if (indeterminate) return;
						matched = true;
					}
					await routeScope(label, options, ownerNs, match);
				};
				if (cfg.routes != null && !Array.isArray(cfg.routes)) {
					indeterminate = true;
					record("Routes", { status: UNKNOWN, reason: "Malformed route configuration" });
				}
				for (const [i, value] of array(cfg.routes).entries()) {
					if (matched) break;
					const route = object(value),
						label = `Route ${i + 1}`;
					if (route.route_state_disabled) continue;
					const ref = app.kind === "virtual_hosts" ? route : object(route.custom_route_object).route_ref;
					if (ref) {
						try {
							const routeSpec = await spec(refPath(ref, "routes", ns), object(ref));
							if (!Array.isArray(routeSpec.routes) || !routeSpec.routes.length)
								throw Error("Missing route rules");
							for (const [j, rule] of routeSpec.routes.entries()) {
								if (matched) break;
								const item = object(rule);
								if (request) {
									// Referenced routes use richer match conditions than an inline simple route.
									indeterminate = true;
									record(`${label}.${j + 1}`, {
										status: UNKNOWN,
										reason: "Request matching for the referenced route is unverified.",
									});
								} else await routeScope(`${label}.${j + 1}`, item, String(object(ref).namespace || ns));
							}
						} catch (err) {
							indeterminate = true;
							record(label, { status: UNKNOWN, reason: "Route configuration unavailable" }, failure(err));
						}
					} else if (route.simple_route) {
						const simple = object(route.simple_route);
						await evaluateRoute(label, simple, object(simple.advanced_options));
					} else if (route.redirect_route || route.direct_response_route) {
						await evaluateRoute(label, object(route.redirect_route ?? route.direct_response_route), {});
					} else {
						indeterminate = true;
						record(label, { status: UNKNOWN, reason: "unrecognized route" });
					}
				}
				if (request && !matched && !indeterminate) await evaluate("Default", cfg, cfg);
				for (const entry of (await staging) ?? [])
					if (entry.error) evidence.push(`${entry.host} · staging read failed: ${entry.error}`);
			} catch (err) {
				record(
					app.name,
					{
						status: UNKNOWN,
						reason:
							app.item.disabled === true || app.item.disable === true
								? "Application disabled"
								: "Application configuration unavailable",
					},
					failure(err),
				);
			}
			return {
				kind: app.kind,
				name: app.name,
				status: aggregate(statuses),
				evidence,
				policyReasons: [...reasons],
				verifiedSites,
				...(deploymentVerified && { reportedSitesVerified: true }),
				routes,
			};
		};
		const { results } = await mapWithConcurrencyLimit(targets, 4, assess, signal);
		signal?.throwIfAborted();
		return {
			rows: results.filter((r): r is CoverageRow => r !== undefined),
			warnings,
			collections,
			inventoryTotal: applications.size,
		};
	};
}

export async function assessApplications(
	ns: string,
	signatures: Signature[],
	read: ReadApi,
	signal?: AbortSignal,
	catalogVersion?: string,
	scope?: CoverageScope,
	application?: string,
	assessmentTime?: number,
	request?: WafRequestScope,
	requireUnique?: boolean,
) {
	const assess = await prepareApplicationAssessment(
		ns,
		read,
		signal,
		catalogVersion,
		scope,
		application,
		assessmentTime,
		request,
		requireUnique,
	);
	return assess(signatures);
}
