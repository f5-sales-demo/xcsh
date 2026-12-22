import type { SessionManager } from "../session/session-manager";
import type { ActiveHumanInput } from "../tools";
import type { verifiedNearbyAnchor } from "./xcsh-audit-history";

type NearbyIntent = { sameAccount: boolean; fullWindow?: true; minute?: string };
type NearbyAnchor = NonNullable<ReturnType<typeof verifiedNearbyAnchor>>;
type ObservedAnchor = { timestamp: number; scope: string; anchor: NearbyAnchor };

export const PREPARED_NEARBY_AUDIT_ID = "call_xc_nearby_";

export const NEARBY_AUDIT_UNVERIFIED =
	"Nearby audit activity is unavailable without a verified event in the original namespace. Provide a specific audit target and UTC window to start a new read.";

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
	if (timed) return { sameAccount: true, fullWindow: true, minute: timed[1] };
	if (/^what did (?:they|that (?:account|actor)) (?:do|change) 15 minutes before and after[?!.]*$/i.test(question))
		return { sameAccount: true, fullWindow: true };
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
			if (current) return { timestamp: message.timestamp, calls, results };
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
