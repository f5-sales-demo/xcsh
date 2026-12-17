import { resolve } from "node:path";
import { validateBody } from "@f5-sales-demo/pi-resource-management";
import { XCSHApiClient } from "../services/xcsh-api-client";
import type { DelegatedTenant } from "../services/xcsh-delegated-access";
import {
	type BackupEntry,
	type BundleIndex,
	type DependencyResult,
	type FileType,
	identityKey,
	orderDependencies,
	stageBundle,
	verifyBundle,
} from "./bundle";
import { backupCoverage, backupSpec, backupWriteContract, type Coverage, type JsonObject, record } from "./coverage";
import {
	type Dependency,
	type ObjectIdentity,
	projectConfiguration,
	safeSegment,
	validateBackupManifest,
} from "./projection";
import { BackupReadError, BackupReader } from "./reader";
import { type CaptureRequest, checkBackupRequest } from "./request";

const namespacesEndpoint = "/api/web/namespaces";
const concurrency = 4;
const namespacePrerequisites = new Set(["system", "shared"]);

export interface BackupBinding {
	source: BundleIndex["source"];
	apiUrl: string;
	apiToken: string;
	namespace: string;
	delegatedTenant?: DelegatedTenant;
	assertCurrent(): void;
}

interface RunOptions {
	cwd: string;
	signal: AbortSignal;
	bind(): BackupBinding;
	client?: Pick<XCSHApiClient, "readBackupConfiguration">;
}

export interface BackupSummary {
	status: "preview" | "complete" | "partial" | "verified";
	tenant: string;
	selection: BundleIndex["selection"];
	path?: string;
	namespaces?: number;
	coveredKinds: number;
	files: { manifest: number; settings: number; fragment: number };
	issues: Record<string, number>;
}

function checkedSegment(value: string): string {
	if (!safeSegment(value)) throw new Error("Invalid backup namespace or resource name.");
	return value;
}

function checkedKind(kind: string): Coverage {
	const entry = backupCoverage.get(kind);
	if (!entry) throw new Error("Unknown backup kind. See /backup completion for known kinds.");
	return entry;
}

function selectionFor(request: CaptureRequest, binding: BackupBinding): BundleIndex["selection"] {
	if (request.mode === "full") return { mode: "full" };
	if (request.mode === "resource") {
		const coverage = checkedKind(request.kind);
		const name = checkedSegment(request.name);
		let namespace: string | undefined;
		if (coverage.scope === "tenant") {
			if (request.namespace) throw new Error("The selected kind is tenant scoped.");
		} else {
			namespace = checkedSegment(request.namespace ?? binding.namespace);
			if (coverage.scope === "system" && namespace !== "system")
				throw new Error("The selected kind requires --namespace system.");
		}
		if (coverage.setting && name !== coverage.kind) throw new Error("Use the setting kind as its name.");
		return {
			mode: request.mode,
			kind: coverage.kind,
			name,
			namespace,
			includeDependencies: request.includeDependencies,
		};
	}
	return {
		mode: "partial",
		namespaces: request.namespaces?.map(checkedSegment),
		excludeNamespaces: request.excludeNamespaces?.map(checkedSegment),
		kinds: request.kinds?.map(kind => checkedKind(kind).kind),
		excludeKinds: request.excludeKinds?.map(kind => checkedKind(kind).kind),
		includeDependencies: request.includeDependencies,
	};
}

const canCapture = (entry: Coverage) => entry.disposition === "full" || entry.disposition === "partial";

function summarize(index: BundleIndex, status: BackupSummary["status"], path?: string): BackupSummary {
	const files = { manifest: 0, settings: 0, fragment: 0 };
	const issues: Record<string, number> = {};
	const count = (key: string) => {
		issues[key] = (issues[key] ?? 0) + 1;
	};
	for (const coverage of index.coverage) if (coverage.disposition !== "full") count(coverage.disposition);
	for (const entry of index.inventory) if (entry.outcome !== "listed") count(`inventory ${entry.outcome}`);
	for (const object of index.objects) {
		if (object.type) files[object.type]++;
		if (object.outcome !== "captured") count(`objects ${object.outcome}`);
		for (const dependency of object.dependencies ?? []) {
			if (dependency.status !== "captured") count(`dependencies ${dependency.status}`);
		}
	}
	if (index.dependencyCycles.length) count("cyclic or blocked dependencies");
	return {
		status,
		tenant: index.source.tenant,
		selection: index.selection,
		path,
		namespaces: index.inventory.find(entry => entry.kind === "namespace" && !entry.namespace)?.count,
		coveredKinds: index.coverage.length,
		files,
		issues,
	};
}

