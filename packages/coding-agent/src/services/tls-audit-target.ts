import type { ContextChangeEntry, SessionEntry } from "../session/session-manager";
import { type Endpoint, parseAuditEndpoint, resourceName, type TlsAuditReport, validAuditRoutePath } from "./tls-audit";
import type { InventoryIntent, InventoryKind } from "./tls-audit-inventory";

export const tlsListenerSelectionQuestion =
	"Which concrete HTTPS URL or DNS name and port should I verify for this load balancer?";

const chooseTarget = "Which HTTPS URL, DNS name, or XC load balancer should I audit?";
const chooseLoadBalancer = "Which XC load balancer should I audit?";
const confirmContext = "Which load balancer and namespace should I audit in the current XC context?";
export const inventoryContextQuestion = "Should I start a new load balancer inventory in the current XC context?";
export const TLS_AUDIT_STATUS = "tls-audit-status";

const nameFirstLoadBalancer =
	/\bthe\s+(?!(?:same|current|selected|previous|prior|other)\s)([a-z0-9][a-z0-9.-]*)\s+load balancer(?=$|[,.!?]|\s+(?:for|and|or)\b)/gi;

function namesDifferentLoadBalancer(question: string, loadBalancer: string | undefined): boolean {
	return Array.from(question.matchAll(nameFirstLoadBalancer)).some(([, name]) => name!.toLowerCase() !== loadBalancer);
}

function writesConfiguration(question: string): boolean {
	return /(?:^|[.!?]\s+|\b(?:and|then)\s+)(?:please\s+)?(?:create|delete|remove|update|change|replace|disable|enable|configure|set|apply|deploy)\s/i.test(
		question,
	);
}

export function preparedLoadBalancerInventory(question: string, namespace: string | undefined) {
	if (!resourceName(namespace)) return;
	if (
		!/^(?:please )?(?:(?:list|show(?: me)?) (?:the )?load balancers|what load balancers (?:are there|do (?:we|i) have))(?: in (?:my |the )?(?:current |active )?namespace)?[.!? ]*$/i.test(
			question.trim(),
		)
	)
		return;
	const prefix = `/api/config/namespaces/${namespace}`;
	return { method: "GET", paths: [`${prefix}/http_loadbalancers`, `${prefix}/tcp_loadbalancers`], fresh: true };
}

