/** Read-only access to the F5 XC AI Assistant for one xcsh session. */

import { createHash } from "node:crypto";
import {
	type AIAssistantAdmission,
	type AIAssistantFamily,
	admitAIAssistantQuestion,
	conflictingAIAssistantScope,
} from "./ai-assistant-admission";
import type { AIAssistantOperationReference } from "./ai-assistant-operations";

export const AI_ASSISTANT_QUERY_BYTES = 2048;
export const AI_ASSISTANT_TRANSCRIPT_TYPE = "f5-xc-ai-assistant";
const MAX_PRIOR_ANSWER_CHARS = 1200;
const SECRET_KEY = /(?:token|secret|password|authorization|cookie|api[_-]?key|credential|signature)/i;
const FORMS = [
	"generic_response",
	"gen_dashboard_filter",
	"explain_log",
	"widget_response",
	"site_analysis_response",
	"list_response",
];
const ANSWER_FIELDS = new Set(["summary", "explanation", "message", "description", "text", "answer"]);
export type AIAssistantQuestion = Extract<AIAssistantAdmission, { kind: "ask" }>;

export interface AIAssistantContextStatus {
	activeContextName: string | null;
	activeContextSource?: string;
	activeContextUrl: string | null;
	activeContextTenant: string | null;
	activeContextNamespace: string | null;
	activationGeneration?: number;
	contextRevision?: number;
}

export interface AIAssistantContext {
	getStatus(): AIAssistantContextStatus;
	getActiveApiClient(): {
		postJsonOnce(
			path: string,
			body: unknown,
			signal?: AbortSignal,
		): Promise<{ status: number; body: unknown; invalidBody?: boolean }>;
	} | null;
}

export interface AIAssistantResult {
	answer: string;
	queryId?: string;
	followUps: string[];
	links: string[];
	suggestedActions: string[];
	isError: boolean;
	status: number;
	contextName: string;
	namespace: string;
	priorExchangeIncluded: boolean;
	responseForm?: string;
}

export interface AIAssistantWireTrace {
	method: "GET" | "POST";
	path: string;
	queryBytes?: number;
	queryHash?: string;
	status?: number;
	responseForm?: string;
	namespaceHash?: string;
	window?: { start: string; end: string; limit: number };
}

