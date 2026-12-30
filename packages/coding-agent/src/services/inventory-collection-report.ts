import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import type { ConsoleContext } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import { apiFields } from "../tools/xcsh-api-presentation";
import {
	consoleInventoryColumns,
	consoleInventoryLink,
	consoleInventoryRoute,
	type InventorySubject,
	inventoryTenantMatches,
	newConsoleInventoryQuery,
} from "./console-inventory";
import { readConsoleInventoryRoute } from "./console-inventory-read";
import type { ContextExecutionSnapshot, isUnchangedConsoleExecution } from "./context-execution";
import { type AnalyzeInventory, analyzeInventoryFacts } from "./inventory-analysis";
import {
	type InventoryDocumentText,
	type InventoryValueRows,
	inventoryDocumentTable,
	inventoryResourceDocument,
	inventoryValuesTable,
	joinInventorySections,
} from "./inventory-resource-document";
import type { XCSHApiClient } from "./xcsh-api-client";
import { type IamRow, isPublishedIamCatalogItem, readIamReport } from "./xcsh-iam";
import { type IamCollection, iamElementsPath, iamListPath, iamNamedPath } from "./xcsh-iam-paths";
import { isNamespaceName } from "./xcsh-namespace";

interface ReadCollectionReport {
	client: XCSHApiClient;
	route: ConsoleInventoryRoute;
	name: string;
	rowKey?: string | null;
	subject: InventorySubject & { namespace: string };
	settings: Parameters<typeof isUnchangedConsoleExecution>[0];
	execution: ContextExecutionSnapshot;
	checkCurrent: () => void;
	signal: AbortSignal;
	console?: ConsoleContext;
	analyze?: AnalyzeInventory;
}

interface ResourceContent {
	values: InventoryValueRows;
	sections?: string[];
	facts: Record<string, string>;
	coverage: string;
}

const iamFields: Record<IamCollection, readonly (readonly [string, string])[]> = {
	apiGroups: [["Elements", "elements"]],
	groups: [
		["Display name", "displayName"],
		["Description", "description"],
		["Type", "type"],
		["Users", "users"],
		["Namespaces", "namespaces"],
	],
	roles: [
		["API Groups", "apiGroups"],
		["Direct users", "directUsers"],
		["Groups", "groups"],
		["Namespaces", "namespaces"],
	],
	serviceCredentials: [
		["Credential email", "email"],
		["Type", "type"],
		["Status", "status"],
		["Groups", "groups"],
		["Namespaces", "namespaces"],
		["Creation date", "created"],
		["Expiry date", "expiry"],
	],
	tenantAccess: [
		["Tenant ID", "tenantId"],
		["Description", "description"],
		["Allowed Groups", "groups"],
		["Status", "status"],
	],
	users: [
		["Email", "email"],
		["User name", "userName"],
		["Type", "type"],
		["Identity provider", "idmType"],
		["Status", "status"],
		["Namespaces", "namespaces"],
		["Groups", "groups"],
		["Last login", "lastLogin"],
		["Tenant owner", "tenantOwner"],
	],
};

function iamValue(value: IamRow[string] | undefined, text: InventoryDocumentText): string | undefined {
	if (Array.isArray(value)) return value.length ? value.map(text).filter(Boolean).join(", ") : "None";
	if (typeof value === "boolean") return value ? "Yes" : "No";
	return text(value);
}

function countFact(facts: Record<string, string>, key: string, value: unknown, label: string) {
	const count = Array.isArray(value) ? value.length : value;
	if (typeof count === "number" && Number.isFinite(count) && count >= 0) facts[key] = `${label}: ${count}.`;
}

function iamReportContent(
	collection: IamCollection,
	row: IamRow,
	text: InventoryDocumentText,
	warnings: string[],
	publishedCatalog: boolean,
): ResourceContent {
	const values = iamFields[collection].map(([label, key]) => [label, iamValue(row[key], text)] as const);
	const sections: string[] = [];
	const facts: Record<string, string> = {};
	for (const [label, key] of iamFields[collection]) countFact(facts, key, row[key], label);
	if (
		typeof row.status === "string" &&
		["Active", "Disabled", "Expired", "Inactive", "ACTIVE", "PENDING"].includes(row.status)
	)
		facts.status = `Status: ${row.status}.`;
	const table = (title: string, headers: string[], keys: string[], entries: IamRow[string] | undefined) => {
		if (!Array.isArray(entries) || !entries.length) return;
		const rows = entries.map(entry => {
			const fields = apiFields(entry);
			return keys.map(key => {
				const value = fields?.[key];
				return Array.isArray(value) ? value.map(text).filter(Boolean).join(", ") : text(value);
			});
		});
		sections.push(`### ${title}`, inventoryDocumentTable(headers, rows));
	};
	table("Namespace assignments", ["Namespace", "Role"], ["namespace", "role"], row.assignments);
	table(
		"API group elements",
		["Namespace", "Element", "Methods", "Path pattern"],
		["namespace", "name", "methods", "pathRegex"],
		row.elementRefs,
	);
	if (Array.isArray(row.members))
		sections.push(
			"### Members",
			row.members.length ? row.members.map(member => `- ${text(member)}`).join("\n") : "None.",
		);
	const coverage = publishedCatalog
		? "XC returned this built-in item in the published Shared IAM catalog."
		: collection === "users"
			? "Coverage is limited to the active tenant’s user inventory and last-login projection."
			: "The typed IAM read verified the selected record and the displayed assignments.";
	if (!Object.keys(facts).length) facts.coverage = "IAM verified the selected record.";
	return {
		values,
		sections,
		facts,
		coverage: warnings.length
			? joinInventorySections([
					coverage,
					"Some IAM fields or relationships are unavailable.",
					...warnings.map(warning => `- ${text(warning)}`),
				])
			: coverage,
	};
}