export function inventoryTlsIntent(
	question: string,
	hasInventory: boolean,
	mode = tlsEvidenceMode(question),
): InventoryIntent | undefined {
	if (writesConfiguration(question) || barePqcBalancer(question)) return;
	const inventory = /\b(?:load[ -]balancers|lbs|listeners)\b/i.test(question);
	const pqc = hybridTlsQuestion.test(question);
	const live = /\b(?:verify|test|probe|check live|measure|handshake on)\b/i.test(question);
	const followUp = hasInventory && /\b(?:which|ones|those|them|both|all|these|same|listeners)\b/i.test(question);
	const publicOnly = /\bpublic (?:https |tls )?(?:ones|listeners|load balancers|endpoints)\b/i.test(question);
	const intent = mode === "live" ? (publicOnly ? "verify-public" : "verify-all") : "assess";
	if (
		hasInventory &&
		/^(?:(?:now |please )?continue(?: with the rest)?|test the remaining(?: listeners)?|verify the rest)(?:[.!? ]*$|[.!?]\s|\s+(?:live|without|with no|using|from|only)\b)/i.test(
			question,
		)
	)
		return "continue";
	if (
		hasInventory &&
		/^(?:what(?:'s| is) left|what remains|show (?:me )?the remaining(?: listeners)?)[.!? ]*$/i.test(question)
	)
		return "remaining";
	const scopeAnswer =
		hasInventory &&
		(/^(?:the )?(?:public|all) (?:https |tls )?(?:ones|listeners|load balancers)[.!? ]*$/i.test(question) ||
			(mode !== "live" &&
				(tlsFollowUp(question) || /^configuration[- ]only\b/i.test(question)) &&
				!!statedEvidenceMode(question) &&
				!/\b(?:load balancer|origin)\b/i.test(question)));
	if ((scopeAnswer || ((inventory || followUp) && (pqc || live))) && !endpointsIn(question).size) return intent;
	if (
		inventory &&
		/\b(?:list|inventory|show|what(?: are the)?|which(?: are the)?)\b/i.test(question) &&
		/\b(?:load balancers|listeners)(?:\s+(?:are there|do (?:we|i) have))?(?:\s+in (?:my |the )?(?:current |active )?namespace)?[.!? ]*$/i.test(
			question,
		) &&
		!/\b(?:created by|owned by|across|label|all namespaces|my load balancers|tenant)\b/i.test(question)
	)
		return "list";
}

export function inventoryKindRestriction(question: string): InventoryKind | undefined {
	const http = /\bhttps?(?:[- ]only)? (?:ones|load balancers|listeners|endpoints)\b/i.test(question);
	const tcp = /\btcp(?:[- ]only)? (?:ones|load balancers|listeners|endpoints)\b/i.test(question);

	if (/\b(?:https? (?:and|or) tcp|tcp (?:and|or) https?)\b/i.test(question)) return;
	if (http !== tcp) return http ? "http_loadbalancer" : "tcp_loadbalancer";
}

export function isLoadBalancerInventoryResult(details: unknown): boolean {
	const result = details as
		| {
				method?: string;
				scope?: TlsAuditReport["configurationScope"];
				batchOutcomes?: { path: string }[];
		  }
		| undefined;
	const namespace = result?.scope?.namespaces;
	if (
		result?.method !== "GET" ||
		result.batchOutcomes?.length !== 2 ||
		namespace?.length !== 1 ||
		result.scope?.tenantWide
	)
		return false;
	const paths = preparedLoadBalancerInventory("List the load balancers", namespace[0])?.paths;
	return paths?.every(path => result.batchOutcomes?.some(row => row.path === path)) ?? false;
}

export function previousTlsInventory(branch: readonly SessionEntry[], question?: string) {
	const transitions: ContextChangeEntry[] = [];
	for (const [index, entry] of precedingTlsTurnEntries(branch, question)) {
		if (entry.type === "context_change") transitions.push(entry);
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const { toolName, details } = entry.message;
		const context = branch.slice(0, index).findLast(entry => entry.type === "context_change");
		const changed = transitions.some(later => !context || !sameContext(context, later));
		if (toolName === "tls_audit" && !entry.message.isError) {
			const report = details as TlsAuditReport | undefined;
			if (report?.schemaVersion === 1 && report.inventory) {
				return {
					changed,
					scope: report.configurationScope,
					inventory: report.inventory,
					batch: report.inventoryBatch,
				};
			}
		} else if (toolName === "xcsh_api") {
			const result = details as
				| {
						method?: string;
						status?: number;
						resolvedPath?: string;
						url?: string;
						scope?: TlsAuditReport["configurationScope"];
						batchOutcomes?: { path: string; status: number; morePages?: boolean }[];
				  }
				| undefined;
			const batch = result?.batchOutcomes;
			if (batch && isLoadBalancerInventoryResult(result))
				return {
					changed,
					scope: result?.scope,
					inventory: undefined,
					batch: undefined,
					incomplete: batch.some(row => row.status < 200 || row.status >= 300 || row.morePages),
				};
			const path =
				result?.resolvedPath ?? (result?.url && URL.canParse(result.url) ? new URL(result.url).pathname : "");
			const namespace = /^\/api\/config\/namespaces\/([a-z0-9.-]+)\/http_loadbalancers$/.exec(path)?.[1];
			if (result?.method === "GET" && result.status === 200 && namespace)
				return {
					changed,
					scope: result.scope ?? { namespaces: [namespace], tenantWide: false },
					inventory: undefined,
					batch: undefined,
				};
		}
	}
}

export function requestsTlsAudit(
	question: string,
	branch: readonly SessionEntry[],
	mode = tlsEvidenceMode(question, branch),
): boolean {
	if (
		/^(?:please )?(?:find|discover|search for|locate) [^.!?]*\b(?:tls_audit|tls(?: and pqc)? audit tools?)\b/i.test(
			question,
		)
	)
		return false;
	if (requestsTlsGroupTelemetry(question)) return true;
	if (
		writesConfiguration(question) ||
		(/^what is (?:pqc|post[- ]quantum|tls|mtls)\b/i.test(question) &&
			!endpointsIn(question).size &&
			!/\b(?:load balancer|listener|origin|configured)\b/i.test(question)) ||
		/\b(?:how do I|write (?:a |an )?(?:script|program)|example command|cipher alone|cipher tell us)\b/i.test(question)
	)
		return false;
	if (
		tlsRemediationIntent(question) ||
		namedTlsContinuation(question, branch) ||
		inventoryTlsIntent(question, !!previousTlsInventory(branch), mode)
	)
		return true;
	const prior = precedingTlsAudit(branch, undefined, true);
	if (prior && (requestsOtherTlsListener(question) || explicitLiveRequest(question))) return true;
	if (prior?.configuration && tlsFollowUp(question) && (tlsSubject.test(question) || statedEvidenceMode(question)))
		return true;
	const authorities = endpointsIn(question);
	if (
		prior &&
		authorities.size === 1 &&
		(/^(?:what about|what can we verify|i meant|use)\b/i.test(question) || !!prior.clarification)
	)
		return true;
	if (
		prior?.live.length &&
		/\b(?:every address|classical client|anonymous client|what does .* negotiate)\b/i.test(question)
	)
		return true;
	const task = /\b(?:check|verify|test|probe|audit|is|are|does|can|could|would|will|what|which|show)\b/i.test(
		question,
	);
	if (
		task &&
		prior?.configuration &&
		/\b(?:same load balancer|same listener|check (?:it|that) again)\b/i.test(question)
	)
		return true;
	if (
		task &&
		/\b(?:route|pool|origin|what happens)\b/i.test(question) &&
		(routePathFromQuestion(question) || prior?.configuration?.route)
	)
		return true;
	const diagnostic =
		/\b(?:tls|pqc|post[- ]quantum|ml[- ]?kem|mtls|certificate|hsts|key agreement|cipher|handshake)\b/i.test(
			question,
		) ||
		(authorities.size === 1 && /\bwhat to fix first\b/i.test(question));
	const target =
		/\b(?:load balancer|listener|origin|endpoint|its|this|it)\b/i.test(question) ||
		authorities.size > 0 ||
		!!barePqcBalancer(question) ||
		quotedBalancerNames(question).size > 0;
	return task && diagnostic && (target || !!prior);
}

export function requestsTlsGroupTelemetry(question: string): boolean {
	return (
		!barePqcBalancer(question) &&
		!writesConfiguration(question) &&
		/\b(?:pqc|post[- ]quantum|ml[- ]?kem|tls[_ ]?group|key agreement group)\b/i.test(question) &&
		/\b(?:visitors?|aggregate|telemetry|usage|how many clients|access logs)\b/i.test(question)
	);
}

export function preparedTlsAuditArguments(
	question: string,
	branch: readonly SessionEntry[],
	activeNamespace?: string,
	mode = tlsEvidenceMode(question, branch),
): Record<string, unknown> {
	if (tlsRemediationIntent(question)) {
		const baseline = tlsRemediationBaseline(question, branch);
		const [namespace, loadBalancer] = baseline?.configuration?.target.split("/") ?? [];
		if (!loadBalancer || namespace !== activeNamespace) return {};
		return {
			loadBalancer,
			namespace,
			...(mode === "live"
				? {
						verifyListener: true,
						...(baseline?.checks?.headers ? { headers: true } : {}),
						...(baseline?.checks?.mtls ? { mtls: true } : {}),
					}
				: {}),
		};
	}
	if (requestsTlsGroupTelemetry(question)) return { clientTelemetry: true };
	const continuation = namedTlsContinuation(question, branch);
	if (continuation) return { listenerContinuation: continuation.intent };
	const inventory = inventoryTlsIntent(question, !!previousTlsInventory(branch), mode);
	if (inventory) return { inventory };

	let namedQuestion = question;
	if (mode === "configuration") {
		const saved = previousTlsInventory(branch, question);
		const entries =
			saved?.changed === false && saved.inventory?.namespace === activeNamespace
				? saved.inventory?.entries
				: undefined;
		if (entries) {
			let unresolved = false;
			namedQuestion = question.replace(nameFirstLoadBalancer, (_, candidate: string) => {
				const name = candidate.toLowerCase();
				if (!entries.some(entry => entry.name === name && entry.kind !== "tcp_loadbalancer")) unresolved = true;
				return `load balancer ${name}`;
			});
			if (unresolved) return {};
		}
	}
	const candidates = namedBalancersIn(namedQuestion);
	const candidate = otherTlsAuthority(question, branch) ?? explicitTlsAuthority(question, candidates);
	const explicitEndpoint = candidate ? parseAuditEndpoint(`https://${candidate}`) : undefined;
	const explicitOrigin = explicitEndpoint && identifiesDirectTlsOrigin(question, explicitEndpoint);
	if ((!candidate || explicitOrigin) && !candidates.size) {
		for (const name of quotedBalancerNames(question)) candidates.add(name);
	}
	if (
		candidates.size > 1 ||
		mentionsAlternatives(question) ||
		(mode === "live" && auditAuthorities(question, candidates).size > 1)
	)
		return {};
	const prior = priorTlsTarget(question, branch, mode);
	const loadBalancer =
		[...candidates][0] ??
		(candidate && mode === "live" ? undefined : (prior.loadBalancer ?? previousNamedBalancer(question, branch)));
	if (mode === "configuration" && namesDifferentLoadBalancer(question, loadBalancer)) return {};
	const namespace =
		explicitNamespace(question) ?? (candidates.size ? activeNamespace : (prior.namespace ?? activeNamespace));
	if (mode === "live" && loadBalancer && explicitOrigin)
		return { loadBalancer, namespace, originEndpoint: `https://${explicitEndpoint.authority}` };
	const route = tlsRouteIntent(question, branch, mode);
	const checks = requestedListenerChecks(question);
	const verify =
		mode === "live" &&
		(!!barePqcBalancer(question) ||
			((checks.headers ||
				checks.mtls ||
				/\b(?:pqc|post[- ]quantum|ml[- ]?kem|verify|probe|test|ready|readiness|handshake|negotiat\w*)\b/i.test(
					question,
				) ||
				explicitLiveRequest(question)) &&
				!/\b(?:origin|upstream)\b/i.test(question)));
	if (route && loadBalancer)
		return {
			loadBalancer,
			namespace,
			routePath: route.path,
			...(route.verify ? { verifyUpstream: true } : {}),
			...(verify && routePathFromQuestion(question) ? { verifyListener: true, ...checks } : {}),
		};
	const endpoint = explicitEndpoint ?? prior.endpoint;
	if (mode === "live" && endpoint && !loadBalancer) {
		const value = `https://${endpoint.authority}`;
		return {
			...(identifiesDirectTlsOrigin(question, endpoint) ? { originEndpoint: value } : { endpoint: value }),
			...checks,
		};
	}
	if (loadBalancer) {
		const path = verify ? routePathFromQuestion(question) : undefined;
		return {
			loadBalancer,
			namespace,
			...(verify ? { verifyListener: true, ...checks } : {}),
			...(path ? { routePath: path } : {}),
		};
	}
	return {};
}

function previousNamedBalancer(question: string, branch: readonly SessionEntry[]): string | undefined {
	if (!tlsFollowUp(question)) return;
	if (precedingTlsAudit(branch, question)?.configuration) return;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "context_change") return;
		const text = userText(entry);
		if (!text) continue;
		if (mentionsAlternatives(text) || endpointsIn(text).size) return;
		const names = namedBalancersIn(text);
		if (names.size === 1) return [...names][0];
		if (names.size > 1) return;
	}
}

