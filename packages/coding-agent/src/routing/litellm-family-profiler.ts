import { type ProfilerInput, profileTaskDeterministic } from "./profiler";
import type { RoutingTier, TaskProfile } from "./types";

export interface LiteLLMFamilyTurnContext {
	previousUserText?: string;
	previousTier?: RoutingTier;
	toolFailed?: boolean;
}

const TOPIC_CHANGE = /^(?:new (?:topic|question)|unrelated(?: question)?|switching (?:gears|topics))\b/i;
const COMPLEX =
	/\b(?:root cause|diagnos\w*|troubleshoot\w*|investigat\w*|reconcil\w*|conflict\w*|compar\w*|migrat\w*|architect\w*|trade-?offs?|rollback|why (?:is|did|does|are)|what (?:changed|caused)|correction|wrong namespace)\b/i;
const LOOKUP =
	/\b(?:list|inventory|show|inspect|look up|check|verify|get|fetch|current|configured|status|recent changes|which namespace)\b/i;
const QUICK =
	/^(?:in (?:one|two) sentences?,? |briefly )?(?:define|summarize|rewrite|rephrase|explain|what (?:is|are|does|do)|give me a (?:short|brief))\b/i;
const REFERENCE =
	/^(?:and\b|what about\b|how about\b|do (?:the same|that)\b|(?:it|that|those|them|which one)\b)|\b(?:same (?:one|check|namespace)|the (?:other|previous|second) one|your (?:last|previous) (?:answer|findings))\b/i;
const CORRECTION = /^(?:actually\b|no[, ]|correction\b|I meant\b|use .{0,90} instead\b)/i;

export function profileLiteLLMFamilyTurn(
	input: ProfilerInput,
	context: LiteLLMFamilyTurnContext,
	allowUtilityAnswer: boolean,
): TaskProfile {
	const profile = profileTaskDeterministic(input);
	const startsNewTopic = TOPIC_CHANGE.test(input.prompt.trim());
	const prompt = input.prompt
		.trim()
		.replace(TOPIC_CHANGE, "")
		.replace(/^[\s:,.!?-]+/, "");
	const dependent =
		!startsNewTopic &&
		!!context.previousUserText &&
		(REFERENCE.test(prompt) || (/\b(?:it|that|those|them|instead)\b/i.test(prompt) && prompt.length <= 100));
	const correction = !startsNewTopic && !!context.previousUserText && CORRECTION.test(prompt);
	let tier: RoutingTier = "balanced";
	if (
		input.priorRejection ||
		COMPLEX.test(prompt) ||
		correction ||
		(dependent && (context.previousTier === "frontier" || context.toolFailed))
	) {
		tier = "frontier";
	} else if (dependent && context.previousTier && (allowUtilityAnswer || context.previousTier !== "utility")) {
		tier = context.previousTier;
	} else if (
		allowUtilityAnswer &&
		QUICK.test(prompt) &&
		!LOOKUP.test(prompt) &&
		!input.hasImages &&
		!profile.reasons.includes("context_high_watermark") &&
		prompt.length <= 280
	) {
		tier = "utility";
	}
	return {
		...profile,
		complexityScore: tier === "utility" ? 15 : tier === "balanced" ? 40 : Math.max(70, profile.complexityScore),
		desiredTier: tier,
		reasons: [
			...profile.reasons,
			...(dependent ? (["dependent_follow_up"] as const) : []),
			...(correction || tier === "frontier" ? (["complex_intent"] as const) : []),
		],
	};
}
