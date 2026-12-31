import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Snowflake } from "@f5-sales-demo/pi-utils";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { createAgentSessionFixture as createAgentSession } from "../src/sdk";
import { createTenantSessionBinding } from "../src/services/tenant-session-binding";
import { ContextService } from "../src/services/xcsh-context";
import { SessionManager } from "../src/session/session-manager";
import { fixtureContextId, saveContextFixture, writeDefaultContextFixture } from "./context-fixture";

describe("createAgentSession context tracking", () => {
	const tempDirs: string[] = [];
	let configDir: string;
	let cwd: string;
	let agentDir: string;
	let settings: Settings;

	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(async () => {
		_resetSettingsForTest();
		ContextService._resetForTest();

		// Save and clear XCSH_* env vars (prevent container env leakage from affecting
		// ContextService.activate or context status derivation).
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) {
				savedEnv[key] = process.env[key];
				delete process.env[key];
			}
		}

		const testDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-context-${Snowflake.next()}-`));
		tempDirs.push(testDir);
		configDir = path.join(testDir, "xcsh-config");
		cwd = path.join(testDir, "project");
		agentDir = path.join(testDir, "agent");
		fs.mkdirSync(configDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });

		// Settings.init populates the global singleton used by ContextService.activate.
		settings = await Settings.init({ cwd, agentDir, inMemory: true });

		ContextService.init(configDir);
	});

	it("keeps a saved default out of discovery until it is applied", async () => {
		const service = ContextService.instance;
		const profile = fixtureContextId("saved-only");
		await saveContextFixture(service, {
			name: "saved-only",
			apiUrl: "https://saved-only.example.invalid",
			apiToken: "synthetic-token",
			defaultNamespace: "default",
		});
		writeDefaultContextFixture(configDir, profile);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: service,
			useDefaultContext: false,
			disableExtensionDiscovery: true,
			enableLsp: false,
			toolNames: ["xcsh_api", "xcsh_console", "xcsh_docs", "read"],
			sessionManager: SessionManager.inMemory(cwd),
		});
		try {
			expect(service.getStatus().activeContextName).toBeNull();
			expect(session.getRegisteredToolNames()).toContain("xcsh_api");
			expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["xcsh_console", "xcsh_docs", "read"]));
			expect(session.getActiveToolNames()).not.toContain("xcsh_api");
			expect(session.getDiscoverableTools().map(tool => tool.name)).not.toContain("xcsh_api");
			expect(await session.activateDiscoveredTools(["xcsh_api"])).toEqual([]);
		} finally {
			await session.dispose();
		}
	});

	it("keeps different explicitly selected profiles and namespaces in concurrent embedded sessions", async () => {
		const xdg = path.dirname(configDir);
		const inheritedXdg = process.env.XDG_CONFIG_HOME;
		process.env.XDG_CONFIG_HOME = xdg;
		const store = ContextService.forSettings(Settings.isolated(), path.join(xdg, "xcsh"));
		const fetch = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ items: [] }));
		const sessions: Awaited<ReturnType<typeof createAgentSession>>["session"][] = [];
		try {
			await Promise.all(
				["one", "two"].map(name =>
					saveContextFixture(store, {
						name,
						apiUrl: `https://${name}.example.invalid`,
						apiToken: `synthetic-${name}`,
						defaultNamespace: "default",
					}),
				),
			);
			await Promise.all(
				["one", "two"].map(async name => {
					const { session } = await createAgentSession({
						cwd,
						agentDir,
						settings: Settings.isolated(),
						contextName: name,
						disableExtensionDiscovery: true,
						enableLsp: false,
						sessionManager: SessionManager.inMemory(cwd),
					});
					sessions.push(session);
					session.contextService!.setNamespace(`ns-${name}`);
				}),
			);
			for (const session of sessions) {
				const status = session.contextService!.getStatus();
				const tenant = status.activeContextTenant;
				expect(tenant === "one" || tenant === "two").toBe(true);
				expect(status.activeContextNamespace).toBe(`ns-${tenant}`);
				expect(session.settings.get("bash.environment")).toMatchObject({
					XCSH_API_TOKEN: `synthetic-${tenant}`,
					XCSH_NAMESPACE: `ns-${tenant}`,
				});
			}
			expect(ContextService.instance.getStatus().activeContextName).toBeNull();
		} finally {
			await Promise.all(sessions.map(session => session.dispose()));
			fetch.mockRestore();
			if (inheritedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = inheritedXdg;
		}
	});

	it("namespace-only notices preserve cached authentication without starting validation", async () => {
		await saveContextFixture(ContextService.instance, {
			name: "fixture-a",
			apiUrl: "https://fixture-a.example.invalid",
			apiToken: "synthetic-token",
			defaultNamespace: "ns-old",
		});
		const validate = spyOn(ContextService.instance, "validateToken").mockResolvedValue({ status: "auth_error" });
		const originalFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			async () => new Response(JSON.stringify({ items: [] }), { headers: { "Content-Type": "application/json" } }),
			{
				preconnect() {
					/* The synthetic transport never opens a socket. */
				},
			},
		);
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			await ContextService.instance.activate({ name: fixtureContextId("fixture-a") });
			({ session } = await createAgentSession({
				cwd,
				agentDir,
				settings,
				contextService: ContextService.instance,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
			}));
			const before = validate.mock.calls.length;
			const authStatus = ContextService.instance.getStatus().authStatus;
			ContextService.instance.setNamespace("default");
			await Bun.sleep(20);
			expect(validate.mock.calls.length).toBe(before);
			expect(ContextService.instance.getStatus().authStatus).toBe(authStatus);
			expect(session.sessionManager.getEntries()).toContainEqual(
				expect.objectContaining({
					type: "context_change",
					contextName: fixtureContextId("fixture-a"),
					namespace: "default",
				}),
			);
		} finally {
			await session?.dispose();
			validate.mockRestore();
			globalThis.fetch = originalFetch;
		}
	});

	it("keeps the managed binding through SDK tool settings after conversational activation", async () => {
		const { captureContextExecution, runWithContextExecution } = await import("../src/services/context-execution");
		const service = ContextService.instance;
		const apiUrl = "https://operator.example.invalid";
		const route = "fixture-managed";
		const tenantId = "example-managed-id";
		const endpoint = `${apiUrl}/managed_tenant/${route}/api/web/namespaces`;
		const requests: { url: string; redirect?: RequestInit["redirect"] }[] = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const url = String(input);
				requests.push({ url, redirect: init?.redirect });
				if (url.endsWith("/f5xc-delegated-access-standard/activation-status"))
					return Response.json({ state: "AS_SUBSCRIBED" });
				if (new URL(url).pathname.endsWith("/managed_tenants_by_user"))
					return Response.json({ access_config: [{ name: tenantId, link: { name: route } }] });
				return Response.json({ items: url === endpoint ? [{ name: "managed-only", tenant: tenantId }] : [] });
			},
			{ preconnect() {} },
		) as typeof fetch;
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			const profile = { apiUrl, apiToken: "synthetic-read-token", defaultNamespace: "default" };
			await saveContextFixture(service, { ...profile, name: "operating" });
			await saveContextFixture(service, {
				...profile,
				apiToken: "synthetic-managed-token",
				name: "managed",
				delegatedAccess: true,
			});
			({ session } = await createAgentSession({
				cwd,
				agentDir,
				settings,
				contextService: ContextService.instance,
				disableExtensionDiscovery: true,
				enableLsp: false,
				toolNames: ["xcsh_context", "xcsh_api"],
			}));
			await service.activate(
				{ name: fixtureContextId("managed") },
				{ scope: { kind: "managed", routeName: route, tenantId } },
				cwd,
			);
			const api = session.getToolByName("xcsh_api")!;
			await runWithContextExecution(captureContextExecution(settings), async () => {
				requests.length = 0;
				const read = await api.execute("read", {
					method: "GET",
					path: "/api/web/namespaces",
					contextName: fixtureContextId("managed"),
				});
				expect(read.details).toMatchObject({
					status: 200,
					url: endpoint,
					contextScope: "operator:fixture-managed:default",
					scope: { tenant: route, tenantWide: true },
				});
				expect(requests.at(-1)).toEqual({ url: endpoint, redirect: "error" });
			});
		} finally {
			await session?.dispose();
			globalThis.fetch = originalFetch;
		}
	});

	it("uses the admitted account through the SDK settings proxy", async () => {
		const { captureContextExecution, runWithContextExecution } = await import("../src/services/context-execution");
		const service = ContextService.instance;
		const namespace = "example-namespace";
		await saveContextFixture(service, {
			name: "fixture-account",
			apiUrl: "https://fixture-account.example.invalid",
			apiToken: "synthetic-token",
			defaultNamespace: namespace,
		});
		const originalFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			async (input: Parameters<typeof fetch>[0]) => {
				const url = new URL(String(input));
				if (url.pathname.endsWith("/whoami")) return Response.json({ type: "USER", name: "fixture-owner" });
				if (url.pathname.endsWith("/app_firewalls"))
					return Response.json({ items: [{ name: "fixture-waf", namespace, creator_id: "fixture-owner" }] });
				return Response.json({ items: [] });
			},
			{ preconnect() {} },
		) as typeof fetch;
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			({ session } = await createAgentSession({
				cwd,
				agentDir,
				settings,
				contextService: ContextService.instance,
				disableExtensionDiscovery: true,
				enableLsp: false,
				toolNames: ["xcsh_api"],
			}));
			await service.activate({ name: fixtureContextId("fixture-account") });
			service.setNamespace(namespace);
			const tool = session.getToolByName("xcsh_api");
			expect(tool).toBeDefined();
			const result = await runWithContextExecution(captureContextExecution(settings), () =>
				tool!.execute("connected-waf", {
					method: "GET",
					path: "/api/config/namespaces/{namespace}/app_firewalls",
					creator: "connected-account",
				}),
			);
			expect(result.content).toEqual([
				{
					type: "text",
					text: JSON.stringify({
						namespace,
						items: [{ name: "fixture-waf", namespace }],
						complete: true,
						listingsComplete: true,
						unknownAttribution: 0,
					}),
				},
			]);
		} finally {
			await session?.dispose();
			globalThis.fetch = originalFetch;
		}
	});

	afterEach(() => {
		ContextService._resetForTest();
		_resetSettingsForTest();
		// Restore XCSH_* env vars
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("XCSH_")) delete process.env[key];
		}
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value !== undefined) process.env[key] = value;
			delete savedEnv[key];
		}
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("scenario 1: emits context_change only at session start when a context is active", async () => {
		await saveContextFixture(ContextService.instance, {
			name: "prod",
			apiUrl: "https://example-corp.console.ves.volterra.io/api",
			apiToken: "tok",
			defaultNamespace: "production",
		});
		await ContextService.instance.activate({ name: fixtureContextId("prod") });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			const entries = session.sessionManager.getEntries();
			const contextChanges = entries.filter(e => e.type === "context_change");
			const customMessages = entries.filter(e => e.type === "custom_message");

			expect(contextChanges).toHaveLength(1);
			expect(contextChanges[0]).toMatchObject({
				type: "context_change",
				contextName: fixtureContextId("prod"),
				tenant: "example-corp",
				namespace: "default",
			});
			expect(customMessages).toHaveLength(0);
		} finally {
			await session.dispose();
		}
	});

	it("scenario 3: emits no context entries at session start when no context is active", async () => {
		// ContextService initialized in beforeEach but no activate() call.
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			const entries = session.sessionManager.getEntries();
			expect(entries.filter(e => e.type === "context_change")).toHaveLength(0);
			expect(entries.filter(e => e.type === "custom_message")).toHaveLength(0);
		} finally {
			await session.dispose();
		}
	});

	it("scenario 2: session starts with context A; mid-session activate emits both context_change and custom_message", async () => {
		await saveContextFixture(ContextService.instance, {
			name: "prod",
			apiUrl: "https://example-corp.console.ves.volterra.io/api",
			apiToken: "tok",
			defaultNamespace: "production",
		});
		await saveContextFixture(ContextService.instance, {
			name: "staging",
			apiUrl: "https://example-partners.console.ves.volterra.io/api",
			apiToken: "tok2",
			defaultNamespace: "staging",
		});
		await ContextService.instance.activate({ name: fixtureContextId("prod") });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			const entriesBefore = session.sessionManager.getEntries().length;

			await ContextService.instance.activate({ name: fixtureContextId("staging") });

			const entriesAfter = session.sessionManager.getEntries();
			const added = entriesAfter.slice(entriesBefore);
			const contextChanges = added.filter(e => e.type === "context_change");
			const customMessages = added.filter(
				e => e.type === "custom_message" && (e as { customType?: string }).customType === "context_change_notice",
			);

			expect(contextChanges).toHaveLength(1);
			expect(contextChanges[0]).toMatchObject({
				type: "context_change",
				contextName: fixtureContextId("staging"),
				tenant: "example-partners",
				namespace: "default",
			});
			expect(customMessages).toHaveLength(1);
			const content = (customMessages[0] as { content: string }).content;
			expect(content).toContain("[Context switched to example-partners:default]");
			expect(content).not.toContain(fixtureContextId("staging"));
			expect(content).toContain("Tenant: example-partners");
			expect(content).toContain("namespace: default");
			expect((customMessages[0] as { display: boolean }).display).toBe(true);
		} finally {
			await session.dispose();
		}
	});

	it("scenario 4: session starts with NO context; mid-session activate emits both context_change and custom_message", async () => {
		// Two contexts → bootstrap resolveAutoBind returns needsSelection (not bind),
		// so the session genuinely starts with no active context.  This lets us verify
		// that a mid-session activate() correctly emits both context_change (for replay)
		// and custom_message (so the LLM gains context it never had at startup).
		await saveContextFixture(ContextService.instance, {
			name: "prod",
			apiUrl: "https://example-corp.console.ves.volterra.io/api",
			apiToken: "tok",
			defaultNamespace: "production",
		});
		await saveContextFixture(ContextService.instance, {
			name: "staging",
			apiUrl: "https://example-corp-staging.console.ves.volterra.io/api",
			apiToken: "tok-staging",
			defaultNamespace: "staging",
		});
		// No activate() yet — with ≥2 contexts the bootstrap does not auto-bind,
		// so the session genuinely starts with no active context.

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			const entriesBefore = session.sessionManager.getEntries().length;

			await ContextService.instance.activate({ name: fixtureContextId("prod") });

			const entriesAfter = session.sessionManager.getEntries();
			const added = entriesAfter.slice(entriesBefore);
			const contextChanges = added.filter(e => e.type === "context_change");
			const customMessages = added.filter(
				e => e.type === "custom_message" && (e as { customType?: string }).customType === "context_change_notice",
			);

			// Regression test for the guard-bug flagged during brainstorming.
			// The session started without a context → the system prompt has no context block.
			// Mid-session activate MUST emit both a context_change (for replay) and a custom_message
			// (so the LLM gains context context it never had at startup).
			expect(contextChanges).toHaveLength(1);
			expect(contextChanges[0]).toMatchObject({
				type: "context_change",
				contextName: fixtureContextId("prod"),
				tenant: "example-corp",
				namespace: "default",
			});
			expect(customMessages).toHaveLength(1);
			expect((customMessages[0] as { content: string }).content).toContain(
				"[Context switched to example-corp:default]",
			);
		} finally {
			await session.dispose();
		}
	});

	it("scenario 5: re-activating the currently-active context does not emit a spurious custom_message", async () => {
		// Regression test for listener-fires-on-non-switch noise. ContextService fires the
		// onContextChange listener on every #applyToSettings call, including setNamespace,
		// setEnvVars, unsetEnvVars, and re-activation of the same context. Only actual context
		// switches (name changes) should produce an LLM-visible custom_message.
		await saveContextFixture(ContextService.instance, {
			name: "prod",
			apiUrl: "https://example-corp.console.ves.volterra.io/api",
			apiToken: "tok",
			defaultNamespace: "production",
		});
		await ContextService.instance.activate({ name: fixtureContextId("prod") });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			const entriesBefore = session.sessionManager.getEntries().length;

			// Re-activate the same context. Listener fires, but name hasn't changed.
			await ContextService.instance.activate({ name: fixtureContextId("prod") });

			const added = session.sessionManager.getEntries().slice(entriesBefore);
			const contextChanges = added.filter(e => e.type === "context_change");
			const customMessages = added.filter(
				e => e.type === "custom_message" && (e as { customType?: string }).customType === "context_change_notice",
			);

			expect(contextChanges).toHaveLength(0);
			expect(customMessages).toHaveLength(0);
		} finally {
			await session.dispose();
		}
	});

	it("scenario 6: mid-session activate pushes the notice into agent.state.messages (LLM sees it)", async () => {
		// Regression test: writing only to the session log leaves agent.state.messages stale until
		// compaction or session reload, so the LLM doesn't see the context switch on its next turn.
		// sendCustomMessage must route the notice through agent.appendMessage so it enters the
		// LLM's active context immediately.
		await saveContextFixture(ContextService.instance, {
			name: "prod",
			apiUrl: "https://example-corp.console.ves.volterra.io/api",
			apiToken: "tok",
			defaultNamespace: "production",
		});
		await saveContextFixture(ContextService.instance, {
			name: "staging",
			apiUrl: "https://example-partners.console.ves.volterra.io/api",
			apiToken: "tok2",
			defaultNamespace: "staging",
		});
		await ContextService.instance.activate({ name: fixtureContextId("prod") });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			const messagesBefore = session.state.messages.length;

			await ContextService.instance.activate({ name: fixtureContextId("staging") });

			// Give the fire-and-forget sendCustomMessage promise a microtask to run.
			await Promise.resolve();

			const messagesAfter = session.state.messages;
			const added = messagesAfter.slice(messagesBefore);
			const customMessages = added.filter(
				m =>
					(m as { role?: string; customType?: string }).role === "custom" &&
					(m as { customType?: string }).customType === "context_change_notice",
			);

			expect(customMessages).toHaveLength(1);
			const customMessageText = (customMessages[0] as { content: string | unknown[] }).content;
			const text = typeof customMessageText === "string" ? customMessageText : JSON.stringify(customMessageText);
			expect(text).toContain("[Context switched to example-partners:default]");
		} finally {
			await session.dispose();
		}
	});

	it("scenario 7: disposing a session unregisters its context-change listener", async () => {
		// Regression test for the listener-leak bug. Each createAgentSession registered a listener
		// that closed over that session's sessionManager; disposing the session didn't remove it,
		// so a later /context activate in ANY session would mutate disposed sessions' logs.
		// addDisposeHook + ContextService.offContextChange should prevent this.
		await saveContextFixture(ContextService.instance, {
			name: "prod",
			apiUrl: "https://example-corp.console.ves.volterra.io/api",
			apiToken: "tok",
			defaultNamespace: "production",
		});
		await saveContextFixture(ContextService.instance, {
			name: "staging",
			apiUrl: "https://example-partners.console.ves.volterra.io/api",
			apiToken: "tok2",
			defaultNamespace: "staging",
		});
		await ContextService.instance.activate({ name: fixtureContextId("prod") });

		// Create and immediately dispose session A — capture sessionManager ref for later inspection.
		const { session: sessionA } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		const sessionAManager = sessionA.sessionManager;
		const sessionAEntryCountAtDispose = sessionAManager.getEntries().length;
		await sessionA.dispose();

		// Activate another context. If the listener still leaked, it would fire and append entries
		// to sessionAManager's in-memory #fileEntries.
		await ContextService.instance.activate({ name: fixtureContextId("staging") });
		await Promise.resolve();

		// sessionAManager should be untouched since its listener was unregistered on dispose.
		expect(sessionAManager.getEntries()).toHaveLength(sessionAEntryCountAtDispose);
	});

	it("bootstrap: fresh session with a sole profile stays unbound without an explicit choice or default", async () => {
		await saveContextFixture(ContextService.instance, {
			name: "solo",
			apiUrl: "https://solo-corp.console.ves.volterra.io/api",
			apiToken: "tok",
			defaultNamespace: "default",
		});
		// NOTE: do NOT activate — the bootstrap must.
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		try {
			expect(ContextService.instance.getStatus().activeContextName).toBeNull();
		} finally {
			await session.dispose();
		}
	});

	it("bootstrap: fresh session with multiple contexts and no folder link stays unbound", async () => {
		for (const n of ["alpha", "beta"])
			await saveContextFixture(ContextService.instance, {
				name: n,
				apiUrl: `https://${n}.console.ves.volterra.io/api`,
				apiToken: "tok",
				defaultNamespace: "default",
			});
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		try {
			expect(ContextService.instance.getStatus().activeContextName ?? null).toBeNull();
		} finally {
			await session.dispose();
		}
	});

	it("bootstrap RESUME: re-activates the session's bound context, winning over ambiguous auto-bind", async () => {
		// Two contexts → a fresh auto-bind would be ambiguous (unbound). But a resumed
		// session whose log bound "beta" must re-activate beta.
		for (const n of ["alpha", "beta"])
			await saveContextFixture(ContextService.instance, {
				name: n,
				apiUrl: `https://${n}.console.ves.volterra.io/api`,
				apiToken: "tok",
				defaultNamespace: "default",
			});
		const sm = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, agentDir));
		sm.appendContextChange(fixtureContextId("beta"), "beta", "selected", undefined, {
			owner: createTenantSessionBinding(cwd, fixtureContextId("beta"), "https://beta.console.ves.volterra.io", {
				kind: "operating",
			}),
		});
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			sessionManager: sm,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		try {
			expect(ContextService.instance.getStatus()).toMatchObject({
				activeContextName: fixtureContextId("beta"),
				activeContextNamespace: "selected",
			});
		} finally {
			await session.dispose();
		}
	});

	it("scenario 8: mid-session /namespace emits context_change + custom_message", async () => {
		// Regression test for the name-only guard bug. /namespace staging fires the
		// listener but keeps the same context name; previous guard (name-only) skipped emission,
		// leaving the LLM anchored on the old namespace. New guard (name-or-namespace) emits.
		await saveContextFixture(ContextService.instance, {
			name: "prod",
			apiUrl: "https://example-corp.console.ves.volterra.io/api",
			apiToken: "tok",
			defaultNamespace: "production",
		});
		await ContextService.instance.activate({ name: fixtureContextId("prod") });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});

		try {
			const entriesBefore = session.sessionManager.getEntries().length;

			ContextService.instance.setNamespace("staging");
			await Promise.resolve();

			const added = session.sessionManager.getEntries().slice(entriesBefore);
			const contextChanges = added.filter(e => e.type === "context_change");
			const customMessages = added.filter(
				e => e.type === "custom_message" && (e as { customType?: string }).customType === "context_change_notice",
			);

			expect(contextChanges).toHaveLength(1);
			expect(contextChanges[0]).toMatchObject({
				type: "context_change",
				contextName: fixtureContextId("prod"),
				tenant: "example-corp",
				namespace: "staging",
			});
			expect(customMessages).toHaveLength(1);
			const content = (customMessages[0] as { content: string }).content;
			// Content should mention the namespace change. Exact wording is "[F5 XC namespace
			// changed to staging]" (not "[Context switched to example-corp:default]" — the name didn't change).
			expect(content).toContain("namespace changed to staging");
			expect(content).toContain("Tenant: example-corp");
			expect(content).toContain("namespace: staging");
		} finally {
			await session.dispose();
		}
	});

	it("bootstrap: XCSH_SESSION_TENANT binds the context matching that tenant (extension worker)", async () => {
		await saveContextFixture(ContextService.instance, {
			name: "prod",
			apiUrl: "https://example-corp.console.ves.volterra.io/api",
			apiToken: "t",
			defaultNamespace: "default",
		});
		process.env.XCSH_SESSION_TENANT = "example-corp|production";
		try {
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settings,
				contextService: ContextService.instance,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
			});
			try {
				expect(ContextService.instance.getStatus().activeContextName).toBe(fixtureContextId("prod"));
			} finally {
				await session.dispose();
			}
		} finally {
			delete process.env.XCSH_SESSION_TENANT;
		}
	});

	it("bootstrap: explicit context wins over the resumed context and XCSH_SESSION_TENANT", async () => {
		for (const name of ["prod", "staging"]) {
			await saveContextFixture(ContextService.instance, {
				name,
				apiUrl: `https://${name}.console.ves.volterra.io/api`,
				apiToken: "tok",
				defaultNamespace: "default",
			});
		}
		const sessionManager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, agentDir));
		sessionManager.appendContextChange(fixtureContextId("prod"), "prod", "default");
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings,
			contextService: ContextService.instance,
			sessionManager,
			contextName: "staging",
			sessionTenant: "prod|production",
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
		});
		try {
			expect(ContextService.instance.getStatus().activeContextName).toBe(fixtureContextId("staging"));
		} finally {
			await session.dispose();
		}
	});

	it("bootstrap: invalid explicit context rejects session creation", async () => {
		await expect(
			createAgentSession({
				cwd,
				agentDir,
				settings,
				contextService: ContextService.instance,
				contextName: "missing",
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
			}),
		).rejects.toThrow("Context not found");
	});

	it("bootstrap: XCSH_SESSION_TENANT with no matching context → contextless (unbound)", async () => {
		await saveContextFixture(ContextService.instance, {
			name: "other",
			apiUrl: "https://other.console.ves.volterra.io/api",
			apiToken: "t",
			defaultNamespace: "default",
		});
		process.env.XCSH_SESSION_TENANT = "example-corp|production";
		try {
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				settings,
				contextService: ContextService.instance,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
			});
			try {
				expect(ContextService.instance.getStatus().activeContextName ?? null).toBeNull();
			} finally {
				await session.dispose();
			}
		} finally {
			delete process.env.XCSH_SESSION_TENANT;
		}
	});
});
