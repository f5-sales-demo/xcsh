import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { parse, stringify } from "yaml";
import { backupCoverage, backupSpec, record } from "./coverage";
import { type ObjectIdentity, safeSegment, verifyConfiguration } from "./projection";
import { checkBackupRequest } from "./request";

export type Format = "json" | "yaml";
const str = Type.String();
const sha = Type.String({ pattern: "^[a-f0-9]{64}$" });
const optional = Type.Optional(str);
const identity = { kind: str, name: str, namespace: optional };
const dependency = Type.Object({
	field: str,
	kind: optional,
	namespace: optional,
	name: optional,
	status: Type.Union([
		Type.Literal("captured"),
		Type.Literal("outside-selection"),
		Type.Literal("unresolved"),
		Type.Literal("excluded"),
		Type.Literal("external"),
	]),
});
const entry = Type.Object({
	...identity,
	outcome: Type.Union([
		Type.Literal("captured"),
		Type.Literal("partial"),
		Type.Literal("denied"),
		Type.Literal("unavailable"),
		Type.Literal("malformed"),
		Type.Literal("changed"),
	]),
	type: Type.Optional(Type.Union([Type.Literal("manifest"), Type.Literal("settings"), Type.Literal("fragment")])),
	path: optional,
	sha256: Type.Optional(sha),
	omitted: Type.Optional(Type.Array(str)),
	dependencies: Type.Optional(Type.Array(dependency)),
	reason: optional,
});
const indexSchema = Type.Object({
	schemaVersion: Type.Literal(1),
	registryVersion: Type.Literal(1),
	format: Type.Union([Type.Literal("json"), Type.Literal("yaml")]),
	source: Type.Object({
		tenant: Type.String({ pattern: "^[a-z0-9][a-z0-9_.-]{0,252}$", maxLength: 253 }),
		context: Type.String({ pattern: "^[^\\u0000-\\u001f\\u007f]+$", maxLength: 1024 }),
		environment: Type.Union([Type.Literal("production"), Type.Literal("staging")]),
	}),
	spec: Type.Object({ upstreamVersion: str, upstreamSha256: sha, catalogVersion: str, catalogSha256: sha }),
	startedAt: str,
	finishedAt: str,
	selection: Type.Object(
		{
			mode: Type.Union([Type.Literal("full"), Type.Literal("partial"), Type.Literal("resource")]),
			kind: optional,
			name: optional,
			namespace: optional,
			kinds: Type.Optional(Type.Array(str)),
			namespaces: Type.Optional(Type.Array(str)),
			excludeKinds: Type.Optional(Type.Array(str)),
			excludeNamespaces: Type.Optional(Type.Array(str)),
			includeDependencies: Type.Optional(Type.Boolean()),
		},
		{ additionalProperties: false },
	),
	status: Type.Union([Type.Literal("complete"), Type.Literal("partial")]),
	coverage: Type.Array(
		Type.Object({
			kind: str,
			disposition: str,
			reason: str,
			scope: str,
			evidence: Type.Array(str),
			get: str,
			list: optional,
			write: str,
		}),
	),
	inventory: Type.Array(
		Type.Object({
			kind: str,
			namespace: optional,
			count: Type.Integer({ minimum: 0 }),
			outcome: Type.Union([
				Type.Literal("listed"),
				Type.Literal("denied"),
				Type.Literal("unavailable"),
				Type.Literal("malformed"),
				Type.Literal("changed"),
			]),
		}),
	),
	objects: Type.Array(entry),
	dependencyOrder: Type.Array(str),
	dependencyCycles: Type.Array(str),
});

export type BundleIndex = Static<typeof indexSchema>;
export type BackupEntry = Static<typeof entry>;
export type DependencyResult = Static<typeof dependency>;
export type FileType = NonNullable<BackupEntry["type"]>;

export const identityKey = (id: ObjectIdentity) => [id.kind, id.namespace ?? "", id.name].join("/");

export function filePath(id: ObjectIdentity, type: FileType, format: Format): string {
	if (!safeSegment(id.kind) || !safeSegment(id.name) || (id.namespace !== undefined && !safeSegment(id.namespace)))
		throw new Error("Unsafe backup object identity.");
	const scope = id.namespace ? `namespaces/${id.namespace}` : "tenant";
	const prefix = type === "manifest" ? "resources" : type === "settings" ? "settings" : "fragments";
	return [prefix, scope, id.kind, `${id.name}.${format}`].join("/");
}

