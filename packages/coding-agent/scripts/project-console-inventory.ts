import type { ApiCatalogOperation } from "../src/internal-urls/api-catalog-types";
import type {
	ConsoleInventoryReader,
	ConsoleInventoryRoute,
	InventoryRouteScope,
} from "../src/internal-urls/console-inventory-types";
import type { ApiConsoleMapping, ConsoleRoute } from "../src/internal-urls/console-link-types";
import { WAAP_INVENTORY_ROUTES } from "../src/services/waap-inventory-fields";
import { iamCollectionNames, iamCollections } from "../src/services/xcsh-iam-paths";

type Binding = { type: "absent" | "parameter" } | { type: "fixed"; value: string };
type InventoryCatalog = {
	workspaces: { id: string; label: string }[];
	routes: {
		id: string;
		template: string;
		kinds: string[];
		labels: string[];
		bindings: { page_namespace: Binding; object_namespace: Binding; object_kind: string | null };
	}[];
	controls: {
		label: string;
		destinations: Record<string, string | null | undefined>;
		parent: { label?: string };
	}[];
};

const modes = ["direct", "managed_support"] as const;
const httpPath = "/api/config/namespaces/{namespace}/http_loadbalancers";
const quotas = new Set(["route-ea8719862c7bcfbef8c0", "route-4f7a83b8ed6486c569b4"]);
const systemWorkspaces = new Set([
	"administration",
	"audit-logs-and-alerts",
	"ddos-and-transit-services",
	"delegated-access",
	"dns-management",
	"managed-service-provider",
	"multi-cloud-network-connect",
	"voltshare",
]);
// Each destination below names a single underlying collection. Composite and
// filtered pages (for example BGP Peers & Policies) require a separate contract.
const reviewedKinds = new Set([
	"api_credential",
	"bigip_virtual_server",
	"cdn_cache_rule",
	"cloud_user_account",
	"discovery",
	"k8s_cluster",
	"known_label",
	"known_label_key",
	"registration",
	"third_party_application",
	"v1_dns_monitor",
	"v1_http_monitor",
]);

