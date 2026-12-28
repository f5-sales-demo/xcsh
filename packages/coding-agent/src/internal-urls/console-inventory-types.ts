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
			evidence: "crosswalk" | "fixed-variant" | "operation";
			reportsSystemMetadata?: true;
	  }
	| { kind: "http-load-balancers" | "namespaces" | "openapi-files"; operation: string }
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
	reader?: ConsoleInventoryReader;
	unavailable?: string;
}

export interface InventoryNavigationNode {
	segment: string;
	label: string;
	routeId?: string;
	children?: InventoryNavigationNode[];
}
