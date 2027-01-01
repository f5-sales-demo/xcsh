import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Snowflake } from "@f5-sales-demo/pi-utils";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { BUILTIN_SLASH_COMMANDS } from "../src/extensibility/slash-commands";
import {
	ContextService,
	contextProfileScope as contextScope,
	contextSelector,
	type XCSHContext,
} from "../src/services/xcsh-context";
import { BUILTIN_SLASH_COMMAND_DEFS } from "../src/slash-commands/builtin-registry";
import { fixtureContextId, writeContextFixture as writeContext, writeDefaultContextFixture } from "./context-fixture";
import {
	TEST_CONTEXT_WITH_ENV as envFixture,
	TEST_CONTEXT as prodFixture,
	TEST_CONTEXT_STAGING as stagingFixture,
	TEST_CONTEXT_INCOMPATIBLE,
} from "./xcsh-test-fixtures";

const TEST_CONTEXT = { ...prodFixture, name: fixtureContextId(prodFixture.name) };
const TEST_CONTEXT_STAGING = { ...stagingFixture, name: fixtureContextId(stagingFixture.name) };
const TEST_CONTEXT_WITH_ENV = { ...envFixture, name: fixtureContextId(envFixture.name) };
const prod = contextScope(TEST_CONTEXT);
const staging = contextScope(TEST_CONTEXT_STAGING);

function writeActiveContext(configDir: string, name: string): void {
	writeDefaultContextFixture(configDir, name);
}

it("registers F5 management only as /login", () => {
	expect(BUILTIN_SLASH_COMMANDS.some(command => command.name === "login")).toBe(true);
	expect(BUILTIN_SLASH_COMMANDS.some(command => command.name === "context")).toBe(false);
	expect(BUILTIN_SLASH_COMMANDS.some(command => command.name === "model")).toBe(true);
});

function getContextSubcommand(name: string) {
	const contextCmd = BUILTIN_SLASH_COMMAND_DEFS.find(c => c.name === "login");
	if (!contextCmd?.subcommands) throw new Error("context command not found in registry");
	const [parent, child] = name.split(" ");
	const top = contextCmd.subcommands.find(s => s.name === parent);
	const sub = child ? top?.subcommands?.find(s => s.name === child) : top;
	if (!sub) throw new Error(`subcommand '${name}' not found under /login`);
	return sub;
}

function getContextTopLevelCompletions(prefix: string) {
	const contextCmd = BUILTIN_SLASH_COMMANDS.find(c => c.name === "login");
	if (!contextCmd?.getArgumentCompletions) throw new Error("context command has no getArgumentCompletions");
	return contextCmd.getArgumentCompletions(prefix);
}

describe("/login activate completion", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		delete process.env.XDG_CONFIG_HOME;

		testDir = path.join(os.tmpdir(), "test-context-completion", Snowflake.next());
		xcshConfigDir = path.join(testDir, "xcsh-config");
		xcshContextsDir = path.join(xcshConfigDir, "login-profiles");
		projectDir = path.join(testDir, "project");
		agentDir = path.join(testDir, "agent");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(path.join(projectDir, ".xcsh"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
	});

	afterEach(() => {
		fs.rmSync(testDir, { recursive: true, force: true });
		ContextService._resetForTest();
		_resetSettingsForTest();
	});

	it("submits exact picker and status commands without accepting their suggestions", () => {
		for (const name of ["activate", "create", "status"]) {
			const items = getContextTopLevelCompletions(name);
			expect(items?.[0]).toMatchObject({ label: name, unselectedEnter: "submit-typed" });
		}
		expect(getContextTopLevelCompletions("act")?.[0]).not.toHaveProperty("unselectedEnter");
	});

	it("returns saved profile names without full API URLs", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_STAGING);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const items = getContextTopLevelCompletions("activate ");
		expect(items).not.toBeNull();
		expect(items!.map(i => i.label).sort()).toEqual([prod, staging].sort());
		const item = items!.find(i => i.label === prod);
		expect(items?.some(entry => entry.description?.includes("https://"))).toBe(false);
		expect(item?.value).toBe(`activate ${prod}`);
		expect(item?.unselectedEnter).toBe("submit-typed");
		const exact = getContextTopLevelCompletions(`activate ${prod}@`);
		expect(exact?.map(entry => entry.value)).toEqual([`activate ${contextSelector(TEST_CONTEXT)}`]);
	});

	it("labels same-name completions with their IDs and short endpoint hints", () => {
		writeContext(xcshContextsDir, { ...TEST_CONTEXT, apiUrl: "https://duplicate.example.test:8443" });
		writeContext(xcshContextsDir, { ...TEST_CONTEXT_STAGING, apiUrl: "https://duplicate.staging.volterra.us" });
		ContextService.init(xcshConfigDir);
		const items = getContextTopLevelCompletions("activate duplicate");
		expect(Object.fromEntries(items?.map(item => [item.label, item.description]) ?? [])).toEqual({
			[`duplicate · ${TEST_CONTEXT.name.slice(0, 8)}`]: "duplicate.example.test:8443",
			[`duplicate · ${TEST_CONTEXT_STAGING.name.slice(0, 8)}`]: "Staging",
		});
	});

	it("filters case-insensitively by prefix", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_STAGING);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const items = getContextTopLevelCompletions("activate TEST-TENANT");
		expect(items?.map(i => i.label)).toEqual([prod]);
	});

	it("incompatible profiles are excluded from activation completion", async () => {
		writeContext(xcshContextsDir, { ...TEST_CONTEXT_INCOMPATIBLE, version: 30 });
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const items = getContextTopLevelCompletions("activate ");
		expect(items).toBeNull();
	});

	it("returns null when no context name matches", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		expect(getContextTopLevelCompletions("activate zz")).toBeNull();
	});

	it("returns null when ContextService is not initialized (no throw)", () => {
		// Do NOT call ContextService.init. tryGetContextService will see .instance throw.
		expect(() => getContextTopLevelCompletions("activate ")).not.toThrow();
		expect(getContextTopLevelCompletions("activate ")).toBeNull();
	});
});

