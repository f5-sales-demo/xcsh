import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ContextResolver } from "@f5-sales-demo/pi-utils";

const globalId = "627dadac-72f5-414f-a586-042fdbb6b244";
const localId = "a44f790d-7a0f-40df-85b3-d2da51f5ed4b";
const linkId = "fb860035-308e-49f1-a2c9-2f6fb6e16fd9";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-target-"));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
describe("source-aware target resolution", () => {
	it("distinguishes global profiles and project links with independent IDs and overrides", () => {
		const global = path.join(root, "global");
		const local = path.join(root, "local");
		fs.mkdirSync(global, { recursive: true });
		fs.mkdirSync(local);
		fs.writeFileSync(
			path.join(global, `${globalId}.json`),
			JSON.stringify({
				id: globalId,
				version: 3,
				apiUrl: "https://global.example.test",
				apiToken: "synthetic",
				defaultNamespace: "global",
				env: { XCSH_REGION: "global" },
			}),
		);
		fs.writeFileSync(
			path.join(local, `${localId}.json`),
			JSON.stringify({
				id: localId,
				profileId: globalId,
				overrides: { defaultNamespace: "local", env: { XCSH_REGION: "local" } },
			}),
		);
		fs.writeFileSync(
			path.join(local, `${linkId}.json`),
			JSON.stringify({ id: linkId, profileId: globalId, overrides: { defaultNamespace: "project" } }),
		);
		const resolver = new ContextResolver({
			paths: {
				getContextsDir: () => global,
				getActiveContextPath: () => "",
				getContextPath: n => path.join(global, `${n}.json`),
				getLocalContextsDir: () => local,
				getLocalActiveContextPath: () => "",
				getLocalContextPath: n => path.join(local, `${n}.json`),
			},
		});
		expect(resolver.resolveTarget({ name: globalId, source: "global" }, root)?.context.defaultNamespace).toBe(
			"global",
		);
		expect(resolver.resolveTarget({ name: localId, source: "local" }, root)?.context.env?.XCSH_REGION).toBe("local");
		const project = resolver.resolveTarget({ name: linkId, source: "local" }, root);
		expect(project?.context.name).toBe(linkId);
		expect(project?.context.defaultNamespace).toBe("project");
		expect(resolver.resolveTarget({ name: "../demo", source: "local" }, root)).toBeNull();
	});
});
