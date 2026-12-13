import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerLocales } from "@f5-sales-demo/pi-utils";
import { locales } from "../src/locales/index";

registerLocales(locales);

import { setProjectDir } from "@f5-sales-demo/pi-utils";
import { ContextService } from "../src/services/xcsh-context";
import { handleContextCommand } from "../src/services/xcsh-context-command";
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
		const profile = { name: "demo", apiUrl: "https://example.test:12345", apiToken: "secret-fixture" };
		const write = (dir: string, name: string, data: unknown) =>
			fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data), { mode: 0o600 });
		write(globalDir, "demo", profile);
		write(localDir, "linked", { context: "demo", overrides: { defaultNamespace: "project-default" } });
		write(localDir, "demo", { ...profile, defaultNamespace: "other" });
		write(localDir, "broken", { context: "missing" });

		ContextService.init(path.dirname(globalDir));
		await handleContextCommand({ name: "context", args: "list", text: "/context list" }, ctx);

		const combined = Bun.stripANSI(output.join("\n"));
		expect(combined).toMatch(/demo \(Project\) +[│|] +https:\/\/example\.test:12345 +[│|] +other/);
		expect(combined).toMatch(/demo \(Global\) +[│|] +https:\/\/example\.test:12345 +[│|] +default/);
		expect(combined).toMatch(/linked +[│|] +https:\/\/example\.test:12345 +[│|] +project-default/);
		expect(combined).toContain("Could not read project profile “broken”.");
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
		fs.writeFileSync(path.join(tmpDir, "global-config", "xcsh", "contexts", "prod.json"), JSON.stringify(globalCtx), {
			mode: 0o600,
		});

		ContextService.init(path.join(tmpDir, "global-config", "xcsh"));
		await handleContextCommand({ name: "context", args: "link prod", text: "/context link prod" }, ctx);

		const combined = output.join("\n");
		expect(combined).toContain("prod");

		// Verify pointer file was written
		const pointerPath = path.join(tmpDir, ".xcsh", "contexts", "prod.json");
		expect(fs.existsSync(pointerPath)).toBe(true);
		const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf-8"));
		expect(pointer.context).toBe("prod");

		// Verify active_context was set
		const activeContextPath = path.join(tmpDir, ".xcsh", "contexts", "active_context");
		expect(fs.existsSync(activeContextPath)).toBe(true);
		expect(fs.readFileSync(activeContextPath, "utf-8").trim()).toBe("prod");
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
		const pointerPath = path.join(tmpDir, ".xcsh", "contexts", "prod.json");
		fs.writeFileSync(pointerPath, JSON.stringify({ context: "prod" }), { mode: 0o600 });
		const activeContextPath = path.join(tmpDir, ".xcsh", "contexts", "active_context");
		fs.writeFileSync(activeContextPath, "prod");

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
