import type { ContextChangeEntry, SessionEntry } from "../session/session-manager";
import { type Endpoint, parseAuditEndpoint, type TlsAuditReport } from "./tls-audit";

export const tlsListenerSelectionQuestion =
	"Which concrete HTTPS URL or DNS name and port should I verify for this load balancer?";

const chooseTarget = "Which HTTPS URL, DNS name, or XC load balancer should I audit?";
const chooseLoadBalancer = "Which XC load balancer should I audit?";
const confirmContext = "Which load balancer and namespace should I audit in the current XC context?";

type RequestedTargets = {
	endpoint?: Endpoint;
	origin?: Endpoint;
	loadBalancer?: string;
	namespace?: string;
	activeNamespace?: string;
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
	return /\b(?:compar(?:e|ing)|between|load balancers)\s+[`"'“”‘’a-z0-9][`"'“”‘’a-z0-9.\s,/-]{0,240}\b(?:and|or)\s+[`"'“”‘’a-z0-9]/i.test(
		text,
	);
}

function namedBalancersIn(text: string): Set<string> {
	const names = new Set<string>();
	const patterns = [
		/\bload balancer (?:named )?[`"'“”‘’]?([a-z0-9][a-z0-9.-]*)/gi,
		/\b(?:looking at|switch to) [`"'“”‘’]?([a-z0-9][a-z0-9.-]*)\b(?=[`"'“”‘’]? (?:in|as)\b)/gi,
	];
	for (const pattern of patterns) {
		for (const match of text.matchAll(pattern)) {
			const name = match[1]!.toLowerCase().replace(/\.$/, "");
			if (!["again", "is", "pqc", "supports", "uses", "should", "that"].includes(name)) names.add(name);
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
	{ endpoint, origin, loadBalancer, namespace, activeNamespace }: RequestedTargets,
): string | undefined {
	const current = endpointsIn(question);
	const effectiveNamespace = loadBalancer ? (namespace ?? activeNamespace) : undefined;
	const statedNamespace = loadBalancer ? explicitNamespace(question) : undefined;
	if (statedNamespace && statedNamespace !== effectiveNamespace) return confirmContext;
	if (origin) {
		if (!endpointsIn(question, true).has(origin.authority)) return "Which explicit HTTPS origin URL should I audit?";
		current.delete(origin.authority);
	}
	if (loadBalancer && mentions(question, loadBalancer)) current.delete(loadBalancer);
	if (effectiveNamespace && mentions(question, effectiveNamespace)) current.delete(effectiveNamespace);
	if (current.size > 1) return chooseTarget;
	if (current.size === 1 && (!endpoint || !current.has(endpoint.authority))) return chooseTarget;
	if (loadBalancer && mentionsAlternatives(question) && !origin) return chooseLoadBalancer;

	const currentListener = !!endpoint && current.has(endpoint.authority);
	const currentBalancer = !!loadBalancer && mentions(question, loadBalancer);
	const currentNamespace = !namespace || namespace === activeNamespace || mentions(question, namespace);
	if ((!endpoint || currentListener) && (!loadBalancer || currentBalancer) && currentNamespace)
		return endpoint || loadBalancer || origin ? undefined : chooseTarget;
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
