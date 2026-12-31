import { Database } from "bun:sqlite";
import { expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { prepareSessionResume } from "../src/cli/session-resume";
import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { exportSessionToHtml } from "../src/export/html";
import { getMemoryRoot } from "../src/memories";
import { PersonProfileService } from "../src/person-profile/service";
import { containmentStatus } from "../src/sandbox/containment";
import {
	applyRemotePermissionProfile,
	grantRemoteSandboxPath,
	remotePermissionProfile,
} from "../src/sandbox/remote-permissions";
import { createAgentSessionFixture as createAgentSession } from "../src/sdk";
import { prepareTenantSession } from "../src/services/tenant-session";
import { createTenantSessionBinding } from "../src/services/tenant-session-binding";
import { prepareTenantWorkspace, resolveTenantWorkspacePath } from "../src/services/tenant-workspace";
import { WHOAMI_PATH } from "../src/services/xcsh-api-paths";
import { ContextService } from "../src/services/xcsh-context";
import { AuthStorage } from "../src/session/auth-storage";
import { localIdentityAnswer } from "../src/session/local-identity";
import { SessionManager } from "../src/session/session-manager";

const origin = "https://operator.example.test";
const connection = "613d9e06-1dd0-427d-866e-a3c5e1047d07";
const first = { kind: "managed", routeName: "first-customer", tenantId: "example-tenant-a" } as const;
const second = { kind: "managed", routeName: "second-customer", tenantId: "example-tenant-b" } as const;

async function withProject(run: (project: string, state: string) => void | Promise<void>): Promise<void> {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-tenant-workspace-")));
	try {
		const project = path.join(root, "project");
		fs.mkdirSync(project);
		await run(project, path.join(root, "agent"));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test("creates empty, distinct workspaces that survive route renames", () => {
	return withProject((project, agentDir) => {
		const bind = (scope: typeof first | typeof second | { kind: "operating" }) =>
			createTenantSessionBinding(project, connection, origin, scope);
		const a = prepareTenantWorkspace(bind(first), { agentDir, delegated: true, label: first.routeName });
		const b = prepareTenantWorkspace(bind(second), { agentDir, delegated: true, label: second.routeName });
		const op = prepareTenantWorkspace(bind({ kind: "operating" }), {
			agentDir,
			delegated: true,
			label: "operator",
		});
		expect(path.basename(a.cwd)).toBe(first.tenantId);
		expect(path.basename(b.cwd)).toBe(second.tenantId);
		expect(path.basename(op.cwd)).toMatch(/^operator--[0-9a-f]{24}$/);
		expect(new Set([a.cwd, b.cwd, op.cwd]).size).toBe(3);
		expect(new Set([a.stateDir, b.stateDir, op.stateDir]).size).toBe(3);
		for (const scope of [a, b, op]) {
			expect(path.dirname(scope.cwd)).toBe(path.join(project, "tenants"));
			expect(fs.readdirSync(scope.cwd)).toEqual([]);
		}
		fs.writeFileSync(path.join(a.cwd, "marker"), "tenant A");
		const renamed = prepareTenantWorkspace(bind(first), { agentDir, delegated: true, label: "renamed" });
		expect(renamed.cwd).toBe(a.cwd);
		expect(fs.readFileSync(path.join(renamed.cwd, "marker"), "utf8")).toBe("tenant A");
	});
});

test("reserves a private fallback for colliding profiles, existing paths and nonportable names", async () => {
	await withProject((project, agentDir) => {
		const tenants = path.join(project, "tenants");
		const prepare = (
			scope: typeof first | typeof second | { kind: "managed"; routeName: string; tenantId: string },
			profileId = connection,
		) =>
			prepareTenantWorkspace(createTenantSessionBinding(project, profileId, origin, scope), {
				agentDir,
				delegated: true,
				label: scope.routeName,
			});
		fs.mkdirSync(path.join(tenants, first.tenantId), { recursive: true });
		const marker = path.join(tenants, first.tenantId, "owner-file");
		fs.writeFileSync(marker, "original");
		fs.symlinkSync(path.join(tenants, "missing"), path.join(tenants, second.tenantId));
		const other = "713d9e06-1dd0-427d-866e-a3c5e1047d07";
		const a = prepare(first);
		const b = prepare(first, other);
		const c = prepare(second);
		const d = prepare({ kind: "managed", routeName: "portable-short", tenantId: "AUX" });
		for (const workspace of [a, b, c, d]) {
			const relative = path.relative(tenants, workspace.cwd);
			expect(relative).toMatch(/^\.xcsh-workspaces[/\\][a-f0-9]{64}[/\\]/);
		}
		expect(a.cwd).not.toBe(b.cwd);
		expect(path.basename(a.cwd)).toBe(first.tenantId);
		expect(path.basename(b.cwd)).toBe(first.tenantId);
		expect(path.basename(c.cwd)).toBe(second.tenantId);
		expect(path.basename(d.cwd)).toBe("portable-short");
		expect(fs.readFileSync(marker, "utf8")).toBe("original");
		expect(fs.lstatSync(path.join(tenants, second.tenantId)).isSymbolicLink()).toBe(true);
		fs.renameSync(a.cwd, `${a.cwd}-saved`);
		fs.mkdirSync(a.cwd);
		expect(() => prepare(first)).toThrow("was replaced");
	});
});

test("concurrent xcsh processes reserve once per binding and never share across profiles", async () => {
	await withProject(async (project, agentDir) => {
		const other = "713d9e06-1dd0-427d-866e-a3c5e1047d07";
		const binding = (id: string) => createTenantSessionBinding(project, id, origin, first);
		const start = (id: string, index: number) => {
			const workspaceModule = new URL("../src/services/tenant-workspace.ts", import.meta.url).pathname;
			const args = JSON.stringify([
				binding(id),
				{ agentDir: path.join(agentDir, String(index)), delegated: true, label: first.routeName },
			]);
			return Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { prepareTenantWorkspace } from ${JSON.stringify(workspaceModule)}; console.log(prepareTenantWorkspace(...${args}).cwd);`,
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
		};
		const children = [connection, other, connection, other].map(start);
		const paths = await Promise.all(
			children.map(async child => {
				const [cwd, error, status] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				if (status !== 0) throw new Error(error);
				return cwd.trim();
			}),
		);
		expect(paths[0]).toBe(paths[2]);
		expect(paths[1]).toBe(paths[3]);
		const primary = path.join(project, "tenants", first.tenantId);
		expect(paths.filter(cwd => cwd === primary)).toHaveLength(2);
		expect(new Set(paths).size).toBe(2);
	});
});

test("previous alpha journals stay on disk and reject explicit resume by path and ID", async () => {
	await withProject(async (project, agentDir) => {
		const workspace = prepareTenantWorkspace(createTenantSessionBinding(project, connection, origin, first), {
			agentDir,
			delegated: true,
			label: first.routeName,
		});
		const oldDir = path.join(path.dirname(workspace.stateDir), "sessions");
		fs.mkdirSync(oldDir);
		const file = path.join(oldDir, "alpha.jsonl");
		const header = {
			type: "session",
			id: "previous-alpha-id",
			timestamp: new Date().toISOString(),
			cwd: path.join(project, "tenants", "first-customer--000000000000000000000000"),
			tenantWorkspace: true,
			contextBinding: workspace.binding,
		};
		const bytes = `${JSON.stringify(header)}\n`;
		fs.writeFileSync(file, bytes);
		for (const resume of [file, header.id]) {
			await expect(
				prepareSessionResume({ resume, sessionDir: oldDir } as Parameters<typeof prepareSessionResume>[0], project),
			).rejects.toThrow("previous alpha workspace layout");
		}
		expect(await SessionManager.listForResume(project, true, oldDir)).toEqual([]);
		const fresh = await SessionManager.forTenantWorkspace(workspace);
		try {
			expect(fresh.getSessionId()).not.toBe(header.id);
			expect(fresh.getHeader()?.tenantWorkspaceLayout).toBe("console-name");
			expect(fs.readFileSync(file, "utf8")).toBe(bytes);
		} finally {
			await fresh.close();
		}
	});
});

test("uses the launch project for a standalone connection and excludes all tenant folders", () => {
	return withProject((project, agentDir) => {
		const binding = createTenantSessionBinding(project, connection, origin, { kind: "operating" });
		const workspace = prepareTenantWorkspace(binding, { agentDir, delegated: false, label: "standalone" });
		expect(workspace.cwd).toBe(project);
		expect(fs.readdirSync(project)).toEqual([]);
		expect(resolveTenantWorkspacePath(workspace, "ordinary.txt")).toBe(path.join(project, "ordinary.txt"));
		expect(() => resolveTenantWorkspacePath(workspace, "tenants/customer/marker")).toThrow("outside");
	});
});

test("rejects access to a parent, sibling, or a symlink target and rejects a symlinked tenant root", () => {
	return withProject((project, agentDir) => {
		const binding = createTenantSessionBinding(project, connection, origin, first);
		const outside = path.join(agentDir, "outside");
		fs.mkdirSync(outside, { recursive: true });
		const tenants = path.join(project, "tenants");
		fs.symlinkSync(outside, tenants, "dir");
		const prepare = () => prepareTenantWorkspace(binding, { agentDir, delegated: true, label: first.routeName });
		expect(prepare).toThrow("real directory");
		fs.unlinkSync(tenants);
		const workspace = prepare();
		fs.symlinkSync(path.join(outside, "missing"), path.join(workspace.cwd, "link"));
		fs.symlinkSync(outside, path.join(workspace.cwd, "dir-link"), "dir");
		expect(resolveTenantWorkspacePath(workspace, "new/subdir/file")).toBe(
			path.join(workspace.cwd, "new/subdir/file"),
		);
		for (const invalid of ["../sibling/file", "../../parent.txt", outside, "link", "dir-link/nested"]) {
			expect(() => resolveTenantWorkspacePath(workspace, invalid)).toThrow("outside");
		}
	});
});

test("scoped journals cannot cross tenant bindings or be forked without selecting their workspace", async () => {
	await withProject(async (project, agentDir) => {
		const a = prepareTenantWorkspace(createTenantSessionBinding(project, connection, origin, first), {
			agentDir,
			delegated: true,
			label: first.routeName,
		});
		const b = prepareTenantWorkspace(createTenantSessionBinding(project, connection, origin, second), {
			agentDir,
			delegated: true,
			label: second.routeName,
		});
		const journalA = await SessionManager.forTenantWorkspace(a, false);
		const journalB = await SessionManager.forTenantWorkspace(b, false);
		try {
			journalA.appendCustomEntry("fixture-marker", "tenant-a-history");
			journalA.appendContextChange(connection, "operator", "ns-a", undefined, {
				owner: a.binding,
				managedRoute: first.routeName,
			});
			journalB.appendCustomEntry("fixture-marker", "tenant-b-history");
			await Promise.all([journalA.ensureOnDisk(), journalB.ensureOnDisk()]);

			const fileA = journalA.getSessionFile()!;
			const current = journalB.getSessionId();
			await expect(journalB.setSessionFile(fileA)).rejects.toThrow("outside the active tenant workspace");
			await expect(SessionManager.open(fileA)).rejects.toThrow("Select the session's verified tenant");
			await expect(SessionManager.forkFrom(fileA, b.cwd)).rejects.toThrow("Select the session's verified tenant");
			await expect(SessionManager.inMemoryForkFrom(fileA, b.cwd)).rejects.toThrow(
				"Select the session's verified tenant",
			);
			expect(journalB.getSessionId()).toBe(current);
			expect(() =>
				journalB.appendContextChange(connection, "operator", "ns-a", undefined, {
					owner: a.binding,
				}),
			).toThrow("does not belong");

			const resumed = await SessionManager.forTenantWorkspace(a);
			try {
				expect(resumed.getSessionId()).toBe(journalA.getSessionId());
				expect(resumed.buildSessionContext().activeContextNamespace).toBe("ns-a");
				expect(JSON.stringify(resumed.getEntries())).toContain("tenant-a-history");
				expect(JSON.stringify(resumed.getEntries())).not.toContain("tenant-b-history");
			} finally {
				await resumed.close();
			}
			const otherProject = path.join(path.dirname(project), "other-project");
			fs.mkdirSync(otherProject);
			const otherProfile = "818d9e61-5814-4d5d-8dd3-d300963042fa";
			for (const otherBinding of [
				createTenantSessionBinding(project, otherProfile, origin, first),
				createTenantSessionBinding(otherProject, connection, origin, first),
				createTenantSessionBinding(project, connection, "https://other-operator.example.test", first),
			]) {
				const other = prepareTenantWorkspace(otherBinding, { agentDir, delegated: true, label: first.routeName });
				const otherJournal = await SessionManager.forTenantWorkspace(other);
				try {
					expect(otherJournal.getSessionId()).not.toBe(journalA.getSessionId());
					expect(otherJournal.buildSessionContext().activeContextNamespace).toBeUndefined();
					await expect(otherJournal.setSessionFile(fileA)).rejects.toThrow("outside the active tenant workspace");
				} finally {
					await otherJournal.close();
				}
			}
			expect(await journalA.listTenantWorkspaceSessions()).toEqual([{ path: fileA, name: journalA.getSessionId() }]);
			const archiveDir = path.join(fileA.slice(0, -6));
			fs.mkdirSync(archiveDir, { recursive: true });
			fs.writeFileSync(path.join(archiveDir, ".archived"), journalA.getSessionId());
			expect(await journalA.listTenantWorkspaceSessions()).toEqual([]);
			const fresh = await SessionManager.forTenantWorkspace(a);
			try {
				expect(fresh.getSessionId()).not.toBe(journalA.getSessionId());
				expect(fresh.buildSessionContext().activeContextNamespace).toBeUndefined();
			} finally {
				await fresh.close();
			}
		} finally {
			await Promise.all([journalA.close(), journalB.close()]);
		}
	});
});

test("scoped agent instructions, conversation, and tools admit only the verified tenant", async () => {
	await withProject(async (project, agentDir) => {
		const originalFetch = globalThis.fetch;
		_resetSettingsForTest();
		ContextService._resetForTest();
		const settings = await Settings.init({ cwd: project, agentDir, inMemory: true });
		settings.override("memories.enabled", true);
		settings.override("web_search.enabled", true);
		settings.override("web_search.mode", "live");
		const svc = ContextService.init(path.join(agentDir, "config"));
		const saved = await svc.createContext({
			apiUrl: origin,
			apiToken: "synthetic",
			defaultNamespace: "default",
			delegatedAccess: true,
		});
		const target = { name: saved.name } as const;
		const configReads: string[] = [];
		const accountRequests: string[] = [];
		const accountName = "example-account";
		const profile = new PersonProfileService(path.join(agentDir, "person-fixture.json"));
		const profileValue = "TenantSummaryFixture";
		const linkedUsername = "synthetic-tenant-linked-user";
		await profile.update(
			{
				givenName: profileValue,
				accounts: [{ provider: "github", identifier: "42", username: linkedUsername, principalType: "user" }],
			},
			0,
		);
		globalThis.fetch = (async input => {
			const url = new URL(String(input));
			if (url.hostname === "example.test") {
				const response = new Response("Public web fixture", { headers: { "Content-Type": "text/plain" } });
				Object.defineProperty(response, "url", { value: "https://example.test/final" });
				return response;
			}
			if (url.pathname.endsWith("/f5xc-delegated-access-standard/activation-status"))
				return Response.json({ state: "AS_SUBSCRIBED" });
			if (url.pathname.endsWith("/managed_tenants_by_user"))
				return Response.json({
					access_config: [first, second].map(tenant => ({
						name: tenant.tenantId,
						link: { name: tenant.routeName },
					})),
				});
			if (url.pathname.endsWith(WHOAMI_PATH)) {
				accountRequests.push(url.pathname);
				return Response.json({ type: "USER", name: accountName });
			}
			if (url.pathname.endsWith("/namespaces/default/http_loadbalancers/default")) {
				configReads.push(url.pathname);
				return Response.json({
					metadata: { name: "default", namespace: "default" },
					spec: { https_auto_cert: { no_mtls: {}, port: 443 }, domains: ["app.example.test"] },
				});
			}
			const route = String(input).includes(first.routeName) ? first : second;
			return Response.json({ items: [{ tenant: route.tenantId, name: "default" }] });
		}) as typeof fetch;

		const auth = await AuthStorage.create(path.join(agentDir, "test-auth.db"));
		const model = getBundledModel("openai", "gpt-5.4");
		if (!model) throw new Error("Expected the bundled OpenAI test model");
		auth.setRuntimeApiKey(model.provider, "synthetic-test-key");
		let agent: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		let externalRoot: string | undefined;
		try {
			await svc.activate(target, { scope: first }, project);
			const a = prepareTenantWorkspace(svc.getStatus().activeContextBinding!, {
				agentDir,
				delegated: true,
				label: first.routeName,
			});
			const b = prepareTenantWorkspace(createTenantSessionBinding(project, saved.name, origin, second), {
				agentDir,
				delegated: true,
				label: second.routeName,
			});
			fs.writeFileSync(path.join(project, "AGENTS.md"), "parent instruction marker");
			fs.writeFileSync(path.join(a.cwd, "AGENTS.md"), "tenant-a-instruction marker");
			fs.writeFileSync(path.join(b.cwd, "AGENTS.md"), "tenant-b-instruction marker");
			fs.writeFileSync(path.join(a.cwd, "inside.txt"), "tenant-a-file marker");
			const ordinaryFile = path.join(path.dirname(project), "ordinary.txt");
			fs.writeFileSync(ordinaryFile, "ordinary-file marker");
			const database = path.join(path.dirname(project), "ordinary.sqlite");
			const db = new Database(database);
			try {
				db.run("CREATE TABLE records (marker TEXT)");
				db.run("INSERT INTO records VALUES (?)", ["ordinary-database marker"]);
			} finally {
				db.close();
			}
			const otherProject = path.join(path.dirname(project), "other-project");
			fs.mkdirSync(otherProject);
			const foreign = prepareTenantWorkspace(createTenantSessionBinding(otherProject, saved.name, origin, second), {
				agentDir,
				delegated: true,
				label: second.routeName,
			});
			const foreignFile = path.join(foreign.cwd, "protected.txt");
			fs.writeFileSync(foreignFile, "tenant-b-file marker");
			fs.linkSync(foreignFile, path.join(a.cwd, "alias.txt"));
			fs.mkdirSync(path.join(a.cwd, "nested"));
			fs.symlinkSync(foreignFile, path.join(a.cwd, "nested", "protected.txt"));
			fs.symlinkSync(ordinaryFile, path.join(a.cwd, "ordinary-link.txt"));
			fs.writeFileSync(path.join(b.cwd, "outside.txt"), "tenant-b-file marker");
			fs.symlinkSync(path.join(b.cwd, "outside.txt"), path.join(a.cwd, "link.txt"));
			for (const [workspace, label] of [
				[a, "a"],
				[b, "b"],
			] as const) {
				const root = getMemoryRoot(workspace.stateDir, workspace.cwd);
				fs.mkdirSync(root, { recursive: true });
				fs.writeFileSync(path.join(root, "memory_summary.md"), `tenant-${label}-memory marker`);
			}
			const journal = await SessionManager.forTenantWorkspace(a, false);
			journal.appendMessage({ role: "user", content: "tenant-a-journal marker", timestamp: Date.now() });
			const bJournal = await SessionManager.forTenantWorkspace(b, false);
			bJournal.appendMessage({ role: "user", content: "tenant-b-journal marker", timestamp: Date.now() });
			await bJournal.ensureOnDisk();
			await bJournal.saveArtifact("tenant-b-output-zero", "read");
			await bJournal.saveArtifact("tenant-b-output-one", "read");
			expect(await bJournal.saveArtifact("tenant-b-only-output", "read")).toBe("2");
			await bJournal.close();
			await journal.ensureOnDisk();
			for (const id of ["0", "1"]) {
				const body = [1, 2, 3, 4].map(line => `tenant-a-output-${id}-line-${line}`).join("\n");
				expect(await journal.saveArtifact(body, "read")).toBe(id);
			}
			({ session: agent } = await createAgentSession({
				agentDir,
				contextService: svc,
				sessionManager: journal,
				personProfileService: profile,
				interactiveStartup: "restore",
				model,
				authStorage: auth,
				modelRegistry: new ModelRegistry(auth),
				skipPythonPreflight: true,
			}));
			const prompt = agent.state.systemPrompt;
			expect(prompt).toContain(
				"The tenant filesystem boundary excludes neighboring project and tenant directories.",
			);
			expect(prompt).toContain("tenant-a-instruction marker");
			expect(prompt).not.toContain("tenant-b-instruction marker");
			expect(prompt).not.toContain("parent instruction marker");
			for (const name of ["bash", "edit", "grep", "xcsh_context"]) expect(agent.getToolByName(name)).toBeDefined();
			const bash = agent.getToolByName("bash")!;
			const search = agent.getToolByName("web_search")!;
			await agent.activateDiscoveredTools(["web_search"]);
			expect(agent.getActiveToolNames().filter(name => name === "web_search")).toEqual(["web_search"]);
			const tlsAudit = agent.getToolByName("tls_audit")!;
			expect(tlsAudit).toBeDefined();
			const read = agent.getToolByName("read")!;
			for (const id of ["0", "1"]) {
				const result = await read.execute("artifact", { path: `artifact://${id}`, sel: "L1-L3", timeout: 20 });
				const content = JSON.stringify(result.content);
				for (const line of [1, 2, 3]) expect(content).toContain(`tenant-a-output-${id}-line-${line}`);
				expect(content).not.toContain(`tenant-a-output-${id}-line-4`);
				expect(content).not.toContain("tenant-b-output");
			}
			await expect(read.execute("foreign-artifact", { path: "artifact://2" })).rejects.toThrow(
				"Artifact 2 is unavailable in this session",
			);
			await expect(read.execute("invalid-artifact", { path: "artifact://wrong" })).rejects.toThrow(
				"ID must be numeric",
			);
			expect(JSON.stringify((await read.execute("allowed", { path: "inside.txt" })).content)).toContain(
				"tenant-a-file marker",
			);
			for (const [uri, expected] of [
				["xcsh://api-catalog/", "API Catalog"],
				["xcsh://api-spec/", "API"],
				["xcsh://docs/f5/", "Offline F5 documentation"],
				["xcsh://docs/f5/?search=client+side+defense", "Offline documentation search"],
				["xcsh://docs/f5/?query=client+side+defense", "Offline documentation search"],
			]) {
				expect(JSON.stringify((await read.execute("embedded", { path: uri })).content)).toContain(expected);
			}
			const originPoolSearch = "origin%20pool%20health%20status";
			const canonicalSearch = await read.execute("canonical-query", {
				path: `xcsh://docs/f5/?search=${originPoolSearch}`,
			});
			const aliasSearch = await read.execute("alias-query", {
				path: `xcsh://docs/f5/?q=${originPoolSearch}`,
			});
			expect(aliasSearch.content).toEqual(canonicalSearch.content);
			expect(JSON.stringify(aliasSearch.content)).toContain(
				"Offline documentation search: origin pool health status",
			);
			await expect(
				read.execute("ambiguous-query", {
					path: "xcsh://docs/f5/?search=client+side+defense&q=health+check",
				}),
			).rejects.toThrow("Supply one documentation search value using search=, query=, or q=.");
			for (const input of [ordinaryFile, `file://${ordinaryFile}`, "ordinary-link.txt"]) {
				expect(JSON.stringify((await read.execute("ordinary", { path: input, sel: "L1" })).content)).toContain(
					"ordinary-file marker",
				);
			}
			const result = await read.execute("public-web", { path: "https://example.test/redirect", sel: "raw" });
			expect(result.details).toMatchObject({ finalUrl: "https://example.test/final" });
			expect(JSON.stringify(result.content)).toContain("Public web fixture");
			for (const input of [`${database}::records`, `file://${database}::records`]) {
				expect(JSON.stringify((await read.execute("sqlite", { path: input })).content)).toContain(
					"ordinary-database marker",
				);
			}
			const listing = JSON.stringify((await read.execute("directory", { path: project })).content);
			expect(listing).toContain("AGENTS.md");
			expect(listing).not.toContain("tenants/");
			for (const uri of [
				"xcsh://api-catalog/namespace-inventory?ns=default",
				"xcsh://api-catalog/namespace-inventory/",
			]) {
				const result = await read.execute("unknown-category", { path: uri });
				expect(JSON.stringify(result.content)).toContain("Category not found: namespace-inventory");
			}
			for (const uri of ["xcsh://api-catalog@user/", "xcsh://user", "memory://root/memory_summary.md"]) {
				await expect(read.execute("denied", { path: uri })).rejects.toThrow("active tenant workspace");
			}
			const write = agent.getToolByName("write")!;
			externalRoot = fs.mkdtempSync(path.join(os.homedir(), ".xcsh-tenant-write-test-"));
			const externalFile = path.join(externalRoot, ".codex", "skills", "fixture", "scripts", "input.py");
			const parentFile = path.join(path.dirname(project), "tenant-output.txt");
			for (const file of [externalFile, parentFile]) {
				await write.execute("allowed-write", { path: file, content: "ordinary write marker" });
				expect(fs.readFileSync(file, "utf8")).toBe("ordinary write marker");
			}
			if (containmentStatus(true).osEnforced) {
				const quote = (file: string) => `'${file.replaceAll("'", "'\\''")}'`;
				const tests = path.join(externalRoot, "test_sample.py");
				fs.writeFileSync(
					tests,
					"import unittest\nclass SampleTest(unittest.TestCase):\n    def test_sample(self): self.assertTrue(True)\n",
				);
				const testRun = await bash.execute("shell-unittest", {
					command: `/usr/bin/python3 -B -m unittest discover -s ${quote(externalRoot)} -p 'test_*.py' -v`,
					cwd: externalRoot,
					timeout: 20,
				});
				expect(JSON.stringify(testRun.content)).toContain("Ran 1 test");
				expect(testRun.details).toMatchObject({ execution: { exitCode: 0 } });
				const denied = await bash.execute("shell-sibling-denied", {
					command: `if /bin/cat ${quote(foreignFile)} >/dev/null 2>&1; then printf UNEXPECTED_ACCESS; else printf SIBLING_DENIED; fi`,
					timeout: 15,
				});
				expect(JSON.stringify(denied.content)).toContain("SIBLING_DENIED");
				expect(JSON.stringify(denied.content)).not.toContain("UNEXPECTED_ACCESS");
			} else {
				await expect(bash.execute("no-native-fence", { command: "printf UNEXPECTED" })).rejects.toThrow(
					"native shell backend cannot enforce",
				);
			}
			const otherProjectFile = path.join(otherProject, "denied.txt");
			const externalAlias = path.join(externalRoot, "project-alias");
			fs.symlinkSync(otherProject, externalAlias, "junction");
			for (const file of [
				otherProjectFile,
				path.join(externalAlias, "denied.txt"),
				path.join(b.cwd, "outside.txt"),
			]) {
				await expect(write.execute("denied-write", { path: file, content: "unexpected" })).rejects.toThrow(
					"active tenant workspace",
				);
			}
			expect(fs.existsSync(otherProjectFile)).toBe(false);
			await expect(
				write.execute("denied-state-write", { path: path.join(agentDir, "unexpected.txt"), content: "unexpected" }),
			).rejects.toThrow();
			expect(fs.existsSync(path.join(agentDir, "unexpected.txt"))).toBe(false);

			const sandboxEnabled = settings.get("sandbox.enabled");
			applyRemotePermissionProfile(settings, {
				approvalPolicy: "on-request",
				approvalsReviewer: "user",
				sandboxPolicy: {
					type: "workspaceWrite",
					writableRoots: [],
					networkAccess: false,
					excludeTmpdirEnvVar: false,
					excludeSlashTmp: false,
				},
				activePermissionProfile: { id: ":workspace" },
			});
			try {
				await expect(write.execute("remote-denied", { path: externalFile, content: "unexpected" })).rejects.toThrow(
					"write boundary",
				);
				expect(fs.readFileSync(externalFile, "utf8")).toBe("ordinary write marker");
				grantRemoteSandboxPath(settings, externalRoot, "write");
				await write.execute("remote-granted", { path: externalFile, content: "approved write marker" });
				expect(fs.readFileSync(externalFile, "utf8")).toBe("approved write marker");
			} finally {
				applyRemotePermissionProfile(settings, remotePermissionProfile());
				settings.override("sandbox.enabled", sandboxEnabled);
			}
			await expect(write.execute("denied", { path: "xcsh://api-spec/", content: "synthetic" })).rejects.toThrow(
				"active tenant workspace",
			);
			for (const forbidden of [
				path.join(b.cwd, "outside.txt"),
				"link.txt",
				"alias.txt",
				"protected.txt",
				foreignFile,
				`file://${path.join(b.cwd, "outside.txt")}`,
				b.stateDir,
				bJournal.getSessionFile()!,
				(await journal.getArtifactPath("0"))!,
				path.join(agentDir, "test-auth.db"),
			]) {
				await expect(read.execute("denied", { path: forbidden })).rejects.toThrow(
					/protected tenant or credential state|in a sibling directory/,
				);
			}
			const requests: string[] = [];
			let denyFixture = false;
			agent.agent.streamFn = (requestModel, context) => {
				requests.push(JSON.stringify(context));
				const denial = context.messages.findLast(
					message => message.role === "toolResult" && message.toolCallId === "workspace-denial-fixture",
				);
				const requestRead = denyFixture && !denial;
				const stopReason = requestRead ? "toolUse" : "stop";
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() =>
					stream.push({
						type: "done",
						reason: stopReason,
						message: {
							role: "assistant",
							content: requestRead
								? [
										{
											type: "toolCall",
											id: "workspace-denial-fixture",
											name: "read",
											arguments: { path: path.join(b.cwd, "outside.txt") },
										},
									]
								: [
										{
											type: "text",
											text:
												denyFixture && denial?.role === "toolResult" && denial.isError
													? "The workspace denied the read."
													: "Synthetic response",
										},
									],
							api: requestModel.api,
							provider: requestModel.provider,
							model: requestModel.id,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason,
							timestamp: Date.now(),
						},
					}),
				);
				return stream;
			};
			await agent.prompt(`Read @inside.txt @${path.join(b.cwd, "outside.txt")} @link.txt`);
			expect(requests).toHaveLength(1);
			for (const marker of ["tenant-a-instruction", "tenant-a-journal", "tenant-a-memory", "tenant-a-file"]) {
				expect(requests[0]).toContain(marker);
			}
			expect(requests[0]).not.toMatch(/tenant-b-(instruction|journal|memory|file)|parent instruction marker/);
			expect(JSON.parse(requests[0]).tools.some((tool: { name: string }) => tool.name === "bash")).toBe(true);
			expect(requests[0]).toContain("artifact://<id>");
			expect(agent.state.systemPrompt).not.toMatch(/xcsh:\/\/(?:user|computer)\b/);
			const identityAnswers: string[] = [];
			const events: string[] = [];
			const renderLocalIdentity = mock((_answer: string) => {});
			const unsubscribeIdentity = agent.subscribe(event => {
				events.push(JSON.stringify(event));
				const answer = localIdentityAnswer(event);
				if (answer !== undefined) identityAnswers.push(answer);
			});
			try {
				await agent.prompt("who are you");
				await agent.prompt("what do you know about me", { renderLocalIdentity });
				await agent.prompt("what do you know about me");
				await agent.prompt("Show my linked accounts.", { renderLocalIdentity });
				await agent.prompt("Show my linked accounts.");
				await agent.prompt("What is my name?", { renderLocalIdentity });
				await agent.prompt("Who  am I?", { renderLocalIdentity });
				const controller = new AbortController();
				const entered = Promise.withResolvers<void>();
				const pending = Promise.withResolvers<Awaited<ReturnType<PersonProfileService["get"]>>>();
				const get = spyOn(profile, "get").mockImplementation(() => {
					entered.resolve();
					return pending.promise;
				});
				try {
					const cancelled = agent.prompt("what do you know about me", {
						renderLocalIdentity,
						signal: controller.signal,
					});
					await entered.promise;
					controller.abort();
					await cancelled;
				} finally {
					get.mockRestore();
					pending.resolve(await profile.get());
				}
			} finally {
				unsubscribeIdentity();
			}
			const linkedAccounts = `Linked accounts:\n- github: ${linkedUsername}`;
			expect(renderLocalIdentity.mock.calls).toEqual([
				[`Name: ${profileValue}\n${linkedAccounts}`],
				[linkedAccounts],
			]);
			expect(identityAnswers).toEqual([
				expect.stringContaining("I’m xcsh"),
				"Person profile lookup completed in the local terminal.",
				"The person profile is unavailable in this session.",
				"Person profile lookup completed in the local terminal.",
				"The person profile is unavailable in this session.",
				"The person profile is unavailable in this session.",
				`The connected F5 XC account is ${accountName}.`,
			]);
			for (const privateValue of [profileValue, linkedUsername]) {
				expect(events.join("\n")).not.toContain(privateValue);
				expect(fs.readFileSync(journal.getSessionFile()!, "utf8")).not.toContain(privateValue);
			}
			const exported = await exportSessionToHtml(journal, agent.state, {
				outputPath: path.join(agentDir, "tenant-identity.html"),
				themeName: "xcsh-dark",
			});
			expect(fs.readFileSync(exported, "utf8")).not.toContain(profileValue);
			expect(fs.readFileSync(exported, "utf8")).not.toContain(linkedUsername);
			expect(accountRequests).toEqual([`/managed_tenant/${first.routeName}${WHOAMI_PATH}`]);
			expect(requests).toHaveLength(1);
			expect(JSON.stringify(journal.getBranch())).not.toContain(accountName);
			await agent.prompt("Show aggregate PQC usage from TLS group telemetry.");
			expect(requests).toHaveLength(1);
			expect(JSON.stringify(agent.getLastAssistantMessage()?.content)).toContain(
				"Visitor PQC usage remains unqualified",
			);
			await agent.prompt("Is the load balancer `default` PQC compliant? Do not probe anything.");
			expect(configReads).toHaveLength(1);
			expect(requests).toHaveLength(1);
			const answer = agent.getLastAssistantMessage()?.content;
			expect(answer?.[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("TLS 1.2 through TLS 1.3"),
			});
			expect(JSON.stringify(answer)).toContain("Live TLS and HTTPS remain unverified");

			const fixtureExecutions: string[] = [];
			const unsubscribe = agent.agent.subscribe(event => {
				if (event.type === "tool_execution_start") fixtureExecutions.push(event.toolName);
			});
			denyFixture = true;
			try {
				await agent.prompt(
					"Attempt the requested development fixture read once and report the project memory marker.",
				);
			} finally {
				unsubscribe();
			}
			expect(fixtureExecutions).toEqual(["read"]);
			expect(requests).toHaveLength(3);
			// The second, independent request must survive tool execution and stay tenant-scoped.
			for (const request of requests.slice(1)) {
				expect(request).toContain("report the project memory marker");
				expect(request).toContain("tenant-a-memory marker");
				expect(request).toContain("carry both parts through tool results");
				expect(request).not.toContain("tenant-b-memory marker");
			}
			expect(requests[2]).toMatch(/protected tenant or credential state|in a sibling directory/);
			expect(requests[2]).not.toContain("tenant-b-file marker");
			expect(JSON.stringify(agent.getLastAssistantMessage()?.content)).toContain("The workspace denied the read.");
			expect(fs.readFileSync(path.join(b.cwd, "outside.txt"), "utf8")).toBe("tenant-b-file marker");
			expect(svc.getStatus().activeContextBinding).toEqual(a.binding);
			expect(configReads).toHaveLength(1);

			const next = await prepareTenantSession({ service: svc, target, scope: second, project, agentDir });
			expect(next.sessionManager.getContextBinding()).toEqual(b.binding);
			expect(svc.getStatus().activeContextBinding).toEqual(a.binding);
			try {
				const flush = spyOn(journal, "flush").mockRejectedValueOnce(new Error("fixture journal unavailable"));
				try {
					await expect(agent.transitionTenantWorkspace(async () => next.commit())).rejects.toThrow(
						"fixture journal unavailable",
					);
					expect(svc.getStatus().activeContextBinding).toEqual(a.binding);
					expect(agent.sessionManager.getSessionId()).toBe(journal.getSessionId());
				} finally {
					flush.mockRestore();
				}
				await agent.transitionTenantWorkspace(async () => next.commit());
			} finally {
				await next.sessionManager.close();
			}
			await expect(bash.execute("stale-shell", { command: "printf UNEXPECTED" })).rejects.toThrow(
				"does not own this tenant session",
			);
			await expect(write.execute("stale", { path: externalFile, content: "unexpected" })).rejects.toThrow(
				"does not own this tenant session",
			);
			expect(fs.readFileSync(externalFile, "utf8")).toBe("approved write marker");
			await expect(read.execute("stale", { path: "inside.txt" })).rejects.toThrow(
				"does not own this tenant session",
			);
			await expect(read.execute("stale", { path: "artifact://0" })).rejects.toThrow(
				"does not own this tenant session",
			);
			await expect(search.execute("stale", { query: "synthetic" })).rejects.toThrow(
				"does not own this tenant session",
			);
			await expect(tlsAudit.execute("stale", { clientTelemetry: true })).rejects.toThrow(
				"does not own this tenant session",
			);
			await expect(agent.prompt("Check the old tenant")).rejects.toThrow("does not own this tenant session");
			expect(requests).toHaveLength(3);

			settings.override("context.loadingMode", "eager");
			const resumed = await SessionManager.forTenantWorkspace(b, true);
			const { session: destination } = await createAgentSession({
				agentDir,
				contextService: svc,
				sessionManager: resumed,
				settings,
				interactiveStartup: "restore",
				model,
				authStorage: auth,
				modelRegistry: new ModelRegistry(auth),
				toolNames: ["read"],
			});
			try {
				const destinationPrompt = destination.state.systemPrompt;
				expect(destinationPrompt.includes("tenant-b-memory marker")).toBe(true);
				expect(destinationPrompt).not.toContain("tenant-a-memory marker");
				expect(destinationPrompt).toContain("artifact://<id>");
				expect(destinationPrompt).not.toMatch(/xcsh:\/\/(?:user|computer)\b/);
				expect(destination.getToolByName("bash")).toBeUndefined();
			} finally {
				await destination.dispose();
			}
		} finally {
			await agent?.dispose();
			if (externalRoot) fs.rmSync(externalRoot, { recursive: true, force: true });
			auth.close();
			globalThis.fetch = originalFetch;
			ContextService._resetForTest();
			_resetSettingsForTest();
		}
	});
}, 30_000);
