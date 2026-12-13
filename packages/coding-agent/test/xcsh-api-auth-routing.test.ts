import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextService } from "../src/services/xcsh-context";
import { XcshApiTool } from "../src/tools/xcsh-api";

const origin = "https://fixture.example.test";
const whoami = "/api/web/custom/namespaces/system/whoami";
const users = "/api/scim/namespaces/system/v2/Users";
const standardToken = "synthetic-user-api-token";
const scimToken = "synthetic-dedicated-bearer";
const target = { name: "fixture", source: "global" } as const;
const originalFetch = globalThis.fetch;
let dir: string;
let service: ContextService;
let tool: XcshApiTool;
let requests: { path: string; authorization: string | null; redirect?: RequestInit["redirect"] }[];
let scimStatus: number;
let expectedScimToken: string;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "xcsh-api-routing-"));
	service = ContextService.init(dir);
	await service.createContext({
		name: target.name,
		apiUrl: origin,
		apiToken: standardToken,
		defaultNamespace: "example-namespace",
	});
	requests = [];
	scimStatus = 200;
	expectedScimToken = scimToken;
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const url = new URL(input);
		const path = url.pathname;
		const authorization = new Headers(init?.headers).get("Authorization");
		if (init?.method === "HEAD") return new Response(null);
		if (path === "/api/web/namespaces") return Response.json({ items: [] });
		// Background discovery is tested by the context walkthrough. Count explicit tool traffic here.
		if (path === whoami && init?.redirect === "error") return Response.json({ type: "USER", name: "fixture-user" });
		requests.push({ path: path + url.search, authorization, redirect: init?.redirect });
		if (path === whoami) return Response.json({ user_id: "fixture-principal" });
		if (path.endsWith("/whoami")) return Response.json({ message: "namespace must be system" }, { status: 400 });
		if (path.startsWith("/api/scim/")) {
			if (authorization !== `Bearer ${expectedScimToken}`)
				return Response.json({ detail: "SCIM Bearer token required" }, { status: 401 });
			return Response.json(
				{ Resources: [], echo: expectedScimToken },
				{ status: scimStatus, headers: { Location: "https://elsewhere.example.test" } },
			);
		}
		return Response.json({ items: [] });
	}) as typeof fetch;
	_resetSettingsForTest();
	const settings = await Settings.init({ cwd: dir, inMemory: true });
	await service.activate(target, undefined, dir);
	tool = new XcshApiTool(
		{
			cwd: dir,
			settings,
			getContextService: async () => service,
		} as ConstructorParameters<typeof XcshApiTool>[0],
		dir,
	);
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	ContextService._resetForTest();
	_resetSettingsForTest();
	rmSync(dir, { recursive: true, force: true });
});

it("uses system for legacy whoami templates without an explicit namespace", async () => {
	const result = await tool.execute("whoami", {
		method: "GET",
		path: "/api/web/custom/namespaces/{namespace}/whoami",
	});
	expect({ requests, status: result.details?.status, content: result.content }).toEqual({
		requests: [{ path: whoami, authorization: `APIToken ${standardToken}`, redirect: undefined }],
		status: 200,
		content: [{ type: "text", text: expect.stringContaining("fixture-principal") }],
	});
});

it("requires dedicated SCIM authentication and keeps standard token guidance out of the result", async () => {
	const result = await tool.execute("scim", { method: "GET", path: users, auth: "scim" });
	expect({ requests, error: result.isError, content: result.content }).toEqual({
		requests: [],
		error: true,
		content: [{ type: "text", text: expect.stringContaining("context scim") }],
	});
});

import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { captureContextExecution, runWithContextExecution } from "../src/services/context-execution";

it("normalizes whoami within explicit batches and preserves ordinary namespace substitution", async () => {
	const inventory = "/api/config/namespaces/{namespace}/http_loadbalancers";
	const result = await tool.execute("batch", {
		method: "GET",
		paths: ["/api/web/custom/namespaces/{namespace}/whoami", inventory],
	});
	expect(result.details?.status).toBe(200);
	expect(JSON.stringify(result.content)).toContain("fixture-principal");
	expect(requests.map(request => request.path)).toEqual([
		whoami,
		inventory.replace("{namespace}", "example-namespace"),
	]);
});

it("rejects conflicting WhoAmI namespaces before sending single calls or batches", async () => {
	for (const query of [
		{ path: "/api/web/custom/namespaces/example-namespace/whoami" },
		{ path: "/api/web/custom/namespaces/{namespace}/whoami", params: { namespace: "example-namespace" } },
		{
			paths: [
				"/api/config/namespaces/example-namespace/http_loadbalancers",
				"/api/web/custom/namespaces/example-namespace/whoami",
			],
		},
	]) {
		const result = await tool.execute("conflict", { method: "GET", ...query });
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain(whoami);
	}
	expect(requests).toEqual([]);
});

