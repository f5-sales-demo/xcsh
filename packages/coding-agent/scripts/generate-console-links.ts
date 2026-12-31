import { createHash } from "node:crypto";
import { join } from "node:path";
import Ajv from "ajv/dist/2020";
import { API_CATALOG_DATA, API_CATALOG_INDEX } from "../src/internal-urls/api-catalog-index.generated";
import type {
	ConsoleReleaseDocuments,
	ConsoleResourceDocument,
	ConsoleWorkflowDocument,
} from "../src/internal-urls/console-catalog-types";
import type {
	ApiConsoleMapping,
	ConsoleAccess,
	ConsoleCatalogFacts,
	ConsoleRoute,
	ConsoleSearchEntry,
} from "../src/internal-urls/console-link-types";
import { type ConsoleSearchIndex, normalizeConsoleTerm as normalize } from "../src/internal-urls/console-link-types";

import { projectConsoleInventory } from "./project-console-inventory";
import { projectConsoleInventoryNavigation } from "./project-console-inventory-navigation";
import { sanitizePublicIpv4Examples, sanitizeTenantHosts } from "./sanitize-generated-content";

const revision = "31a3482ac750ff91f1d06c29577fcd41d4b8d358";
const release = "catalog-v1.3.1";
const digests = {
	"manifest.json": "7adbd472b8fef721d6ca734fbaeadd62511773454edf3bb4a6f79939a0f96f30",
	"catalog.json": "17f455f1821941ebff2c79cdef450cad0abd6bfa01b3ce03d23c22c54d453674",
	"catalog.schema.json": "9912e1c78253525d72d4d096cffa153aa8203ae671826eca13822a83c1188bd7",
	"workspaces.md": "8a1eeaebe652ecfa2462cc615e4c5c2b3e2b7a8ef237006694ef52f5c346be9a",
};
const modes = ["direct", "managed_support"] as const;
const directory = process.env.XCSH_CONSOLE_RELEASE_DIR;
const output = join(import.meta.dir, "../src/internal-urls");

async function asset(filename: keyof typeof digests) {
	const file = directory ? Bun.file(join(directory, filename)) : undefined;
	const url = `https://github.com/f5-sales-demo/console/releases/download/${release}/${filename}`;
	const response = file ? undefined : await fetch(url, { signal: AbortSignal.timeout(60_000) });
	if (response && !response.ok) throw new Error(`Console asset ${filename} returned HTTP ${response.status}`);
	const bytes = Buffer.from(await (file ?? response!).arrayBuffer());
	if (createHash("sha256").update(bytes).digest("hex") !== digests[filename])
		throw new Error(`Console asset digest mismatch for ${filename}`);
	return bytes;
}

type Evidence = { status: string; observation_ids: string[] };
type Route = {
	id: string;
	template: string;
	workspace: string | null;
	kinds: string[];
	labels: string[];
	assertions: { file: string; field: string }[];
	page_types: string[];
	object_view: boolean;
	bindings: {
		page_namespace: { type: "absent" | "parameter" } | { type: "fixed"; value: string };
		object_namespace: { type: "absent" | "parameter" } | { type: "fixed"; value: string };
		object_kind: string | null;
	};
	evidence: Record<ConsoleAccess, Evidence>;
};
type FormField = { name: string; required?: boolean; widget?: string };

type Catalog = {
	schema_version: string;
	routes: Route[];
	observations: { id: string; status: string; mode: ConsoleAccess; route_id: string | null; scope: string }[];
	relationships: { type: string; from: string; to: string; mode: ConsoleAccess | null }[];
	corrected_rows: { id: number; kind: string | null; list_path: string | null; route_id: string }[];
	controls: {
		id: string;
		label: string;
		type: string;
		menu_path?: string[];
		workspace: string | null;
		modes: ConsoleAccess[];
		destinations: Partial<Record<ConsoleAccess, string | null>>;
		parent: { route_id?: string; label?: string };
	}[];
	workspaces: { id: string; label: string; tile_control_id: string }[];
	resources: {
		id: string;
		kind: string;
		label: string;
		primary_route_id: string;
		definition: ConsoleResourceDocument;
	}[];
	workflows: {
		id: string;
		key: string;
		label: string;
		resource_ids: string[];
		operation: string;
		confidence: string;
		definition: ConsoleWorkflowDocument;
	}[];
	forms: {
		kind: string;
		definition: {
			workspace?: string;
			drawer?: string;
			fields?: FormField[];
			sections?: { label: string; fields?: FormField[] }[];
			workspaces?: { label: string; namespace: { rule: string; built_ins: string[] } }[];
			types?: Record<string, string[]>;
			priorities?: { value: string; label: string }[];
			timezones?: string[];
		};
	}[];
	bindings: { resource_id: string; definition: { sections: Record<string, Record<string, string>> } }[];
};

