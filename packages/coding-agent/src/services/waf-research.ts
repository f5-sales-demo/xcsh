import { mapWithConcurrencyLimit } from "../task/parallel";
import type { SearchResponse } from "../web/search/types";
import {
	type CveCriteria,
	cveCriteria,
	describeCriteria,
	includesWords,
	structuredEvidence,
	words,
} from "./waf-cve-criteria";
import {
	array,
	type CatalogSnapshot,
	exactCve,
	type JsonObject,
	log4jFamily,
	object,
	publishedCna,
	type Signature,
} from "./waf-signatures";

const keywordUrl = "https://search.cve.org/search";
const searchLimit = 50;
const verificationLimit = 8;
const webLimit = 3;
type KeywordPage = { records: unknown[]; total: number };
type WebEvidence = Pick<SearchResponse, "sources" | "citations" | "answer"> & { partial?: boolean; error?: string };
export interface ResearchSources {
	catalog?: Promise<CatalogSnapshot>;
	catalogConfigured?: boolean;
	web?(query: string): Promise<WebEvidence>;
	keyword(query: string): Promise<KeywordPage>;
	record(id: string): Promise<unknown>;
	nvd?(criteria: CveCriteria): Promise<{ records: Map<string, JsonObject>; total: number }>;
	kev?(): Promise<Set<string>>;
	advisory?(url: string): Promise<string>;
	family?(query: string, signal?: AbortSignal): Promise<{ ids: Map<string, Set<string>>; notes: string[] }>;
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
	findings?: string[];
	matched?: boolean;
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

export async function readLog4jDisclosures(query: string, signal?: AbortSignal) {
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
	const indexes = await Promise.allSettled(sources.map(readSource));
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
	return { ids, notes };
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
		return `https://${url.hostname}${url.pathname.replace(/\/$/, "")}`;
}

function cveIds(text: string): string[] {
	return [...new Set(text.toUpperCase().match(/\bCVE-\d{4}-\d{4,}\b/g) ?? [])];
}

function productWords(name: string): string[] {
	return words(name).flatMap(word => [word, word.replace(/(?<=\p{L})\d+$/u, "")]);
}

function listsAffectedVersion(raw: unknown, version: string, product: string): boolean {
	const range = object(raw);
	let first = range.version;
	if (typeof first !== "string") return false;
	if (!range.lessThan && !range.lessThanOrEqual) {
		const prefix = new RegExp(`^${RegExp.escape(product)}\\s+`, "i");
		first = first.replace(prefix, "");
		const versions = String(first).split(/\s+/);
		return (
			range.status === "affected" &&
			versions.at(-1) === version &&
			versions.slice(0, -1).every(part => version.startsWith(`${part}.`))
		);
	}
	const numeric = (value: unknown) => {
		if (typeof value !== "string" || !/^\d+(?:\.\d+){0,2}(?:\.\*)?$/.test(value)) return;
		return [...value.replace(/\.\*$/, "").split("."), "0", "0"].slice(0, 3).join(".");
	};
	if (range.versionType !== "semver") return false;
	const current = numeric(version);
	const lower = numeric(first);
	const upper = numeric(range.lessThan ?? range.lessThanOrEqual);
	if (
		!current ||
		!lower ||
		!upper ||
		!Bun.semver.satisfies(current, `>=${lower} ${range.lessThan ? "<" : "<="}${upper}`)
	)
		return false;
	let status = range.status;
	let latest = lower;
	for (const change of array(range.changes).map(object)) {
		const at = numeric(change.at);
		if (!at) return false;
		if (Bun.semver.order(at, current) <= 0 && Bun.semver.order(at, latest) >= 0) {
			latest = at;
			status = change.status;
		}
	}
	return status === "affected";
}

const aliases: Record<string, Record<string, string[]>> = {
	php2shell: {
		"CVE-2026-109618": [
			"https://www.wiz.io/blog/php2shell-php-rce",
			"https://github.com/php/php-src/security/advisories/GHSA-w8hw-w9fx-j79w",
		],
		"CVE-2026-109619": [
			"https://www.wiz.io/blog/php2shell-php-rce",
			"https://github.com/php/php-src/security/advisories/GHSA-6wmf-4rv5-p3rp",
		],
	},
	log4shell: { "CVE-2021-44228": ["https://logging.apache.org/log4j/2.x/security.html#CVE-2021-44228"] },
	react2shell: {
		"CVE-2025-55182": [
			"https://react.dev/blog/2025/12/03/critical-security-vulnerability-in-react-server-components",
		],
	},
	regresshion: { "CVE-2024-6387": ["https://www.qualys.com/regresshion-cve-2024-6387/"] },
	"xz utils backdoor": { "CVE-2024-3094": ["https://www.openwall.com/lists/oss-security/2024/03/29/4"] },
};

const securityPublishers = [
	"cisa.gov",
	"cert.org",
	"cert.europa.eu",
	"ncsc.gov.uk",
	"jpcert.or.jp",
	"redhat.com",
	"microsoft.com",
	"google.com",
	"cloudflare.com",
	"wiz.io",
	"sophos.com",
	"qualys.com",
	"rapid7.com",
	"tenable.com",
	"trendmicro.com",
	"paloaltonetworks.com",
	"akamai.com",
	"openwall.com",
	"bleepingcomputer.com",
];

function webIdentity(description: string, refs: Set<string>, webLinks: Set<string>): string[] {
	if (!description) return [];
	const agreeing = [...webLinks].filter(link => refs.has(link));
	if (agreeing.length) return agreeing;
	const publishers = new Map<string, string>();
	for (const link of webLinks) {
		const host = new URL(link).hostname;
		const publisher = securityPublishers.find(domain => host === domain || host.endsWith(`.${domain}`));
		if (publisher) publishers.set(publisher, link);
	}
	return publishers.size >= 2 ? [...publishers.values()] : [];
}

export async function readF5Advisory(link: string, signal?: AbortSignal): Promise<string> {
	if (f5Advisory(link) !== link) throw Error("Expected a verified F5 advisory URL");
	const timeout = AbortSignal.timeout(5000);
	const response = await fetch(link, {
		redirect: "error",
		signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
	});
	if (!response.ok || !response.body) throw Error("F5 advisory unavailable");
	const reader = response.body.getReader();
	let size = 0;
	const decoder = new TextDecoder();
	let text = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > 512 * 1024) throw Error("F5 advisory exceeds its size limit");
			text += decoder.decode(chunk.value, { stream: true });
		}
		text += decoder.decode();
	} finally {
		await reader.cancel();
	}
	return text
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ");
}