describe("/login env unset completion", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		delete process.env.XDG_CONFIG_HOME;

		testDir = path.join(os.tmpdir(), "test-context-completion-unset", Snowflake.next());
		xcshConfigDir = path.join(testDir, "xcsh-config");
		xcshContextsDir = path.join(xcshConfigDir, "login-profiles");
		projectDir = path.join(testDir, "project");
		agentDir = path.join(testDir, "agent");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(path.join(projectDir, ".xcsh"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
	});

	afterEach(() => {
		fs.rmSync(testDir, { recursive: true, force: true });
		ContextService._resetForTest();
		_resetSettingsForTest();
	});

	async function setupWithEnvContext() {
		writeContext(xcshContextsDir, TEST_CONTEXT_WITH_ENV);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT_WITH_ENV.name);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();
		return service;
	}

	it("returns null when there is no active context", () => {
		ContextService.init(xcshConfigDir); // no activateSavedSelection()
		const unset = getContextSubcommand("env unset");
		expect(unset.getArgumentCompletions!("")).toBeNull();
	});

	it("returns all env keys sorted when prefix is empty", async () => {
		await setupWithEnvContext();
		const unset = getContextSubcommand("env unset");
		const items = unset.getArgumentCompletions!("");
		expect(items).not.toBeNull();
		const keys = [...Object.keys(TEST_CONTEXT_WITH_ENV.env)].sort();
		expect(items!.map(i => i.label)).toEqual(keys);
	});

	it("filters case-insensitively by prefix on the last word", async () => {
		await setupWithEnvContext();
		const unset = getContextSubcommand("env unset");
		const items = unset.getArgumentCompletions!("xcsh_em");
		expect(items?.map(i => i.label)).toEqual(["XCSH_EMAIL"]);
	});

	it("excludes already-typed keys from the dropdown (multi-key flow)", async () => {
		await setupWithEnvContext();
		const unset = getContextSubcommand("env unset");
		const items = unset.getArgumentCompletions!("XCSH_EMAIL ");
		const labels = items?.map(i => i.label) ?? [];
		expect(labels).not.toContain("XCSH_EMAIL");
		expect(labels.length).toBe(Object.keys(TEST_CONTEXT_WITH_ENV.env).length - 1);
	});

	it("mixed-case already-typed keys still excluded from the dropdown (case-insensitive dedup)", async () => {
		await setupWithEnvContext();
		const unset = getContextSubcommand("env unset");
		// User typed a key in lowercase before hitting tab — the dedup must still
		// recognise it against the uppercase keys returned by getActiveEnvKeys().
		const items = unset.getArgumentCompletions!("xcsh_email ");
		const labels = items?.map(i => i.label) ?? [];
		expect(labels).not.toContain("XCSH_EMAIL");
	});

	it("value for multi-key mode preserves head so infra prepending produces the correct full argument", async () => {
		await setupWithEnvContext();
		const unset = getContextSubcommand("env unset");
		const items = unset.getArgumentCompletions!("XCSH_EMAIL XCSH_USER");
		const pick = items?.find(i => i.label === "XCSH_USERNAME");
		expect(pick).toBeDefined();
		// Provider-scoped value: "XCSH_EMAIL XCSH_USERNAME ". Infra layer prepends "unset ".
		expect(pick!.value).toBe("XCSH_EMAIL XCSH_USERNAME ");
	});

	it("normalizes mixed-case already-typed tokens to canonical env-key case", async () => {
		await setupWithEnvContext();
		const unset = getContextSubcommand("env unset");
		// User typed XCSH_EMAIL in lowercase. unsetEnvVars matches case-sensitively
		// (`key in env`), so a lowercase token would silently be skipped. The provider
		// must rewrite the head to the canonical case before infra prepends.
		const items = unset.getArgumentCompletions!("xcsh_email XCSH_USER");
		const pick = items?.find(i => i.label === "XCSH_USERNAME");
		expect(pick).toBeDefined();
		expect(pick!.value).toBe("XCSH_EMAIL XCSH_USERNAME ");
	});

	it("unknown already-typed tokens are preserved as-typed (user mistyped, handler reports no-op)", async () => {
		await setupWithEnvContext();
		const unset = getContextSubcommand("env unset");
		// NOPE_KEY isn't in the active context's env. The provider has nothing to
		// normalize it to, so it leaves the token exactly as the user typed. The
		// handler will report "No matching variables found" rather than silently
		// replacing the typo with a real key.
		const items = unset.getArgumentCompletions!("NOPE_KEY XCSH_LB");
		const pick = items?.find(i => i.label === "XCSH_LB_NAME");
		expect(pick).toBeDefined();
		expect(pick!.value).toBe("NOPE_KEY XCSH_LB_NAME ");
	});

	it("returns null when every known env key has been typed already", async () => {
		await setupWithEnvContext();
		const unset = getContextSubcommand("env unset");
		const allKeys = Object.keys(TEST_CONTEXT_WITH_ENV.env).join(" ");
		expect(unset.getArgumentCompletions!(`${allKeys} `)).toBeNull();
	});

	it("returns null when ContextService is not initialized (no throw)", () => {
		// Do NOT call ContextService.init. tryGetContextService sees .instance throw.
		const unset = getContextSubcommand("env unset");
		expect(() => unset.getArgumentCompletions!("")).not.toThrow();
		expect(unset.getArgumentCompletions!("")).toBeNull();
	});

	it("ambiguous lowercase token (maps to multiple case-distinct keys) is preserved as-typed", async () => {
		// Context has Foo AND FOO. User types lowercase `foo` — which variant
		// did they mean? Neither is a safe auto-pick. Provider must leave the
		// token as-typed so the handler's case-sensitive match fails cleanly
		// instead of silently removing whichever one appeared first in the
		// sorted key list.
		const caseDistinctContext: XCSHContext = {
			name: "ambig",
			apiUrl: TEST_CONTEXT.apiUrl,
			apiToken: TEST_CONTEXT.apiToken,
			defaultNamespace: TEST_CONTEXT.defaultNamespace,
			env: { Foo: "x", FOO: "y" },
		};
		writeContext(xcshContextsDir, caseDistinctContext);
		writeActiveContext(xcshConfigDir, fixtureContextId(caseDistinctContext.name));
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const unset = getContextSubcommand("env unset");
		const items = unset.getArgumentCompletions!("foo B");
		// No second key starts with B in this tiny fixture, so no dropdown —
		// but the important check is that if it were to produce items, the
		// head would carry lowercase `foo` verbatim. Force a match by seeding
		// a Bar-like key:
		const withBar: XCSHContext = {
			...caseDistinctContext,
			name: "ambig2",
			env: { ...caseDistinctContext.env, Bar: "z" },
		};
		writeContext(xcshContextsDir, withBar);
		await service.activate({ name: fixtureContextId(withBar.name) });

		const items2 = unset.getArgumentCompletions!("foo B");
		const pick = items2?.find(i => i.label === "Bar");
		expect(pick).toBeDefined();
		// Ambiguous `foo` preserved as-typed (not normalized to Foo or FOO).
		expect(pick!.value).toBe("foo Bar ");
		// Both Foo and FOO should also remain offered when the tail matches them
		// (they're not deduped because `foo` didn't bind to a canonical).
		expect(items).toBeNull(); // sanity: no B-prefixed key in first fixture
	});

	it("preserves case-distinct env keys — exact-case typed token keeps the other variant targetable", async () => {
		// Hypothetical context with two keys that differ only by case. unsetEnvVars
		// treats them as separate entries (`Foo in env` vs `FOO in env`). The
		// completion must NOT: (a) rewrite the user's token to the wrong case, or
		// (b) hide the other variant from the dropdown.
		const caseDistinctContext: XCSHContext = {
			name: "case-distinct",
			apiUrl: TEST_CONTEXT.apiUrl,
			apiToken: TEST_CONTEXT.apiToken,
			defaultNamespace: TEST_CONTEXT.defaultNamespace,
			env: { Foo: "x", FOO: "y" },
		};
		writeContext(xcshContextsDir, caseDistinctContext);
		writeActiveContext(xcshConfigDir, fixtureContextId(caseDistinctContext.name));
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const unset = getContextSubcommand("env unset");
		// User typed exact-case Foo. Head must preserve it verbatim, FOO must
		// remain available in the dropdown.
		const items = unset.getArgumentCompletions!("Foo F");
		const labels = items?.map(i => i.label) ?? [];
		expect(labels).toContain("FOO");
		expect(labels).not.toContain("Foo");
		const pickFOO = items?.find(i => i.label === "FOO");
		expect(pickFOO?.value).toBe("Foo FOO ");
	});
});