it("routes an admitted SCIM read independently and redacts echoed credentials", async () => {
	await service.manageScim(target, "set", dir, scimToken);
	const snapshot = captureContextExecution(Settings.instance);
	const result = await runWithContextExecution(snapshot, () =>
		tool.execute("scim", { method: "GET", path: users, auth: "scim", contextName: target.name }),
	);
	expect(result.details?.status).toBe(200);
	expect(JSON.stringify(result)).not.toContain(scimToken);
	expect(JSON.stringify(result)).toContain("[REDACTED]");
	expect(requests).toEqual([{ path: users, authorization: `Bearer ${scimToken}`, redirect: "manual" }]);
	expect(JSON.stringify(snapshot)).not.toContain(scimToken);
	expect(JSON.stringify(await service.exportContexts({ includeToken: true }))).not.toContain(scimToken);
	const [entry] = readdirSync(join(dir, "scim-credentials"));
	const credential = join(dir, "scim-credentials", entry!);
	expect(statSync(credential).mode & 0o777).toBe(0o600);
	expect(statSync(join(dir, "scim-credentials")).mode & 0o777).toBe(0o700);
	expect(readFileSync(service.targetPath(target, dir), "utf8")).not.toContain(scimToken);
});

it("discards validation bodies and handles SCIM rotation, failures, redirects and removal", async () => {
	await service.manageScim(target, "set", dir, scimToken);
	expect(await service.manageScim(target, "validate", dir)).toEqual({ status: "connected", httpStatus: 200 });
	expect(requests.at(-1)?.path).toBe(`${users}?count=1`);
	expectedScimToken = "synthetic-rotated-bearer";
	await service.manageScim(target, "set", dir, expectedScimToken);
	for (const [status, guidance] of [
		[401, "SCIM authentication failed"],
		[403, "SCIM access was denied"],
		[302, "SCIM redirects are disabled"],
	] as const) {
		scimStatus = status;
		const result = await tool.execute("scim-failure", { method: "GET", path: users, auth: "scim" });
		expect(result.isError).toBe(true);
		expect(result.details?.status).toBe(status);
		expect(JSON.stringify(result.content)).toContain(guidance);
		expect(JSON.stringify(result)).not.toContain(expectedScimToken);
		expect(JSON.stringify(result)).not.toContain("elsewhere.example.test");
		expect(requests.at(-1)?.authorization).toBe(`Bearer ${expectedScimToken}`);
	}
	await service.manageScim(target, "remove", dir);
	expect((await tool.execute("removed", { method: "GET", path: users, auth: "scim" })).isError).toBe(true);
	expect(requests).toHaveLength(4);
});

it("rejects invalid SCIM requests, including standard auth and another context, before network I/O", async () => {
	await service.manageScim(target, "set", dir, scimToken);
	for (const query of [
		{ method: "GET", path: users },
		{ method: "GET", paths: [users] },
		{ method: "GET", path: users, paths: [], auth: "scim" },
		{ method: "GET", path: users, contextName: "other", auth: "scim" },
		{ method: "POST", path: users, auth: "scim" },
		{ method: "GET", path: "/api/web/namespaces", auth: "scim" },
		{ method: "GET", path: `https://elsewhere.example.test${users}`, auth: "scim" },
		{ method: "GET", path: `${users}/%2e%2e`, auth: "scim" },
		{ method: "GET", path: `${users}/{id}`, params: { id: "another/path" }, auth: "scim" },
	] satisfies Parameters<XcshApiTool["execute"]>[1][]) {
		expect((await tool.execute("ineligible", query)).isError).toBe(true);
	}
	expect(requests).toEqual([]);
});

it("uses the resolved pointer binding and rejects an admitted pointer after it is retargeted", async () => {
	await service.manageScim(target, "set", dir, scimToken);
	const pointer = { name: "project", source: "local" } as const;
	await service.writePointer(pointer, { context: target.name }, null, dir);
	await service.activate(pointer, undefined, dir);
	expect((await tool.execute("pointer", { method: "GET", path: users, auth: "scim" })).details?.status).toBe(200);

	const other = { ...target, name: "other" };
	await service.createContext({
		name: other.name,
		apiUrl: origin,
		apiToken: standardToken,
		defaultNamespace: "example-namespace",
	});
	await service.manageScim(other, "set", dir, scimToken);
	const oldPointer = readFileSync(service.targetPath(pointer, dir), "utf8");
	await service.writePointer(pointer, { context: other.name }, oldPointer, dir);
	const result = await tool.execute("retargeted", { method: "GET", path: users, auth: "scim" });
	expect(result.isError).toBe(true);
	expect(requests).toHaveLength(1);
});

it("invalidates bindings on replacement, origin changes, rename and deletion", async () => {
	await service.manageScim(target, "set", dir, scimToken);
	const file = service.targetPath(target, dir);
	const context = service.resolveTarget(target, dir);
	const validate = () => service.manageScim(target, "validate", dir);
	await service.saveTarget(
		target,
		{ ...context, apiUrl: "https://other.example.test" },
		readFileSync(file, "utf8"),
		dir,
	);
	await expect(validate()).rejects.toThrow("No SCIM credential");
	await service.saveTarget(target, context, readFileSync(file, "utf8"), dir);
	await expect(validate()).rejects.toThrow("No SCIM credential");
	await service.manageScim(target, "set", dir, scimToken);
	await service.renameContext(target.name, "renamed");
	await expect(service.manageScim({ ...target, name: "renamed" }, "validate", dir)).rejects.toThrow(
		"No SCIM credential",
	);
	await service.renameContext("renamed", target.name);
	await expect(validate()).rejects.toThrow("No SCIM credential");
	await service.manageScim(target, "set", dir, scimToken);
	await service.deleteContext(target.name);
	await service.createContext(context);
	await expect(validate()).rejects.toThrow("No SCIM credential");
	expect(requests).toEqual([]);
});
