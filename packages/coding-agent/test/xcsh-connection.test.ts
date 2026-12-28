import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { ContextService } from "../src/services/xcsh-context";
import { DELEGATED_ACCESS_STANDARD_PATH, MANAGED_TENANTS_PATH } from "../src/services/xcsh-delegated-access";
import { SessionManager } from "../src/session/session-manager";

const apiUrl = "https://operating.example.test";
const apiToken = "synthetic-operating-key";
const scope = { kind: "managed", routeName: "customer", tenantId: "tenant-1" } as const;

let root: string;
let project: string;
let svc: ContextService;
let tenantAtRoute: string;
let discoveredRoute: string;
let standard: string;
let requests: string[];
let fetchMock: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

beforeEach(async () => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-connection-"));
	project = path.join(root, "project");
	fs.mkdirSync(project);
	_resetSettingsForTest();
	ContextService._resetForTest();
	await Settings.init({ cwd: project, agentDir: path.join(root, "agent"), inMemory: true });
	svc = ContextService.init(path.join(root, "config"));
	tenantAtRoute = scope.tenantId;
	discoveredRoute = scope.routeName;
	standard = "AS_SUBSCRIBED";
	requests = [];
	fetchMock = spyOn(globalThis, "fetch").mockImplementation((async input => {
		const request = String(input);
		requests.push(request);
		const { pathname } = new URL(request);
		if (pathname === DELEGATED_ACCESS_STANDARD_PATH) return Response.json({ state: standard });
		if (pathname === MANAGED_TENANTS_PATH)
			return Response.json({ access_config: [{ name: scope.tenantId, link: { name: discoveredRoute } }] });
		return Response.json({ items: [{ name: "default", tenant: tenantAtRoute }] });
	}) as typeof fetch);
});

afterEach(() => {
	fetchMock.mockRestore();
	ContextService._resetForTest();
	_resetSettingsForTest();
	fs.rmSync(root, { recursive: true, force: true });
});

it("uses one connection for operating and managed scopes and rejects a reused route", async () => {
	const connection = await svc.createContext({
		kind: "connection",
		delegatedAccess: true,
		apiUrl,
		apiToken,
		defaultNamespace: "default",
	});
	const target = { name: connection.name } as const;
	const file = svc.targetPath(target);
	const saved = fs.readFileSync(file, "utf8");
	expect(JSON.parse(saved)).toMatchObject({ kind: "connection", version: 4, id: target.name, apiUrl, apiToken });
	expect(JSON.parse(saved)).not.toHaveProperty("delegatedTenant");
	expect(JSON.parse(saved)).not.toHaveProperty("defaultNamespace");
	expect(svc.selectTarget("operating")).toEqual(target);
	expect(svc.selectTarget(apiUrl)).toEqual(target);

	await svc.activate(target, undefined, project);
	const operating = svc.getStatus().activeContextBinding;
	expect(operating).toMatchObject({ profileId: target.name, origin: apiUrl, tenant: { kind: "operating" } });

	await svc.activate(target, { scope }, project);
	const managed = svc.getStatus().activeContextBinding;
	expect(managed).toMatchObject({ profileId: target.name, tenant: { kind: "managed", tenantId: scope.tenantId } });
	expect(requests).toContain(`${apiUrl}/managed_tenant/customer/api/web/namespaces`);
	tenantAtRoute = "replacement-id";
	await expect(svc.activate(target, { scope }, project)).rejects.toThrow("verify");
	expect(svc.getStatus().activeContextBinding).toEqual(managed);
	expect(fs.readFileSync(file, "utf8")).toBe(saved);
});