const manifest = JSON.parse((await asset("manifest.json")).toString());
if (
	manifest.version !== "1.1.0" ||
	manifest.console_source?.repository !== "f5-sales-demo/console" ||
	manifest.console_source.revision !== revision
)
	throw new Error("Unexpected Console release identity");
const sources = ["catalog.json", "catalog.schema.json", "workspaces.md"] as const;
const [catalogBytes, schemaBytes] = await Promise.all(
	sources.map(async name => {
		const bytes = await asset(name);
		if (manifest.files?.[name]?.sha256 !== digests[name] || manifest.files[name].bytes !== bytes.length)
			throw new Error(`Console manifest mismatch for ${name}`);
		return bytes;
	}),
);
const document: unknown = JSON.parse(catalogBytes!.toString());
const ajv = new Ajv({ strict: false, formats: { date: /^\d{4}-\d{2}-\d{2}$/ } });
const validate = ajv.compile(JSON.parse(schemaBytes!.toString()));
if (!validate(document)) throw new Error(`Invalid Console catalog: ${JSON.stringify(validate.errors)}`);
const catalog = document as Catalog;
if (catalog.schema_version !== manifest.version) throw new Error("Console schema version mismatch");
for (const [key, count] of Object.entries(manifest.counts)) {
	const rows = (catalog as unknown as Record<string, unknown>)[key];
	if (!Array.isArray(rows) || rows.length !== count) throw new Error(`Console manifest count mismatch for ${key}`);
}

