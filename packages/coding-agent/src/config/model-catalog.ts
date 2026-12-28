import type { Model } from "@f5-sales-demo/pi-ai";

function compareVersions(left: string, right: string): number {
	const leftParts = left.split(".").map(Number);
	const rightParts = right.split(".").map(Number);
	for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
		const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

const GPT_FAMILY = /^gpt-(\d+(?:\.\d+)*)(?:-(sol|astra|luna|terra))?$/i;
const CLAUDE_FAMILY = /^claude-(haiku|sonnet|opus)-(\d+(?:[.-]\d{1,2})*)(?:-(\d{8}))?$/i;

export function isGatewayChatModel(id: string, family: "gpt" | "claude"): boolean {
	if (family === "claude") return CLAUDE_FAMILY.test(id);
	const gpt = GPT_FAMILY.exec(id);
	return !!gpt && compareVersions(gpt[1], "5.5") >= 0;
}

const AUTO_MODEL = /^(litellm|openai|openai-codex|anthropic)\/latest-(luna|terra|sol|haiku|sonnet|opus)$/i;
const GPT_SERIES = new Set(["luna", "terra", "sol"]);

export function parseAutomaticModelSelector(selector: string): { provider: string; family: string } | undefined {
	const match = AUTO_MODEL.exec(selector);
	if (!match) return undefined;
	const [, provider, family] = match.map(part => part.toLowerCase());
	if (provider !== "litellm" && (provider === "anthropic") === GPT_SERIES.has(family)) return undefined;
	return { provider, family };
}

type CatalogModel = Pick<Model, "provider" | "id" | "litellmAudit">;

export function getGPTModelSeries(id: string): string | undefined {
	const series = GPT_FAMILY.exec(id)?.[2]?.toLowerCase();
	return series && GPT_SERIES.has(series) ? series : undefined;
}

export function findAutomaticModel<T>(
	selector: string,
	candidates: readonly T[],
	describe: (candidate: T) => CatalogModel,
): T | undefined {
	const parsed = parseAutomaticModelSelector(selector);
	return parsed && findNewestFamilyModel(parsed, candidates, describe);
}

export function findNewestFamilyModel<T>(
	{ provider, family }: { provider: string; family: string },
	candidates: readonly T[],
	describe: (candidate: T) => CatalogModel,
): T | undefined {
	const gpt = GPT_SERIES.has(family);
	let selected: { candidate: T; version: string; date: string } | undefined;
	for (const candidate of candidates) {
		const model = describe(candidate);
		if (model.provider !== provider || model.litellmAudit?.capability === "chat") continue;
		if (model.litellmAudit && model.litellmAudit.expiresAt <= Date.now()) continue;
		const match = (gpt ? GPT_FAMILY : CLAUDE_FAMILY).exec(model.id);
		if (!match) continue;
		const [modelFamily, version] = gpt ? [match[2], match[1]] : [match[1], match[2].replaceAll("-", ".")];
		if (modelFamily?.toLowerCase() !== family) continue;
		// Prefer the undated alias over a snapshot at the same version.
		const date = match[3] ?? "99999999";
		const order = selected ? compareVersions(version, selected.version) : 1;
		if (!selected || order > 0 || (order === 0 && date > selected.date)) selected = { candidate, version, date };
	}
	return selected?.candidate;
}

/** Shared catalog boundary for the TUI and attached human interfaces. */
export function filterCurrentBrowserModels(models: readonly Model[]): Model[] {
	const newestGeminiVersion = new Map<string, string>();
	const newestClaudeVersion = new Map<string, string>();
	for (const model of models) {
		if (model.provider.startsWith("google-")) {
			const gemini = model.id.match(/^gemini-(\d+(?:\.\d+)?)-(flash|pro)(?:-|$)/i);
			if (gemini?.[1] && gemini[2]) {
				const key = `${model.provider}:${gemini[2].toLowerCase()}`;
				const previous = newestGeminiVersion.get(key);
				if (!previous || compareVersions(gemini[1], previous) > 0) newestGeminiVersion.set(key, gemini[1]);
			}
		}
		const claude = model.id.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?(?:-|$)/i);
		if (claude?.[1] && claude[2]) {
			const key = `${model.provider}:${claude[1].toLowerCase()}`;
			const version = `${claude[2]}.${claude[3] ?? "0"}`;
			const previous = newestClaudeVersion.get(key);
			if (!previous || compareVersions(version, previous) > 0) newestClaudeVersion.set(key, version);
		}
	}

	return models.filter(model => {
		if (model.litellmAudit) return true;
		const gpt = model.id.match(/^gpt-(\d+(?:\.\d+)?)(?:-|$)/i);
		if (gpt?.[1]) {
			if (model.provider === "openai-codex" || model.provider === "litellm") {
				return isGatewayChatModel(model.id, "gpt");
			}
			if (compareVersions(gpt[1], "5.6") < 0) return false;
		}
		const claude = model.id.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?(?:-|$)/i);
		if (claude?.[1] && claude[2]) {
			const version = `${claude[2]}.${claude[3] ?? "0"}`;
			return newestClaudeVersion.get(`${model.provider}:${claude[1].toLowerCase()}`) === version;
		}
		if (!model.provider.startsWith("google-")) return true;
		if (model.provider === "google-vertex" && /^gemini-4-(?:argon|carbon|hydrogen|neon)$/i.test(model.id))
			return true;
		if (!model.id.startsWith("gemini-"))
			return model.provider === "google-antigravity" && /^gpt-oss-/i.test(model.id);
		const match = model.id.match(/^gemini-(\d+(?:\.\d+)?)-(flash|pro)(?:-|$)/i);
		if (!match?.[1] || !match[2]) return false;
		return newestGeminiVersion.get(`${model.provider}:${match[2].toLowerCase()}`) === match[1];
	});
}
