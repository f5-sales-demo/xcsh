import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { executeContextOperation } from "../src/services/context-operations";
import { ContextService, CURRENT_EXPORT_VERSION } from "../src/services/xcsh-context";

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const origin = "https://tenant.console.example";
const roots: string[] = [];

function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-shared-context-"));
	roots.push(root);
	const projects = ["first", "second"].map(name => path.join(root, name));
	const config = path.join(root, "xcsh");
	const service = ContextService.init(config);
	return { projects, config, service };
}

function profile(id: string, apiToken: string, apiUrl = origin) {
	return { id, kind: "connection", version: 5, apiUrl, apiToken };
}

function bundle(...contexts: ReturnType<typeof profile>[]) {
	return { version: CURRENT_EXPORT_VERSION, tokensMasked: false, profiles: contexts };
}

afterEach(() => {
	ContextService._resetForTest();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("shared profile inventory", () => {
	test("lists the same profiles in two projects and ignores project-local credentials", async () => {
		const { service, projects } = fixture();
		await service.importContexts(bundle(profile(first, "saved-key")), { overwrite: false });
		const local = path.join(projects[0], ".xcsh", "login-profiles");
		fs.mkdirSync(local, { recursive: true });
		fs.writeFileSync(path.join(local, `${first}.json`), JSON.stringify(profile(first, "project-key")));
		fs.writeFileSync(path.join(local, "active_context"), first);
		const listed = await executeContextOperation(service, { action: "list" });
		expect(listed).toEqual(await executeContextOperation(service, { action: "list" }));
		expect(JSON.stringify(listed)).not.toContain('"source"');
		expect(service.resolveTarget({ name: first }).apiToken).toBe("saved-key");
	});

	test("skips retries, accepts distinct keys, and rejects newly introduced duplicates as a batch", async () => {
		const { service } = fixture();
		const original = bundle(profile(first, "one", `${origin}/api`));
		await service.importContexts(original, { overwrite: false });
		expect(await service.importContexts(original, { overwrite: false })).toEqual({
			imported: [],
			overwritten: [],
			skipped: [first],
		});
		await expect(service.importContexts(bundle(profile(second, "one")), { overwrite: false })).rejects.toThrow(
			"Duplicate credentials",
		);
		await service.importContexts(bundle(profile(second, "two")), { overwrite: false });
		expect(() => service.selectTarget(origin)).toThrow("Ambiguous");
		expect(service.selectTarget(first)).toEqual({ name: first });
	});

	test("finds a duplicate before checking credentials over the network", async () => {
		const { service } = fixture();
		await service.importContexts(bundle(profile(first, "saved-key")), { overwrite: false });
		const fetch = globalThis.fetch;
		globalThis.fetch = (() => {
			throw new Error("Unexpected credential request");
		}) as unknown as typeof fetch;
		try {
			expect(
				await executeContextOperation(service, {
					action: "create",
					apiUrl: `${origin}/api`,
					apiToken: "saved-key",
				}),
			).toMatchObject({ target: { name: first }, existing: true });
		} finally {
			globalThis.fetch = fetch;
		}
	});
	test("preserves the default and SCIM credential when a later replacement in a batch fails", async () => {
		const { config } = fixture();
		const settings = Settings.isolated();
		const service = ContextService.forSettings(settings, config);
		try {
			await service.importContexts(bundle(profile(first, "one"), profile(second, "two")), { overwrite: false });
			service.setDefault(first);
			await service.manageScim({ name: first }, "set", "synthetic-scim");
			const original = fs.readFileSync(service.targetPath({ name: first }), "utf8");
			const rename = fs.renameSync;
			const mock = spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (to === service.targetPath({ name: second })) throw new Error("synthetic rename failure");
				rename(from, to);
			});
			try {
				await expect(
					service.importContexts(bundle(profile(first, "rotation-one"), profile(second, "rotation-two")), {
						overwrite: true,
					}),
				).rejects.toThrow("Profile write failed");
			} finally {
				mock.mockRestore();
			}
			expect(fs.readFileSync(service.targetPath({ name: first }), "utf8")).toBe(original);
			expect(service.getDefault()?.id).toBe(first);
			const fetchMock = spyOn(globalThis, "fetch").mockImplementation((async () =>
				Response.json({ items: [] })) as unknown as typeof fetch);
			try {
				await service.activateSavedSelection();
				expect(service.getScimCredential({ name: first }, { apiUrl: origin, apiToken: "one" }).token).toBe(
					"synthetic-scim",
				);
			} finally {
				fetchMock.mockRestore();
			}
		} finally {
			service.stopRevalidation();
		}
	});

	test("lists malformed v4 files and existing duplicates without exposing their credentials", async () => {
		const { service } = fixture();
		await service.importContexts(bundle(profile(first, "private-duplicate")), { overwrite: false });
		fs.writeFileSync(service.targetPath({ name: second }), JSON.stringify(profile(second, "private-duplicate")));
		const bad = "00000000-0000-4000-8000-000000000003";
		fs.writeFileSync(
			service.targetPath({ name: bad }),
			JSON.stringify({
				...profile(bad, "private-invalid"),
				env: { XCSH_API_TOKEN: "private-env" },
			}),
		);
		const listed = await executeContextOperation(service, { action: "list" });
		expect(listed).toMatchObject([
			{ target: { name: first }, duplicates: [`tenant@${second}`] },
			{ target: { name: second }, duplicates: [`tenant@${first}`] },
			{ target: { name: bad }, file: `${bad}.json`, error: "Unreadable or invalid v4 profile." },
		]);
		expect(JSON.stringify(listed)).not.toContain("private-");
		await expect(
			service.importContexts(bundle(profile(bad, "safe-replacement")), { overwrite: false }),
		).rejects.toThrow("--overwrite");
	});

	test("requires a new key for endpoint changes and stops a stale default before a request", async () => {
		const { config } = fixture();
		const service = ContextService.forSettings(Settings.isolated(), config);
		await service.importContexts(bundle(profile(first, "one")), { overwrite: false });
		service.setDefault(first);
		const target = { name: first };
		const { context, raw } = service.reviewTarget(target);
		const changed = "https://new-tenant.console.example";
		await expect(service.saveTarget(target, { ...context, apiUrl: changed }, raw)).rejects.toThrow("new API token");
		await service.saveTarget(target, { ...context, apiUrl: changed, apiToken: "changed-key" }, raw);
		const fetchMock = spyOn(globalThis, "fetch").mockImplementation((async () =>
			Response.json({ items: [] })) as unknown as typeof fetch);
		try {
			await expect(service.activateSavedSelection()).rejects.toThrow("no longer matches");
			expect(fetchMock).not.toHaveBeenCalled();
			expect(service.requiresContextSelection).toBe(true);
			await service.activateSavedSelection(undefined, first);
			expect(service.getStatus().activeContextUrl).toBe(changed);
			service.setDefault(null);
			expect(service.getStatus().activeContextName).toBe(first);
		} finally {
			service.stopRevalidation();
			fetchMock.mockRestore();
		}
	});
});
