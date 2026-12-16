// packages/utils/test/xcsh-context-resolver-resolve.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { xcshContextPaths } from "../src/xcsh-context-paths";
import { ContextResolver } from "../src/xcsh-context-resolver";

const profile = {
	"global-prod": "bda1b8d8-b5be-4acb-a21a-a5d1747f3f59",
	"local-dev": "581309bf-bac9-4336-90ec-fa3d73fee013",
	"prod-tenant": "625a0dfd-5d25-4f54-b511-ea04ea79f2d8",
	staging: "4a1d8c60-f158-4e63-863d-97de209a7408",
	fallback: "0a7b5d62-1ecd-40d8-8e56-2cb939ba9013",
	broken: "fc6cd42c-7764-4f1a-bc7f-db3f5ed2db22",
	"global-only": "79cb5c30-3703-4e34-a063-1df490c06c33",
	local: "a60ac2e1-6ee5-4fde-9bd3-6e9b58d054f0",
	nonexistent: "9f580169-1af9-411a-bb9a-41bd35f817b5",
	"does-not-exist": "f10a1d9b-34ec-47ed-92e0-20fb7c69a89d",
	bad: "6debb630-762d-437a-91ef-9ec624f0a2a5",
	prod: "8da08668-f1b6-4794-80b2-f9c123428cda",
	dev: "ea4297ec-dfb5-403f-8c9b-c5b42d511a29",
	partial: "484a35cb-42cf-4b6a-ace5-2da15675715f",
	auth: "a94ce021-2485-4e1e-a85f-23763b718529",
};

describe("ContextResolver.resolve", () => {
	let tmpDir: string;
	let projectDir: string;
	let globalConfigDir: string;
	let localContextsDir: string;
	let globalContextsDir: string;
	const originalEnv = { ...process.env };

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-resolver-test-"));
		projectDir = path.join(tmpDir, "project");
		globalConfigDir = path.join(tmpDir, "global-config", "xcsh");
		localContextsDir = path.join(projectDir, ".xcsh", "contexts");
		globalContextsDir = path.join(globalConfigDir, "contexts");

		fs.mkdirSync(localContextsDir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(globalContextsDir, { recursive: true, mode: 0o700 });

		process.env.XDG_CONFIG_HOME = path.join(tmpDir, "global-config");
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;
	});

	afterEach(() => {
		process.env = { ...originalEnv };
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("returns null when no context is configured anywhere", async () => {
		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result).toBeNull();
	});

	it("resolves env vars when no saved context exists", async () => {
		process.env.XCSH_API_URL = "https://env.example.com";
		process.env.XCSH_API_TOKEN = "env-token";
		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result).not.toBeNull();
		expect(result!.source).toBe("env");
		expect(result!.context.apiUrl).toBe("https://env.example.com");
	});

	it("resolves local inline context over global", async () => {
		// Write a global context
		const globalCtx = {
			id: profile["global-prod"],
			version: 3,
			apiUrl: "https://global.example.com",
			apiToken: "g-tok",
			defaultNamespace: "global-ns",
		};
		fs.writeFileSync(path.join(globalContextsDir, `${profile["global-prod"]}.json`), JSON.stringify(globalCtx), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(globalConfigDir, "active_context"), profile["global-prod"], { mode: 0o600 });

		// Write a local inline context
		const localCtx = {
			id: profile["local-dev"],
			version: 3,
			apiUrl: "https://local.example.com",
			apiToken: "l-tok",
			defaultNamespace: "local-ns",
		};
		fs.writeFileSync(path.join(localContextsDir, `${profile["local-dev"]}.json`), JSON.stringify(localCtx), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(localContextsDir, "active_context"), profile["local-dev"], { mode: 0o600 });

		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result).not.toBeNull();
		expect(result!.source).toBe("local");
		expect(result!.context.apiUrl).toBe("https://local.example.com");
		expect(result!.context.name).toBe(profile["local-dev"]);
	});

	it("resolves local pointer context through to global", async () => {
		const globalCtx = {
			id: profile["prod-tenant"],
			version: 3,
			apiUrl: "https://prod.example.com",
			apiToken: "p-tok",
			defaultNamespace: "system",
			env: { GLOBAL_VAR: "global" },
		};
		fs.writeFileSync(path.join(globalContextsDir, `${profile["prod-tenant"]}.json`), JSON.stringify(globalCtx), {
			mode: 0o600,
		});

		const pointer = {
			id: profile.staging,
			profileId: profile["prod-tenant"],
			overrides: { defaultNamespace: "my-project-ns", env: { LOCAL_VAR: "local" } },
		};
		fs.writeFileSync(path.join(localContextsDir, `${profile["staging"]}.json`), JSON.stringify(pointer), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(localContextsDir, "active_context"), profile["staging"], { mode: 0o600 });

		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result).not.toBeNull();
		expect(result!.source).toBe("local");
		expect(result!.context.apiUrl).toBe("https://prod.example.com");
		expect(result!.context.defaultNamespace).toBe("my-project-ns");
		expect(result!.context.env).toEqual({ GLOBAL_VAR: "global", LOCAL_VAR: "local" });
	});

	it("falls through to global when local active_context references missing file", async () => {
		fs.writeFileSync(path.join(localContextsDir, "active_context"), profile["nonexistent"], { mode: 0o600 });

		const globalCtx = {
			id: profile["fallback"],
			version: 3,
			apiUrl: "https://fallback.example.com",
			apiToken: "f-tok",
			defaultNamespace: "fb-ns",
		};
		fs.writeFileSync(path.join(globalContextsDir, `${profile["fallback"]}.json`), JSON.stringify(globalCtx), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(globalConfigDir, "active_context"), profile["fallback"], { mode: 0o600 });

		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result).not.toBeNull();
		expect(result!.source).toBe("global");
		expect(result!.context.name).toBe(profile["fallback"]);
	});

	it("errors when pointer references nonexistent global context", async () => {
		const pointer = { id: profile.broken, profileId: profile["does-not-exist"] };
		fs.writeFileSync(path.join(localContextsDir, `${profile["broken"]}.json`), JSON.stringify(pointer), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(localContextsDir, "active_context"), profile["broken"], { mode: 0o600 });

		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result).toBeNull();
	});

	it("skips silently when .xcsh/contexts/ is empty", async () => {
		const globalCtx = {
			id: profile["global-only"],
			version: 3,
			apiUrl: "https://g.example.com",
			apiToken: "tok",
			defaultNamespace: "ns",
		};
		fs.writeFileSync(path.join(globalContextsDir, `${profile["global-only"]}.json`), JSON.stringify(globalCtx), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(globalConfigDir, "active_context"), profile["global-only"], { mode: 0o600 });

		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result).not.toBeNull();
		expect(result!.source).toBe("global");
	});

	it("returns local saved source before conflicting inherited environment", async () => {
		process.env.XCSH_API_URL = "https://env-wins.example.com";
		process.env.XCSH_API_TOKEN = "env-token";

		const localCtx = {
			id: profile["local"],
			version: 3,
			apiUrl: "https://local.example.com",
			apiToken: "l",
			defaultNamespace: "ns",
		};
		fs.writeFileSync(path.join(localContextsDir, `${profile["local"]}.json`), JSON.stringify(localCtx), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(localContextsDir, "active_context"), profile["local"], { mode: 0o600 });

		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result!.source).toBe("local");
		expect(result!.context.apiUrl).toBe(localCtx.apiUrl);
	});

	it("rejects file with both 'context' and 'apiUrl'", async () => {
		const invalid = { id: profile.bad, profileId: profile.prod, apiUrl: "https://x.com" };
		fs.writeFileSync(path.join(localContextsDir, `${profile["bad"]}.json`), JSON.stringify(invalid), { mode: 0o600 });
		fs.writeFileSync(path.join(localContextsDir, "active_context"), profile["bad"], { mode: 0o600 });

		const globalCtx = {
			id: profile["fallback"],
			version: 3,
			apiUrl: "https://fb.example.com",
			apiToken: "tok",
			defaultNamespace: "ns",
		};
		fs.writeFileSync(path.join(globalContextsDir, `${profile["fallback"]}.json`), JSON.stringify(globalCtx), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(globalConfigDir, "active_context"), profile["fallback"], { mode: 0o600 });

		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result!.source).toBe("global");
	});
});

