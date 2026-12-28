import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { apiFields } from "../tools/xcsh-api-presentation";
import {
	ConsoleInventoryError,
	type ConsoleRow,
	type InventorySubject,
	namedInventoryItem,
	projectConsoleRows,
	scopedInventoryCollection,
} from "./console-inventory";
import { type InventoryQuery, isInventoryObjectName } from "./http-load-balancer-inventory";
import { APP_FIREWALL_PATH, enforcementMode, policyServerMatch } from "./waap-inventory-fields";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Scope = InventorySubject & { namespace: string };
type FileIdentity = { namespace: string; name: string };
type Version = { version: string; created: string; description?: string; latest: boolean };
export type OpenApiFile = FileIdentity & { versions: Version[]; origin: string };

export async function readWaapProfileInventory(
	client: Pick<XCSHApiClient, "readConsoleInventory" | "readConsoleInventoryObject">,
	route: ConsoleInventoryRoute,
	query: InventoryQuery,
	scope: Scope,
	signal: AbortSignal,
) {
	const name = query.filters.exactName;
	const named = name !== undefined;
	let collection: ReturnType<typeof scopedInventoryCollection>;
	if (named) {
		if (!isInventoryObjectName(name)) throw new ConsoleInventoryError("failed", "Give an exact resource name.");
		const response = await client.readConsoleInventoryObject(route.id, scope.namespace, name, signal);
		signal.throwIfAborted();
		const item = namedInventoryItem(response, scope, name);
		collection = { verified: item ? [item] : [], incomplete: false };
	} else {
		const response = await client.readConsoleInventory(route.id, scope.namespace, signal, { spec: true });
		collection = scopedInventoryCollection(response, scope, signal);
	}
	let incomplete = collection.incomplete;
	const rows: ConsoleRow[] = [];
	const firewall = route.reader?.kind === "collection" && route.reader.path === APP_FIREWALL_PATH;
	for (const { item, name, namespace, metadata } of collection.verified) {
		if ((item.namespace ?? metadata?.namespace) !== scope.namespace || !isInventoryObjectName(name)) {
			incomplete = true;
			continue;
		}
		const spec = apiFields(named ? item.spec : item.get_spec);
		const row: ConsoleRow = { name, namespace, description: metadata?.description ?? item.description };
		if (firewall) {
			row.enforcementMode = spec && enforcementMode(spec);
			incomplete ||= row.enforcementMode === undefined;
		} else {
			const match = spec && policyServerMatch(spec);
			row.serverMatch = match?.[0] === "Exact server name" ? match[1] : match?.[0];
			row.ruleCount = Array.isArray(spec?.rules) ? spec.rules.length : undefined;
			incomplete ||= row.serverMatch === undefined || row.ruleCount === undefined;
		}
		rows.push(row);
	}
	return projectConsoleRows(rows, query, incomplete, scope.secrets);
}

const swaggerVersionPath =
	/^\/api\/object_store\/namespaces\/([a-z0-9-]+)\/stored_objects\/swagger\/([a-z0-9_.-]+)\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})$/;

export function openApiVersionIdentity(value: unknown, origin: string, allowRelative = false) {
	if (typeof value !== "string") return;
	// Match the raw path to reject query strings, fragments and normalized traversal.
	const path = value.startsWith(`${origin}/`) ? value.slice(origin.length) : allowRelative ? value : "";
	const match = swaggerVersionPath.exec(path);
	if (!match || !isNamespaceName(match[1]) || !isInventoryObjectName(match[2])) return;
	return { namespace: match[1]!, name: match[2]!, version: match[3]! };
}

