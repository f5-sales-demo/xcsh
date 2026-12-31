import type { IamCollection } from "../services/xcsh-iam-paths";
import type { ConsoleAccess } from "./console-link-types";

export type InventoryRouteScope = { kind: "namespace" } | { kind: "fixed"; namespace: string } | { kind: "tenant" };

export type ConsoleInventoryReader = {
	modes: readonly ConsoleAccess[];
} & (
	| {
			kind: "collection";
			path: string;
			operation: string;
			evidence: "crosswalk" | "fixed-variant" | "operation" | "console-swagger";
			schemaSha256?: string;
			reportsSystemMetadata?: true;
			arrayField?: "label_key" | "label";
			detail?: { operation: string; objectKind: string };
	  }
	| { kind: "http-load-balancers" | "namespaces"; operation: string }
	| { kind: "openapi-files"; path: string; operation: string }
	| { kind: "reports-history"; path: string; operation: string }
	| { kind: "iam"; collection: IamCollection }
	| { kind: "quotas" }
	| { kind: "support" }
);

export interface ConsoleInventoryRoute {
	id: string;
	label: string;
	workspace: string | null;
	breadcrumbs: string[];
	aliases: string[];
	scope: InventoryRouteScope;
	consoleLinks: Record<ConsoleAccess, string | null>;
	/** Verified alternate destination for the inventory list link. */
	consoleListRoute?: string;
	reader?: ConsoleInventoryReader;
	/** Object drawers are reached by selecting an inventory row. */
	detailRoute?: string;
	resource?: string;
	unavailable?: string;
}

export interface InventoryNavigationNode {
	segment: string;
	label: string;
	routeId?: string;
	children?: InventoryNavigationNode[];
}
