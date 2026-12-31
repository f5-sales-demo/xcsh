import type { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import type { Model } from "@f5-sales-demo/pi-ai";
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
	effort: ReturnType<typeof toReasoningEffort>;
	seed: string;
};

// Entries are added only after the matching family passes the frozen benchmark.
const qualifications: readonly Qualification[] = [];

export function qualifiedCloudstatusRoute(family: ModelFamilyId, routes: FamilyRoutes) {
	const qualified = qualifications.find(item => item.family === family && item.seed === CLOUDSTATUS_SEED_REVISION);
	if (!qualified) return;
	const model = routes.models[qualified.tier];
	if (modelSelector(model) !== qualified.selector || model.api !== qualified.api) return;
	try {
		const effort = toReasoningEffort(resolveThinkingLevelForModel(model, qualified.thinking));
		if (effort === qualified.effort) return { model, effort };
	} catch {
		// The route's supported effort changed after qualification.
	}
}