export async function readOpenApiCatalog(
	client: Pick<XCSHApiClient, "readOpenApiFiles">,
	scope: Scope,
	signal: AbortSignal,
	exact?: FileIdentity,
) {
	signal.throwIfAborted();
	const response = await client.readOpenApiFiles(scope.namespace, signal, exact);
	signal.throwIfAborted();
	if (exact && response.status === 404) return { files: [], incomplete: false };
	const collection = scopedInventoryCollection(response, { ...scope, namespace: undefined }, signal);
	let incomplete = collection.incomplete;
	const files: OpenApiFile[] = [];
	const accepted = new Set<string>();
	const duplicates = new Set<string>();
	for (const { item, name } of collection.verified) {
		const [owner, file, extra] = name.split("/");
		if (!Array.isArray(item.versions) || item.versions.length === 0 || extra !== undefined) {
			incomplete = true;
			continue;
		}
		const versions: Version[] = [];
		const seen = new Set<string>();
		const reportedName = file ?? owner;
		let namespace: string | undefined = file === undefined ? undefined : owner;
		for (const value of item.versions) {
			const version = apiFields(value);
			const ref = openApiVersionIdentity(version?.url, response.origin);
			if (
				!version ||
				!ref ||
				ref.name !== reportedName ||
				(namespace !== undefined && ref.namespace !== namespace) ||
				ref.version !== version.version ||
				(ref.namespace !== scope.namespace && ref.namespace !== "shared") ||
				(exact && (ref.namespace !== exact.namespace || ref.name !== exact.name)) ||
				seen.has(ref.version)
			)
				break;
			namespace = ref.namespace;
			seen.add(ref.version);
			const created = version.creation_timestamp;
			versions.push({
				version: ref.version,
				created: typeof created === "string" && Number.isFinite(Date.parse(created)) ? created : "",
				description: typeof version.description === "string" ? version.description : undefined,
				latest: version.latest_version === true,
			});
		}
		if (!namespace || !reportedName || versions.length !== item.versions.length) {
			incomplete = true;
			continue;
		}
		const key = `${namespace}/${reportedName}`;
		if (accepted.has(key)) {
			duplicates.add(key);
			incomplete = true;
			continue;
		}
		accepted.add(key);
		files.push({ namespace, name: reportedName, versions, origin: response.origin });
	}
	if (exact && incomplete)
		throw new ConsoleInventoryError("failed", "XC returned incomplete or mismatched OpenAPI file metadata.");
	return { files: files.filter(file => !duplicates.has(`${file.namespace}/${file.name}`)), incomplete };
}

export function latestOpenApiVersion(versions: readonly Version[]) {
	const latest = versions.filter(version => version.latest);
	return latest.length === 1 ? latest[0] : undefined;
}

export async function readOpenApiInventory(
	client: Pick<XCSHApiClient, "readOpenApiFiles">,
	query: InventoryQuery,
	scope: Scope,
	signal: AbortSignal,
) {
	const name = query.filters.exactName;
	let files: OpenApiFile[];
	let incomplete: boolean;
	if (name !== undefined) {
		if (!isInventoryObjectName(name)) throw new ConsoleInventoryError("failed", "Give an exact file name.");
		const owners = [...new Set([scope.namespace, "shared"])];
		const results = await Promise.allSettled(
			owners.map(namespace => readOpenApiCatalog(client, scope, signal, { namespace, name })),
		);
		signal.throwIfAborted();
		const reads = results.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
		if (!reads.length) {
			const error = results.find(result => result.status === "rejected");
			throw error?.reason ?? new ConsoleInventoryError("failed", "The OpenAPI file read did not complete.");
		}
		files = reads.flatMap(read => read.files);
		incomplete = reads.length !== owners.length;
	} else {
		({ files, incomplete } = await readOpenApiCatalog(client, scope, signal));
	}
	const rows = files.map(file => {
		const latest = latestOpenApiVersion(file.versions);
		const lastUpdated = file.versions.reduce(
			(date, version) => (!date || Date.parse(version.created) > Date.parse(date) ? version.created : date),
			"",
		);
		return {
			name: file.name,
			namespace: file.namespace,
			versionCount: file.versions.length,
			lastUpdated,
			description: latest?.description,
		};
	});
	const projected = projectConsoleRows(rows, query, incomplete, scope.secrets, undefined, true);
	// Use the same projection to bind row names when a custom table omits Name.
	const nameOnly = projectConsoleRows(rows, { ...query, columns: ["name"] }, incomplete, scope.secrets);
	return { ...projected, rowNames: nameOnly.rows.map(([name]) => name ?? "") };
}