export function assistantEvidenceHash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function cleanString(value: string): string {
	return value
		.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
		.replace(/\b(?:APIToken|Bearer)\s+[^\s<"']+/gi, "[redacted credential]")
		.replace(
			/\b(?:password|token|secret|api[_ -]?key|authorization|cookie|credential)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s<&,;]+)/gi,
			"[redacted credential]",
		)
		.replace(/([?&](?:token|secret|password|api[_-]?key|credential)=)[^&#\s<"']+/gi, "$1[redacted]");
}

function plainText(value: string): string {
	const decoded = value
		.replace(
			/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp|ldquo|rdquo|lsquo|rsquo|ndash|mdash);/gi,
			(_, entity: string) => {
				const named: Record<string, string> = {
					amp: "&",
					lt: "<",
					gt: ">",
					quot: '"',
					apos: "'",
					nbsp: " ",
					ldquo: '"',
					rdquo: '"',
					lsquo: "'",
					rsquo: "'",
					ndash: "–",
					mdash: "—",
				};
				if (entity[0] === "#") {
					const number =
						entity[1]?.toLowerCase() === "x"
							? Number.parseInt(entity.slice(2), 16)
							: Number.parseInt(entity.slice(1), 10);
					return Number.isFinite(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : "";
				}
				return named[entity.toLowerCase()] ?? "";
			},
		)
		.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
		.replace(/<\s*br\s*\/?\s*>/gi, "\n")
		.replace(/<\/li>/gi, "\n")
		.replace(/<\/(?:p|div|h[1-6]|ul|ol)>/gi, "\n\n")
		.replace(/<li\b[^>]*>/gi, "• ")
		.replace(/<[^<>]+>/g, "")
		.replace(/!?\[([^\]]*)\]\([^\n]*?\)/g, "$1")
		.replace(/\b(?:https?:\/\/|javascript:|data:)\S+/gi, "")
		.replace(/(`+|\*{1,3}|~{2})([^\n]+?)\1/g, "$2")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return cleanString(decoded);
}

const HELP_OVERVIEW =
	/^[ \t]*the (?:f5 xc )?ai assistant provides a variety of tools for analyzing traffic logs\b[^\n]*/im;
const HELP_ITEM =
	/^(?:[•*-]\s*)?(?:explaining security events|explaining request logs|filtering security events using natural language queries|security events summary for a specific load balancer|explain incident)\.?$/i;
const HELP_SECTIONS = [
	{
		section:
			/^(?:explain security events?(?:$|\s+for an in-depth explanation)|for an in-depth explanation of a security event\b)/i,
		topic: /\bsecurity events?\b/i,
	},
	{
		section: /^(?:explain request logs?(?:$|\s+to understand)|to understand a request log\b)/i,
		topic: /\brequest logs?\b/i,
	},
	{
		section: /^(?:security events filtering(?:$|\s+users can simplify)|users can simplify filtering\b)/i,
		topic: /\bfilter(?:s|ing)?\b/i,
	},
];

function relevantAnswer(text: string, guidanceQuestion?: string): string {
	if (!HELP_OVERVIEW.test(text)) return text;
	return text
		.replace(HELP_OVERVIEW, "")
		.split(/\n{2,}/)
		.map(section =>
			section
				.split("\n")
				.filter(line => !HELP_ITEM.test(line.trim()))
				.join("\n")
				.trim(),
		)
		.filter(section => {
			if (!section) return false;
			const help = HELP_SECTIONS.find(item => item.section.test(section));
			return !help || (guidanceQuestion !== undefined && help.topic.test(guidanceQuestion));
		})
		.join("\n\n");
}

function strings(value: unknown, keys: ReadonlySet<string>): string[] {
	const output: string[] = [];
	const pending: Array<[string, unknown]> = [["", value]];
	while (pending.length) {
		const [key, item] = pending.pop()!;
		if (
			SECRET_KEY.test(key) ||
			/^(?:actions|suggested_actions|links|error|follow_up_queries|help(?:_text|_html)?|capabilities)$/i.test(key)
		)
			continue;
		if (keys.has(key) && typeof item === "string") {
			output.push(item);
		} else if (Array.isArray(item)) {
			for (let index = item.length - 1; index >= 0; index--) pending.push(["", item[index]]);
		} else {
			const object = record(item);
			if (object) {
				for (const entry of Object.entries(object).reverse()) pending.push(entry);
			}
		}
	}
	return output;
}

function normalizedFields(items: string[], limit: number, chars: number): string[] {
	return [...new Set(items.map(item => [...plainText(item)].slice(0, chars).join("")).filter(Boolean))].slice(
		0,
		limit,
	);
}

function safeLinks(items: string[], origin: string): string[] {
	const output = new Set<string>();
	for (const item of items) {
		if (item.length > 2048 || /[\x00-\x20\x7f\\]/.test(item) || !/^(?:https:\/\/|\/(?!\/))/i.test(item)) continue;
		try {
			const url = new URL(item.replaceAll("&amp;", "&"), origin);
			if (
				url.protocol !== "https:" ||
				url.username ||
				url.password ||
				[...url.searchParams.keys()].some(key => SECRET_KEY.test(key))
			)
				continue;
			if (/\b(?:token|secret|password|credential|api[_-]?key)\b/i.test(decodeURIComponent(url.hash))) continue;
			output.add(url.href);
			if (output.size === 12) break;
		} catch {
			// Ignore malformed links.
		}
	}
	return [...output];
}

function normalizeResponse(
	body: unknown,
	status: number,
	scope: AIAssistantContextStatus,
	priorExchangeIncluded: boolean,
	guidanceQuestion?: string,
): AIAssistantResult {
	const envelope = record(body);
	const forms = FORMS.filter(form => envelope && Object.hasOwn(envelope, form));
	const responseForm = forms.length === 1 ? forms[0] : undefined;
	const value = responseForm ? record(envelope?.[responseForm]) : null;
	const sourceFields = strings(value, ANSWER_FIELDS);
	const answer = relevantAnswer(
		[...new Set(sourceFields.map(plainText).filter(Boolean))].join("\n\n"),
		guidanceQuestion,
	);
	const failed = [envelope, value].some(
		object => object?.is_error === true || (object?.error != null && object.error !== false && object.error !== ""),
	);
	const isError =
		failed ||
		!answer ||
		/^(?:sorry\b|unfortunately\b|this query cannot be answered\b|invalid site name\b|this query is ambiguous and cannot be processed\b)/i.test(
			answer,
		);
	const actions = value?.actions ?? value?.suggested_actions;
	const followUps = Array.isArray(envelope?.follow_up_queries)
		? envelope.follow_up_queries.slice(0, 24).flatMap(item => {
				const text = typeof item === "string" ? item : (record(item)?.query ?? record(item)?.text);
				return typeof text === "string" ? [text] : [];
			})
		: [];
	const candidates = [
		...strings(value, new Set(["url", "href", "link"])),
		...strings(value?.links, new Set(["url", "href", "link"])),
		...sourceFields.flatMap(text =>
			[...text.matchAll(/href=["']([^"']+)["']|https:\/\/[^\s<>"']+/gi)].map(match =>
				(match[1] ?? match[0]).replace(/[),.;]+$/, ""),
			),
		),
	];
	const id = envelope?.query_id;
	return {
		answer:
			answer ||
			(responseForm
				? "The F5 XC AI Assistant returned no readable answer."
				: "The F5 XC AI Assistant returned an unsupported response."),
		queryId: typeof id === "string" && /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(id) ? id : undefined,
		followUps: isError ? [] : normalizedFields(followUps, 10, 300),
		links: isError ? [] : safeLinks(candidates, scope.activeContextUrl!),
		suggestedActions: isError
			? []
			: normalizedFields(strings(actions, new Set(["title", "text", "description"])), 10, 300),
		isError,
		status,
		contextName: scope.activeContextName!,
		namespace: scope.activeContextNamespace!,
		priorExchangeIncluded,
		responseForm,
	};
}

export function aiAssistantScopeKey(status: AIAssistantContextStatus): string {
	if (
		!status.activeContextName ||
		!status.activeContextUrl ||
		!status.activeContextTenant ||
		!status.activeContextNamespace ||
		!/^https:\/\//.test(status.activeContextUrl) ||
		!/^[a-z]([-a-z0-9]*[a-z0-9])?$/.test(status.activeContextNamespace)
	) {
		throw new Error("Select an active context with a valid tenant and namespace before using the AI Assistant.");
	}
	return JSON.stringify([
		status.activeContextName,
		status.activeContextSource,
		status.activeContextUrl,
		status.activeContextTenant,
		status.activeContextNamespace,
		status.activationGeneration,
		status.contextRevision,
	]);
}

export function matchesAIAssistantScope(context: AIAssistantContext, expected: string): boolean {
	try {
		return aiAssistantScopeKey(context.getStatus()) === expected;
	} catch {
		return false;
	}
}

export class AIAssistantConversation {
	#scope: string | null = null;
	#revision = 0;
	#pending = false;
	#prior: { question: string; answer: string; family: AIAssistantFamily } | null = null;
	#lastResult: AIAssistantResult | null = null;
	#used = new WeakSet<AIAssistantQuestion>();
	operationReference?: AIAssistantOperationReference;

	get canFollowUp(): boolean {
		return this.#prior !== null || this.operationReference?.event !== undefined;
	}

	get lastResult(): AIAssistantResult | null {
		return this.#lastResult;
	}

	endCarryover(): void {
		this.#prior = null;
		this.operationReference = undefined;
		this.#revision++;
	}

	reset(): void {
		this.#scope = null;
		this.endCarryover();
		this.#lastResult = null;
	}

	syncContext(status: AIAssistantContextStatus): void {
		let scope: string;
		try {
			scope = aiAssistantScopeKey(status);
		} catch {
			this.reset();
			return;
		}
		if (this.#scope !== scope) {
			this.reset();
			this.#scope = scope;
		}
	}

	async ask(
		context: AIAssistantContext,
		input: string | AIAssistantQuestion,
		signal?: AbortSignal,
		trace?: AIAssistantWireTrace[],
	): Promise<AIAssistantResult> {
		if (this.#pending) throw new Error("An F5 XC AI Assistant request is already running.");
		const admitted = typeof input === "string" ? admitAIAssistantQuestion(input, { explicit: true }) : input;
		if (admitted.kind !== "ask") {
			this.endCarryover();
			throw new Error(
				admitted.kind === "clarify"
					? admitted.message
					: "Enter an F5 XC AI Assistant question in the active session.",
			);
		}
		if (this.#used.has(admitted)) throw new Error("The active human turn already used its AI Assistant request.");
		this.#used.add(admitted);
		const initial = context.getStatus();
		this.syncContext(initial);
		const scope = aiAssistantScopeKey(initial);
		const prior = this.#prior;
		this.endCarryover();
		this.#lastResult = null;
		const revision = this.#revision;
		const { question, referenceFamily } = admitted;
		const scopeError = conflictingAIAssistantScope(
			question,
			initial.activeContextTenant!,
			initial.activeContextNamespace!,
		);
		if (scopeError) throw new Error(scopeError);
		let submitted = question;
		let family = admitted.family;
		const priorExchangeIncluded = family === "follow-up";
		if (family === "follow-up") {
			if (!prior || (referenceFamily && prior.family !== referenceFamily))
				throw new Error("Which request, site, filter, or guidance topic does this follow-up refer to?");
			submitted = `Previous question: ${prior.question}\nPrevious answer excerpt: ${prior.answer}\nCurrent question: ${question}`;
			family = prior.family;
		}
		const queryBytes = new TextEncoder().encode(submitted).length;
		if (queryBytes > AI_ASSISTANT_QUERY_BYTES) {
			throw new Error(
				priorExchangeIncluded
					? `The follow-up exceeds xcsh's ${AI_ASSISTANT_QUERY_BYTES}-byte query limit. Please restate it as a shorter standalone question.`
					: `The question exceeds xcsh's ${AI_ASSISTANT_QUERY_BYTES}-byte query limit. Please shorten it.`,
			);
		}
		const client = context.getActiveApiClient();
		if (!client) throw new Error("Select a context with an API credential before asking the AI Assistant.");
		if (!matchesAIAssistantScope(context, scope))
			throw new Error("Active context changed. Ask again in the current context.");
		if (signal?.aborted) throw new Error("AI Assistant request cancelled before sending.");
		const namespace = initial.activeContextNamespace!;
		const path = `/api/gen-ai/namespaces/${encodeURIComponent(namespace)}/query`;
		const wire: AIAssistantWireTrace | undefined = trace && {
			method: "POST",
			path: "/api/gen-ai/namespaces/{namespace}/query",
			queryBytes,
			queryHash: assistantEvidenceHash(submitted),
			namespaceHash: assistantEvidenceHash(namespace),
		};
		if (wire) trace?.push(wire);
		this.#pending = true;
		try {
			const response = await client
				.postJsonOnce(path, { current_query: submitted, namespace }, signal)
				.catch(error => {
					if (signal?.aborted) throw new Error("AI Assistant request cancelled. Its outcome is unknown.");
					if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))
						throw new Error(
							"AI Assistant request timed out. Its outcome is unknown. Check the active context before trying again.",
						);
					throw new Error(
						"AI Assistant transport failed. Its outcome is unknown. Check the active context before trying again.",
					);
				});
			if (wire) wire.status = response.status;
			if (signal?.aborted) throw new Error("AI Assistant request cancelled. Its outcome is unknown.");
			if (revision !== this.#revision || !matchesAIAssistantScope(context, scope)) {
				this.syncContext(context.getStatus());
				throw new Error("The AI Assistant conversation or context changed. Ask again in the current context.");
			}
			if (response.status < 200 || response.status >= 300) {
				const recovery =
					response.status === 429
						? "Wait before trying again."
						: response.status === 401 || response.status === 403
							? "Check the active context and its permissions."
							: "Check the active context before trying again.";
				throw new Error(`AI Assistant request failed (HTTP ${response.status}). ${recovery}`);
			}
			if (response.invalidBody)
				throw new Error(
					"The AI Assistant response was malformed or exceeded the response size limit. Try a narrower question.",
				);
			const result = normalizeResponse(
				response.body,
				response.status,
				initial,
				priorExchangeIncluded,
				family === "guidance" ? question : undefined,
			);
			if (wire) wire.responseForm = result.responseForm;
			this.#lastResult = result;
			if (!result.isError)
				this.#prior = { question, answer: result.answer.slice(0, MAX_PRIOR_ANSWER_CHARS), family };
			return result;
		} finally {
			this.#pending = false;
		}
	}
}

