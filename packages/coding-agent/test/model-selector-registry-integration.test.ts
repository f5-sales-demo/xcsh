import { afterEach, beforeAll, expect, test, vi } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookFetch } from "@f5-sales-demo/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { initTheme } from "../src/modes/theme/theme";
import { AuthStorage } from "../src/session/auth-storage";

beforeAll(() => initTheme());
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
});

async function harness(extraProviders: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "selector-registry-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const auth = await AuthStorage.create(join(dir, "auth.db"));
	cleanup.push(() => auth.close());
	auth.setRuntimeApiKey("google-vertex", "test-token");
	auth.setRuntimeApiKey("test-cloud", "test-token");
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				"test-cloud": {
					baseUrl: "http://test.invalid/v1",
					api: "openai-completions",
					discovery: { type: "openai-compat" },
				},
				...extraProviders,
				ollama: {
					baseUrl: "http://local.invalid/v1",
					api: "openai-completions",
					auth: "none",
					discovery: { type: "openai-compat" },
				},
			},
		}),
	);
	const response = { ids: ["test-model"], fail: false, wait: undefined as Promise<void> | undefined };
	const unhook = hookFetch(async () => {
		const ids = [...response.ids];
		if (response.wait) await response.wait;
		if (response.fail) throw new Error("controlled outage");
		return Response.json({ data: ids.map(id => ({ id })) });
	});
	cleanup.push(() => unhook[Symbol.dispose]());
	const registry = new ModelRegistry(auth, join(dir, "models.json"));
	await registry.refreshProvider("google-vertex");
	await registry.refreshProvider("test-cloud");
	return { registry, response, auth, dir };
}

test("retains unrelated live discovery state through repeated cloud and local refreshes", async () => {
	const { registry } = await harness();
	const before = registry.getProviderDiscoveryState("google-vertex");
	const model = registry.find("google-vertex", "gemini-3.8-flash");
	for (let i = 0; i < 3; i++) {
		await registry.refreshProvider("test-cloud");
		await registry.refreshProvider("ollama");
		expect(registry.getProviderDiscoveryState("google-vertex")).toEqual(before);
		expect(registry.find("google-vertex", "gemini-3.8-flash")).toBe(model);
	}
});

test("ordered overlapping refreshes cannot restore an older catalog; empty results remove stale models", async () => {
	const { registry, response } = await harness();
	const gate = Promise.withResolvers<void>();
	response.wait = gate.promise;
	response.ids = ["old-model"];
	const older = registry.refreshProvider("test-cloud");
	await Bun.sleep(10);
	response.ids = ["new-model"];
	const newer = registry.refreshProvider("test-cloud");
	gate.resolve();
	response.wait = undefined;
	await Promise.all([older, newer]);
	expect(registry.getProviderDiscoveryState("test-cloud")?.models).toEqual(["new-model"]);
	expect(registry.find("test-cloud", "old-model")).toBeUndefined();
	response.ids = [];
	await registry.refreshProvider("test-cloud");
	expect(registry.getProviderDiscoveryState("test-cloud")).toMatchObject({ status: "ok", models: [] });
	expect(registry.find("test-cloud", "new-model")).toBeUndefined();
});
test("failed discovery retains cached models and reports the failure", async () => {
	const { registry, response } = await harness();
	await registry.refreshProvider("test-cloud");
	response.fail = true;
	await registry.refreshProvider("test-cloud");
	expect(registry.getProviderDiscoveryState("test-cloud")).toMatchObject({
		status: "cached",
		stale: true,
		error: "controlled outage",
	});
	expect(registry.find("test-cloud", "test-model")).toBeDefined();
});

test("configured provider survives logout and discovers models after authentication without restart", async () => {
	const { registry, auth } = await harness();
	auth.removeRuntimeApiKey("test-cloud");
	await registry.refreshProvider("test-cloud");
	expect(registry.getProviderInventory()).toContain("test-cloud");
	expect(registry.getProviderDiscoveryState("test-cloud")?.status).toBe("unauthenticated");
	auth.setRuntimeApiKey("test-cloud", "new-test-key");
	await registry.refreshProvider("test-cloud");
	expect(registry.getProviderDiscoveryState("test-cloud")?.status).toBe("ok");
	expect(registry.find("test-cloud", "test-model")).toBeDefined();
});

test("disabled providers are excluded from inventory and cannot be refreshed", async () => {
	const { registry, dir } = await harness();
	_resetSettingsForTest();
	cleanup.push(_resetSettingsForTest);
	const settings = await Settings.init({ cwd: dir, agentDir: dir });
	settings.set("disabledProviders", ["google-vertex"]);
	const state = registry.getProviderDiscoveryState("google-vertex");
	expect(registry.getProviderInventory()).not.toContain("google-vertex");
	expect(registry.getAvailable().some(model => model.provider === "google-vertex")).toBe(false);
	await registry.refreshProvider("google-vertex");
	expect(registry.getProviderDiscoveryState("google-vertex")).toEqual(state);
	await settings.flush();
});

test("absent optional local probes do not become configured inventory", async () => {
	const { registry, response } = await harness();
	response.fail = true;
	await registry.refreshProvider("llama.cpp");
	await registry.refreshProvider("lm-studio");
	expect(registry.getProviderDiscoveryState("llama.cpp")?.error).toBe("controlled outage");
	expect(registry.getProviderInventory()).not.toContain("llama.cpp");
	expect(registry.getProviderInventory()).not.toContain("lm-studio");
	expect(registry.getProviderAccessState("lm-studio")).toMatchObject({
		configured: false,
		credentialSource: undefined,
		status: "unconfigured",
		selectable: false,
	});
	expect(registry.getProviderAccessState("lm-studio").lastCheckedAt).toBeNumber();
});

test("a stale implicit local cache does not keep an absent runtime relevant", async () => {
	const { registry, response } = await harness();
	await registry.refreshProvider("lm-studio");
	expect(registry.getProviderInventory()).toContain("lm-studio");
	response.fail = true;
	await registry.refreshProvider("lm-studio");
	expect(registry.getProviderInventory()).not.toContain("lm-studio");
	expect(registry.getProviderDiscoveryState("lm-studio")).toMatchObject({
		status: "cached",
		error: "controlled outage",
	});
	expect(registry.getProviderAccessState("lm-studio")).toMatchObject({
		configured: false,
		status: "unconfigured",
		selectable: false,
	});
});

test("explicitly configured unavailable local runtimes remain visible but disabled", async () => {
	const { registry, response } = await harness({
		"lm-studio": {
			baseUrl: "http://configured.invalid/v1",
			api: "openai-completions",
			auth: "none",
			discovery: { type: "openai-compat" },
		},
	});
	response.fail = true;
	await registry.refreshProvider("lm-studio");
	expect(registry.getProviderInventory()).toContain("lm-studio");
	expect(registry.getProviderAccessState("lm-studio")).toMatchObject({
		configured: true,
		failureReason: "controlled outage",
		selectable: false,
	});
});

test("stored but unusable cloud credentials report authentication required after refresh", async () => {
	const { registry, auth } = await harness();
	const key = vi.spyOn(auth, "getApiKey").mockResolvedValue(undefined);
	try {
		await registry.refreshProvider("google-vertex");
		expect(registry.getProviderInventory()).toContain("google-vertex");
		expect(registry.getProviderDiscoveryState("google-vertex")?.status).toBe("unauthenticated");
	} finally {
		key.mockRestore();
	}
	await registry.refreshProvider("google-vertex");
	expect(registry.getProviderDiscoveryState("google-vertex")?.status).toBe("ok");
});
