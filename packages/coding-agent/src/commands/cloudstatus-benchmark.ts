import { join } from "node:path";
import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { getSupportedReasoningEfforts, type Model, ReasoningEffort } from "@f5-sales-demo/pi-ai";
import { getProjectDir, readStreamCappedText } from "@f5-sales-demo/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { cloudstatusIntent, cloudstatusSummaryTopics } from "../routing/cloudstatus-intent";
import {
	authorizeModelFamilyRequest,
	getModelFamilyDefinition,
	isModelFamilyId,
	reviewModelFamily,
	validateModelFamily,
} from "../routing/model-families";
import { familyPlanEffort, MODEL_FAMILY_TIERS, modelSelector } from "../routing/model-family-registry";
import { discoverAuthStorage } from "../sdk";
import { readCloudstatusFeeds, selectCloudstatusEvidence } from "../services/cloudstatus/anomalies";
import {
	CLOUDSTATUS_RELEVANCE_SEED_REVISION,
	CLOUDSTATUS_SEED_REVISION,
	type CloudstatusSummaryRoute,
	summarizeCloudstatusEvidence,
} from "../services/cloudstatus/anomaly-summary";
import { findComponents, StatuspageClient } from "../services/statuspage/statuspage";
import { parseThinkingLevel, resolveThinkingLevelForModel, toReasoningEffort } from "../thinking";

export type CloudstatusFixture = {
	id: string;
	question: string;
	now: string;
	feeds: Record<string, unknown>;
};

type Configuration = {
	tier: (typeof MODEL_FAMILY_TIERS)[number] | "plan";
	thinking: ThinkingLevel;
	model: Model;
};

export type CloudstatusReplayInput = {
	family: string;
	fixtures?: CloudstatusFixture[];
	stage?: "screen" | "confirm" | "offline" | "probe" | "relevance";
	configurations?: string[];
};

function configId(config: Configuration): string {
	return `${config.tier}:${config.thinking}`;
}

