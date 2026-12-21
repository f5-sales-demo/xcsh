import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type CreateOutcome,
	type CreateQuotaGuard,
	type HttpTransportResponse,
	pollCreateReadback,
	runVerifiedCreate,
} from "@f5-sales-demo/pi-resource-management";
import { ContextError } from "./profile-store";

export const BUILTIN_NAMESPACES: readonly string[] = ["default", "system", "shared"];
export const NAMESPACE_PATH = "/api/web/namespaces";

export function isNamespaceName(value: unknown): value is string {
	return typeof value === "string" && /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(value);
}

function isNamespaceSelection(value: string | undefined): value is string {
	// A trailing hyphen is valid while filtering, but the controller only applies exact names.
	return isNamespaceName(value) || (value !== undefined && /^[a-z][-a-z0-9]{0,60}-$/.test(value));
}

export const NAMESPACE_SUBCOMMANDS = [
	{ name: "use", description: "Select the session namespace", usage: "NAME" },
	{ name: "list", description: "List namespaces in the active tenant" },
	{ name: "get", description: "Read a namespace", usage: "NAME" },
	{ name: "create", description: "Review and create an application namespace", usage: "NAME [--description TEXT]" },
	{ name: "update", description: "Review a description change", usage: "NAME --description TEXT" },
	{ name: "delete", description: "Review cascade deletion", usage: "NAME" },
] as const;

export type NamespaceWrite = {
	verb: "create" | "update" | "delete";
	name: string;
	description?: string;
};

export type NamespaceCommand = NamespaceWrite | { verb: "pick" | "list" } | { verb: "use" | "get"; name: string };

export function parseNamespaceCommand(args: string): NamespaceCommand {
	const [first, rest = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim())?.slice(1) ?? [];
	if (!first) return { verb: "pick" };
	if (first === "list" && !rest) return { verb: "list" };
	const sub = NAMESPACE_SUBCOMMANDS.find(option => option.name === first);
	if (!sub && isNamespaceSelection(first) && !rest) return { verb: "use", name: first };
	if (sub && sub.name !== "list") {
		const [name, flags = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest)?.slice(1) ?? [];
		if (sub.name === "use" && isNamespaceSelection(name) && !flags) return { verb: "use", name };
		if (sub.name !== "use" && isNamespaceName(name)) {
			if (sub.name === "create" || sub.name === "update") {
				const description = /^--description\s+([\s\S]+)$/.exec(flags);
				if (description || (sub.name === "create" && !flags)) {
					let value = description ? (description[1] ?? "") : undefined;
					if (value?.startsWith('"') || value?.startsWith("'")) {
						if (value.length < 2 || value.at(-1) !== value[0]) throw new Error("Close the description quote.");
						value = value.slice(1, -1);
					}
					return { verb: sub.name, name, description: value };
				}
			} else if (!flags) return { verb: sub.name, name };
		}
	}
	if (sub) throw new Error(`Usage: /namespace ${sub.name}${"usage" in sub ? ` ${sub.usage}` : ""}`);
	throw new Error(
		"Use /namespace, /namespace NAME, or /namespace use NAME. Names use 1–63 lowercase letters, digits, or hyphens, start with a letter, and end with a letter or digit.",
	);
}

export function namespaceRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export interface NamespaceInventory {
	names: string[];
	tenantId?: string;
}

export function parseNamespaceInventory(body: unknown, expectedTenantId?: string): NamespaceInventory | undefined {
	const page = namespaceRecord(body);
	if (
		!page ||
		!Array.isArray(page.items) ||
		(page.errors !== undefined && (!Array.isArray(page.errors) || page.errors.length))
	)
		return;
	if (typeof page.total_count === "number" && page.total_count !== page.items.length) return;
	if (
		page.next ||
		page.next_page ||
		page.next_page_token ||
		page.continuation_token ||
		page.has_more ||
		page.partial ||
		page.truncated
	)
		return;
	const names = new Set<string>();
	let tenantId = expectedTenantId;
	for (const value of page.items) {
		const row = namespaceRecord(value);
		if (!row || !isNamespaceName(row.name) || names.has(row.name)) return;
		if (expectedTenantId && row.tenant !== expectedTenantId) return;
		if (row.tenant !== undefined) {
			if (typeof row.tenant !== "string" || !row.tenant || (tenantId && tenantId !== row.tenant)) return;
			tenantId = row.tenant;
		}
		names.add(row.name);
	}
	return { names: [...names].sort(), tenantId };
}