export function routePathFromQuestion(question: string): string | undefined {
	const paths = [
		...new Set(
			[...question.matchAll(/(?:^|[\s`"'“‘])(\/(?!\/)[/a-zA-Z0-9._~-]*)(?=$|[\s`"'”’?!,])/g)]
				.map(match => (/^[`"'“‘]/.test(match[0]) ? match[1]! : match[1]!.replace(/\.$/, "")))
				.filter(validAuditRoutePath),
		),
	];
	if (paths.length === 1) return paths[0];
}

export function tlsRouteIntent(
	question: string,
	branch: readonly SessionEntry[],
	mode = tlsEvidenceMode(question, branch),
) {
	if (barePqcBalancer(question)) return;
	const route = /\b(?:route|pool|origin|what happens)\b/i.test(question);
	if (!route) return;
	const path = routePathFromQuestion(question) ?? precedingTlsAudit(branch, question)?.configuration?.route?.path;
	if (!path) return;
	const verify =
		/\b(?:prove|verify|probe|test|measure|send)\b/i.test(question) &&
		/\b(?:origin|upstream)\b/i.test(question) &&
		mode === "live";
	return { path, verify };
}

function precedingTlsAudit(
	branch: readonly SessionEntry[],
	currentQuestion?: string,
	allowContextChange = false,
): TlsAuditReport | undefined {
	for (const [, entry] of precedingTlsTurnEntries(branch, currentQuestion)) {
		if (!allowContextChange && entry.type === "context_change") return;
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.isError) continue;
		if (entry.message.toolName === "tls_audit") {
			const report = entry.message.details as TlsAuditReport | undefined;
			if (report?.schemaVersion === 1) return report;
		}
	}
}

export function tlsRemediationIntent(question: string): boolean {
	const match =
		/^(?:(?:now|please)\s+)*(?:verify|recheck|check)\s+(?:the\s+)?(?:tls\s+)?remediation(?:\s+again)?\b/i.exec(
			question.trim(),
		);
	if (!match) return false;
	const rest = question.trim().slice(match[0].length).trim();
	const mode = statedEvidenceMode(rest);
	return /^(?:live)?[.!?]*$/i.test(rest) || mode === "configuration" || mode === "recorded";
}

export function tlsRemediationBaseline(question: string, branch: readonly SessionEntry[]): TlsAuditReport | undefined {
	if (!tlsRemediationIntent(question)) return;
	let target: string | undefined;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "context_change") return;
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "tls_audit")
			continue;
		const report = entry.message.details as TlsAuditReport | undefined;
		if (entry.message.isError || report?.schemaVersion !== 1 || !report.configuration) return;
		target ??= report.configuration.target;
		if (target !== report.configuration.target) return;
		if (report.listenerCapture && report.readiness?.verdict === "no") return report;
		if (!report.remediationVerification) return;
	}
}

export function namedTlsContinuation(question: string, branch: readonly SessionEntry[]) {
	const prior = precedingTlsAudit(branch, question, true);
	if (!prior?.listenerBatch || !prior.configuration || !prior.configurationScope) return;
	const intent = inventoryTlsIntent(question, true);
	if (intent !== "continue" && intent !== "remaining") return;
	const changed = precedingTlsAudit(branch, question) !== prior;
	return { intent, prior, changed };
}

function auditAuthorities(question: string, names: ReadonlySet<string>): Set<string> {
	const authorities = endpointsIn(question);
	const urls = endpointsIn(question, true);
	for (const name of [...names, explicitNamespace(question)]) {
		if (name && !urls.has(name)) authorities.delete(name);
	}
	return authorities;
}

export function explicitTlsAuthority(question: string, names = namedBalancersIn(question)): string | undefined {
	const authorities = auditAuthorities(question, names);
	if (authorities.size === 1) return [...authorities][0];
}

function requestsOtherTlsListener(question: string): boolean {
	return /^(?:actually[, ]+)?(?:i meant|use|check|test) (?:the )?other (?:one|listener|hostname)[.!? ]*$/i.test(
		question,
	);
}

/** An explicit correction can choose the other member of a human-authored HTTPS pair. */
export function otherTlsAuthority(question: string, branch: readonly SessionEntry[]): string | undefined {
	if (!requestsOtherTlsListener(question)) return;
	const recent = precedingTlsAudit(branch, question)?.live.filter(row => row.scope === "Client to listener");
	if (recent?.length !== 1) return;
	const selected = recent[0]!.target;
	for (const entry of [...branch].reverse()) {
		if (entry.type === "context_change") return;
		const text = userText(entry);
		if (!text) continue;
		const candidates = endpointsIn(text);
		if (candidates.size <= 1) continue;
		if (candidates.size === 2 && candidates.delete(selected)) return [...candidates][0];
		return;
	}
}

export type TlsEvidenceMode = "configuration" | "recorded" | "live";

export const hybridTlsQuestion =
	/\b(?:pqc|post[- ]quantum|ml[- ]?kem|hybrid (?:tls|key exchange|key agreement|keys?))\b/i;

const tlsSubject =
	/\b(?:tls|pqc|post[- ]quantum|ml[- ]?kem|handshake|cipher|listeners?|load balancers?|origin|upstream)\b/i;
const configurationScope =
	/\b(?:(?:configuration|config|configured)[- ]only|(?:stay|keep (?:it|this)) offline|no (?:live|network) evidence|(?:only|solely|exclusively|just) (?:\w+ ){0,6}(?:configuration|config|settings|policy)|(?:configuration|policy|settings|config)(?: data| read)? (?:alone|only)|(?:from|by|based on|according to) (?:the )?(?:(?:selected|active|current|namespace|xc|its) ){0,4}(?:configuration|config|configured policy)|without (?:a |any )?(?:live|network))\b/i;
const recordedEvidence =
	/\b(?:use|reuse|from|rely on) (?:the )?(?:prior|previous|earlier|existing|recorded|cached) (?:live |listener )?(?:evidence|observations|results|capture)\b/i;
const noTraffic =
	/\b(?:do not|don['’]t|never|without|no|avoid|skip|refrain from)\s+(?:(?:send(?:ing)?|run(?:ning)?|perform(?:ing)?|mak(?:e|ing)|any|a|new|live|active|outbound|endpoint|network|dns|tls|https?|external|actual)\s+)*(?:dns|traffic|packets|probes?|probing|tests?|testing|verify|verification|checks?|requests?|lookups?|resolution|connections?|handshakes?|contact(?:ing)?|reach(?:ing)? out|hit(?:ting)?)\b/i;

function explicitLiveRequest(question: string): boolean {
	return /(?:^|[.!?]\s+|\b(?:and|then)\s+)(?:(?:actually|now|please|go ahead and)[, ]+)*(?:(?:can|could|would) you )?(?:probe\s|continue live\b|(?:verify|test|check|measure|run|send|perform|make|allow)\b[^.!?]*(?:\blive\b|\b(?:probes?|handshakes?|traffic|https requests?)\b))/i.test(
		question.trim(),
	);
}

function statedEvidenceMode(question: string): TlsEvidenceMode | undefined {
	if (configurationScope.test(question)) return "configuration";
	const configured =
		/\b(?:configured (?:to use|for|with|tls|policy|options|settings|coalescing)|in (?:its|the) configuration|(?:configuration|policy) predict)\b/i.test(
			question,
		);
	if (noTraffic.test(question)) return configured ? "configuration" : "recorded";
	if (explicitLiveRequest(question)) return "live";
	if (configured) return "configuration";
	if (recordedEvidence.test(question)) return "recorded";
}

function tlsFollowUp(question: string): boolean {
	return /^(?:and|also|what about|how about|now|actually|i meant|use|please continue|continue)\b|\b(?:it|its|that|them|those|these|my|same|again|still|previous|prior|earlier|rest|remaining)\b/i.test(
		question,
	);
}

/** Resolve from human input and its active branch before prepared dispatch. */
export function tlsEvidenceMode(
	question: string,
	branch: readonly SessionEntry[] = [],
	currentInBranch = false,
): TlsEvidenceMode {
	const stated = statedEvidenceMode(question);
	if (stated && (stated !== "recorded" || recordedEvidence.test(question))) return stated;
	const names = namedBalancersIn(question);
	if (!names.size && !endpointsIn(question).size) for (const name of quotedBalancerNames(question)) names.add(name);
	const related = tlsFollowUp(question);
	if (!related && !names.size) return stated ?? "live";
	const end = currentInBranch
		? branch.findLastIndex(entry => userText(entry)?.trim() === question.trim())
		: branch.length;
	for (let index = (end < 0 ? branch.length : end) - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "context_change") break;
		const text = userText(entry);
		if (!text) continue;
		const previous = namedBalancersIn(text);
		for (const name of quotedBalancerNames(text)) previous.add(name);
		const same = [...names].some(name => previous.has(name));
		if (
			!same &&
			(!related || (names.size > 0 && previous.size > 0 && !/^(?:actually|i meant|what about)\b/i.test(question)))
		)
			break;
		if (!tlsSubject.test(text) && !tlsFollowUp(text)) continue;
		const mode = statedEvidenceMode(text);
		if (mode) return stated === "recorded" && mode !== "configuration" ? stated : mode;
	}
	return stated ?? "live";
}

export function priorTlsTarget(
	question: string,
	branch: readonly SessionEntry[],
	mode = tlsEvidenceMode(question, branch),
): RequestedTargets {
	const prior = precedingTlsAudit(branch, question);
	if (!prior || prior.inventory || prior.clarification) return {};
	if (
		!tlsFollowUp(question) &&
		!explicitLiveRequest(question) &&
		!/\b(?:which cipher|configured|every address|tls version|which pool|to (?:the )?origin|what happens)\b/i.test(
			question,
		)
	)
		return {};
	const config = prior.configuration;
	const target = config?.target.split("/");
	const [namespace, loadBalancer] = target?.length === 2 ? target : [];
	if (
		config &&
		(config.coverage === "unavailable" || !namespace || !prior.configurationScope?.namespaces.includes(namespace))
	)
		return {};
	const live = prior.live.filter(row => row.scope === "Client to listener");
	if (live.length === 1 && !config && mode === "live" && !tlsRouteIntent(question, branch, mode))
		return { endpoint: parseAuditEndpoint(`https://${live[0]!.target}`) };
	return loadBalancer ? { loadBalancer, namespace } : {};
}

type RequestedTargets = {
	endpoint?: Endpoint;
	origin?: Endpoint;
	loadBalancer?: string;
	namespace?: string;
	activeNamespace?: string;
	mode?: TlsEvidenceMode;
};

function endpointsIn(text: string, urlsOnly = false): Set<string> {
	// Consume the complete URL first so its path, credentials and query never become separate targets.
	const tokens = text.match(
		/(?:[a-z][a-z0-9+.-]*:\/\/[^\s`"'“”‘’<>]+|\[[0-9a-f:]+\](?::\d+)?|\*?[a-z0-9.-]+(?::\d+)?)/gi,
	);
	const names = new Set<string>();
	for (const token of tokens ?? []) {
		if (urlsOnly && !/^https:\/\//i.test(token)) continue;
		const value = token.replace(/[.,;!?)]*$/, "");
		const endpoint =
			value.endsWith("]") && !/^(?:https:\/\/)?\[[0-9a-f:]+\]$/i.test(value) ? value.slice(0, -1) : value;
		try {
			names.add(parseAuditEndpoint(endpoint).authority);
		} catch {
			// Most tokens in a natural-language prompt are ordinary words.
		}
	}
	return names;
}

/** The human explicitly identified this sole HTTPS URL as a direct origin. */
export function identifiesDirectTlsOrigin(question: string, endpoint: Endpoint): boolean {
	const origin = question.match(
		/\b(?:direct (?:https )?origin(?: endpoint)?(?: (?:at|on))?|(?:https )?(?:origin|backend)(?: endpoint)? (?:at|on)) [`"'“‘]?(https:\/\/[^\s`"'“”‘’<>]+)/i,
	)?.[1];
	return !!origin && endpointsIn(question).size === 1 && endpointsIn(origin, true).has(endpoint.authority);
}

function mentions(text: string, name: string): boolean {
	return (text.match(/[a-z0-9.-]+/gi) ?? []).some(token => token.replace(/\.$/, "").toLowerCase() === name);
}

function mentionsAlternatives(text: string): boolean {
	return (
		/\bload balancer (?:named )?[`"'“‘]?[a-z0-9][a-z0-9.-]*[`"'”’]?\s+(?:or|and|vs\.?)\s+[`"'“‘a-z0-9]/i.test(text) ||
		/\b(?:compar(?:e|ing)|between|load balancers)\s+[`"'“”‘’a-z0-9][`"'“”‘’a-z0-9.\s,/-]{0,240}\b(?:and|or)\s+[`"'“”‘’a-z0-9]/i.test(
			text,
		)
	);
}

function quotedBalancerNames(text: string): Set<string> {
	return new Set([...text.matchAll(/`([a-z0-9][a-z0-9-]{0,252})`/g)].map(match => match[1]!));
}

export function requestedListenerChecks(question: string): { headers?: true; mtls?: true } {
	return {
		...(/(?<![\w.-])(?:hsts|strict-transport-security|redirect(?:s|ion)?)(?![\w-]|\.[\w-])/i.test(question)
			? { headers: true }
			: {}),
		...(/(?<![\w.-])(?:mtls|anonymous|client certificate|client without a certificate)(?![\w-]|\.[\w-])/i.test(
			question,
		)
			? { mtls: true }
			: {}),
	};
}

/** Bind an explicit resource-shaped name while leaving DNS names and pronouns to their existing paths. */
export function barePqcBalancer(question: string): string | undefined {
	const text = question.trim();
	const match =
		/^(?:please\s+)?is\s+([a-z0-9]+-[a-z0-9-]*[a-z0-9])\s+(?:pqc|post[- ]quantum)[-\s]+(?:compliant|ready)(?:\s+in (?:the )?namespace\s+[a-z0-9][a-z0-9.-]*)?(?=$|[.!?,]|\s)/i.exec(
			text,
		);
	if (!match) return;
	const name = match[1]!.toLowerCase();
	const rest = text.slice(match[0].length).trim();
	if (!resourceName(name) || mentionsAlternatives(question)) return;
	const mode = statedEvidenceMode(rest);
	if (/^[.!?]*$/.test(rest) || mode === "configuration" || mode === "recorded") return name;
	const checks = requestedListenerChecks(rest);
	const joinedChecks = /^[,.!?]?\s*(?:and|also)\s+/i.test(rest) && (checks.headers || checks.mtls);
	const listenerCheck =
		/^[.!?]\s+(?:please\s+)?(?:verify|check|confirm)\s+its\s+(?:tls\s+)?(?:certificate|https|hsts|http redirect|mtls)\b/i.test(
			rest,
		);
	if (
		(joinedChecks || listenerCheck) &&
		!writesConfiguration(text) &&
		!/\b(?:origin|upstream|route|pool|or|another|different|compare|versus)\b/i.test(rest) &&
		!endpointsIn(rest).size
	)
		return name;
}

function namedBalancersIn(text: string): Set<string> {
	const names = new Set<string>();
	const bare = barePqcBalancer(text);
	if (bare) names.add(bare);
	const patterns = [
		/\bload balancer (?:named )?[`"'“”‘’]?([a-z0-9][a-z0-9.-]*)/gi,
		/\b(?:looking at|switch to) [`"'“”‘’]?([a-z0-9][a-z0-9.-]*)\b(?=[`"'“”‘’]? (?:in|as)\b)/gi,
	];
	for (const pattern of patterns) {
		for (const match of text.matchAll(pattern)) {
			const name = match[1]!.toLowerCase().replace(/\.$/, "");
			if (!["again", "configured", "does", "has", "is", "pqc", "supports", "uses", "should", "that"].includes(name))
				names.add(name);
		}
	}
	return names;
}

function explicitNamespace(text: string): string | undefined {
	return text
		.match(/\bin (?:the )?namespace\s+[`"'“‘]?([a-z0-9][a-z0-9.-]*)/i)?.[1]
		?.toLowerCase()
		.replace(/\.$/, "");
}

function sameContext(initial: ContextChangeEntry, later: ContextChangeEntry): boolean {
	return (
		initial.tenant === later.tenant &&
		initial.namespace === later.namespace &&
		(!initial.origin || !later.origin || initial.origin === later.origin)
	);
}

function userText(entry: SessionEntry): string | undefined {
	if (entry.type !== "message" || entry.message.role !== "user") return;
	if (entry.message.attribution && entry.message.attribution !== "user") return;
	const content = entry.message.content;
	return typeof content === "string"
		? content
		: content.flatMap(item => (item.type === "text" ? [item.text] : [])).join("\n");
}

/** A local status reply leaves the audit available for the next follow-up. */
export function* precedingTlsTurnEntries(
	branch: readonly SessionEntry[],
	currentQuestion?: string,
): Generator<[number, SessionEntry]> {
	const userIndex = currentQuestion === undefined ? -1 : branch.findLastIndex(entry => userText(entry) !== undefined);
	const end =
		userIndex >= 0 &&
		userText(branch[userIndex]!)?.trim() === currentQuestion?.trim() &&
		!branch.slice(userIndex + 1).some(entry => entry.type === "context_change")
			? userIndex
			: branch.length;
	let status = false;
	for (let index = end - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (userText(entry) !== undefined) {
			if (!status) return;
			status = false;
		} else if (
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.preparedAnswerFor === TLS_AUDIT_STATUS &&
			entry.message.stopReason === "stop"
		) {
			status = true;
		} else {
			yield [index, entry];
		}
	}
}

/** A reply to a configured hostname choice authorizes a probe of the selected listener. */
export function resumesTlsListenerSelection(
	question: string,
	branch: readonly SessionEntry[],
	endpoint: Endpoint,
	loadBalancer: string,
): boolean {
	const hosts = endpointsIn(question);
	if (hosts.size !== 1 || !hosts.has(endpoint.authority) || mentions(question, loadBalancer)) return false;
	const current = branch.findLastIndex(entry => userText(entry)?.trim() === question.trim());
	for (let index = (current < 0 ? branch.length : current) - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (userText(entry) !== undefined) break;
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "tls_audit")
			continue;
		const report = entry.message.details as TlsAuditReport | undefined;
		const target = report?.configuration?.target;
		return (
			!entry.message.isError &&
			report?.schemaVersion === 1 &&
			report.clarification === tlsListenerSelectionQuestion &&
			(target === loadBalancer || target?.endsWith(`/${loadBalancer}`) === true)
		);
	}
	return false;
}

/** Validate model-selected arguments against human-authored turns on the selected branch. */
export function clarifyTlsAuditTarget(
	question: string,
	branch: readonly SessionEntry[],
	{ endpoint, origin, loadBalancer, namespace, activeNamespace, mode }: RequestedTargets,
): string | undefined {
	if (tlsRemediationIntent(question)) {
		const baseline = tlsRemediationBaseline(question, branch);
		if (
			loadBalancer &&
			!endpoint &&
			!origin &&
			baseline?.configuration?.target === `${activeNamespace}/${loadBalancer}` &&
			(!namespace || namespace === activeNamespace)
		)
			return;
		return "Which failed TLS audit should I verify in the current XC context?";
	}
	if (mode === "configuration" && namesDifferentLoadBalancer(question, loadBalancer)) return chooseLoadBalancer;
	const bare = barePqcBalancer(question);
	if (bare && (loadBalancer !== bare || endpoint || origin)) return chooseLoadBalancer;
	const current = endpointsIn(question);
	if (requestsOtherTlsListener(question))
		return endpoint && !loadBalancer && !origin && endpoint.authority === otherTlsAuthority(question, branch)
			? undefined
			: chooseTarget;
	if (
		!current.size &&
		!loadBalancer &&
		!origin &&
		/\b(?:same|it|that)\b/i.test(question) &&
		!precedingTlsAudit(branch, question) &&
		precedingTlsAudit(branch, question, true)?.configuration
	)
		return confirmContext;
	const effectiveNamespace = loadBalancer ? (namespace ?? activeNamespace) : undefined;
	const statedNamespace = loadBalancer ? explicitNamespace(question) : undefined;
	if (statedNamespace && statedNamespace !== effectiveNamespace) return confirmContext;
	if (statedNamespace && activeNamespace && statedNamespace !== activeNamespace) return confirmContext;
	if (origin) {
		if (!endpointsIn(question, true).has(origin.authority)) return "Which explicit HTTPS origin URL should I audit?";
		current.delete(origin.authority);
	}
	if (loadBalancer && mentions(question, loadBalancer)) current.delete(loadBalancer);
	if (effectiveNamespace && mentions(question, effectiveNamespace)) current.delete(effectiveNamespace);
	if (mode !== undefined && mode !== "live" && loadBalancer) current.clear();
	if (current.size > 1) return chooseTarget;
	if (current.size === 1 && (!endpoint || !current.has(endpoint.authority))) return chooseTarget;
	if (loadBalancer && mentionsAlternatives(question) && !origin) return chooseLoadBalancer;

	const currentListener = !!endpoint && current.has(endpoint.authority);
	const currentBalancer = !!loadBalancer && mentions(question, loadBalancer);
	const currentNamespace = !namespace || namespace === activeNamespace || mentions(question, namespace);
	if ((!endpoint || currentListener) && (!loadBalancer || currentBalancer) && currentNamespace) {
		if (endpoint || loadBalancer || origin) return;
		return mode !== undefined && mode !== "live" ? chooseLoadBalancer : chooseTarget;
	}
	if (!origin && !current.size) {
		const bound = priorTlsTarget(question, branch, mode);
		if (
			(endpoint && !loadBalancer && bound.endpoint?.authority === endpoint.authority) ||
			(!endpoint && loadBalancer && bound.loadBalancer === loadBalancer && bound.namespace === effectiveNamespace)
		)
			return;
	}
	if (!/\b(?:it|its|my|this|that|same|again|the)\b/i.test(question) && !currentBalancer) return chooseTarget;

	const history: { text: string; context?: ContextChangeEntry; index: number }[] = [];
	let context: ContextChangeEntry | undefined;
	for (const [index, entry] of branch.entries()) {
		if (entry.type === "context_change") context = entry;
		const text = userText(entry);
		if (text !== undefined) history.push({ text, context, index });
	}
	if (history.at(-1)?.text.trim() === question.trim()) history.pop();

	for (const prior of history.reverse()) {
		if (mentionsAlternatives(prior.text)) return chooseLoadBalancer;
		const previousEndpoints = endpointsIn(prior.text);
		if (loadBalancer) previousEndpoints.delete(loadBalancer);
		if (effectiveNamespace) previousEndpoints.delete(effectiveNamespace);
		const previousBalancer = !!loadBalancer && mentions(prior.text, loadBalancer);
		const namedBalancers = namedBalancersIn(prior.text);
		if (namedBalancers.size && (!loadBalancer || !namedBalancers.has(loadBalancer))) return chooseLoadBalancer;
		if (previousEndpoints.size > 1) return chooseTarget;
		if (!previousBalancer && !previousEndpoints.size) continue;
		if (endpoint && !currentListener && !previousEndpoints.has(endpoint.authority)) return chooseTarget;
		if (loadBalancer && !currentBalancer && !previousBalancer) return chooseLoadBalancer;
		if (previousBalancer && !currentBalancer && !statedNamespace) {
			const priorNamespace = explicitNamespace(prior.text);
			if (priorNamespace && priorNamespace !== effectiveNamespace) return confirmContext;
		}
		if (loadBalancer && !currentNamespace && !mentions(prior.text, namespace!)) return confirmContext;
		if (loadBalancer && (!currentBalancer || !currentNamespace)) {
			const contextChanged = branch
				.slice(prior.index + 1)
				.some(entry => entry.type === "context_change" && (!prior.context || !sameContext(prior.context, entry)));
			if (contextChanged) return confirmContext;
		}
		return;
	}
	return loadBalancer ? chooseLoadBalancer : chooseTarget;
}
