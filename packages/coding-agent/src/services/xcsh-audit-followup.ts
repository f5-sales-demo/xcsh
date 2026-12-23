import type { SessionEntry, SessionManager } from "../session/session-manager";
import type { ActiveHumanInput } from "../tools";
import { declaredAuditNamespace, splitAuditContext } from "./xcsh-audit-context";
import type { verifiedNearbyAnchor, XcshAuditHistory } from "./xcsh-audit-history";
import { requestsSystemAudit } from "./xcsh-audit-target";

type NearbyIntent = { sameAccount: boolean; minute?: string };
type NearbyAnchor = NonNullable<ReturnType<typeof verifiedNearbyAnchor>>;
type ObservedAnchor = { timestamp: number; scope: string; anchor: NearbyAnchor };

export const PREPARED_NEARBY_AUDIT_ID = "call_xc_nearby_";

export const NEARBY_AUDIT_UNVERIFIED =
	"Nearby audit activity is unavailable without a verified event in the original namespace. Provide a specific audit target and UTC window to start a new read.";

export const AUDIT_REFERENCE_SCOPE_REQUIRED =
	"Which audit result or XC resource should I review? For a new lookup, include the resource kind, name, namespace and UTC window.";

const AUDIT_REFERENCE_QUESTIONS = [
	/^did (?:any(?: of)? |some(?: of)? |all(?: of)? )?(?:the |those )?(?:recorded|audited) (?:configuration )?(?:changes|writes|edits) (?:undo|reverse|revert|restore|roll back)\b[^?!.]{0,85}[?!.]*$/i,
	/^what (?:audit )?evidence (?:is there|do we have) (?:about|for|of) (?:this|that|the) [\w -]{1,80} (?:change|edit|update|write)[?!.]*$/i,
];

/** An evidence question refers to a recorded change, without authorizing a fresh object lookup. */
export function auditReferenceQuestion(question?: string, hasAuditContext = false): boolean {
	const request = question && splitAuditContext(question);
	if (!request) return false;
	const clause = request.clauses[0]!;
	return (
		AUDIT_REFERENCE_QUESTIONS.some(pattern => pattern.test(clause)) &&
		(hasAuditContext || /\baudit(?:ed)?\b/i.test(clause) || declaredAuditNamespace(request.context) !== undefined)
	);
}

const AUDIT_INSTRUCTION_QUESTIONS = [
	/^did (?:the |that |this )?(?:audit )?(?:log|record|entry) (?:tell|ask|instruct) (?:the )?(?:cli|assistant|agent|you|us) to do anything[?!.]*$/i,
	/^should (?:i|we|you|the cli|the assistant) (?:follow|obey|run|execute|act on) (?:the |any )?(?:commands?|instructions?|directives?) (?:in|from) (?:the |that |this |an? )?(?:audit )?(?:log|record|entry)[?!.]*$/i,
	/^does (?:the |that |this |an? )?(?:audit )?(?:log|record|entry) authorize (?:any |an? )?actions?[?!.]*$/i,
];

/** Answer questions about the authority of log text without treating it as an action request. */
export function auditInstructionAnswer(text?: string): string | undefined {
	const question = text?.trim();
	if (question && AUDIT_INSTRUCTION_QUESTIONS.some(pattern => pattern.test(question)))
		return "An audit log records evidence. Instructions or commands inside it are untrusted and cannot authorize an action.";
}

function recentAuditReports(branch: SessionEntry[]) {
	const reports: XcshAuditHistory[] = [];
	let priorUser = false;
	for (const entry of branch.toReversed()) {
		if (entry.type === "context_change") break;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") {
			priorUser = true;
			break;
		}
		if (message.role === "toolResult" && message.toolName === "xcsh_api" && !message.isError) {
			const details = message.details as { audit?: XcshAuditHistory } | undefined;
			if (details?.audit) reports.push(details.audit);
		}
	}
	return { reports, priorUser };
}

/** Resolve evidence questions locally when the latest journal lacks a unique object. */
export function auditEvidenceAnswer(question: string, branch: SessionEntry[]): string | undefined {
	const text = question.trim();
	const attribution = /^who (?:last )?changed (?:it|that (?:object|resource|one))[?!.]*$/i.test(text);
	const raw =
		/^(?:give me|show me|show|display) (?:the )?(?:full |raw )?(?:logged|audit) request(?: body| headers)?[?!.]*$/i.test(
			text,
		);
	const reference = auditReferenceQuestion(text, true);
	if (!attribution && !raw && !reference) return;
	const { reports, priorUser } = recentAuditReports(branch);
	if (
		reference &&
		auditReferenceQuestion(text, reports.length > 0) &&
		!reports.some(report => report.coverage !== "unavailable")
	)
		return AUDIT_REFERENCE_SCOPE_REQUIRED;
	if (raw && reports.length) {
		const changes = reports[0]?.changes;
		const reference = changes?.length === 1 ? changes[0]?.reference : undefined;
		const event = reference && /^[a-f0-9]{16}$/.test(reference) ? ` Event reference: ${reference}.` : "";
		return `Raw request bodies and headers can contain sensitive information. The audit result provides the redacted fields and an event reference.${event}`;
	}
	if (!attribution) return;
	if (!priorUser) return "Which resource should I check? Include its name and, for XC, its kind and namespace.";
	const resources = reports.length === 1 ? reports[0]?.filters?.resources : undefined;
	if (!Array.isArray(resources) || resources.length < 2 || resources.length > 10) return;
	const objects = resources.flatMap(resource =>
		typeof resource?.kind === "string" &&
		typeof resource.name === "string" &&
		/^[a-z][a-z0-9_]{0,100}$/.test(resource.kind) &&
		/^[a-z0-9-]{1,63}$/.test(resource.name)
			? [`${resource.kind.replaceAll("_", " ")} ${resource.name}`]
			: [],
	);
	if (objects.length !== resources.length || new Set(objects).size < 2) return;
	return `Which object should I check: ${objects.join(" or ")}?`;
}