const byId = new Map(catalog.routes.map(route => [route.id, route]));
const observations = new Map(catalog.observations.map(entry => [entry.id, entry]));
// Browser observations from the Shared Configuration reconciliation in xcsh#6971.
const directDiscoveryPages = new Map([
	["route-a050785b39f478125793", "cbip"],
	["route-d2707b74697eb2d4bcf0", "consul"],
	["route-d11e34edc091477f8465", "third-party"],
]);
// Scoped browser replays with the exact collection GET in xcsh#7107.
const requalifiedLists = [
	[
		"route-a427fd78edca6eb6cc32",
		"direct",
		"/web/workspaces/multi-cloud-app-connect/namespaces/{ns}/security/shared_objects/rate_limiters",
		"/api/config/namespaces/{namespace}/rate_limiters",
		"rate_limiter",
		"redirect",
	],
	[
		"route-2514be06324748b0f0c0",
		"managed_support",
		"/web/workspaces/multi-cloud-app-connect/namespaces/{ns}/manage/certificate_management/tls_certificate",
		"/api/config/namespaces/{namespace}/certificates",
		"certificate",
		"redirect",
	],
	[
		"route-3ff9e3db0433a2e3d49e",
		"managed_support",
		"/web/workspaces/multi-cloud-network-connect/manage/alert_config/alert_policies",
		"/api/config/namespaces/{namespace}/alert_policys",
		"alert_policy",
		"redirect",
	],
	[
		"route-729fe605277276b36cc9",
		"managed_support",
		"/web/workspaces/multi-cloud-network-connect/manage/firewall/policers",
		"/api/config/namespaces/{namespace}/policers",
		"policer",
		"redirect",
	],
	[
		"route-fe44833974320759563b",
		"managed_support",
		"/web/workspaces/multi-cloud-network-connect/manage/nfv_services",
		"/api/config/namespaces/{namespace}/nfv_services",
		"nfv_service",
		"conflicting",
	],
	[
		"route-5d0585ccbc9457fe6666",
		"managed_support",
		"/web/workspaces/web-app-and-api-protection/namespaces/{ns}/manage/certificate_management/intermediate_certificate_chains",
		"/api/config/namespaces/{namespace}/certificate_chains",
		"certificate_chain",
		"redirect",
	],
] as const satisfies readonly (readonly [
	id: string,
	mode: ConsoleAccess,
	template: string,
	listPath: string,
	kind: string,
	priorStatus: string,
])[];
// Scoped NUC Chrome replays for the six InfraProtect collections in xcsh#7140.
const infraProtectCollections = [
	[
		"route-c0b27e132125d99b3510",
		"firewall_rules/infraprotect_firewall_rule",
		"infraprotect_firewall_rule",
		"infraprotect_firewall_rules",
	],
	[
		"route-693ae50e8304c2fb2069",
		"firewall_rules/infraprotect_firewall_rule_group",
		"infraprotect_firewall_rule_group",
		"infraprotect_firewall_rule_groups",
	],
	[
		"route-9bdab2c6b0b2446dc63a",
		"firewall_rules/infraprotect_firewall_ruleset",
		"infraprotect_firewall_ruleset",
		"infraprotect_firewall_rulesets",
	],
	["route-3e4fbcbb7796f5748336", "infraprotect_asn", "infraprotect_asn", "infraprotect_asns"],
	[
		"route-00c3c4d005cd389a7262",
		"infraprotect_deny_list_rule",
		"infraprotect_deny_list_rule",
		"infraprotect_deny_list_rules",
	],
	["route-c427d107f92262ae4f18", "infraprotect_tunnel", "infraprotect_tunnel", "infraprotect_tunnels"],
] as const;
const scopedInfraProtectList = "/api/infraprotect/namespaces/{namespace}/";
const scopedRequalifiedLists = [
	...requalifiedLists.map(binding => [...binding, "xcsh-7107"] as const),
	...infraProtectCollections.flatMap(([id, page, kind, collection]) => {
		const route = byId.get(id);
		if (route?.workspace !== "ddos-and-transit-services" || route.bindings.page_namespace.type !== "absent")
			throw new Error(`InfraProtect collection no longer matches its pinned workspace for ${id}`);
		return modes.map(
			mode =>
				[
					id,
					mode,
					`/web/workspaces/ddos-and-transit-services/manage/${page}`,
					scopedInfraProtectList + collection,
					kind,
					"redirect",
					"xcsh-7140",
				] as const,
		);
	}),
];
const requalifiedListEvidence = new Map<string, string>();
for (const [id, mode, template, listPath, kind, priorStatus, source] of scopedRequalifiedLists) {
	const route = byId.get(id);
	const key = `${id}/${mode}`;
	if (
		!route ||
		route.template !== template ||
		route.object_view ||
		!route.page_types.includes("list") ||
		!route.kinds.includes(kind) ||
		route.evidence[mode].status !== priorStatus ||
		!catalog.corrected_rows.some(row => row.route_id === id && row.kind === kind && row.list_path === listPath) ||
		requalifiedListEvidence.has(key)
	)
		throw new Error(`Requalified Console collection no longer matches the pinned route ${key}`);
	requalifiedListEvidence.set(key, `${source}/${key}`);
}
// NUC Chrome verified each Endpoint Policy collection and the same-workspace
// redirect from its Bot & Risk Policies parent in both access modes (xcsh#7135).
const endpointPolicyBindings = [
	{
		parent: "route-9415192e8d16153754a6",
		child: "route-200c4beaa12c95d32c32",
		workspace: "bot-defense",
		template: "/web/workspaces/bot-defense/namespaces/{ns}/manage/bot-policies",
	},
	{
		parent: "route-58ad5864fe91cdf1fc5a",
		child: "route-151cfe862bc7fc3fadf3",
		workspace: "web-app-and-api-protection",
		template: "/web/workspaces/web-app-and-api-protection/namespaces/{ns}/manage/bot-defense-management/bot-policies",
	},
] as const;
const endpointPolicyListPath = "/api/shape/bot/namespaces/{namespace}/bot_endpoint_policys";
const endpointPolicyListOperation = "ves.io.schema.shape.bot_defense.bot_endpoint_policy.API.List";
const endpointPolicyRedirects = new Map<string, string>();
function matchesScopedList(
	route: Route | undefined,
	workspace: string,
	template: string,
	kind: string,
	listPath: string,
): route is Route {
	return (
		!!route &&
		route.workspace === workspace &&
		route.template === template &&
		route.bindings.page_namespace.type === "parameter" &&
		!route.object_view &&
		route.page_types.includes("list") &&
		route.kinds.length === 1 &&
		route.kinds[0] === kind &&
		catalog.corrected_rows.some(row => row.route_id === route.id && row.kind === kind && row.list_path === listPath)
	);
}
for (const { parent, child, workspace, template } of endpointPolicyBindings) {
	const parentPage = byId.get(parent);
	const childPage = byId.get(child);
	if (
		!matchesScopedList(parentPage, workspace, template, "bot_endpoint_policy", endpointPolicyListPath) ||
		!matchesScopedList(
			childPage,
			workspace,
			`${template}/endpoint-policy`,
			"bot_endpoint_policy",
			endpointPolicyListPath,
		)
	)
		throw new Error(`Endpoint Policy no longer matches the pinned collection paths for ${workspace}`);
	for (const mode of modes) {
		const parentKey = `${parent}/${mode}`;
		const childKey = `${child}/${mode}`;
		if (
			parentPage.evidence[mode].status !== "unavailable" ||
			childPage.evidence[mode].status !== "unavailable" ||
			catalog.relationships.some(
				edge =>
					edge.from === parent &&
					(edge.type === "redirect" || edge.type === "fallback-list") &&
					(!edge.mode || edge.mode === mode),
			) ||
			requalifiedListEvidence.has(childKey) ||
			endpointPolicyRedirects.has(parentKey)
		)
			throw new Error(`Endpoint Policy no longer matches the pinned access evidence for ${parentKey}`);
		requalifiedListEvidence.set(childKey, `xcsh-7135/${childKey}`);
		endpointPolicyRedirects.set(parentKey, child);
	}
}
const projection: ConsoleRoute[] = catalog.routes.map(route => {
	const evidence = modes.map(mode => {
		const expected = route.object_view ? "subject-verified" : "page-rendered";
		const requalified = requalifiedListEvidence.get(`${route.id}/${mode}`);
		if (requalified) return requalified;
		const summary = route.evidence[mode];
		if (summary.status !== expected) {
			const discovery = directDiscoveryPages.get(route.id);
			if (
				mode === "direct" &&
				summary.status === "untested" &&
				!route.object_view &&
				discovery &&
				route.template === "/web/workspaces/shared-configuration/manage/discovery/" + discovery
			)
				return "xcsh-6971/" + route.id + "/direct";
			return null;
		}
		const receipt = summary.observation_ids
			.map(id => observations.get(id))
			.find(
				entry =>
					entry?.status === expected &&
					entry.mode === mode &&
					entry.route_id === route.id &&
					entry.scope === (route.object_view ? "object-subject" : "page"),
			);
		if (!receipt) throw new Error(`Missing ${mode} receipt for ${route.id}`);
		return receipt.id;
	});
	const fallbacks = modes.map(mode => {
		const candidates = [
			...new Set(
				catalog.relationships
					.filter(
						edge => edge.from === route.id && edge.type === "fallback-list" && (!edge.mode || edge.mode === mode),
					)
					.map(edge => edge.to),
			),
		];
		if (candidates.length !== 1) return null;
		const target = byId.get(candidates[0]!);
		return target && !target.object_view && target.page_types.includes("list") ? target.id : null;
	});
	const redirects: [string | null, string | null] = [null, null];
	for (const [index, mode] of modes.entries()) {
		const endpointPolicyChild = endpointPolicyRedirects.get(`${route.id}/${mode}`);
		if (endpointPolicyChild) {
			redirects[index] = endpointPolicyChild;
			continue;
		}
		if (evidence[index] || route.object_view || route.evidence[mode].status !== "redirect") continue;
		const destinations = new Set(
			catalog.relationships
				.filter(edge => edge.type === "redirect" && edge.mode === mode && edge.from === route.id)
				.map(edge => edge.to),
		);
		if (destinations.size !== 1) continue;
		const destination = byId.get([...destinations][0]!);
		if (
			destination &&
			!destination.object_view &&
			destination.template !== "/web/page_not_found" &&
			destination.evidence[mode].status === "page-rendered"
		)
			redirects[index] = destination.id;
	}
	const entry: ConsoleRoute = [
		route.id,
		route.template,
		route.workspace,
		route.labels[0] ?? route.template,
		route.kinds,
		route.object_view ? "object" : route.page_types.includes("list") ? "list" : "page",
		[evidence[0] ?? null, evidence[1] ?? null],
		[fallbacks[0] ?? null, fallbacks[1] ?? null],
	];
	if (redirects.some(Boolean)) entry[8] = redirects;
	return entry;
});

