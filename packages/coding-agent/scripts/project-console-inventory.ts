import type { ApiCatalogOperation } from "../src/internal-urls/api-catalog-types";
import type {
	ConsoleInventoryReader,
	ConsoleInventoryRoute,
	InventoryRouteScope,
} from "../src/internal-urls/console-inventory-types";
import type { ApiConsoleMapping, ConsoleRoute } from "../src/internal-urls/console-link-types";
import { OPENAPI_FILES_PATH, WAAP_INVENTORY_ROUTES } from "../src/services/waap-inventory-fields";
import { iamCollectionNames, iamCollections } from "../src/services/xcsh-iam-paths";

type Binding = { type: "absent" | "parameter" } | { type: "fixed"; value: string };
type InventoryCatalog = {
	workspaces: { id: string; label: string }[];
	resources: { id: string; kind: string; primary_route_id: string }[];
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

const sharedWorkspace = "shared-configuration";
const sharedCertificateIssuerRoute = "route-7d1721663d8d10fe5072";
// These public CRUD contracts are served by the Console and are absent from the embedded API corpus.
const kmsReads = new Map([
	[
		"route-3713e1d38472fe3ee789",
		{
			label: "KMS Keys",
			kind: "kms_key",
			collection: "kms_keys",
			sha256: "d07f1d59d582701f7f863b92bc8c441b98de2d70ddf05fb2b10ccdc4ba5157fb",
		},
	],
	[
		"route-fba2d0b8a498ae37efc7",
		{
			label: "KMS Policies",
			kind: "kms_policy",
			collection: "kms_policys",
			sha256: "20df86b209d1f0fd5e2dbee27747a3dab749fac5d6e1422f4b455d1a2d36c797",
		},
	],
	[
		"route-7b87fedd55380cc7fd15",
		{
			label: "KMS Policy Rules",
			kind: "kms_policy_rule",
			collection: "kms_policy_rules",
			sha256: "63dae53ad745e53eac7e930ce21d01f9f89dc816d2b4145859e112da8346ae87",
		},
	],
]);
const reportsHistory = {
	id: "route-d57b48fa1e3ae53a4c99",
	path: "/api/report/namespaces/{namespace}/report_configs/list-reports-history",
	operation: "ves.io.schema.report_config.CustomAPI.ListReportsHistory",
};
const sharedFilesRoute = "route-2e8594439a5a24fd992e";
const labelArrays = {
	known_label_key: "label_key",
	known_label: "label",
} as const;
const listArrays: Readonly<Partial<Record<string, "label_key" | "label">>> = labelArrays;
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
	"registration",
	"third_party_application",
	"v1_dns_monitor",
	"v1_http_monitor",
]);

