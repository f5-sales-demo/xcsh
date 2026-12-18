import { mapWithConcurrencyLimit } from "../task/parallel";
import {
	array,
	type CoverageScope,
	type JsonObject,
	normalizeAttackType,
	object,
	type ReadApi,
	type Signature,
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
	policy?: string;
	attachment?: string;
	settings?: PolicySettings;
	exclusions?: string;
	signatures: Array<Assessment & { signature: Signature; action: string }>;
}
type Application = { kind: string; name: string; item: JsonObject; hosts: string[] };
export interface CoverageRow {
	kind: string;
	name: string;
	status: string;
	evidence: string[];
	policyReasons?: string[];
	verifiedSites?: string[];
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
	const detectionConflict = choices(policy, ["default_detection_settings", "detection_settings"]).length > 1;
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

function ruleEffect(rules: unknown[], s: Signature, assessmentTime: number): Assessment | undefined {
	let partial: Assessment | undefined;
	for (const raw of rules) {
		const rule = object(raw);
		if (rule.expiration_timestamp && Date.parse(String(rule.expiration_timestamp)) <= assessmentTime) continue;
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
		const whole = Boolean(
			rule.any_domain &&
				rule.any_path &&
				!array(rule.methods).length &&
				(rule.waf_skip_processing ||
					contexts.some(v => !v.context_name && (!v.context || v.context === "CONTEXT_ANY"))),
		);
		if (whole) return { status: OFF, reason: "excluded by WAF rule" };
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

type GetObject = (path: string) => Promise<JsonObject>;

function refPath(raw: unknown, kind: string, ns: string): string {
	const ref = object(raw);
	if (typeof ref.name !== "string" || !ref.name) throw Error(`Missing ${kind} reference`);
	return configPath(typeof ref.namespace === "string" && ref.namespace ? ref.namespace : ns, kind, ref.name);
}

async function readDeployment(
	ns: string,
	app: Application,
	catalogVersion: string,
	get: GetObject,
	verifiedSites: string[],
	evidence: string[],
): Promise<void> {
	try {
		const status = await get(`${configPath(ns, app.kind, app.name)}?response_format=GET_RSP_FORMAT_STATUS`);
		const sites = new Map<string, boolean>();
		for (const raw of array(status.status)) {
			const entry = object(raw),
				cdn = object(entry.cdn_site_status);
			if (object(entry.metadata).vtrp_stale || typeof cdn.site !== "string") continue;
			sites.set(
				cdn.site,
				sites.get(cdn.site) !== false && cdn.status === "DEPLOYMENT_STATUS_DEPLOYED" && !cdn.error,
			);
		}
		for (const [site, deployed] of sites) {
			if (!deployed) continue;
			const siteStatus = await get(`${configPath("system", "sites", site)}?response_format=GET_RSP_FORMAT_STATUS`);
			const reports = array(siteStatus.status)
				.map(object)
				.filter(r => !object(r.metadata).vtrp_stale && r.waf_signatures_status)
				.map(r => object(r.waf_signatures_status));
			if (
				reports.length &&
				reports.every(r => r.deployment_state === "SUCCESS" && r.deployed_version === catalogVersion)
			) {
				verifiedSites.push(site);
				evidence.push(`Verified signature catalog ${catalogVersion} deployed at application site ${site}`);
			} else evidence.push(`Signature deployment unverified at ${site}`);
		}
	} catch (error) {
		evidence.push(`Deployment status unavailable: ${failure(error)}`);
	}
}

async function readStaging(ns: string, app: Application, get: GetObject) {
	const stageResults: { ids: Set<string>; host: string; error?: string }[] = [];
	if (app.hosts.length) {
		for (const host of app.hosts) {
			const ids = new Set<string>();
			try {
				const stage = await get(`${configPath(ns, "virtual_hosts", host)}/active_staged_signatures`);
				if (!Array.isArray(stage.release_signatures)) throw Error("incomplete staging response");
				for (const release of stage.release_signatures.map(object))
					for (const id of [...array(release.added_signature_ids), ...array(release.updated_signature_ids)])
						ids.add(String(id));
				stageResults.push({ ids, host });
			} catch (err) {
				stageResults.push({ ids, host, error: failure(err) });
			}
		}
	}
	return stageResults;
}

async function serviceExclusions(cfg: JsonObject, ns: string, get: GetObject, spec: GetObject): Promise<unknown[]> {
	const refs = [...array(object(cfg.active_service_policies).policies)];
	if (cfg.service_policies_from_namespace) {
		const sets = await get(configPath(ns, "service_policy_sets"));
		if (!Array.isArray(sets.items) || array(sets.errors).length)
			throw Error("Incomplete namespace service policy inventory");
		for (const item of sets.items.map(object)) {
			// Generated sets belong to their parent load balancer.
			if (item.owner_view || item.disabled) continue;
			const set = await spec(refPath(item, "service_policy_sets", ns));
			refs.push(...array(set.policies));
		}
	}
	const actions: unknown[] = [];
	for (const raw of refs) {
		const reference = object(raw);
		const policy = await spec(refPath(reference, "service_policys", ns));
		const rules = array(object(policy.rule_list).rules).map(rule => object(object(rule).spec));
		for (const ref of array(object(policy.legacy_rule_list).rules)) {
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
) {
	if (!ns) throw Error("Select a default namespace before checking coverage.");
	const warnings: string[] = [];
	const applications = new Map<string, Application>();
	const cached = new Map<string, Promise<JsonObject>>();
	const get = (path: string) => {
		let pending = cached.get(path);
		if (!pending) {
			pending = read(path).then(object);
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

	const collections = [
		...(scope === "cdn" ? [] : ["http_loadbalancers"]),
		...(scope === "http" ? [] : ["cdn_loadbalancers"]),
	];
	for (const kind of [...collections, "virtual_hosts"]) {
		try {
			const result = await get(configPath(ns, kind));
			if (!Array.isArray(result.items)) throw Error("missing item list");
			if (array(result.errors).length || result.next_page_token) warnings.push(`${kind} inventory is incomplete`);
			for (const raw of result.items) {
				const item = object(raw),
					owner = object(item.owner_view);
				if (typeof item.name !== "string" || !item.name) {
					warnings.push(`Unnamed ${kind} inventory item`);
					continue;
				}
				if (item.namespace && item.namespace !== ns) continue;
				if (kind === "virtual_hosts" && ["http_loadbalancer", "cdn_loadbalancer"].includes(String(owner.kind))) {
					const parent = applications.get(`${String(owner.kind)}s/${owner.name}`);
					if (parent && (!owner.namespace || owner.namespace === ns)) parent.hosts.push(item.name);
					else if (collections.includes(`${String(owner.kind)}s`) && (!owner.namespace || owner.namespace === ns))
						warnings.push(`Parent application missing for ${item.name}`);
					continue;
				}
				if (scope && kind === "virtual_hosts") continue;
				applications.set(`${kind}/${item.name}`, {
					kind,
					name: item.name,
					item,
					hosts: kind === "virtual_hosts" ? [item.name] : [],
				});
			}
		} catch (err) {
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
	const targets = application && selected.length !== 1 ? [] : selected;

	return async (signatures: Signature[]): Promise<CoverageReport> => {
		const assess = async (app: Application): Promise<CoverageRow | undefined> => {
			const evidence: string[] = [];
			const verifiedSites: string[] = [];
			const statuses: string[] = [];
			const reasons = new Set<string>();
			const routes: RoutePosture[] = [];
			const record = (where: string, outcome: Assessment, diagnostic?: string) => {
				statuses.push(outcome.status);
				reasons.add(outcome.reason);
				evidence.push(`${where} · ${outcome.status} · ${diagnostic ?? outcome.reason}`);
			};
			try {
				if (app.item.disabled === true) throw Error("Application disabled");
				const cfg = await spec(configPath(ns, app.kind, app.name), app.item);
				if (
					app.kind === "virtual_hosts" &&
					(/^(?:TCP|UDP)_/.test(String(cfg.type)) ||
						/(?:^|_)(?:TCP|UDP|DNS|SMA|ZTNA|UZTNA)_PROXY$/.test(String(cfg.proxy)))
				)
					return;
				if (signatures.length && catalogVersion && app.kind !== "virtual_hosts")
					await readDeployment(ns, app, catalogVersion, get, verifiedSites, evidence);
				const stageResults = signatures.length ? await readStaging(ns, app, get) : [];
				let serviceRules: Promise<unknown[]> | undefined;
				const evaluate = async (
					route: string,
					scope: JsonObject,
					exclusions: JsonObject,
					policyNs = ns,
					exclusionNs = ns,
				) => {
					const posture: RoutePosture = { route, signatures: [] };
					routes.push(posture);
					try {
						const firewall = object(scope.waf_type);
						const nested = object(firewall.app_firewall).app_firewall;
						const refs = [
							...(scope.app_firewall ? [scope.app_firewall] : []),
							...(Array.isArray(nested) ? nested : nested ? [nested] : []),
						];
						const disabled = scope.disable_waf || firewall.disable_waf;
						if (refs.length > 1 || (refs.length && disabled) || (firewall.app_firewall && !refs.length)) {
							posture.attachment = "Conflicting or incomplete WAF attachment";
							record(route, { status: UNKNOWN, reason: posture.attachment });
							return;
						}
						if (disabled || !refs.length) {
							posture.attachment = disabled ? "WAF disabled" : UNATTACHED;
							record(route, { status: disabled ? OFF : UNATTACHED, reason: posture.attachment });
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
							serviceRules ??= serviceExclusions(cfg, ns, get, spec);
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
							if (result.status === BLOCK || result.status === MONITOR)
								result =
									ruleEffect(rules, signature, assessmentTime) ??
									(exclusionError ? { status: UNKNOWN, reason: "exclusion evidence unavailable" } : result);
							if (result.status === BLOCK) {
								const staged = stageResults.filter(r => r.ids.has(signature.id));
								if (staged.length)
									result = {
										status: staged.length === stageResults.length ? MONITOR : MIXED,
										reason: `staged on ${staged.map(r => r.host).join(", ")}`,
									};
								else if (!settings.stagingDisabled && (!stageResults.length || stageResults.some(r => r.error)))
									result = { status: UNKNOWN, reason: "staging evidence unavailable" };
								if (result.status === BLOCK && settings.suppression !== "Disabled")
									result = {
										status: UNKNOWN,
										reason: "blocking selected; automatic tuning or suppression exceptions unverified",
									};
							}
							posture.signatures.push({ ...result, signature, action });
							record(key, result);
						}
					} catch (err) {
						posture.attachment = "WAF policy evidence unavailable";
						record(route, { status: UNKNOWN, reason: posture.attachment }, failure(err));
					}
				};
				await evaluate("Default", cfg, cfg);
				for (const r of stageResults) if (r.error) evidence.push(`${r.host} · staging read failed: ${r.error}`);
				const routeScope = async (label: string, options: JsonObject, ownerNs = ns) => {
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
					);
				};
				for (const [i, value] of array(cfg.routes).entries()) {
					const route = object(value),
						label = `Route ${i + 1}`;
					if (route.route_state_disabled) continue;
					const ref = app.kind === "virtual_hosts" ? route : object(route.custom_route_object).route_ref;
					if (ref) {
						try {
							const routeSpec = await spec(refPath(ref, "routes", ns), object(ref));
							if (!Array.isArray(routeSpec.routes) || !routeSpec.routes.length)
								throw Error("Missing route rules");
							for (const [j, rule] of routeSpec.routes.entries())
								await routeScope(`${label}.${j + 1}`, object(rule), String(object(ref).namespace || ns));
						} catch (err) {
							record(label, { status: UNKNOWN, reason: "Route configuration unavailable" }, failure(err));
						}
					} else if (route.simple_route)
						await routeScope(label, object(object(route.simple_route).advanced_options));
					else if (route.redirect_route || route.direct_response_route) await routeScope(label, {});
					else record(label, { status: UNKNOWN, reason: "unrecognized route" });
				}
			} catch (err) {
				record(
					app.name,
					{
						status: UNKNOWN,
						reason: app.item.disabled === true ? "Application disabled" : "Application configuration unavailable",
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
) {
	const assess = await prepareApplicationAssessment(
		ns,
		read,
		signal,
		catalogVersion,
		scope,
		application,
		assessmentTime,
	);
	return assess(signatures);
}
