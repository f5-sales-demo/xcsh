import { Database, type Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { getPromptHistoryDbPath } from "@f5-sales-demo/pi-utils";

export interface HistoryEntry {
	id: number;
	prompt: string;
	created_at: number;
	cwd: string;
}

export const SLASH_COMMAND_HISTORY_LIMIT = 50;

export class HistoryStorage {
	#insert: Statement<unknown, [string, string]>;
	#recent: Statement<HistoryEntry, [string, number]>;
	#search: Statement<HistoryEntry, [string, string, number]>;
	#recordSlashCommand: (name: string) => void;
	#recentSlashCommands: Statement<{ name: string }, []>;

	private constructor(private readonly db: Database) {
		db.exec("PRAGMA busy_timeout=5000");
		db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
		db.transaction(() => {
			db.exec(`
CREATE TABLE IF NOT EXISTS history (
	id INTEGER PRIMARY KEY,
	prompt TEXT NOT NULL,
	created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
	cwd TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS slash_command_history (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_cwd_id ON history(cwd, id DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(prompt, content='history', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS history_ai AFTER INSERT ON history BEGIN
	INSERT INTO history_fts(rowid, prompt) VALUES (new.id, new.prompt);
END;
			`);
		}).immediate();

		// The comparison and write share a SQLite write lock across processes.
		this.#insert = db.prepare(`
			INSERT INTO history (prompt, cwd)
			SELECT ?1, ?2
			WHERE ?1 IS NOT (SELECT prompt FROM history WHERE cwd = ?2 ORDER BY id DESC LIMIT 1)
		`);
		this.#recent = db.prepare(
			"SELECT id, prompt, created_at, cwd FROM history WHERE cwd = ? ORDER BY id DESC LIMIT ?",
		);
		this.#search = db.prepare(`
			SELECT h.id, h.prompt, h.created_at, h.cwd
			FROM history_fts JOIN history h ON h.id = history_fts.rowid
			WHERE history_fts MATCH ? AND h.cwd = ?
			ORDER BY h.id DESC LIMIT ?
		`);
		const insertSlashCommand = db.prepare("INSERT INTO slash_command_history (name) VALUES (?)");
		const pruneSlashCommands = db.prepare(`
			DELETE FROM slash_command_history
			WHERE id <= (SELECT id FROM slash_command_history ORDER BY id DESC LIMIT 1 OFFSET ${SLASH_COMMAND_HISTORY_LIMIT})
		`);
		this.#recordSlashCommand = db.transaction((name: string) => {
			insertSlashCommand.run(name);
			pruneSlashCommands.run();
		}).immediate;
		this.#recentSlashCommands = db.prepare(`
			SELECT name FROM slash_command_history ORDER BY id DESC LIMIT ${SLASH_COMMAND_HISTORY_LIMIT}
		`);
	}

	static open(dbPath: string = getPromptHistoryDbPath()): HistoryStorage {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		try {
			return new HistoryStorage(db);
		} catch (error) {
			db.close();
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}

	add(prompt: string, cwd: string): void {
		const trimmed = prompt.trim();
		if (trimmed) this.#insert.run(trimmed, cwd);
	}

	recordSlashCommand(name: string): void {
		this.#recordSlashCommand(name);
	}

	getRecentSlashCommands(): string[] {
		return this.#recentSlashCommands.all().map(row => row.name);
	}

	getRecent(cwd: string, limit: number): HistoryEntry[] {
		return this.#recent.all(cwd, this.#normalizeLimit(limit));
	}

	search(cwd: string, query: string, limit: number): HistoryEntry[] {
		const ftsQuery = query
			.trim()
			.split(/\s+/)
			.filter(Boolean)
			.map(token => `"${token.replace(/"/g, '""')}"*`)
			.join(" ");
		return ftsQuery ? this.#search.all(ftsQuery, cwd, this.#normalizeLimit(limit)) : [];
	}

	#normalizeLimit(limit: number): number {
		return Number.isFinite(limit) ? Math.min(Math.max(0, Math.floor(limit)), 1000) : 0;
	}
}