const title = (segment: string) => segment.replace(/[_-]+/g, " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());

export function projectConsoleInventory(
	catalog: InventoryCatalog,
	projection: readonly ConsoleRoute[],
	mappings: readonly ApiConsoleMapping[],
	operations: readonly ApiCatalogOperation[],
): ConsoleInventoryRoute[] {
	const routes = new Map(catalog.routes.map(route => [route.id, route]));
	const lists = projection.filter(route => route[5] === "list");
	const byTemplate = new Map(lists.map(route => [route[1], route]));
	const workspaces = new Map(catalog.workspaces.map(workspace => [workspace.id, workspace.label]));
	const byRoute = new Map(mappings.flatMap(mapping => mapping[4].map(id => [id, mapping] as const)));
	const documented = operations.filter(
		op =>
			op.method === "GET" &&
			/\.List$/.test(op.operationId) &&
			/^\/api\/(?:[a-z0-9_-]+\/)*(?:\{namespace\}\/)?[a-z0-9_-]+$/.test(op.path) &&
			!op.parameters.some(
				param =>
					(param.required && param.name !== "namespace") ||
					/^(?:page|limit|offset|.*token|.*cursor)$/.test(param.name),
			) &&
			(op.responseSchema?.properties as Record<string, { type?: string }> | undefined)?.items?.type === "array",
	);
	const unique = (matches: ApiCatalogOperation[]) => {
		const entries = new Map(matches.map(op => [`${op.path}\0${op.operationId}`, op]));
		return entries.size === 1 ? entries.values().next().value : undefined;
	};

	return lists.map(([id, template, workspace, fallbackLabel, kinds, , links]) => {
		const route = routes.get(id)!;
		const binding = route.bindings.page_namespace;
		const variant =
			binding.type === "fixed"
				? byTemplate.get(template.replace(`/namespaces/${binding.value}/`, "/namespaces/{ns}/"))
				: undefined;
		const original = byRoute.get(id);
		const mapping = original ?? (variant && byRoute.get(variant[0]));
		const control =
			catalog.controls.find(entry => entry.destinations.direct === id && entry.parent.label) ??
			catalog.controls.find(entry => Object.values(entry.destinations).includes(id) && entry.parent.label);
		const segments = template
			.replace(/^\/web\/workspaces\/[^/]+\//, "")
			.replace(/^namespaces\/[^/]+\//, "")
			.split("/");
		const label = route.labels[0] ?? variant?.[3] ?? control?.label ?? title(segments.at(-1)!);
		const workspaceLabel = workspaces.get(workspace ?? "") ?? (workspace ? title(workspace) : "Console");
		const parent = control?.parent.label?.split(/\s*›\s*/) ?? segments.slice(0, -1).map(title);
		const breadcrumbs = [
			...new Set([workspaceLabel, ...parent.filter(part => part !== fallbackLabel)].filter(part => part !== label)),
			label,
		];
		let scope: InventoryRouteScope =
			binding.type === "fixed"
				? { kind: "fixed", namespace: binding.value }
				: binding.type === "parameter"
					? { kind: "namespace" }
					: { kind: "tenant" };
		const collection = iamCollectionNames.find(key => iamCollections[key].route === id);
		let reader: ConsoleInventoryReader | undefined;
		let unavailable: string | undefined;
		if (collection) reader = { kind: "iam", collection, modes };
		else if (id === WAAP_INVENTORY_ROUTES.openApiFiles)
			reader = { kind: "openapi-files", operation: "ves.io.schema.stored_object.CustomAPI.ListObjects", modes };
		else if (quotas.has(id)) reader = { kind: "quotas", modes };
		else if (id === "route-787f890160c85845dc89") reader = { kind: "support", modes };
		else {
			const matchedKind =
				mapping?.[1] ?? (kinds.length === 1 && reviewedKinds.has(kinds[0]!) ? kinds[0] : undefined);
			const operation = unique(
				documented.filter(op =>
					mapping
						? op.path === mapping[0] && op.operationId === mapping[2]
						: matchedKind && new RegExp(`\\.${matchedKind}\\.(?:Custom)?API\\.List$`).test(op.operationId),
				),
			);
			if (operation?.path.includes("{namespace}") && scope.kind === "tenant") {
				const fixed = new Set(
					catalog.routes.flatMap(candidate => {
						const object = candidate.bindings.object_namespace;
						return candidate.template.startsWith(`${template}(overlay:`) &&
							candidate.bindings.object_kind === matchedKind &&
							object.type === "fixed"
							? [object.value]
							: [];
					}),
				);
				const namespace =
					fixed.size === 1
						? [...fixed][0]
						: workspace === "shared-configuration"
							? "shared"
							: systemWorkspaces.has(workspace ?? "")
								? "system"
								: undefined;
				if (namespace) scope = { kind: "fixed", namespace };
				else
					unavailable =
						"The API collection requires a namespace. This Console destination has no verified namespace binding.";
			}
			if (operation && !unavailable) {
				if (operation.path === httpPath)
					reader = { kind: "http-load-balancers", operation: operation.operationId, modes };
				else if (operation.path === "/api/web/namespaces")
					reader = { kind: "namespaces", operation: operation.operationId, modes };
				else
					reader = {
						kind: "collection",
						path: operation.path,
						operation: operation.operationId,
						...(operation.parameters.some(param => param.in === "query" && param.name === "report_fields") && {
							reportsSystemMetadata: true,
						}),
						evidence: original ? "crosswalk" : variant && mapping ? "fixed-variant" : "operation",
						modes,
					};
			}
			unavailable ??= reader
				? undefined
				: mapping
					? "The mapped operation has no supported collection response or request contract."
					: kinds.includes("namespace") && /active[_-]/.test(template)
						? "This Console destination has no verified reader for active policy assignments."
						: kinds.length
							? "The documented API operations do not establish a reader for these Console rows."
							: "The catalog does not identify a collection that supplies these Console rows.";
		}

		return {
			id,
			label,
			workspace,
			breadcrumbs,
			aliases: [
				...new Set([...route.labels, ...kinds, ...segments.slice(-1), ...(variant ? [variant[3]] : [])]),
			].filter(alias => alias !== label),
			scope,
			consoleLinks: { direct: links[0], managed_support: links[1] },
			...(reader ? { reader } : { unavailable }),
		};
	});
}
