import type { AutocompleteItem } from "@f5-sales-demo/pi-tui";
import navigation from "../internal-urls/console-inventory-navigation.generated.json";
import type { InventoryNavigationNode } from "../internal-urls/console-inventory-types";
import type { ConsoleAccess } from "../internal-urls/console-link-types";
import {
	consoleInventoryRoute,
	isOriginPoolRoute,
	parseInventoryOptions,
	supportsInventoryNameFilter,
} from "../services/console-inventory";
import { isNamespaceName } from "../services/xcsh-namespace";

export type { InventoryNavigationNode } from "../internal-urls/console-inventory-types";
export const inventoryNavigation: readonly InventoryNavigationNode[] = navigation;

export function findInventoryPath(tokens: readonly string[]): InventoryNavigationNode[] | undefined {
	const path: InventoryNavigationNode[] = [];
	let nodes = inventoryNavigation;
	for (const token of tokens) {
		const node = nodes.find(node => node.segment === token);
		if (!node) return undefined;
		path.push(node);
		nodes = node.children ?? [];
	}
	return path;
}

export function inventoryRowsUnavailable(node: InventoryNavigationNode, mode: ConsoleAccess): boolean {
	return Boolean(node.routeId && !consoleInventoryRoute(node.routeId)?.reader?.modes.includes(mode));
}

const namespaceFlag = "--namespace";
const allNamespacesFlag = "--all-namespaces";

export function parseInventoryPath(args: string) {
	const flagIndex = args.search(/(?:^|\s)--/);
	const prefix = (flagIndex < 0 ? args : args.slice(0, flagIndex)).trim();
	const tokens = prefix ? prefix.split(/\s+/) : [];
	const path = findInventoryPath(tokens);
	if (!path) return undefined;
	const node = path.at(-1);
	const route = node?.routeId ? consoleInventoryRoute(node.routeId) : undefined;
	const options = parseInventoryOptions(route, flagIndex < 0 ? "" : args.slice(flagIndex).trim());
	if (options) return { path, route, ...options };
}

type InventoryCompletionContext = { mode?: ConsoleAccess; namespace?: string | null };

function completion(
	value: string,
	label: string,
	argumentCompletion: AutocompleteItem["argumentCompletion"],
	description?: string,
): AutocompleteItem {
	return { value, label, description, argumentCompletion, unselectedEnter: "submit-typed" };
}

export function completeInventoryArguments(
	prefix: string,
	{ mode = "direct", namespace }: InventoryCompletionContext = {},
): AutocompleteItem[] | null {
	const parts = prefix.trimStart().split(/\s+/);
	const fragment = parts.pop()!;
	const flagIndex = parts.findIndex(part => part.startsWith("-"));
	const tokens = flagIndex < 0 ? parts : parts.slice(0, flagIndex);
	const path = findInventoryPath(tokens);
	if (!path) return null;
	const node = path.at(-1);
	const route = node?.routeId ? consoleInventoryRoute(node.routeId) : undefined;
	const base = tokens.length ? `${tokens.join(" ")} ` : "";
	if (flagIndex >= 0) {
		return route?.scope.kind === "namespace" &&
			parts.length === flagIndex + 1 &&
			parts[flagIndex] === namespaceFlag &&
			namespace &&
			isNamespaceName(namespace) &&
			namespace.startsWith(fragment)
			? [completion(`${base}${namespaceFlag} ${namespace}`, namespace, "submit", "Active namespace")]
			: null;
	}

	const nodes = node ? (node.children ?? []) : inventoryNavigation;
	const items = nodes
		.filter(child => child.segment.startsWith(fragment))
		.map(child => {
			const branch = Boolean(child.children?.length);
			return completion(
				`${base}${child.segment}${branch ? " " : ""}`,
				child.label,
				branch ? "continue" : "submit",
				inventoryRowsUnavailable(child, mode) ? "Rows unavailable" : undefined,
			);
		});
	if (!node) {
		for (const option of ["routes", "columns", "details", "--route"]) {
			if (!option.startsWith(fragment)) continue;
			const takesArgument = option === "--route";
			items.push(completion(option + (takesArgument ? " " : ""), option, takesArgument ? "continue" : "submit"));
		}
	}
	if (route?.scope.kind === "namespace") {
		if (namespaceFlag.startsWith(fragment))
			items.push(completion(`${base}${namespaceFlag} `, namespaceFlag, "continue", "Read one namespace"));
		if (allNamespacesFlag.startsWith(fragment))
			items.push(completion(base + allNamespacesFlag, allNamespacesFlag, "submit", "Read all namespaces"));
	}
	if (supportsInventoryNameFilter(route)) {
		const flags = ["--name", "--filter"];
		if (isOriginPoolRoute(route)) flags.push("--for-load-balancer", "--show-load-balancers");
		for (const flag of flags)
			if (flag.startsWith(fragment)) items.push(completion(base + flag + " ", flag, "continue"));
	}
	return items.length ? items : null;
}
