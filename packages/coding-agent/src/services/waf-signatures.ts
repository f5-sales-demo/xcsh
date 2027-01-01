export type ReadApi = ((path: string, body?: JsonObject) => Promise<unknown>) & {
	legacyWafEvidence?: boolean;
};
export type JsonObject = Record<string, unknown>;

export function object(value: unknown): JsonObject {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function array(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function strings(value: unknown): string[] {
	return array(value).filter((item): item is string => typeof item === "string");
}

export function normalizeAttackType(value: unknown): string {
	return String(value)
		.toUpperCase()
		.replace(/^ATTACK_TYPE_/, "")
		.replace(/[^A-Z0-9]+/g, "_");
}

export interface Signature {
	id: string;
	name: string;
	accuracy: string;
	risk: string;
	attack_type: string;
	systems: string[];
	references: string[];
	description?: string;
	last_update?: string;
}

export const exactCve = /^CVE-\d{4}-\d{4,}$/i;
const cveTokens = /\bCVE-\d{4}-\d{4,}\b/gi;

const signatureField = /(?:^|\s)(name|description|risk|accuracy|attack[_ -]?type|systems?|references?):\s*/g;
export const isSignatureFilter = /^(?:name|description|risk|accuracy|attack[_ -]?type|systems?|references?):/i;

export class CatalogSnapshot {
	readonly signatureCves = new Map<string, string[]>();
	readonly byId = new Map<string, Signature>();
	readonly byCve = new Map<string, Signature[]>();
	readonly entries: Signature[] = [];
	constructor(
		readonly version: string,
		records: unknown[],
	) {
		for (const raw of records) {
			const row = object(raw);
			const id = String(row.id ?? "");
			if (!/^\d+$/.test(id) || typeof row.name !== "string" || this.byId.has(id))
				throw Error("Invalid or duplicate F5 signature record");
			const signature: Signature = {
				id,
				name: row.name,
				accuracy: String(row.accuracy ?? ""),
				risk: String(row.risk ?? ""),
				attack_type: String(row.attack_type ?? ""),
				systems: strings(row.systems),
				references: strings(row.references),
				description: typeof row.description === "string" ? row.description : undefined,
				last_update: typeof row.last_update === "string" ? row.last_update : undefined,
			};
			this.byId.set(id, signature);
			this.entries.push(signature);
			const explicit = [signature.name, ...signature.references].join(" ").toUpperCase().match(cveTokens) ?? [];
			const text = signature.description?.toUpperCase().match(cveTokens) ?? [];
			this.signatureCves.set(id, [...new Set([...explicit, ...text])]);
			for (const cve of new Set(explicit)) {
				const group = this.byCve.get(cve) ?? [];
				group.push(signature);
				this.byCve.set(cve, group);
			}
		}
	}
	find(query: string): Signature[] {
		const q = query.trim().toLowerCase();
		if (!q) return this.entries;
		if (exactCve.test(q)) return this.byCve.get(q.toUpperCase()) ?? [];
		if (/^\d+$/.test(q)) {
			const row = this.byId.get(q);
			return row ? [row] : [];
		}
		const fields = [...q.matchAll(signatureField)];
		return this.entries.filter(signature => {
			if (!fields.length) {
				return [
					signature.name,
					signature.description ?? "",
					signature.attack_type,
					signature.risk,
					signature.accuracy,
					...signature.systems,
					...signature.references,
				].some(value => value.toLowerCase().includes(q));
			}
			return fields.every((field, index) => {
				const key = field[1];
				const value = q
					.slice(field.index + field[0].length, fields[index + 1]?.index)
					.trim()
					.replace(/^["']|["']$/g, "");
				if (!value) return false;
				if (key === "risk" || key === "accuracy") return signature[key].toLowerCase() === value;
				if (key?.startsWith("attack"))
					return normalizeAttackType(signature.attack_type).includes(normalizeAttackType(value));
				const values =
					key === "name"
						? [signature.name]
						: key === "description"
							? [signature.description ?? ""]
							: key?.startsWith("system")
								? signature.systems
								: signature.references;
				return values.some(item => item.toLowerCase().replaceAll("_", " ").includes(value.replaceAll("_", " ")));
			});
		});
	}
}

/** One credential-bound snapshot per tool instance. A late refresh cannot replace a newer context. */
export class SignatureCatalog {
	private snapshot?: { key: string; catalog: CatalogSnapshot };
	private revision = 0;
	async refresh(key: string, read: ReadApi): Promise<CatalogSnapshot> {
		const revision = ++this.revision;
		const prior = this.snapshot?.key === key ? this.snapshot.catalog : undefined;
		const response = object(
			await read(`/api/waf/attack-signatures${prior ? `?known_version=${encodeURIComponent(prior.version)}` : ""}`),
		);
		if (response.not_modified === true) {
			if (!prior || (response.version && response.version !== prior.version))
				throw Error("F5 returned an unmatched catalog version");
			return prior;
		}
		if (typeof response.version !== "string" || !response.version || !Array.isArray(response.attack_signatures))
			throw Error("Incomplete F5 signature catalog response");
		const catalog = new CatalogSnapshot(response.version, response.attack_signatures);
		if (revision === this.revision) this.snapshot = { key, catalog };
		return catalog;
	}
}

export const signatureOperations = ["policy", "coverage", "catalog", "research", "observed"] as const;
export type SignatureOperation = (typeof signatureOperations)[number];

export interface WafRequestScope {
	path?: string;
	host?: string;
	method?: string;
}

export interface SignatureRequest {
	operation?: SignatureOperation;
	request?: WafRequestScope;
	query: string;
	coverage?: boolean;
	scope?: CoverageScope;
	nickname?: boolean;
	show?: boolean;
	application?: string;
	previous?: boolean;
	publicOnly?: boolean;
	defaultPolicy?: boolean;
	applicationRequired?: boolean;
	observed?: boolean;
	page?: number;
	size?: 10 | 50 | 100;
	evidence?: EvidenceRequest;
}

export type CoverageScope = "http" | "cdn" | "load-balancers";
export const log4jFamily = /^(?:Apache\s+)?Log4j(?:\s*2)?$/i;

export interface EvidenceRequest {
	requestId: string;
	start: string;
	end: string;
}

function parseEvidenceCommand(words: string[]): SignatureRequest {
	const usage = "Use /signatures evidence --app NAME --request-id ID --start UTC --end UTC.";
	const values = new Map<string, string>();
	for (let i = 0; i < words.length; i += 2) {
		const option = words[i]!;
		const value = words[i + 1];
		if (
			!["--app", "--request-id", "--start", "--end"].includes(option) ||
			!value ||
			value.startsWith("--") ||
			values.has(option)
		)
			throw Error(usage);
		values.set(option, value);
	}
	const application = values.get("--app");
	const requestId = values.get("--request-id");
	const start = values.get("--start");
	const end = values.get("--end");
	if (!application || !requestId || !start || !end) throw Error(usage);
	return { query: "", application, evidence: { requestId, start, end } };
}

export function parseSignatureCommand(args: string): SignatureRequest {
	const words = args.trim().split(/\s+/).filter(Boolean);
	if (words[0] === "evidence") return parseEvidenceCommand(words.slice(1));
	const action = ["list", "search", "show", "coverage", "policy", "qualify"].includes(words[0] ?? "")
		? words.shift()
		: undefined;
	if (action === "qualify") {
		const options = words.slice(0, 8);
		const request = parseEvidenceCommand(options);
		const query = words.slice(8).join(" ");
		if (!/^\d+$/.test(query) && !query.split(/\s*,\s*/).every(id => exactCve.test(id)))
			throw Error("Supply the exact CVE or signature ID after the request evidence.");
		return { ...request, query, operation: "coverage", coverage: true };
	}
	let page = 1;
	let size: 10 | 50 | 100 = 10;
	const terms: string[] = [];
	let application: string | undefined;
	let scope: CoverageScope | undefined;
	while (words.length) {
		const word = words.shift()!;
		if (word === "--page" || word === "--size") {
			const value = Number(words.shift());
			if (word === "--size") {
				if (value !== 10 && value !== 50 && value !== 100) throw Error("Use --size 10, 50 or 100.");
				size = value;
			} else {
				if (!Number.isSafeInteger(value) || value < 1) throw Error("Use --page N with a positive integer.");
				page = value;
			}
		} else if (word === "--app") {
			application = words.shift();
			if ((action !== "coverage" && action !== "policy") || !application || application.startsWith("--"))
				throw Error("Use --app NAME with coverage or policy.");
		} else if (word === "--scope") {
			const value = words.shift();
			if (
				(action !== "coverage" && action !== "policy") ||
				(value !== "http" && value !== "cdn" && value !== "load-balancers")
			)
				throw Error("Use --scope http, cdn or load-balancers with coverage.");
			scope = value;
		} else if (word.startsWith("--")) throw Error(`Unknown /signatures option ${word}`);
		else terms.push(word);
	}
	const query = terms.join(" ");
	if (action === "policy") {
		if (query) throw Error("Use /signatures policy --app NAME or --scope http|cdn|load-balancers.");
		return { query, operation: "policy", application, scope, applicationRequired: !scope };
	}
	if (action === "show" && !/^\d+$/.test(query)) throw Error("Use /signatures show SIGNATURE_ID.");
	if ((action === "coverage" || action === "search") && !query)
		throw Error("Supply a CVE, signature ID or search term.");
	return {
		query,
		page,
		size,
		coverage: action === "coverage",
		...(scope && { scope }),
		nickname: action === "coverage" && !isSignatureFilter.test(query),
		application,
		show: action === "show",
	};
}

const applicationName = "[a-z0-9][a-z0-9_.-]*(?:/[a-z0-9][a-z0-9_.-]*)?";
const requestUuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const utcInstant = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z";

function policyIntent(text: string): SignatureRequest | undefined {
	if (
		/^(?:what (?:is|are)|show(?: me)?|describe|explain) (?:the )?(?:documented )?default(?: WAF)? (?:policy|settings|accuracy selection)$/i.test(
			text,
		)
	)
		return { query: "", operation: "policy", defaultPolicy: true };

	const where = new RegExp(
		`\\s+(?:on|for)\\s+(?:(?:the|my|our)\\s+)?(?:(HTTP|CDN) (?:load[ -]balancer |listener )?)?(${applicationName})$`,
		"i",
	).exec(text);
	const name = where?.[2];
	const application = name && !/^(?:it|this|that|here|them)$/i.test(name) ? name : undefined;
	const kind = where?.[1]?.toLowerCase();
	const scope = kind === "http" || kind === "cdn" ? kind : undefined;
	const question = where ? text.slice(0, where.index) : text;
	if (
		/^(?:what|which) (?:app )?firewall (?:is )?(?:attached|applied|used)(?: here)?$/i.test(question) ||
		/^(?:is|does) (?:this |that |the )?(?:waf|it) (?:in |set to |run in |use )?(?:blocking|monitoring)(?: (?:or|versus) (?:blocking|monitoring))?(?: mode)?$/i.test(
			question,
		) ||
		/^(?:what|which) (?:mode is (?:this |the )?waf in|waf mode is (?:configured|active))$/i.test(question) ||
		/^(?:which|what) accuracy (?:tiers|levels|actions) (?:are )?(?:enabled|selected|configured|active)$/i.test(
			question,
		) ||
		/^what (?:does|is) (?:high|medium|low)(?: accuracy)? (?:do|set to)$/i.test(question)
	)
		return {
			query: "",
			operation: "policy",
			applicationRequired: true,
			...(application ? { application } : { previous: true }),
			...(scope && { scope }),
		};
}

function relatedSignatureIntent(text: string): SignatureRequest | undefined {
	const kind =
		/^(?:check|try|use|what about) (?:the )?(http|cdn)(?: (?:load[ -]balancer|listener|one))?(?: instead)?$/i
			.exec(text)?.[1]
			?.toLowerCase();
	if (kind === "http" || kind === "cdn")
		return { query: "", coverage: true, previous: true, applicationRequired: true, scope: kind };

	const route =
		/^(?:what about|check|how about)(?: (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS))? `?(\/[^\s`?#]*)`?(?: (?:on|at) ([a-z0-9.-]+))?$/i.exec(
			text,
		);
	if (route)
		return {
			query: "",
			coverage: true,
			previous: true,
			applicationRequired: true,
			request: {
				path: route[2],
				...(route[1] && { method: route[1].toUpperCase() }),
				...(route[3] && { host: route[3] }),
			},
		};

	if (
		/^is (?:it|this|that) (?:protected|staged|excluded|covered)(?: or (?:staged|excluded))?$/i.test(text) ||
		/^(?:would|will|does) (?:the )?(?:waf|it) (?:block|report|log) (?:it|this|that)(?: or (?:just )?(?:log|report|monitor)(?: it)?)?$/i.test(
			text,
		)
	)
		return { query: "", coverage: true, previous: true, applicationRequired: true };

	if (
		/^would (?:our|the|f5'?s?) default(?: policy)? (?:select|include|pick up) (?:this|that|the) signature$/i.test(
			text,
		)
	)
		return { query: "", operation: "catalog", previous: true, defaultPolicy: true };

	if (!/^has (?:(?:the )?waf|it) (?:actually )?blocked (?:this|that|it)(?:\s|$)/i.test(text)) return;
	const match = new RegExp(
		`^has (?:(?:the )?waf|it) (?:actually )?blocked (?:this|that|it)(?: on (${applicationName}))?(?: (?:for|with) (?:request )?(?:UUID )?(${requestUuid})(?:,)? (?:from|between) (${utcInstant}) (?:to|and) (${utcInstant}))?$`,
		"i",
	).exec(text);
	if (!match) return;
	const [, application, requestId, start, end] = match;
	return {
		query: "",
		observed: true,
		...(application && { application }),
		...(requestId && start && end && { evidence: { requestId, start, end }, previous: !application }),
	};
}

export function parseSignatureIntent(input: string): SignatureRequest | undefined {
	const text = input
		.trim()
		.replace(/[?!.]+$/, "")
		.replace(/\blaod(?= +balancers?\b)/gi, "load"); // codespell:ignore laod
	if (
		text.length > 360 ||
		/[\n;]/.test(text) ||
		/\b(?:git|gpg|email|function|method|commit|cryptographic|digital) signatures?\b/i.test(text)
	)
		return;
	// Broad inventory stays with the inventory tools. Specific attachment questions use WAF policy.
	const policy = policyIntent(text);
	if (policy) return policy;
	const related = relatedSignatureIntent(text);
	if (related) return related;
	if (/^does (?:that|it|this) (?:change|differ) (?:on|by|across) (?:any |the )?routes?$/i.test(text))
		return { query: "", coverage: true, previous: true, applicationRequired: true };
	const followup = /^what about (.+)$/i.exec(text)?.[1];
	if (
		followup &&
		/^(?:(?:version )?v?\d+(?:\.\d+)+|(?:the )?(?:whole )?(?:apache )?log4j(?:\s*2)?(?: family)?)$/i.test(followup)
	)
		return {
			query: followup.replace(/^(?:version |(?:the )?(?:whole )?)/i, "").replace(/ family$/i, ""),
			previous: true,
			nickname: true,
		};

	const resource = `(${applicationName})`;
	const listenerType = "(?:(HTTP|CDN)\\s+)?load[ -]balancers?";
	const action = "(?:protected|block|detect|cover(?:ed)?|report|monitor|log)";
	const listenerAfterName = new RegExp(
		`\\b(?:is|are|does|would|can)\\s+(?:(?:the|my|our|this|these)\\s+)*${resource}\\s+${listenerType}\\s+${action}\\b`,
		"i",
	).exec(text);
	const listenerBeforeName = new RegExp(
		`\\b${listenerType}\\s+(?:named\\s+|(?!and\\s|or\\s))${resource}\\s+${action}\\b`,
		"i",
	).exec(text);
	const listener = new RegExp(`\\b${listenerType}\\b`, "i").exec(text);
	const listenerAction = new RegExp(`\\b${listenerType}\\s+(?:(?:is|are)\\s+)?${action}\\b`, "i").exec(text);
	const comparison = /^compare WAF coverage on ([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?) for (.+)$/i.exec(text);
	const policyQuestion = /\bwhat does that mean for (.+) on ([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?)$/i.exec(text);
	const defaultPolicy =
		/^which signatures cover (.+?)\?\s*(?:would|does) (?:our|the) default policy (?:pick them up|select them|include them)$/i.exec(
			text,
		);
	if (defaultPolicy) {
		const query = vulnerabilityDescription(defaultPolicy[1]!);
		if (query) return { query, nickname: true, defaultPolicy: true };
	}
	const named =
		new RegExp(`^does\\s+(?:the\\s+)?${resource}\\s+(?:cover|protect|detect|block)\\b`, "i").exec(text) ??
		new RegExp(`\\b(?:waf|coverage)\\s+(?:on|for)\\s+(?:the\\s+)?${resource}(?=\\s|$)`, "i").exec(text);
	const name =
		listenerAfterName?.[1] ?? listenerBeforeName?.[2] ?? comparison?.[1] ?? policyQuestion?.[2] ?? named?.[1];
	const application =
		name && !/^(?:the|my|our|this|these|it|them|all|http|cdn|f5|xc|waf|load)$/i.test(name) ? name : undefined;
	const kind = (
		listenerAfterName?.[2] ??
		listenerBeforeName?.[1] ??
		listenerAction?.[1] ??
		listener?.[1]
	)?.toLowerCase();
	const scope: CoverageScope | undefined =
		kind === "http" || kind === "cdn"
			? kind
			: listener || (application && !application.includes("/"))
				? "load-balancers"
				: undefined;
	const coverage =
		Boolean(application || listenerAction) ||
		/\b(?:am I|are (?:we|my (?:apps|applications)|our (?:apps|applications))) (?:protected|covered)\b|\b(?:my|our) (?:WAF|applications?|apps?) (?:protect|block)/i.test(
			text,
		);
	const lookup =
		/^(?:which|is there|do (?:we|you|I) have|does (?:F5|XC|the WAF) have|find|look up|show|list|search for)\b.{0,80}\bsignatures?\b/i.test(
			text,
		);
	const aliasQuestion =
		/^which CVEs? (?:are |is )?(?:called|named|known as|concerns?) (.+?)(?:[?.]\s+|,\s*(?=(?:please\s+)?cite\b)|$)/i.exec(
			text,
		);
	const publicLookup =
		/^(?:which|what(?: is| are)?|find|look up|show|list|search for|compare)\b.*\bCVEs?\b/i.test(text) ||
		exactCve.test(text);
	// Public sources are a different request from a signature lookup or coverage check.
	const asksForSources =
		/\b(?:search (?:the )?web|web search|sources?|citations?|cite|according to)\b|https?:\/\/|\bsite:/i.test(text);
	if (!coverage && !lookup && (!publicLookup || (asksForSources && !aliasQuestion))) return;
	const scoped = {
		...(scope && { scope }),
		...(application && { application }),
		...(coverage && listener && !application && !/balancers$/i.test(listener[0]) && { applicationRequired: true }),
	};
	const publicOnly = !coverage && !lookup && publicLookup;
	const accuracy = /\b(low|medium|high)[ -]accuracy\b/i.exec(text)?.[1];
	const risk = /\b(low|medium|high)[ -]risk\b/i.exec(text)?.[1];
	if (lookup && (accuracy || risk)) {
		const attack = /\bsignatures?\s+for\s+(.+)$/i.exec(text)?.[1];
		const query = [accuracy && `accuracy:${accuracy}`, risk && `risk:${risk}`, attack && `attack_type:${attack}`]
			.filter(Boolean)
			.join(" ");
		return { query, coverage, nickname: false, ...scoped };
	}

	const ids = [...new Set(text.toUpperCase().match(cveTokens) ?? [])];
	const id = ids.join(", ") || (lookup || coverage ? text.match(/\b\d{9}\b/)?.[0] : undefined);
	if (id && id.length <= 200 && !/\b(?:CVSS|CWE[- ]\d+|KEV|published|known.exploited)\b/i.test(text))
		return { query: id, coverage, ...(publicOnly && { publicOnly, nickname: true }), ...scoped };
	if (
		/^(?:am I protected|are we protected|is there a signature)(?: (?:against|for|from) (?:it|this|that))?$/i.test(
			text,
		) ||
		(listener && /\bprotected(?: (?:against|for|from) (?:it|this|that))?$/i.test(text))
	)
		return { query: "", coverage, previous: true, ...scoped };

	const prefix = coverage
		? /\b(?:protected|protects?|blocks?|detects?|covers?|covered|reports?|monitors?|logs?)\s+(?:(?:against|from|for)\s+)?(.+)$/i
		: /\bsignatures?\s+(?:available\s+)?(?:to\s+(?:block|detect|prevent)|for|against|about|called|named|cover)\s+(.+)$/i;
	const publicTerms =
		aliasQuestion?.[1] ??
		text
			.replace(/^(?:find|look up|show|list|search for|compare)\s+/i, "")
			.replace(/^CVEs? for\s+/i, "")
			.replace(/\s+and WAF coverage\s+(?:on|for)\s+.+$/i, "");
	const rawTarget =
		comparison?.[2] ?? policyQuestion?.[1] ?? text.match(prefix)?.[1] ?? (publicLookup ? publicTerms : "");
	const target = vulnerabilityDescription(
		rawTarget
			.replace(/\s+on\s+(?:(?:my|our|the)\s+)?(?:(?:http|cdn)\s+)?load[ -]balancers?\b.*$/i, "")
			.replace(/\s+or\s+(?:just\s+)?(?:log|report|monitor)(?:\s+(?:it|this|that))?$/i, ""),
	);
	if (target) return { query: target, coverage, nickname: true, ...(publicOnly && { publicOnly }), ...scoped };
	if (!coverage && lookup && /\bsignatures?$/i.test(text)) return { query: "" };
}

export async function publishedRecord(id: string, signal?: AbortSignal): Promise<unknown> {
	const timeout = AbortSignal.timeout(7000);
	const response = await fetch(`https://cveawg.mitre.org/api/cve/${encodeURIComponent(id)}`, {
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		redirect: "error",
	});
	if (response.status === 404) return undefined;
	if (!response.ok) throw Error(`CVE Services returned HTTP ${response.status}`);
	return response.json();
}
export function publishedCna(record: unknown, id: string): JsonObject | undefined {
	const r = object(record),
		meta = object(r.cveMetadata);
	if (meta.state === "PUBLISHED" && meta.cveId === id) return object(object(r.containers).cna); // codespell:ignore cna
}

/** Public research receives only the vulnerability terms, never an application or namespace qualifier. */
export function vulnerabilityDescription(input: string): string {
	const terms = input
		.trim()
		.split(
			/\s+(?:(?:in|on|for|at|within|under)\s+(?:(?:my|our|the|this|a)\s+)?(?:namespace|tenant|context|application|app|load balancer|cluster|site|environment)\b|(?:in|on|at)\s+(?:my|our)\b|--(?:app|namespace)\b)/i,
		)[0]!
		.replace(/^the\s+/i, "")
		.replace(
			/(?:\s+(?:vulnerability|vulnerabilities|vulnerabil(?:ty|lity|tiy)s?|vulnerabilties|vuln?erabilty|vulns?|CVEs?|exploits?|attacks?))+$/i, // codespell:ignore vulnerabilties
			"",
		)
		.replace(/^["'“]|["'”]$/g, "")
		.trim();
	return terms.length <= 200 && /^[\p{L}\p{N}][\p{L}\p{N} .,()_+:>='-]*$/u.test(terms) ? terms : "";
}

/** Remove bound resource names before passing a query to any public provider. */
export function publicVulnerabilityQuery(input: string, privateValues: (string | undefined)[]): string {
	let query = input;
	for (const value of privateValues) {
		if (!value) continue;
		for (const part of new Set([value, value.split("/").at(-1)!])) {
			if (!part || /^CVE-\d{4}-\d{4,}$/i.test(part)) continue;
			query = query.replace(
				new RegExp(`(?<![\\p{L}\\p{N}_.-])${RegExp.escape(part)}(?![\\p{L}\\p{N}_.-])`, "giu"),
				"",
			);
		}
	}
	if (
		/https?:|\b(?:bearer\s+|(?:api[_ -]?key|authorization|password|token)\s*[:=])|\b(?:sk|eyJ)[-_][a-z0-9_-]{15,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/i.test(
			query,
		)
	)
		return "";
	return vulnerabilityDescription(query.replace(/\s+/g, " ").trim());
}
