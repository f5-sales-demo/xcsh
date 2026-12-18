export const BUILTIN_NAMESPACES: readonly string[] = ["default", "system", "shared"];
export const NAMESPACE_PATH = "/api/web/namespaces";

export function isNamespaceName(value: unknown): value is string {
	return typeof value === "string" && /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(value);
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
	if (!sub && isNamespaceName(first) && !rest) return { verb: "use", name: first };
	if (sub && sub.name !== "list") {
		const [name, flags = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest)?.slice(1) ?? [];
		if (isNamespaceName(name)) {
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