async function parallel<T>(
	items: readonly T[],
	signal: AbortSignal,
	task: (item: T) => Promise<void>,
	fail: (error: unknown) => void,
) {
	let cursor = 0;
	const workers = Array.from({ length: Math.min(items.length, concurrency) }, async () => {
		try {
			while (cursor < items.length) {
				signal.throwIfAborted();
				const item = items[cursor++]!;
				await task(item);
			}
		} catch (error) {
			fail(error);
			throw error;
		}
	});
	const results = await Promise.allSettled(workers);
	const first = results.find(result => result.status === "rejected");
	if (first) throw first.reason;
}

function route(template: string, namespace?: string, name?: string): string {
	const path = template
		.replace("{namespace}", encodeURIComponent(namespace ?? ""))
		.replace("{name}", encodeURIComponent(name ?? ""));
	if (/[{}]/.test(path) || path.includes("//")) throw new Error("Backup registry route is invalid.");
	return path;
}

type Inventory = BundleIndex["inventory"][number];

interface ListedObject {
	id: ObjectIdentity;
	revision?: string;
}

function listedMetadata(value: unknown) {
	const item = record(value);
	return typeof item?.name === "string" ? item : record(item?.metadata);
}

export async function runBackup(input: unknown, options: RunOptions): Promise<BackupSummary> {
	const request = checkBackupRequest(input);
	const { cwd, signal } = options;
	signal.throwIfAborted();
	if (request.mode === "verify") {
		const directory = resolve(cwd, request.directory);
		return summarize(await verifyBundle(directory, signal), "verified", directory);
	}
	const binding = options.bind();
	const selection = selectionFor(request, binding);
	const excluded = (kind: string, namespace?: string) =>
		Boolean(
			selection.excludeKinds?.includes(kind) || (namespace && selection.excludeNamespaces?.includes(namespace)),
		);
	const inScope = (entry: Coverage) => {
		if (selection.mode === "resource") return selection.kind === entry.kind;
		if (excluded(entry.kind) || (selection.kinds?.length && !selection.kinds.includes(entry.kind))) return false;
		if (!selection.namespaces?.length || entry.kind === "namespace") return true;
		return entry.scope === "namespace" || (entry.scope === "system" && selection.namespaces.includes("system"));
	};
	const coverage = [...backupCoverage.values()].filter(inScope);
	const start = new Date().toISOString();
	const index: BundleIndex = {
		schemaVersion: 1,
		registryVersion: 1,
		format: request.format ?? "json",
		source: binding.source,
		spec: backupSpec,
		startedAt: start,
		finishedAt: start,
		selection,
		status: "complete",
		coverage,
		inventory: [],
		objects: [],
		dependencyOrder: [],
		dependencyCycles: [],
	};
	if (request.dryRun) return summarize(index, "preview");
	const destination = resolve(cwd, request.output!);
	const fatal = new AbortController();
	const runSignal = AbortSignal.any([signal, fatal.signal]);
	const assertCurrent = () => {
		runSignal.throwIfAborted();
		binding.assertCurrent();
	};
	const fail = (error: unknown) => fatal.abort(error);
	const api =
		options.client ??
		new XCSHApiClient({
			apiUrl: binding.apiUrl,
			apiToken: binding.apiToken,
			delegatedTenant: binding.delegatedTenant,
		});
	const reader = new BackupReader(api, runSignal, assertCurrent, options.client ? 0 : undefined);
	const knownTenants = new Set([
		binding.source.tenant,
		...(binding.delegatedTenant ? [binding.delegatedTenant.tenantId] : []),
	]);

	return stageBundle(destination, index.format, assertCurrent, async write => {
		const objects = new Map<string, ListedObject>();
		const outcomes = new Map<string, BackupEntry>();
		const references = new Map<string, Dependency[]>();
		const lists: { entry: Inventory; path: string; ids: Map<string, ListedObject> }[] = [];
		const namespaces = new Set<string>();
		const candidateMap = new Map(coverage.map(entry => [entry.kind, entry]));

		async function enumerate(kind: string, path: string, namespace?: string) {
			const result: Inventory = { kind, namespace, count: 0, outcome: "listed" };
			const ids = new Map<string, ListedObject>();
			try {
				await reader.list(path, value => {
					const item = listedMetadata(value);
					if (!safeSegment(item?.name) || item.name.includes(binding.apiToken)) {
						result.outcome = "malformed";
						return;
					}
					if (namespace && item.namespace !== undefined && item.namespace !== namespace) return;
					if (typeof item.tenant === "string" && item.tenant && !knownTenants.has(item.tenant)) {
						if (
							(item.tenant === "ves-io" && !(kind === "namespace" && namespacePrerequisites.has(item.name))) ||
							(binding.delegatedTenant && item.tenant !== "ves-io")
						)
							return;
						// A console tenant can be returned with its immutable suffixed identifier.
						if (kind === "namespace" && item.tenant.startsWith(`${binding.source.tenant}-`))
							knownTenants.add(item.tenant);
						else if (!(kind === "namespace" && namespacePrerequisites.has(item.name))) return;
					}
					const id = { kind, namespace, name: item.name };
					const key = identityKey(id);
					if (ids.has(key)) result.outcome = "changed";
					const version = item.resource_version ?? item.modification_timestamp ?? item.generation;
					ids.set(key, {
						id,
						revision: typeof version === "string" || typeof version === "number" ? String(version) : undefined,
					});
				});
			} catch (error) {
				if (!(error instanceof BackupReadError)) throw error;
				result.outcome = error.reason;
			}
			result.count = ids.size;
			return { entry: result, path, ids };
		}

		if (selection.mode === "resource") {
			const id = { kind: selection.kind!, namespace: selection.namespace, name: selection.name! };
			objects.set(identityKey(id), { id });
		} else {
			const eligible = coverage.filter(canCapture);
			if (eligible.some(entry => entry.kind === "namespace" || entry.scope !== "tenant")) {
				const inventory = await enumerate("namespace", namespacesEndpoint);
				lists.push(inventory);
				for (const { id } of inventory.ids.values()) namespaces.add(id.name);
				for (const namespace of selection.namespaces ?? []) {
					if (!namespaces.has(namespace) && !excluded("namespace", namespace)) {
						index.inventory.push({ kind: "namespace", namespace, outcome: "unavailable", count: 0 });
						namespaces.add(namespace);
					}
				}
			}
			const jobs: { entry: Coverage; namespace?: string }[] = [];
			for (const entry of eligible) {
				if (entry.kind === "namespace") {
					for (const record of lists.find(list => list.entry.kind === "namespace")?.ids.values() ?? []) {
						const { name } = record.id;
						if (
							!namespacePrerequisites.has(name) &&
							!excluded(entry.kind, name) &&
							(!selection.namespaces?.length || selection.namespaces.includes(name))
						)
							objects.set(identityKey(record.id), record);
					}
				} else if (entry.scope === "tenant") jobs.push({ entry });
				else {
					for (const namespace of namespaces) {
						if (entry.scope === "system" && namespace !== "system") continue;
						if (
							excluded(entry.kind, namespace) ||
							(selection.namespaces?.length && !selection.namespaces.includes(namespace))
						)
							continue;
						jobs.push({ entry, namespace });
					}
				}
			}
			await parallel(
				jobs,
				runSignal,
				async ({ entry, namespace }) => {
					if (entry.setting) {
						const id = { kind: entry.kind, namespace, name: entry.kind };
						objects.set(identityKey(id), { id });
						return;
					}
					const listed = await enumerate(entry.kind, route(entry.list!, namespace), namespace);
					lists.push(listed);
					for (const [key, item] of listed.ids) objects.set(key, item);
				},
				fail,
			);
		}

		const capture = async ({ id, revision }: ListedObject) => {
			const key = identityKey(id);
			const entry = checkedKind(id.kind);
			if (id.name.includes(binding.apiToken)) throw new Error("Invalid backup resource identity.");
			const contract = backupWriteContract(entry);
			candidateMap.set(entry.kind, entry);
			if (!contract || !canCapture(entry) || (id.kind === "namespace" && namespacePrerequisites.has(id.name))) {
				outcomes.set(key, { ...id, outcome: "unavailable", reason: entry.reason });
				return;
			}
			let body: JsonObject;
			try {
				body = await reader.get(
					route(entry.get, id.namespace, id.name) +
						(entry.form ? "?response_format=GET_RSP_FORMAT_FOR_CREATE" : ""),
				);
			} catch (error) {
				if (!(error instanceof BackupReadError)) throw error;
				outcomes.set(key, {
					...id,
					outcome:
						error.status === 404 && objects.has(key) && selection.mode !== "resource" ? "changed" : error.reason,
				});
				return;
			}
			try {
				const form = entry.setting ? body : record(body.create_form ?? record(body.object)?.create_form);
				const metadata = record(form?.metadata);
				const outerMeta = record(body.metadata ?? record(body.object)?.metadata);
				const observedRevision =
					body.resource_version ??
					outerMeta?.resource_version ??
					outerMeta?.modification_timestamp ??
					outerMeta?.generation;
				const observedTenant = outerMeta?.tenant ?? metadata?.tenant;
				const sameTenant =
					typeof observedTenant === "string" &&
					(knownTenants.has(observedTenant) ||
						(!binding.delegatedTenant && observedTenant.startsWith(`${binding.source.tenant}-`)));
				if (
					!entry.setting &&
					((observedTenant && !sameTenant) ||
						(observedRevision !== undefined && revision !== undefined && String(observedRevision) !== revision))
				) {
					outcomes.set(key, { ...id, outcome: "changed" });
					return;
				}
				if (
					!form ||
					(!entry.setting &&
						(!metadata ||
							[metadata.name, outerMeta?.name].some(name => name != null && name !== "" && name !== id.name) ||
							[metadata.namespace, outerMeta?.namespace].some(
								namespace => namespace != null && namespace !== "" && namespace !== id.namespace,
							) ||
							(form.spec != null && !record(form.spec))))
				) {
					outcomes.set(key, {
						...id,
						outcome: "malformed",
						reason: "Missing create form or mismatched identity.",
					});
					return;
				}
				const input = entry.setting
					? { ...form, ...(id.namespace ? { namespace: id.namespace } : {}) }
					: // The API blanks identity fields in create forms intended for cloning.
						{ metadata: { ...metadata, name: id.name, namespace: id.namespace ?? "" }, spec: form.spec ?? {} };
				const projected = projectConfiguration(input, contract, {
					namespace: id.namespace,
					knownTenants,
					apiToken: binding.apiToken,
				});
				const value = entry.setting ? projected.body : { kind: id.kind, ...projected.body };
				const valid = entry.setting
					? validateBody(value, contract.schema, contract.spec).length === 0
					: validateBackupManifest(value, id, entry);
				if (entry.setting && !valid) {
					outcomes.set(key, { ...id, outcome: "malformed", reason: "Settings failed write schema validation." });
					return;
				}
				if (
					!entry.setting &&
					(!record(value.metadata) ||
						!record(value.spec) ||
						record(value.metadata)?.name !== id.name ||
						(record(value.metadata)?.namespace ?? "") !== (id.namespace ?? ""))
				) {
					outcomes.set(key, { ...id, outcome: "malformed" });
					return;
				}
				const partial = Boolean(
					projected.omitted.length || (!entry.setting && (projected.unknown.length || !valid)),
				);
				const type: FileType = entry.setting ? "settings" : partial ? "fragment" : "manifest";
				const deps = projected.dependencies;
				if (id.namespace && !namespacePrerequisites.has(id.namespace))
					deps.push({ field: "metadata.namespace", kind: "namespace", name: id.namespace });
				references.set(key, deps);
				// Store only schema field names. Free-form map keys could contain sensitive material.
				outcomes.set(key, {
					...id,
					type,
					outcome: partial ? "partial" : "captured",
					...(projected.omitted.length ? { omitted: ["Secret material must be supplied separately."] } : {}),
					...(!valid || (!entry.setting && projected.unknown.length)
						? { reason: "Create-form fields differ from the pinned write contract." }
						: {}),
				});
				const receipt = await write(id, type, value);
				Object.assign(outcomes.get(key)!, receipt);
			} catch (error) {
				if (
					error instanceof Error &&
					["Unsafe configuration field.", "Configuration nesting limit reached."].includes(error.message)
				) {
					outcomes.set(key, { ...id, outcome: "malformed" });
					return;
				}
				throw error;
			}
		};

		function dependencyIdentity(dep: Dependency): ObjectIdentity | undefined {
			const coverage = dep.kind && backupCoverage.get(dep.kind);
			if (!coverage || !dep.name) return undefined;
			const namespace =
				coverage.scope === "tenant"
					? undefined
					: (dep.namespace ?? (coverage.scope === "system" ? "system" : undefined));
			if (coverage.scope !== "tenant" && !namespace) return undefined;
			return { kind: coverage.kind, name: dep.name, namespace };
		}

		let batch = [...objects.values()];
		while (batch.length) {
			await parallel(batch, runSignal, capture, fail);
			const completedBatch = batch;
			batch = [];
			if (!selection.includeDependencies) break;
			for (const owner of completedBatch) {
				const deps = references.get(identityKey(owner.id)) ?? [];
				for (const dep of deps) {
					const id = dependencyIdentity(dep);
					if (
						!id ||
						dep.external ||
						excluded(id.kind, id.namespace ?? (id.kind === "namespace" ? id.name : undefined))
					)
						continue;
					const key = identityKey(id);
					if (!objects.has(key)) {
						const item = { id };
						objects.set(key, item);
						batch.push(item);
					}
				}
			}
		}
		await parallel(
			lists,
			runSignal,
			async ({ path, ids, entry }) => {
				if (entry.outcome !== "listed") return;
				const next = await enumerate(entry.kind, path, entry.namespace);
				if (next.entry.outcome !== "listed") entry.outcome = next.entry.outcome;
				else if (
					ids.size !== next.ids.size ||
					[...ids].some(([key, value]) => !next.ids.has(key) || next.ids.get(key)?.revision !== value.revision)
				)
					entry.outcome = "changed";
			},
			fail,
		);
		index.inventory.push(...lists.map(list => list.entry));
		index.inventory.sort((a, b) => `${a.kind}/${a.namespace ?? ""}`.localeCompare(`${b.kind}/${b.namespace ?? ""}`));
		index.objects = [...outcomes.values()].sort((a, b) => identityKey(a).localeCompare(identityKey(b)));
		for (const entry of index.objects) {
			entry.dependencies = (references.get(identityKey(entry)) ?? []).map((dep): DependencyResult => {
				const id = dependencyIdentity(dep);
				const target = id && outcomes.get(identityKey(id));
				const status = dep.external
					? "external"
					: !id
						? "unresolved"
						: excluded(id.kind, id.namespace ?? (id.kind === "namespace" ? id.name : undefined))
							? "excluded"
							: target?.outcome === "captured"
								? "captured"
								: target || selection.includeDependencies || selection.mode === "full"
									? "unresolved"
									: "outside-selection";
				return { field: dep.field, ...id, status };
			});
		}
		index.coverage = [...candidateMap.values()].sort((a, b) => a.kind.localeCompare(b.kind));
		Object.assign(index, orderDependencies(index.objects));
		index.finishedAt = new Date().toISOString();
		if (
			index.objects.some(
				object =>
					object.outcome !== "captured" ||
					object.dependencies?.some(dep => selection.includeDependencies && dep.status !== "captured"),
			) ||
			index.inventory.some(entry => entry.outcome !== "listed") ||
			coverage.some(entry => Boolean(selection.kinds?.includes(entry.kind)) && !canCapture(entry)) ||
			(selection.mode === "full" && index.coverage.some(entry => !canCapture(backupCoverage.get(entry.kind)!))) ||
			index.dependencyCycles.length
		)
			index.status = "partial";
		assertCurrent();
		return { index, result: summarize(index, index.status, destination) };
	});
}