function sha256(content: string | Uint8Array): string {
	return createHash("sha256").update(content).digest("hex");
}

function encode(object: object, format: Format): string {
	return format === "json"
		? `${JSON.stringify(object, null, 2)}\n`
		: stringify(object, { aliasDuplicateObjects: false });
}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return false;
	}
}

async function checkRealPath(path: string): Promise<void> {
	const expected = process.platform === "darwin" && /^\/(?:tmp|var)(?:\/|$)/.test(path) ? `/private${path}` : path;
	if ((await realpath(path)) !== expected) throw new Error("Backup paths must not traverse symbolic links.");
}

export async function stageBundle<T>(
	destination: string,
	format: Format,
	assertCurrent: () => void,
	work: (
		write: (entry: ObjectIdentity, type: FileType, value: object) => Promise<{ path: string; sha256: string }>,
	) => Promise<{ index: BundleIndex; result: T }>,
): Promise<T> {
	const target = resolve(destination);
	const parent = dirname(target);
	if (!basename(target) || (await exists(target))) throw new Error("Backup output must be a new directory.");
	await checkRealPath(parent);
	// Serialize captures to this destination and keep staging on the same filesystem.
	const lock = join(parent, `.xcsh-backup-${sha256(basename(target).toLowerCase()).slice(0, 24)}.lock`);
	await mkdir(lock, { mode: 0o700 });
	try {
		const stage = await mkdtemp(join(parent, ".xcsh-backup-"));
		try {
			const write = async (id: ObjectIdentity, type: FileType, value: object) => {
				assertCurrent();
				const path = filePath(id, type, format);
				const content = encode(value, format);
				const file = join(stage, path);
				await mkdir(dirname(file), { recursive: true, mode: 0o700 });
				await writeFile(file, content, { flag: "wx", mode: 0o600 });
				return { path, sha256: sha256(content) };
			};
			const { index, result } = await work(write);
			await writeFile(join(stage, `backup.${format}`), encode(index, format), { flag: "wx", mode: 0o600 });
			await checkRealPath(parent);
			if (await exists(target)) throw new Error("Backup output was created during capture.");
			assertCurrent();
			await rename(stage, target);
			return result;
		} finally {
			await rm(stage, { recursive: true, force: true });
		}
	} finally {
		await rmdir(lock);
	}
}

const maxFileSize = 64 * 1024 * 1024;

async function readFile(directory: string, path: string, signal: AbortSignal): Promise<Buffer> {
	signal.throwIfAborted();
	const file = join(directory, path);
	await checkRealPath(dirname(file));
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFileSize)
			throw new Error("Backup contains an unsupported file.");
		const bytes = Buffer.alloc(stat.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			signal.throwIfAborted();
			const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== stat.size) throw new Error("A backup file changed during verification.");
		return bytes.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

function decode(content: Buffer, format: Format): unknown {
	const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
	return format === "json" ? JSON.parse(text) : parse(text, { schema: "core", maxAliasCount: 0, uniqueKeys: true });
}

function validIndex(index: unknown, format: Format): index is BundleIndex {
	if (
		!Value.Check(indexSchema, index) ||
		index.format !== format ||
		Object.entries(backupSpec).some(([key, value]) => index.spec[key as keyof typeof backupSpec] !== value)
	)
		return false;
	const start = Date.parse(index.startedAt);
	const end = Date.parse(index.finishedAt);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return false;
	checkBackupRequest({ ...index.selection, dryRun: true });
	const kinds = new Set<string>();
	for (const item of index.coverage) {
		const pinned = backupCoverage.get(item.kind);
		if (
			kinds.has(item.kind) ||
			!pinned ||
			item.scope !== pinned.scope ||
			item.disposition !== pinned.disposition ||
			item.get !== pinned.get ||
			item.list !== pinned.list ||
			item.write !== pinned.write
		)
			return false;
		kinds.add(item.kind);
	}
	if (index.objects.some(object => !kinds.has(object.kind))) return false;
	return true;
}

