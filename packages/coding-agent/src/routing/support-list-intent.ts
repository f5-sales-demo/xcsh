import type { SupportFilter, SupportScope } from "../services/xcsh-support";

export interface SupportListIntent {
	action: "list";
	scope: SupportScope;
	filter: SupportFilter;
}

const supportNoun = /\bsupport (?:cases|tickets|requests)\b/i;
const listQuestion =
	/^(?:(?:can|could|would) you )?(?:please )?(?:also )?(show(?: me)?|list|display|pull up|bring up|let me see|can i see|what are|which are) (?:(?:the|my|our) )?((?:(?:all|active|open|closed|recent|latest|newest|most recent|admin|currently) )*)(?:(?:f5 distributed cloud|f5 xc|xc|f5) )?(support (?:cases|tickets|requests))(?: (on file|in (admin|standard) scope))?[.!?]*$/i;

function candidate(question: string) {
	const input = question.trim().replace(/[ \t]+/g, " ");
	if (input.length > 240) return;
	const match = listQuestion.exec(input);
	if (!match) return;
	const [, verb, qualifiers = "", evidence = "", suffix, scope] = match;
	const words = qualifiers.toLowerCase().trim().split(" ");
	const active = words.includes("active") || words.includes("open");
	const closed = words.includes("closed");
	const admin = words.includes("admin");
	if ((active && closed) || (admin && scope)) return;
	const intent: SupportListIntent = {
		action: "list",
		filter: closed ? "closed" : active ? "active" : "all",
		scope: admin || scope?.toLowerCase() === "admin" ? "admin" : "standard",
	};
	return {
		input,
		intent,
		evidence,
		local:
			/^(?:show(?: me)?|list|display)$/i.test(verb ?? "") &&
			!words.includes("currently") &&
			suffix?.toLowerCase() !== "on file",
	};
}

export function mayResolveSupportList(question: string): boolean {
	return !!candidate(question);
}

export function prepareSupportList(question: string): SupportListIntent | undefined {
	const parsed = candidate(question);
	if (parsed?.local) return parsed.intent;
}

export const SUPPORT_LIST_CLASSIFIER_PROMPT = `
Classify the JSON question as list, detail, comments, draft, or other.
Return one JSON object. For list include an exact literal quote naming the plural Support collection as "evidence".
Example output: {"decision":"list","evidence":"support requests"}.
For every other decision return only {"decision":"<decision>"}.

- "Show me the most recent support cases." is list because it asks for a collection. Most recent orders cases by creation across all statuses.
- "Pull up my closed support tickets." is list because it asks for the collection with an explicit status.
- "Open case 8042" is detail because it selects an individual provider case.
- "What did Support say on this case?" is comments because it asks for the conversation on one case.
- "Help me write a new support request" is draft because it asks to compose a request.
- "List support cases and close the oldest" is other because the list is only part of a mixed request.
- "Does the example 'show support cases' sound natural?" is other because the quoted request is an example.
- "List support cases for another tenant" is other because it crosses the admitted scope.

Never choose an account, status filter, or admin scope. The application derives those from the wording. Return no prose and use no tools.
`;

export async function resolveSupportList(
	question: string,
	classify: (input: string) => Promise<string | undefined>,
): Promise<{ intent?: SupportListIntent; source: "local" | "classifier" | "none" }> {
	const parsed = candidate(question);
	if (!parsed) return { source: "none" };
	if (parsed.local) return { source: "local", intent: parsed.intent };
	const raw = await classify(parsed.input);
	if (raw) {
		try {
			const value: unknown = JSON.parse(raw);
			if (
				value &&
				typeof value === "object" &&
				Object.keys(value).length === 2 &&
				"decision" in value &&
				value.decision === "list" &&
				"evidence" in value &&
				typeof value.evidence === "string" &&
				supportNoun.test(value.evidence) &&
				value.evidence === parsed.evidence
			)
				return { source: "classifier", intent: parsed.intent };
		} catch {
			// Invalid classifier output falls through to the ordinary chat path.
		}
	}
	return { source: "classifier" };
}
