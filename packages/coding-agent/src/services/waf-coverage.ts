import { mapWithConcurrencyLimit } from "../task/parallel";
import { array, type JsonObject, object, type ReadApi, type Signature } from "./waf-signatures";

const BLOCK = "Configured to block";
const MONITOR = "Monitoring or staged";
const OFF = "WAF disabled or signature excluded";
const MIXED = "Mixed by route or signature";
const UNKNOWN = "Unknown";

type Assessment = { status: string; reason: string };
type Application = { kind: string; name: string; item: JsonObject; hosts: string[] };
export interface CoverageRow {
	kind: string;
	name: string;
	status: string;
	evidence: string[];
	policyReasons?: string[];
	verifiedSites?: string[];
}
export interface CoverageReport {
	rows: CoverageRow[];
	warnings: string[];
}

function configPath(ns: string, kind: string, name?: string): string {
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

function attackName(value: unknown): string {
	return String(value)
		.toUpperCase()
		.replace(/^ATTACK_TYPE_/, "")
		.replace(/[^A-Z0-9]+/g, "_");
}

function signatureAction(policy: JsonObject, signature: Signature): Assessment {
	const settings = object(policy.detection_settings);
	const selection = object(settings.signature_selection_setting);
	const level = signature.accuracy.toLowerCase();
	if (!["high", "medium", "low"].includes(level)) return { status: UNKNOWN, reason: "missing signature accuracy" };
	if (
		array(object(selection.attack_type_settings).disabled_attack_types).some(
			t => attackName(t) === attackName(signature.attack_type),
		)
	)
		return { status: OFF, reason: "excluded attack type" };
	let action: unknown;
	if (selection.signature_settings_by_accuracy)
		action = object(selection.signature_settings_by_accuracy)[`${level}_accuracy_action`];
	else if (selection.only_high_accuracy_signatures) action = level === "high" ? "SIG_BLOCK" : "SIG_IGNORE";
	else if (selection.high_medium_low_accuracy_signatures) action = "SIG_BLOCK";
	else if (
		policy.default_detection_settings ||
		selection.default_signature_setting ||
		selection.high_medium_accuracy_signatures
	)
		action = level === "low" ? "SIG_IGNORE" : "SIG_BLOCK";
	if (action === "SIG_IGNORE") return { status: OFF, reason: "accuracy excluded" };
	if (action === "SIG_REPORT") return { status: MONITOR, reason: "signature action is report only" };
	if (action !== "SIG_BLOCK") return { status: UNKNOWN, reason: "unresolved signature selection or action" };
	if (policy.monitoring) return { status: MONITOR, reason: "WAF monitoring" };
	if (!policy.blocking) return { status: UNKNOWN, reason: "unresolved WAF mode" };
	return { status: BLOCK, reason: "blocking policy and selected accuracy" };
}

function ruleEffect(rules: unknown[], s: Signature): Assessment | undefined {
	let partial: Assessment | undefined;
	for (const raw of rules) {
		const rule = object(raw);
		if (rule.expiration_timestamp && Date.parse(String(rule.expiration_timestamp)) <= Date.now()) continue;
		const control = object(rule.app_firewall_detection_control);
		const contexts = [
			...array(control.exclude_signature_contexts)
				.map(object)
				.filter(v => ["0", s.id].includes(String(v.signature_id))),
			...array(control.exclude_attack_type_contexts)
				.map(object)
				.filter(v => attackName(v.exclude_attack_type) === attackName(s.attack_type)),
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
	const spec = async (path: string) => {
		const result = await get(path);
		if (!result.spec || typeof result.spec !== "object" || Array.isArray(result.spec))
			throw Error(`Missing specification for ${path}`);
		if (object(result.metadata).disable === true || object(result.metadata).disabled === true)
			throw Error(`Disabled resource ${path}`);
		return object(result.spec);
	};

	for (const kind of ["http_loadbalancers", "cdn_loadbalancers", "virtual_hosts"]) {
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
					else if (!owner.namespace || owner.namespace === ns)
						warnings.push(`Parent application missing for ${item.name}`);
					continue;
				}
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

	return async (signatures: Signature[]): Promise<CoverageReport> => {
		const assess = async (app: Application): Promise<CoverageRow | undefined> => {
			const evidence: string[] = [];
			const verifiedSites: string[] = [];
			const statuses: string[] = [];
			const reasons = new Set<string>();
			const record = (where: string, outcome: Assessment, diagnostic?: string) => {
				statuses.push(outcome.status);
				reasons.add(outcome.reason);
				evidence.push(`${where} · ${outcome.status} · ${diagnostic ?? outcome.reason}`);
			};
			try {
				if (app.item.disabled === true) throw Error("Application disabled");
				const cfg = await spec(configPath(ns, app.kind, app.name));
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
					try {
						const firewall = object(scope.waf_type);
						if (scope.disable_waf || firewall.disable_waf) {
							record(route, { status: OFF, reason: "WAF disabled" });
							return;
						}
						const nested = object(firewall.app_firewall).app_firewall;
						const ref = scope.app_firewall ?? array(nested)[0] ?? nested;
						if (!ref) {
							record(route, { status: UNKNOWN, reason: "unresolved WAF attachment" });
							return;
						}
						const path = refPath(ref, "app_firewalls", policyNs);
						const policy = await spec(path);
						const where = `${route} · ${path}`;
						if (!signatures.length) {
							record(where, {
								status: policy.blocking
									? "Blocking WAF attached"
									: policy.monitoring
										? "Monitoring WAF attached"
										: UNKNOWN,
								reason: "CVE-specific enforcement unverified",
							});
							return;
						}
						const rules = await exclusionRules(exclusions, exclusionNs, spec, evidence);
						serviceRules ??= serviceExclusions(cfg, ns, get, spec);
						rules.push(...(await serviceRules));
						for (const signature of signatures) {
							const key = `${where} · ${signature.id}`;
							let result = signatureAction(policy, signature);
							if (result.status === BLOCK || result.status === MONITOR)
								result = ruleEffect(rules, signature) ?? result;
							if (result.status === BLOCK) {
								const settings = object(policy.detection_settings);
								const staged = stageResults.filter(r => r.ids.has(signature.id));
								if (staged.length)
									result = {
										status: staged.length === stageResults.length ? MONITOR : MIXED,
										reason: `staged on ${staged.map(r => r.host).join(", ")}`,
									};
								else if (!settings.disable_staging && (!stageResults.length || stageResults.some(r => r.error)))
									result = { status: UNKNOWN, reason: "staging evidence unavailable" };
								if (
									result.status === BLOCK &&
									(settings.enable_suppression || policy.default_detection_settings)
								)
									result = {
										status: UNKNOWN,
										reason: "blocking selected; automatic tuning or suppression exceptions unverified",
									};
							}
							record(key, result);
						}
					} catch (err) {
						record(route, { status: UNKNOWN, reason: "WAF policy evidence unavailable" }, failure(err));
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
					await evaluate(
						label,
						own ? options : cfg,
						options.waf_exclusion_policy || options.waf_exclusion ? options : cfg,
						own ? ownerNs : ns,
						options.waf_exclusion_policy || options.waf_exclusion ? ownerNs : ns,
					);
				};
				for (const [i, value] of array(cfg.routes).entries()) {
					const route = object(value),
						label = `Route ${i + 1}`;
					if (route.route_state_disabled) continue;
					const ref = app.kind === "virtual_hosts" ? route : object(route.custom_route_object).route_ref;
					if (ref) {
						try {
							const routeSpec = await spec(refPath(ref, "routes", ns));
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
			};
		};
		const { results } = await mapWithConcurrencyLimit([...applications.values()], 4, assess, signal);
		signal?.throwIfAborted();
		return { rows: results.filter((r): r is CoverageRow => r !== undefined), warnings };
	};
}

export async function assessApplications(
	ns: string,
	signatures: Signature[],
	read: ReadApi,
	signal?: AbortSignal,
	catalogVersion?: string,
) {
	const assess = await prepareApplicationAssessment(ns, read, signal, catalogVersion);
	return assess(signatures);
}