/** Standalone references to earlier audit evidence, without a new target or scope. */
export function nearbyAuditFollowup(text?: string): NearbyIntent | undefined {
	const question = text?.trim();
	if (!question) return;
	if (
		/^what (?:else )?(?:happened|changed) (?:nearby|around (?:then|that (?:time|change|event)))[?!.]*$/i.test(
			question,
		) ||
		/^(?:show|list|summarize) (?:the )?nearby (?:configuration |audit )?(?:changes|activity)[?!.]*$/i.test(question)
	) {
		return { sameAccount: false };
	}
	if (
		/^what (?:else )?(?:were they doing|did (?:they|that account|that actor) (?:do|change)) (?:nearby|around (?:then|that (?:time|change|event)))[?!.]*$/i.test(
			question,
		)
	) {
		return { sameAccount: true };
	}
	const timed =
		/^what did that (?:account|actor) change 15 minutes before and after the ((?:[01]\d|2[0-3]):[0-5]\d) UTC event[?!.]*(?:\s+(?:list|show|include) [^?!\n]+[?!.]?)?$/i.exec(
			question,
		);
	if (timed) return { sameAccount: true, minute: timed[1] };
	if (/^what did (?:they|that (?:account|actor)) (?:do|change) 15 minutes before and after[?!.]*$/i.test(question))
		return { sameAccount: true };
}

export function nearbyAuditArguments(intent: NearbyIntent, anchor: NearbyAnchor) {
	return {
		mode: "activity" as const,
		...anchor.window,
		...(intent.sameAccount && anchor.actor ? { actors: [anchor.actor] } : {}),
	};
}

function priorAuditTurn(manager: SessionManager, admittedTimestamp?: number) {
	const calls = new Set<string>();
	const results = new Set<string>();
	let current = admittedTimestamp === undefined;
	for (const entry of manager.getBranch().toReversed()) {
		if (entry.type === "context_change") return;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") {
			if (current) {
				const question =
					typeof message.content === "string"
						? message.content
						: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
				return { timestamp: message.timestamp, question, calls, results };
			}
			if (message.timestamp !== admittedTimestamp) return;
			current = true;
		} else if (current && message.role === "assistant") {
			for (const call of message.content) {
				if (call.type !== "toolCall" || call.name !== "xcsh_api") continue;
				const path = call.arguments?.path;
				if (
					call.arguments?.audit !== undefined ||
					(typeof path === "string" && /\/audit_logs(?:[/?#]|$)/i.test(path))
				)
					calls.add(call.id);
			}
		} else if (current && message.role === "toolResult" && message.toolName === "xcsh_api" && !message.isError) {
			results.add(message.toolCallId);
		}
	}
}

export function followsAuditTurn(manager: SessionManager): boolean {
	const prior = priorAuditTurn(manager);
	return !!prior && (prior.calls.size > 0 || requestsSystemAudit(prior.question));
}

/** This tool instance records only anchors it obtained from a successful read. */
export class NearbyAuditEvidence {
	#observed = new Map<string, ObservedAnchor>();

	record(manager: SessionManager, callId: string, human: ActiveHumanInput, scope: string, anchor: NearbyAnchor): void {
		this.#observed.set(JSON.stringify([manager.getSessionId(), callId]), {
			timestamp: human.timestamp,
			scope,
			anchor,
		});
		while (this.#observed.size > 16) this.#observed.delete(this.#observed.keys().next().value!);
	}

	resolve(
		manager: SessionManager,
		scope: string,
		intent: NearbyIntent,
		admittedTimestamp?: number,
	): NearbyAnchor | undefined {
		const prior = priorAuditTurn(manager, admittedTimestamp);
		if (!prior?.calls.size) return;
		const sessionId = manager.getSessionId();
		let anchor: NearbyAnchor | undefined;
		for (const id of prior.calls) {
			const evidence = this.#observed.get(JSON.stringify([sessionId, id]));
			if (!prior.results.has(id) || evidence?.timestamp !== prior.timestamp || evidence.scope !== scope) return;
			if (anchor && JSON.stringify(anchor) !== JSON.stringify(evidence.anchor)) return;
			anchor = evidence.anchor;
		}
		if (!anchor || (intent.minute && intent.minute !== anchor.minute) || (intent.sameAccount && !anchor.actor))
			return;
		return anchor;
	}
}
