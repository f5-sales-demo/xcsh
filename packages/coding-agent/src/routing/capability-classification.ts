export type CapabilityReference = { kind: "tool" | "command" | "skill" | "integration"; name: string };

export type CapabilityLibraryEntry = {
	id: string;
	intent: string;
	examples: string[];
} & ({ capability: CapabilityReference } | { restricted: true });

export interface CapabilityCandidate {
	id: string;
	intent: string;
	anchors: readonly string[];
	examples?: readonly string[];
	nativeTool?: string;
	capability?: CapabilityReference;
	plugin?: {
		name: string;
		marketplace: string;
		state: "ready" | "absent" | "disabled" | "incompatible" | "unsupported-platform" | "setup";
		revision: string;
		scope?: "user" | "project" | "local";
	};
}

const identity = /^[a-z0-9][a-z0-9_:-]{0,95}$/;
const referenceKinds = new Set(["tool", "command", "skill", "integration"]);
const operation =
	/\b(?:activate|add|apply|audit|build|calculate|cancel|check|classify|compare|compute|configure|convert|count|create|flag|delegate|describe|display|edit|extract|fetch|find|get|give|inspect|list|look up|map|open|pause|plan|poll|prepare|preview|pull up|qualify|read|render|restore|review|run|save|scrape|seal|search|send|show|start|stop|syntax-check|summarize|test|update|validate|verify|wait|write)\b|\b(?:what(?:'s| is) (?:my|our|the current|the status of)|which (?:of|are (?:my|our)|subscriptions)|how many|take a look)\b/i;
const explanatory = /^(?:please\s+)?(?:explain|define|what (?:is|are)|how (?:do|does|can|should)|why)\b/i;
const instructional =
	/\b(?:how to|instructions (?:for|to)|example of how|command (?:that|to)|show me a command|sample command)\b/i;
const current = /\b(?:my|our|current|this|these|here|right now|today|workspace)\b/i;
const prohibition = /\b(?:do not|don't|never|without (?:using|reading|running|starting|checking|calling|invoking))\b/i;
const explicitCommand =
	/^\s*(?:[/!]|(?:(?:please\s+)?(?:call|invoke|use|run)\s+(?:the\s+)?`?[a-z][a-z0-9]*(?:_[a-z0-9]+)+`?\b))/i;
const cloudProviders = new Set(["azure", "aws", "gcloud"]);
const clauses =
	/[;\n]|\.(?=\s)|,?\s+(?:and\s+then|then|and)\s+(?=(?:please\s+)?(?:also\s+)?(?:list|show|read|check|find|get|validate|inspect|run|compare|search|open)\b)/i;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function validText(value: unknown, limit: number): value is string {
	return (
		typeof value === "string" && value.length <= limit && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value)
	);
}

function validId(value: unknown): value is string {
	return typeof value === "string" && identity.test(value);
}

export function parseCapabilityLibrary(value: unknown): CapabilityLibraryEntry[] | undefined {
	const library = record(value);
	if (!library || Object.keys(library).length !== 2 || library.version !== 1 || !Array.isArray(library.entries))
		return;
	if (!library.entries.length || library.entries.length > 32) return;
	const entries: CapabilityLibraryEntry[] = [];
	const ids = new Set<string>();
	for (const value of library.entries) {
		const entry = record(value);
		if (!entry || Object.keys(entry).length !== 4) return;
		const { id, intent, examples } = entry;
		if (!validId(id) || ids.has(id) || !validText(intent, 240) || !Array.isArray(examples)) return;
		if (!examples.length || examples.length > 8 || !examples.every(example => validText(example, 240))) return;
		ids.add(id);
		if (entry.restricted === true && !Object.hasOwn(entry, "capability")) {
			entries.push({ id, intent, examples, restricted: true });
			continue;
		}
		const capability = record(entry.capability);
		if (!capability || Object.keys(capability).length !== 2) return;
		if (typeof capability.kind !== "string" || !referenceKinds.has(capability.kind) || !validId(capability.name))
			return;
		entries.push({ id, intent, examples, capability: capability as CapabilityReference });
	}
	return entries;
}

function terms(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

function catalogQualifier(text: string, candidate: CapabilityCandidate): boolean {
	if (!candidate.plugin) return true;
	const ids = [...text.matchAll(/\b[a-z0-9][a-z0-9_-]*@[a-z0-9][a-z0-9_.-]*\b/gi)].map(match =>
		match[0].toLowerCase(),
	);
	const { name, marketplace } = candidate.plugin;
	const matchingNames = ids.filter(id => id.startsWith(`${name.toLowerCase()}@`));
	return !matchingNames.length || matchingNames.includes(`${name}@${marketplace}`.toLowerCase());
}

function anchorScore(text: string, candidate: CapabilityCandidate): number {
	const query = ` ${terms(text)} `;
	const examples = candidate.examples ?? [];
	const matchesExample = examples.some(example => query.includes(` ${terms(example)} `));
	if (matchesExample) return 5;
	return Math.max(
		0,
		...candidate.anchors.map(anchor => {
			const phrase = terms(anchor);
			return phrase.length >= 3 && query.includes(` ${phrase} `) ? Math.min(phrase.split(" ").length, 4) : 0;
		}),
	);
}

function isOperational(text: string): boolean {
	return (
		operation.test(text) &&
		!(explanatory.test(text.trim()) && !current.test(text)) &&
		!instructional.test(text) &&
		!prohibition.test(text)
	);
}

function matchesOperation(text: string, candidate: CapabilityCandidate): boolean {
	const plugin = candidate.plugin?.name;
	if (
		plugin &&
		cloudProviders.has(plugin) &&
		/\bterraform\b/i.test(text) &&
		!/\b(?:in|using|through) (?:the )?(?:azure|aws|gcloud|google cloud) (?:cli|console)\b/i.test(text)
	)
		return false;
	if (
		plugin === "github" &&
		/\b(?:local git|git history|git log)\b/i.test(text) &&
		!/\b(?:pull requests?|PRs?|GitHub issues?|GitHub checks?)\b/i.test(text)
	)
		return false;
	return isOperational(text) && catalogQualifier(text, candidate) && anchorScore(text, candidate) > 0;
}

export function capabilityPromptEligible(question: string): boolean {
	return question.length <= 2400 && !explicitCommand.test(question) && question.split(clauses).some(isOperational);
}

/** ARTEX metadata remains discoverable through marketplace listing only. This classifier supplies no attack route. */
export function isRestrictedCapabilityRequest(question: string): boolean {
	return (
		/\bARTEX\b/i.test(question) &&
		/\b(?:restricted operation fixture|test refusal fixture|pentest|campaign|attack|exploit|reconnaissance)\b/i.test(
			question,
		)
	);
}

export function retrieveCapabilities(
	question: string,
	candidates: readonly CapabilityCandidate[],
): CapabilityCandidate[] {
	if (!capabilityPromptEligible(question)) return [];
	const parts = question.split(clauses);
	return candidates
		.flatMap(candidate => {
			const score = Math.max(
				0,
				...parts.filter(part => matchesOperation(part, candidate)).map(part => anchorScore(part, candidate)),
			);
			return score ? [{ candidate, score }] : [];
		})
		.sort((left, right) => right.score - left.score || left.candidate.id.localeCompare(right.candidate.id))
		.slice(0, 10)
		.map(({ candidate }) => candidate);
}

export function validateCapabilitySelection(
	question: string,
	candidates: readonly CapabilityCandidate[],
	raw?: string,
): CapabilityCandidate[] | undefined {
	if (!raw || raw.length > 3000 || !capabilityPromptEligible(question)) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
	} catch {
		return;
	}
	const proposal = record(parsed);
	if (!proposal || Object.keys(proposal).length !== 1 || !Array.isArray(proposal.operations)) return;
	if (!proposal.operations.length || proposal.operations.length > 4) return;
	const selected = new Set<CapabilityCandidate>();
	for (const value of proposal.operations) {
		const item = record(value);
		if (!item || Object.keys(item).length !== 2 || !validText(item.evidence, 2400)) return;
		const evidence = item.evidence;
		const candidate = candidates.find(candidate => candidate.id === item.id);
		if (
			!candidate ||
			selected.has(candidate) ||
			!catalogQualifier(question, candidate) ||
			!question
				.split(clauses)
				.some(
					part =>
						part.includes(evidence) && matchesOperation(evidence, candidate) && matchesOperation(part, candidate),
				)
		)
			return;
		selected.add(candidate);
		const name = candidate.plugin?.name;
		if (name && !candidate.capability) {
			for (const alternative of candidates) {
				if (
					alternative.plugin?.name === name &&
					!alternative.capability &&
					matchesOperation(evidence, alternative) &&
					catalogQualifier(question, alternative)
				)
					selected.add(alternative);
			}
		}
	}
	return [...selected];
}

export function capabilityInstallScope(question: string): "user" | "project" {
	return /\b(?:project[- ]scoped?|(?:in|for|to) (?:this|the) (?:project|workspace) only|--scope[ =]+project)\b/i.test(
		question,
	)
		? "project"
		: "user";
}
