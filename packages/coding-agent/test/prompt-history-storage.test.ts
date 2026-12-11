import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getPromptHistoryDbPath } from "@f5-sales-demo/pi-utils";
import { HistoryStorage } from "../src/session/history-storage";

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
