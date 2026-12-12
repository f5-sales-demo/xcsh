export type ReadApi = (path: string) => Promise<unknown>;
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

class CatalogSnapshot {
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
			const cves = JSON.stringify(raw).toUpperCase().match(cveTokens) ?? [];
			for (const cve of new Set(cves)) {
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
		const field = /^(name|risk|accuracy|attack[_ -]?type|systems?):\s*(.+)$/i.exec(q);
		return this.entries.filter(s => {
			if (!field)
				return [s.name, s.attack_type, s.risk, s.accuracy, ...s.systems].some(v => v.toLowerCase().includes(q));
			const [, key, needle] = field;
			if (key === "risk" || key === "accuracy") return s[key].toLowerCase() === needle;
			const values = key === "name" ? [s.name] : key?.startsWith("system") ? s.systems : [s.attack_type];
			return values.some(v => v.toLowerCase().includes(needle!));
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

export interface SignatureRequest {
	query: string;
	coverage?: boolean;
	nickname?: boolean;
	show?: boolean;
	application?: string;
	previous?: boolean;
	page?: number;
	size?: number;
}

export function parseSignatureCommand(args: string): SignatureRequest {
	const words = args.trim().split(/\s+/).filter(Boolean);
	const action = ["list", "search", "show", "coverage"].includes(words[0] ?? "") ? words.shift() : undefined;
	let page = 1,
		size = 10;
	const terms: string[] = [];
	let application: string | undefined;
	while (words.length) {
		const word = words.shift()!;
		if (word === "--page" || word === "--size") {
			const value = Number(words.shift());
			if (!Number.isSafeInteger(value) || value < 1 || (word === "--size" && ![10, 50, 100].includes(value)))
				throw Error("Use --page N and --size 10, 50 or 100.");
			if (word === "--size") size = value;
			else page = value;
		} else if (word === "--app") {
			application = words.shift();
			if (action !== "coverage" || !application || application.startsWith("--"))
				throw Error("Use --app NAME with coverage.");
		} else if (word.startsWith("--")) throw Error(`Unknown /signatures option ${word}`);
		else terms.push(word);
	}
	const query = terms.join(" ");
	if (action === "show" && !/^\d+$/.test(query)) throw Error("Use /signatures show SIGNATURE_ID.");
	if ((action === "coverage" || action === "search") && !query)
		throw Error("Supply a CVE, signature ID or search term.");
	return {
		query,
		page,
		size,
		coverage: action === "coverage",
		nickname: action === "coverage" && !query.includes(":"),
		application,
		show: action === "show",
	};
}

export function parseSignatureIntent(input: string): SignatureRequest | undefined {
	const text = input.trim().replace(/[?!.]+$/, "");
	if (
		text.length > 360 ||
		/[\n;]/.test(text) ||
		/\b(?:git|gpg|email|function|method|commit|cryptographic|digital) signatures?\b/i.test(text)
	)
		return;
	const coverage =
		/\b(?:am I|are (?:we|my (?:apps|applications)|our (?:apps|applications))) protected\b|\b(?:my|our) (?:WAF|applications?|apps?) (?:protect|block)/i.test(
			text,
		);
	const lookup =
		/\b(?:is there|do (?:we|you|I) have|does (?:F5|XC|the WAF) have|find|look up|show|list|search for)\b.{0,60}\bsignatures?\b/i.test(
			text,
		);
	if (!coverage && !lookup) return;
	const ids = [...new Set(text.toUpperCase().match(cveTokens) ?? [])];
	if (ids.length > 1) return;
	const id = ids[0] ?? text.match(/\b\d{9}\b/)?.[0];
	if (id) return { query: id, coverage };
	const target = text.match(
		/\b(?:against|from|for|about|called|named)\s+(?:the\s+)?["'\x60]?([\w.+-]{2,80})["'\x60]?(?:\s+(?:vulnerability|CVE|exploit))?$/i,
	)?.[1];
	if (
		/^(?:am I protected|are we protected|is there a signature)(?: (?:against|for|from) (?:it|this|that))?$/i.test(
			text,
		)
	)
		return { query: "", coverage, previous: true };
	if (target) return { query: target, coverage, nickname: true };
	if (coverage || /\bsignature\s+(?:for|against)\b/i.test(text)) return;
	if (/\bsignatures?$/i.test(text)) return { query: "" };
}

interface Source {
	title: string;
	url: string;
	snippet?: string;
}
type LookupRecord = (id: string) => Promise<unknown>;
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

export async function resolveNickname(
	alias: string,
	search: (alias: string) => Promise<Source[]>,
	record: LookupRecord,
): Promise<{ cve?: string; note: string }> {
	const clarify = "Provide the product, vendor advisory or CVE to identify this nickname.";
	try {
		const sources = await search(alias);
		const candidates = new Set<string>();
		for (const source of sources.slice(0, 10)) {
			for (const id of `${source.title} ${source.snippet ?? ""} ${source.url}`.toUpperCase().match(cveTokens) ?? [])
				candidates.add(id);
		}
		if (candidates.size > 8) return { note: clarify };
		const verified: string[] = [];
		const aliasPattern = `(?<![\\w.-])${RegExp.escape(alias)}(?![\\w-])`;
		const namesAlias = new RegExp(aliasPattern, "iu");
		const explicitAlias = new RegExp(`\\b(?:known as|called|nicknamed|dubbed|aka)\\s+["'“]?${aliasPattern}`, "iu");
		for (const id of candidates) {
			const authority = publishedCna(await record(id), id);
			if (!authority) continue;
			const descriptions = array(authority.descriptions).map(v => object(v).value);
			const refs = array(authority.references).map(object);
			const advisoryUrls = refs.filter(ref => array(ref.tags).includes("vendor-advisory")).map(ref => ref.url);
			if (
				namesAlias.test(String(authority.title ?? "")) ||
				descriptions.some(text => typeof text === "string" && explicitAlias.test(text)) ||
				refs.some(ref => typeof ref.name === "string" && namesAlias.test(ref.name)) ||
				sources.some(
					s =>
						advisoryUrls.includes(s.url) &&
						namesAlias.test(s.title) &&
						`${s.title} ${s.snippet ?? ""} ${s.url}`.toUpperCase().match(cveTokens)?.includes(id),
				)
			)
				verified.push(id);
		}
		if (verified.length === 1)
			return {
				cve: verified[0],
				note: `${alias} maps to ${verified[0]} (published CVE Numbering Authority record).`,
			};
		return { note: clarify };
	} catch (err) {
		return {
			note: `${(err instanceof Error ? err.message : "Nickname lookup unavailable").replace(/[.!]+$/, "")}. ${clarify}`,
		};
	}
}
