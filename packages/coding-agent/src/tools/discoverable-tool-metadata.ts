import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import type { Tool } from "@f5-sales-demo/pi-ai";
import blindfoldAliases from "../prompts/tools/xcsh-blindfold-discovery.md" with { type: "text" };

export interface DiscoverableTool {
	name: string;
	label: string;
	description: string;
	schemaKeys: string[];
}

export interface DiscoverableToolSearchDocument {
	tool: DiscoverableTool;
	nameLabelTerms: Set<string>;
	descriptionTokens: string[];
	metadataTerms: Set<string>;
	termFrequencies: Map<string, number>;
	length: number;
}

export interface DiscoverableToolSearchIndex {
	documents: DiscoverableToolSearchDocument[];
	averageLength: number;
	documentFrequencies: Map<string, number>;
}

export interface DiscoverableToolSearchResult {
	tool: DiscoverableTool;
	score: number;
}

export type DiscoverableToolMatchKind = "exact_name" | "alias" | "relevance";

interface RankedDiscoverableTool extends DiscoverableToolSearchResult {
	matchKind: DiscoverableToolMatchKind;
}

interface DiscoverableToolSelection {
	deferred: RankedDiscoverableTool[];
	alreadyActive: string[];
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const FIELD_WEIGHTS = {
	name: 6,
	label: 4,
	description: 2,
	schemaKey: 1,
} as const;
const QUERY_FILLER_WORDS = new Set(
	"a an and can could for from how i in is me of on please the to tool tools use what which with would you".split(" "),
);
const BLINDFOLD_ALIASES = new Set(
	blindfoldAliases
		.trim()
		.split("\n")
		.map(alias => tokenize(alias).join(" ")),
);

function getSchemaPropertyKeys(parameters: unknown): string[] {
	if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return [];
	const properties = (parameters as { properties?: unknown }).properties;
	if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
	return Object.keys(properties as Record<string, unknown>).sort();
}

function tokenize(value: string): string[] {
	return value
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[^a-zA-Z0-9]+/g, " ")
		.toLowerCase()
		.trim()
		.split(/\s+/)
		.filter(token => token.length > 0);
}

function addWeightedTokens(termFrequencies: Map<string, number>, tokens: string[], weight: number): void {
	for (const token of tokens) {
		termFrequencies.set(token, (termFrequencies.get(token) ?? 0) + weight);
	}
}

function buildSearchDocument(tool: DiscoverableTool): DiscoverableToolSearchDocument {
	const nameTokens = tokenize(tool.name);
	const labelTokens = tokenize(tool.label);
	const descriptionTokens = tokenize(tool.description);
	const nameLabelTerms = new Set([...nameTokens, ...labelTokens]);
	const metadataTerms = new Set([...nameLabelTerms, ...descriptionTokens]);
	const termFrequencies = new Map<string, number>();
	addWeightedTokens(termFrequencies, nameTokens, FIELD_WEIGHTS.name);
	addWeightedTokens(termFrequencies, labelTokens, FIELD_WEIGHTS.label);
	addWeightedTokens(termFrequencies, descriptionTokens, FIELD_WEIGHTS.description);
	for (const schemaKey of tool.schemaKeys) {
		addWeightedTokens(termFrequencies, tokenize(schemaKey), FIELD_WEIGHTS.schemaKey);
	}
	const length = Array.from(termFrequencies.values()).reduce((sum, value) => sum + value, 0);
	return { tool, nameLabelTerms, descriptionTokens, metadataTerms, termFrequencies, length };
}

/** Build safe search metadata for any registered tool source. */
export function getDiscoverableTool(tool: Tool & { label?: string }): DiscoverableTool {
	const toolRecord = tool as Tool & {
		label?: string;
		description?: string;
		parameters?: unknown;
	};
	return {
		name: tool.name,
		label: typeof toolRecord.label === "string" ? toolRecord.label : tool.name,
		description: typeof toolRecord.description === "string" ? toolRecord.description : "",
		schemaKeys: getSchemaPropertyKeys(toolRecord.parameters),
	};
}

export function collectDiscoverableTools(tools: Iterable<AgentTool>): DiscoverableTool[] {
	return Array.from(tools, getDiscoverableTool);
}

export function buildDiscoverableToolSearchIndex(tools: Iterable<DiscoverableTool>): DiscoverableToolSearchIndex {
	const documents = Array.from(tools, buildSearchDocument);
	const averageLength = documents.reduce((sum, document) => sum + document.length, 0) / documents.length || 1;
	const documentFrequencies = new Map<string, number>();
	for (const document of documents) {
		for (const token of document.termFrequencies.keys()) {
			documentFrequencies.set(token, (documentFrequencies.get(token) ?? 0) + 1);
		}
	}
	return {
		documents,
		averageLength,
		documentFrequencies,
	};
}