function emit(event: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(event)}\n`);
}

export async function replayCloudstatusFixture(
	fixture: CloudstatusFixture,
	signal: AbortSignal,
	route?: CloudstatusSummaryRoute,
) {
	const started = performance.now();
	const intent = cloudstatusIntent(fixture.question, false);
	const topics = cloudstatusSummaryTopics(fixture.question, intent);
	if (!intent || !topics)
		return { text: "", picks: [], nativeReadMs: 0, displayedMs: performance.now() - started, routed: false };
	const client = new StatuspageClient(undefined, {
		now: () => Date.parse(fixture.now),
		fetch: async url => {
			const suffix = new URL(String(url)).pathname.replace(/^\/api\/v2\//, "");
			return Object.hasOwn(fixture.feeds, suffix)
				? Response.json(fixture.feeds[suffix])
				: new Response(null, { status: 503 });
		},
	});
	const briefing = await client.briefing(true, signal).catch(() => undefined);
	const feeds = briefing ? await readCloudstatusFeeds(client, topics, signal) : {};
	const query = intent.query ?? "";
	if (briefing && intent.operation === "components" && query) briefing.groups = findComponents(briefing.groups, query);
	const evidence = selectCloudstatusEvidence(briefing, feeds, topics, query, fixture.question);
	const nativeReadMs = performance.now() - started;
	const result = await summarizeCloudstatusEvidence(evidence, signal, route);
	return {
		...result,
		nativeReadMs,
		displayedMs: performance.now() - started,
		routed: true,
		eligible: evidence.findings.length,
	};
}

function configurationsFor(
	tier: Configuration["tier"],
	model: Model,
	planEffort?: Configuration["thinking"],
): Configuration[] {
	if (tier === "plan") return planEffort ? [{ tier, model, thinking: planEffort }] : [];
	const efforts = getSupportedReasoningEfforts(model);
	return (efforts.length ? efforts : [ThinkingLevel.Inherit]).map(effort => ({
		tier,
		model,
		thinking: effort === ReasoningEffort.None ? ThinkingLevel.Off : parseThinkingLevel(effort)!,
	}));
}

export async function runCloudstatusBenchmark(): Promise<void> {
	const raw = await readStreamCappedText(Bun.stdin.stream(), { maxBytes: 4 * 1024 * 1024 });
	const input = JSON.parse(raw) as CloudstatusReplayInput;
	if (
		!isModelFamilyId(input.family) ||
		![undefined, "offline", "screen", "confirm", "probe", "relevance"].includes(input.stage)
	)
		throw new Error("Invalid Cloudstatus benchmark family or stage.");
	const fixtures = input.fixtures ?? [];
	const relevance = input.stage === "relevance";
	if (
		(relevance && (fixtures.length < 1 || fixtures.length > 24)) ||
		(input.stage === "probe" && fixtures.length !== 1) ||
		(input.stage === "screen" && fixtures.length !== 8) ||
		(input.stage === "confirm" && fixtures.length !== 24)
	)
		throw new Error("Cloudstatus benchmark received the wrong number of cases for the stage.");
	const family = input.family;
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	if (input.stage === "offline") {
		try {
			for (const fixture of fixtures)
				emit({ type: "sample", case: fixture.id, ...(await replayCloudstatusFixture(fixture, controller.signal)) });
		} finally {
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
		}
		return;
	}

	const settings = await Settings.init({ cwd: getProjectDir() });
	const auth = await discoverAuthStorage(settings.getAgentDir());
	try {
		const sessionId = crypto.randomUUID();
		const registry = new ModelRegistry(auth, join(settings.getAgentDir(), "models.yml"), {
			getProviderOrder: () => settings.get("modelProviderOrder"),
			getVertexProject: () => settings.inspectScopes("providers.vertexProject").userValue,
			supportedModelsOnly: true,
			getOpenAIContextTier: () => settings.get("providers.openaiContextTier"),
			getLiteLLMContextTier: () => settings.get("providers.litellmContextTier"),
		});
		await registry.refresh("offline");
		const review = await reviewModelFamily(registry, sessionId, family);
		const selection = (await validateModelFamily(registry, sessionId, family, review, false).catch(() => undefined))
			?.selection;
		const definitions = getModelFamilyDefinition(family);
		const planEffort = review.plan && familyPlanEffort(definitions, review.plan, review.models.frontier);
		const configs = [...MODEL_FAMILY_TIERS, "plan" as const].flatMap(tier => {
			const model = tier === "plan" ? review.plan : review.models[tier];
			return model ? configurationsFor(tier, model, planEffort) : [];
		});
		const configRows = configs.map(({ model, tier, thinking }) => ({
			id: configId({ model, tier, thinking }),
			model: modelSelector(model),
			api: model.api,
			tier,
			thinking,
			effort: toReasoningEffort(resolveThinkingLevelForModel(model, thinking)) ?? null,
		}));
		emit({
			type: "assignment",
			family,
			seed: relevance ? CLOUDSTATUS_RELEVANCE_SEED_REVISION : CLOUDSTATUS_SEED_REVISION,
			configs: configRows,
			unavailable: [...MODEL_FAMILY_TIERS, "plan"].filter(tier => !configRows.some(row => row.tier === tier)),
			bound: Boolean(selection),
		});
		if (!input.stage || !configs.length) return;
		const fixedConfigurations = relevance || input.stage === "confirm" || input.stage === "probe";
		const selected = fixedConfigurations
			? configs.filter(config => input.configurations?.includes(configId(config)))
			: configs;
		if (fixedConfigurations && (!selected.length || selected.length !== input.configurations?.length))
			throw new Error("Cloudstatus benchmark assignments changed before confirmation.");
		for (let round = 0; round < (relevance || input.stage === "probe" ? 1 : 3); round++) {
			for (let index = 0; index < fixtures.length; index++) {
				const fixture = fixtures[(index + round) % fixtures.length]!;
				for (let offset = 0; offset < selected.length; offset++) {
					const config = selected[(offset + round + index) % selected.length]!;
					const authorize = async () =>
						selection
							? authorizeModelFamilyRequest(registry, sessionId, selection, config.model, config.tier === "plan")
							: {};
					let diagnostic: unknown;
					const result = await replayCloudstatusFixture(fixture, controller.signal, {
						model: config.model,
						selectDetails: relevance,
						effort: toReasoningEffort(resolveThinkingLevelForModel(config.model, config.thinking)),
						authorize,
						onResponse: response => {
							if (process.env.XCSH_CLOUDSTATUS_BENCHMARK_DIAGNOSTIC === "1")
								diagnostic = {
									stop: response.stopReason,
									error: response.errorMessage?.slice(0, 500),
									text: response.content.flatMap(part =>
										part.type === "text" ? [part.text.slice(0, 1000)] : [],
									),
								};
						},
					});
					emit({
						type: "sample",
						case: fixture.id,
						config: configId(config),
						round,
						warmup: input.stage === "screen" && round === 0,
						diagnostic,
						...result,
					});
				}
			}
		}
	} finally {
		auth.close();
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}
