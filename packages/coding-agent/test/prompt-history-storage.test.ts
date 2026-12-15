import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getPromptHistoryDbPath } from "@f5-sales-demo/pi-utils";
import { HistoryStorage } from "../src/session/history-storage";
import { SlashCommandUsage } from "../src/session/slash-command-usage";

let tempDir: string;
const connections: HistoryStorage[] = [];
const folderA = "/projects/a";
const folderB = "/projects/a/nested";

function open(): HistoryStorage {
	const storage = HistoryStorage.open(getPromptHistoryDbPath(tempDir));
	connections.push(storage);
	return storage;
}

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-prompt-history-"));
});

afterEach(() => {
	for (const storage of connections.splice(0)) storage.close();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

it("shares committed prompts and applies the folder filter before both limits", () => {
	const writer = open();
	const reader = open();
	writer.add("shared old", folderA);
	writer.add("shared newest", folderA);
	for (let i = 0; i < 110; i++) writer.add(`shared nested ${i}`, folderB);

	expect(reader.getRecent(folderA, 1).map(row => row.prompt)).toEqual(["shared newest"]);
	expect(reader.search(folderA, "shar", 2).map(row => row.prompt)).toEqual(["shared newest", "shared old"]);
	expect(reader.search(folderB, "newest", 2)).toEqual([]);
	expect(reader.getRecent("/projects/worktree", 10)).toEqual([]);
});

it("deduplicates consecutive prompts across connections independently in each folder", () => {
	const first = open();
	const second = open();
	first.add("repeat", folderA);
	second.add("repeat", folderB);
	second.add("  repeat  ", folderA);
	second.add("different", folderA);
	first.add("repeat", folderA);
	first.add(" ", folderA);
	expect(second.getRecent(folderA, 10).map(row => row.prompt)).toEqual(["repeat", "different", "repeat"]);
	expect(first.getRecent(folderB, 10).map(row => row.prompt)).toEqual(["repeat"]);
});

it("reopens scoped history and leaves the legacy database untouched", () => {
	const dbPath = getPromptHistoryDbPath(tempDir);
	expect(path.basename(dbPath)).toBe("prompt-history.db");
	const legacyPath = path.join(path.dirname(dbPath), "history.db");
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const legacy = new Database(legacyPath);
	try {
		legacy.exec("CREATE TABLE history (prompt TEXT); INSERT INTO history VALUES ('legacy prompt');");
	} finally {
		legacy.close();
	}
	const original = fs.readFileSync(legacyPath);
	const writer = open();
	writer.add("new prompt", folderA);
	connections.pop()?.close();

	const reopened = open();
	expect(reopened.getRecent(folderA, 10).map(row => row.prompt)).toEqual(["new prompt"]);
	expect(reopened.search(folderA, "legacy", 10)).toEqual([]);
	expect(fs.readFileSync(legacyPath)).toEqual(original);
});

it("preserves legacy command-use records and leaves new prompt-history databases free of that table", () => {
	const dbPath = getPromptHistoryDbPath(tempDir);
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const legacy = new Database(dbPath);
	try {
		legacy.exec("CREATE TABLE command_history (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
		legacy.exec("INSERT INTO command_history (name) VALUES ('extensions')");
	} finally {
		legacy.close();
	}

	const writer = open();
	writer.add("/extensions prompt history remains", folderA);
	const reader = open();
	expect(reader.getRecent(folderA, 1).map(row => row.prompt)).toEqual(["/extensions prompt history remains"]);
	const originalDb = new Database(dbPath);
	try {
		expect(originalDb.query("SELECT name FROM command_history").all()).toEqual([{ name: "extensions" }]);
	} finally {
		originalDb.close();
	}

	const freshPath = getPromptHistoryDbPath(path.join(tempDir, "fresh"));
	const fresh = HistoryStorage.open(freshPath);
	connections.push(fresh);
	fresh.add("new prompt history", folderA);
	const freshDb = new Database(freshPath);
	try {
		expect(
			freshDb.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'command_history'").get(),
		).toBeNull();
		expect(fresh.getRecent(folderA, 1).map(row => row.prompt)).toEqual(["new prompt history"]);
	} finally {
		freshDb.close();
	}
});

it("records invocations atomically across independent processes, keeping exactly 50 names", async () => {
	const dbPath = getPromptHistoryDbPath(tempDir);
	const initial = open();
	initial.add("Prompt history stays separate", folderA);
	initial.recordSlashCommand("old");
	const moduleUrl = new URL("../src/session/history-storage.ts", import.meta.url);
	const children = ["model", "plugins"].map(name =>
		Bun.spawn(
			[
				process.execPath,
				"-e",
				`
		import { HistoryStorage } from ${JSON.stringify(moduleUrl.href)};
		const storage = HistoryStorage.open(${JSON.stringify(dbPath)});
		for (let i = 0; i < 25; i++) storage.recordSlashCommand(${JSON.stringify(name)});
		storage.close();
	`,
			],
			{ stderr: "inherit" },
		),
	);
	expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0]);
	const reopened = open();
	expect(new SlashCommandUsage().counts(reopened)).toEqual(
		new Map([
			["model", 25],
			["plugins", 25],
		]),
	);
	expect(reopened.search(folderA, "separate", 1)[0]?.prompt).toBe("Prompt history stays separate");
	const raw = new Database(dbPath, { readonly: true });
	try {
		expect(raw.query("SELECT count(*) AS size FROM slash_command_history").get()).toEqual({ size: 50 });
	} finally {
		raw.close();
	}
});

it("limits in-memory usage and falls back when a previously available store fails", () => {
	const writer = open();
	const usage = new SlashCommandUsage();
	writer.recordSlashCommand("model");
	expect(usage.counts(writer).get("model")).toBe(1);
	connections.pop()?.close();
	usage.record("plugins", writer);
	expect(usage.counts(writer)).toEqual(
		new Map([
			["plugins", 1],
			["model", 1],
		]),
	);
	for (let i = 0; i < 50; i++) usage.record("context");
	expect(usage.counts()).toEqual(new Map([["context", 50]]));
});