function scoreDocument(
	index: DiscoverableToolSearchIndex,
	document: DiscoverableToolSearchDocument,
	queryTerms: Set<string>,
): number {
	const normalization = BM25_K1 * (1 - BM25_B + BM25_B * (document.length / index.averageLength));
	let score = 0;
	for (const token of queryTerms) {
		const termFrequency = document.termFrequencies.get(token) ?? 0;
		if (termFrequency === 0) continue;
		const documentFrequency = index.documentFrequencies.get(token) ?? 0;
		const idf = Math.log(1 + (index.documents.length - documentFrequency + 0.5) / (documentFrequency + 0.5));
		score += idf * ((termFrequency * (BM25_K1 + 1)) / (termFrequency + normalization));
	}
	return score;
}

function hasAdjacentQueryTerms(tokens: string[], queryTerms: Set<string>): boolean {
	for (let i = 1; i < tokens.length; i++) {
		const previous = tokens[i - 1]!;
		const current = tokens[i]!;
		if (current !== previous && queryTerms.has(previous) && queryTerms.has(current)) return true;
	}
	return false;
}

export function selectDiscoverableTools(
	index: DiscoverableToolSearchIndex,
	query: string,
	limit: number,
	activeToolNames: readonly string[] = [],
	isRegisteredTool?: (name: string) => boolean,
): DiscoverableToolSelection {
	const deferred: RankedDiscoverableTool[] = [];
	const alreadyActive: string[] = [];
	const normalizedQuery = query.trim().toLowerCase();
	const active = new Set(activeToolNames.map(name => name.toLowerCase()));
	const queryTokens = tokenize(query);
	const queryTerms = new Set(queryTokens.filter(token => !QUERY_FILLER_WORDS.has(token)));
	const select = (document: DiscoverableToolSearchDocument, matchKind: DiscoverableToolMatchKind) => {
		const { tool } = document;
		if (active.has(tool.name.toLowerCase())) {
			alreadyActive.push(tool.name);
		} else if (deferred.length < limit) {
			deferred.push({ tool, score: scoreDocument(index, document, queryTerms), matchKind });
		}
	};
	const exact = index.documents.find(document => document.tool.name.toLowerCase() === normalizedQuery);
	if (exact || active.has(normalizedQuery) || isRegisteredTool?.(normalizedQuery)) {
		if (exact) select(exact, "exact_name");
		return { deferred, alreadyActive };
	}
	if (queryTokens.length === 0) {
		throw new Error("Query must contain at least one letter or number.");
	}

	if (BLINDFOLD_ALIASES.has(queryTokens.join(" "))) {
		const alias = index.documents.find(document => document.tool.name === "xcsh_blindfold");
		if (alias) select(alias, "alias");
		return { deferred, alreadyActive };
	}
	if (queryTerms.size === 0) return { deferred, alreadyActive };

	const minimumCoverage = Math.ceil((queryTerms.size * 2) / 3);
	const matches = [];
	for (const document of index.documents) {
		let coverage = 0;
		let nameLabelCoverage = 0;
		for (const token of queryTerms) {
			if (document.metadataTerms.has(token)) coverage++;
			if (document.nameLabelTerms.has(token)) nameLabelCoverage++;
		}
		if (coverage < minimumCoverage) continue;
		if (nameLabelCoverage === 0 && !hasAdjacentQueryTerms(document.descriptionTokens, queryTerms)) continue;
		matches.push({
			tool: document.tool,
			score: scoreDocument(index, document, queryTerms),
			coverage,
			nameLabelCoverage,
		});
	}
	matches.sort(
		(left, right) =>
			right.coverage - left.coverage ||
			right.nameLabelCoverage - left.nameLabelCoverage ||
			right.score - left.score ||
			left.tool.name.localeCompare(right.tool.name, "en"),
	);
	for (const { tool, score } of matches) {
		if (active.has(tool.name.toLowerCase())) {
			alreadyActive.push(tool.name);
		} else if (deferred.length < limit) {
			deferred.push({ tool, score, matchKind: "relevance" });
		}
	}
	return { deferred, alreadyActive };
}

export function searchDiscoverableTools(
	index: DiscoverableToolSearchIndex,
	query: string,
	limit: number,
	activeToolNames?: readonly string[],
	isRegisteredTool?: (name: string) => boolean,
): DiscoverableToolSearchResult[] {
	return selectDiscoverableTools(index, query, limit, activeToolNames, isRegisteredTool).deferred.map(
		({ tool, score }) => ({ tool, score }),
	);
}
