import { type FSWatcher, watch } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCS_HOMEPAGES, docsHomepage, docsIdentity, snapshotDocs } from "./source";

const DOCS_LOADING = "Loading project documentation…";
const DOCS_BUILDING = "Building project documentation…";

export interface DocsRevision {
	input: string;
	root: string;
	homepage: string;
	page?: string;
}

export type DocsBuildStatus = { state: "published" | "failed" | "closed"; message?: string };

type PublishedDocs = { root: string; digest: string; close: () => Promise<void> };

export class DocsPreview {
	available = false;
	active = false;
	message = "";
	#scope?: string;
	#identity?: string;
	#attempted?: string;
	#watcher?: FSWatcher;
	#rootWatcher?: FSWatcher;
	#scopeTimer?: ReturnType<typeof setInterval>;
	#timer?: ReturnType<typeof setTimeout>;
	#worker?: Promise<void>;
	#controller?: AbortController;
	#revision = 0;
	#dirty = false;
	#published?: PublishedDocs;
	#retiring = Promise.resolve();
	#preferredPage?: string;
	#presentation?: ReturnType<typeof Promise.withResolvers<DocsBuildStatus>>;

	constructor(
		private readonly options: {
			cwd: () => string;
			changed: () => void;
			build?: (revision: DocsRevision, signal: AbortSignal) => Promise<void>;
			load: (
				revision: DocsRevision,
				signal: AbortSignal,
			) => Promise<{
				activate: () => void;
				close: () => Promise<void>;
			}>;
			removed: () => void;
		},
	) {}

	get loading(): boolean {
		return this.message === DOCS_BUILDING || this.message === DOCS_LOADING;
	}

