/** Offline sweep of named XC profiles, directory bindings, and session histories. */
import * as path from "node:path";
import { getAgentDbPath, getSessionsDir, getXCSHConfigDir } from "@f5-sales-demo/pi-utils";
import { type MigrationStores, runContextIdMigration } from "../src/services/context-id-migration";

if (import.meta.main) {
	process.umask(0o077);
	const args = process.argv.slice(2);
	const stores: MigrationStores = {
		config: getXCSHConfigDir(),
		db: getAgentDbPath(),
		projects: [],
		sessions: [getSessionsDir()],
	};
	let mode: "preview" | "apply" | "rollback" | "finalize" = "preview";
	try {
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			if (arg === "--help") {
				console.log(
					"bun packages/coding-agent/scripts/migrate-context-ids.ts [--apply|--rollback|--finalize] [--project PATH] [--session PATH] [--sessions-root PATH] [--config PATH] [--db PATH]",
				);
				process.exit(0);
			}
			if (arg === "--apply" || arg === "--rollback" || arg === "--finalize") {
				if (mode !== "preview") throw new Error("Specify one conversion action.");
				mode = arg === "--apply" ? "apply" : arg === "--rollback" ? "rollback" : "finalize";
				continue;
			}
			const value = args[++index];
			if (!value || value.startsWith("--")) throw new Error("A path is required.");
			if (arg === "--project") stores.projects.push(path.resolve(value));
			else if (arg === "--sessions-root") stores.sessions[0] = path.resolve(value);
			else if (arg === "--session") stores.sessions.push(path.resolve(value));
			else if (arg === "--config") stores.config = path.resolve(value);
			else if (arg === "--db") stores.db = path.resolve(value);
			else throw new Error("Unknown conversion option. Use --help.");
		}
		console.log(JSON.stringify(runContextIdMigration(stores, mode), null, 2));
	} catch (error) {
		console.error(error instanceof SyntaxError ? "Invalid JSON in the conversion stores." : (error as Error).message);
		process.exitCode = 1;
	}
}
