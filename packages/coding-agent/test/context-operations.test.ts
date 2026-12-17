import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setProjectDir } from "@f5-sales-demo/pi-utils";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { captureContextExecution, runWithContextExecution } from "../src/services/context-execution";
import { executeContextOperation } from "../src/services/context-operations";
import { ContextService, type ContextTarget, contextSelector } from "../src/services/xcsh-context";
import { formatContextLabel } from "../src/services/xcsh-context-display";
import { buildSessionContext, SessionManager } from "../src/session/session-manager";
import { completeContextArguments } from "../src/slash-commands/builtin-registry";
import { XcshApiTool } from "../src/tools/xcsh-api";

let root: string;
let service: ContextService;
let settings: Settings;
let globalTarget: ContextTarget;
const originalCwd = process.cwd();
const originalFetch = globalThis.fetch;
const env = { ...process.env };
beforeEach(async () => {
	for (const key of Object.keys(process.env)) if (key.startsWith("XCSH_")) delete process.env[key];
	root = fs.mkdtempSync(path.join(os.tmpdir(), "context-operations-"));
	setProjectDir(root);
	_resetSettingsForTest();
	ContextService._resetForTest();
	settings = await Settings.init({ cwd: root, agentDir: root, inMemory: true });
	service = ContextService.init(path.join(root, "config"));
	globalThis.fetch = (async input =>
		String(input).includes("managed_tenants_by_user")
			? Response.json({ access_config: [] })
			: Response.json({ items: [] })) as typeof fetch;
	const profile = await service.createContext({
		apiUrl: "https://a.example.test",
		apiToken: "synthetic-a",
		defaultNamespace: "global",
		env: { XCSH_REGION: "global", XCSH_PRIVATE: "private" },
		sensitiveKeys: ["XCSH_PRIVATE"],
		knowledgeSources: [{ url: "https://docs.example.test" }],
		includeSkills: ["demo"],
	});
	globalTarget = { name: profile.name, source: "global" };
});
afterEach(() => {
	setProjectDir(originalCwd);
	globalThis.fetch = originalFetch;
	ContextService._resetForTest();
	_resetSettingsForTest();
	for (const key of Object.keys(process.env)) if (key.startsWith("XCSH_")) delete process.env[key];
	for (const [key, value] of Object.entries(env))
		if (key.startsWith("XCSH_") && value !== undefined) process.env[key] = value;
	fs.rmSync(root, { recursive: true, force: true });
});
describe("shared context operations", () => {
	it("edits retain connection fields and reject stale writes or implicit cross-origin token reuse", async () => {
		const target = globalTarget;
		const before = service.resolveTarget(target);
		await executeContextOperation(service, { action: "edit", target, apiUrl: before.apiUrl }, root);
		expect(service.resolveTarget(target)).toEqual(before);
		const raw = fs.readFileSync(service.targetPath(target), "utf8");
		await expect(
			executeContextOperation(service, { action: "edit", target, apiUrl: "https://updated.example.test" }, root),
		).rejects.toThrow("--token-stdin");
		expect(fs.readFileSync(service.targetPath(target), "utf8")).toBe(raw);
		await executeContextOperation(
			service,
			{ action: "edit", target, apiUrl: "https://updated.example.test", apiToken: "replacement" },
			root,
		);
		const after = service.resolveTarget(target);
		expect(contextSelector(after)).toBe(`updated@${target.name}`);
		expect(() => service.selectTarget(contextSelector(before), root)).toThrow("not found");
		expect(after.apiToken).toBe("replacement");
		expect(after.metadata).toEqual(before.metadata);
		expect(after.knowledgeSources).toEqual(before.knowledgeSources);
		expect(after.includeSkills).toEqual(before.includeSkills);
		await expect(service.saveTarget(target, before, raw)).rejects.toThrow("changed");
		expect(service.resolveTarget(target).defaultNamespace).toBe("default");
		expect(fs.statSync(service.targetPath(target)).mode & 0o777).toBe(0o600);
	});
	it("project pointer environment edits never write global credentials", async () => {
		const globalFile = service.targetPath(globalTarget);
		const before = fs.readFileSync(globalFile, "utf8");
		const { target } = (await executeContextOperation(service, { action: "link", target: globalTarget }, root)) as {
			target: ContextTarget;
		};
		await executeContextOperation(service, { action: "env", target, env: { XCSH_PRIVATE: "local-private" } }, root);
		await executeContextOperation(service, { action: "env", target, unset: ["XCSH_REGION"] }, root);
		const resolved = service.resolveTarget(target);
		expect(resolved.name).toBe(target.name);
		expect(resolved.defaultNamespace).toBe("default");
		expect(resolved.env?.XCSH_REGION).toBeUndefined();
		expect(JSON.stringify(await executeContextOperation(service, { action: "show", target }, root))).not.toContain(
			"local-private",
		);
		expect(fs.readFileSync(globalFile, "utf8")).toBe(before);
		await expect(
			executeContextOperation(service, { action: "edit", target, apiToken: "replacement" }, root),
		).rejects.toThrow("global");
	});
	it("completes both command levels from the session project and reports duplicate scopes", async () => {
		const global = service.resolveTarget(globalTarget, root);
		const { target: localTarget } = (await executeContextOperation(
			service,
			{ action: "link", target: globalTarget },
			root,
		)) as { target: ContextTarget };
		const local = service.resolveTarget(localTarget, root);
		const globalSelector = contextSelector(global);
		const localSelector = contextSelector(local);
		globalThis.fetch = (() => {
			throw new Error("Completion must be offline");
		}) as unknown as typeof fetch;
		const top = completeContextArguments("", root);
		const nested = completeContextArguments("activate a", root);
		expect(top?.map(item => item.label)).toContain("list");
		for (const results of [top, nested]) {
			expect(results?.map(item => item.value)).toContain("activate a --source global");
			expect(results?.map(item => item.value)).toContain("activate a --source local");
			expect(JSON.stringify(results)).not.toContain(global.apiToken);
		}
		expect(
			completeContextArguments("activate ", path.join(root, "unrelated"))?.map(item => item.value),
		).not.toContain("activate a --source local");
		expect(() => service.selectTarget("a", root)).toThrow(/Ambiguous.*Project.*Global/);
		expect(service.selectTarget("a", root, "local")).toEqual(localTarget);
		expect(service.selectTarget(globalSelector, root)).toEqual(globalTarget);
		await service.activate(localTarget, undefined, root);
		service.setNamespace("runtime");
		expect(service.getStatus().activeContextSelector).toBe(localSelector);
		expect(formatContextLabel(service.getStatus())).toBe("a:runtime");
	});

	it("bad replacement authentication writes nothing", async () => {
		const target = globalTarget;
		const before = fs.readFileSync(service.targetPath(target), "utf8");
		globalThis.fetch = (async () => Response.json({}, { status: 403 })) as unknown as typeof fetch;
		expect(
			await executeContextOperation(service, { action: "edit", target, apiToken: "replacement" }, root),
		).toMatchObject({ status: "auth_error", failureReason: "forbidden" });
		expect(fs.readFileSync(service.targetPath(target), "utf8")).toBe(before);
	});
	it("a delayed existing API tool targets admitted A after selecting B", async () => {
		await service.activate("a");
		const admitted = captureContextExecution(settings);
		const tool = new XcshApiTool({ settings } as never, path.join(root, "cache"));
		await service.createContext({
			apiUrl: "https://b.example.test",
			apiToken: "synthetic-b",
			defaultNamespace: "team-b",
		});
		await service.activate("b");
		const requests: Array<{ url: string; token: string | null }> = [];
		globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
			requests.push({ url: String(url), token: new Headers(init?.headers).get("Authorization") });
			return Response.json({ items: [] });
		}) as unknown as typeof fetch;
		await runWithContextExecution(admitted, async () => {
			await Promise.resolve();
			await tool.execute("delayed", {
				method: "GET",
				path: "/api/config/namespaces/{namespace}/http_loadbalancers",
			});
		});
		expect(requests.at(-1)).toEqual({
			url: "https://a.example.test/api/config/namespaces/default/http_loadbalancers",
			token: "APIToken synthetic-a",
		});
	});
	it("restores local source and defaults old name-only session records to global", () => {
		const session = SessionManager.inMemory();
		session.appendContextChange("demo", "a", "default", "local");
		expect(session.buildSessionContext().activeContextSource).toBe("local");
		const entries = session
			.getEntries()
			.map(entry => (entry.type === "context_change" ? { ...entry, source: undefined } : entry));
		expect(buildSessionContext(entries).activeContextSource).toBe("global");
	});
});
