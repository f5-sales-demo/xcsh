import { setTimeout as sleep } from "node:timers/promises";
import type { XCSHApiClient } from "../services/xcsh-api-client";
import { type JsonObject, record } from "./coverage";

export type ReadFailure = "denied" | "unavailable" | "malformed" | "changed";
export class BackupReadError extends Error {
	constructor(
		readonly reason: ReadFailure,
		readonly status?: number,
	) {
		super(reason);
	}
}

export class BackupReader {
	#nextRequest = 0;
	#pausedUntil = 0;

	constructor(
		private readonly client: Pick<XCSHApiClient, "readBackupConfiguration">,
		private readonly signal: AbortSignal,
		private readonly assertCurrent: () => void,
		private readonly spacing = 50,
	) {}

	async #pace(): Promise<void> {
		for (;;) {
			this.signal.throwIfAborted();
			this.assertCurrent();
			const now = Date.now();
			const delay = Math.max(this.#nextRequest, this.#pausedUntil) - now;
			if (delay > 60_000) throw new BackupReadError("unavailable", 429);
			if (delay <= 0) {
				this.#nextRequest = now + this.spacing;
				return;
			}
			await sleep(delay, undefined, { signal: this.signal });
		}
	}

	async get(path: string): Promise<JsonObject> {
		for (let attempt = 0; attempt < 4; attempt++) {
			await this.#pace();
			const response = await this.client.readBackupConfiguration(path, this.signal).catch(() => undefined);
			this.signal.throwIfAborted();
			this.assertCurrent();
			const status = response?.status;
			if (status === 401) throw new Error("Backup authentication expired.");
			if (status === 403) throw new BackupReadError("denied", status);
			if (status === 404) throw new BackupReadError("unavailable", status);
			if (status && status >= 200 && status < 300) {
				const body = record(response?.body);
				if (body && !response?.invalidBody) return body;
				throw new BackupReadError("malformed", status);
			}
			const retryable =
				status === undefined || status === 408 || status === 429 || (status >= 500 && status !== 501);
			if (!retryable) throw new BackupReadError("unavailable", status);
			const header = response?.retryAfter?.trim();
			const serverDelay =
				header && /^\d+$/.test(header) ? Number(header) * 1000 : header ? Date.parse(header) - Date.now() : 0;
			if (serverDelay > 60_000) {
				this.#pausedUntil = Math.max(
					this.#pausedUntil,
					Date.now() + Math.min(serverDelay, Number.MAX_SAFE_INTEGER),
				);
				throw new BackupReadError("unavailable", status);
			}
			const delay = Math.max(Number.isFinite(serverDelay) ? serverDelay : 0, 250 * 2 ** attempt);
			this.#pausedUntil = Math.max(this.#pausedUntil, Date.now() + delay);
			if (attempt === 3) throw new BackupReadError("unavailable", status);
		}
		throw new BackupReadError("unavailable");
	}

	async list(path: string, item: (value: unknown) => void): Promise<void> {
		const cursors = new Set<string>();
		let cursor: string | undefined;
		for (;;) {
			const page = await this.get(cursor ? `${path}?continue=${encodeURIComponent(cursor)}` : path);
			if (page.items !== undefined && !Array.isArray(page.items)) throw new BackupReadError("malformed");
			// Protobuf omits empty repeated fields.
			if (
				page.items === undefined &&
				Object.keys(page).some(key => !["metadata", "errors", "continue", "has_more"].includes(key))
			)
				throw new BackupReadError("malformed");
			for (const entry of (page.items as unknown[] | undefined) ?? []) item(entry);
			if (page.errors !== undefined && (!Array.isArray(page.errors) || page.errors.length))
				throw new BackupReadError("unavailable");
			const metadata = record(page.metadata);
			const next = metadata?.continue ?? page.continue;
			const more = metadata?.has_more ?? page.has_more;
			if ((next !== undefined && typeof next !== "string") || (more !== undefined && typeof more !== "boolean"))
				throw new BackupReadError("malformed");
			if (!next) {
				if (more) throw new BackupReadError("malformed");
				return;
			}
			if (next.length > 8192 || cursors.has(next) || cursors.size === 10000) throw new BackupReadError("changed");
			cursors.add(next);
			cursor = next;
		}
	}
}
