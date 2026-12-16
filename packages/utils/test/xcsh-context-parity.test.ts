// packages/utils/test/xcsh-context-parity.test.ts
//
// The host-agnostic resolver uses these fixtures for the saved ID schema.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { xcshContextPaths } from "../src/xcsh-context-paths";
import { ContextResolver, newContextId } from "../src/xcsh-context-resolver";

const profile = {
	"global-prod": newContextId(),
	"local-dev": newContextId(),
	"prod-tenant": newContextId(),
	staging: newContextId(),
	fallback: newContextId(),
	broken: newContextId(),
	"global-only": newContextId(),
	local: newContextId(),
	nonexistent: newContextId(),
	"does-not-exist": newContextId(),
	bad: newContextId(),
	prod: newContextId(),
	dev: newContextId(),
	partial: newContextId(),
	auth: newContextId(),
};

export interface ParityFixture {
	name: string;
	env?: Record<string, string>;
	/** Files under <project>/.xcsh/contexts/ (name → contents). */
	local?: Record<string, string>;
	localActive?: string;
	/** Files under <global>/contexts/ (name → contents). */
	global?: Record<string, string>;
	globalActive?: string;
	expect: null | {
		source: "env" | "local" | "global";
		name?: string;
		apiUrl?: string;
		defaultNamespace?: string;
		env?: Record<string, string>;
	};
}

// The shared, host-agnostic expectations.
export const PARITY_FIXTURES: ParityFixture[] = [
	{
		name: "saved local context wins conflicting inherited endpoint",
		env: {
			XCSH_API_URL: "https://env.example.com/web/home?iss=x#f",
			XCSH_API_TOKEN: "env-tok",
			XCSH_NAMESPACE: "ns",
		},
		local: {
			[`${profile["dev"]}.json`]: JSON.stringify({
				id: profile["dev"],
				version: 3,
				apiUrl: "https://l.example.com",
				apiToken: "t",
				defaultNamespace: "d",
			}),
		},
		localActive: profile["dev"],
		expect: { source: "local", apiUrl: "https://l.example.com", defaultNamespace: "d" },
	},
	{
		name: "local inline over global; apiUrl reduced to origin",
		local: {
			[`${profile["dev"]}.json`]: JSON.stringify({
				id: profile["dev"],
				version: 3,
				apiUrl: "https://local.example.com/api/",
				apiToken: "l",
				defaultNamespace: "local-ns",
			}),
		},
		localActive: profile["dev"],
		global: {
			[`${profile["prod"]}.json`]: JSON.stringify({
				id: profile["prod"],
				version: 3,
				apiUrl: "https://global.example.com",
				apiToken: "g",
				defaultNamespace: "g-ns",
			}),
		},
		globalActive: profile["prod"],
		expect: {
			source: "local",
			name: profile["dev"],
			apiUrl: "https://local.example.com",
			defaultNamespace: "local-ns",
		},
	},
	{
		name: "local pointer resolves through to global with merged overrides",
		global: {
			[`${profile["prod"]}.json`]: JSON.stringify({
				id: profile["prod"],
				version: 3,
				apiUrl: "https://prod.example.com",
				apiToken: "p",
				defaultNamespace: "system",
				env: { GLOBAL: "g" },
			}),
		},
		local: {
			[`${profile["staging"]}.json`]: JSON.stringify({
				id: profile.staging,
				profileId: profile.prod,
				overrides: { defaultNamespace: "my-ns", env: { LOCAL: "l" } },
			}),
		},
		localActive: profile["staging"],
		expect: {
			source: "local",
			apiUrl: "https://prod.example.com",
			defaultNamespace: "my-ns",
			env: { GLOBAL: "g", LOCAL: "l" },
		},
	},
	{
		name: "pointer to a missing global yields no context",
		local: {
			[`${profile["broken"]}.json`]: JSON.stringify({ id: profile.broken, profileId: profile["does-not-exist"] }),
		},
		localActive: profile["broken"],
		expect: null,
	},
	{
		name: "file with both context and apiUrl is rejected; falls through to global",
		local: {
			[`${profile["bad"]}.json`]: JSON.stringify({
				id: profile.bad,
				profileId: profile.prod,
				apiUrl: "https://x.example.com",
			}),
		},
		localActive: profile["bad"],
		global: {
			[`${profile["fallback"]}.json`]: JSON.stringify({
				id: profile["fallback"],
				version: 3,
				apiUrl: "https://fb.example.com",
				apiToken: "f",
				defaultNamespace: "fb",
			}),
		},
		globalActive: profile["fallback"],
		expect: { source: "global", name: profile["fallback"], apiUrl: "https://fb.example.com" },
	},
	{
		name: "unconverted active-context name is rejected; falls through to global",
		local: {
			"list.json": JSON.stringify({
				name: "list",
				apiUrl: "https://x.example.com",
				apiToken: "t",
				defaultNamespace: "d",
			}),
		},
		localActive: "list",
		global: {
			[`${profile["fallback"]}.json`]: JSON.stringify({
				id: profile["fallback"],
				version: 3,
				apiUrl: "https://fb.example.com",
				apiToken: "f",
				defaultNamespace: "fb",
			}),
		},
		globalActive: profile["fallback"],
		expect: { source: "global", name: profile["fallback"] },
	},
	{
		name: "inline context missing a required field is rejected",
		local: {
			[`${profile["partial"]}.json`]: JSON.stringify({
				id: profile["partial"],
				version: 3,
				apiUrl: "https://x.example.com",
			}),
		},
		localActive: profile["partial"],
		expect: null,
	},
	{
		// Auth credentials (XCSH_USERNAME / XCSH_CONSOLE_PASSWORD) and other generic
		// vars live in the context's `env` map; resolution must preserve them
		// byte-identically in both hosts. (Auto-marking these sensitive is host-level,
		// not resolver-level, so it is asserted in host unit tests, not here.)
		name: "auth + generic env keys survive resolution unchanged",
		local: {
			[`${profile["auth"]}.json`]: JSON.stringify({
				id: profile["auth"],
				version: 3,
				apiUrl: "https://auth.example.com",
				apiToken: "t",
				defaultNamespace: "d",
				env: {
					XCSH_USERNAME: "console-user@example.com",
					XCSH_CONSOLE_PASSWORD: "s3cr3t-console-pass",
					XCSH_EMAIL: "user@example.com",
				},
			}),
		},
		localActive: profile["auth"],
		expect: {
			source: "local",
			name: profile.auth,
			apiUrl: "https://auth.example.com",
			env: {
				XCSH_USERNAME: "console-user@example.com",
				XCSH_CONSOLE_PASSWORD: "s3cr3t-console-pass",
				XCSH_EMAIL: "user@example.com",
			},
		},
	},
];

