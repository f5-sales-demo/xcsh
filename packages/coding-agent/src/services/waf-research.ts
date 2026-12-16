import { mapWithConcurrencyLimit } from "../task/parallel";
import type { SearchResponse } from "../web/search/types";
import {
	array,
	type CatalogSnapshot,
	exactCve,
	type JsonObject,
	object,
	publishedCna,
	type Signature,
} from "./waf-signatures";

const keywordUrl = "https://search.cve.org/search";
const searchLimit = 50;
const verificationLimit = searchLimit;
type KeywordPage = { records: unknown[]; total: number };
type WebEvidence = Pick<SearchResponse, "sources" | "citations" | "answer"> & { partial?: boolean };
interface ResearchSources {
	catalog: Promise<CatalogSnapshot>;
	web(query: string): Promise<WebEvidence>;
	keyword(query: string): Promise<KeywordPage>;
	record(id: string): Promise<unknown>;
}

export interface Association {
	signature: Signature;
	basis: "Explicit CVE reference" | "F5 advisory" | "Catalog text";
	url?: string;
}

export interface Candidate {
	id: string;
	published: boolean;
	reason: string;
	links: string[];
	associations: Association[];
}

const apacheVdr = "https://logging.apache.org/cyclonedx/vdr.xml";
const apacheSecurity = "https://logging.apache.org/security.html";
const log4j1Security = "https://logging.apache.org/log4j/1.x/";

function log4jVdrIds(xml: string): string[] {
	const components = new Set<string>();
	for (const [, ref, component] of xml.matchAll(
		/<component\b[^>]*\bbom-ref="([^"]+)"[^>]*>([\s\S]*?)<\/component>/g,
	)) {
		if (/<group>\s*org\.apache\.logging\.log4j\s*<\/group>/.test(component!)) components.add(ref!);
	}
	const ids: string[] = [];
	for (const [, vulnerability] of xml.matchAll(/<vulnerability\b[^>]*>([\s\S]*?)<\/vulnerability>/g)) {
		const id = /<id>\s*(CVE-\d{4}-\d{4,})\s*<\/id>/i.exec(vulnerability!)?.[1]?.toUpperCase();
		const affects = /<affects>([\s\S]*?)<\/affects>/.exec(vulnerability!)?.[1] ?? "";
		if (id && [...affects.matchAll(/<ref>\s*([^<]+?)\s*<\/ref>/g)].some(ref => components.has(ref[1]!))) ids.push(id);
	}
	return ids;
}

