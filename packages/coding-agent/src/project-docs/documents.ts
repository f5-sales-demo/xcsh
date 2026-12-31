import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { parseFrontmatter } from "@f5-sales-demo/pi-utils";
import { marked } from "marked";
import { type DocsNavEntry, docsLocales, docsNavigation } from "./navigation";

const DOCS_ORIGIN = "https://xcsh-docs.invalid";
export const DOCS_PAGE = /\.mdx?$/iu;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

export type DocsDestination = { path: string; anchor?: string } | { url: string };

function markdownLabel(value: string): string {
	return value
		.replace(/\s+/gu, " ")
		.trim()
		.replace(/[\\\x60*_{}[\]<>]/gu, "\\$&");
}

function literalAttribute(source: string, name: string): string | undefined {
	return new RegExp(`\\b${name}\\s*=\\s*(['"])(.*?)\\1`, "su").exec(source)?.[2];
}

function staticMdx(source: string): string {
	return source
		.replace(
			/^[ \t]*import[ \t]+(?:(?:[\w* ]*,?[ \t]*)?\{[^}]*\}|[^;\r\n]*?)\s+from[ \t]+["\x27][^"\x27\r\n]+["\x27][ \t]*;?[ \t]*$/gmu,
			"",
		)
		.replace(/^\s*<LinkCard\b([\s\S]*?)\/>\s*$/gmu, (source, attributes: string) => {
			const title = literalAttribute(attributes, "title");
			const href = literalAttribute(attributes, "href");
			if (!title || !href || /[\s<>]/u.test(href)) return source;
			const description = literalAttribute(attributes, "description");
			const link = markdownLabel(title);
			return `\n- [${link}](<${href}>)${description ? ` — ${markdownLabel(description)}` : ""}\n`;
		})
		.replace(/^\s*<\/?(?:CardGrid|Aside|Steps|Tabs|Card|TabItem)\b[^>]*>\s*$/gmu, (tag: string) => {
			const label = literalAttribute(tag, "title") ?? literalAttribute(tag, "label");
			return label ? `\n**${markdownLabel(label)}**\n\n` : "\n";
		});
}

function displayMdx(markdown: string): string {
	const chunks: string[] = [];
	let offset = 0;
	for (const token of marked.lexer(markdown)) {
		if (token.type !== "code") continue;
		const start = markdown.indexOf(token.raw, offset);
		if (start < 0) continue;
		chunks.push(staticMdx(markdown.slice(offset, start)), token.raw);
		offset = start + token.raw.length;
	}
	chunks.push(staticMdx(markdown.slice(offset)));
	return chunks.join("");
}

export function docsMarkdown(raw: string, path: string): string {
	const text = Bun.stripANSI(raw)
		.replace(/\r\n?/gu, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, "");
	const { frontmatter, body } = text.startsWith("---\n")
		? parseFrontmatter(text, { source: path, normalize: false, level: "fatal" })
		: { frontmatter: {}, body: text };
	const title = typeof frontmatter.title === "string" ? markdownLabel(frontmatter.title) : "";
	const description = typeof frontmatter.description === "string" ? markdownLabel(frontmatter.description) : "";
	let authored = /\.mdx$/iu.test(path) ? displayMdx(body).trim() : body.trim();
	const heading = title ? marked.lexer(authored)[0] : undefined;
	if (heading?.type === "heading" && heading.depth === 1 && docsHeadingSlug(heading.text) === docsHeadingSlug(title))
		authored = authored.slice(heading.raw.length).trimStart();
	return [title ? `# ${title}` : "", description, authored].filter(Boolean).join("\n\n");
}

export function docsHeadingSlug(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/gu, "-");
}

function routeFor(page: string): string {
	return (
		"/" +
		page
			.replace(DOCS_PAGE, "")
			.replace(/(?:^|\/)index$/iu, "")
			.replace(/\/+$/u, "")
			.toLowerCase()
	);
}

export class DocsDocuments {
	readonly #pages = new Map<string, string>();
	readonly #routes = new Map<string, string>();
	readonly #locales: ReadonlySet<string>;
	readonly #navigation = new Map<string | undefined, readonly DocsNavEntry[]>();

	constructor(
		readonly homepage: string,
		input: string,
		site?: string,
	) {
		for (const file of readdirSync(input, { recursive: true, withFileTypes: true }).sort((a, b) =>
			join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)),
		)) {
			if (!file.isFile() || !DOCS_PAGE.test(file.name)) continue;
			const absolute = join(file.parentPath, file.name);
			const path = relative(input, absolute).split(sep).join("/");
			this.#pages.set(path, absolute);
			const route = routeFor(path);
			if (!this.#routes.has(route) || /\.mdx$/iu.test(path)) this.#routes.set(route, path);
		}
		if (site) {
			for (const name of ["llms.txt", "llms-full.txt", "llms-small.txt"]) {
				this.#pages.set(name, join(site, name));
			}
		}
		this.#routes.set("/", homepage);
		this.#locales = docsLocales(this.#pages.keys());
	}

	navigation(path = this.homepage): readonly DocsNavEntry[] {
		const segment = path.split("/")[0]!;
		const edition = this.#locales.has(segment) ? segment : this.homepage.split("/")[0]!;
		const locale = this.#locales.has(edition) ? edition : undefined;
		let entries = this.#navigation.get(locale);
		if (!entries) {
			entries = docsNavigation(this.#pages, this.#locales, locale);
			this.#navigation.set(locale, entries);
		}
		return entries;
	}

	has(path: string): boolean {
		return this.#pages.has(path);
	}

	read(path: string): string {
		const file = this.#pages.get(path);
		if (!file) throw new Error(`The Docs preview could not find ${path}.`);
		if (statSync(file).size > MAX_PAGE_BYTES) throw new Error("The Docs preview supports pages up to 2 MiB.");
		const raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
		return docsMarkdown(raw, path);
	}

	resolve(href: string, from: string): DocsDestination | undefined {
		if (!href || /[\p{Cc}\p{Cf}\\]/u.test(href)) return;
		try {
			const web = /^(?:https?:)?\/\//iu.test(href);
			const source = new URL(href, `${DOCS_ORIGIN}/${from}`);
			if (web)
				return /^(?:https?):$/u.test(source.protocol) && !source.username && !source.password
					? { url: source.href }
					: undefined;
			if (source.origin !== DOCS_ORIGIN) return;
			const anchor = source.hash ? decodeURIComponent(source.hash.slice(1)) : undefined;
			if (href.startsWith("#")) return { path: from, anchor };
			const routed = new URL(href, `${DOCS_ORIGIN + routeFor(from).replace(/\/$/u, "")}/`);
			const candidates = (DOCS_PAGE.test(source.pathname) ? [source, routed] : [routed, source]).map(
				url => decodeURIComponent(url.pathname).replace(/\/+$/u, "") || "/",
			);
			for (const candidate of candidates) {
				for (const path of [candidate, candidate.replace(/^\/docs\//u, "/")]) {
					const name = posix.normalize(path).slice(1);
					if (this.#pages.has(name)) return { path: name, anchor };
					const route = this.#routes.get(path.toLowerCase());
					if (route) return { path: route, anchor };
				}
			}
		} catch {
			// Invalid destinations are displayed as plain text.
		}
	}
}
