import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseHTML } from "linkedom";
import { type BoundedPageFetch, type BoundedPageResult, loadBoundedPage } from "../web/scrapers/types";

const ORIGIN = "https://f5-sales-demo.github.io";
export const PORTAL_ROOT = `${ORIGIN}/en/llms.txt`;

const FRESH_MS = 60 * 60_000;
const MAX_REQUESTS = 16;
const MAX_DEPTH = 8;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_FEED_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_BYTES = 128 * 1024;
const MAX_ELAPSED_MS = 12_000;
const NAVIGATION_GROUPS = new Set(["", "Sections", "Contents", "Sources"]);
const STOP_WORDS = new Set(
	"a an and are can compare could demo docs document documentation documented does explain f5 for from guide how i in is it me of on or please portal project show sales that the their there this to use using was what when where which with would you".split(
		" ",
	),
);

interface FeedLink {
	title: string;
	description: string;
	url: string;
	group: string;
}

export interface DocsPassage {
	title: string;
	text: string;
	citation: string;
	readUri: string;
}

export interface PortalResult {
	source: "portal";
	status: "live" | "validated" | "cached" | "disabled" | "unavailable";
	passages: DocsPassage[];
	projects?: FeedLink[];
	gaps: string[];
	requests: number;
}

interface PortalRequest {
	query?: string;
	locale?: string;
	fetchEnabled?: boolean;
	signal?: AbortSignal;
}

interface PortalDependencies {
	cacheFile?: string;
	now?: () => number;
	fetch?: BoundedPageFetch;
}

interface RootCache {
	content: string;
	storedAt: number;
	etag?: string;
	modified?: string;
}

function portalUrl(href: string, base: string): URL | undefined {
	if (/[\\%]/.test(href) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(href)) return;
	const url = URL.parse(href, base);
	if (
		url?.origin === ORIGIN &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash &&
		/^\/[a-z0-9_./-]+$/i.test(url.pathname)
	)
		return url;
}

function parseLinks(content: string, base: string): FeedLink[] {
	let group = "";
	let fence = "";
	const links: FeedLink[] = [];
	for (const line of content.split("\n")) {
		const delimiter = /^\s*(```|~~~)/.exec(line)?.[1];
		if (delimiter && (!fence || fence === delimiter)) fence = fence ? "" : delimiter;
		if (fence || delimiter) continue;
		const heading = /^##\s+(.+?)\s*$/.exec(line)?.[1];
		if (heading) group = heading;
		const entry = /^-\s+\[([^\]\r\n]+)\]\(([^\s)]+)\)(?::\s*(.*))?\s*$/.exec(line);
		const url = entry && portalUrl(entry[2], base);
		if (entry && url?.pathname.endsWith(".txt")) {
			links.push({ title: entry[1], url: url.href, description: entry[3] ?? "", group });
		}
	}
	return links;
}

function directory(content: string): FeedLink[] {
	if (!content.startsWith("# ")) return [];
	return parseLinks(content, PORTAL_ROOT)
		.filter(
			link => link.group !== "Translations" && /^\/(?:[a-z0-9-]+\/)?llms\.txt$/.test(new URL(link.url).pathname),
		)
		.filter((link, index, links) => links.findIndex(candidate => candidate.url === link.url) === index);
}

function words(text: string): string[] {
	return (
		text
			.normalize("NFKD")
			.toLowerCase()
			.replace(/\p{M}/gu, "")
			.match(/[\p{L}\p{N}]+/gu) ?? []
	)
		.filter(word => word.length >= 2 && !STOP_WORDS.has(word))
		.map(word => (word.length > 4 ? word.replace(/(?:ies|s)$/, suffix => (suffix === "ies" ? "y" : "")) : word))
		.map(word => (word === "canadian" ? "canada" : word))
		.filter(word => !STOP_WORDS.has(word));
}

function normalized(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

function overlap(needle: readonly string[], text: string): number {
	const terms = new Set(words(text));
	return needle.filter(term => terms.has(term)).length;
}

function ranked(links: FeedLink[], terms: string[]) {
	return links
		.map(link => ({
			link,
			score:
				4 * overlap(terms, link.title) +
				3 * overlap(terms, link.description) +
				overlap(terms, new URL(link.url).pathname.replace(/llms|txt/g, "")) -
				(link.url.endsWith("/index.txt") ? 3 : 0) -
				(/\b(?:verification|test sequence|troubleshooting)\b/i.test(link.title) &&
				!terms.some(term => /^(?:verify|verification|test|check|validate|troubleshoot|diagnose)$/.test(term))
					? 7
					: 0),
		}))
		.sort((a, b) => b.score - a.score);
}

function selectProjects(projects: FeedLink[], query: string, terms: string[]): FeedLink[] {
	const matches = ranked(projects, terms).filter(match => match.score > 1);
	const prose = normalized(query).replace(/\bcanadian\b/g, "canada");
	const named = matches.filter(({ link }) => {
		const slug = new URL(link.url).pathname.split("/")[1];
		return [normalized(link.title), normalized(slug === "llms.txt" ? "" : slug)].some(
			name => name.length > 2 && ` ${prose} `.includes(` ${name} `),
		);
	});
	if (named.length) return named.slice(0, 3).map(({ link }) => link);
	const [best, next] = matches;
	if (!best || (best.score === next?.score && best.score < 8)) return [];
	return [best.link];
}

function passages(content: string, url: string, terms: string[], overview: boolean): DocsPassage[] {
	const title = /^#\s+(.+)/m.exec(content)?.[1] ?? "Published documentation";
	const titleTerms = new Set(words(title));
	const exactTitle = terms.length > 1 && terms.every(term => titleTerms.has(term));
	const candidates = content
		.split(/\r?\n\s*\r?\n/)
		.map(text => text.trim())
		.filter(text => text.length >= 50 && !/^(?:#|>|\||[-*] \[|```|~~~|<(?:!doctype|html))/i.test(text))
		.map(text => {
			const excerpt = text.length <= 2400 ? text : text.slice(0, 2400).replace(/\s+\S*$/, "");
			return { text: excerpt, score: overlap(terms, excerpt) };
		})
		.filter(candidate => candidate.score > 0 || exactTitle)
		.sort((a, b) => b.score - a.score);
	const chosen = candidates.slice(0, 3);
	const evidenceTerms = exactTitle ? 0 : Math.min(overview ? 1 : 3, terms.length);
	if (!chosen.length || overlap(terms, chosen.map(candidate => candidate.text).join(" ")) < evidenceTerms) return [];
	return chosen.map(({ text }) => ({ title, text, citation: url, readUri: url }));
}