const operations = new Map<string, Set<string>>();
for (const { operations: entries } of Object.values(API_CATALOG_DATA)) {
	for (const entry of entries) {
		if (entry.method !== "GET") continue;
		const ids = operations.get(entry.path) ?? new Set<string>();
		ids.add(entry.operationId);
		operations.set(entry.path, ids);
	}
}
function operation(path: string, kind: string, verb: string): string | undefined {
	const ids = operations.get(path);
	if (ids?.size !== 1) return undefined;
	const [id] = ids;
	return id?.endsWith(`.${kind}.API.${verb}`) ? id : undefined;
}

const mappings = new Map<string, ApiConsoleMapping>();
const rejected: [number, string][] = [];
for (const row of catalog.corrected_rows) {
	if (!row.list_path) continue;
	if (!row.kind) {
		rejected.push([row.id, "missing resource identity"]);
		continue;
	}
	const route = byId.get(row.route_id);
	const listOp = operation(row.list_path, row.kind, "List");
	if (!route || !listOp) {
		rejected.push([row.id, "no unique GET collection with the same kind"]);
		continue;
	}
	const detailPath = `${row.list_path}/{name}`;
	const getOp = operation(detailPath, row.kind, "Get");
	const entry = mappings.get(row.list_path) ?? [row.list_path, row.kind, listOp, getOp ?? null, [], []];
	if (entry[1] !== row.kind) throw new Error(`Conflicting resource identity for ${row.list_path}`);
	if (!route.object_view && route.page_types.includes("list") && !entry[4].includes(route.id)) entry[4].push(route.id);
	if (route.object_view) {
		if (!getOp) rejected.push([row.id, "no unique named GET with the same kind"]);
		else if (route.bindings.object_kind !== row.kind)
			rejected.push([row.id, "drawer kind does not match the API operation"]);
		else if (!entry[5].includes(route.id)) entry[5].push(route.id);
	}
	mappings.set(row.list_path, entry);
}