function advisoryMapsSignature(text: string, id: string, signature: string, linked: boolean): boolean {
	const ids = cveIds(text);
	if (!ids.includes(id)) return false;
	if (ids.length === 1 && (linked || new RegExp(`\\b${signature}\\b`).test(text))) return true;
	return text
		.split(/[.!?]/)
		.some(
			sentence =>
				cveIds(sentence).length === 1 &&
				cveIds(sentence)[0] === id &&
				new RegExp(`\\b${signature}\\b`).test(sentence),
		);
}

function recordEvidence(criteria: CveCriteria, authority?: JsonObject, record?: unknown) {
	const title = String(authority?.title ?? "");
	const descriptions = array(authority?.descriptions)
		.map(d => String(object(d).value ?? ""))
		.join(" ");
	const { term, products, versions } = criteria;
	const terms = words(term);
	const alias =
		term && new RegExp(`\\b(?:known as|called|nicknamed|dubbed|aka)\\s+["'“]?${RegExp.escape(term)}(?![\\w-])`, "iu");
	const named = Boolean(
		alias &&
			(alias.test(`${title} ${descriptions}`) ||
				array(authority?.references).some(ref => alias.test(String(object(ref).name ?? "")))),
	);
	const published = new Date(String(object(object(record).cveMetadata).datePublished ?? ""));
	const publicationTerms = Number.isNaN(published.getTime())
		? ""
		: published.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
	const text = `${title} ${descriptions} ${publicationTerms}`;
	let score = named ? 90 : includesWords(text, terms) ? 40 : 0;
	let reason = named ? `CVE record names “${term}”` : score ? "CVE description matches the search terms" : "";
	const matchedVersions = new Set<string>();
	const matchedProducts: string[] = [];
	const unresolved: string[] = [];
	for (const raw of array(authority?.affected)) {
		const affected = object(raw);
		const product = String(affected.product ?? "");
		if (!product || /^(?:n\/a|unknown|unspecified)$/i.test(product)) continue;
		const fields = {
			vendor: affected.vendor,
			product,
			component: [
				...array(affected.modules),
				...array(affected.programFiles),
				...array(affected.programRoutines).map(r => object(r).name),
			].join(" "),
		};
		if (
			!Object.entries(products).every(([key, value]) =>
				includesWords(fields[key as keyof typeof fields], words(value)),
			)
		)
			continue;
		const tokens = productWords(`${fields.vendor ?? ""} ${product}`);
		const productMentioned = productWords(product).some(token => terms.includes(token));
		const confirmed =
			Object.keys(products).length > 0 ||
			(productMentioned && terms.every(token => tokens.includes(token) || words(text).includes(token)));
		if (!confirmed) continue;
		matchedProducts.push(product);
		for (const version of versions)
			if (array(affected.versions).some(raw => listsAffectedVersion(raw, version, product)))
				matchedVersions.add(version);
	}
	if (Object.keys(products).length && !matchedProducts.length)
		unresolved.push("affected vendor, product or component");
	if (matchedProducts.length) {
		score = Math.max(score, matchedVersions.size ? 80 : 55);
		if (!named) reason = `Affected product: ${[...new Set(matchedProducts)].join(", ")}`;
		if (matchedVersions.size) reason += ` includes version ${[...matchedVersions].join(", ")}`;
	}
	if (versions.length && !matchedVersions.size) unresolved.push("affected version");
	const onlyAffected =
		/\bonly affects [a-z][a-z0-9 ._-]{0,70}?\b(\d+\.\d+\.\d+)(?=\s+and not\b|[.!?](?:\s|$)|$)/i.exec(
			descriptions,
		)?.[1];
	const verifiedExclusive = onlyAffected && matchedVersions.has(onlyAffected);
	const findings = versions.map(version => {
		if (matchedVersions.has(version)) return `Version ${version}: affected (CVE Program)`;
		if (verifiedExclusive)
			return `Version ${version}: outside the sole affected version ${onlyAffected} (CVE Program)`;
		return `Version ${version}: affected status unverified`;
	});
	return { score, reason, findings, unresolved };
}

