import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { parseArgs } from "../src/cli/args";
import { shouldShowStartupFeedback } from "../src/cli/startup";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { activateInteractiveStartupContext, suggestHistoricalContext } from "../src/services/directory-context";
import { ContextService } from "../src/services/xcsh-context";
import { delegatedRestoreIdentity } from "../src/services/xcsh-delegated-access";
import { AgentStorage } from "../src/session/agent-storage";
import { SessionManager } from "../src/session/session-manager";
import { MemorySessionStorage } from "../src/session/session-storage";

describe("interactive startup feedback", () => {
	test("honors the quiet flag and setting, and requires terminal input and output", () => {
		const args = parseArgs([]);
		expect(shouldShowStartupFeedback(args, true, true, false)).toBe(true);
		expect(shouldShowStartupFeedback(args, false, true, false)).toBe(false);
		expect(shouldShowStartupFeedback(args, true, false, false)).toBe(false);
		expect(shouldShowStartupFeedback(args, true, true, true)).toBe(false);
		expect(shouldShowStartupFeedback(parseArgs(["--quiet-startup"]), true, true, false)).toBe(false);
		for (const flags of [["-p"], ["--mode", "json"], ["--mode", "rpc"], ["--require-tool-call"]]) {
			expect(shouldShowStartupFeedback(parseArgs(flags), true, true, false)).toBe(false);
		}
	});
});