describe("ContextResolver.findLocalContextsDir", () => {
	let tmpDir: string;
	const originalEnv = { ...process.env };

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-find-test-"));
	});

	afterEach(() => {
		process.env = { ...originalEnv };
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("returns path when .xcsh/contexts/ exists in cwd", () => {
		const ctxDir = path.join(tmpDir, ".xcsh", "contexts");
		fs.mkdirSync(ctxDir, { recursive: true });
		const resolver = new ContextResolver({ paths: xcshContextPaths });
		expect(resolver.findLocalContextsDir(tmpDir)).toBe(ctxDir);
	});

	it("returns null when no .xcsh/contexts/ exists", () => {
		const resolver = new ContextResolver({ paths: xcshContextPaths });
		expect(resolver.findLocalContextsDir(tmpDir)).toBeNull();
	});
});

describe("ContextResolver.resolve apiUrl normalization", () => {
	let tmpDir: string;
	let projectDir: string;
	let localContextsDir: string;
	const originalEnv = { ...process.env };

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-resolver-norm-"));
		projectDir = path.join(tmpDir, "project");
		localContextsDir = path.join(projectDir, ".xcsh", "contexts");
		fs.mkdirSync(localContextsDir, { recursive: true, mode: 0o700 });
		process.env.XDG_CONFIG_HOME = path.join(tmpDir, "global-config");
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;
	});

	afterEach(() => {
		process.env = { ...originalEnv };
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("strips trailing slashes from the resolved apiUrl (local inline)", async () => {
		const localCtx = {
			id: profile["local-dev"],
			version: 3,
			apiUrl: "https://local.example.com/",
			apiToken: "l-tok",
			defaultNamespace: "local-ns",
		};
		fs.writeFileSync(path.join(localContextsDir, `${profile["local-dev"]}.json`), JSON.stringify(localCtx), {
			mode: 0o600,
		});
		fs.writeFileSync(path.join(localContextsDir, "active_context"), profile["local-dev"], { mode: 0o600 });

		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result!.context.apiUrl).toBe("https://local.example.com");
	});

	it("strips trailing slashes from the resolved apiUrl (env)", async () => {
		process.env.XCSH_API_URL = "https://env.example.com/";
		process.env.XCSH_API_TOKEN = "env-token";
		const resolver = new ContextResolver({ paths: xcshContextPaths });
		const result = await resolver.resolve(projectDir);
		expect(result!.context.apiUrl).toBe("https://env.example.com");
	});
});