it("keeps journal ownership across key rotation, route rename, and namespace changes", async () => {
	const connection = await svc.createContext({
		kind: "connection",
		delegatedAccess: true,
		apiUrl,
		apiToken,
		defaultNamespace: "default",
	});
	const global = { name: connection.name } as const;
	await svc.activate(global, { scope }, project);
	const owner = svc.getStatus().activeContextBinding!;
	expect(owner.profileId).toBe(connection.name);
	expect(svc.getStatus().activeContextNamespace).toBe("default");
	svc.setNamespace("linked");
	expect(svc.getStatus().activeContextNamespace).toBe("linked");
	expect(svc.resolveTarget(global).defaultNamespace).toBe("default");

	const session = SessionManager.create(project, path.join(root, "sessions"));
	session.appendContextChange(global.name, "operating", "linked", apiUrl, {
		owner,
		managedRoute: scope.routeName,
	});
	const file = svc.targetPath(global);
	await svc.saveTarget(global, { ...connection, apiToken: "rotated-key" }, fs.readFileSync(file, "utf8"));

	const renamed = { ...scope, routeName: "renamed" };
	discoveredRoute = renamed.routeName;
	await svc.activate(
		global,
		{ scope: renamed, expectedBinding: owner, restore: { namespace: "new-namespace" } },
		project,
	);
	const renamedOwner = svc.getStatus().activeContextBinding!;
	expect(renamedOwner).toEqual(owner);
	session.appendContextChange(global.name, "operating", "new-namespace", apiUrl, {
		owner: renamedOwner,
		managedRoute: renamed.routeName,
	});
	expect(session.getContextBinding()).toEqual(owner);
	await session.ensureOnDisk();
	const sessionFile = session.getSessionFile()!;
	const serialized = fs.readFileSync(sessionFile, "utf8");
	expect(serialized).not.toContain(apiToken);
	expect(serialized).not.toContain("rotated-key");
	const reopened = await SessionManager.open(sessionFile);
	expect(reopened.getContextBinding()).toEqual(owner);
	const restored = reopened.buildSessionContext();
	expect(restored).toMatchObject({ activeContextBinding: owner, activeContextRoute: "renamed" });
	const { target, ...identity } = svc.restoreSavedTarget({
		name: restored.activeContextName!,
		owner: restored.activeContextBinding,
		route: restored.activeContextRoute,
	});
	await svc.activate(target, { ...identity, restore: { namespace: restored.activeContextNamespace } }, project);
	expect(svc.getStatus()).toMatchObject({ activeContextBinding: owner, activeManagedTenant: "renamed" });

	const alias = path.join(root, "project-alias");
	fs.symlinkSync(project, alias, "dir");
	await svc.activate(target, { ...identity }, alias);
	expect(svc.getStatus().activeContextBinding).toEqual(owner);
	await expect(svc.activate(target, { ...identity }, root)).rejects.toThrow("no longer matches");

	const replacement = await svc.createContext({
		kind: "connection",
		delegatedAccess: true,
		apiUrl,
		apiToken: "other-key",
		defaultNamespace: "default",
	});
	const otherTarget = { name: replacement.name } as const;
	await expect(svc.activate(otherTarget, { ...identity }, project)).rejects.toThrow("no longer matches");
	await svc.saveTarget(
		global,
		{ ...connection, apiUrl: "https://replacement.example.test", apiToken: "replacement-key" },
		fs.readFileSync(file, "utf8"),
	);
	await expect(svc.activate(target, { ...identity }, project)).rejects.toThrow("no longer matches");

	await svc.activate(global, undefined, project);
	session.appendContextChange(global.name, "operating", "default", apiUrl, {
		owner: svc.getStatus().activeContextBinding!,
	});
	expect(session.getHeader()?.contextBinding).toEqual(owner);
	expect(session.getContextBinding()).toBeUndefined();
});

it("blocks a recalled managed session if Standard was revoked and leaves the operating scope intact", async () => {
	const saved = await svc.createContext({ apiUrl, apiToken, defaultNamespace: "default" });
	const target = { name: saved.name };
	await svc.activate(target, { scope }, project);
	const managed = svc.getStatus().activeContextBinding;
	await svc.activate(target, { scope: { kind: "operating" } }, project);
	const operating = svc.getStatus().activeContextBinding;
	requests.length = 0;
	standard = "AS_NONE";
	await expect(svc.activate(target, { scope, expectedBinding: managed }, project)).rejects.toThrow(
		"Standard is inactive",
	);
	expect(requests).toEqual([apiUrl + DELEGATED_ACCESS_STANDARD_PATH]);
	expect(svc.getStatus().activeContextBinding).toEqual(operating);
});
