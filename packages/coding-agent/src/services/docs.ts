import * as path from "node:path";
import { getXCSHConfigDir } from "@f5-sales-demo/pi-utils";
import { classifyApiCatalogPreflight } from "../internal-urls/api-catalog-preflight";
import type { InternalResource } from "../internal-urls/types";
import { apiSchemaQuestionField, docsCitationDirective } from "../routing/docs-intent";
import { type DocsPassage, DocsPortal, type PortalResult } from "./docs-portal";

export const DOCS_TOOL_NAME = "xcsh_docs";
export const DOCS_MAX_QUERY_BYTES = 512;
export const docsSources = ["portal", "f5", "terraform"] as const;
export type DocsSource = (typeof docsSources)[number];

export interface DocsRequest {
	query?: string;
	source?: DocsSource;
}

interface PinnedResult {
	source: "f5" | "terraform";
	status: "pinned" | "live" | "ambiguous" | "unavailable" | "disabled";
	passages: DocsPassage[];
	gaps: string[];
	provenance?: string;
	choices?: Array<{ label: string; readUri: string }>;
}

export type DocsResult = PortalResult | PinnedResult;

const portal = new DocsPortal({ cacheFile: path.join(getXCSHConfigDir(), "cache", "docs-portal-index.json") });
const F5_ROOT = "xcsh://docs/f5/";
const TERRAFORM_ROOT = "xcsh://docs/terraform/";
const RELEASE_PREFIX = `${TERRAFORM_ROOT}release/`;

interface DocsOptions {
	fetchEnabled: boolean;
	releaseAllowed?: boolean;
	signal?: AbortSignal;
	resolve: (uri: string) => Promise<InternalResource>;
}

