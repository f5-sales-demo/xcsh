import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import type { ConsoleAccess } from "../internal-urls/console-link-types";
import fields from "../internal-urls/documented-inventory-fields.json";
import routes from "../internal-urls/documented-inventory-routes.json";

export type DocumentedInventoryField = {
	path: string;
	label: string;
	/** Required when the enclosing configuration is present. */
	required?: true;
	/** Lower values rank first. Omitted fields stay out of model input. */
	summaryPriority?: number;
} & (
	| {
			format:
				| "number"
				| "integer-string"
				| "boolean"
				| "count"
				| "map-count"
				| "duration"
				| "presence"
				| "reference"
				| "references"
				| "name"
				| "version"
				| "display-name"
				| "ip"
				| "cidr"
				| "timestamp"
				| "hostname";
	  }
	| { format: "enum"; values: readonly string[] }
);

type DocumentedInventoryRoute = {
	path: string;
	operation: string;
	consoleDetailRoutes?: Readonly<Partial<Record<ConsoleAccess, string>>>;
};

export const documentedInventoryRoutes: Readonly<Record<string, DocumentedInventoryRoute>> = routes;
export const documentedInventoryFields = fields as Readonly<Record<string, readonly DocumentedInventoryField[]>>;

export function documentedInventoryReportContract(route: ConsoleInventoryRoute | undefined) {
	if (!route || route.scope.kind === "tenant" || route.reader?.kind !== "collection" || route.reader.arrayField)
		return;
	const entry = documentedInventoryRoutes[route.id];
	if (!entry || entry.path !== `${route.reader.path}/{name}`) return;
	const reportFields = documentedInventoryFields[entry.operation];
	if (reportFields?.length) return { ...entry, fields: reportFields };
}