export function orderDependencies(entries: BackupEntry[]) {
	const remaining = new Map(entries.filter(entry => entry.type === "manifest").map(entry => [identityKey(entry), 0]));
	const users = new Map<string, string[]>();
	for (const entry of entries) {
		const owner = identityKey(entry);
		if (!remaining.has(owner)) continue;
		const targets = new Set(
			(entry.dependencies ?? []).flatMap(dep =>
				dep.status === "captured" && dep.kind && dep.name
					? [identityKey({ ...dep, kind: dep.kind, name: dep.name })]
					: [],
			),
		);
		for (const target of targets) {
			if (!remaining.has(target)) continue;
			remaining.set(owner, remaining.get(owner)! + 1);
			const dependents = users.get(target) ?? [];
			dependents.push(owner);
			users.set(target, dependents);
		}
	}
	const order = [...remaining]
		.filter(([, count]) => count === 0)
		.map(([key]) => key)
		.sort();
	for (const key of order) {
		remaining.delete(key);
		for (const user of users.get(key) ?? []) {
			const count = remaining.get(user)! - 1;
			remaining.set(user, count);
			if (count === 0) order.push(user);
		}
	}
	return { dependencyOrder: order, dependencyCycles: [...remaining.keys()].sort() };
}

export async function verifyBundle(directory: string, signal: AbortSignal): Promise<BundleIndex> {
	try {
		const root = resolve(directory);
		await checkRealPath(root);
		const names = await readdir(root);
		const indexes = names.filter(name => name === "backup.json" || name === "backup.yaml");
		const indexName = indexes[0];
		if (indexes.length !== 1 || !indexName) throw new Error("index");
		const format = indexName.endsWith(".json") ? "json" : "yaml";
		const index = decode(await readFile(root, indexName, signal), format);
		if (!validIndex(index, format)) throw new Error("index");
		const expected: Set<string> = new Set([indexName]);
		const directories = new Set<string>();
		const identities = new Set<string>();
		for (const entry of index.objects) {
			const coverage = backupCoverage.get(entry.kind);
			const key = identityKey(entry);
			if (
				!coverage ||
				identities.has(key) ||
				!safeSegment(entry.name) ||
				(coverage.scope === "tenant" ? entry.namespace !== undefined : !safeSegment(entry.namespace)) ||
				(coverage.scope === "system" && entry.namespace !== "system")
			)
				throw new Error("identity");
			identities.add(key);
			if (!entry.type) {
				if (entry.path || entry.sha256 || entry.outcome === "captured") throw new Error("file");
				continue;
			}
			const path = filePath(entry, entry.type, format);
			const pathKey = path.toLowerCase();
			if (
				entry.path !== path ||
				!entry.sha256 ||
				expected.has(pathKey) ||
				(entry.type === "fragment" ? entry.outcome !== "partial" : !["captured", "partial"].includes(entry.outcome))
			)
				throw new Error("file");
			expected.add(pathKey);
			for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) directories.add(parent);
			const content = await readFile(root, path, signal);
			if (sha256(content) !== entry.sha256) throw new Error("hash");
			const object = record(decode(content, format));
			if (!object || !verifyConfiguration(object, entry, coverage, entry.type)) throw new Error("manifest");
		}
		const order = orderDependencies(index.objects);
		if (
			JSON.stringify(order.dependencyOrder) !== JSON.stringify(index.dependencyOrder) ||
			JSON.stringify(order.dependencyCycles) !== JSON.stringify(index.dependencyCycles)
		)
			throw new Error("dependency order");
		const paths = new Set<string>(index.objects.flatMap(entry => (entry.path ? [entry.path] : [])));
		paths.add(indexName);
		async function walk(parent = ""): Promise<void> {
			signal.throwIfAborted();
			await checkRealPath(join(root, parent));
			for (const child of await readdir(join(root, parent), { withFileTypes: true })) {
				const path = parent ? `${parent}/${child.name}` : child.name;
				if (child.isDirectory() && directories.has(path)) await walk(path);
				else if (!child.isFile() || !paths.delete(path)) throw new Error("unexpected file");
			}
		}
		await walk();
		if (paths.size) throw new Error("missing file");
		return index;
	} catch {
		signal.throwIfAborted();
		throw new Error(
			"Backup verification failed. Check the index, specification pin, paths, file hashes, and manifests.",
		);
	}
}