export async function researchLog4j(
	query: string,
	catalogRead: Promise<CatalogSnapshot>,
	record: ResearchSources["record"],
	signal?: AbortSignal,
) {
	const sources = /log4j\s*2$/i.test(query) ? [apacheVdr] : [apacheVdr, log4j1Security];
	const readSource = async (url: string) => {
		const timeout = AbortSignal.timeout(8000);
		const response = await fetch(url, {
			redirect: "error",
			signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
		});
		if (!response.ok) throw Error("Apache advisory index unavailable");
		const text = await response.text();
		if (text.length > 1024 * 1024) throw Error("Apache advisory index exceeded its size limit");
		const ids =
			url === apacheVdr
				? log4jVdrIds(text)
				: [...text.matchAll(/<a\s+href="https:\/\/www\.cvedetails\.com\/cve\/(CVE-[0-9]{4}-[0-9]{4,})\//gi)].map(
						match => match[1]!.toUpperCase(),
					);
		if (!ids.length) throw Error("Apache advisory index returned no CVE entries");
		return { url, ids };
	};
	const [catalogResult, indexes] = await Promise.all([
		catalogRead.catch(() => undefined),
		Promise.allSettled(sources.map(readSource)),
	]);
	signal?.throwIfAborted();
	const ids = new Map<string, Set<string>>();
	const notes: string[] = [];
	for (const [i, index] of indexes.entries()) {
		if (index.status === "rejected") {
			notes.push(`Apache advisory index unavailable: ${sources[i]}. Family results are incomplete.`);
			continue;
		}
		for (const id of index.value.ids) {
			const links = ids.get(id) ?? new Set<string>();
			links.add(index.value.url === apacheVdr ? `${apacheSecurity}#${id}` : index.value.url);
			ids.set(id, links);
		}
	}
	const candidates = await exactCandidates(ids, catalogResult, record, signal);
	const literal = catalogResult?.find(query.replace(/^Apache\s+/i, "").replace(/\s+2$/i, "2")) ?? [];
	return { candidates, catalog: catalogResult, literal, notes, clarify: false };
}

export async function researchExactCves(
	ids: string[],
	catalogRead: Promise<CatalogSnapshot>,
	record: ResearchSources["record"],
	signal?: AbortSignal,
) {
	const catalog = await catalogRead.catch(() => undefined);
	const candidates = await exactCandidates(new Map(ids.map(id => [id, new Set<string>()])), catalog, record, signal);
	return { candidates, catalog, literal: [], notes: [], clarify: false };
}

async function exactCandidates(
	ids: Map<string, Set<string>>,
	catalog: CatalogSnapshot | undefined,
	record: ResearchSources["record"],
	signal?: AbortSignal,
): Promise<Candidate[]> {
	const { results } = await mapWithConcurrencyLimit(
		[...ids],
		6,
		async ([id, links]): Promise<Candidate> => {
			const explicit = catalog?.find(id) ?? [];
			const associations: Association[] = explicit.map(signature => ({
				signature,
				basis: "Explicit CVE reference",
			}));
			const authority =
				!links.size || (catalog && !explicit.length)
					? publishedCna(await record(id).catch(() => undefined), id)
					: undefined;
			signal?.throwIfAborted();
			if (catalog && !explicit.length) {
				const advisoryUrls = new Set(
					array(authority?.references)
						.map(ref => f5Advisory(object(ref).url))
						.filter(Boolean),
				);
				if (advisoryUrls.size) {
					for (const signature of catalog.entries) {
						const url = signature.references.map(f5Advisory).find(ref => ref && advisoryUrls.has(ref));
						if (url) associations.push({ signature, basis: "F5 advisory", url });
					}
				}
			}
			return {
				id,
				published: Boolean(links.size || authority),
				reason: links.size ? "Listed by Apache Log4j security advisories" : "Exact CVE requested",
				links: [...links, `https://www.cve.org/CVERecord?id=${id}`],
				associations,
			};
		},
		signal,
	);
	signal?.throwIfAborted();
	return results
		.filter((candidate): candidate is Candidate => candidate !== undefined)
		.sort(
			(a, b) =>
				Number(Boolean(b.associations.length)) - Number(Boolean(a.associations.length)) || a.id.localeCompare(b.id),
		);
}

export async function searchCveKeywords(query: string, signal?: AbortSignal): Promise<KeywordPage> {
	const timeout = AbortSignal.timeout(8000);
	const response = await fetch(keywordUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ keywordSearch: query, resultsPerPage: searchLimit }),
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		redirect: "error",
	});
	if (!response.ok) throw Error(`CVE keyword search returned HTTP ${response.status}`);
	const result = object(await response.json());
	const total = object(result.pagination).totalResults;
	if (
		result.status !== "ok" ||
		!Array.isArray(result.records) ||
		typeof total !== "number" ||
		!Number.isSafeInteger(total) ||
		total < result.records.length
	)
		throw Error("Incomplete CVE keyword response");
	return { records: result.records, total };
}

function publicLink(raw: unknown): string | undefined {
	if (typeof raw !== "string" || !URL.canParse(raw)) return;
	const url = new URL(raw);
	if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
}