const conversations = new WeakMap<object, { sessionId?: string; conversation: AIAssistantConversation }>();

/** The SessionManager is the shared owner used by the slash command and tool. */
export function getAIAssistantConversation(owner: object): AIAssistantConversation {
	const sessionId = (owner as { getSessionId?: () => string }).getSessionId?.();
	let entry = conversations.get(owner);
	if (!entry) {
		entry = { sessionId, conversation: new AIAssistantConversation() };
		conversations.set(owner, entry);
	} else if (entry.sessionId !== sessionId) {
		entry.conversation.reset();
		entry.sessionId = sessionId;
	}
	return entry.conversation;
}

export function formatAIAssistantResult(result: AIAssistantResult, expanded = false): string {
	const lines = [result.answer];
	if (result.isError) lines.push("Check the active context and try a more specific question.");
	lines.push(`Source: F5 XC AI Assistant${result.queryId ? ` · Query ID: ${result.queryId}` : ""}`);
	if (expanded) {
		lines.push(`Response form: ${result.responseForm ?? "unrecognized"} · HTTP ${result.status}`);
		lines.push(
			`Conversation context: ${result.priorExchangeIncluded ? "one prior exchange" : "current question only"}`,
		);
	}
	if (result.links.length) lines.push(`Links:\n${result.links.map(link => `- ${link}`).join("\n")}`);
	if (result.followUps.length)
		lines.push(`Suggested follow-ups:\n${result.followUps.map(question => `- ${question}`).join("\n")}`);
	if (result.suggestedActions.length)
		lines.push(
			`Suggested actions (information only):\n${result.suggestedActions.map(action => `- ${action}`).join("\n")}`,
		);
	return lines.join("\n\n");
}