describe("/login validate completion", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		delete process.env.XDG_CONFIG_HOME;

		testDir = path.join(os.tmpdir(), "test-context-completion-validate", Snowflake.next());
		xcshConfigDir = path.join(testDir, "xcsh-config");
		xcshContextsDir = path.join(xcshConfigDir, "login-profiles");
		projectDir = path.join(testDir, "project");
		agentDir = path.join(testDir, "agent");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(path.join(projectDir, ".xcsh"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
	});

	afterEach(() => {
		fs.rmSync(testDir, { recursive: true, force: true });
		ContextService._resetForTest();
		_resetSettingsForTest();
	});

	it("returns saved profile names without full API URLs", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_STAGING);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const items = getContextTopLevelCompletions("validate ");
		expect(items).not.toBeNull();
		expect(items!.map(i => i.label).sort()).toEqual([prod, staging].sort());
	});

	it("filters case-insensitively by prefix", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_STAGING);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const items = getContextTopLevelCompletions("validate TEST-TENANT");
		expect(items?.map(i => i.label)).toEqual([prod]);
	});

	it("returns null when ContextService is not initialized", () => {
		expect(() => getContextTopLevelCompletions("validate ")).not.toThrow();
		expect(getContextTopLevelCompletions("validate ")).toBeNull();
	});
});

