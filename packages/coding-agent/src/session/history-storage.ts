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

export class HistoryStorage {
	#insert: Statement<unknown, [string, string]>;
	#recent: Statement<HistoryEntry, [string, number]>;
	#search: Statement<HistoryEntry, [string, string, number]>;
	#insertCommand: Statement<unknown, [string]>;
	#recentCommands: Statement<{ name: string }, []>;
	#pruneCommands: Statement<unknown, []>;
	#commandNames = new Map<string, string>();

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
CREATE INDEX IF NOT EXISTS idx_history_cwd_id ON history(cwd, id DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(prompt, content='history', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS history_ai AFTER INSERT ON history BEGIN
	INSERT INTO history_fts(rowid, prompt) VALUES (new.id, new.prompt);
END;
CREATE TABLE IF NOT EXISTS command_history (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL
);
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
		this.#insertCommand = db.prepare("INSERT INTO command_history (name) VALUES (?)");
		this.#recentCommands = db.prepare("SELECT name FROM command_history ORDER BY id DESC LIMIT 50");
		this.#pruneCommands = db.prepare(
			"DELETE FROM command_history WHERE id NOT IN (SELECT id FROM command_history ORDER BY id DESC LIMIT 50)",
		);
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

	/** Keep the active catalog for canonicalizing submitted aliases. */
	setCommandCatalog(commands: readonly { name: string; aliasFor?: string }[]): void {
		this.#commandNames = new Map(
			commands.map(command => [command.name.toLowerCase(), command.aliasFor ?? command.name]),
		);
	}

	/** Record a submitted command once, regardless of whether prompt history saves it. */
	recordSubmittedCommand(text: string): void {
		const submittedName = /^\/([^\s]+)/.exec(text.trim())?.[1]?.toLowerCase();
		const commandName = submittedName ? this.#commandNames.get(submittedName) : undefined;
		if (!commandName) return;
		this.db
			.transaction(() => {
				this.#insertCommand.run(commandName);
				this.#pruneCommands.run();
			})
			.immediate();
	}

	getRecentCommandNames(): string[] {
		return this.#recentCommands.all().map(row => row.name);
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
