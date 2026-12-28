import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { consoleApiIdentity } from "../internal-urls/console-links";
import {
	ConsoleInventoryError,
	checkInventoryResponse,
	healthCheckSpecRequired,
	type InventorySubject,
	inventoryCollectionRows,
	isHealthCheckRoute,
	isOriginPoolRoute,
	namedInventoryItem,
	projectConsoleRows,
	readConsoleCollection,
} from "./console-inventory";
import type { ContextExecutionSnapshot, isUnchangedConsoleExecution } from "./context-execution";
import { healthCheckMetadataColumns } from "./health-check-inventory";
import { type InventoryQuery, type InventoryResults, isInventoryObjectName } from "./http-load-balancer-inventory";
import { inventoryConfigurationRequested, inventoryConfigurationSchema } from "./inventory-configuration";
import { readOriginPoolInventory } from "./origin-pool-inventory-read";
import { queryTenantQuotas } from "./tenant-quotas";
import { isWaapProfilePath } from "./waap-inventory-fields";
import { readOpenApiInventory, readWaapProfileInventory } from "./waap-inventory-read";
import type { XCSHApiClient } from "./xcsh-api-client";
import { parseIamInventory } from "./xcsh-iam";
import { iamListPath } from "./xcsh-iam-paths";
import { SupportService } from "./xcsh-support";

export async function readConsoleInventoryRoute(
	route: ConsoleInventoryRoute,
	query: InventoryQuery,
	client: XCSHApiClient,
	subject: InventorySubject,
	settings: Parameters<typeof isUnchangedConsoleExecution>[0],
	execution: ContextExecutionSnapshot,
	signal: AbortSignal,
): Promise<InventoryResults> {
	switch (route.reader?.kind) {
		case "openapi-files":
			return readOpenApiInventory(client, query, { ...subject, namespace: query.namespace }, signal);
		case "namespaces": {
			const inventory = await client.readNamespaceInventory(signal);
			return projectConsoleRows(
				inventory.names.map(name => ({ name })),
				query,
				false,
				subject.secrets,
			);
		}
		case "collection": {
			if (isOriginPoolRoute(route)) return readOriginPoolInventory(client, route, query, subject, signal);
			if (isWaapProfilePath(route.reader.path))
				return readWaapProfileInventory(client, route, query, { ...subject, namespace: query.namespace }, signal);
			const healthCheck = isHealthCheckRoute(route);
			const name = query.filters.exactName;
			if (healthCheck && isInventoryObjectName(name)) {
				const path = `${route.reader.path.replace("{namespace}", query.namespace)}/${name}`;
				const object = namedInventoryItem(await client.readGuidanceObject(path, signal), subject, name);
				const { rows, incomplete } = inventoryCollectionRows(object ? [object] : [], query, subject, true);
				return projectConsoleRows(rows, query, incomplete, subject.secrets, subject.contextUsername);
			}
			const systemMetadata = query.columns.some(
				id =>
					id === "creatorId" ||
					id === "createdAt" ||
					id === "modifiedAt" ||
					(healthCheck && healthCheckMetadataColumns.some(field => field.id === id)),
			);
			const needsSpec = healthCheck && healthCheckSpecRequired(query);
			const disclosure =
				inventoryConfigurationRequested(query.columns) &&
				!!inventoryConfigurationSchema(route.reader.path, route.reader.operation);
			const read = (spec: boolean) =>
				client.readConsoleInventory(route.id, query.namespace, signal, { systemMetadata, spec });
			let response = await read(needsSpec || disclosure);
			if (disclosure && !needsSpec && (response.status !== 200 || response.invalidBody)) {
				signal.throwIfAborted();
				response = await read(false);
			}
			return readConsoleCollection(response, query, subject, signal);
		}
		case "iam": {
			const { collection } = route.reader;
			const response = await client.readIam(iamListPath(collection, false), crypto.randomUUID(), signal);
			checkInventoryResponse(response.status);
			const result = parseIamInventory(collection, response.body);
			if (response.invalidBody || result.completeness === "unavailable")
				throw new ConsoleInventoryError("failed", "XC returned an invalid IAM collection.");
			return projectConsoleRows(result.rows, query, result.completeness !== "complete", subject.secrets);
		}
		case "quotas": {
			const result = await queryTenantQuotas(execution, {}, undefined, signal);
			if (!("report" in result)) throw new ConsoleInventoryError("failed", "Quota usage is unavailable.");
			const { report } = result;
			checkInventoryResponse(report.usage.status);
			const rows = report.rows.map(row => ({ ...row, name: row.key, usage: row.used }));
			return projectConsoleRows(
				rows,
				query,
				report.completeness !== "Complete for the returned counters",
				subject.secrets,
			);
		}
		case "support": {
			try {
				const result = await new SupportService(settings, execution).execute({ action: "list" }, signal);
				const rows = result.cases.map(item => ({ ...item, name: item.caseId ?? item.objectName }));
				return projectConsoleRows(rows, query, result.partial, subject.secrets);
			} catch (error) {
				if (error instanceof Error && /\(HTTP (?:401|403)\)\.$/.test(error.message))
					throw new ConsoleInventoryError("denied", "Access to this inventory was denied.");
				throw error;
			}
		}
		default:
			throw new ConsoleInventoryError("failed", "This Console destination has no collection reader.");
	}
}

