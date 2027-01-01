import { closeSync, openSync, readSync } from "node:fs";
import { posix } from "node:path";
import { isRecord, parseFrontmatter } from "@f5-sales-demo/pi-utils";

export interface DocsNavEntry {
	id: string;
	label: string;
	path?: string;
	children: readonly DocsNavEntry[];
}

type Metadata = { label: string; order: number; hidden: boolean };
type Source = Metadata & { path: string };
type Directory = { directories: Map<string, Directory>; pages: Source[]; index?: Source };

const indexFile = /(?:^|\/)index\.mdx?$/iu;
const metadataLimit = 64 * 1024;
const languages = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });

function label(value: unknown): string | undefined {
	if (typeof value !== "string") return;
	return (
		Bun.stripANSI(value)
			.replace(/[\p{Cc}\p{Cf}]/gu, " ")
			.trim()
			.replace(/\s+/gu, " ") || undefined
	);
}

function titleFromName(name: string): string {
	return name
		.replace(/\.mdx?$/iu, "")
		.replace(/[-_]+/gu, " ")
		.replace(/^\p{Ll}/u, letter => letter.toUpperCase());
}

function metadata(file: string, fallback: string): Metadata {
	let frontmatter: Record<string, unknown> = {};
	try {
		const fd = openSync(file, "r");
		try {
			const bytes = Buffer.alloc(metadataLimit);
			const size = readSync(fd, bytes);
			const text = bytes.subarray(0, size).toString("utf8").replace(/\r\n?/gu, "\n");
			const block = /^---\n[\s\S]*?\n---(?:\n|$)/u.exec(text)?.[0];
			if (block) frontmatter = parseFrontmatter(block, { normalize: false, level: "off" }).frontmatter;
		} finally {
			closeSync(fd);
		}
	} catch {
		// The name still provides a navigation label when metadata is unavailable.
	}
	const sidebar = isRecord(frontmatter.sidebar) ? frontmatter.sidebar : {};
	return {
		label: label(sidebar.label) ?? label(frontmatter.title) ?? label(frontmatter.page_title) ?? fallback,
		order: typeof sidebar.order === "number" && Number.isFinite(sidebar.order) ? sidebar.order : Infinity,
		hidden: sidebar.hidden === true,
	};
}

export function docsLocales(paths: Iterable<string>): ReadonlySet<string> {
	const locales = new Set<string>();
	for (const path of paths) {
		const code = /^([a-z]{2,3}(?:-[a-z0-9]{2,8})*)\/index\.mdx?$/iu.exec(path)?.[1];
		if (!code) continue;
		try {
			if (languages.of(code)) locales.add(code);
		} catch {
			// A regular directory may look like a locale without being a language tag.
		}
	}
	return locales;
}

function directory(): Directory {
	return { directories: new Map(), pages: [] };
}

export function docsNavigation(
	pages: ReadonlyMap<string, string>,
	locales: ReadonlySet<string>,
	locale?: string,
): readonly DocsNavEntry[] {
	const candidates = new Map<string, { path: string; file: string; priority: number; relative: string }>();
	for (const [path, file] of pages) {
		if (!/\.mdx?$/iu.test(path)) continue;
		const parts = path.split("/");
		if (parts.some(part => part.startsWith(".") || part.startsWith("_"))) continue;
		const localized = parts.length > 1 && locales.has(parts[0]!);
		if (localized && parts.shift() !== locale) continue;
		const relative = parts.join("/");
		if (/^index\.mdx?$/iu.test(relative)) continue;
		const key = relative.replace(/\.mdx?$/iu, "").toLowerCase();
		const priority = Number(localized) * 2 + Number(/\.mdx$/iu.test(relative));
		if (priority > (candidates.get(key)?.priority ?? -1)) candidates.set(key, { path, file, priority, relative });
	}

	const tree = directory();
	for (const { path, file, relative } of candidates.values()) {
		const parts = relative.split("/");
		const name = parts.pop()!;
		let group = tree;
		for (const part of parts) {
			let child = group.directories.get(part);
			if (!child) {
				child = directory();
				group.directories.set(part, child);
			}
			group = child;
		}
		const index = indexFile.test(name);
		const source = { ...metadata(file, titleFromName(index ? parts.at(-1)! : name)), path };
		if (index) group.index = source;
		else if (!source.hidden) group.pages.push(source);
	}

	const flatten = (group: Directory, prefix: string): DocsNavEntry[] => {
		const entries = group.pages.map(({ label, order, path }) => ({
			order,
			item: { id: `page:${path}`, label, path, children: [] } as DocsNavEntry,
		}));
		for (const [name, child] of group.directories) {
			const relative = posix.join(prefix, name);
			const children = flatten(child, relative);
			const landing = child.index;
			const path = landing?.hidden ? undefined : landing?.path;
			if (!children.length && !path) continue;
			entries.push({
				order: landing?.order ?? Infinity,
				item: {
					id: `group:${locale ? `${locale}/` : ""}${relative}`,
					label: landing?.label ?? titleFromName(name),
					path,
					children,
				},
			});
		}
		return entries
			.sort(
				(a, b) =>
					a.order - b.order || a.item.label.localeCompare(b.item.label) || a.item.id.localeCompare(b.item.id),
			)
			.map(({ item }) => item);
	};
	return flatten(tree, "");
}