function publicPage(feed: string, scope: string): string | undefined {
	const pathname = new URL(feed).pathname;
	const document = /^(.*)\/_llms\/content\/content\.txt$/.exec(pathname)?.[1];
	if (document) {
		const url = portalUrl(`${document}/`, feed);
		return url?.pathname.startsWith(scope) ? url.href : undefined;
	}
	const match = /^(.*?)\/_llms-txt\/([a-z][a-z0-9-]*)\/(.+)\.txt$/.exec(pathname);
	if (!match) return;
	const [, project, locale, slug] = match;
	const url = portalUrl(`${project}/${locale}/${slug === "index" ? "" : `${slug}/`}`, feed);
	if (url?.pathname.startsWith(scope)) return url.href;
}

class PortalWalk {
	readonly seen = new Set<string>();
	readonly gaps: string[] = [];
	readonly signal: AbortSignal;
	requests = 0;
	bytes = 0;

	constructor(
		readonly deps: PortalDependencies,
		readonly userSignal?: AbortSignal,
	) {
		const timeout = AbortSignal.timeout(MAX_ELAPSED_MS);
		this.signal = userSignal ? AbortSignal.any([userSignal, timeout]) : timeout;
	}

	async read(url: string, maxBytes: number, headers?: Record<string, string>): Promise<BoundedPageResult | undefined> {
		this.userSignal?.throwIfAborted();
		if (this.seen.has(url)) return;
		if (this.requests >= MAX_REQUESTS || this.bytes >= MAX_BYTES || this.signal.aborted) {
			this.gaps.push("Portal retrieval limit reached.");
			return;
		}
		this.seen.add(url);
		this.requests++;
		try {
			const result = await loadBoundedPage(url, {
				fetch: this.deps.fetch,
				signal: this.signal,
				headers,
				maxBytes: Math.min(maxBytes, MAX_BYTES - this.bytes),
			});
			this.bytes += result.bytes;
			if (result.failure) this.gaps.push(`${url} was skipped (${result.failure}).`);
			return result;
		} catch {
			this.userSignal?.throwIfAborted();
			if (this.signal.aborted) this.gaps.push("Portal retrieval time limit reached.");
		}
	}

	async verify(found: DocsPassage[], scope: string): Promise<DocsPassage[]> {
		const page = publicPage(found[0].readUri, scope);
		if (!page) return found;
		const result = await this.read(page, MAX_FEED_BYTES);
		if (!result?.ok || result.contentType !== "text/html") return found;
		const { document } = parseHTML(result.content);
		const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href");
		const main = document.querySelector("main");
		if (!canonical || portalUrl(canonical, page)?.href !== page || !main) return found;
		const text = normalized(main.textContent);
		return found.map(passage => (text.includes(normalized(passage.text)) ? { ...passage, citation: page } : passage));
	}

