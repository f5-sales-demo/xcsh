import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerLocales } from "@f5-sales-demo/pi-utils";
import { locales } from "../src/locales/index";

registerLocales(locales);

import { setProjectDir } from "@f5-sales-demo/pi-utils";
import { executeContextOperation } from "../src/services/context-operations";
import { ContextService, type ContextTarget } from "../src/services/xcsh-context";
import { handleContextCommand } from "../src/services/xcsh-context-command";
import { fixtureContextId, writeContextFixture } from "./context-fixture";
import { restoreEnv } from "./helpers/env";

// setProjectDir() below does a process-global chdir(); capture the real CWD once,
// before any test runs, so afterEach can restore it before deleting tmpDir. (#1903)
const ORIGINAL_CWD = process.cwd();

describe("/context list with local contexts", () => {
	let tmpDir: string;
	let output: string[];
	const originalEnv = { ...process.env };

	const ctx = {
		showStatus: (msg: string) => {
			output.push(msg);
		},
		showError: (msg: string) => {
			output.push(`ERROR: ${msg}`);
		},
		editor: {
			setText: (text: string) => {
				output.push(text);
			},
		},
	};

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-cmd-local-"));
		output = [];

		const localContextsDir = path.join(tmpDir, ".xcsh", "contexts");
		const globalConfigDir = path.join(tmpDir, "global-config", "xcsh", "contexts");
		fs.mkdirSync(localContextsDir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(globalConfigDir, { recursive: true, mode: 0o700 });

		process.env.XDG_CONFIG_HOME = path.join(tmpDir, "global-config");
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;

		setProjectDir(tmpDir);
		ContextService._resetForTest();
	});

	afterEach(() => {
		ContextService._resetForTest();
		restoreEnv(originalEnv);
		// Restore CWD before deleting tmpDir: setProjectDir() chdir'd the shared
		// `bun test` process into it; leaving the process in a since-deleted dir
		// breaks every later shell init + subprocess spawn run concurrently. (#1903)
		setProjectDir(ORIGINAL_CWD);
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("lists project links by their own name and applies saved namespace overrides", async () => {
		const localDir = path.join(tmpDir, ".xcsh", "contexts");
		const globalDir = path.join(tmpDir, "global-config", "xcsh", "contexts");
		const profile = {
			name: "demo",
			apiUrl: "https://example.test:12345",
			apiToken: "secret-fixture",
			defaultNamespace: "default",
		};
		const writeLink = (name: string, target: string, overrides?: { defaultNamespace: string }) => {
			const id = fixtureContextId(name);
			fs.writeFileSync(
				path.join(localDir, `${id}.json`),
				JSON.stringify({ id, profileId: fixtureContextId(target), overrides }),
				{ mode: 0o600 },
			);
		};
		writeContextFixture(globalDir, profile);
		writeLink("linked", "demo", { defaultNamespace: "demo-app" });
		writeContextFixture(localDir, { ...profile, name: "demo-local", defaultNamespace: "shared" });
		writeLink("broken", "missing");
		ContextService.init(path.dirname(globalDir));
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		const combined = Bun.stripANSI(output.join("\n"));
		for (const scope of ["example:shared", "example:default", "example:demo-app"]) expect(combined).toContain(scope);
		expect(combined).toContain("https://example.test:12345");
		expect(combined).toContain(`Could not read project profile “${fixtureContextId("broken")}”.`);
		expect(combined).not.toContain("secret-fixture");
	});
});

describe("/context link", () => {
	let tmpDir: string;
	let output: string[];
	const originalEnv = { ...process.env };

	const ctx = {
		showStatus: (msg: string) => {
			output.push(msg);
		},
		showError: (msg: string) => {
			output.push(`ERROR: ${msg}`);
		},
		editor: {
			setText: (text: string) => {
				output.push(text);
			},
		},
	};

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-cmd-link-"));
		output = [];

		const globalConfigDir = path.join(tmpDir, "global-config", "xcsh", "contexts");
		fs.mkdirSync(globalConfigDir, { recursive: true, mode: 0o700 });

		process.env.XDG_CONFIG_HOME = path.join(tmpDir, "global-config");
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;

		setProjectDir(tmpDir);
		ContextService._resetForTest();
	});

	afterEach(() => {
		ContextService._resetForTest();
		restoreEnv(originalEnv);
		// Restore CWD before deleting tmpDir: setProjectDir() chdir'd the shared
		// `bun test` process into it; leaving the process in a since-deleted dir
		// breaks every later shell init + subprocess spawn run concurrently. (#1903)
		setProjectDir(ORIGINAL_CWD);
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("creates a pointer file and sets active_context", async () => {
		// Create a global context to link to
		const globalCtx = {
			name: "prod",
			apiUrl: "https://prod.example.com",
			apiToken: "tok",
			defaultNamespace: "default",
		};
		writeContextFixture(path.join(tmpDir, "global-config", "xcsh", "contexts"), globalCtx);
		const service = ContextService.init(path.join(tmpDir, "global-config", "xcsh"));
		const { target } = (await executeContextOperation(
			service,
			{ action: "link", globalSelector: "prod:default" },
			tmpDir,
		)) as { target: ContextTarget };
		const pointer = JSON.parse(fs.readFileSync(service.targetPath(target, tmpDir), "utf8"));
		expect(pointer).toEqual({ id: target.name, profileId: fixtureContextId("prod") });
		expect(service.readProjectActive(tmpDir)).toBe(target.name);
		expect(target.name).not.toBe(pointer.profileId);
	});

	it("shows error when linking non-existent global context", async () => {
		ContextService.init(path.join(tmpDir, "global-config", "xcsh"));
		await handleContextCommand({ name: "context", args: "link nonexistent", text: "/context link nonexistent" }, ctx);

		const combined = output.join("\n");
		expect(combined).toContain("ERROR:");
	});

	it("shows error when no name provided", async () => {
		ContextService.init(path.join(tmpDir, "global-config", "xcsh"));
		await handleContextCommand({ name: "context", args: "link", text: "/context link" }, ctx);

		const combined = output.join("\n");
		expect(combined).toContain("ERROR:");
	});
});

describe("/context unlink", () => {
	let tmpDir: string;
	let output: string[];
	const originalEnv = { ...process.env };

	const ctx = {
		showStatus: (msg: string) => {
			output.push(msg);
		},
		showError: (msg: string) => {
			output.push(`ERROR: ${msg}`);
		},
		editor: {
			setText: (text: string) => {
				output.push(text);
			},
		},
	};

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-cmd-unlink-"));
		output = [];

		const localContextsDir = path.join(tmpDir, ".xcsh", "contexts");
		const globalConfigDir = path.join(tmpDir, "global-config", "xcsh", "contexts");
		fs.mkdirSync(localContextsDir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(globalConfigDir, { recursive: true, mode: 0o700 });

		process.env.XDG_CONFIG_HOME = path.join(tmpDir, "global-config");
		delete process.env.XCSH_API_URL;
		delete process.env.XCSH_API_TOKEN;

		setProjectDir(tmpDir);
		ContextService._resetForTest();
	});

	afterEach(() => {
		ContextService._resetForTest();
		restoreEnv(originalEnv);
		// Restore CWD before deleting tmpDir: setProjectDir() chdir'd the shared
		// `bun test` process into it; leaving the process in a since-deleted dir
		// breaks every later shell init + subprocess spawn run concurrently. (#1903)
		setProjectDir(ORIGINAL_CWD);
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("removes the pointer file and active_context", async () => {
		// Set up a linked context
		const link = fixtureContextId("link");
		const pointerPath = path.join(tmpDir, ".xcsh", "contexts", `${link}.json`);
		fs.writeFileSync(pointerPath, JSON.stringify({ id: link, profileId: fixtureContextId("prod") }), { mode: 0o600 });
		const activeContextPath = path.join(tmpDir, ".xcsh", "contexts", "active_context");
		fs.writeFileSync(activeContextPath, link);

		ContextService.init(path.join(tmpDir, "global-config", "xcsh"));
		await handleContextCommand({ name: "context", args: "unlink", text: "/context unlink" }, ctx);

		const combined = output.join("\n");
		expect(combined).not.toContain("ERROR:");

		// Verify files were removed
		expect(fs.existsSync(pointerPath)).toBe(false);
		expect(fs.existsSync(activeContextPath)).toBe(false);
	});

	it("shows error when no local active_context exists", async () => {
		ContextService.init(path.join(tmpDir, "global-config", "xcsh"));
		await handleContextCommand({ name: "context", args: "unlink", text: "/context unlink" }, ctx);

		const combined = output.join("\n");
		expect(combined).toContain("ERROR:");
	});
});
