import type { ConsoleInventoryRoute, InventoryNavigationNode } from "../src/internal-urls/console-inventory-types";

type NavigationCatalog = {
	workspaces: { id: string; label: string }[];
	routes: { id: string; template: string; assertions: { file: string; field: string }[] }[];
	controls: {
		label: string;
		workspace: string | null;
		type: string;
		menu_path?: string[];
		destinations: Record<string, string | null | undefined>;
		parent: { label?: string };
	}[];
};

const slug = (label: string) =>
	label
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
const title = (segment: string) => segment.replace(/[_-]+/g, " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());
const isHeading = (label: string) =>
	["manage", "overview", "workspace-sidebar", "your-workspaces"].includes(slug(label));
const pathSegments = (template: string) =>
	template
		.replace(/^\/web\/workspaces\/[^/]+\/?/, "")
		.replace(/^namespaces\/[^/]+\/?/, "")
		.split("/")
		.filter(Boolean);

export function projectConsoleInventoryNavigation(
	catalog: NavigationCatalog,
	inventory: readonly ConsoleInventoryRoute[],
): InventoryNavigationNode[] {
	const workspaceLabels = new Map(catalog.workspaces.map(workspace => [workspace.id, workspace.label]));
	const sources = new Map(catalog.routes.map(route => [route.id, route]));
	const byTemplate = new Map(inventory.map(route => [sources.get(route.id)!.template, route]));
	const sidebar = new Map<string, string[]>();
	const menuPaths = new Map<string, string[]>();
	const templateLabels = new Map<string, string>();
	const templateKey = (workspace: string | null, segments: string[]) => `${workspace}/${segments.join("/")}`;
	for (const control of catalog.controls) {
		if (control.type !== "link") continue;
		const parents = control.parent.label?.split(/\s*›\s*/);
		for (const id of new Set(Object.values(control.destinations))) {
			const source = id && sources.get(id);
			if (!source || !id) continue;
			if (control.menu_path && !menuPaths.has(id)) menuPaths.set(id, control.menu_path.slice(1));
			if (!parents || parents.includes("Your workspaces")) continue;
			const labels = [...parents, control.label];
			if (!sidebar.has(id) && source && control.workspace === byTemplate.get(source.template)?.workspace)
				sidebar.set(id, labels);
			const segments = pathSegments(source.template);
			if (segments.length !== labels.length) continue;
			for (const [index, label] of labels.entries()) {
				const key = templateKey(control.workspace, segments.slice(0, index + 1));
				if (!templateLabels.has(key)) templateLabels.set(key, label);
			}
		}
	}

	const candidates = inventory.map(route => {
		const source = sources.get(route.id)!;
		const variant =
			route.scope.kind === "fixed"
				? byTemplate.get(source.template.replace(`/namespaces/${route.scope.namespace}/`, "/namespaces/{ns}/"))
				: undefined;
		const menuSource = variant ? sources.get(variant.id)! : source;
		const segments = pathSegments(menuSource.template);
		const recorded =
			menuPaths.get(menuSource.id) ??
			menuSource.assertions
				.find(
					assertion =>
						assertion.file === "catalog/navigation/console-tree.yaml" &&
						assertion.field.startsWith(`${route.workspace}/`),
				)
				?.field.split("/")
				.slice(1);
		const breadcrumbs = (variant ?? route).breadcrumbs.slice(1, -1);
		const observed = sidebar.get(route.id) ?? (variant && sidebar.get(variant.id));
		const fallbackGroups = segments.slice(0, -1).flatMap((segment, index) => {
			if (isHeading(segment)) return [];
			return [templateLabels.get(templateKey(route.workspace, segments.slice(0, index + 1))) ?? title(segment)];
		});
		const observedGroups = observed?.slice(0, -1).filter(label => !isHeading(label));
		const recordedGroups = recorded
			?.slice(0, -1)
			.filter(label => !isHeading(label))
			.map(
				segment =>
					[...(observedGroups ?? []), ...breadcrumbs, ...fallbackGroups].find(
						label => slug(label) === slug(segment),
					) ?? (segment === slug(segment) ? title(segment) : segment),
			);
		const groups =
			recordedGroups ??
			observedGroups ??
			(fallbackGroups.length ? fallbackGroups : breadcrumbs.filter(label => !isHeading(label)));
		const workspace = route.workspace ?? "console";
		const workspaceToken = workspace === "web-app-and-api-protection" ? "waap" : workspace;
		const label = observed?.at(-1) ?? (variant ?? route).label;
		const labels = [workspaceLabels.get(workspace) ?? title(workspace), ...groups, label];
		const tokens = [workspaceToken, ...groups.map(slug), slug(label) || route.id];
		return { route, labels, tokens, urlSlug: slug(pathSegments(source.template).at(-1) ?? "") };
	});
	// Reserve every unqualified path before assigning suffixes so a collision cannot rename another destination.
	const scopeOrder = { namespace: 0, tenant: 1, fixed: 2 };
	candidates.sort(
		(a, b) => scopeOrder[a.route.scope.kind] - scopeOrder[b.route.scope.kind] || a.route.id.localeCompare(b.route.id),
	);
	const paths = new Map<string, string>();
	for (const { route, tokens } of candidates) {
		const path = tokens.join(" ");
		if (!paths.has(path)) paths.set(path, route.id);
	}

	const root: InventoryNavigationNode[] = [];
	for (const { route, labels, tokens, urlSlug } of candidates) {
		if (paths.get(tokens.join(" ")) !== route.id) {
			const leaf = tokens.at(-1)!;
			const namespace = route.scope.kind === "fixed" ? route.scope.namespace : undefined;
			const namespaceToken = namespace ? `${leaf}-${namespace}` : undefined;
			const alternatives = [namespaceToken, urlSlug, `${leaf}-${route.id}`];
			const token = alternatives.find(
				candidate => candidate && !paths.has([...tokens.slice(0, -1), candidate].join(" ")),
			);
			if (!token) throw new Error(`Unable to disambiguate Console inventory path for ${route.id}`);
			tokens[tokens.length - 1] = token;
			labels[labels.length - 1] += namespace ? ` (namespace ${namespace})` : ` (${token})`;
			paths.set(tokens.join(" "), route.id);
		}
		let siblings = root;
		for (const [index, token] of tokens.entries()) {
			let node = siblings.find(child => child.segment === token);
			if (!node) {
				node = { segment: token, label: labels[index]! };
				siblings.push(node);
			}
			if (index === tokens.length - 1) node.routeId = route.id;
			else siblings = node.children ??= [];
		}
	}
	const sort = (nodes: InventoryNavigationNode[]) => {
		nodes.sort((a, b) => a.label.localeCompare(b.label, "en") || a.segment.localeCompare(b.segment, "en"));
		for (const node of nodes) if (node.children) sort(node.children);
	};
	sort(root);
	return root;
}