function matchedAlias(id: string) {
	if (id === sharedCertificateIssuerRoute) return ["acme issuer"];
	if (id === sharedFilesRoute) return ["openapi file"];
}
const title = (segment: string) => segment.replace(/[_-]+/g, " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());

export function projectConsoleInventory(
	catalog: InventoryCatalog,
	projection: readonly ConsoleRoute[],
	mappings: readonly ApiConsoleMapping[],
	operations: readonly ApiCatalogOperation[],
): ConsoleInventoryRoute[] {
	const routes = new Map(catalog.routes.map(route => [route.id, route]));
	const lists = projection.filter(
		route => route[5] === "list" || (route[2] === sharedWorkspace && route[5] === "page"),
	);
	const byTemplate = new Map(lists.map(route => [route[1], route]));
	const workspaces = new Map(catalog.workspaces.map(workspace => [workspace.id, workspace.label]));
	const byRoute = new Map(mappings.flatMap(mapping => mapping[4].map(id => [id, mapping] as const)));
	const resources = new Map(catalog.resources.map(resource => [resource.primary_route_id, resource.id]));
	const resourcesByKind = new Map<string, Set<string>>();
	for (const resource of catalog.resources) {
		const group = resourcesByKind.get(resource.kind) ?? new Set<string>();
		group.add(resource.id);
		resourcesByKind.set(resource.kind, group);
	}
	const arrayType = (op: ApiCatalogOperation, key: string) =>
		(op.responseSchema?.properties as Record<string, { type?: string }> | undefined)?.[key]?.type === "array";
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
			arrayType(op, "items"),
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
		const discoveryType = workspace === sharedWorkspace && /^manage\/discovery\/.+/.test(segments.join("/"));
		const kms = kmsReads.get(id);
		const label =
			kms?.label ??
			(discoveryType
				? (
						{
							k8s: "Kubernetes",
							cbip: "Customer BIG-IP",
							consul: "Consul",
							"third-party": "Third Party",
						} as Record<string, string>
					)[segments.at(-1)!]!
				: (route.labels[0] ?? variant?.[3] ?? control?.label ?? title(segments.at(-1)!)));
		const workspaceLabel = workspaces.get(workspace ?? "") ?? (workspace ? title(workspace) : "Console");
		const parent = discoveryType
			? ["Manage", "Service Discoveries"]
			: (control?.parent.label?.split(/\s*›\s*/) ?? segments.slice(0, -1).map(title));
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
		let detailRoute: string | undefined;
		if (workspace === sharedWorkspace) {
			const drawers = catalog.routes.filter(
				candidate =>
					candidate.template.startsWith(template + "(overlay:object-editor;mode=view;") &&
					candidate.bindings.object_namespace.type === "fixed" &&
					candidate.bindings.object_namespace.value === "shared",
			);
			if (drawers.length === 1) detailRoute = drawers[0]!.id;
		}
		if (collection) reader = { kind: "iam", collection, modes };
		else if (id === WAAP_INVENTORY_ROUTES.files || id === sharedFilesRoute) {
			reader = {
				kind: "openapi-files",
				path: OPENAPI_FILES_PATH,
				operation: "ves.io.schema.stored_object.CustomAPI.ListObjects",
				modes,
			};
			if (id === sharedFilesRoute) scope = { kind: "fixed", namespace: "shared" };
		} else if (id === reportsHistory.id) {
			const history = unique(
				operations.filter(
					op =>
						op.method === "POST" &&
						op.path === reportsHistory.path &&
						op.operationId === reportsHistory.operation &&
						op.bodySchema?.type === "object" &&
						(op.bodySchema.properties as Record<string, { type?: string }> | undefined)?.include_all?.type ===
							"boolean" &&
						["items", "reports", "reports_list"].every(key => arrayType(op, key)),
				),
			);
			if (!history) throw new Error("Review the Shared Configuration Reports History query contract.");
			scope = { kind: "fixed", namespace: "shared" };
			reader = { kind: "reports-history", path: history.path, operation: history.operationId, modes };
		} else if (kms) {
			if (workspace !== sharedWorkspace || !links[0]) throw new Error("Review the recorded KMS destination.");
			scope = { kind: "fixed", namespace: "shared" };
			reader = {
				kind: "collection",
				path: "/api/kms/namespaces/{namespace}/" + kms.collection,
				operation: "ves.io.schema." + kms.kind + ".API.List",
				detail: { objectKind: kms.kind, operation: "ves.io.schema." + kms.kind + ".API.Get" },
				evidence: "console-swagger",
				schemaSha256: kms.sha256,
				modes: ["direct"],
			};
		} else if (quotas.has(id)) reader = { kind: "quotas", modes };
		else if (id === "route-787f890160c85845dc89") reader = { kind: "support", modes };
		else {
			const matchedKind =
				mapping?.[1] ??
				(id === sharedCertificateIssuerRoute ? "acme_issuer" : undefined) ??
				(kinds.length === 1 &&
				(reviewedKinds.has(kinds[0]!) || (workspace === sharedWorkspace && listArrays[kinds[0]!]))
					? kinds[0]
					: undefined);
			const arrayField = workspace === sharedWorkspace && matchedKind ? listArrays[matchedKind] : undefined;
			const operation = unique(
				arrayField
					? operations.filter(
							op =>
								op.method === "GET" &&
								op.operationId === "ves.io.schema." + matchedKind + ".CustomAPI.Get" &&
								op.path === "/api/config/namespaces/{namespace}/" + matchedKind + "s" &&
								!op.parameters.some(param => param.required && param.name !== "namespace") &&
								arrayType(op, arrayField),
						)
					: documented.filter(op =>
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
				const objectKind = detailRoute ? routes.get(detailRoute)?.bindings.object_kind : undefined;
				const namedKind =
					id === sharedCertificateIssuerRoute ? matchedKind : objectKind === matchedKind ? objectKind : undefined;
				const get =
					namedKind &&
					unique(
						operations.filter(
							op =>
								op.method === "GET" &&
								op.path === operation.path + "/{name}" &&
								op.operationId === operation.operationId.replace(/\.List$/, ".Get") &&
								op.operationId.endsWith("." + namedKind + ".API.Get") &&
								!op.parameters.some(
									param => param.required && param.name !== "namespace" && param.name !== "name",
								),
						),
					);
				if (operation.path === httpPath)
					reader = { kind: "http-load-balancers", operation: operation.operationId, modes };
				else if (operation.path === "/api/web/namespaces")
					reader = { kind: "namespaces", operation: operation.operationId, modes };
				else
					reader = {
						kind: "collection",
						path: operation.path,
						operation: operation.operationId,
						...(arrayField && { arrayField }),
						...(get && namedKind && { detail: { operation: get.operationId, objectKind: namedKind } }),
						...(operation.parameters.some(param => param.in === "query" && param.name === "report_fields") && {
							reportsSystemMetadata: true,
						}),
						evidence: original ? "crosswalk" : variant && mapping ? "fixed-variant" : "operation",
						modes,
					};
			}
			if (route.labels.includes("OAuth Request"))
				unavailable =
					"Open OAuth Request in Console. The public API documentation has no verified inventory read for this page.";
			if (discoveryType)
				unavailable =
					"Open this Service Discovery subpage in Console. Its API and row scope have no verified inventory contract.";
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

		const resourceKinds = new Set([
			...kinds,
			...(mapping ? [mapping[1]] : []),
			...(id === sharedCertificateIssuerRoute ? ["acme_issuer"] : []),
		]);
		const resourceMatches = [...new Set([...resourceKinds].flatMap(kind => [...(resourcesByKind.get(kind) ?? [])]))];
		const resource = resources.get(id) ?? (resourceMatches.length === 1 ? resourceMatches[0] : undefined);
		return {
			id,
			label,
			workspace,
			breadcrumbs,
			aliases: [
				...new Set([
					...route.labels.filter(alias => alias !== workspaceLabel),
					...kinds,
					...(matchedAlias(id) ?? []),
					...segments.slice(-1),
					...(variant ? [variant[3]] : []),
				]),
			].filter(alias => alias !== label),
			scope,
			...(detailRoute && { detailRoute }),
			...(resource && workspace === sharedWorkspace && { resource: "xcsh://console/" + resource }),
			consoleLinks: { direct: links[0], managed_support: links[1] },
			...(reader ? { reader } : { unavailable }),
		};
	});
}
