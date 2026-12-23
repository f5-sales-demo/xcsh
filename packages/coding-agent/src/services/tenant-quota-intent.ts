import { kindResolver, type QuotaCategory } from "@f5-sales-demo/xcsh-f5-core";
import type { TenantQuotaCheck, TenantQuotaQuery } from "./tenant-quotas";

export type TenantQuotaIntent = { query: TenantQuotaQuery } | { clarification: string; pendingCount?: number };

const needSelection = "Which quota and quantity should I check in the active tenant?";
const needObject = "Which exact object quota key should I check for that quantity?";
const needInventory = "Provide an exact object kind and one namespace for the inventory lookup.";
const counterOnly = /\b(?:counters?|quotas?) only\b|\b(?:only|just) (?:the )?(?:quotas?|counters?)\b/;
const quotaTerms = /\b(?:quotas?|counters?|capacity|maximum|allowance|remaining|limits?|burst|rate|room|slots?)\b/;
const telemetryTerms = /\b(?:telemetry|(?:access|request|security) logs?|security events?|log sources?)\b/;
const resourceUnits =
	/(?:[kmgtp]i?b|bytes?|kilobytes?|megabytes?|gigabytes?|terabytes?|v?cpus?|cores?|millicores?|requests per second|rps)/;

const units = [
	"zero",
	"one",
	"two",
	"three",
	"four",
	"five",
	"six",
	"seven",
	"eight",
	"nine",
	"ten",
	"eleven",
	"twelve",
	"thirteen",
	"fourteen",
	"fifteen",
	"sixteen",
	"seventeen",
	"eighteen",
	"nineteen",
];
const tens = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const amount = `(?:-?\\d+(?:[.,]\\d+)*|${tens.join("|")})(?:[- ](?:${units.slice(1, 10).join("|")}))?|(?:${units.join("|")})`;
const countPattern = new RegExp(`(?<![\\w.-])(${amount})(?![\\w-])`, "g");
const leadingQuantity = new RegExp(`^(?:i need\\s+)?(?:${amount})\\s+[^?]+[.?!]?$`);
const measuredQuantity = new RegExp(`(?<![\\w.-])(?:${amount})\\s*(?:${resourceUnits.source})\\b`, "i");

function countValue(raw: string): number {
	if (/^-?\d/.test(raw)) return Number(raw.replace(/,(?=\d{3}\b)/g, ""));
	const [first, second] = raw.split(/[ -]/);
	const ten = tens.indexOf(first);
	return ten < 0 ? units.indexOf(first) : (ten + 2) * 10 + (second ? units.indexOf(second) : 0);
}

interface KindNames {
	exact: Set<string>;
	aliases: Map<string, Set<string>>;
	width: number;
}

let kindNames: KindNames | undefined;

function names(): KindNames {
	if (kindNames) return kindNames;
	const exact = new Set([...kindResolver.getAllKnownKinds(), "namespace"]);
	const aliases = new Map<string, Set<string>>();
	let width = 1;
	const add = (alias: string, key: string) => {
		const text = alias.replace(/[_-]+/g, " ");
		width = Math.max(width, text.split(" ").length);
		const keys = aliases.get(text) ?? new Set<string>();
		keys.add(key);
		aliases.set(text, keys);
	};
	for (const key of exact) {
		add(key, key);
		add(
			/[^aeiou]y$/.test(key) ? `${key.slice(0, -1)}ies` : /(?:s|sh|ch|x|z)$/.test(key) ? `${key}es` : `${key}s`,
			key,
		);
	}
	add("health check", "healthcheck");
	add("health checks", "healthcheck");
	for (const key of new Set(kindResolver.getKindsWithApiPaths())) {
		try {
			const list = kindResolver.resolveKind(key).paths.list.split("/").at(-1);
			if (list && /^[a-z0-9_-]+$/.test(list)) add(list, key);
		} catch {
			// A kind can have metadata without a usable list operation.
		}
	}
	kindNames = { exact, aliases, width };
	return kindNames;
}

function catalogQuotaKinds(text: string): { keys: string[]; ambiguous: boolean } {
	const { exact, aliases, width } = names();
	const tokens = text.toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
	const keys = new Set<string>();
	let ambiguous = false;
	for (let index = 0; index < tokens.length; ) {
		let length = Math.min(width, tokens.length - index);
		for (; length > 0; length--) {
			const phrase = tokens.slice(index, index + length).join(" ");
			if (exact.has(phrase)) {
				keys.add(phrase);
				break;
			}
			const candidates = aliases.get(phrase.replace(/[_-]+/g, " "));
			if (candidates) {
				ambiguous ||= candidates.size > 1;
				for (const key of candidates) keys.add(key);
				break;
			}
		}
		index += Math.max(length, 1);
	}
	return { keys: [...keys], ambiguous };
}

