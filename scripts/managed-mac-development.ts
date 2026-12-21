import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

declare const PI_COMPILED: boolean;

export function assertSourceDevelopmentAllowed(operation: string): void {
	if (typeof PI_COMPILED !== "undefined" && PI_COMPILED) return;
	if (process.platform !== "darwin" || !existsSync(join(homedir(), ".config/xcsh/managed-mac-development"))) return;

	process.stderr.write(
		`Managed MacBook: ${operation} must run on the personal iMac via SSH route imac. ` +
		"Use bun run prototype:mac to build and test a signed Mac prototype. See DEVELOPING.md.\n",
	);
	process.exit(1);
}

if (import.meta.main) assertSourceDevelopmentAllowed("dependency bootstrap");
