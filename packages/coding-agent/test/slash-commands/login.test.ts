import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthCredentialStore } from "@f5-sales-demo/pi-ai";
import { registerLocales } from "@f5-sales-demo/pi-utils";
import { commands } from "../../src/cli/built-in-commands";
import { builtInHelpPath } from "../../src/cli/built-in-help";
import { flagSpec } from "../../src/cli/flag-spec";
import { getBuiltinSlashCommandDiscoveryCandidates } from "../../src/extensibility/slash-commands";
import { locales } from "../../src/locales/index";
import type { InteractiveModeContext } from "../../src/modes/types";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	completeSubcommands,
	executeBuiltinSlashCommand,
	isBuiltinSlashCommand,
} from "../../src/slash-commands/builtin-registry";

registerLocales(locales);

it("dispatches provider management only through /model", async () => {
	const seen: string[] = [];
	const runtime = {
		ctx: {
			editor: { setText() {} },
			showWarning: () => {},
			handleModelCommand: async (args: string) => {
				seen.push(args);
			},
		} as unknown as InteractiveModeContext,
		handleBackgroundCommand: () => {},
	};
	expect(await executeBuiltinSlashCommand("/model", runtime)).toBe(true);
	expect(await executeBuiltinSlashCommand("/model login openai --device-auth", runtime)).toBe(true);
	expect(seen).toEqual(["", "login openai --device-auth"]);
	expect(isBuiltinSlashCommand("/login")).toBe(true);
	expect(await executeBuiltinSlashCommand("/login openai", runtime)).toBe(true);
	expect(seen).toEqual(["", "login openai --device-auth"]);
	for (const name of ["context", "logout"]) {
		expect(isBuiltinSlashCommand(`/${name}`)).toBe(false);
		expect(await executeBuiltinSlashCommand(`/${name} openai`, runtime)).toBe(false);
		expect(commands.some(command => command.name === name || command.aliases?.includes(name))).toBe(false);
		expect(getBuiltinSlashCommandDiscoveryCandidates().some(command => command.name === name)).toBe(false);
		expect(builtInHelpPath([name])).toBeUndefined();
		expect(flagSpec(name)).toBeUndefined();
	}
});

it("completes model actions, registered families, providers, and provider options", () => {
	const model = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "model")!;
	const values = (text: string) => completeSubcommands(model.subcommands!, text)?.map(item => item.value);
	expect(values("")).toEqual(["list ", "login ", "refresh ", "apply ", "remove "]);
	expect(values("login op")).toEqual(["login openai"]);
	expect(values("login openai --d")).toEqual(["login openai --device-auth"]);
	expect(values("apply google")).toEqual(["apply google-vertex/gemini"]);
	expect(values("remove litellm --c")).toEqual(["remove litellm --confirm"]);
});

it("rejects removed credential entry points before touching the profile", async () => {
	const task = await mkdtemp(join(tmpdir(), "xcsh-retired-provider-commands-"));
	const home = join(task, "profile");
	const dbPath = join(home, "agent.db");
	const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
	const piAi = fileURLToPath(new URL("../../../ai/src/cli.ts", import.meta.url));
	const run = (entry: string, args: string[], stdin?: string) =>
		Bun.spawnSync([process.execPath, entry, ...args], {
			cwd: task,
			env: { HOME: task, PATH: process.env.PATH, PI_CODING_AGENT_DIR: home },
			stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
			stdout: "pipe",
			stderr: "pipe",
		});
	try {
		const rejects = [
			[cli, ["login", "openai"]],
			[cli, ["logout", "openai"]],
			[cli, ["setup", "litellm"]],
			[piAi, ["login", "openai-codex"]],
			[piAi, ["logout", "openai-codex"]],
			[piAi, ["logout", "anthropic"]],
		] as const;
		for (const [entry, args] of rejects) {
			expect(run(entry, [...args]).exitCode).not.toBe(0);
			expect(await Bun.file(dbPath).exists()).toBe(false);
			expect(await Bun.file(join(home, "models.yml")).exists()).toBe(false);
		}
		const store = await AuthCredentialStore.open(dbPath);
		store.saveApiKey("openai-codex", "synthetic-model-credential");
		store.close();
		const original = await readFile(dbPath);
		for (const [entry, args] of rejects) {
			expect(run(entry, [...args]).exitCode).not.toBe(0);
			expect(await readFile(dbPath)).toEqual(original);
		}

		expect(run(cli, ["setup", "--help"]).stdout.toString()).not.toContain("litellm");
		expect(
			run(piAi, ["list"])
				.stdout.toString()
				.trim()
				.split("\n")
				.map(row => row.trim().split(/\s+/)[0]),
		).toEqual(["kagi", "tavily", "parallel"]);
		for (const integration of ["kagi", "tavily", "parallel"]) {
			const login = run(piAi, ["login", integration], "synthetic-search-key\n");
			expect(login.exitCode).toBe(0);
			expect(login.stdout.toString()).not.toContain("synthetic-search-key");
			const status = run(piAi, ["status"]).stdout.toString();
			expect(status).toContain(integration);
			expect(status).not.toContain("openai-codex");
			expect(run(piAi, ["logout", integration]).exitCode).toBe(0);
		}
		const db = new Database(dbPath, { readonly: true });
		try {
			expect(db.query("SELECT provider FROM auth_credentials WHERE disabled_cause IS NULL").values()).toEqual([
				["openai-codex"],
			]);
		} finally {
			db.close();
		}
	} finally {
		await rm(task, { recursive: true, force: true });
	}
}, 30000);