export interface NamespaceObject {
	metadata: Record<string, unknown>;
	spec: Record<string, unknown>;
	description: string;
	uid?: string;
	resourceVersion?: string;
}

export function parseNamespaceObject(
	body: unknown,
	name: string,
	expectedTenantId?: string,
): NamespaceObject | undefined {
	const object = namespaceRecord(body);
	const metadata = namespaceRecord(object?.metadata);
	const system = namespaceRecord(object?.system_metadata);
	if (!object || !metadata || metadata.name !== name) return;
	if (object.errors !== undefined && (!Array.isArray(object.errors) || object.errors.length)) return;
	if (
		expectedTenantId &&
		[object.tenant, metadata.tenant, system?.tenant].some(
			value => value != null && value !== "" && value !== expectedTenantId,
		)
	)
		return;
	const spec = namespaceRecord(object.spec);
	if (object.spec != null && !spec) return;
	if (metadata.description !== undefined && typeof metadata.description !== "string") return;
	const uid = system?.uid ?? metadata.uid;
	return {
		metadata,
		spec: spec ?? {},
		description: (metadata.description as string | undefined) ?? "",
		uid: typeof uid === "string" ? uid : undefined,
		resourceVersion: typeof object.resource_version === "string" ? object.resource_version : undefined,
	};
}

export function namespaceWritePayload(write: NamespaceWrite, current?: NamespaceObject) {
	if (write.verb === "delete") return { name: write.name };
	const metadata: Record<string, unknown> = { name: write.name };
	for (const key of ["annotations", "disable", "labels", "namespace"]) {
		const value = current?.metadata[key];
		if (value !== undefined) metadata[key] = value;
	}
	if (write.description !== undefined) metadata.description = write.description;
	return {
		metadata,
		spec: current?.spec ?? {},
		...(current?.resourceVersion ? { resource_version: current.resourceVersion } : {}),
	};
}

export interface NamespaceTransport {
	readNamespaceInventory(signal?: AbortSignal): Promise<NamespaceInventory>;
	readNamespace(name: string, signal?: AbortSignal, tenantId?: string): Promise<NamespaceObject | undefined>;
	createQuota?(signal: AbortSignal): CreateQuotaGuard;
	writeNamespaceResponse?(
		write: NamespaceWrite,
		payload: unknown,
		signal?: AbortSignal,
	): Promise<HttpTransportResponse>;
	writeNamespace(write: NamespaceWrite, payload: unknown, signal?: AbortSignal): Promise<number>;
}

export async function prepareNamespaceReview(
	client: NamespaceTransport,
	write: NamespaceWrite,
	assertCurrent: () => void,
	signal: AbortSignal,
) {
	assertCurrent();
	signal.throwIfAborted();
	if (!isNamespaceName(write.name)) throw new ContextError("Invalid namespace name.");
	if (BUILTIN_NAMESPACES.includes(write.name) && write.verb !== "update")
		throw new ContextError(`${write.name} is a built-in namespace and cannot be created or deleted.`);
	const named = write.verb === "create" ? await client.readNamespace(write.name, signal) : undefined;
	assertCurrent();
	if (named)
		return { current: named, payload: namespaceWritePayload(write), tenantId: undefined, revision: "present" };
	const inventory = await client.readNamespaceInventory(signal);
	const current =
		write.verb === "create" ? undefined : await client.readNamespace(write.name, signal, inventory.tenantId);
	assertCurrent();
	if (inventory.names.includes(write.name) !== Boolean(current))
		throw new ContextError("Namespace inventory and object read disagree. Refresh before proceeding.");
	if (write.verb !== "create" && !current) throw new ContextError("That namespace is absent from the active tenant.");
	const payload = namespaceWritePayload(write, current);
	const tenantId = inventory.tenantId;
	const revision = createHash("sha256").update(JSON.stringify({ tenantId, current, payload })).digest("hex");
	return { current, payload, tenantId, revision };
}