const namespaces = byId.get("route-f74e73be9703ea7651ef");
const namespacesOp = operation("/api/web/namespaces", "namespace", "List");
if (
	!namespacesOp ||
	namespaces?.template !== "/web/workspaces/administration/personal-management/namespaces" ||
	!namespaces.kinds.includes("namespace") ||
	!namespaces.page_types.includes("list") ||
	modes.some(mode => namespaces.evidence[mode].status !== "page-rendered")
)
	throw new Error("Review the observed Namespaces collection mapping");
mappings.set("/api/web/namespaces", ["/api/web/namespaces", "namespace", namespacesOp, null, [namespaces.id], []]);

const navigation: ConsoleSearchEntry[] = [];
const extra: ConsoleSearchEntry[] = [];
const facts: Record<string, ConsoleCatalogFacts> = {};
const controls = new Map(catalog.controls.map(control => [control.id, control]));
const resources = new Map(catalog.resources.map(resource => [resource.id, resource]));
const destinations = (control: Catalog["controls"][number]): ConsoleSearchEntry[5] => [
	control.destinations.direct ?? null,
	control.destinations.managed_support ?? null,
];
for (const workspace of catalog.workspaces) {
	const tile = controls.get(workspace.tile_control_id);
	if (!tile) throw new Error(`Missing tile for ${workspace.id}`);
	navigation.push(["workspace", workspace.id, workspace.label, workspace.id, [], destinations(tile), null]);
}
for (const control of catalog.controls) {
	const target = destinations(control);
	const parent = control.parent.route_id ?? null;
	const browseTerms = [control.parent.label, byId.get(parent ?? "")?.labels[0]].filter(
		(value): value is string => !!value,
	);
	const availability = control.modes.length
		? modes.reduce((mask, mode, index) => mask | (control.modes.includes(mode) ? 1 << index : 0), 0)
		: 3;
	navigation.push([
		"navigation",
		control.id,
		control.label,
		control.workspace,
		browseTerms,
		target,
		parent,
		availability,
	]);
}
for (const route of catalog.routes) {
	navigation.push([
		"route",
		route.id,
		route.labels[0] ?? route.template,
		route.workspace,
		[...route.kinds, ...route.labels.slice(1), route.template],
		[route.id, route.id],
		null,
	]);
}
for (const resource of catalog.resources) {
	const id = resource.primary_route_id;
	navigation.push([
		"resource",
		resource.id,
		resource.label,
		byId.get(id)?.workspace ?? null,
		[resource.kind],
		[id, id],
		null,
	]);
}
for (const form of catalog.forms) {
	const field = ({ name, widget, required }: FormField, section?: string) => ({ name, widget, required, section });
	const fields = [
		...(form.definition.fields ?? []).map(value => field(value)),
		...(form.definition.sections ?? []).flatMap(section =>
			(section.fields ?? []).map(value => field(value, section.label)),
		),
	].filter(row => typeof row.name === "string");
	facts[`forms:${form.kind}`] = { collection: "forms", fields };
	extra.push([
		"forms",
		form.kind,
		form.definition.drawer ?? `${form.kind} form`,
		form.definition.workspace ?? null,
		fields.flatMap(({ name, section }) => (section ? [section, name] : [name])),
		[null, null],
		null,
	]);
}
for (const binding of catalog.bindings) {
	for (const [section, fields] of Object.entries(binding.definition.sections)) {
		for (const [field, type] of Object.entries(fields)) {
			const id = `${binding.resource_id}:${field}`;
			facts[`api-fields:${id}`] = { collection: "api-fields", resource: binding.resource_id, section, type };
			extra.push([
				"api-fields",
				id,
				field,
				byId.get(resources.get(binding.resource_id)?.primary_route_id ?? "")?.workspace ?? null,
				[binding.resource_id, section, type],
				[null, null],
				null,
			]);
		}
	}
}
for (const entry of catalog.workflows) {
	const resource = resources.get(entry.resource_ids[0] ?? "");
	facts[`workflows:${entry.id}`] = {
		collection: "workflows",
		operation: entry.operation,
		confidence: entry.confidence,
		resources: entry.resource_ids,
	};
	extra.push([
		"workflows",
		entry.id,
		entry.label,
		byId.get(resource?.primary_route_id ?? "")?.workspace ?? null,
		[...entry.resource_ids, entry.operation, entry.confidence],
		[null, null],
		null,
	]);
}