export function chooseDocsSource(query: string): DocsSource {
	const explicit =
		/\b(?:source[=: ]+|(?:from|use|using) (?:the )?)(portal|f5|terraform)(?:\s+source\b|\s+only\b|$)/i.exec(
			query,
		)?.[1];
	if (explicit) return explicit.toLowerCase() as DocsSource;
	if (query.startsWith(RELEASE_PREFIX)) return "terraform";
	if (/^xcsh:\/\/docs\/f5\/|\b(?:official|bundled) F5 (?:product )?doc/i.test(query)) return "f5";
	if (
		/\b(?:Canada(?: topology)?|Canadian traffic path|sales demo|demo guide|docs portal|portal (?:directory|documentation)|xcsh GitHub Action|marketplace for (?:Claude Code|xcsh)|xcsh Chrome extension|VS Code extension|CDN simulator|traffic generator|origin server)\b/i.test(
			query,
		)
	)
		return "portal";
	if (
		/\b(?:Terraform|HCL|(?:resource|data|ephemeral)\s+"xcsh_[a-z]|provider schema)\b/i.test(query) ||
		query.startsWith(TERRAFORM_ROOT)
	)
		return "terraform";
	if (
		/\b(?:xcsh|documentation portal|demo)\b/i.test(query) &&
		!/\b(?:F5 (?:XC|Distributed Cloud)|general F5)\b/i.test(query)
	)
		return "portal";
	return "f5";
}

const localeNames: Record<string, string> = {
	arabic: "ar",
	chinese: "zh-cn",
	french: "fr",
	français: "fr",
	german: "de",
	hindi: "hi",
	italian: "it",
	japanese: "ja",
	korean: "ko",
	portuguese: "pt-br",
	spanish: "es",
	thai: "th",
	"traditional chinese": "zh-tw",
	"simplified chinese": "zh-cn",
};

export function requestedDocsLocale(query: string): string | undefined {
	const explicit = [...query.matchAll(/\blocale[=:]\s*([a-z]+(?:-[a-z]{2})?)\b/gi)].at(-1)?.[1];
	if (explicit) {
		const code = explicit.toLowerCase();
		return Object.hasOwn(localeNames, code) ? localeNames[code] : code;
	}
	for (const match of query.matchAll(
		/\b(?:in|en)\s+(traditional chinese|simplified chinese|[\p{L}]+(?:-[a-z]{2})?)\b/giu,
	)) {
		const language = match[1].toLowerCase();
		if (language === "en" || language === "english") return "en";
		if (Object.hasOwn(localeNames, language)) return localeNames[language];
		if (Object.values(localeNames).includes(language)) return language;
	}
}

function evidenceLinks(content: string, prefix: string): string[] {
	const links = [...content.matchAll(/^\s*(?:-\s*)?Read:\s*`?(xcsh:\/\/[^\s`]+)`?\s*$/gm)]
		.map(match => match[1])
		.filter(uri => uri.startsWith(prefix));
	return [...new Set(links)];
}

function compactEvidence(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const boundary = text.lastIndexOf("\n\n", limit);
	return (
		(boundary > limit / 2 ? text.slice(0, boundary) : text.slice(0, limit)) +
		"\n\n[Excerpt ends here. Read the full section for the remainder.]"
	);
}

async function pinnedEvidence(
	uri: string,
	resolve: DocsOptions["resolve"],
	signal?: AbortSignal,
): Promise<DocsPassage | undefined> {
	signal?.throwIfAborted();
	const { content } = await resolve(uri);
	signal?.throwIfAborted();
	const cite = /^Cite: (https:\/\/[^\s)]+)(.*)$/m.exec(content);
	if (cite?.index !== 0 || /^Oversized section:/m.test(content)) return;
	const heading = /^#{1,6}\s+(.+)/m.exec(content)?.[1];
	const title = heading ?? (new URL(uri).hash.slice(1) || new URL(uri).pathname.split("/").at(-2) || "Documentation");
	const text = content.slice(content.indexOf("\n") + 1).trim();
	return { title, citation: cite[1], readUri: uri, text: compactEvidence(text, 12_000) };
}

export async function retrieveDocs({ query, source }: DocsRequest, options: DocsOptions): Promise<DocsResult> {
	query = query?.trim() ?? "";
	if (Buffer.byteLength(query) > DOCS_MAX_QUERY_BYTES)
		throw new Error(`Documentation questions can use up to ${DOCS_MAX_QUERY_BYTES} UTF-8 bytes.`);
	options.signal?.throwIfAborted();
	source ??= query ? chooseDocsSource(query) : "portal";
	if (source === "portal") {
		return portal.retrieve({
			query: query.replace(/\s+locale:[a-z-]+$/i, ""),
			locale: requestedDocsLocale(query),
			signal: options.signal,
			fetchEnabled: options.fetchEnabled,
		});
	}
	const result: PinnedResult = { source, status: "pinned", passages: [], gaps: [] };
	const prefix = source === "f5" ? F5_ROOT : TERRAFORM_ROOT;
	if (
		source === "terraform" &&
		query.startsWith(RELEASE_PREFIX) &&
		(!options.fetchEnabled || options.releaseAllowed === false)
	) {
		return {
			...result,
			status: "disabled",
			gaps: [
				options.releaseAllowed === false
					? "Release documentation is unavailable in the active tenant workspace."
					: "Release documentation requires fetch.enabled.",
			],
		};
	}
	if (!query)
		return { ...result, status: "unavailable", gaps: ["Enter a question or a canonical documentation URI."] };
	try {
		const field = source === "f5" ? apiSchemaQuestionField(query) : undefined;
		if (field) {
			const schema = classifyApiCatalogPreflight(`${query} API schema`, { toolsEnabled: true });
			if (schema) {
				const uri = new URL(`xcsh://api-spec/${schema.domain}`);
				uri.searchParams.set("resource", schema.resource);
				uri.searchParams.set("field", field);
				const passage = await pinnedEvidence(uri.href, options.resolve, options.signal);
				if (passage?.title.endsWith(" — Field projection")) return { ...result, passages: [passage] };
			}
		}
		if (query.startsWith(prefix) && !/\s/.test(query)) {
			const passage = await pinnedEvidence(query, options.resolve, options.signal);
			if (passage) result.passages.push(passage);
			if (query.startsWith(RELEASE_PREFIX)) result.status = "live";
		} else {
			const lookup = new URL(prefix);
			const suffix = /(?<=[.!?])\s+([^.!?]+[.!?]?)$/.exec(query);
			const subject = suffix && docsCitationDirective.test(suffix[1]) ? query.slice(0, suffix.index) : query;
			lookup.searchParams.set("search", subject);
			lookup.searchParams.set("limit", source === "f5" ? "3" : "4");
			if (source === "f5") {
				const domain = query.match(
					/\b(?:docs\.cloud\.f5\.com|community\.f5\.com|my\.f5\.com|www\.f5\.com)\b/i,
				)?.[0];
				if (domain) lookup.searchParams.set("source", domain.toLowerCase().replaceAll(".", "-"));
				const language = requestedDocsLocale(query);
				if (language) lookup.searchParams.set("language", language);
			}
			const search = (await options.resolve(lookup.href)).content;
			options.signal?.throwIfAborted();
			result.provenance = search
				.split("\n")
				.filter(line => /^(?:Provider|Snapshot|Commit|Receipt SHA-256|Source archive SHA-256):/.test(line))
				.join("\n");
			const links = evidenceLinks(search, prefix);
			if (source === "terraform" && !/^Selected leaf;/m.test(search)) {
				if (/^Narrowing choices;/m.test(search)) {
					result.status = "ambiguous";
					const reason = /^Reason: (.+)/m.exec(search)?.[1];
					result.gaps.push(reason ?? "Terraform evidence requires narrowing the provider role or schema branch.");
					result.choices = search.split(/(?=^## )/m).flatMap(candidate => {
						const title = /^## (.+)/.exec(candidate)?.[1];
						const schema = /^Schema path: (.+)/m.exec(candidate)?.[1];
						const [readUri] = evidenceLinks(candidate, prefix);
						return title && readUri ? [{ label: schema ? `${title} · ${schema}` : title, readUri }] : [];
					});
				}
			} else {
				for (const uri of links.slice(0, source === "f5" ? 3 : 1)) {
					const passage = await pinnedEvidence(uri, options.resolve, options.signal);
					if (passage) result.passages.push(passage);
				}
			}
		}
	} catch (error) {
		options.signal?.throwIfAborted();
		result.gaps.push(error instanceof Error ? error.message : "Unable to read documentation evidence.");
	}
	if (!result.passages.length && !result.gaps.length)
		result.gaps.push("No verified documentation passage matched the request.");
	if (!result.passages.length && result.status !== "ambiguous") result.status = "unavailable";
	return result;
}