export async function applyNamespaceReview(
	client: NamespaceTransport,
	write: NamespaceWrite,
	reviewedRevision: string,
	assertCurrent: () => void,
	signal: AbortSignal,
) {
	const { current, payload, tenantId, revision } = await prepareNamespaceReview(client, write, assertCurrent, signal);
	if (write.verb === "create") {
		let useInitialRead = true;
		const createOutcome: CreateOutcome = await runVerifiedCreate({
			path: NAMESPACE_PATH,
			quota: client.createQuota?.(signal),
			assertCurrent: () => {
				assertCurrent();
				signal.throwIfAborted();
				if (!current && reviewedRevision !== revision)
					throw new ContextError("The namespace target changed during approval.");
			},
			probe: async () => {
				const existing = useInitialRead
					? current
					: await client.readNamespace(
							write.name,
							AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
							tenantId,
						);
				useInitialRead = false;
				return existing ? { outcome: "present", status: 200 } : { outcome: "absent", status: 404 };
			},
			write: async () =>
				client.writeNamespaceResponse
					? client.writeNamespaceResponse(write, payload, signal)
					: { httpStatus: await client.writeNamespace(write, payload, signal) },
			verify: () =>
				pollCreateReadback(async readSignal => {
					const actual = await client.readNamespace(write.name, readSignal, tenantId);
					return actual?.description === (write.description ?? "")
						? { verified: true }
						: {
								verified: false,
								retry: true,
								reason: "The named namespace or its requested description could not be verified.",
							};
				}, signal),
		});
		return {
			confirmed: createOutcome.outcome === "created" || createOutcome.outcome === "duplicate",
			confirmation: createOutcome.message,
			inventory: undefined,
			httpStatus: createOutcome.status,
			createOutcome,
		};
	}
	if (revision !== reviewedRevision) throw new ContextError("The namespace changed during approval. Review it again.");
	assertCurrent();
	signal.throwIfAborted();
	const httpStatus = await client.writeNamespace(write, payload, signal).catch(() => undefined);
	const denied = httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408;
	const readSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
	let confirmation = "A fresh read could not verify the outcome";
	let inventory: NamespaceInventory | undefined;
	for (const delay of denied ? [0] : [0, 250, 750, 1_500, 2_500, 3_000]) {
		if (delay) await sleep(delay, undefined, { signal: readSignal }).catch(() => {});
		assertCurrent();
		if (readSignal.aborted) break;
		try {
			const [list, actual] = await Promise.all([
				client.readNamespaceInventory(readSignal),
				client.readNamespace(write.name, readSignal, tenantId),
			]);
			assertCurrent();
			if ((tenantId && list.tenantId !== tenantId) || list.names.includes(write.name) !== Boolean(actual)) continue;
			inventory = list;
			if (!actual) {
				confirmation = "A fresh read confirms the namespace is absent";
				if (write.verb === "delete") return { confirmed: !denied, confirmation, inventory, httpStatus };
			} else if (current?.uid && actual.uid !== current.uid) {
				confirmation = "A fresh read found a different namespace at that name";
				break;
			} else if (write.verb === "delete") {
				confirmation = "A fresh read confirms the namespace is still present";
			} else if (actual.description === (write.description ?? "")) {
				confirmation = "A fresh read confirms the requested namespace state";
				return { confirmed: !denied, confirmation, inventory, httpStatus };
			} else {
				confirmation = "A fresh read found the namespace with a different description";
			}
		} catch {
			// Retry only reads. A subsequent write requires a new review.
		}
	}
	return { confirmed: false, confirmation, inventory, httpStatus };
}