function checkedIamScope(body: unknown, subject: InventorySubject, exact: boolean, allowCatalog: boolean) {
	const root = apiFields(body);
	if (!root) return body;
	const check = (value: unknown, builtIn = false) => {
		const row = apiFields(value);
		const metadata = apiFields(row?.metadata);
		const system = apiFields(row?.system_metadata);
		return (
			(inventoryTenantMatches(subject, row?.tenant, row?.tenant_id, metadata?.tenant, system?.tenant) ||
				(builtIn && isPublishedIamCatalogItem(row))) &&
			(!exact ||
				[row?.namespace, metadata?.namespace, system?.namespace].every(
					namespace => namespace == null || namespace === "system",
				)) &&
			(row?.name == null || metadata?.name == null || row.name === metadata.name)
		);
	};
	if (!check(root) || (root.object && !check(root.object)))
		throw new Error("XC returned IAM information outside the verified scope.");
	const scoped = { ...root };
	for (const key of ["items", "user_groups"]) {
		const entries = root[key];
		if (!Array.isArray(entries)) continue;
		const filtered = entries.filter(entry => check(entry, allowCatalog));
		if (filtered.length !== entries.length)
			scoped.errors = ["One or more IAM records were outside the verified scope."];
		scoped[key] = filtered;
	}
	return scoped;
}

async function readIamContent(
	options: ReadCollectionReport,
	collection: IamCollection,
	text: InventoryDocumentText,
): Promise<ResourceContent | undefined> {
	const { client, name, subject, checkCurrent, signal } = options;
	const namedPath = iamNamedPath(collection, name);
	if (collection !== "users" && !namedPath) return;
	const scopedSubject = subject.tenantId
		? subject
		: { ...subject, tenantId: (await client.readNamespaceInventory(signal)).tenantId };
	const report = await readIamReport(
		{ action: "show", collection, name },
		{ tenant: subject.tenant ?? null, contextName: null },
		async path => {
			checkCurrent();
			signal.throwIfAborted();
			const requestId = crypto.randomUUID();
			const response = await client.readIam(path, requestId, signal);
			checkCurrent();
			signal.throwIfAborted();
			const catalogPath =
				path === iamElementsPath ||
				((collection === "apiGroups" || collection === "roles") && path === iamListPath(collection, false));
			const body =
				response.status === 200 && !response.invalidBody
					? checkedIamScope(response.body, scopedSubject, path === namedPath, catalogPath)
					: undefined;
			return {
				status: response.status,
				body,
				requestId,
				...(response.invalidBody && { failure: "invalid-response" as const }),
			};
		},
		signal,
		Date.now(),
		{ exactName: true },
	);
	if (report.lookup === "not-found") return;
	if (report.lookup !== "found" || report.rows.length !== 1 || report.rows[0]?.name !== name)
		throw new Error("XC could not verify the exact IAM record.");
	return iamReportContent(collection, report.rows[0], text, report.warnings, report.publishedCatalog === true);
}

async function readNamespaceContent(
	options: ReadCollectionReport,
	text: InventoryDocumentText,
): Promise<ResourceContent | undefined> {
	const { client, name, subject, checkCurrent, signal } = options;
	if (!isNamespaceName(name)) return;
	const inventory = await client.readNamespaceInventory(signal);
	checkCurrent();
	signal.throwIfAborted();
	if (subject.tenantId && !inventoryTenantMatches(subject, inventory.tenantId))
		throw new Error("XC returned namespace inventory for a different tenant.");
	if (!inventory.names.includes(name)) return;
	const object = await client.readNamespace(name, signal, inventory.tenantId ?? subject.tenantId);
	if (!object) return;
	const disabled = typeof object.metadata.disable === "boolean" ? object.metadata.disable : undefined;
	const values = [
		["Description", text(object.description)],
		["Status", disabled === undefined ? undefined : disabled ? "Disabled" : "Enabled"],
	] as const;
	return {
		values,
		facts: {
			namespace:
				disabled === undefined
					? "The selected namespace exists in the active tenant."
					: disabled
						? "The namespace is disabled."
						: "The namespace is enabled.",
		},
		coverage: "The namespace read does not include user counts or a Console classification.",
	};
}

