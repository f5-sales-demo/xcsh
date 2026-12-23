import {
	declaredAuditCalendarDay,
	declaredAuditNamespace,
	declaredAuditWindow,
	defaultAuditWindow,
	splitAuditContext,
} from "./xcsh-audit-context";
import { type AuditResource, auditNamespaceError, sameAuditResource } from "./xcsh-audit-history";
import { type AuditWindow, MIN_AUDIT_WINDOW_MS, wholeUtc } from "./xcsh-audit-window";

const RESOURCE_KINDS = {
	"health check": "healthcheck",
	"health monitor": "healthcheck",
	healthcheck: "healthcheck",
	"origin pool": "origin_pool",
	"http load balancer": "http_loadbalancer",
	"tcp load balancer": "tcp_loadbalancer",
	"waf policy": "app_firewall",
	"application firewall": "app_firewall",
	"service policy": "service_policy",
} as const;

const NAME = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const quoted = (token: string) => `[\x60"']?(${token})[\x60"']?`;
const KIND = Object.keys(RESOURCE_KINDS).join("|");
const KIND_FIRST = new RegExp(`^(${KIND})\\s+(?:(?:named|called)\\s+)?${quoted(NAME)}$`, "i");
const NAME_FIRST = new RegExp(`^${quoted(NAME)}\\s+(${KIND})$`, "i");
const EXPLICIT_NAMESPACE = new RegExp(`\\s+in (?:the )?namespace (?:named )?${quoted(NAME)}$`, "i");
const UTC = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z";
const EXPLICIT_WINDOW = new RegExp(`\\s+(?:from|between)\\s+(${UTC})\\s+(?:to|through|and)\\s+(${UTC})$`);
const LATEST =
	/^(?:(?:who|which (?:account|user)) (?:last |most recently )?(?:successfully )?(?:updated|changed|edited|modified|replaced)|who made the (?:latest|last)(?: successful)? (?:configuration )?change to)\s+/i;
const HISTORY =
	/^(?:(?:show|list|read|check) (?:me )?(?:the )?(?:(?:configuration )?audit history|(?:recorded|configuration) (?:changes|writes)) (?:for|of|on|to)|what (?:configuration )?changed (?:on|in|to))\s+/i;
const OBJECT_HISTORY_DAY =
	/^(?:show|list|read|check) (?:me )?(?:the )?(.+?) (?:configuration )?audit history for (.+)$/i;
const HISTORY_ON_DAY =
	/^(?:show|list|read|check) (?:me )?(?:the )?(?:configuration )?audit history (?:for|of) (?:the )?(.+?) on (.+)$/i;
const MATCHING_WRITES =
	/^(?:did (?:the query|it) find any matching (?:writes|changes|records)|were any matching (?:writes|changes|records) found)[?!.]*$/i;
const GENERIC_BALANCER = new RegExp(
	`^(?:load balancer (?:named )?${quoted(NAME)}|${quoted(NAME)} load balancer)$`,
	"i",
);

export const NAMED_AUDIT_CLARIFICATION =
	"Which exact XC object should I audit? Give its kind and name, such as HTTP or TCP load balancer, and namespace.";

export type NamedAuditTarget = {
	mode: "history" | "latest";
	resource: AuditResource;
	namespace?: string;
	window?: AuditWindow;
	calendarDay?: true;
};
type AuditSubject = Omit<NamedAuditTarget, "resource"> & { text: string; context: string[] };

const DECLARED_OBJECT = new RegExp("^the ([a-z][a-z0-9 -]{0,100}) is (?:named )?" + quoted(NAME) + "[.]?$", "i");
const DECLARED_KINDS: Readonly<Record<string, string>> = {
	...RESOURCE_KINDS,
	monitor: "healthcheck",
	pool: "origin_pool",
};
const DECLARED_ALIASES = Object.keys(DECLARED_KINDS).sort((a, b) => b.length - a.length);