describe("/login export completion", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		delete process.env.XDG_CONFIG_HOME;

		testDir = path.join(os.tmpdir(), "test-context-completion-export", Snowflake.next());
		xcshConfigDir = path.join(testDir, "xcsh-config");
		xcshContextsDir = path.join(xcshConfigDir, "login-profiles");
		projectDir = path.join(testDir, "project");
		agentDir = path.join(testDir, "agent");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(path.join(projectDir, ".xcsh"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
	});

	afterEach(() => {
		fs.rmSync(testDir, { recursive: true, force: true });
		ContextService._resetForTest();
		_resetSettingsForTest();
	});

	it("offers context names plus --include-token on an empty prefix", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_STAGING);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const exportCmd = getContextSubcommand("export");
		const items = exportCmd.getArgumentCompletions!("");
		expect(items).not.toBeNull();
		const labels = items!.map(i => i.label);
		expect(labels).toContain(prod);
		expect(labels).toContain(staging);
		expect(labels).toContain("--include-token");
	});

	it("offers only --include-token once a positional name is typed", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const exportCmd = getContextSubcommand("export");
		const items = exportCmd.getArgumentCompletions!("production ");
		expect(items).not.toBeNull();
		expect(items!.map(i => i.label)).toEqual(["--include-token"]);
	});

	it("preserves the positional in the --include-token completion value", async () => {
		// Regression: getArgumentCompletions.value replaces the whole argument
		// tail. If value is bare "--include-token", accepting the completion
		// after "/login export production " rewrites the line to
		// "/login export --include-token" — dropping "production" and turning
		// a single-context export into an all-context export with unmasked
		// tokens. Value must include the typed positional as a prefix, matching
		// the contract in SubcommandDef.getArgumentCompletions.
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const exportCmd = getContextSubcommand("export");
		const items = exportCmd.getArgumentCompletions!("production ");
		expect(items).not.toBeNull();
		const flagItem = items!.find(i => i.label === "--include-token");
		expect(flagItem?.value).toBe("production --include-token");
	});

	it("preserves prefix flag when typing the positional after --include-token", async () => {
		// Mirror case: user typed "--include-token " first, then a partial name
		// like "prod". Context-name completions must preserve the flag.
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const exportCmd = getContextSubcommand("export");
		const items = exportCmd.getArgumentCompletions!("--include-token test-tenant");
		const nameItem = items?.find(i => i.label === prod);
		expect(nameItem?.value).toBe(`--include-token ${prod}`);
	});

	it("still offers --include-token when the flag prefix is ambiguous", async () => {
		// With the leading-dash guard removed, typing `--in` could match both
		// a hypothetical context and the --include-token flag. Both branches
		// filter by prefix independently — ensure the flag suggestion still
		// appears when the typed prefix matches it.
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const exportCmd = getContextSubcommand("export");
		const items = exportCmd.getArgumentCompletions!("--in");
		expect(items).not.toBeNull();
		expect(items!.map(i => i.label)).toContain("--include-token");
	});

	it("returns null when --include-token is already present", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const exportCmd = getContextSubcommand("export");
		expect(exportCmd.getArgumentCompletions!("production --include-token ")).toBeNull();
	});
});

