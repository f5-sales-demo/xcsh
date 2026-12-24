import type { Static } from "@sinclair/typebox";
import { marked, type Token, type Tokens } from "marked";
import type { requestUserInputSchema } from "../tools/request-user-input";

const choiceRequest =
	/(?:^|[,:.!?]\s+)(?:(?:please |just )?(?:pick|choose|select)\s+(?:one|an?|your|which|between|from|the)\b|(?:please |just )?(?:reply|respond|answer)\s+with\s+(?:(?:your|the|an?)\s+(?:choices?|options?|picks?|selections?|letters?|numbers?)\b|one\b|[A-D1-9]\b)|(?:please )?(?:tell me|let me know)\s+which\b|which\s+[^?]+\?)/i;
const choiceItem = /^(?:[-+*]\s+\S|(?:option\s+)?(?:[A-D1-9][.):]|\(?[1-9][A-D]\)?[.):]?)\s+\S)/i;

// Walk list contents separately so embedded code or quotations cannot supply a question.
function proseLines(tokens: Token[]): string[] {
	return tokens.flatMap(token => {
		if (token.type === "blockquote" || token.type === "code" || token.type === "html") return [""];
		if (token.type !== "list") return token.raw.split("\n");
		return (token as Tokens.List).items.flatMap(item => {
			const lines = proseLines(item.tokens);
			// Keep the marker on each list item's first line for the option detector.
			const marker = /^[ \t]*(?:[-+*]|\d+[.)])\s+/.exec(item.raw)?.[0];
			if (marker && lines[0]?.trim() && item.tokens[0]?.type !== "list") lines[0] = marker + lines[0];
			return lines;
		});
	});
}

function matchesProseChoices(text: string): boolean {
	if (/<\/?proposed_plan>/i.test(text)) return false;
	let asksForChoice = false;
	let consecutiveChoices = 0;
	let hasChoices = false;
	for (const line of proseLines(marked.lexer(text))) {
		const plain = line.trim().replace(/\*\*|__/g, "");
		if (!plain) continue;
		if (plain.startsWith(">")) {
			consecutiveChoices = 0;
			continue;
		}
		asksForChoice ||= choiceRequest.test(plain.replace(/^#{1,6}\s+/, ""));
		consecutiveChoices = choiceItem.test(plain) ? consecutiveChoices + 1 : 0;
		hasChoices ||= consecutiveChoices >= 2;
	}
	return asksForChoice && hasChoices;
}

// The harness has already validated the provider arguments against the waiting tool schema.
function validQuestions(args: Record<string, unknown>): boolean {
	const { questions } = args as Static<typeof requestUserInputSchema>;
	return (
		questions.length >= 1 &&
		questions.length <= 3 &&
		new Set(questions.map(question => question.id)).size === questions.length &&
		questions.every(
			({ id, header, question, options }) =>
				id.trim() &&
				header.trim() &&
				question.trim() &&
				options.length >= 2 &&
				options.length <= 3 &&
				new Set(options.map(option => option.label.trim().toLowerCase())).size === options.length &&
				options.every(({ label, description }) => label.trim() && description.trim()),
		)
	);
}

export function planQuestionRecovery(isCurrent: () => boolean) {
	return {
		toolName: "request_user_input",
		instructions:
			"Convert the blocking multiple-choice questions in your immediately preceding response into one request_user_input call. Preserve the questions and their options. Use only the tool call and wait for the answers.",
		isCurrent,
		matches: matchesProseChoices,
		validate: validQuestions,
	};
}
