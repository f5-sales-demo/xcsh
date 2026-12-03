#!/usr/bin/env bun
// The orchestrator performs no compilation on the initiating MacBook.
const child = Bun.spawn(["python3", `${import.meta.dir}/prototype_mac.py`, ...process.argv.slice(2).filter((arg, i) => i !== 0 || arg !== "--")], {
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
});
process.exitCode = await child.exited;