function declaredObjects(context: string[], text: string): AuditResource[] {
	const reference = text.replace(/^[\x60"']|[\x60"']$/g, "").toLowerCase();
	const candidates = new Map<string, AuditResource>();
	for (const sentence of context) {
		const match = DECLARED_OBJECT.exec(sentence);
		if (!match) continue;
		const description = match[1]!.toLowerCase();
		const name = match[2]!;
		const alias = DECLARED_ALIASES.find(
			candidate => description === candidate || description.endsWith(" " + candidate),
		);
		if (reference !== description && reference !== name && reference !== alias) continue;
		const kind = alias ? DECLARED_KINDS[alias] : undefined;
		if (kind) candidates.set(kind + ":" + name, { kind, name });
	}
	return [...candidates.values()];
}

function calendarAuditSubject(question: string) {
	const pair = splitAuditContext(question, 2);
	const request = pair && MATCHING_WRITES.test(pair.clauses[1]!) ? pair : splitAuditContext(question);
	if (!request) return;
	const clause = request.clauses[0]!.replace(/[?!.]+$/, "");
	const match = OBJECT_HISTORY_DAY.exec(clause) ?? HISTORY_ON_DAY.exec(clause);
	if (!match) return;
	const window = declaredAuditCalendarDay(match[2]!, request.context);
	if (!window) return;
	const scope = EXPLICIT_NAMESPACE.exec(match[1]!);
	const namespace = scope?.[1]?.toLowerCase() ?? declaredAuditNamespace(request.context);
	const text = scope ? match[1]!.slice(0, scope.index) : match[1]!;
	return { text, mode: "history" as const, namespace, window, context: request.context, calendarDay: true as const };
}

function auditSubject(question?: string): AuditSubject | undefined {
	const calendar = question && calendarAuditSubject(question);
	if (calendar) return calendar;
	const request = question && splitAuditContext(question);
	if (!request) return;
	const { context, clauses } = request;
	let text = clauses[0]!
		.trim()
		.replace(/[?!.]+$/, "")
		.replace(/^please\s+/i, "");
	const latest = LATEST.exec(text);
	const prefix = latest ?? HISTORY.exec(text);
	if (!prefix) return;
	text = text.slice(prefix[0].length).replace(/^the\s+/i, "");
	let window: AuditWindow | undefined;
	const time = EXPLICIT_WINDOW.exec(text);
	const label = /\s+during (?:the )?([a-z][a-z -]{0,30})$/i.exec(text);
	if (time) {
		window = { startTime: time[1]!, endTime: time[2]! };
		text = text.slice(0, time.index);
	} else if (label) {
		window = declaredAuditWindow(context, label[1]!);
		if (!window) return;
		text = text.slice(0, label.index);
	} else {
		window = defaultAuditWindow(context);
	}
	const scope = EXPLICIT_NAMESPACE.exec(text);
	const namespace = scope?.[1]?.toLowerCase() ?? declaredAuditNamespace(context);
	if (scope) text = text.slice(0, scope.index);
	return { text, mode: latest ? ("latest" as const) : ("history" as const), namespace, window, context };
}

/** Read standalone audit requests with an explicit type and object name. */
export function namedAuditTarget(question?: string): NamedAuditTarget | undefined {
	const subject = auditSubject(question);
	if (!subject) return;
	const { text, mode, namespace, window, context, calendarDay } = subject;
	const first = KIND_FIRST.exec(text);
	const last = NAME_FIRST.exec(text);
	const kind = (first?.[1] ?? last?.[2])?.toLowerCase() as keyof typeof RESOURCE_KINDS | undefined;
	const name = first?.[2] ?? last?.[1];
	const inferred = kind && name ? [{ kind: RESOURCE_KINDS[kind], name }] : declaredObjects(context, text);
	if (inferred.length !== 1) return;
	return { mode, resource: inferred[0]!, namespace, window, ...(calendarDay && { calendarDay }) };
}

export function requestsSystemAudit(question?: string): boolean {
	const subject = auditSubject(question);
	return !!subject && (subject.namespace === "system" || /^system-scoped\b/i.test(subject.text));
}

export function ambiguousNamedAuditTarget(question?: string): boolean {
	const subject = auditSubject(question);
	if (!subject) return false;
	if (GENERIC_BALANCER.test(subject.text) || declaredObjects(subject.context, subject.text).length > 1) return true;
	return (
		subject.mode === "latest" &&
		subject.text.split(/\s+or\s+/i).filter(part => {
			const object = part.replace(/^the\s+/i, "");
			return KIND_FIRST.test(object) || NAME_FIRST.test(object) || GENERIC_BALANCER.test(object);
		}).length > 1
	);
}

export function namedAuditArguments(target: NamedAuditTarget, activeNamespace?: string) {
	const namespace = target.namespace ?? activeNamespace;
	const window = target.window;
	if (
		!namespace ||
		auditNamespaceError(namespace) ||
		!window ||
		!wholeUtc(window.startTime) ||
		!wholeUtc(window.endTime) ||
		Date.parse(window.endTime) - Date.parse(window.startTime) < MIN_AUDIT_WINDOW_MS
	) {
		return;
	}
	return { ...window, ...target.resource, namespace, mode: target.mode };
}

type AuditSelector = Partial<AuditResource & AuditWindow> & {
	namespace: string;
	mode?: string;
	resources?: AuditResource[];
	continue?: boolean;
};

/** Keep a model-issued or prepared read in the user's explicit object scope. */
export function namedAuditMismatch(target: NamedAuditTarget, audit: AuditSelector, activeNamespace?: string): boolean {
	const namespace = target.namespace ?? activeNamespace;
	if (!namespace || audit.namespace !== namespace || audit.continue) return true;
	if (target.calendarDay && audit.mode !== undefined && audit.mode !== "history") return true;
	if (target.window && (audit.startTime !== target.window.startTime || audit.endTime !== target.window.endTime))
		return true;
	if (audit.mode === "activity")
		return audit.resources?.length !== 1 || !sameAuditResource(target.resource, audit.resources[0]!);
	return (
		audit.mode === "recordsByUser" ||
		!audit.kind ||
		!audit.name ||
		!sameAuditResource(target.resource, { kind: audit.kind, name: audit.name })
	);
}