function requestedCategory(text: string): QuotaCategory | undefined {
	if (/\b(?:api(?:s| quotas?| counters?| limits?| rate)|rate (?:limits?|and burst)|throttling|burst)\b/.test(text))
		return "apis";
	if (/\bresources? (?:quotas?|counters?|limits?)\b|\b(?:quota|counters?) (?:for|of) resources\b/.test(text))
		return "resources";
	if (/\bobjects? (?:quotas?|counters?|capacity|limits?)\b/.test(text)) return "objects";
}

function namedInventory(text: string, selectedNamespace: string | undefined) {
	const explicit = [
		...text.matchAll(
			/\b(?:in |for |from )?(?:(?:the )?namespace ([\w.-]+)|in (?:the )?([\w.-]+)(?=\s+(?:namespace|inventory)\b)|visible in ([\w.-]+))/gi,
		),
	];
	const scope = explicit[0] ?? text.match(/\b([\w.-]+) inventory\b/i);
	if (explicit.length > 1) return { target: text };

	const name = scope?.slice(1).find(Boolean)?.replace(/[.]+$/, "");
	const namespace = /\b(?:selected|current|active) namespace\b/i.test(text)
		? selectedNamespace
		: name && !["the", "and", "namespace", "show", "first", "page", "list"].includes(name.toLowerCase())
			? name
			: undefined;
	return { namespace, target: scope ? text.replace(scope[0], " ") : text };
}

function inventoryRequest(text: string, selectedNamespace: string | undefined) {
	return /\binventory\b|\b(?:count|how many)\b.*\bvisible in\b/i.test(text)
		? namedInventory(text, selectedNamespace)
		: undefined;
}

function quotaTarget(text: string): string {
	return text
		.split(/\b(?:after|while|even if|on this token)\b/, 1)[0]
		.replace(/\b(?:selected|current|active|application|other) namespace\b/g, "")
		.replace(/\b(?:quota|quotas|counter|counters)\b/g, " ");
}

function exactQuotaKeys(label: string): string[] {
	const { exact, aliases } = names();
	return exact.has(label) ? [label] : [...(aliases.get(label.replace(/[_-]+/g, " ")) ?? [])];
}

function multiCounterCapacity(text: string): TenantQuotaIntent | undefined {
	const match =
		text.match(
			/^(?:please )?(?:(?:can|could|may) (?:i|we) (?:add|create|provision)|check capacity for|check (?:if|whether) (?:i|we) can (?:add|create|provision)) (.+)$/,
		) ?? text.match(/^would (.+) fit$/);
	const items = match?.[1].split(/,\s+(?:and\s+)?|\s+and\s+/);
	if (!items || items.length < 2) return;
	const demand = new RegExp(`^(${amount}|an?)\\s+(.+)$`);
	const checks = new Map<string, TenantQuotaCheck>();
	for (const item of items) {
		const part = item.match(demand);
		if (!part) return;
		const [, quantity, label] = part;
		const candidates = exactQuotaKeys(label.replace(/^`|`$/g, ""));
		if (candidates.length !== 1)
			return { clarification: "Provide an exact object quota key and quantity for each capacity check." };
		const canonical = candidates[0];
		const count = /^an?$/.test(quantity) ? 1 : countValue(quantity);
		const total = count + (checks.get(canonical)?.count ?? 0);
		if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(total))
			return { clarification: "Use a positive safe integer for the requested object count." };
		checks.set(canonical, { key: canonical, count: total });
	}
	const demands = [...checks.values()];
	if (demands.length === 1) return { query: { ...demands[0], category: "objects" } };
	return { query: { category: "objects", checks: demands } };
}

function combinedCounterEvidence(question: string, selectedNamespace?: string): TenantQuotaIntent | undefined {
	const [capacity, ...clauses] = question.split(
		/(?:,\s*(?:and\s+)?|\s+and\s+|;\s*|\s+then\s+)(?=(?:compare|verify|check|show|count|list|include)\b)/i,
	);
	if (!clauses.length) return;
	const base = resolveSingleQuotaIntent(capacity, undefined, undefined, selectedNamespace);
	if (!base || !("query" in base) || !base.query.key || base.query.count === undefined) return;
	const query = { ...base.query };
	for (const clause of clauses) {
		const text = clause.toLowerCase();
		const scope = inventoryRequest(clause, selectedNamespace);
		const verifiesLimits = /^(?:compare|verify|check)\b.*\b(?:configured limits?|both (?:quota )?endpoints)\b/.test(
			text,
		);
		const readsInventory = scope && /^(?:show|count|list|include|check)\b/.test(text);
		if (!verifiesLimits && !readsInventory) return;
		const { keys, ambiguous } = catalogQuotaKinds(quotaTarget((scope?.target ?? text).toLowerCase()));
		if (ambiguous || keys.some(key => key !== query.key))
			return { clarification: "Use the same exact object quota key for capacity, limits, and inventory." };
		if (verifiesLimits) {
			query.verifyLimits = true;
		} else if (readsInventory && !query.inventoryNamespace) {
			if (!scope.namespace) return { clarification: needInventory };
			query.inventoryNamespace = scope.namespace;
		} else {
			return;
		}
	}
	return { query };
}