describe("directory context", () => {
	let root: TempDir;
	let cwd: string;
	let db: AgentStorage;
	let service: ContextService;
	const global = {
		name: "9cc1ced3-d402-40f2-8913-1cac4ffc5cfc",
		source: "global",
		origin: "https://global.example.test",
	} as const;
	const local = {
		name: "e8b0f235-f23b-4211-b318-e876988a8700",
		source: "local",
		origin: "https://local.example.test",
	} as const;

	function writeTarget(target: typeof global | typeof local): void {
		const file = service.targetPath(target, cwd);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(
			file,
			JSON.stringify({
				id: target.name,
				version: 3,
				apiUrl: target.origin,
				apiToken: "fixture",
				defaultNamespace: "system",
			}),
		);
	}

	beforeEach(async () => {
		root = TempDir.createSync(path.join(os.tmpdir(), "xcsh-directory-context-"));
		cwd = path.join(root.path(), "project");
		fs.mkdirSync(cwd);
		db = await AgentStorage.open(path.join(root.path(), "agent.db"));
		await Settings.init({ cwd, inMemory: true });
		service = ContextService.init(root.path());
		writeTarget(global);
	});
	afterEach(() => {
		ContextService._resetForTest();
		_resetSettingsForTest();
		root.removeSync();
	});

	test("a sole global context stays unbound", async () => {
		await activateInteractiveStartupContext(service, cwd, { remembered: db.getDirectoryContext(cwd) });
		expect(service.activeTarget).toBeNull();
	});

	test("project-local default is used until an explicit choice is remembered", async () => {
		writeTarget(local);
		fs.writeFileSync(path.join(cwd, ".xcsh", "contexts", "active_context"), local.name);
		await activateInteractiveStartupContext(service, cwd, {});
		expect(service.activeTarget).toEqual({ name: local.name, source: "local" });
		db.recordDirectoryContext(cwd, global);
		await activateInteractiveStartupContext(service, cwd, { remembered: db.getDirectoryContext(cwd) });
		expect(service.activeTarget).toEqual({ name: global.name, source: "global" });
		await activateInteractiveStartupContext(service, cwd, {
			remembered: db.getDirectoryContext(cwd),
			explicit: { selector: "local:system", source: "local" },
		});
		expect(service.activeTarget).toEqual({ name: local.name, source: "local" });
	});

	test("--cd through a symlink reads and upserts the same row", () => {
		const alias = path.join(root.path(), "alias");
		fs.symlinkSync(cwd, alias, "dir");
		const effectiveCwd = parseArgs(["--cd", alias]).cwd!;
		db.recordDirectoryContext(cwd, global);
		expect(db.getDirectoryContext(effectiveCwd)).toEqual(global);
		db.recordDirectoryContext(effectiveCwd, local);
		expect(db.getDirectoryContext(cwd)).toEqual(local);
		expect(db.getDirectoryContext(root.path())).toBeUndefined();
	});

	test("reports a project default whose pointer target is missing", async () => {
		writeTarget(local);
		fs.writeFileSync(
			service.targetPath(local, cwd),
			JSON.stringify({ id: local.name, profileId: "9b3c0f0d-66c1-47b6-840a-2caaf6fc4b8e" }),
		);
		service.writeProjectActive(local.name, cwd);
		expect(await activateInteractiveStartupContext(service, cwd, {})).toBe(false);
		expect(service.activeTarget).toBeNull();
	});

	test("a removed or retargeted remembered context leaves the session unbound", async () => {
		writeTarget(local);
		fs.writeFileSync(path.join(cwd, ".xcsh", "contexts", "active_context"), local.name);
		db.recordDirectoryContext(cwd, global);
		fs.unlinkSync(service.targetPath(global, cwd));
		expect(await activateInteractiveStartupContext(service, cwd, { remembered: db.getDirectoryContext(cwd) })).toBe(
			false,
		);
		fs.writeFileSync(
			service.targetPath(global, cwd),
			JSON.stringify({
				id: global.name,
				version: 3,
				apiUrl: "https://global.other.test",
				apiToken: "fixture",
				defaultNamespace: "system",
			}),
		);
		expect(await activateInteractiveStartupContext(service, cwd, { remembered: db.getDirectoryContext(cwd) })).toBe(
			false,
		);
		expect(service.activeTarget).toBeNull();
	});

	test("resume and fork use their recorded source and namespace, including an unbound session", async () => {
		writeTarget(local);
		const storage = new MemorySessionStorage();
		const session = SessionManager.create(cwd, "/sessions", storage);
		const unbound = session.buildSessionContext();
		session.appendContextChange(local.name, "local", "custom", "local", local.origin);
		await session.ensureOnDisk();
		const file = session.getSessionFile()!;
		const resumed = await SessionManager.open(file, "/sessions", storage);
		const fork = await SessionManager.forkFrom(file, cwd, "/sessions", storage);
		await activateInteractiveStartupContext(service, cwd, { restored: unbound, remembered: global });
		expect(service.activeTarget).toBeNull();
		for (const manager of [resumed, fork]) {
			const restored = manager.buildSessionContext();
			await activateInteractiveStartupContext(service, cwd, { restored, remembered: global });
			expect(service.getStatus()).toMatchObject({ activeContextSource: "local", activeContextNamespace: "custom" });
			expect(service.resolveTarget(local, cwd)?.defaultNamespace).toBe("system");
			await activateInteractiveStartupContext(service, cwd, {
				restored,
				explicit: { selector: "global:system", source: "global" },
			});
			expect(service.activeTarget).toEqual({ name: global.name, source: "global" });
		}
		await activateInteractiveStartupContext(service, cwd, { restored: unbound, remembered: global });
		expect(service.activeTarget).toBeNull();
		expect(Settings.instance.get("xcsh.contextAuthority")).toBe("environment");
		expect(Settings.instance.get("bash.environment")).not.toHaveProperty("XCSH_API_TOKEN");
		await Promise.all([session.close(), resumed.close(), fork.close()]);
	});

	test("restores migrated managed aliases only for the recorded source, route, and tenant ID", async () => {
		const managed = { routeName: "managed-example", tenantId: "immutable-example-id" };
		const origin = delegatedRestoreIdentity(global.origin, managed);
		const file = path.join(path.dirname(service.targetPath(global, cwd)), "old-managed.json");
		fs.writeFileSync(
			file,
			JSON.stringify({
				apiUrl: global.origin,
				apiToken: "fixture",
				defaultNamespace: "saved",
				delegatedTenant: managed,
				version: 2,
			}),
		);
		service.prepareSavedProfiles(cwd, path.join(root.path(), "agent.db"));
		const session = SessionManager.inMemory(cwd);
		const initial = session.buildSessionContext();
		const restore = (identity: string | undefined, source: "local" | "global") =>
			activateInteractiveStartupContext(service, cwd, {
				restored: {
					...initial,
					activeContextName: "old-managed",
					activeContextOrigin: identity,
					activeContextSource: source,
					activeContextNamespace: "resumed",
					activeContextTenant: "managed-example",
				},
			});
		const oldFetch = globalThis.fetch;
		const requests: string[] = [];
		globalThis.fetch = Object.assign(
			async (input: Parameters<typeof fetch>[0]) => {
				requests.push(String(input));
				return Response.json({ items: [{ name: "resumed", tenant: managed.tenantId }] });
			},
			{ preconnect: oldFetch.preconnect },
		);
		try {
			for (const identity of [
				undefined,
				delegatedRestoreIdentity(global.origin, { ...managed, tenantId: "old-tenant-id" }),
				delegatedRestoreIdentity(global.origin, { ...managed, routeName: "old-route" }),
			]) {
				expect(await restore(identity, "global")).toBe(false);
				expect(service.getApiClient()).toBeNull();
			}
			expect(await restore(origin, "local")).toBe(false);
			expect(requests).toEqual([]);
			expect(await restore(origin, "global")).toBe(true);
			expect(service.activeNamespace).toBe("resumed");
			expect(service.activeApiUrl).toBe(`${global.origin}/managed_tenant/managed-example`);
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.every(url => url.startsWith(`${global.origin}/managed_tenant/managed-example/`))).toBe(true);
		} finally {
			globalThis.fetch = oldFetch;
			await session.close();
		}
	});

	test("a historical suggestion uses the newest activation across this directory's sessions", async () => {
		writeTarget(local);
		const storage = new MemorySessionStorage();
		const old = SessionManager.create(cwd, "/sessions", storage);
		const recent = SessionManager.create(cwd, "/sessions", storage);
		const neighbor = SessionManager.create(root.path(), "/sessions", storage);
		old.appendContextChange(global.name, "global", "system", "global", global.origin);
		await Bun.sleep(5);
		recent.appendContextChange(local.name, "local", "system", "local", local.origin);
		await Bun.sleep(5);
		neighbor.appendContextChange(global.name, "global", "system", "global", global.origin);
		await Promise.all([old.ensureOnDisk(), recent.ensureOnDisk(), neighbor.ensureOnDisk()]);
		const history = await SessionManager.findLatestContextChange(cwd, ["/sessions"], undefined, storage);
		const choices = await service.listChoices(cwd);
		expect(suggestHistoricalContext(history, choices)).toEqual({ name: local.name, source: "local" });
		expect(
			suggestHistoricalContext(
				history,
				choices.filter(choice => choice.target.source === "global"),
			),
		).toBeUndefined();
		await Promise.all([old.close(), recent.close(), neighbor.close()]);
	});
});