	async project(
		project: FeedLink,
		root: string,
		terms: string[],
		overview: boolean,
		locale?: string,
	): Promise<DocsPassage[]> {
		const location = new URL(project.url);
		const scope = location.pathname.slice(0, location.pathname.lastIndexOf("/") + 1);
		const inside = (link: FeedLink) => {
			const pathname = new URL(link.url).pathname;
			return scope === "/"
				? /^\/(?:_llms-txt\/|[a-z-]+\/llms\.txt$|llms-(?:small|full)\.txt$)/.test(pathname) &&
						(!directory(root).some(entry => entry.url === link.url) || link.url === project.url)
				: pathname.startsWith(scope);
		};
		const readFeed = async (url: string, limit = MAX_FEED_BYTES) => {
			const result = await this.read(url, limit);
			if (!result?.ok) return "";
			const markdown = result.content.replace(/<!--[\s\S]*?-->/g, "").trimStart();
			return markdown.startsWith("# ") ? markdown : "";
		};
		const initial = scope === "/" ? root : await readFeed(project.url, MAX_INDEX_BYTES);
		if (!initial) return [];
		const projectLinks = parseLinks(initial, project.url).filter(inside);
		const subjectTerms = new Set(words(project.title));
		const focusedTerms = terms.filter(term => !subjectTerms.has(term));
		const rankingTerms = focusedTerms.length ? focusedTerms : terms;
		const collect = async (index: string, indexUrl: string): Promise<DocsPassage[]> => {
			const queue: Array<{ url: string; score: number; depth: number }> = [];
			const queued = new Set([indexUrl]);
			const enqueue = (content: string, url: string, depth: number, score: number): boolean => {
				const links = parseLinks(content, url).filter(link => inside(link) && NAVIGATION_GROUPS.has(link.group));
				if (!links.length) return false;
				const available = links.filter(link => !this.seen.has(link.url) && !queued.has(link.url));
				if (available.length && depth >= MAX_DEPTH) {
					this.gaps.push("Portal navigation depth limit reached.");
					return true;
				}
				// Good descriptions let a branch outrank opaque directories. When indexes
				// lack descriptions, breadth at the same depth precedes speculation deeper down.
				const scores = ranked(available, rankingTerms)
					.map(match => ({
						...match,
						score:
							match.score > 0
								? match.score + overlap(terms, match.link.title) + overlap(terms, match.link.description)
								: match.score,
					}))
					.sort((a, b) => b.score - a.score);
				const relevant = scores.filter(match => match.score > 0);
				const choices = (relevant.length ? relevant : scores).slice(0, relevant.length ? 5 : 3);
				for (const match of choices) {
					const { url: target } = match.link;
					queue.push({ url: target, score: Math.max(match.score, score * 0.6), depth: depth + 1 });
					queued.add(target);
				}
				return true;
			};
			let current = { url: indexUrl, score: 0, depth: 0 };
			let content = index;
			for (;;) {
				if (this.requests >= MAX_REQUESTS && !content) return [];
				if (content && !enqueue(content, current.url, current.depth, current.score)) {
					const found = passages(content, current.url, rankingTerms, overview);
					if (found.length) return this.verify(found, scope);
				}
				queue.sort((a, b) => b.score - a.score || a.depth - b.depth);
				const next = queue.shift();
				if (!next) return [];
				current = next;
				content = await readFeed(next.url, next.url.endsWith("/llms.txt") ? MAX_INDEX_BYTES : MAX_FEED_BYTES);
			}
		};
		const searchIndex = async (index: string, indexUrl: string): Promise<DocsPassage[]> => {
			const focused = await collect(index, indexUrl);
			if (focused.length) return focused;
			const editions = parseLinks(index, indexUrl).filter(inside);
			for (const kind of ["small", "full"]) {
				const feed = editions.find(link => new URL(link.url).pathname.endsWith(`/llms-${kind}.txt`));
				if (!feed) continue;
				const content = await readFeed(feed.url);
				const found = passages(content, feed.url, rankingTerms, overview);
				if (found.length) return found;
			}
			return [];
		};
		if (locale && locale !== "en") {
			const localeUrl = `${ORIGIN + scope + locale}/llms.txt`;
			const translated = projectLinks.find(link => link.url === localeUrl && link.group === "Translations");
			const localized = translated ? await readFeed(translated.url, MAX_INDEX_BYTES) : "";
			if (localized) {
				const evidence = await searchIndex(localized, localeUrl);
				if (evidence.length) return evidence;
			}
			this.gaps.push(`${project.title} has no matching ${locale} feed evidence. Using English.`);
		}
		return searchIndex(initial, project.url);
	}
}

