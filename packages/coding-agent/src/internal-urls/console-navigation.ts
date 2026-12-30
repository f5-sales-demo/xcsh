import type { ConsoleReleaseDocuments } from "./console-catalog-types";
import { normalizeConsoleTerm } from "./console-link-types";
import { type ConsoleContext, type ConsoleLookup, type ConsoleQuery, lookupConsole } from "./console-links";
import { consoleQuestion } from "./console-question";
import { canonicalizeResource } from "./console-resolve";

export type ConsoleNavigation = Pick<ConsoleQuery, "query" | "workspace" | "namespace">;
export type ConsoleNavigationLookup = ConsoleLookup & { navigation?: ConsoleNavigation };

const lead =
	/^(?:(?:please|also|now|(?:can|could|would) you)\s+)*(?:where (?:do|can|should) (?:i|we) (?:click(?: to (?:find|see|open|set up|configure))?|find|see|look for|go (?:for|to (?:find|configure)))|where (?:is|are)|where['’]s|how (?:do|can) (?:i|we) (?:get to|navigate to|find)|(?:show me|point me to|tell me) where (?:i|we) (?:can|should) (?:find|see|look for)|which (?:menu|section|tab) (?:has|contains|do i (?:use|click) for))\s+/i;
const consoleScope = /\s+(?:in|on) (?:the )?(?:(?:f5 distributed cloud|f5 xc|xc) )?console$/i;
const followup = /^(?:and(?: what about)?|what about|how about)\s+(.+)$/i;
const followupLink =
	/^(?:(?:(?:can|could) (?:i get|you (?:give|send|show) me)|give me|show me) )?(?:the )?(?:console )?link(?: for (?:that|it|this))?$/i;
const subjectNames = new Map<string, readonly string[]>([
	["rate limiting", ["rate-limiter-policy", "rate-limiter"]],
	["rate limit", ["rate-limiter-policy", "rate-limiter"]],
	["rate limits", ["rate-limiter-policy", "rate-limiter"]],
]);

type Destination = {
	label: string;
	resource?: string;
	workspace?: string;
	route?: string;
};

const documents = (require("./console-release-documents.generated.json") as ConsoleReleaseDocuments).resources;

function exactCatalogMatches(query: string) {
	const key = normalizeConsoleTerm(query);
	return lookupConsole(undefined, { action: "search", query }).matches.filter(
		match => normalizeConsoleTerm(match.label) === key || normalizeConsoleTerm(match.id) === key,
	);
}

function destinationTopic(query: string): Destination[] {
	const key = normalizeConsoleTerm(query);
	const resource = canonicalizeResource(query, { resources: documents });
	const matches = subjectNames.get(key) ?? (resource ? [resource] : []);
	if (matches.length) return matches.map(resource => ({ resource, label: documents[resource]!.label ?? resource }));
	const exact = exactCatalogMatches(query);
	const doc = exact.find(match => match.category === "resource" && Object.hasOwn(documents, match.id));
	if (doc) return [{ resource: doc.id, label: doc.label }];
	return exact.flatMap(match =>
		match.destination
			? [{ label: match.label, workspace: match.workspace ?? undefined, route: match.destination }]
			: [],
	);
}

function destinations(query: string): Destination[] {
	const whole = destinationTopic(query);
	if (whole.length) return whole;
	const subjects = query.split(/\s+and\s+/i);
	if (subjects.length < 2 || subjects.length > 4) return [];
	const results = subjects.map(destinationTopic);
	return results.every(result => result.length) ? results.flat() : [];
}

function findWorkspace(text: string) {
	return exactCatalogMatches(text.replace(/\s+workspace$/i, "")).find(match => match.category === "workspace");
}

export function consoleNavigationQuestion(question: string, prior?: ConsoleNavigation): ConsoleNavigation | undefined {
	if (question.length > 800 || /[\r\n]/.test(question)) return;
	const text = question
		.trim()
		.replace(/[,?.!]+$/, "")
		.replace(/^please\s+/i, "");
	if (prior && followupLink.test(text)) return prior;
	const continuation = prior && followup.exec(text);
	const start = lead.exec(text);
	if (!start && !continuation) return;
	const requested = (continuation?.[1] ?? text.slice(start![0].length)).replace(consoleScope, "");
	const scope = /^in\s+(.+)$/i.exec(requested);
	if (prior && scope) {
		const qualifier = scope[1]!.replace(/\s+(?:instead|this time)$/i, "");
		const workspace = findWorkspace(qualifier)?.id;
		if (workspace) return { ...prior, workspace };
		const namespace = /^namespace ([a-z][a-z0-9-]{0,62})$/.exec(qualifier)?.[1];
		if (namespace) return { ...prior, namespace };
	}
	const subject = requested.replace(/^(?:(?:about|for|the)\s+)+/i, "");
	const catalog = consoleQuestion(`Console link for ${subject}`);
	if (!catalog || !("query" in catalog)) return;
	const { query, namespace, workspace: explicitWorkspace, name, objectNamespace } = catalog.query;
	if (name || objectNamespace) return;
	const suffix = /^(.+?)\s+in\s+(.+)$/i.exec(query);
	const namedWorkspace = suffix && findWorkspace(suffix[2]!)?.id;
	const topic = namedWorkspace ? suffix![1]! : query;
	if (!destinations(topic).length) return;
	return {
		query: topic,
		...(namespace && { namespace }),
		...((explicitWorkspace || namedWorkspace || (continuation && prior?.workspace)) && {
			workspace: explicitWorkspace || namedWorkspace || prior?.workspace,
		}),
	};
}

export function lookupConsoleNavigation(
	context: ConsoleContext | undefined,
	navigation: ConsoleNavigation,
): ConsoleNavigationLookup {
	const { query, namespace, workspace } = navigation;
	const links: ConsoleLookup["links"] = [];
	const matches: ConsoleLookup["matches"] = [];
	const guidance = [];
	for (const destination of destinations(query)) {
		const resource = destination.resource ? documents[destination.resource] : undefined;
		const menu = resource?.console?.menu_path;
		const canonicalWorkspace = resource?.console?.route_pattern?.match(/\/workspaces\/([^/]+)/)?.[1];
		const scope = workspace ?? canonicalWorkspace ?? destination.workspace;
		const workspaceEntry = scope ? findWorkspace(scope) : undefined;
		const sameWorkspace = !workspace || (!!canonicalWorkspace && workspaceEntry?.id === canonicalWorkspace);
		const workspaceLabel = workspaceEntry?.label ?? scope;
		const lookup = lookupConsole(context, {
			action: "link",
			query: destination.route ?? resource?.api?.kind ?? destination.label,
			namespace,
			workspace: scope,
		});
		links.push(...lookup.links.filter(link => !links.some(prior => prior.routeId === link.routeId)));
		matches.push(...lookup.matches);
		const doc = destination.resource
			? `[${destination.label}](xcsh://console/${destination.resource})`
			: destination.label;
		if (menu?.length && sameWorkspace) {
			const path = [menu[0] === workspaceLabel ? undefined : workspaceLabel, ...menu].filter(Boolean);
			guidance.push(`- ${path.join(" › ")} · ${doc}`);
		} else if (lookup.links.length || lookup.matches.length) {
			guidance.push(`- ${doc}${workspaceLabel ? ` in ${workspaceLabel}` : ""}`);
		}
	}
	return {
		message: guidance.length
			? ["Use these Console destinations", ...guidance].join("\n")
			: "No verified Console destination for that subject and scope. Give the exact page or workspace name.",
		links,
		matches,
		...(guidance.length && { navigation }),
	};
}
