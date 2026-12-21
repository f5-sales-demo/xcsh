import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	applyNamespaceReview,
	type NamespaceObject,
	type NamespaceTransport,
	type NamespaceWrite,
	ProfileStore,
	parseContextHandoff,
	prepareNamespaceReview,
	serializeContextHandoff,
} from "../src/contexts";
import { withBunProfileLock } from "../src/contexts-bun";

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
			[nodeBinary, file, fileURLToPath(new URL("../dist/contexts.cjs", import.meta.url)), root, ...args],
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

test("prepared imports expose only a redacted preview and reject stale approvals", async () => {
	const root = mkdtempSync(join(tmpdir(), "xcsh-context-import-"));
	const store = new ProfileStore(root, withBunProfileLock);
	const replaced = "00000000-0000-4000-8000-000000000001";
	const skipped = "00000000-0000-4000-8000-000000000002";
	const added = "00000000-0000-4000-8000-000000000003";
	const saved = (id: string, apiToken: string) => ({
		id,
		kind: "connection",
		version: 4,
		apiUrl: origin,
		apiToken,
	});
	const bundle = (contexts: ReturnType<typeof saved>[]) => ({ version: 2, tokensMasked: false, contexts });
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
		source.contexts[0]!.apiToken = "mutated-after-review";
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
	const wire = serializeContextHandoff({ selection, suppressInherited: true });
	expect(wire).not.toContain("server-route");
	expect(wire).not.toContain("private");
	expect(parseContextHandoff(wire).selection).toEqual({
		profileId: selection.profileId,
		origin,
		tenant: { kind: "managed", tenantId: "managed-123" },
		namespace: "test-ns",
	});
	expect(() => parseContextHandoff(wire.replace(origin, "http://synthetic.example.test"))).toThrow();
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