describe("context resolution parity (xcsh host)", () => {
	let tmpDir: string;
	let projectDir: string;
	const originalEnv = { ...process.env };

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-parity-"));
		projectDir = path.join(tmpDir, "project");
		fs.mkdirSync(path.join(projectDir, ".xcsh", "contexts"), { recursive: true, mode: 0o700 });
		fs.mkdirSync(path.join(tmpDir, "global-config", "xcsh", "contexts"), { recursive: true, mode: 0o700 });
		process.env.XDG_CONFIG_HOME = path.join(tmpDir, "global-config");
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;
		delete process.env.XCSH_NAMESPACE;
	});

	afterEach(() => {
		process.env = { ...originalEnv };
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	for (const fx of PARITY_FIXTURES) {
		it(fx.name, async () => {
			const localCtxDir = path.join(projectDir, ".xcsh", "contexts");
			const globalCtxDir = path.join(tmpDir, "global-config", "xcsh", "contexts");
			for (const [file, body] of Object.entries(fx.local ?? {})) {
				fs.writeFileSync(path.join(localCtxDir, file), body, { mode: 0o600 });
			}
			if (fx.localActive)
				fs.writeFileSync(path.join(localCtxDir, "active_context"), fx.localActive, { mode: 0o600 });
			for (const [file, body] of Object.entries(fx.global ?? {})) {
				fs.writeFileSync(path.join(globalCtxDir, file), body, { mode: 0o600 });
			}
			if (fx.globalActive) {
				fs.writeFileSync(path.join(tmpDir, "global-config", "xcsh", "active_context"), fx.globalActive, {
					mode: 0o600,
				});
			}
			for (const [k, v] of Object.entries(fx.env ?? {})) process.env[k] = v;

			const resolver = new ContextResolver({ paths: xcshContextPaths });
			const result = await resolver.resolve(projectDir);

			if (fx.expect === null) {
				expect(result).toBeNull();
				return;
			}
			expect(result).not.toBeNull();
			expect(result?.source).toBe(fx.expect.source);
			if (fx.expect.name !== undefined) expect(result?.context.name).toBe(fx.expect.name);
			if (fx.expect.apiUrl !== undefined) expect(result?.context.apiUrl).toBe(fx.expect.apiUrl);
			if (fx.expect.defaultNamespace !== undefined) {
				expect(result?.context.defaultNamespace).toBe(fx.expect.defaultNamespace);
			}
			if (fx.expect.env !== undefined) expect(result?.context.env).toEqual(fx.expect.env);
		});
	}
});
