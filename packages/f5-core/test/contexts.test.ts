import { expect, test, vi } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	applyNamespaceReview,
	checkDelegatedAccess,
	DELEGATED_ACCESS_STANDARD_PATH,
	hasDiscoverableManagedTenants,
	MANAGED_TENANTS_PATH,
	type NamespaceObject,
	type NamespaceTransport,
	type NamespaceWrite,
	ProfileStore,
	parseLoginHandoff,
	prepareNamespaceReview,
	serializeLoginHandoff,
	verifyProfileSelection,
} from "../src/login";
import { withBunProfileLock } from "../src/login-bun";

const origin = "https://synthetic.example.test";
const profile = { apiUrl: origin, apiToken: "fixture-api-key", defaultNamespace: "default" };

test("Node and Bun share UUID profile storage, the writer lock, and SCIM revision binding", async () => {
	// Bun's package scripts prepend a node alias that points back to the running Bun executable.
	const bunExecutable = realpathSync(process.execPath);
	const nodeBinary = (process.env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map(directory => Bun.which("node", { PATH: directory }))
		.find(candidate => candidate !== null && realpathSync(candidate) !== bunExecutable);
	if (!nodeBinary) throw new Error("Node.js is required for the shared context compatibility test");
	const root = mkdtempSync(join(tmpdir(), "xcsh-contexts-"));
	const store = new ProfileStore(root, withBunProfileLock);
	let scenario = 0;
	const node = (script: string, ...args: string[]) => {
		const file = join(root, `scenario-${scenario++}.cjs`);
		writeFileSync(file, script, { mode: 0o600 });
		return Bun.spawn(
			[nodeBinary, file, fileURLToPath(new URL("../dist/login.cjs", import.meta.url)), root, ...args],
			{
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
	};
	const run = async (child: ReturnType<typeof node>) => {
		const [status, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		if (status !== 0) throw new Error(stderr);
		return stdout.trim();
	};
	try {
		const saved = await store.createContext(profile);
		await store.manageScim({ name: saved.name }, "set", "fixture-scim-key");
		const edited = await run(
			node(
				`
			const assert = require("node:assert/strict");
				assert.equal(process.versions.bun, undefined, "Expected the Node.js runtime");
			const { ProfileStore, scimBinding, ScimCredentialStore } = require(process.argv[2]);
			const store = new ProfileStore(process.argv[3]);
			const name = process.argv[4];
			(async () => {
				const { context, raw } = store.reviewTarget({ name });
				const file = store.targetPath({ name });
				assert.equal(new ScimCredentialStore(process.argv[3]).read(scimBinding(file, context.apiUrl)), "fixture-scim-key");
				await store.saveTarget({ name }, { ...context, apiToken: "rotated-api-key" }, raw);
				await store.manageScim({ name }, "set", "rotated-scim-key");
				process.stdout.write(name);
			})().catch(error => { console.error(error.message); process.exitCode = 1; });
		`,
				saved.name,
			),
		);
		expect(edited).toBe(saved.name);
		expect(store.resolveTarget({ name: edited }).apiToken).toBe("rotated-api-key");
		expect(readdirSync(join(root, "scim-credentials"))).toHaveLength(1);
		if (process.platform !== "win32") {
			expect(statSync(store.targetPath({ name: edited })).mode & 0o777).toBe(0o600);
			expect(statSync(join(root, ".profiles.lock")).mode & 0o777).toBe(0o600);
		}
		await store.deleteContext(edited);
		expect(readdirSync(join(root, "scim-credentials"))).toEqual([]);

		const createConcurrent = () =>
			node(`
			const { DuplicateContextError, ProfileStore } = require(process.argv[2]);
			new ProfileStore(process.argv[3]).createContext({
				apiUrl: "https://synthetic.example.test", apiToken: "concurrent-key", defaultNamespace: "default"
			}).then(() => process.stdout.write("created"), error => {
				if (!(error instanceof DuplicateContextError)) { console.error(error.message); process.exitCode = 1; }
				else process.stdout.write("duplicate");
			});
		`);
		expect((await Promise.all([run(createConcurrent()), run(createConcurrent())])).sort()).toEqual([
			"created",
			"duplicate",
		]);
		expect(await store.listContexts()).toHaveLength(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("old profile storage and export bundles cannot activate a login profile", async () => {
	const root = mkdtempSync(join(tmpdir(), "xcsh-login-break-"));
	const store = new ProfileStore(root, withBunProfileLock);
	const id = "00000000-0000-4000-8000-000000000001";
	const record = { id, kind: "connection", version: 4, apiUrl: origin, apiToken: profile.apiToken };
	try {
		mkdirSync(join(root, "contexts"));
		writeFileSync(join(root, "contexts", `${id}.json`), JSON.stringify(record));
		expect(await store.listContexts()).toEqual([]);
		expect(() => store.selectProfile(id)).toThrow();
		expect(() =>
			store.prepareImport({ version: 2, tokensMasked: false, contexts: [record] }, { overwrite: false }),
		).toThrow();
		expect(() =>
			store.prepareImport({ version: 3, tokensMasked: false, profiles: [record] }, { overwrite: false }),
		).toThrow("Expected a v5 connection.");
		expect(await store.listContexts()).toEqual([]);
		expect(readdirSync(join(root, "contexts"))).toEqual([`${id}.json`]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("prepared imports expose only a redacted preview and reject stale approvals", async () => {
	const root = mkdtempSync(join(tmpdir(), "xcsh-context-import-"));
	const store = new ProfileStore(root, withBunProfileLock);
	const replaced = "00000000-0000-4000-8000-000000000001";
	const skipped = "00000000-0000-4000-8000-000000000002";
	const added = "00000000-0000-4000-8000-000000000003";
	const saved = (id: string, apiToken: string) => ({
		id,
		kind: "connection",
		version: 5,
		apiUrl: origin,
		apiToken,
	});
	const bundle = (contexts: ReturnType<typeof saved>[]) => ({ version: 3, tokensMasked: false, profiles: contexts });
	try {
		await store.importContexts(bundle([saved(replaced, "old-key"), saved(skipped, "same-key")]), {
			overwrite: false,
		});
		const source = bundle([
			saved(replaced, "replacement-private-key"),
			saved(skipped, "same-key"),
			saved(added, "addition-private-key"),
		]);
		const prepared = store.prepareImport(source, { overwrite: true });
		expect(prepared.preview).toEqual({
			additions: [{ id: added, selector: `synthetic@${added}`, apiUrl: origin }],
			replacements: [{ id: replaced, selector: `synthetic@${replaced}`, apiUrl: origin }],
			skips: [{ id: skipped, selector: `synthetic@${skipped}`, apiUrl: origin }],
		});
		const rendered = JSON.stringify(prepared);
		expect(rendered).not.toContain("private-key");
		expect(rendered).not.toContain("same-key");
		expect(Object.keys(prepared)).toEqual(["preview"]);

		const reviewed = store.reviewTarget({ name: replaced });
		await store.saveTarget({ name: replaced }, { ...reviewed.context, apiToken: "intervening-key" }, reviewed.raw);
		await expect(prepared.commit()).rejects.toThrow("changed after review");
		expect(() => store.resolveTarget({ name: added })).toThrow("not found");

		const current = store.prepareImport(source, { overwrite: true });
		// The approved proposal is detached from subsequent caller mutation.
		source.profiles[0]!.apiToken = "mutated-after-review";
		expect(await current.commit()).toEqual({ imported: [added], overwritten: [replaced], skipped: [skipped] });
		expect(store.resolveTarget({ name: replaced }).apiToken).toBe("replacement-private-key");
		expect(store.resolveTarget({ name: added }).apiToken).toBe("addition-private-key");
		await expect(current.commit()).rejects.toThrow("no longer current");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("handoff round-trips only profile, origin, tenant and namespace metadata", () => {
	const selection = {
		profileId: "3904b6df-3afb-4f21-838b-e4a51eb87c57",
		origin,
		tenant: { kind: "managed" as const, tenantId: "managed-123", routeName: "server-route" },
		namespace: "test-ns",
		token: "private",
	};
	const wire = serializeLoginHandoff({ selection, suppressInherited: true });
	expect(wire).not.toContain("server-route");
	expect(wire).not.toContain("private");
	expect(parseLoginHandoff(wire).selection).toEqual({
		profileId: selection.profileId,
		origin,
		tenant: { kind: "managed", tenantId: "managed-123" },
		namespace: "test-ns",
	});
	expect(() => parseLoginHandoff(wire.replace(origin, "http://synthetic.example.test"))).toThrow();
});

test("namespace review rejects changed resources and reads back an ambiguous mutation without retrying", async () => {
	let current: NamespaceObject = {
		metadata: { name: "synthetic" },
		spec: {},
		description: "before",
		uid: "namespace-id",
		resourceVersion: "1",
	};
	let writes = 0;
	let reads = 0;
	const client: NamespaceTransport = {
		async readNamespaceInventory() {
			reads++;
			return { names: ["synthetic"], tenantId: "demo" };
		},
		async readNamespace() {
			return current;
		},
		async writeNamespace() {
			writes++;
			current = { ...current, description: "approved", resourceVersion: "3" };
			throw new Error("write acknowledgement lost");
		},
	};
	const write: NamespaceWrite = { verb: "update", name: "synthetic", description: "approved" };
	const controller = new AbortController();
	const assertCurrent = () => {};
	const initial = await prepareNamespaceReview(client, write, assertCurrent, controller.signal);
	expect(writes).toBe(0);
	current = { ...current, resourceVersion: "2" };
	await expect(
		applyNamespaceReview(client, write, initial.revision, assertCurrent, controller.signal),
	).rejects.toThrow("changed");
	expect(writes).toBe(0);
	const approved = await prepareNamespaceReview(client, write, assertCurrent, controller.signal);
	expect(
		(await applyNamespaceReview(client, write, approved.revision, assertCurrent, controller.signal)).confirmed,
	).toBe(true);
	expect(reads).toBe(5);
	expect(writes).toBe(1);
});

test("namespace creates check the name first and confirm results with a named read", async () => {
	const calls: string[] = [];
	let existing = false;
	const write: NamespaceWrite = { verb: "create", name: "synthetic", description: "new" };
	const signal = new AbortController().signal;
	const assertCurrent = () => {};
	const client: NamespaceTransport = {
		async readNamespaceInventory() {
			calls.push("inventory");
			return { names: existing ? [write.name] : [], tenantId: "demo" };
		},
		async readNamespace() {
			calls.push("named");
			return existing ? { metadata: { name: write.name }, spec: {}, description: "new" } : undefined;
		},
		createQuota: () => ({
			async check() {
				calls.push("quota");
				return {
					outcome: "allowed",
					kind: "namespace",
					observedUsage: 2,
					acceptedCreates: 0,
					limit: 3,
					projectedRemaining: 0,
					message: "projected remaining 0",
				};
			},
			recordCreate: () => {},
			recordUncertain: () => {},
		}),
		async writeNamespace() {
			calls.push("write");
			existing = true;
			return 201;
		},
	};
	const review = await prepareNamespaceReview(client, write, assertCurrent, signal);
	const result = await applyNamespaceReview(client, write, review.revision, assertCurrent, signal);
	expect(result).toMatchObject({
		confirmed: true,
		createOutcome: { outcome: "created", warnings: ["projected remaining 0"] },
	});
	expect(calls).toEqual(["named", "inventory", "named", "inventory", "quota", "write", "named"]);
	calls.length = 0;
	const duplicate = await applyNamespaceReview(
		client,
		{ ...write, description: "other" },
		review.revision,
		assertCurrent,
		signal,
	);
	expect(duplicate).toMatchObject({ confirmed: true, createOutcome: { outcome: "duplicate", attempted: false } });
	expect(calls).toEqual(["named"]);
});

test("Support-only credentials skip managed tenant discovery", async () => {
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async input =>
		String(input).endsWith("/f5xc-delegated-access-standard/activation-status")
			? Response.json({ state: "AS_NONE" })
			: Response.json({
					access_config: [{ name: "alpha-1", link: { name: "alpha" } }],
				})) as typeof globalThis.fetch);
	try {
		expect(await hasDiscoverableManagedTenants(origin, profile.apiToken)).toBeUndefined();
		expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
			"/api/web/namespaces/system/addon_services/f5xc-delegated-access-standard/activation-status",
		]);
	} finally {
		fetch.mockRestore();
	}
});

const alpha = { name: "alpha-1", link: { name: "alpha" } };
const firstPage = (rows: (typeof alpha)[], next?: string) => Response.json({ access_config: rows, next_page: next });

test.each([
	["visible on first page", [firstPage([alpha])], "available", [null]],
	["visible on later page", [firstPage([], "second"), firstPage([alpha])], "available", [null, "second"]],
	["cursor without destinations", [firstPage([], "second"), firstPage([])], "empty", [null, "second"]],
	["empty", [firstPage([])], "empty", [null]],
	[
		"repeated cursor",
		[firstPage([], "second"), firstPage([], "third"), firstPage([], "second")],
		"error",
		[null, "second", "third"],
	],
] as const)("%s controls Delegated Access availability", async (_name, pages, expected, cursors) => {
	const pending = [...pages];
	const observed: (string | null)[] = [];
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
		const url = new URL(String(input));
		expect(url.origin).toBe(origin);
		expect(new Headers(init?.headers).get("Authorization")).toBe(`APIToken ${profile.apiToken}`);
		expect(init?.redirect).toBe("error");
		if (url.pathname === DELEGATED_ACCESS_STANDARD_PATH) return Response.json({ state: "AS_SUBSCRIBED" });
		expect(url.pathname).toBe(MANAGED_TENANTS_PATH);
		expect(url.searchParams.get("page_limit")).toBe("50");
		observed.push(url.searchParams.get("page_start"));
		return pending.shift()!;
	}) as typeof globalThis.fetch);
	try {
		expect((await checkDelegatedAccess(origin, profile.apiToken)).kind).toBe(expected);
		expect(observed).toEqual([...cursors]);
	} finally {
		fetch.mockRestore();
	}
});

test.each([
	[401, "rejected the saved API token"],
	[403, "was denied"],
	[404, "is unavailable"],
	[429, "failed"],
	[501, "is unavailable"],
	[503, "failed"],
] as const)("activation and discovery report HTTP %i", async (status, message) => {
	for (const stage of [DELEGATED_ACCESS_STANDARD_PATH, MANAGED_TENANTS_PATH]) {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation((async input =>
				new URL(String(input)).pathname === stage
					? new Response(null, { status })
					: Response.json({ state: "AS_SUBSCRIBED" })) as typeof globalThis.fetch);
		try {
			expect(await checkDelegatedAccess(origin, profile.apiToken)).toMatchObject({
				kind: "error",
				message: expect.stringContaining(message),
			});
			expect(fetch).toHaveBeenCalledTimes(stage === DELEGATED_ACCESS_STANDARD_PATH ? 1 : 2);
		} finally {
			fetch.mockRestore();
		}
	}
});

test.each([
	["AS_PENDING", "pending"],
	["AS_ERROR", "failed"],
	["unexpected", "invalid or unrecognized"],
] as const)("activation state %s reports %s without discovery", async (state, message) => {
	const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ state }));
	try {
		expect(await checkDelegatedAccess(origin, profile.apiToken)).toMatchObject({
			kind: "error",
			message: expect.stringContaining(message),
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	} finally {
		fetch.mockRestore();
	}
});

test("malformed discovery and a timed-out request cannot enable delegation", async () => {
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation((async input =>
			new URL(String(input)).pathname === DELEGATED_ACCESS_STANDARD_PATH
				? Response.json({ state: "AS_SUBSCRIBED" })
				: Response.json({ access_config: [alpha, { name: "missing-route" }] })) as typeof globalThis.fetch);
	try {
		expect(await checkDelegatedAccess(origin, profile.apiToken)).toMatchObject({
			kind: "error",
			message: expect.stringContaining("invalid tenant"),
		});
		const timeout = new AbortController();
		fetch.mockImplementation(
			Object.assign(
				async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
					timeout.abort(new DOMException("Fixture deadline", "TimeoutError"));
					init?.signal?.throwIfAborted();
					throw new Error("Expected the request signal to abort");
				},
				{ preconnect: () => {} },
			),
		);
		expect(await checkDelegatedAccess(origin, profile.apiToken, timeout.signal)).toMatchObject({
			kind: "error",
			message: expect.stringContaining("timed out"),
		});
	} finally {
		fetch.mockRestore();
	}
});

test("managed editor restoration verifies Standard, exact route identity, and namespaces without a saved flag", async () => {
	const root = mkdtempSync(join(tmpdir(), "xcsh-context-selection-"));
	const store = new ProfileStore(root, withBunProfileLock);
	let route = "alpha";
	let state = "AS_SUBSCRIBED";
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async input => {
		const url = new URL(String(input));
		if (url.pathname === DELEGATED_ACCESS_STANDARD_PATH) return Response.json({ state });
		if (url.pathname === MANAGED_TENANTS_PATH)
			return Response.json({ access_config: [{ ...alpha, link: { name: route } }] });
		expect(url.pathname).toBe("/managed_tenant/alpha/api/web/namespaces");
		return Response.json({ items: [{ name: "default", tenant: alpha.name }] });
	}) as typeof globalThis.fetch);
	try {
		const saved = await store.createContext(profile);
		const selection = {
			profileId: saved.name,
			origin,
			tenant: { kind: "managed" as const, tenantId: alpha.name },
			namespace: "default",
		};
		expect(
			(await verifyProfileSelection(store, selection, { expectedRoute: route })).context.delegatedTenant,
		).toEqual({ routeName: route, tenantId: alpha.name });
		expect(fetch.mock.calls.map(([input]) => new URL(String(input)).searchParams.get("search_keyword"))).toEqual([
			null,
			null,
			alpha.name,
			null,
		]);
		fetch.mockClear();
		route = "moved";
		await expect(verifyProfileSelection(store, selection, { expectedRoute: "alpha" })).rejects.toThrow(
			"route changed",
		);
		expect(fetch).toHaveBeenCalledTimes(3);
		fetch.mockClear();
		state = "AS_NONE";
		await expect(verifyProfileSelection(store, selection)).rejects.toThrow("Standard is inactive");
		expect(fetch).toHaveBeenCalledTimes(1);
	} finally {
		fetch.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});
