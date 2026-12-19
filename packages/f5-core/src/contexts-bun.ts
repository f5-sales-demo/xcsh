import { Database } from "bun:sqlite";
import type { ProfileLock } from "./contexts/profile-store";

export const withBunProfileLock: ProfileLock = (file, operation) => {
	const lock = new Database(file);
	try {
		lock.exec("PRAGMA busy_timeout = 5000");
		return lock.transaction(operation).immediate();
	} finally {
		lock.close();
	}
};
