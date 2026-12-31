import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import { consoleApiIdentity } from "../internal-urls/console-links";
import { apiFields, hasContinuation } from "../tools/xcsh-api-presentation";
import {
	ConsoleInventoryError,
	type ConsoleRow,
	checkInventoryResponse,
	healthCheckSpecRequired,
	INVENTORY_CREDENTIALS_PATH,
	type InventoryResponse,
	type InventorySubject,
	inventoryCollectionRows,
	inventoryRowKey,
	inventoryTenantMatches,
	isHealthCheckRoute,
	isOriginPoolRoute,
	isSharedInventory,
	namedInventoryItem,
	projectConsoleRows,
	readConsoleCollection,
	resolveInventoryScope,
	scopedInventoryItem,
} from "./console-inventory";
import type { ContextExecutionSnapshot, isUnchangedConsoleExecution } from "./context-execution";
import { healthCheckMetadataColumns } from "./health-check-inventory";
import { type InventoryQuery, type InventoryResults, isInventoryObjectName } from "./http-load-balancer-inventory";
import { inventoryConfigurationRequested, inventoryConfigurationSchema } from "./inventory-configuration";
import { readOriginPoolInventory } from "./origin-pool-inventory-read";
import { sharedInventorySpecRequested } from "./shared-configuration-inventory";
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
	if (
		isSharedInventory(route) &&
		(query.namespaceScope === "all" || resolveInventoryScope(route, query.namespace).error)
	)
		throw new ConsoleInventoryError("failed", "The requested scope does not match this Console destination.");
	switch (route.reader?.kind) {
		case "openapi-files":
			return readOpenApiInventory(client, query, { ...subject, namespace: query.namespace }, signal);
		case "reports-history":
			return readReportsHistory(
				await client.readConsoleReportsHistory(route.id, query.namespace, signal),
				query,
				subject,
				signal,
			);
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
			if (route.reader.arrayField) {
				const response = await client.readConsoleInventory(route.id, query.namespace, signal);
				return readInventoryLabels(response, route.reader.arrayField, query, subject, signal);
			}
			if (route.reader.path === INVENTORY_CREDENTIALS_PATH)
				return readCredentialInventory(
					await client.readConsoleInventory(route.id, query.namespace, signal),
					query,
					subject,
					signal,
				);
			const healthCheck = isHealthCheckRoute(route);
			const name = query.filters.exactName;
			if (healthCheck && isInventoryObjectName(name)) {
				const path = `${route.reader.path.replace("{namespace}", query.namespace)}/${name}`;
				const object = namedInventoryItem(await client.readGuidanceObject(path, signal), subject, name);
				const { rows, incomplete } = inventoryCollectionRows(object ? [object] : [], query, subject, true);
				return projectConsoleRows(rows, query, incomplete, subject.secrets, subject.contextUsername);
			}
			if (route.reader.detail && isInventoryObjectName(name))
				return readConsoleInventoryObject(route, query, client, subject, name, signal);
			const systemMetadata = query.columns.some(
				id =>
					id === "creatorId" ||
					id === "createdAt" ||
					id === "modifiedAt" ||
					(healthCheck && healthCheckMetadataColumns.some(field => field.id === id)),
			);
			const needsSpec =
				(healthCheck && healthCheckSpecRequired(query)) || sharedInventorySpecRequested(route, query.columns);
			const disclosure =
				!isSharedInventory(route) &&
				inventoryConfigurationRequested(query.columns) &&
				!!inventoryConfigurationSchema(route.reader.path, route.reader.operation);
			const read = (spec: boolean) =>
				client.readConsoleInventory(route.id, query.namespace, signal, { systemMetadata, spec });
			let response = await read(needsSpec || disclosure);
			if (
				((disclosure && !needsSpec) || sharedInventorySpecRequested(route, query.columns)) &&
				(response.invalidBody || response.status !== 200)
			) {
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
			const rows = report.rows.map(row => ({
				...row,
				name: row.key,
				usage: row.used,
				[inventoryRowKey]: JSON.stringify([row.category, row.key]),
			}));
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
	if (isSharedInventory(route) && route.reader?.kind === "collection" && route.reader.detail) {
		const object = checkedSharedInventoryObject(response, route.reader.detail.objectKind, name, subject);
		const { rows, incomplete } = inventoryCollectionRows(object ? [object] : [], query, subject, true);
		return projectConsoleRows(rows, query, incomplete, subject.secrets, subject.contextUsername);
	}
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

export function checkedSharedInventoryObject(
	response: InventoryResponse,
	kind: string,
	name: string,
	subject: InventorySubject,
) {
	if (response.status === 404) return;
	checkInventoryResponse(response.status);
	const object = scopedInventoryItem(response.body, subject);
	const spec = apiFields(object?.item.spec);
	if (
		response.invalidBody ||
		!object ||
		object.name !== name ||
		object.metadata?.namespace !== subject.namespace ||
		[object.item.kind, object.metadata?.kind].some(value => value != null && value !== kind) ||
		!spec
	)
		throw new ConsoleInventoryError("failed", "XC returned an invalid or mismatched named inventory object.");
	return { ...object, spec };
}

function checkedArrayBody(response: InventoryResponse, subject: InventorySubject, signal: AbortSignal) {
	signal.throwIfAborted();
	checkInventoryResponse(response.status);
	const body = apiFields(response.body);
	if (response.invalidBody || !body)
		throw new ConsoleInventoryError("failed", "XC returned an invalid inventory response.");
	if (
		!inventoryTenantMatches(subject, body.tenant) ||
		(body.namespace != null && body.namespace !== subject.namespace)
	)
		throw new ConsoleInventoryError("failed", "XC returned inventory for a different scope.");
	return body;
}

function arrayReadIncomplete(body: Record<string, unknown>) {
	return (
		hasContinuation(body) ||
		body.partial === true ||
		body.has_more === true ||
		(body.errors != null && (!Array.isArray(body.errors) || body.errors.length > 0))
	);
}

function readCredentialInventory(
	response: InventoryResponse,
	query: InventoryQuery,
	subject: InventorySubject,
	signal: AbortSignal,
) {
	const body = checkedArrayBody(response, subject, signal);
	if (!Array.isArray(body.items))
		throw new ConsoleInventoryError("failed", "XC returned an invalid Credentials response.");
	const rows: ConsoleRow[] = [];
	for (const item of body.items) {
		const entry = scopedInventoryItem(item, subject);
		if (!entry) continue;
		const raw = entry.item;
		const timestamp = (value: unknown) =>
			typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))
				? value
				: undefined;
		rows.push({
			name: entry.name,
			namespace: entry.namespace,
			type: raw.type,
			userEmail: raw.user_email,
			createdAt: timestamp(raw.create_timestamp),
			expiryAt: timestamp(raw.expiry_timestamp),
			active: typeof raw.active === "boolean" ? raw.active : undefined,
		});
	}
	return projectConsoleRows(
		rows,
		query,
		arrayReadIncomplete(body) || rows.length !== body.items.length,
		subject.secrets,
	);
}