export function resolveTenantQuotaIntent(
	question: string,
	last: TenantQuotaQuery | undefined,
	pendingCount: number | undefined,
	selectedNamespace?: string,
): TenantQuotaIntent | undefined {
	const text = question.trim().toLowerCase();
	if (!text || text.startsWith("/") || /[\n"'“”]/.test(text)) return;
	if (telemetryTerms.test(text) && !quotaTerms.test(text)) return;
	if (last?.checks && /^(?:refresh|recheck|retry)(?: (?:that|the (?:same )?(?:checks|request)))?[.!?]*$/.test(text))
		return { query: last };
	if (!/\b(?:then|also|and)\s+(?:create|provision|deploy|delete|remove|update|write|run)\b/.test(text)) {
		const compound =
			multiCounterCapacity(text.replace(/[.!?]+$/, "")) ??
			combinedCounterEvidence(question.trim(), selectedNamespace);
		if (compound) return compound;
	}
	return resolveSingleQuotaIntent(question, last, pendingCount, selectedNamespace);
}

function resolveSingleQuotaIntent(
	question: string,
	last: TenantQuotaQuery | undefined,
	pendingCount: number | undefined,
	selectedNamespace?: string,
): TenantQuotaIntent | undefined {
	const text = question.trim().toLowerCase();
	// Leave multi-step work, quoted examples and requests to make changes to ordinary tool selection.
	if (
		!text ||
		text.startsWith("/") ||
		/[\n"'“”]/.test(text) ||
		/\b(?:recommend(?:s|ed|ing|ations?)?|interpret(?:ing|ation)?|prioriti[sz]e|why)\b|\bwhat should\b/.test(text) ||
		/^(?:(?:can|could|would|will) you )?(?:please )?explain\b/.test(text) ||
		/\b(?:then|also|and)\s+(?:create|provision|deploy|delete|remove|update|write|list|show|check|run|explain|summarize|describe|tell|help)\b/.test(
			text,
		) ||
		/^(?:please\s+)?(?:create|provision|deploy|delete|remove|update|write|run|explain)\b/.test(text)
	)
		return;

	// An unqualified report has no inherited key or quantity.
	if (
		/^(?:please )?(?:(?:can|could|would|will) you (?:please )?)?(?:show(?: me)?|give(?: me)?|get(?: me)?|generate) (?:a |the |my |our )?(?:current )?(?:tenant(?:-wide)? )?quota report(?: please)?[.!?]*$/.test(
			text,
		)
	)
		return { query: {} };

	const scope = inventoryRequest(text, selectedNamespace);
	const target = quotaTarget(scope?.target ?? text);
	const exactKey =
		question.match(/`([A-Za-z0-9_./:{}-]+)`/)?.[1] ??
		text.match(/\b([a-z0-9_./:{}-]+) quota by (?:its |the )?exact key\b/)?.[1];
	const { keys: kinds, ambiguous } = exactKey ? { keys: [exactKey], ambiguous: false } : catalogQuotaKinds(target);
	const categoryHint = requestedCategory(text);
	const verifyLimits =
		/\bcompare again\b|\bboth (?:quota )?endpoints\b|\b(?:compare|verify)\b.*\bconfigured limits?\b/.test(text) ||
		/\busage (?:vs\.?|versus|against) (?:(?:its|the) )?configured limits?\b/.test(text);
	const quota = quotaTerms.test(text);
	const capacity = /\b(?:fits?|add|need|provision|create|room|capacity|reduce|more)\b/.test(text);
	const quantifiedKind = kinds.length === 1 && leadingQuantity.test(text);
	const countOnly =
		/^(?:(?:what|how) about|and|(?:can|could|would|do) (?:i|we|\w+)|count|reduce|check capacity|what if)\b/.test(
			text,
		);
	const numbers =
		capacity || countOnly || quantifiedKind
			? [...target.matchAll(countPattern)].map(match => countValue(match[1]))
			: [];
	const count =
		numbers.length === 1
			? numbers[0]
			: numbers.length === 0 && /\b(?:add|create|provision) an?\b/.test(text)
				? 1
				: undefined;
	if ((capacity || countOnly || quantifiedKind) && measuredQuantity.test(target))
		return {
			clarification:
				"Use an object count for object capacity. Which exact object quota key and quantity should I check?",
		};
	if (numbers.length > 1) return;

	const bare = text.replace(/[.?!]+$/g, "").replace(/^the | please$/g, "");
	const bareKind = kinds.length > 0 && (names().exact.has(bare) || names().aliases.has(bare.replace(/[_-]+/g, " ")));
	const relative =
		count !== undefined &&
		countOnly &&
		(/\b(?:more|fit|now|anyway|room|capacity|counter|same quota|reduce)\b/.test(text) ||
			new RegExp(`^(?:(?:what|how) about (?:just )?|and )?(?:${amount})[?!.]*$`).test(text));
	const refresh =
		/^(?:now )?(?:refresh|recheck|retry|compare again)\b|^check (?:after|the same request|just quota)\b/.test(text);
	const overview =
		!kinds.length &&
		/^(?:(?:now|please) )?(?:(?:can|could|would|will) you (?:please )?)?(?:show(?: me)?|read|give(?: me)?|list|check|get(?: me)?) (?:(?:all|the|my|current) )*(?:tenant(?:-wide)? quotas?|(?:objects?|resources?|apis?) (?:quotas?|counters?|limits?))\b/.test(
			text,
		);
	const category = !overview && refresh && categoryHint === last?.category ? undefined : categoryHint;
	const relevant =
		overview ||
		scope ||
		verifyLimits ||
		(relative && (last || kinds.length > 0 || /\b(?:add|fit|capacity|more)\b/.test(text))) ||
		((refresh || counterOnly.test(text)) && last) ||
		(bareKind && (last || pendingCount !== undefined)) ||
		((quota || capacity || /\binstead\b/.test(text)) && kinds.length > 0) ||
		(quantifiedKind && numbers.length === 1);

	if (!relevant) return;
	if (ambiguous && (bareKind || kinds.length > 1)) return { clarification: "Which exact quota key should I check?" };
	if (kinds.length > 1) return;
	const key = kinds[0];
	if (scope && (!scope.namespace || !key)) return { clarification: needInventory };

	const selection = key
		? { key, category: category ?? (exactKey ? undefined : ("objects" as const)) }
		: category
			? { category }
			: overview
				? {}
				: { key: last?.key, category: last?.category };
	const quantity =
		counterOnly.test(text) || scope
			? undefined
			: (count ??
				(bareKind ? pendingCount : undefined) ??
				(!key && !category && !overview && refresh && !verifyLimits && !/\b(?:usage|quota) only\b/.test(text)
					? last?.count
					: undefined));
	if (quantity !== undefined && (!Number.isSafeInteger(quantity) || quantity < 1))
		return { clarification: "Use a positive safe integer for the requested object count." };
	if (quantity !== undefined && !selection.key) return { clarification: needSelection, pendingCount: quantity };
	if (quantity !== undefined && selection.category && selection.category !== "objects")
		return { clarification: needObject };
	if (verifyLimits && !selection.key) return { clarification: "Which exact quota key should I compare?" };
	return {
		query: {
			...selection,
			...(quantity === undefined ? {} : { count: quantity }),
			...(verifyLimits ? { verifyLimits: true } : {}),
			...(scope ? { inventoryNamespace: scope.namespace } : {}),
		},
	};
}

export function constrainQuotaArguments(
	question: string,
	input: TenantQuotaQuery,
	selectedNamespace?: string,
): TenantQuotaQuery {
	const query = { ...input };
	delete query.inventoryNamespace;
	const text = question.toLowerCase();
	const bare = text
		.trim()
		.replace(/[.?!]+$/g, "")
		.replace(/^the | please$/g, "");
	const canonical = exactQuotaKeys(bare);
	if (canonical.length === 1 && query.key) return { key: canonical[0], category: "objects" };
	const scope = inventoryRequest(text, selectedNamespace);
	if (scope?.namespace && query.key && (!query.category || query.category === "objects")) {
		const named = catalogQuotaKinds(quotaTarget(scope.target));
		const requested = catalogQuotaKinds(query.key);
		if (named.keys.length === 1 && requested.keys.length === 1 && named.keys[0] === requested.keys[0])
			return { key: named.keys[0], category: "objects", inventoryNamespace: scope.namespace };
	}
	if (measuredQuantity.test(text) || counterOnly.test(text)) {
		delete query.count;
		delete query.followUp;
	}
	return query;
}
