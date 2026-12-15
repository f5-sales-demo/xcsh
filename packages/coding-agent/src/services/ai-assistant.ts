/** Read-only access to the F5 XC AI Assistant for one xcsh session. */

const MAX_QUESTION_BYTES = 16 * 1024;
const MAX_PRIOR_ANSWER_CHARS = 1200;
const SECRET_KEY = /(?:token|secret|password|authorization|cookie|api[_-]?key|credential)/i;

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
		postJsonOnce(path: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; body: unknown }>;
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
	detail: unknown;
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function cleanString(value: string): string {
	return value
		.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, "")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
		.replace(/\b(?:APIToken|Bearer)\s+[^\s<"']+/gi, "[redacted credential]")
		.replace(/([?&](?:token|secret|password|api[_-]?key|credential)=)[^&#\s<"']+/gi, "$1[redacted]");
}

export function redactAIAssistantDetail(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redactAIAssistantDetail);
	if (typeof value === "string") return cleanString(value);
	const object = record(value);
	if (!object) return value;
	return Object.fromEntries(
		Object.entries(object).map(([key, item]) => [
			key,
			SECRET_KEY.test(key) ? "[redacted]" : redactAIAssistantDetail(item),
		]),
	);
}

function plainText(value: string): string {
	return cleanString(value)
		.replace(/<\s*br\s*\/?\s*>/gi, "\n")
		.replace(/<\/(?:p|li|div|h[1-6]|ul|ol)>/gi, "\n")
		.replace(/<li\b[^>]*>/gi, "• ")
		.replace(/<[^>]+>/g, "")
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
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function stringsByKey(value: unknown, keys: ReadonlySet<string>, output: string[] = []): string[] {
	if (Array.isArray(value)) {
		for (const item of value) stringsByKey(item, keys, output);
		return output;
	}
	const object = record(value);
	if (!object) return output;
	for (const [key, item] of Object.entries(object)) {
		if (SECRET_KEY.test(key)) continue;
		if (keys.has(key) && typeof item === "string" && item.trim()) output.push(item);
		else stringsByKey(item, keys, output);
	}
	return output;
}

function linksFrom(value: unknown): string[] {
	const urls = stringsByKey(value, new Set(["url", "href", "link"]));
	for (const text of stringsByKey(value, new Set(["summary", "text", "description"]))) {
		for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/g)) urls.push(match[0]);
		for (const match of text.matchAll(/href=["']([^"']+)["']/g)) urls.push(match[1]!);
	}
	return [...new Set(urls.map(value => cleanString(value).replace(/[),.;]+$/, "")))]
		.filter(value => /^(?:https?:\/\/|\/)/.test(value))
		.slice(0, 12);
}

function followUpsFrom(value: unknown): string[] {
	const items = record(value)?.follow_up_queries;
	if (!Array.isArray(items)) return [];
	return items
		.flatMap(item => {
			const candidate = typeof item === "string" ? item : (record(item)?.query ?? record(item)?.text);
			return typeof candidate === "string" && candidate.trim() ? [plainText(candidate)] : [];
		})
		.slice(0, 10);
}

function semanticError(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(semanticError);
	const object = record(value);
	if (!object) return false;
	if (object.is_error === true || (object.error !== null && object.error !== undefined && object.error !== ""))
		return true;
	if (
		typeof object.summary === "string" &&
		/^(?:sorry\b|unfortunately\b|this query cannot be answered\b|invalid site name\b)/i.test(
			plainText(object.summary),
		)
	)
		return true;
	return Object.values(object).some(semanticError);
}