export async function readConsoleInventoryObject(
	route: ConsoleInventoryRoute,
	query: InventoryQuery,
	client: XCSHApiClient,
	subject: InventorySubject,
	name: string,
	signal: AbortSignal,
): Promise<InventoryResults> {
	const response = await client.readConsoleInventoryObject(route.id, query.namespace, name, signal);
	signal.throwIfAborted();
	checkInventoryResponse(response.status);
	if (response.invalidBody || !consoleApiIdentity(response.path, response.body))
		throw new ConsoleInventoryError("failed", "XC could not verify the requested object identity.");
	const body = response.body as Record<string, unknown>;
	const rows = readConsoleCollection(
		{ status: response.status, body: { items: [{ ...body, get_spec: body.spec }] } },
		query,
		subject,
		signal,
	);
	if (rows.matched !== 1) throw new ConsoleInventoryError("failed", "XC could not verify the requested object scope.");
	return rows;
}

// Enumerate the active tenant once, then run bounded batches of the existing namespace readers.
export async function readInventoryAcrossNamespaces(
	client: Pick<XCSHApiClient, "readNamespaceInventory">,
	read: (namespace: string, tenantId?: string) => Promise<InventoryResults>,
	checkCurrent: () => void,
	signal: AbortSignal,
): Promise<InventoryResults> {
	checkCurrent();
	signal.throwIfAborted();
	const { names, tenantId } = await client.readNamespaceInventory(signal);
	checkCurrent();
	signal.throwIfAborted();
	const rowNamespaces: string[] = [];
	const verifiedFiles = new Map<string, (string | null)[]>();
	const result: InventoryResults = {
		rows: [],
		rowNamespaces,
		matched: 0,
		examined: 0,
		unclassified: 0,
		incomplete: false,
	};
	let failures = 0;
	let firstFailure: unknown;
	const concurrency = 4;
	for (let offset = 0; offset < names.length; offset += concurrency) {
		checkCurrent();
		signal.throwIfAborted();
		const batch = await Promise.allSettled(
			names.slice(offset, offset + concurrency).map(name => read(name, tenantId)),
		);
		checkCurrent();
		signal.throwIfAborted();
		for (const [index, outcome] of batch.entries()) {
			if (outcome.status === "rejected") {
				failures++;
				firstFailure ??= outcome.reason;
				continue;
			}
			const inventory = outcome.value;
			if (inventory.rowConfigurations) result.rowConfigurations ??= result.rows.map(() => null);
			for (const [rowIndex, row] of inventory.rows.entries()) {
				const namespace = inventory.rowNamespaces?.[rowIndex] || names[offset + index]!;
				const file = inventory.rowNames?.[rowIndex];
				if (file !== undefined) {
					result.rowNames ??= [];
					const key = namespace + "/" + file;
					const previous = verifiedFiles.get(key);
					if (previous) {
						result.incomplete ||= previous.some((cell, id) => cell !== row[id]);
						continue;
					}
					verifiedFiles.set(key, row);
					result.rowNames.push(file);
				}
				result.rows.push(row);
				rowNamespaces.push(namespace);
				result.rowConfigurations?.push(inventory.rowConfigurations?.[rowIndex] ?? null);
			}
			result.matched += inventory.matched;
			result.examined += inventory.examined;
			result.unclassified += inventory.unclassified;
			result.incomplete ||= inventory.incomplete;
		}
	}
	if (result.rowNames) result.matched = result.rows.length;
	if (failures && failures === names.length) throw firstFailure;
	if (failures) {
		result.incomplete = true;
		result.namespaceFailures = failures;
	}
	return result;
}