export function formatDocs(result: DocsResult): string {
	const lines = [`# Documentation (${result.source})`, "", `Retrieval: ${result.status}`];
	if ("requests" in result) {
		lines.push(`Portal requests: ${result.requests}`);
		let group: string | undefined;
		for (const entry of result.projects ?? []) {
			if (entry.group && entry.group !== group) {
				group = entry.group;
				lines.push("", `## ${group}`, "");
			}
			lines.push(`- [${entry.title}](${entry.url})${entry.description ? ` — ${entry.description}` : ""}`);
		}
	} else {
		if (result.provenance) lines.push("", result.provenance);
		for (const choice of result.choices ?? []) lines.push(`- ${choice.label} · \`${choice.readUri}\``);
	}
	for (const gap of result.gaps) lines.push("", `Evidence gap: ${gap}`);
	if (result.source === "terraform" && result.status === "ambiguous") {
		lines.push(
			"",
			"Clarification needed: Which Terraform resource or data source and field should I look up?",
			"The listed choices are search candidates. Give a field citation after retrieving the matching passage.",
		);
	}
	for (const passage of result.passages) {
		lines.push("", `## ${passage.title}`, `Cite: ${passage.citation}`, `Read: ${passage.readUri}`, "", passage.text);
	}
	return lines.join("\n");
}

export function formatClientSideDefenseDefinition(result: DocsResult, readUri: string): string {
	const passage = result.passages.find(item => "readUri" in item && item.readUri === readUri);
	if (result.status !== "pinned" || !passage || !("text" in passage) || !("citation" in passage))
		return formatDocs(result);
	const lead = passage.text
		.split(/\n\n/)
		.find(paragraph => /^F5®? Distributed Cloud Client-Side Defense\b/i.test(paragraph));
	if (!lead) return formatDocs(result);
	return lead + "\n\n[" + passage.title + "](" + passage.citation + ")";
}
