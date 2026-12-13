import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prototypeBuildDefines } from "../scripts/prototype-build-identity";

const identity = {
	schema: 1,
	build_id: "20261203T000000Z-123456abcdef",
	base_commit: "a".repeat(40),
	snapshot_sha256: "b".repeat(64),
	dirty: true,
};

describe("prototype compile identity", () => {
	test("compiled identity survives a fresh process without an environment marker", async () => {
		const directory = await mkdtemp(path.join(os.tmpdir(), "prototype-identity-"));
		try {
			const input = path.join(directory, "entry.ts");
			await writeFile(
				input,
				`import {getPrototypeIdentity} from ${JSON.stringify(path.resolve("packages/coding-agent/src/prototype-identity.ts"))}; console.log(JSON.stringify(getPrototypeIdentity()));`,
			);
			const result = await Bun.build({
				entrypoints: [input],
				target: "bun",
				define: { PI_PROTOTYPE_IDENTITY: JSON.stringify(identity) },
			});
			expect(result.success).toBe(true);
			const output = path.join(directory, "candidate.js");
			await writeFile(output, await result.outputs[0]!.text());
			const child = Bun.spawn([process.execPath, output], { env: {}, stdout: "pipe", stderr: "pipe" });
			expect(JSON.parse(await new Response(child.stdout).text())).toEqual(identity);
			expect(await child.exited).toBe(0);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("release invocation has no prototype build defines and malformed inputs fail", async () => {
		const directory = await mkdtemp(path.join(os.tmpdir(), "prototype-defines-"));
		const previous = process.env.XCSH_PROTOTYPE_IDENTITY_FILE;
		try {
			delete process.env.XCSH_PROTOTYPE_IDENTITY_FILE;
			expect(await prototypeBuildDefines()).toEqual({});
			const file = path.join(directory, "identity.json");
			await writeFile(file, JSON.stringify({ ...identity, build_id: "../escape" }));
			process.env.XCSH_PROTOTYPE_IDENTITY_FILE = file;
			await expect(prototypeBuildDefines()).rejects.toThrow("Invalid prototype build identity");
			await writeFile(file, JSON.stringify(identity));
			expect(await prototypeBuildDefines()).toEqual({ PI_PROTOTYPE_IDENTITY: JSON.stringify(identity) });
		} finally {
			if (previous === undefined) delete process.env.XCSH_PROTOTYPE_IDENTITY_FILE;
			else process.env.XCSH_PROTOTYPE_IDENTITY_FILE = previous;
			await rm(directory, { recursive: true, force: true });
		}
	});
});