export class DocsPortal {
	#root?: RootCache;

	constructor(private readonly deps: PortalDependencies = {}) {}

	async #loadRoot(): Promise<RootCache | undefined> {
		if (this.#root || !this.deps.cacheFile) return this.#root;
		try {
			const file = Bun.file(this.deps.cacheFile);
			if (file.size > MAX_INDEX_BYTES * 2) return;
			const cache = (await file.json()) as Partial<RootCache> | null;
			if (
				typeof cache?.content === "string" &&
				typeof cache.storedAt === "number" &&
				(cache.etag === undefined || typeof cache.etag === "string") &&
				(cache.modified === undefined || typeof cache.modified === "string") &&
				directory(cache.content).length
			) {
				this.#root = { ...cache, content: cache.content, storedAt: cache.storedAt };
			}
		} catch {
			// A missing or unreadable cache is replaced by the next valid index.
		}
		return this.#root;
	}

	async #saveRoot(root: RootCache): Promise<void> {
		this.#root = root;
		const file = this.deps.cacheFile;
		if (!file) return;
		const temporary = `${file}.${randomUUID()}.tmp`;
		try {
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(temporary, JSON.stringify(root), { mode: 0o600, flag: "wx" });
			await fs.rename(temporary, file);
		} catch {
			// The fetched index remains available in memory.
		} finally {
			await fs.rm(temporary, { force: true }).catch(() => {});
		}
	}

	async retrieve({ query, locale, signal, fetchEnabled = true }: PortalRequest): Promise<PortalResult> {
		signal?.throwIfAborted();
		const walk = new PortalWalk(this.deps, signal);
		const result = (
			status: PortalResult["status"],
			found: DocsPassage[] = [],
			projects?: FeedLink[],
		): PortalResult => ({
			source: "portal",
			status,
			passages: found,
			projects,
			gaps: [...new Set(walk.gaps)],
			requests: walk.requests,
		});
		if (!fetchEnabled) {
			walk.gaps.push("Portal retrieval requires fetch.enabled.");
			return result("disabled");
		}
		const now = this.deps.now?.() ?? Date.now();
		let root = await this.#loadRoot();
		let status: PortalResult["status"] = "cached";
		if (!root || now < root.storedAt || now - root.storedAt >= FRESH_MS) {
			const headers: Record<string, string> = {};
			if (root?.etag) headers["If-None-Match"] = root.etag;
			if (root?.modified) headers["If-Modified-Since"] = root.modified;
			const received = await walk.read(PORTAL_ROOT, MAX_INDEX_BYTES, headers);
			if (root && received?.status === 304 && !received.failure) {
				root = { ...root, storedAt: now };
				await this.#saveRoot(root);
				status = "validated";
			} else if (received?.ok && directory(received.content).length) {
				root = { content: received.content, storedAt: now, ...received.validator };
				await this.#saveRoot(root);
				status = "live";
			} else if (root) {
				walk.gaps.push("Portal index unavailable. Discovery uses the last valid cached index.");
			}
		}
		if (!root) {
			walk.gaps.push("The portal directory is unavailable.");
			return result("unavailable");
		}
		const projects = directory(root.content);
		if (!query?.trim()) return result(status, [], projects);
		const terminology = query
			.replace(/\bclient access\b/gi, "$& actual source authorization")
			.replace(
				/\b(?:source[- ]country|country[- ](?:policy|matcher))\b/gi,
				"$& actual source address authorization classification default deny",
			);
		const terms = [...new Set(words(terminology))];
		const selected = selectProjects(projects, query, terms);
		if (!selected.length)
			walk.gaps.push("No project could be selected from the portal directory. Specify the project or demo.");
		const found: DocsPassage[] = [];
		for (const project of selected) {
			const otherNames = new Set(selected.filter(entry => entry !== project).flatMap(entry => words(entry.title)));
			const projectTerms = terms.filter(term => !otherNames.has(term));
			const evidence = await walk.project(project, root.content, projectTerms, selected.length > 1, locale);
			if (!evidence.length) walk.gaps.push(`Relevant evidence is unavailable for ${project.title}.`);
			found.push(...evidence);
		}
		signal?.throwIfAborted();
		return result(status, found);
	}
}
