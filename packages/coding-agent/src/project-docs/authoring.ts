import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isEnoent } from "@f5-sales-demo/pi-utils";
import { generateUnifiedDiffString } from "../edit/diff";
import type { ProjectDocsIntent, ProjectDocsReference } from "../routing/project-docs-intent";
import { DOCS_HOMEPAGES } from "./source";

const maxPageBytes = 128 * 1024;
type AuthoringIntent = Extract<ProjectDocsIntent, { kind: "create" | "edit" }>;
type FileRevision = { content: string; version: string; mode: number };

export interface ProjectDocsReceipt extends ProjectDocsReference {
	kind: "project-docs-applied";
	folders: string[];
	files: { path: string; diff: string }[];
}

export function projectDocsReceipt(value: unknown): value is ProjectDocsReceipt {
	return !!value && typeof value === "object" && "kind" in value && value.kind === "project-docs-applied";
}

export function docsPagePath(path: string): string {
	const relative = path.replace(/^docs\//u, "");
	if (relative.length > 200 || !/^(?:[a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*\.mdx?$/iu.test(relative))
		throw new Error("Choose a Markdown page within the project's docs directory.");
	return relative;
}

function entry(path: string) {
	try {
		return lstatSync(path, { bigint: true });
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

function revision(path: string): FileRevision | undefined {
	const stat = entry(path);
	if (!stat) return;
	if (!stat.isFile() || stat.size > maxPageBytes) throw new Error("Choose a regular Markdown file under 128 KiB.");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size > maxPageBytes)
			throw new Error("Docs changed during inspection.");
		const buffer = Buffer.alloc(Number(opened.size) + 1);
		const size = readSync(fd, buffer, 0, buffer.length, 0);
		const after = fstatSync(fd, { bigint: true });
		if (after.size !== BigInt(size) || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs)
			throw new Error("Docs changed during inspection.");
		const content = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
		const digest = createHash("sha256").update(buffer.subarray(0, size)).digest("hex");
		return {
			content,
			version: [opened.dev, opened.ino, opened.mode, opened.mtimeNs, opened.ctimeNs, digest].join(":"),
			mode: Number(opened.mode & 0o777n),
		};
	} finally {
		closeSync(fd);
	}
}

function directoryStamp(path: string): string {
	const stat = entry(path);
	if (!stat) return "";
	if (!stat.isDirectory()) throw new Error("A Docs directory must be a real directory within the active project.");
	return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

function anchors(paths: Iterable<string>): string[] {
	const urls = new Set<string>();
	for (const path of paths) {
		const url = new URL(path);
		if (url.protocol !== "https:" || url.username || url.password || /\s|[<>()\\]/u.test(path))
			throw new Error("Use public HTTPS links for documentation sources.");
		urls.add(url.href);
	}
	return [...urls].slice(0, 12);
}

export class ProjectDocsDraft {
	#cwd: string;
	#root: string;
	#inspected?: {
		path: string;
		target?: FileRevision;
		homepage?: string;
		directories: string[];
		revision: string;
	};
	#applied = false;

	constructor(
		cwd: string,
		readonly intent: AuthoringIntent,
		readonly prior: ProjectDocsReference | undefined,
		private readonly current: () => boolean,
	) {
		this.#cwd = realpathSync(cwd);
		this.#root = join(this.#cwd, "docs");
	}

	#assertCurrent(): void {
		if (!this.current()) throw new Error("The active project or turn changed. Resubmit the documentation request.");
		if (this.#applied) throw new Error("This documentation request has already been applied.");
	}

	#directories(path: string): string[] {
		const result = [directoryStamp(this.#cwd), directoryStamp(this.#root)];
		let directory = this.#root;
		for (const part of path.split("/").slice(0, -1)) {
			directory = join(directory, part);
			result.push(directoryStamp(directory));
		}
		return result;
	}

	#homepage(): string | undefined {
		if (!directoryStamp(this.#root)) return;
		return DOCS_HOMEPAGES.find(path => {
			this.#directories(path);
			return entry(join(this.#root, path))?.isFile();
		});
	}

	list(): { homepage?: string; pages: string[]; newPageDirectory: string; target?: string } {
		this.#assertCurrent();
		const homepage = this.#homepage();
		const pages: string[] = [];
		let visited = 0;
		const visit = (directory: string, prefix: string, depth: number) => {
			if (depth > 8 || pages.length >= 150 || visited++ >= 150) return;
			for (const file of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
				a.name.localeCompare(b.name),
			)) {
				if (pages.length >= 150) break;
				if (!/^[a-z0-9_-][a-z0-9_.-]*$/iu.test(file.name)) continue;
				const path = prefix + file.name;
				if (file.isDirectory()) visit(join(directory, file.name), `${path}/`, depth + 1);
				else if (file.isFile() && /\.mdx?$/iu.test(file.name)) pages.push(path);
			}
		};
		if (directoryStamp(this.#root)) visit(this.#root, "", 0);
		return {
			homepage,
			pages,
			newPageDirectory: !homepage || directoryStamp(join(this.#root, "en")) ? "en/" : "",
			target: this.intent.path,
		};
	}

	read(requested: string) {
		this.#assertCurrent();
		const path = docsPagePath(requested);
		this.#directories(path);
		const file = revision(join(this.#root, path));
		if (!file) throw new Error("No documentation page exists at that path.");
		return { path, content: file.content };
	}

	inspect(requested: string) {
		this.#assertCurrent();
		const path = docsPagePath(requested);
		if (this.intent.path && path !== this.intent.path)
			throw new Error("Inspect the page named in the documentation request.");
		const directories = this.#directories(path);
		const target = revision(join(this.#root, path));
		const homepage = this.#homepage();
		if (this.intent.kind === "create") {
			if (target || DOCS_HOMEPAGES.includes(path))
				throw new Error("Choose a new guide path. The page already exists.");
			if (!homepage && !/^en\/[a-z0-9][a-z0-9-]*\.mdx$/u.test(path))
				throw new Error("Create a new site's guide at en/<title-slug>.mdx.");
			if (!this.intent.path && homepage && directoryStamp(join(this.#root, "en")) && !path.startsWith("en/"))
				throw new Error("Use the existing English documentation tree under en/.");
		} else if (!target) {
			throw new Error("The requested Docs page no longer exists. Ask which page to edit.");
		}
		const revisionToken = randomUUID();
		this.#inspected = { path, target, homepage, directories, revision: revisionToken };
		return { revision: revisionToken, path, content: target?.content, homepage };
	}

	apply(token: string, body: string, citations: string[]): ProjectDocsReceipt {
		this.#assertCurrent();
		const inspected = this.#inspected;
		if (!inspected || token !== inspected.revision)
			throw new Error("Inspect the target page before applying a draft.");
		const { path, target, directories, homepage } = inspected;
		const current = () => {
			this.#assertCurrent();
			const latest = this.#directories(path);
			if (
				directories.some((value, index) => value !== latest[index]) ||
				target?.version !== revision(join(this.#root, path))?.version ||
				homepage !== this.#homepage()
			)
				throw new Error(
					"Project documentation changed after inspection. Resubmit so I can reread the latest revision.",
				);
		};
		current();
		if (!body.trim() || Buffer.byteLength(body) > maxPageBytes)
			throw new Error("Provide a non-empty Markdown document under 128 KiB.");
		const sources = anchors(citations.length ? citations : this.prior?.path === path ? this.prior.sources : []);
		if (this.intent.deployment && sources.length === 0)
			throw new Error("Retrieve authoritative deployment documentation and cite the relevant sources.");
		let content = `${body.trimEnd()}\n`;
		if (!target && !/^---\r?\n[\s\S]*?\btitle:\s*\S[\s\S]*?\r?\n---\r?\n/u.test(content))
			throw new Error("New Docs pages require frontmatter with a title.");
		const unlinked = sources.filter(url => !content.includes(url));
		if (unlinked.length) content += `\n## Sources\n\n${unlinked.map(url => `- [Source](${url})`).join("\n")}\n`;
		const writes = target?.content === content ? [] : [{ path, content, before: target }];
		if (!homepage && this.intent.kind === "create") {
			writes.unshift({
				path: "en/index.mdx",
				content: `---\ntitle: Project documentation\n---\n\n- [Read the guide](/${path.replace(/\.mdx$/u, "/")})\n`,
				before: undefined,
			});
		}
		const files = writes.map(write => ({
			path: `docs/${write.path}`,
			diff: generateUnifiedDiffString(write.before?.content ?? "", write.content).diff,
		}));
		current();

		const folders: string[] = [];
		const staged: {
			path: string;
			directories: string[];
			temporary: string;
			destination: string;
			before?: FileRevision;
			stagedInode: bigint;
		}[] = [];
		const installed: typeof staged = [];
		try {
			for (const write of writes) {
				const destination = join(this.#root, write.path);
				let directory = this.#cwd;
				for (const part of ["docs", ...write.path.split("/").slice(0, -1)]) {
					directory = join(directory, part);
					if (directoryStamp(directory)) continue;
					mkdirSync(directory);
					folders.push(directory.slice(this.#cwd.length + 1).replaceAll("\\", "/"));
				}
				const temporary = join(dirname(destination), `.xcsh-docs-${randomUUID()}`);
				const fd = openSync(temporary, "wx", write.before?.mode ?? 0o644);
				try {
					staged.push({
						path: write.path,
						directories: this.#directories(write.path),
						temporary,
						destination,
						before: write.before,
						stagedInode: fstatSync(fd, { bigint: true }).ino,
					});
					writeFileSync(fd, write.content);
					if (write.before) fchmodSync(fd, write.before.mode);
				} finally {
					closeSync(fd);
				}
			}
			for (const change of staged) {
				this.#assertCurrent();
				const latest = this.#directories(change.path);
				if (
					change.directories.some((stamp, index) => stamp !== latest[index]) ||
					revision(change.destination)?.version !== change.before?.version
				)
					throw new Error("Project documentation changed while preparing the write.");
				if (change.before) renameSync(change.temporary, change.destination);
				else linkSync(change.temporary, change.destination);
				installed.push(change);
			}
		} catch (error) {
			// Only the initial site has two writes; both of its paths are new.
			for (const change of installed.reverse()) {
				if (!change.before && entry(change.destination)?.ino === change.stagedInode) unlinkSync(change.destination);
			}
			throw error;
		} finally {
			for (const { temporary } of staged) {
				if (entry(temporary)) unlinkSync(temporary);
			}
			if (installed.length !== writes.length) {
				for (const folder of [...folders].reverse()) {
					try {
						rmdirSync(join(this.#cwd, folder));
					} catch {
						// A concurrent editor may have populated a newly made directory.
					}
				}
			}
		}
		this.#applied = true;
		return {
			kind: "project-docs-applied",
			path,
			platform: this.intent.platform,
			method: this.intent.method,
			folders,
			files,
			sources,
		};
	}
}