function f5Advisory(raw: unknown): string | undefined {
	const link = publicLink(raw);
	if (!link) return;
	const url = new URL(link);
	if (
		["support.f5.com", "my.f5.com", "techdocs.f5.com"].includes(url.hostname) &&
		/\/(?:article|solutions?|security-advisories)\/[^/]+/i.test(url.pathname)
	)
		return link.split(/[?#]/)[0];
}

function cveIds(text: string): string[] {
	return [...new Set(text.toUpperCase().match(/\bCVE-\d{4}-\d{4,}\b/g) ?? [])];
}

function words(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}]+(?:[.][\p{L}\p{N}]+)*/gu) ?? [];
}

function containsTerms(terms: string[], value: unknown): boolean {
	const tokens = words(String(value ?? ""));
	return terms.length > 0 && terms.every(term => tokens.includes(term));
}

function productWords(name: string): string[] {
	return words(name).flatMap(word => [word, word.replace(/(?<=\p{L})\d+$/u, "")]);
}

function listsAffectedVersion(raw: unknown, version: string): boolean {
	const range = object(raw);
	if (range.status !== "affected" || array(range.changes).length) return false;
	if (range.version === version) return true;
	if (range.versionType !== "semver" || !/^\d+\.\d+\.\d+$/.test(version)) return false;
	const upper = range.lessThan ?? range.lessThanOrEqual;
	if (
		typeof range.version !== "string" ||
		!/^\d+(\.\d+){0,2}$/.test(range.version) ||
		typeof upper !== "string" ||
		!/^\d+\.\d+\.\d+$/.test(upper)
	)
		return false;
	const lower = [...range.version.split("."), "0", "0"].slice(0, 3).join(".");
	return Bun.semver.satisfies(version, `>=${lower} ${range.lessThan ? "<" : "<="}${upper}`);
}

function recordEvidence(query: string, authority?: JsonObject) {
	const terms = words(query);
	const title = String(authority?.title ?? "");
	const descriptions = array(authority?.descriptions)
		.map(d => String(object(d).value ?? ""))
		.join(" ");
	const alias = new RegExp(
		`\\b(?:known as|called|nicknamed|dubbed|aka)\\s+["'“]?${RegExp.escape(query)}(?![\\w-])`,
		"iu",
	);
	if (
		alias.test(`${title} ${descriptions}`) ||
		array(authority?.references).some(r => alias.test(String(object(r).name ?? "")))
	)
		return { score: 90, reason: `CVE record names “${query}”` };
	const version = terms.find(v => /^\d+(?:\.\d+)+$/.test(v));
	for (const raw of array(authority?.affected)) {
		const affected = object(raw);
		const product = String(affected.product ?? "");
		if (!product || /^(?:n\/a|unknown|unspecified)$/i.test(product)) continue;
		const productTerms = productWords(`${affected.vendor ?? ""} ${product}`);
		const productTokens = productWords(product);
		const named = terms.filter(t => t !== version && t !== "version");
		const match =
			named.some(t => productTokens.includes(t)) &&
			(named.every(t => productTerms.includes(t)) || words(product).every(t => terms.includes(t)));
		if (!match) continue;
		if (version && array(affected.versions).some(raw => listsAffectedVersion(raw, version)))
			return { score: 80, reason: `Affected product ${product} includes version ${version}` };
		if (terms.every(t => productTerms.includes(t))) return { score: 55, reason: `Affected product: ${product}` };
		if (containsTerms(terms, `${title} ${descriptions}`))
			return { score: 50, reason: `Affected product: ${product}; description matches the search terms` };
	}
	if (containsTerms(terms, title)) return { score: 45, reason: `CVE title: ${title}` };
	if (containsTerms(terms, descriptions)) return { score: 35, reason: "CVE description contains the search terms" };
	return { score: 0, reason: "" };
}

interface Lead {
	id: string;
	authority?: JsonObject;
	keyword?: boolean;
	catalog?: boolean;
	knownExploited?: boolean;
	web?: boolean;
	links: Set<string>;
	advised: Map<string, string>;
}

