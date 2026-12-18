import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setProjectDir } from "@f5-sales-demo/pi-utils";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { captureContextExecution, runWithContextExecution } from "../src/services/context-execution";
import { executeContextOperation } from "../src/services/context-operations";
import { ContextService, type ContextTarget, contextSelector } from "../src/services/xcsh-context";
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
	globalTarget = { name: profile.name };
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
		await executeContextOperation(service, { action: "edit", target, apiUrl: before.apiUrl });
		expect(service.resolveTarget(target)).toEqual(before);
		const raw = fs.readFileSync(service.targetPath(target), "utf8");
		await expect(
			executeContextOperation(service, { action: "edit", target, apiUrl: "https://updated.example.test" }),
		).rejects.toThrow("--token-stdin");
		expect(fs.readFileSync(service.targetPath(target), "utf8")).toBe(raw);
		await executeContextOperation(service, {
			action: "edit",
			target,
			apiUrl: "https://updated.example.test",
			apiToken: "replacement",
		});
		const after = service.resolveTarget(target);
		expect(contextSelector(after)).toBe(`updated@${target.name}`);
		expect(() => service.selectTarget(contextSelector(before))).toThrow("not found");
		expect(after.apiToken).toBe("replacement");
		expect(after.metadata).toEqual(before.metadata);
		expect(after.knowledgeSources).toEqual(before.knowledgeSources);
		expect(after.includeSkills).toEqual(before.includeSkills);
		await expect(service.saveTarget(target, before, raw)).rejects.toThrow("changed");
		expect(service.resolveTarget(target).defaultNamespace).toBe("default");
		expect(fs.statSync(service.targetPath(target)).mode & 0o777).toBe(0o600);
	});

	it("bad replacement authentication writes nothing", async () => {
		const target = globalTarget;
		const before = fs.readFileSync(service.targetPath(target), "utf8");
		globalThis.fetch = (async () => Response.json({}, { status: 403 })) as unknown as typeof fetch;
		expect(await executeContextOperation(service, { action: "edit", target, apiToken: "replacement" })).toMatchObject(
			{ status: "auth_error", failureReason: "forbidden" },
		);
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
});