function readInventoryLabels(
	response: InventoryResponse,
	field: "label_key" | "label",
	query: InventoryQuery,
	subject: InventorySubject,
	signal: AbortSignal,
) {
	const body = checkedArrayBody(response, subject, signal);
	const entries = body[field];
	if (!Array.isArray(entries))
		throw new ConsoleInventoryError("failed", "XC returned an invalid Known Labels response.");
	const rows = new Map<string, ConsoleRow>();
	let incomplete = arrayReadIncomplete(body);
	for (const entry of entries) {
		const row = apiFields(entry);
		const key = row?.key;
		const value = field === "label" ? row?.value : undefined;
		if (
			typeof key !== "string" ||
			!key.trim() ||
			key.length > 1024 ||
			(field === "label" && (typeof value !== "string" || value.length > 1024)) ||
			!inventoryTenantMatches(subject, row?.tenant) ||
			(row?.namespace != null && row.namespace !== subject.namespace)
		) {
			incomplete = true;
			continue;
		}
		const id = JSON.stringify([key, value]);
		const projected = {
			name: value === undefined ? key : key + "=" + value,
			labelKey: key,
			labelValue: value,
			description: row?.description,
			[inventoryRowKey]: id,
		};
		if (rows.has(id)) {
			incomplete ||= rows.get(id)?.description !== projected.description;
			continue;
		}
		rows.set(id, projected);
	}
	return projectConsoleRows([...rows.values()], query, incomplete, subject.secrets);
}

function readReportsHistory(
	response: InventoryResponse,
	query: InventoryQuery,
	subject: InventorySubject,
	signal: AbortSignal,
) {
	const body = checkedArrayBody(response, subject, signal);
	const keys = ["reports_list", "reports", "items"] as const;
	const entries = keys.flatMap(key => (Array.isArray(body[key]) ? [body[key]] : []));
	if (!entries.length || keys.some(key => body[key] != null && !Array.isArray(body[key])))
		throw new ConsoleInventoryError("failed", "XC returned an invalid Reports History response.");
	const rows = new Map<string, ConsoleRow>();
	let incomplete = arrayReadIncomplete(body);
	for (const values of entries) {
		for (const entry of values) {
			const object = scopedInventoryItem(entry, subject);
			const spec = apiFields(object?.item.spec ?? object?.item.get_spec) ?? object?.item;
			if (!object || !spec) {
				incomplete = true;
				continue;
			}
			const status = spec.report_generation_status;
			const delivery = spec.report_delivery_status;
			const sent = spec.sent_time;
			const row = {
				name: object.name,
				reportStatus: typeof status === "string" && /^[A-Z_0-9]+$/.test(status) ? status : undefined,
				deliveryStatus: typeof delivery === "string" && /^[A-Z_0-9]+$/.test(delivery) ? delivery : undefined,
				sentAt: typeof sent === "string" && Number.isFinite(Date.parse(sent)) ? sent : undefined,
			};
			const previous = rows.get(object.name);
			if (previous) {
				for (const field of ["reportStatus", "deliveryStatus", "sentAt"] as const)
					incomplete ||=
						previous[field] !== undefined && row[field] !== undefined && previous[field] !== row[field];
			} else rows.set(object.name, row);
		}
	}
	return projectConsoleRows([...rows.values()], query, incomplete, subject.secrets);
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
				if (file != null) {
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
