import { logger } from "@f5-sales-demo/pi-utils";
import { type HistoryStorage, SLASH_COMMAND_HISTORY_LIMIT } from "./history-storage";

export class SlashCommandUsage {
	#recent: string[] = [];
	#storageFailed = false;

	record(name: string, storage?: HistoryStorage): void {
		this.#accessStorage(storage, db => db.recordSlashCommand(name));
		this.#recent.unshift(name);
		if (this.#recent.length > SLASH_COMMAND_HISTORY_LIMIT) this.#recent.pop();
	}

	counts(storage?: HistoryStorage): ReadonlyMap<string, number> {
		this.#accessStorage(storage, db => {
			this.#recent = db.getRecentSlashCommands();
		});
		const counts = new Map<string, number>();
		for (const name of this.#recent) counts.set(name, (counts.get(name) ?? 0) + 1);
		return counts;
	}

	#accessStorage(storage: HistoryStorage | undefined, access: (db: HistoryStorage) => void): void {
		if (!storage || this.#storageFailed) return;
		try {
			access(storage);
		} catch (error) {
			this.#storageFailed = true;
			logger.warn("Slash command history unavailable", { error: String(error) });
		}
	}
}