function buildSearchIndex(rows: ConsoleSearchEntry[]): ConsoleSearchIndex {
	const exact = new Map<string, number[]>();
	const tokens = new Map<string, number[]>();
	function add(map: Map<string, number[]>, keys: string[], row: number) {
		for (const key of new Set(keys.filter(Boolean))) {
			const found = map.get(key) ?? [];
			found.push(row);
			map.set(key, found);
		}
	}
	const entries = rows.map(([category, id, label, workspace, terms, target, parent, availability], i) => {
		const aliases = category === "route" || category === "resource" ? terms : [];
		add(exact, [id, label, ...aliases].map(normalize), i);
		add(tokens, [id, label, workspace ?? "", ...terms].map(normalize).join(" ").split(" "), i);
		const entry: ConsoleSearchIndex["entries"][number] = [category, id, label, workspace, target, parent];
		if (availability !== undefined && availability !== 3) entry.push(availability);
		return entry;
	});
	return { entries, exact: Object.fromEntries(exact), tokens: Object.fromEntries(tokens) };
}

async function emit(name: string, value: unknown) {
	const file = join(output, `console-${name}.generated.json`);
	const formatted = Bun.spawnSync({
		cmd: [process.execPath, "x", "--no-install", "biome", "format", "--stdin-file-path", file],
		stdin: Buffer.from(JSON.stringify(value)),
	});
	if (!formatted.success) throw new Error(formatted.stderr.toString());
	const bytes = formatted.stdout.toString();
	if (process.argv.includes("--check")) {
		if (bytes !== (await Bun.file(file).text())) throw new Error(`Regenerate ${file}`);
	} else await Bun.write(file, bytes);
}

const documents: ConsoleReleaseDocuments = {
	revision,
	resources: Object.fromEntries(
		catalog.resources.map(({ id, label, kind, definition }) => [
			id,
			{
				label,
				api: { kind },
				console: {
					route_pattern: byId.get(resources.get(id)!.primary_route_id)?.template,
					menu_path: definition.console?.menu_path,
				},
			},
		]),
	),
	workflows: Object.fromEntries(
		catalog.workflows.map(({ key, label, definition }) => [
			key,
			{
				label,
				steps: definition.steps?.map(({ id, action, selector, value, description }) => ({
					id,
					action,
					selector,
					value,
					description,
				})),
			},
		]),
	),
};
await emit("release-documents", JSON.parse(sanitizePublicIpv4Examples(sanitizeTenantHosts(JSON.stringify(documents)))));

