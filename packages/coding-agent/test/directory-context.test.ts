import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { parseArgs } from "../src/cli/args";
import { shouldShowStartupFeedback } from "../src/cli/startup";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { activateInteractiveStartupContext, suggestHistoricalContext } from "../src/services/directory-context";
import {
	latestTenantSelection,
	type RecentTenantSelection,
	recentTenantSelections,
	rememberTenantSelection,
} from "../src/services/tenant-session";
import { createTenantSessionBinding } from "../src/services/tenant-session-binding";
import { ContextService } from "../src/services/xcsh-context";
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
	let service: ContextService;
	const global = {
		name: "9cc1ced3-d402-40f2-8913-1cac4ffc5cfc",

		origin: "https://global.example.test",
	} as const;
	const local = {
		name: "e8b0f235-f23b-4211-b318-e876988a8700",

		origin: "https://local.example.test",
	} as const;

	function recent(target: typeof global | typeof local): RecentTenantSelection {
		return { target: { name: target.name }, origin: target.origin, scope: { kind: "operating" } };
	}

	function writeTarget(target: typeof global | typeof local): void {
		const file = service.targetPath(target);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(
			file,
			JSON.stringify({
				id: target.name,
				version: 5,
				kind: "connection",
				apiUrl: target.origin,
				apiToken: "fixture",
			}),
		);
	}

	beforeEach(async () => {
		root = TempDir.createSync(path.join(os.tmpdir(), "xcsh-directory-context-"));
		cwd = path.join(root.path(), "project");
		fs.mkdirSync(cwd);
		await Settings.init({ cwd, inMemory: true });
		service = ContextService.init(root.path());
		writeTarget(global);
	});
	afterEach(() => {
		ContextService._resetForTest();
		_resetSettingsForTest();
		root.removeSync();
	});

	test("a sole saved profile stays unbound without a recent selection", async () => {
		await activateInteractiveStartupContext(service, cwd, {});
		expect(service.activeTarget).toBeNull();
	});

	test("recalls a distinct profile for each project and honors explicit selection", async () => {
		writeTarget(local);
		const other = path.join(root.path(), "other");
		fs.mkdirSync(other);
		rememberTenantSelection(cwd, root.path(), recent(global));
		rememberTenantSelection(other, root.path(), recent(local));
		for (const [project, profile] of [
			[cwd, global],
			[other, local],
		] as const) {
			await activateInteractiveStartupContext(service, project, {
				remembered: recentTenantSelections(project, root.path())[0],
			});
			expect(service.activeTarget).toEqual({ name: profile.name });
		}
		await activateInteractiveStartupContext(service, cwd, { remembered: recent(global), explicit: local.name });
		expect(service.activeTarget).toEqual({ name: local.name });
	});

	test("a symlink reads and upserts the same project selection", () => {
		const alias = path.join(root.path(), "alias");
		fs.symlinkSync(cwd, alias, "dir");
		rememberTenantSelection(cwd, root.path(), recent(global));
		expect(recentTenantSelections(alias, root.path())[0]).toEqual(recent(global));
		rememberTenantSelection(alias, root.path(), recent(local));
		expect(recentTenantSelections(cwd, root.path())[0]).toEqual(recent(local));
		expect(recentTenantSelections(root.path(), root.path())).toEqual([]);
	});

	test("asks for selection when the newest record is invalid even if older history is usable", async () => {
		const { createHash } = await import("node:crypto");
		const { getSessionsDir, normalizePathForComparison } = await import("@f5-sales-demo/pi-utils");
		rememberTenantSelection(cwd, root.path(), recent(global));
		const project = createHash("sha256").update(normalizePathForComparison(cwd)).digest("hex");
		const file = path.join(getSessionsDir(root.path()), ".tenant-workspaces", `login-project-${project}.json`);
		fs.writeFileSync(file, JSON.stringify([{ target: { name: local.name } }, recent(global)]));
		expect(latestTenantSelection(cwd, root.path())).toBeNull();
		expect(
			await activateInteractiveStartupContext(service, cwd, { remembered: latestTenantSelection(cwd, root.path()) }),
		).toBe(false);
		expect(service.requiresContextSelection).toBe(true);
		expect(service.getApiClient()).toBeNull();
	});

	test("a removed or retargeted remembered context leaves the session unbound", async () => {
		writeTarget(local);
		fs.unlinkSync(service.targetPath(global));
		expect(await activateInteractiveStartupContext(service, cwd, { remembered: recent(global) })).toBe(false);
		fs.writeFileSync(
			service.targetPath(global),
			JSON.stringify({
				id: global.name,
				version: 5,
				kind: "connection",
				apiUrl: "https://global.other.test",
				apiToken: "fixture",
			}),
		);
		expect(await activateInteractiveStartupContext(service, cwd, { remembered: recent(global) })).toBe(false);
		expect(service.activeTarget).toBeNull();
	});

	test("resume and fork use their recorded profile and namespace, including an unbound session", async () => {
		writeTarget(local);
		const storage = new MemorySessionStorage();
		const session = SessionManager.create(cwd, "/sessions", storage);
		const unbound = session.buildSessionContext();
		session.appendContextChange(local.name, "local", "custom", local.origin, {
			owner: createTenantSessionBinding(cwd, local.name, local.origin, { kind: "operating" }),
		});
		await session.ensureOnDisk();
		const file = session.getSessionFile()!;
		const resumed = await SessionManager.open(file, "/sessions", storage);
		const fork = await SessionManager.forkFrom(file, cwd, "/sessions", storage);
		await activateInteractiveStartupContext(service, cwd, { restored: unbound, remembered: recent(global) });
		expect(service.activeTarget).toBeNull();
		for (const manager of [resumed, fork]) {
			const restored = manager.buildSessionContext();
			await activateInteractiveStartupContext(service, cwd, { restored, remembered: recent(global) });
			expect(service.getStatus()).toMatchObject({ activeContextName: local.name, activeContextNamespace: "custom" });
			expect(service.resolveTarget(local)?.defaultNamespace).toBe("default");
			await activateInteractiveStartupContext(service, cwd, {
				restored,
				explicit: "global",
			});
			expect(service.activeTarget).toEqual({ name: global.name });
		}
		await activateInteractiveStartupContext(service, cwd, { restored: unbound, remembered: recent(global) });
		expect(service.activeTarget).toBeNull();
		expect(Settings.instance.get("xcsh.loginAuthority")).toBe("environment");
		expect(Settings.instance.get("bash.environment")).not.toHaveProperty("XCSH_API_TOKEN");
		await Promise.all([session.close(), resumed.close(), fork.close()]);
	});

	test("a historical suggestion uses the newest activation across this directory's sessions", async () => {
		writeTarget(local);
		const storage = new MemorySessionStorage();
		const old = SessionManager.create(cwd, "/sessions", storage);
		const newer = SessionManager.create(cwd, "/sessions", storage);
		const neighbor = SessionManager.create(root.path(), "/sessions", storage);
		old.appendContextChange(global.name, "global", "system", global.origin, {
			owner: createTenantSessionBinding(cwd, global.name, global.origin, { kind: "operating" }),
		});
		await Bun.sleep(5);
		newer.appendContextChange(local.name, "local", "system", local.origin, {
			owner: createTenantSessionBinding(cwd, local.name, local.origin, { kind: "operating" }),
		});
		await Bun.sleep(5);
		neighbor.appendContextChange(global.name, "global", "system", global.origin, {
			owner: createTenantSessionBinding(root.path(), global.name, global.origin, { kind: "operating" }),
		});
		await Promise.all([old.ensureOnDisk(), newer.ensureOnDisk(), neighbor.ensureOnDisk()]);
		const history = await SessionManager.findLatestContextChange(cwd, ["/sessions"], undefined, storage);
		const choices = await service.listChoices();
		expect(suggestHistoricalContext(history, choices)).toEqual({ name: local.name });
		expect(
			suggestHistoricalContext(
				history,
				choices.filter(choice => choice.target.name === global.name),
			),
		).toBeUndefined();
		await Promise.all([old.close(), newer.close(), neighbor.close()]);
	});
});
