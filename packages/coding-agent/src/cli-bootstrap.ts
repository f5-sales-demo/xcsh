#!/usr/bin/env bun
import { assertSourceDevelopmentAllowed } from "../../../scripts/managed-mac-development";
import { getPrototypeIdentity } from "./prototype-identity";

assertSourceDevelopmentAllowed("CLI source execution");

const prototype = getPrototypeIdentity();
if (prototype && process.argv[2] === "--prototype-identity") {
	process.stdout.write(`${JSON.stringify(prototype)}\n`);
	process.exit(0);
}
if (prototype && process.argv[2] !== "--xcsh-native-markit-worker" && process.env.XCSH_PROTOTYPE_QUIET !== "1") {
	process.stderr.write(`xcsh Prototype ${prototype.build_id}\n`);
}

// Native document conversion runs without loading the main CLI's native addon.
if (process.argv[2] === "--xcsh-native-markit-worker") {
	await import("./utils/markit-worker");
} else if (process.argv[2] === "--xcsh-python-smoke") {
	const { smokePackagedPython } = await import("./ipy/packaged-smoke");
	await smokePackagedPython();
	process.exit(0);
} else {
	await import("./cli");
}