await emit("links", projection);
const inventory = projectConsoleInventory(
	catalog,
	projection,
	[...mappings.values()],
	Object.values(API_CATALOG_DATA).flatMap(category => category.operations),
);
for (const { parent, child } of endpointPolicyBindings) {
	const parentRow = inventory.find(entry => entry.id === parent);
	const childRow = inventory.find(entry => entry.id === child);
	if (
		!parentRow ||
		!childRow ||
		![parentRow, childRow].every(
			row =>
				row.scope.kind === "namespace" &&
				row.reader?.kind === "collection" &&
				row.reader.path === endpointPolicyListPath &&
				row.reader.operation === endpointPolicyListOperation &&
				modes.every(mode => row.reader?.modes.includes(mode)),
		)
	)
		throw new Error(`Endpoint Policy has no matching documented inventory list reader for ${parent}`);
	for (const mode of modes) {
		const receipt = requalifiedListEvidence.get(`${child}/${mode}`);
		if (!receipt || childRow.consoleLinks[mode] !== receipt || parentRow.consoleLinks[mode] !== null)
			throw new Error(`Endpoint Policy redirect has no verified list destination for ${parent}/${mode}`);
		parentRow.consoleLinks[mode] = receipt;
	}
}
for (const [id, , kind, collection] of infraProtectCollections) {
	const row = inventory.find(entry => entry.id === id);
	if (
		row?.scope.kind !== "fixed" ||
		row.scope.namespace !== "system" ||
		row.reader?.kind !== "collection" ||
		row.reader.path !== scopedInfraProtectList + collection ||
		row.reader.operation !== `ves.io.schema.${kind}.API.List`
	)
		throw new Error(`InfraProtect collection has no matching documented system List for ${id}`);
}
for (const [id, mode, , listPath] of scopedRequalifiedLists) {
	const row = inventory.find(entry => entry.id === id);
	if (
		row?.reader?.kind !== "collection" ||
		row.reader.path !== listPath ||
		!row.reader.modes.includes(mode) ||
		row.consoleLinks[mode] !== requalifiedListEvidence.get(`${id}/${mode}`)
	)
		throw new Error(`Requalified Console list has no matching inventory reader for ${id}/${mode}`);
}
// Chrome reached each exact dashboard and rendered the same scoped collection from both entry points
// in direct and managed scopes. See xcsh#7131 and xcsh#7142.
const monitorDashboards = [
	{
		label: "DNS Monitors",
		routeId: "route-1e703bbadefbd82617cb",
		dashboardId: "route-7cd2d491392644985b7a",
		segment: "dns-monitors",
		kind: "v1_dns_monitor",
	},
	{
		label: "HTTP Monitors",
		routeId: "route-eca3a51a40e460a9cea3",
		dashboardId: "route-5b45f9e2333ee464fcb0",
		segment: "http-monitors",
		kind: "v1_http_monitor",
	},
] as const;
for (const { label, routeId, dashboardId, segment, kind } of monitorDashboards) {
	const template = `/web/workspaces/observability/namespaces/{ns}/synthetic-monitors/${segment}`;
	const parent = projection.find(route => route[0] === routeId);
	const dashboard = projection.find(route => route[0] === dashboardId);
	const row = inventory.find(route => route.id === routeId);
	if (
		parent?.[1] !== template ||
		parent[5] !== "list" ||
		!parent[4].includes(kind) ||
		dashboard?.[1] !== `${template}/dashboard` ||
		dashboard[5] !== "page" ||
		parent[2] !== "observability" ||
		dashboard[2] !== parent[2] ||
		row?.scope.kind !== "namespace" ||
		row.reader?.kind !== "collection" ||
		row.reader.path !== `/api/observability/synthetic_monitor/namespaces/{namespace}/${kind}s` ||
		row.reader.operation !== `ves.io.schema.observability.synthetic_monitor.${kind}.API.List`
	)
		throw new Error(`${label} no longer matches the qualified parent, dashboard, and inventory reader.`);
	for (const [index, mode] of modes.entries()) {
		const dashboardEvidence = dashboard[6][index];
		if (
			parent[6][index] ||
			parent[8]?.[index] !== dashboardId ||
			!dashboardEvidence ||
			row.consoleLinks[mode] ||
			!row.reader.modes.includes(mode)
		)
			throw new Error(`${label} dashboard no longer matches the qualified ${mode} redirect.`);
		row.consoleLinks[mode] = dashboardEvidence;
	}
}
// These Zero Trust inventory aliases share the documented List with the
// independently verified WAAP collection in both modes (xcsh#7148).
const zeroTrustInventoryListRoutes = [
	[
		"route-40ec5721f60f2b50f04b",
		"route-a7579d8ae73a890c71a7",
		"alert_config/alert_policies",
		"alert_policy",
		"alert_policys",
	],
	[
		"route-8c54f9130f59d3bbabcf",
		"route-454501161d1f8c57b181",
		"alert_config/alert_receivers",
		"alert_receiver",
		"alert_receivers",
	],
	[
		"route-765c6dd17314499b2f6a",
		"route-5d0585ccbc9457fe6666",
		"certificate_management/intermediate_certificate_chains",
		"certificate_chain",
		"certificate_chains",
	],
	[
		"route-7440c6c016b0f49ea3f1",
		"route-43310be5cba7b62eb272",
		"certificate_management/root_ca_certificate",
		"trusted_ca_list",
		"trusted_ca_lists",
	],
] as const;
for (const [id, targetId, page, kind, collection] of zeroTrustInventoryListRoutes) {
	const listPath = `/api/config/namespaces/{namespace}/${collection}`;
	const operation = `ves.io.schema.${kind}.API.List`;
	const sourcePage = byId.get(id);
	const targetPage = byId.get(targetId);
	const row = inventory.find(entry => entry.id === id);
	const targetRow = inventory.find(entry => entry.id === targetId);
	const targetProjection = projection.find(entry => entry[0] === targetId);
	if (
		!matchesScopedList(
			sourcePage,
			"zero-trust-access",
			`/web/workspaces/zero-trust-access/namespaces/{ns}/administration/${page}`,
			kind,
			listPath,
		) ||
		!matchesScopedList(
			targetPage,
			"web-app-and-api-protection",
			`/web/workspaces/web-app-and-api-protection/namespaces/{ns}/manage/${page}`,
			kind,
			listPath,
		) ||
		!row ||
		!targetRow ||
		![row, targetRow].every(
			entry =>
				entry.scope.kind === "namespace" &&
				entry.reader?.kind === "collection" &&
				entry.reader.path === listPath &&
				entry.reader.operation === operation &&
				modes.every(mode => entry.reader?.modes.includes(mode)),
		)
	)
		throw new Error(`Zero Trust alias has no matching scoped WAAP List for ${id}`);
	for (const [index, mode] of modes.entries()) {
		const receipt = targetProjection?.[6][index];
		if (
			!receipt ||
			targetRow.consoleLinks[mode] !== receipt ||
			row.consoleLinks[mode] !== null ||
			sourcePage.evidence[mode].status !== "untested"
		)
			throw new Error(`Zero Trust alias has no verified collection receipt for ${id}/${mode}`);
		row.consoleLinks[mode] = receipt;
	}
	row.consoleListRoute = targetId;
}
await emit("inventory", inventory);
await emit("inventory-navigation", projectConsoleInventoryNavigation(catalog, inventory));
await emit("navigation", buildSearchIndex(navigation));
await emit("search-metadata", {
	...buildSearchIndex(extra),
	facts: JSON.parse(sanitizePublicIpv4Examples(sanitizeTenantHosts(JSON.stringify(facts)))),
});
await emit(
	"api-crosswalk",
	[...mappings.values()].filter(entry => entry[4].length || entry[5].length),
);
await emit("link-provenance", { release, revision, digests, apiVersion: API_CATALOG_INDEX.version, rejected });

const supportForm = catalog.forms.find(form => form.kind === "customer_support")?.definition;
if (
	!supportForm?.workspaces?.length ||
	!supportForm.types ||
	!supportForm.priorities?.length ||
	!supportForm.timezones?.length
)
	throw new Error("Published Console catalog is missing the Customer Support choices");
await emit("support-form", {
	workspaces: supportForm.workspaces.map(({ label, namespace: { rule, built_ins } }) => ({
		label,
		namespace: { rule, built_ins },
	})),
	types: supportForm.types,
	priorities: supportForm.priorities,
	timezones: supportForm.timezones,
});
