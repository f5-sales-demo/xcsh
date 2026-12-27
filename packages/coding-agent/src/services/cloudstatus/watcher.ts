import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, logger } from "@f5-sales-demo/pi-utils";
import {
	currentFeeds,
	historyFeeds,
	type NoticeKind,
	type StatusNotice,
	StatuspageClient,
} from "../statuspage/statuspage";

const intervalMs = 5 * 60_000;
const historyLimit = 50;
const maxSeen = 512;
const sourceKey = "f5cloudstatus";
type Checkpoint = { at: number; seen: string[] };
type WatchedFeed = { kind: NoticeKind; history: boolean; notices: StatusNotice[] };
export type WatchResult = { notices: StatusNotice[]; gaps: NoticeKind[] };

function utcPublication(notice: StatusNotice): number {
	const time = Date.parse(notice.publishedAt);
	if (!Number.isFinite(time)) throw new Error("Statuspage returned a notice without a publication time.");
	return time;
}

function empty(): WatchResult {
	return { notices: [], gaps: [] };
}

export class CloudstatusWatchStore {
	constructor(readonly path = join(getAgentDir(), "cloudstatus-watch.sqlite")) {}

	#withDb<T>(action: (database: Database) => T): T {
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		using database = new Database(this.path);
		database.exec(`PRAGMA busy_timeout = 3000;
			CREATE TABLE IF NOT EXISTS cloudstatus_watch (
				source TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, checked_at INTEGER, seen TEXT
			)`);
		return action(database);
	}

	enabled(): boolean {
		return this.#withDb(
			db =>
				db
					.query<{ enabled: number }, [string]>("SELECT enabled FROM cloudstatus_watch WHERE source = ?")
					.get(sourceKey)?.enabled !== 0,
		);
	}

	setEnabled(enabled: boolean): void {
		this.#withDb(db => {
			db.query(`INSERT INTO cloudstatus_watch(source, enabled) VALUES (?, ?)
				ON CONFLICT(source) DO UPDATE SET enabled = excluded.enabled`).run(sourceKey, Number(enabled));
		});
	}

	record(at: number, feeds: WatchedFeed[]): WatchResult {
		return this.#withDb(db =>
			db
				.transaction(() => {
					const row = db
						.query<{ enabled: number; checked_at: number | null; seen: string | null }, [string]>(
							"SELECT enabled, checked_at, seen FROM cloudstatus_watch WHERE source = ?",
						)
						.get(sourceKey);
					if (row?.enabled === 0 || (row?.checked_at != null && row.checked_at >= at)) return empty();
					const previous: Checkpoint | undefined =
						row?.checked_at != null ? { at: row.checked_at, seen: JSON.parse(row.seen ?? "[]") } : undefined;
					const seen = new Set(previous?.seen);
					const unique = new Map<string, { id: string; notice: StatusNotice; published: number }>();
					for (const feed of feeds) {
						for (const notice of feed.notices) {
							const id = `${feed.kind}:${notice.id}`;
							if (!unique.has(id)) unique.set(id, { id, notice, published: utcPublication(notice) });
						}
					}
					const ordered = [...unique.values()].sort((a, b) => b.published - a.published);
					const saved = [...new Set([...ordered.map(item => item.id), ...seen])].slice(0, maxSeen);
					const result = empty();
					if (previous) {
						result.notices = ordered
							.filter(item => item.published > previous.at && !seen.has(item.id))
							.map(item => item.notice);
						result.gaps = feeds
							.filter(
								feed =>
									feed.history &&
									feed.notices.length >= historyLimit &&
									feed.notices.every(notice => utcPublication(notice) > previous.at),
							)
							.map(feed => feed.kind);
					}
					db.query(`INSERT INTO cloudstatus_watch(source, checked_at, seen) VALUES (?, ?, ?)
					ON CONFLICT(source) DO UPDATE SET checked_at = excluded.checked_at, seen = excluded.seen`).run(
						sourceKey,
						at,
						JSON.stringify(saved),
					);
					return result;
				})
				.immediate(),
		);
	}
}

export async function pollCloudstatus(
	store: CloudstatusWatchStore,
	client = new StatuspageClient(),
	now = Date.now,
	signal?: AbortSignal,
): Promise<WatchResult> {
	if (!store.enabled()) return empty();
	const at = now();
	const feeds = await Promise.all([
		...historyFeeds.map(async ([kind, path]) => ({
			kind,
			history: true,
			notices: await client.feed(kind, path, signal),
		})),
		...currentFeeds.map(async ([kind, path]) => ({
			kind,
			history: false,
			notices: await client.feed(kind, path, signal),
		})),
	]);
	signal?.throwIfAborted();
	return store.record(at, feeds);
}

export class CloudstatusWatcher {
	#timer?: ReturnType<typeof setInterval>;
	#current?: AbortController;

	constructor(
		private readonly notify: (result: WatchResult) => void,
		private readonly store = new CloudstatusWatchStore(),
	) {}

	start(): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => this.#check(), intervalMs);
		this.#timer.unref();
		this.#check();
	}

	stop(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#cancel();
	}

	set(action: "on" | "off" | "status"): boolean {
		if (action === "off") {
			this.store.setEnabled(false);
			this.#cancel();
		}
		if (action === "on") {
			this.store.setEnabled(true);
			this.#check();
		}
		return this.store.enabled();
	}

	#cancel(): void {
		this.#current?.abort();
		this.#current = undefined;
	}

	#check(): void {
		if (this.#current) return;
		const controller = new AbortController();
		this.#current = controller;
		void pollCloudstatus(this.store, undefined, undefined, controller.signal)
			.then(
				result => {
					if (this.#current === controller && (result.notices.length || result.gaps.length > 0))
						this.notify(result);
				},
				error => {
					if (!controller.signal.aborted)
						logger.warn("Cloudstatus public notice check failed", { error: String(error) });
				},
			)
			.finally(() => {
				if (this.#current === controller) this.#current = undefined;
			});
	}
}