describe("/login mixed completions", () => {
	let testDir: string;
	let xcshConfigDir: string;
	let xcshContextsDir: string;
	let projectDir: string;
	let agentDir: string;

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		delete process.env.XDG_CONFIG_HOME;

		testDir = path.join(os.tmpdir(), "test-context-mixed-completion", Snowflake.next());
		xcshConfigDir = path.join(testDir, "xcsh-config");
		xcshContextsDir = path.join(xcshConfigDir, "login-profiles");
		projectDir = path.join(testDir, "project");
		agentDir = path.join(testDir, "agent");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(path.join(projectDir, ".xcsh"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		await Settings.init({ cwd: projectDir, agentDir, inMemory: true });
	});

	afterEach(() => {
		fs.rmSync(testDir, { recursive: true, force: true });
		ContextService._resetForTest();
		_resetSettingsForTest();
	});

	it("keeps two connections to the same API origin selectable by their IDs", () => {
		const first = { ...TEST_CONTEXT, delegatedAccess: true as const };
		const second = { ...TEST_CONTEXT, name: fixtureContextId("separate-key"), apiToken: "other-fixture-key" };
		writeContext(xcshContextsDir, first);
		writeContext(xcshContextsDir, second);
		const service = ContextService.init(xcshConfigDir);
		const items = getContextTopLevelCompletions(`activate ${prod}`)!;
		expect(items.map(item => item.label).sort()).toEqual(
			[first, second].map(profile => `${prod} · ${profile.name.slice(0, 8)}`).sort(),
		);
		expect(items.map(item => item.value).sort()).toEqual(
			[first, second].map(context => `activate ${contextSelector(context)}`).sort(),
		);
		expect(() => service.selectTarget(prod)).toThrow("Ambiguous");
		for (const context of [first, second]) {
			expect(service.selectTarget(contextSelector(context))).toEqual({
				name: context.name,
			});
		}
	});
	it("offers the previous context only under activate", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_STAGING);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();
		await service.activate(staging);

		expect(getContextTopLevelCompletions("-")).toBeNull();
		const items = getContextTopLevelCompletions("activate -");
		expect(items?.map(item => item.value)).toEqual(["activate -"]);
	});

	it("omits dash-previous when no previous context exists", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeActiveContext(xcshConfigDir, TEST_CONTEXT.name);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		expect(getContextTopLevelCompletions("activate -")).toBeNull();
		expect(getContextTopLevelCompletions("")?.map(item => item.label)).toContain("list");
	});

	it("offers canonical subcommands and nested environment actions", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_STAGING);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const items = getContextTopLevelCompletions("s");
		expect(items).not.toBeNull();
		const labels = items!.map(i => i.label);
		expect(labels).not.toContain(staging);
		expect(labels).toContain("show");
		expect(labels).toContain("status");
		expect(labels).not.toContain("set");
		expect(getContextTopLevelCompletions("env ")?.map(item => item.label)).toEqual(["list", "set", "unset"]);
		expect(labels).not.toContain(prod);
		expect(labels).not.toContain("list");
	});

	it("delegates to subcommand completion when space is present", async () => {
		writeContext(xcshContextsDir, TEST_CONTEXT);
		writeContext(xcshContextsDir, TEST_CONTEXT_STAGING);
		const service = ContextService.init(xcshConfigDir);
		await service.listContexts();
		await service.activateSavedSelection();

		const items = getContextTopLevelCompletions("activate ");
		expect(items).not.toBeNull();
		const labels = items!.map(i => i.label);
		expect(labels).toContain(prod);
		expect(labels).toContain(staging);
		expect(labels).not.toContain("list");
	});
});
