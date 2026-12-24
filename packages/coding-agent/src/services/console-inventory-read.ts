import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import {
	ConsoleInventoryError,
	checkInventoryResponse,
	type InventorySubject,
	projectConsoleRows,
	readConsoleCollection,
} from "./console-inventory";
import type { ContextExecutionSnapshot, isUnchangedConsoleExecution } from "./context-execution";
import type { InventoryQuery, InventoryResults } from "./http-load-balancer-inventory";
import { queryTenantQuotas } from "./tenant-quotas";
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
			const response = await client.readConsoleInventory(route.id, query.namespace, signal);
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