interface Lead {
	id: string;
	keywordRecord?: unknown;
	catalog?: boolean;
	index?: boolean;
	web?: boolean;
	advisories: Set<string>;
	aliasLinks: Set<string>;
}

function sourceFailure(source: string, reason: unknown): string {
	const message = String(reason);
	const status = /(?:HTTP |rejected the request \(|authorization failed \()(4\d\d|5\d\d)\b/i.exec(message)?.[1];
	if (status) return `${source} failed (HTTP ${status}).`;
	if (/\b(?:timed? out|timeout|deadline exceeded)\b/i.test(message)) return `${source} timed out.`;
	if (/disabled/i.test(message)) return `${source} unavailable (disabled).`;
	const mode = /does not support (?:web_search.mode=)?(indexed|cached|live)/i.exec(message)?.[1];
	if (mode) return `${source} provider does not support ${mode} mode.`;
	return `${source} unavailable.`;
}

export async function researchSignatures(query: string, sources: ResearchSources, signal?: AbortSignal) {
	const criteria = cveCriteria(query);
	const exact = criteria.ids.length > 0;
	const family = log4jFamily.test(criteria.term);
	const aliasTerms = criteria.term.split(/\s+or\s+/i);
	const discoveries = aliasTerms.map(
		term => aliases[term.toLowerCase().replace(/^(?:the |apache (?=log4shell))/, "")],
	);
	const simpleTerm = [criteria.term, ...Object.values(criteria.products)].filter(Boolean).join(" ");
	const keyword = simpleTerm || criteria.advisories.join(" ");
	const webQueries = [
		...aliasTerms.filter(Boolean).map(term => (term === criteria.term ? query : term)),
		...(!aliasTerms.some(Boolean) && !exact ? [query] : []),
	]
		.filter(Boolean)
		.slice(0, webLimit);
	const nvdNeeded = Boolean(
		criteria.cvss ||
			criteria.cwe ||
			criteria.published ||
			criteria.kev ||
			criteria.advisories.length ||
			criteria.versions.length ||
			Object.keys(criteria.products).length,
	);
	const settle = <T>(promise: Promise<T>) => Promise.allSettled([promise]).then(([result]) => result!);
	const [catalogRead, webReads, keywordRead, familyRead, nvdRead, kevRead] = await Promise.all([
		sources.catalog && settle(sources.catalog),
		Promise.allSettled(sources.web ? webQueries.map(term => sources.web!(term)) : []),
		keyword && !exact && !family ? settle(sources.keyword(query)) : undefined,
		family ? settle((sources.family ?? readLog4jDisclosures)(criteria.term, signal)) : undefined,
		nvdNeeded && sources.nvd ? settle(sources.nvd(criteria)) : undefined,
		criteria.kev && sources.kev ? settle(sources.kev()) : undefined,
	]);
	signal?.throwIfAborted();
	const catalog = catalogRead?.status === "fulfilled" ? catalogRead.value : undefined;
	const nvd = nvdRead?.status === "fulfilled" ? nvdRead.value : undefined;
	const kev = kevRead?.status === "fulfilled" ? kevRead.value : undefined;
	const notes: string[] = [];
	const limits: string[] = [];
	const leads = new Map<string, Lead>();
	const lead = (id: string) => {
		const key = id.toUpperCase();
		if (!exactCve.test(key) || (exact && !criteria.ids.includes(key))) return;
		let item = leads.get(key);
		if (!item) {
			item = { id: key, advisories: new Set(), aliasLinks: new Set() };
			leads.set(key, item);
		}
		return item;
	};
	for (const id of criteria.ids) lead(id);
	const literal = exact ? [] : (catalog?.find(query) ?? []);
	const catalogText =
		exact || !keyword
			? []
			: (catalog?.entries.filter(signature =>
					includesWords(
						[signature.name, signature.description, signature.attack_type, ...signature.systems].join(" "),
						words(keyword),
					),
				) ?? []);
	for (const signature of new Set([...literal, ...catalogText])) {
		for (const id of catalog?.signatureCves.get(signature.id) ?? []) {
			const item = lead(id);
			if (item) item.catalog = true;
		}
	}
	if (catalog) notes.push(`F5 catalog ${catalog.version}: ${literal.length} literal matches`);
	else if (sources.catalogConfigured === false) {
		if (sources.web) notes.push("Select an F5 login profile to check signature associations.");
	} else if (catalogRead?.status === "rejected")
		notes.push(`${sourceFailure("F5 catalog", catalogRead.reason)} Signature associations are unknown.`);
	for (const discovery of discoveries) for (const id of Object.keys(discovery ?? {})) lead(id);
	if (familyRead?.status === "fulfilled") {
		notes.push(...familyRead.value.notes);
		for (const [id, links] of familyRead.value.ids) {
			const item = lead(id);
			if (!item) continue;
			item.index = true;
			for (const link of links) item.aliasLinks.add(link);
		}
	} else if (family) notes.push("Apache family disclosure unavailable. Family results are incomplete.");
	if (nvd) {
		for (const id of nvd.records.keys()) lead(id);
		notes.push(`NVD: ${nvd.total} results`);
		if (nvd.total > nvd.records.size) limits.push(`NVD supplied ${nvd.records.size} of ${nvd.total} records.`);
	} else if (nvdNeeded) {
		const reason = nvdRead?.status === "rejected" ? nvdRead.reason : undefined;
		notes.push(`${sourceFailure("NVD", reason)} Some criteria may be unresolved.`);
	}
	if (criteria.kev && !kev) {
		const reason = kevRead?.status === "rejected" ? kevRead.reason : undefined;
		notes.push(`${sourceFailure("CISA KEV", reason)} Membership could not be verified.`);
	}

	let keywordFailure = keywordRead?.status === "rejected" ? keywordRead.reason : undefined;
	let page = keywordRead?.status === "fulfilled" ? keywordRead.value : undefined;
	if (page && !page.total && keyword !== query) {
		notes.push(`CVE Program: 0 keyword results for ${query}; also searched ${keyword}.`);
		const fallback = await settle(sources.keyword(keyword));
		page = fallback.status === "fulfilled" ? fallback.value : undefined;
		if (fallback.status === "rejected") keywordFailure = fallback.reason;
	}
	if (page) {
		notes.push(`CVE Program: ${page.total} keyword results`);
		if (page.total > page.records.length)
			limits.push(`CVE Program supplied ${page.records.length} of ${page.total} records.`);
		for (const record of page.records) {
			const id = object(object(record).cveMetadata).cveId;
			const item = typeof id === "string" && lead(id);
			if (item) item.keywordRecord = record;
		}
	} else if (keywordRead) {
		notes.push(sourceFailure("CVE Program keyword search", keywordFailure));
	}

	const webLinks = new Set<string>();
	for (const [index, result] of webReads.entries()) {
		if (result.status === "rejected") {
			notes.push(sourceFailure("Configured web search", result.reason));
			continue;
		}
		const web = result.value;
		if (web.partial) {
			const reason = /output token limit reached|content filter ended the response/i.exec(web.error ?? "")?.[0];
			notes.push(`Configured web search returned partial evidence${reason ? ` (${reason})` : ""}.`);
		}
		notes.push(`Configured web search: ${web.sources.length} sources, ${web.citations?.length ?? 0} citations`);
		const alias = aliasTerms[index] ?? criteria.term;
		for (const item of [...web.sources, ...(web.citations ?? []).map(c => ({ ...c, snippet: c.citedText }))]) {
			const link = publicLink(item.url);
			if (!link) continue;
			webLinks.add(link);
			const text = `${item.title} ${item.snippet ?? ""}`;
			for (const id of cveIds(`${text} ${link}`)) {
				const entry = lead(id);
				if (!entry) continue;
				entry.web = true;
				const advisory = f5Advisory(link);
				if (advisory) entry.advisories.add(advisory);
				if (!family && includesWords(text, words(alias))) entry.aliasLinks.add(link);
			}
		}
		for (const id of cveIds(web.answer ?? "")) {
			const item = lead(id);
			if (item) item.web = true;
		}
	}

	const aliasDisclosures = (id: string) => discoveries.flatMap(entry => entry?.[id] ?? []);
	const citedAlias = (item: Lead) => item.index || aliasDisclosures(item.id).length > 0;
	const rank = new Map<string, number>();
	for (const item of leads.values()) {
		const metadata = nvd?.records.get(item.id);
		const record = item.keywordRecord;
		const structured = structuredEvidence(item.id, criteria, record, metadata, kev);
		rank.set(
			item.id,
			(citedAlias(item) ? 300 : 0) +
				recordEvidence(criteria, publishedCna(record, item.id), record).score +
				structured.findings.length * 15 +
				(metadata ? 30 : 0) +
				(item.catalog ? 20 : 0) +
				(item.web ? 10 : 0),
		);
	}
	const ranked = [...leads.values()].sort((a, b) => rank.get(b.id)! - rank.get(a.id)!);
	const limit = exact ? ranked.length : verificationLimit;
	if (ranked.length > limit) limits.push(`Checked up to ${limit} of ${ranked.length} discovered CVE IDs.`);
	const selected = ranked.slice(0, limit);
	let publicationUnavailable = false;
	const { results: records } = await mapWithConcurrencyLimit(
		selected,
		4,
		async item => {
			try {
				return await sources.record(item.id);
			} catch {
				signal?.throwIfAborted();
				publicationUnavailable = true;
				return undefined;
			}
		},
		signal,
	);
	const verified = selected.map((item, index) => {
		const record = records[index];
		const authority = publishedCna(record, item.id);
		const refs = array(authority?.references).map(object);
		const advisoryUrls = new Set(refs.map(ref => f5Advisory(ref.url)).filter((url): url is string => Boolean(url)));
		return { item, record, authority, refs, advisoryUrls };
	});
	const advisoryReads = new Map<string, string>();
	if (catalog && sources.advisory) {
		const urls = [
			...new Set(
				verified.flatMap(({ item, authority, advisoryUrls }) =>
					authority ? [...new Set([...advisoryUrls, ...item.advisories])].slice(0, 3) : [],
				),
			),
		].slice(0, verificationLimit);
		const { results } = await mapWithConcurrencyLimit(urls, 4, url => sources.advisory!(url).catch(() => ""), signal);
		for (const [index, url] of urls.entries()) advisoryReads.set(url, results[index] ?? "");
	}
	const results = verified.map(({ item, record, authority, refs, advisoryUrls }) => {
		const evidence = recordEvidence(criteria, authority, record);
		const structured = structuredEvidence(item.id, criteria, record, nvd?.records.get(item.id), kev);
		const refUrls = new Set(refs.map(ref => publicLink(ref.url)).filter((url): url is string => Boolean(url)));
		const confirmedLinks = item.index
			? [...item.aliasLinks]
			: [...new Set([...aliasDisclosures(item.id), ...webIdentity(criteria.term, refUrls, item.aliasLinks)])];
		const identityConfirmed = Boolean(
			exact || confirmedLinks.length || evidence.score || item.catalog || !criteria.term,
		);
		const unresolved = [...new Set([...structured.unresolved, ...evidence.unresolved])];
		const matched = Boolean(authority && identityConfirmed && !unresolved.length);
		const links = new Set([`https://www.cve.org/CVERecord?id=${item.id}`, ...confirmedLinks, ...structured.links]);
		for (const ref of refs) {
			const link = publicLink(ref.url);
			if (link && (array(ref.tags).includes("vendor-advisory") || advisoryUrls.has(link))) links.add(link);
		}
		const associations: Association[] = [];
		const explicit = catalog?.find(item.id) ?? [];
		for (const signature of explicit) associations.push({ signature, basis: "Explicit CVE reference" });
		if (catalog && authority && sources.advisory) {
			for (const url of [...new Set([...advisoryUrls, ...item.advisories])].slice(0, 3)) {
				const text = advisoryReads.get(url);
				if (!text || !cveIds(text).includes(item.id)) continue;
				const candidates = new Set([
					...catalog.entries.filter(signature => signature.references.some(ref => f5Advisory(ref) === url)),
					...[...text.matchAll(/\b\d{9}\b/g)]
						.map(match => catalog.byId.get(match[0]))
						.filter((s): s is Signature => Boolean(s)),
				]);
				for (const signature of candidates) {
					if (associations.some(entry => entry.signature.id === signature.id)) continue;
					const linked = signature.references.some(ref => f5Advisory(ref) === url);
					if (advisoryMapsSignature(text, item.id, signature.id, linked)) {
						associations.push({ signature, basis: "F5 advisory", url });
						links.add(url);
					}
				}
			}
		}
		for (const signature of catalogText) {
			if (
				!catalog?.signatureCves.get(signature.id)?.length &&
				!associations.some(entry => entry.signature.id === signature.id)
			)
				associations.push({ signature, basis: "Catalog text" });
		}
		const reason = item.index
			? "Listed by Apache Log4j security advisories"
			: confirmedLinks.length
				? "Alias identified by public disclosure"
				: evidence.reason ||
					(exact
						? "Exact CVE requested"
						: item.catalog
							? "Matching F5 catalog record references this CVE"
							: matched
								? "Matches the requested criteria"
								: item.web
									? "Configured web search returned this CVE (identity unverified)"
									: "Public CVE search lead");
		const findings = [
			...evidence.findings,
			...structured.findings,
			...unresolved.map(criterion => `Criterion unresolved: ${criterion}`),
		];
		return {
			candidate: {
				id: item.id,
				published: Boolean(authority),
				reason,
				links: [...links],
				associations,
				findings,
				matched,
			} satisfies Candidate,
			score: Number(matched) * 1000 + rank.get(item.id)! + evidence.score + Number(explicit.length > 0),
		};
	});
	signal?.throwIfAborted();
	if (results.some(result => !result?.candidate.published))
		notes.push("CVE Services did not confirm publication for one or more candidate IDs.");
	const candidates = results
		.filter(result => result !== undefined)
		.sort((a, b) => b.score - a.score || a.candidate.id.localeCompare(b.candidate.id))
		.map(result => result.candidate);
	const matched = candidates.filter(c => c.matched);
	if (!matched.length && !exact && webLinks.size) notes.push(`Web sources: ${[...webLinks].slice(0, 3).join(" ")}`);
	if (candidates.some(c => c.findings.some(finding => finding.startsWith("Criterion unresolved"))))
		notes.push("Some candidates lack evidence for all requested criteria.");
	if (aliasTerms.filter(Boolean).length > webLimit) limits.push(`Ran up to ${webLimit} web queries.`);
	if (limits.length) notes.push(`Results are partial. ${limits.join(" ")}`);
	if (criteria.unresolved.length) notes.push(`Unresolved criteria: ${criteria.unresolved.join(", ")}.`);
	const structuredList = nvdNeeded || criteria.versions.length || Boolean(criteria.term.includes(" "));
	const knownFamily = family || (discoveries.every(Boolean) && discoveries.length > 0);
	const clarify =
		!exact &&
		!knownFamily &&
		!structuredList &&
		(matched.length > 1 || (matched.length === 0 && candidates.some(candidate => candidate.published)));
	return {
		candidates,
		literal,
		notes: [...new Set(notes)],
		catalog,
		clarify,
		criteria: describeCriteria(criteria),
		family,
		incomplete:
			Boolean(
				limits.length ||
					criteria.unresolved.length ||
					publicationUnavailable ||
					catalogRead?.status === "rejected" ||
					(keywordRead && !page) ||
					(family && (familyRead?.status !== "fulfilled" || familyRead.value.notes.length)) ||
					(nvdNeeded && !nvd) ||
					(criteria.kev && !kev),
			) || webReads.some(result => result.status === "rejected" || result.value.partial),
	};
}