// Keep delegation wording out of the platform query even when a coding model passes it through.
const ASSISTANT_DELEGATION =
	/^(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?ask\s+(?:the\s+)?(?:f5\s+(?:xc|distributed cloud)\s+)?ai\s+assistant(?:\s+(?:to|about))?\s*[:,-]?\s*/i;
const TOOL_DELEGATION =
	/^(?:please\s+)?use\s+xcsh_ai_assistant\s+to\s+answer(?:\s+this\s+(?:f5\s+xc\s+)?question)?\s*[:,-]?\s*/i;

function humanQuestion(input: string): string {
	const trimmed = input.trim();
	const prefix = trimmed.match(ASSISTANT_DELEGATION) ?? trimmed.match(TOOL_DELEGATION);
	return prefix ? trimmed.slice(prefix[0].length).trim() : trimmed;
}

/** High-confidence natural-language route. Coding and schema tasks stay with the agent. */
export function isAIAssistantQuestionIntent(input: string, hasPrior = false): boolean {
	const trimmed = input.trim();
	if (!trimmed || /^[!/$]/.test(trimmed)) return false;
	const explicit = ASSISTANT_DELEGATION.test(trimmed) || TOOL_DELEGATION.test(trimmed);
	const question = humanQuestion(trimmed);
	if (!question) return false;
	if (explicit) return true;
	if (/\b(?:implement|code|parser|script|test|refactor|build)\b/i.test(question)) return false;
	if (/\b(?:api schema|openapi|endpoint|manifest|resource inventory)\b/i.test(question)) return false;
	if (
		!/^(?:show|find|filter|summarize|explain|analy[sz]e|investigate|how|what|why|which|where|when|can|could|does|do|is|are|list|describe|tell)\b/i.test(
			question,
		) &&
		!/[?]\s*$/.test(question)
	)
		return false;
	if (
		hasPrior &&
		/\b(?:that|those|this|these)\s+(?:(?:security|http|waap|mcn)\s+)?(?:event|request|site|load balancer)\b/i.test(
			question,
		)
	)
		return true;
	if (/\b(?:mcn|multi[- ]cloud networking|site posture|site health)\b/i.test(question)) return true;
	if (/\b(?:blocked|denied|allowed)\b.*\brequests?\b/i.test(question)) return true;
	if (/\b(?:requests?|attacks?|incidents?)\b.*\bload balancer\b/i.test(question)) return true;
	if (/^explain\s+(?:request|incident)\s+\S+/i.test(question)) return true;
	if (/\b(?:security events?|request logs?)\b/i.test(question)) return true;
	return /\b(?:waap|waf)\b/i.test(question) && /\b(?:requests?|events?|attacks?|traffic|filters?)\b/i.test(question);
}

// The API has only current_query. Prior text can change how it classifies an independent question.
const EXPLICIT_RESOURCE_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const REFERENTIAL_FOLLOW_UP = /\b(?:it|its|that|those|this|these|them|they|their|above)\b/i;
const REFERENTIAL_PHRASE =
	/\b(?:same (?:request|event|site|load balancer|filter)|(?:previous|earlier) (?:question|answer|result))\b/i;

function refersToPriorExchange(question: string): boolean {
	if (EXPLICIT_RESOURCE_ID.test(question)) return false;
	return (
		REFERENTIAL_FOLLOW_UP.test(question) ||
		REFERENTIAL_PHRASE.test(question) ||
		/^(?:and|what about|how about)\b/i.test(question.trim())
	);
}

function scopeKey(status: AIAssistantContextStatus): string {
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

function matchesScope(context: AIAssistantContext, expected: string): boolean {
	try {
		return scopeKey(context.getStatus()) === expected;
	} catch {
		return false;
	}
}

export class AIAssistantConversation {
	#scope: string | null = null;
	#prior: { question: string; answer: string } | null = null;
	#lastResult: AIAssistantResult | null = null;

	get lastResult(): AIAssistantResult | null {
		return this.#lastResult;
	}

	reset(): void {
		this.#scope = null;
		this.#prior = null;
		this.#lastResult = null;
	}

	syncContext(status: AIAssistantContextStatus): void {
		let scope: string;
		try {
			scope = scopeKey(status);
		} catch {
			this.reset();
			return;
		}
		if (this.#scope !== scope) {
			this.reset();
			this.#scope = scope;
		}
	}

	async ask(context: AIAssistantContext, question: string, signal?: AbortSignal): Promise<AIAssistantResult> {
		if (!question.trim()) throw new Error("Enter a question for the AI Assistant.");
		if (new TextEncoder().encode(question).length > MAX_QUESTION_BYTES) {
			throw new Error(`Question exceeds xcsh's ${MAX_QUESTION_BYTES}-byte safety limit; it was not sent.`);
		}
		const normalizedQuestion = humanQuestion(question);
		if (!normalizedQuestion) throw new Error("Enter a question for the AI Assistant.");
		const initial = context.getStatus();
		const scope = scopeKey(initial);
		this.syncContext(initial);
		const client = context.getActiveApiClient();
		if (!client) throw new Error("The active context has no API credential.");
		let submitted = normalizedQuestion;
		let priorExchangeIncluded = false;
		if (this.#prior && refersToPriorExchange(normalizedQuestion)) {
			const candidate = `Previous question: ${this.#prior.question}\nPrevious answer excerpt: ${this.#prior.answer}\nCurrent question: ${normalizedQuestion}`;
			if (new TextEncoder().encode(candidate).length <= MAX_QUESTION_BYTES) {
				submitted = candidate;
				priorExchangeIncluded = true;
			}
		}
		if (!matchesScope(context, scope)) throw new Error("Active context changed before the AI Assistant request.");
		if (signal?.aborted) throw new Error("AI Assistant request cancelled before sending.");
		const path = `/api/gen-ai/namespaces/${encodeURIComponent(initial.activeContextNamespace!)}/query`;
		let response: { status: number; body: unknown };
		try {
			response = await client.postJsonOnce(
				path,
				{ current_query: submitted, namespace: initial.activeContextNamespace },
				signal,
			);
		} catch (error) {
			if (signal?.aborted)
				throw new Error("AI Assistant request cancelled; outcome is unknown and was not retried.");
			if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) {
				throw new Error("AI Assistant request timed out; outcome is unknown and was not retried.");
			}
			throw new Error("AI Assistant request failed before a response; outcome is unknown and was not retried.");
		}
		if (!matchesScope(context, scope)) {
			this.reset();
			throw new Error("Active context changed during the AI Assistant request; its response was discarded.");
		}
		if (response.status < 200 || response.status >= 300)
			throw new Error(`AI Assistant request failed (HTTP ${response.status}).`);
		const value = record(response.body);
		if (!value) throw new Error("AI Assistant returned an invalid response.");
		const detail = redactAIAssistantDetail(value);
		const summaries = stringsByKey(detail, new Set(["summary", "explanation", "message", "description", "text"]));
		const answer = summaries.map(plainText).filter(Boolean).join("\n\n") || JSON.stringify(detail, null, 2);
		const result: AIAssistantResult = {
			answer,
			queryId: typeof value.query_id === "string" ? cleanString(value.query_id) : undefined,
			followUps: followUpsFrom(detail),
			links: linksFrom(detail),
			suggestedActions: stringsByKey(
				record(value.gen_dashboard_filter)?.actions,
				new Set(["title", "text", "description"]),
			)
				.map(plainText)
				.slice(0, 10),
			isError: semanticError(value),
			status: response.status,
			contextName: initial.activeContextName!,
			namespace: initial.activeContextNamespace!,
			priorExchangeIncluded,
			detail,
		};
		this.#lastResult = result;
		if (!result.isError)
			this.#prior = { question: normalizedQuestion, answer: answer.slice(0, MAX_PRIOR_ANSWER_CHARS) };
		return result;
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

export function formatAIAssistantResult(result: AIAssistantResult): string {
	const lines = [result.answer, `Query ID: ${result.queryId ?? "unavailable"}`];
	if (result.links.length) lines.push(`Links:\n${result.links.map(link => `- ${link}`).join("\n")}`);
	if (result.followUps.length)
		lines.push(`Suggested follow-ups:\n${result.followUps.map(question => `- ${question}`).join("\n")}`);
	if (result.suggestedActions.length)
		lines.push(
			`Suggested actions (information only):\n${result.suggestedActions.map(action => `- ${action}`).join("\n")}`,
		);
	if (!result.priorExchangeIncluded) lines.push("Conversation context: current question only.");
	return lines.join("\n\n");
}