async function readAggregateContent(
	options: ReadCollectionReport,
	text: InventoryDocumentText,
): Promise<ResourceContent | undefined> {
	const { client, route, name, rowKey, subject, settings, execution, signal } = options;
	const reader = route.reader;
	if (!reader) return;
	const labelCatalog = reader.kind === "collection" && !!reader.arrayField;
	const composite = labelCatalog || reader.kind === "quotas";
	if (composite && !rowKey) return;
	const columns = consoleInventoryColumns(route);
	const result = await readConsoleInventoryRoute(
		route,
		{ ...newConsoleInventoryQuery(route, subject.namespace), columns: columns.map(field => field.id) },
		client,
		subject,
		settings,
		execution,
		signal,
	);
	const rows = result.rows.filter(
		(_, index) => result.rowNames?.[index] === name && (!composite || result.rowKeys?.[index] === rowKey),
	);
	if (!rows.length && !result.incomplete) return;
	if (rows.length !== 1) throw new Error("XC could not verify an exact record in the current inventory.");
	const fields = new Map(columns.map((field, index) => [field.id, rows[0]?.[index]]));
	const values = columns
		.filter(field => field.id !== "name")
		.map(field => [field.label, text(fields.get(field.id))] as const);
	const facts: Record<string, string> = {};
	let coverage: string;
	switch (reader.kind) {
		case "quotas":
			for (const field of ["usage", "maximum", "rate", "burst"]) {
				const value = fields.get(field);
				if (value && /^\d+(?:\.\d+)?$/.test(value))
					facts[field] = `${columns.find(item => item.id === field)?.label}: ${value}.`;
			}
			coverage = "The report shows this quota counter’s observed usage and any available limits.";
			break;
		case "support":
			facts.request = "The selected support request is present in the tenant’s request inventory.";
			coverage =
				"This view shows request metadata from the scoped list. Comments and attachments are outside its coverage.";
			break;
		case "reports-history":
			for (const [key, label] of [
				["reportStatus", "Generation status"],
				["deliveryStatus", "Delivery status"],
			]) {
				const value = fields.get(key!);
				if (value && ["SUCCESS", "FAILED", "PENDING", "IN_PROGRESS", "DELIVERED", "SENT"].includes(value))
					facts[key!] = `${label}: ${value}.`;
			}
			coverage = "The history response provides generation and delivery observations when available.";
			break;
		case "collection":
			if (labelCatalog) {
				facts.label =
					reader.arrayField === "label"
						? "The selected key and value are registered."
						: "The selected key is registered.";
				coverage = "The label catalog does not report where the key or value is used.";
			} else {
				const active = fields.get("active");
				if (active === "true" || active === "false")
					facts.active = active === "true" ? "The credential is active." : "The credential is inactive.";
				coverage = "Coverage is limited to credential metadata listed by XC.";
			}
			break;
		default:
			return;
	}
	if (result.incomplete) coverage += " XC returned partial collection coverage.";
	if (!Object.keys(facts).length) facts.coverage = "The scoped response verified the selected record.";
	return { values, facts, coverage };
}

export async function readInventoryCollectionReport(
	options: ReadCollectionReport,
): Promise<InventoryResourceDocument | undefined> {
	const { route, name, subject, checkCurrent, signal, console, analyze } = options;
	const reader = route.reader;
	if (!reader) return;
	const { text, consoleLinks } = inventoryResourceDocument(subject.secrets ?? [], console);
	const title = subject.namespace ? `${subject.namespace}/${name}` : name;
	checkCurrent();
	signal.throwIfAborted();
	const content =
		reader.kind === "iam"
			? await readIamContent(options, reader.collection, text)
			: reader.kind === "namespaces"
				? await readNamespaceContent(options, text)
				: await readAggregateContent(options, text);
	checkCurrent();
	signal.throwIfAborted();
	if (!content) return { markdown: `## ${text(title)}\n\nXC could not find this resource.` };
	const billingQuota = reader.kind === "quotas" ? consoleInventoryRoute("route-4f7a83b8ed6486c569b4") : undefined;
	const collection =
		consoleInventoryLink(console, route, subject.namespace)?.url ??
		(billingQuota && consoleInventoryLink(console, billingQuota)?.url);
	if (collection && !subject.secrets?.some(secret => secret && collection.includes(secret)))
		consoleLinks.add(collection);
	return {
		markdown: joinInventorySections([
			`## ${collection && consoleLinks.has(collection) ? `[${text(title)}](<${collection}>)` : text(title)}`,
			inventoryValuesTable(content.values),
			...(content.sections ?? []),
			content.coverage,
		]),
		consoleLinks,
		...(analyze && {
			analyze: analysisSignal =>
				analyzeInventoryFacts(route.label, content.facts, content.coverage, analyze, checkCurrent, analysisSignal),
		}),
	};
}
