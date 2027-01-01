import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { Effort, type Model, ReasoningEffort } from "@f5-sales-demo/pi-ai";
import type { ModelFamilyId } from "../../routing/model-families";
import { type FamilyRoutes, modelSelector } from "../../routing/model-family-registry";
import type { RoutingTier } from "../../routing/types";
import { resolveThinkingLevelForModel, toReasoningEffort } from "../../thinking";
import { CLOUDSTATUS_SEED_REVISION } from "./anomaly-summary";

type Qualification = {
	family: ModelFamilyId;
	tier: RoutingTier;
	selector: string;
	api: Model["api"];
	thinking: ThinkingLevel;
	effort: ReasoningEffort | undefined;
	seed: string;
};

// Entries are added only after the matching family passes the frozen benchmark.
const qualifications: readonly Qualification[] = [
	{
		family: "google-vertex/gemini",
		tier: "utility",
		selector: "google-vertex/gemini-helium",
		api: "google-vertex",
		thinking: ThinkingLevel.Medium,
		effort: Effort.Medium,
		seed: "cloudstatus-order-v3",
	},
	{
		family: "openai-codex/openai",
		tier: "balanced",
		selector: "openai-codex/gpt-6.1-terra",
		api: "openai-codex-responses",
		thinking: ThinkingLevel.Low,
		effort: Effort.Low,
		seed: "cloudstatus-order-v3",
	},
	{
		family: "litellm/anthropic",
		tier: "balanced",
		selector: "anthropic/claude-sonnet-5-5",
		api: "anthropic-messages",
		thinking: ThinkingLevel.Medium,
		effort: Effort.Medium,
		seed: "cloudstatus-order-v3",
	},
	{
		family: "litellm/openai",
		tier: "balanced",
		selector: "litellm/gpt-5.6-terra",
		api: "openai-responses",
		thinking: ThinkingLevel.Low,
		effort: Effort.Low,
		seed: "cloudstatus-order-v3",
	},
	{
		family: "abliteration/abliteration",
		tier: "utility",
		selector: "abliteration/abliterated-model-large-flash",
		api: "openai-completions",
		thinking: ThinkingLevel.Off,
		effort: ReasoningEffort.None,
		seed: "cloudstatus-order-v3",
	},
];

export function qualifiedCloudstatusRoute(family: ModelFamilyId, routes: FamilyRoutes) {
	const qualified = qualifications.find(item => item.family === family && item.seed === CLOUDSTATUS_SEED_REVISION);
	if (!qualified) return;
	const model = routes.models[qualified.tier];
	if (modelSelector(model) !== qualified.selector || model.api !== qualified.api) return;
	try {
		const effort = toReasoningEffort(resolveThinkingLevelForModel(model, qualified.thinking));
		if (effort === qualified.effort)
			return {
				model,
				effort,
				// The preview uses the matching route with a separately versioned prompt.
				selectDetails: process.env.XCSH_CLOUDSTATUS_RELEVANCE_PREVIEW === "1",
			};
	} catch {
		// The route's supported effort changed after qualification.
	}
}