	start(): void {
		this.refresh();
		this.#scopeTimer ??= setInterval(() => {
			this.refresh();
			// Poll as a fallback on filesystems where recursive watching is unavailable.
			if (this.active && !this.#watcher && !this.#timer && !this.#worker) this.#schedule();
		}, 800).unref();
	}

	refresh(): void {
		const scope = this.options.cwd();
		const root = join(scope, "docs");
		const identity = docsIdentity(root);
		const available = identity !== undefined;
		if (this.#scope !== scope) {
			this.close();
			this.#rootWatcher?.close();
			this.#scope = scope;
			this.#rootWatcher = this.#watch(scope, false, () => this.refresh());
		} else if (this.active && this.#identity !== identity) {
			if (available) {
				this.#bindDocs(root);
				this.#schedule();
			} else this.close();
		}
		this.#identity = identity;
		if (available !== this.available) {
			this.available = available;
			this.options.changed();
		}
	}

	open(): boolean {
		this.refresh();
		if (!this.available) return false;
		if (this.active) return true;
		this.active = true;
		this.message = this.options.build ? DOCS_BUILDING : DOCS_LOADING;
		this.#bindDocs(join(this.#scope!, "docs"));
		this.#schedule(0);
		this.options.changed();
		return true;
	}

	present(page: string): Promise<DocsBuildStatus> {
		if (!this.open())
			return Promise.resolve({ state: "closed", message: "The active project has no docs directory." });
		this.#presentation?.resolve({ state: "closed", message: "A newer Docs page was requested." });
		this.#presentation = Promise.withResolvers<DocsBuildStatus>();
		this.#preferredPage = page;
		this.message = this.options.build ? DOCS_BUILDING : DOCS_LOADING;
		this.#schedule(0);
		this.options.changed();
		return this.#presentation.promise;
	}

	#bindDocs(root: string): void {
		this.#watcher?.close();
		this.#watcher = this.#watch(root, true, () => {
			this.refresh();
			if (this.active) this.#schedule();
		});
	}

	#watch(path: string, recursive: boolean, changed: () => void): FSWatcher | undefined {
		try {
			const watcher = watch(path, { recursive, persistent: false }, changed);
			watcher.on("error", () => {
				watcher.close();
				if (watcher === this.#watcher) this.#watcher = undefined;
				changed();
			});
			return watcher;
		} catch {
			return;
		}
	}

	#schedule(delay = 300): void {
		this.#revision++;
		this.#dirty = true;
		this.#controller?.abort();
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#drain();
		}, delay).unref();
	}

	#drain(): void {
		if (this.#worker || !this.#dirty || !this.active || this.#timer) return;
		this.#dirty = false;
		const revision = this.#revision;
		const controller = new AbortController();
		this.#controller = controller;
		this.#worker = this.#run(revision, controller.signal)
			.catch(error => {
				if (!controller.signal.aborted)
					this.message = error instanceof Error ? error.message : "Docs cleanup failed.";
				this.options.changed();
			})
			.finally(() => {
				this.#controller = undefined;
				this.#worker = undefined;
				this.#drain();
			});
	}

	async #run(revision: number, signal: AbortSignal): Promise<void> {
		const source = join(this.#scope!, "docs");
		const current = () => revision === this.#revision && !signal.aborted && this.active;
		const presentation = this.#presentation;
		const page = this.#preferredPage;
		let root: string | undefined;
		let digest: string | undefined;
		let candidate: Awaited<ReturnType<typeof this.options.load>> | undefined;
		try {
			if (!docsHomepage(source)) {
				this.#attempted = undefined;
				this.message = `Add a homepage in ${DOCS_HOMEPAGES.map(file => `docs/${file}`).join(", ")}`;
				return;
			}
			root = await mkdtemp(join(await realpath(tmpdir()), "xcsh-project-docs-"));
			const input = join(root, "input");
			const nativePreview = !this.options.build;
			digest = await snapshotDocs(source, input, nativePreview);
			const homepage = docsHomepage(input);
			if (!homepage || !current() || (!presentation && this.#attempted === digest)) return;
			if (!page && this.#published?.digest === digest) {
				this.#attempted = digest;
				this.message = "";
				return;
			}

			const staged = { root, input, homepage, page };
			this.message = this.options.build ? DOCS_BUILDING : DOCS_LOADING;
			this.options.changed();
			await this.options.build?.(staged, signal);
			if (!current()) return;
			const latest = await snapshotDocs(source, undefined, nativePreview);
			if (latest !== digest) {
				this.#schedule();
				return;
			}
			await this.#retiring;
			if (!current()) return;
			candidate = await this.options.load(staged, signal);
			if ((await snapshotDocs(source, undefined, nativePreview)) !== digest && current()) this.#schedule();
			if (!current()) return;
			const previous = this.#published;
			candidate.activate();
			this.#preferredPage = undefined;
			this.#published = { root, digest, close: candidate.close };
			this.#attempted = digest;
			candidate = undefined;
			root = undefined;
			this.message = "";
			if (previous) await this.#release(previous);
		} catch (error) {
			if (current()) {
				this.#attempted = digest;
				this.message = error instanceof Error ? error.message : "Docs preview failed.";
			}
		} finally {
			try {
				await candidate?.close();
			} finally {
				if (root) await rm(root, { recursive: true, force: true });
				if (current() && presentation === this.#presentation) {
					presentation?.resolve(
						this.message ? { state: "failed", message: this.message } : { state: "published" },
					);
					this.#presentation = undefined;
				}
			}
			this.options.changed();
		}
	}

	async #release(site: PublishedDocs): Promise<void> {
		try {
			await site.close();
		} finally {
			await rm(site.root, { recursive: true, force: true });
		}
	}

	close(): void {
		if (!this.active) return;
		this.active = false;
		this.#preferredPage = undefined;
		this.#presentation?.resolve({ state: "closed" });
		this.#presentation = undefined;
		this.message = "";
		this.#dirty = false;
		this.#attempted = undefined;
		this.#revision++;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#controller?.abort();
		this.#watcher?.close();
		this.#watcher = undefined;
		const site = this.#published;
		this.#published = undefined;
		if (site) this.#retiring = this.#release(site);
		this.options.removed();
		this.options.changed();
	}

	async dispose(): Promise<void> {
		clearInterval(this.#scopeTimer);
		this.#scopeTimer = undefined;
		this.#rootWatcher?.close();
		this.#rootWatcher = undefined;
		this.close();
		await Promise.all([this.#worker, this.#retiring]);
	}
}