it("rejects obsolete auth schemas at the application entry point without changing database bytes", async () => {
	const task = await mkdtemp(join(tmpdir(), "xcsh-obsolete-auth-cli-"));
	try {
		const file = join(task, "agent.db");
		const db = new Database(file);
		db.exec(
			"CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER); INSERT INTO auth_schema_version VALUES(1, 4)",
		);
		db.close();
		const original = await readFile(file);
		const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
		const result = Bun.spawnSync([process.execPath, cli, "models", "list"], {
			cwd: task,
			env: { HOME: task, PATH: process.env.PATH, PI_CODING_AGENT_DIR: task },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toContain("fresh profile directory");
		expect(await readFile(file)).toEqual(original);
	} finally {
		await rm(task, { recursive: true, force: true });
	}
}, 20000);

it("keeps retired provider commands out of maintained guidance", () => {
	const root = fileURLToPath(new URL("../../../../", import.meta.url));
	const scope = [
		"README.md",
		"docs",
		"scripts",
		"packages/ai/README.md",
		"packages/ai/src",
		"packages/coding-agent/src",
		"packages/coding-agent/scripts",
		":!**/*.generated.ts",
		":!**/CHANGELOG*",
		":!**/evidence/**",
	];
	const provider = /(?:openai(?:-codex)?|litellm|abliteration|google-vertex|claude|chatgpt)\b/.source;
	const slash = new RegExp(`(?:^|[\\s"'\x60(])/(?:logout(?=$|[\\s"'\x60;,.:)\\\\])|login\\s+${provider})`);
	const shell = new RegExp(`\\bxcsh\\s+(?:logout\\b|setup\\s+litellm\\b|login\\s+${provider})`);
	const duplicate = /\bpi-ai\s+(?:login|logout)\s+(?!kagi\b|tavily\b|parallel\b)[a-z][a-z0-9-]*/;
	const result = Bun.spawnSync(["git", "grep", "-InE", "login|logout|setup[[:space:]]+litellm", "--", ...scope], {
		cwd: root,
	});
	expect(result.exitCode === 0 || result.exitCode === 1).toBe(true);
	const history = new Set([
		"packages/coding-agent/scripts/generate-slash-command-parity-ledger.ts:" +
			'"Real-PTY published and pre-fix /login, /login litellm, /logout, /model, and /models open/cancel and keyboard states at 80x24.",',
	]);
	const findings = result.stdout
		.toString()
		.trim()
		.split("\n")
		.filter(Boolean)
		.filter(line => {
			const normalized = line.replace(/:\d+:\s*/, ":");
			const body = normalized.slice(normalized.indexOf(":") + 1);
			return !history.has(normalized) && (slash.test(body) || shell.test(body) || duplicate.test(body));
		});
	expect(findings).toEqual([]);
});