export async function researchSignatures(query: string, sources: ResearchSources, signal?: AbortSignal) {
	const [catalogRead, webRead, keywords] = await Promise.allSettled([
		sources.catalog,
		sources.web(query),
		sources.keyword(query),
	]);
	signal?.throwIfAborted();
	const catalog = catalogRead.status === "fulfilled" ? catalogRead.value : undefined;
	const notes: string[] = [];
	const terms = words(query);
	const literal = catalog?.find(query) ?? [];
	const leads = new Map<string, Lead>();
	const exact = exactCve.test(query);
	const lead = (id: string) => {
		const key = id.toUpperCase();
		if (!exactCve.test(key) || (exact && key !== query.toUpperCase())) return;
		let item = leads.get(key);
		if (!item) {
			item = { id: key, links: new Set(), advised: new Map() };
			leads.set(key, item);
		}
		return item;
	};
	if (exact) lead(query);
	const catalogText = exact
		? []
		: (catalog?.entries.filter(s => containsTerms(terms, [s.name, s.description ?? "", ...s.systems].join(" "))) ??
			[]);
	for (const s of new Set([...literal, ...catalogText])) {
		for (const id of catalog?.signatureCves.get(s.id) ?? []) {
			const item = lead(id);
			if (item) item.catalog = true;
		}
	}
	notes.push(
		catalog
			? `F5 catalog ${catalog.version}: ${literal.length} literal matches`
			: "F5 catalog unavailable; signature counts unknown.",
	);
	if (keywords.status === "fulfilled") {
		let page = keywords.value;
		const product = query.replace(/\s+(?:version\s+)?v?\d+(?:\.\d+)+$/i, "").trim();
		if (!page.total && product && product !== query) {
			notes.push(`CVE Program: 0 keyword results for ${query}; also searched ${product}.`);
			try {
				page = await sources.keyword(product);
			} catch {
				signal?.throwIfAborted();
				notes.push("Product keyword search unavailable.");
			}
		}
		const { records, total } = page;
		notes.push(
			`CVE Program: ${total} keyword results${total > records.length ? ` (searched first ${records.length})` : ""}`,
		);
		for (const record of records) {
			const id = object(object(record).cveMetadata).cveId;
			const item = typeof id === "string" && lead(id);
			if (item) {
				item.keyword = true;
				item.authority = publishedCna(record, item.id);
				item.knownExploited = array(object(object(record).containers).adp).some(adp =>
					array(object(adp).metrics).some(metric => object(object(metric).other).type === "kev"),
				);
			}
		}
	} else notes.push("CVE Program keyword search unavailable.");
	if (webRead.status === "fulfilled") {
		const web = webRead.value;
		const evidence = [...web.sources, ...(web.citations ?? []).map(c => ({ ...c, snippet: c.citedText }))];
		if (web.partial) notes.push("Configured web search returned partial evidence.");
		notes.push(`Configured web search: ${web.sources.length} sources, ${web.citations?.length ?? 0} citations`);
		for (const s of [...evidence, { title: web.answer ?? "", url: "", snippet: "" }]) {
			const ids = cveIds(`${s.title} ${s.snippet ?? ""} ${s.url}`);
			for (const id of ids) {
				const item = lead(id);
				if (!item) continue;
				item.web = true;
				const link = publicLink(s.url);
				if (link) item.links.add(link);
				const advisory = f5Advisory(link);
				if (advisory && ids.length === 1) {
					const cited = `${s.title} ${s.snippet ?? ""}`;
					for (const entry of cited.matchAll(
						/\bsignature(?:\s+IDs?)?s?\s*[:#(]?\s*(\d{9}(?:(?:\s*[,/]\s*|\s+and\s+)\d{9})*)/gi,
					))
						for (const signatureId of entry[1]!.match(/\d{9}/g) ?? []) item.advised.set(signatureId, advisory);
				}
			}
		}
	} else
		notes.push(
			/disabled/i.test(String(webRead.reason))
				? "Configured web search unavailable (disabled)."
				: "Configured web search unavailable.",
		);
	// Product and advisory evidence identifies the vulnerability. Prefer a catalog mapping among comparable candidates.
	const rank = (item: Lead, authority = item.authority) =>
		recordEvidence(query, authority).score +
		(catalog?.byCve.has(item.id) ? 20 : 0) +
		(item.web ? 12 : 0) +
		(item.knownExploited ? 5 : 0) +
		(item.catalog && !authority ? 15 : 0);
	const ranked = [...leads.values()]
		.map(item => ({ item, score: rank(item) }))
		.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
	if (ranked.length > verificationLimit)
		notes.push(`Checked publication for the leading ${verificationLimit} of ${ranked.length} candidate IDs.`);
	const { results } = await mapWithConcurrencyLimit(
		ranked.slice(0, verificationLimit),
		4,
		async ({ item }) => {
			let authority: JsonObject | undefined;
			let verificationFailed = false;
			try {
				const record = await sources.record(item.id);
				authority = publishedCna(record, item.id);
				if (!authority) return;
			} catch {
				signal?.throwIfAborted();
				verificationFailed = true;
			}
			const evidence = recordEvidence(query, authority ?? item.authority);
			const refs = array(authority?.references).map(object);
			const advisoryUrls = new Set(refs.map(r => f5Advisory(r.url)).filter((v): v is string => !!v));
			const links = new Set([`https://www.cve.org/CVERecord?id=${item.id}`, ...item.links]);
			for (const ref of refs) {
				const url = publicLink(ref.url);
				if (url && (array(ref.tags).includes("vendor-advisory") || advisoryUrls.has(url))) links.add(url);
			}
			const explicit = catalog?.find(item.id) ?? [];
			const associations: Association[] = explicit.map(signature => ({
				signature,
				basis: "Explicit CVE reference",
			}));
			const linked = new Set(explicit.map(s => s.id));
			for (const [id, url] of item.advised) {
				const signature = catalog?.byId.get(id);
				if (signature && !linked.has(id)) {
					associations.push({ signature, basis: "F5 advisory", url });
					linked.add(id);
				}
			}
			if (advisoryUrls.size)
				for (const signature of catalog?.entries ?? []) {
					if (linked.has(signature.id)) continue;
					const url = signature.references.map(f5Advisory).find(url => url && advisoryUrls.has(url));
					if (url) {
						associations.push({ signature, basis: "F5 advisory", url });
						linked.add(signature.id);
					}
				}
			for (const signature of catalogText) {
				if (!linked.has(signature.id) && !catalog?.signatureCves.get(signature.id)?.length)
					associations.push({ signature, basis: "Catalog text" });
			}
			const reason =
				evidence.reason ||
				(item.catalog
					? "Matching F5 catalog record references this CVE"
					: item.web
						? "Configured web search returned this CVE"
						: item.keyword
							? "CVE Program keyword match"
							: "Requested CVE");
			return {
				candidate: {
					id: item.id,
					published: !verificationFailed,
					reason,
					links: [...links],
					associations,
				} satisfies Candidate,
				score: rank(item, authority),
			};
		},
		signal,
	);
	signal?.throwIfAborted();
	if (results.some(r => r === undefined))
		notes.push("CVE Services did not confirm publication for one or more proposed IDs.");
	const candidates = results
		.filter(r => r !== undefined)
		.sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id))
		.map(r => r.candidate);
	if (!candidates.length && webRead.status === "fulfilled") {
		const links = [...webRead.value.sources, ...(webRead.value.citations ?? [])]
			.map(source => publicLink(source.url))
			.filter(Boolean);
		if (links.length) notes.push(`Web sources: ${[...new Set(links)].slice(0, 3).join(" ")}`);
	}
	if (candidates.some(c => !c.published))
		notes.push("CVE Services unavailable for some candidates; publication unverified.");
	const clarify =
		!exact &&
		(!candidates.length ||
			candidates.length > 1 ||
			!candidates[0]?.published ||
			!candidates[0].reason.startsWith("CVE record names"));
	return { candidates, literal, notes, catalog, clarify };
}
