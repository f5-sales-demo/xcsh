import type { ConsoleLink } from "../internal-urls/console-links";
import {
	type IamCollection,
	iamCollectionNames,
	iamCollections,
	iamElementsPath,
	iamLastLoginPath,
	iamListPath,
	iamNamedPath,
} from "./xcsh-iam-paths";

export interface IamFilters {
	search?: string;
	status?: string;
	namespace?: string;
	group?: string;
	role?: string;
	apiGroup?: string;
	tenantOwner?: boolean;
}

export interface IamQuery {
	action: "list" | "show" | "overview";
	collection?: IamCollection;
	name?: string;
	filters?: IamFilters;
	contextName?: string;
}

const iamFilterKeys = {
	users: ["search", "status", "namespace", "group", "role", "tenantOwner"],
	groups: ["search", "namespace", "role"],
	roles: ["search", "namespace", "group", "apiGroup"],
	tenantAccess: ["search", "status", "group"],
	apiGroups: ["search"],
	serviceCredentials: ["search", "status", "namespace", "group", "role"],
} as const satisfies Record<IamCollection, readonly (keyof IamFilters)[]>;

const statuses: Partial<Record<IamCollection, readonly string[]>> = {
	users: ["active", "disabled"],
	tenantAccess: ["active", "pending"],
	serviceCredentials: ["active", "expired", "inactive"],
};

export function validateIamQuery(query: IamQuery): string | undefined {
	const { action, collection, filters, name } = query;
	const filtered = filters && Object.keys(filters).length > 0;
	if (action === "overview") {
		if (filtered || collection !== undefined || name !== undefined)
			return "Use overview without a collection, filters, or a name.";
		return;
	}
	if (!collection) return "Choose an IAM collection.";
	if (action === "show") {
		if (!name?.trim() || filtered) return "Use show with a canonical user ID or object name and omit filters.";
		return;
	}
	if (name !== undefined) return "Use show for a named result or filters.search to search a collection.";
	if (!filters) return;
	const keys: readonly string[] = iamFilterKeys[collection];
	if (
		Object.entries(filters).some(
			([key, value]) => !keys.includes(key) || (typeof value === "string" && !value.trim()),
		)
	)
		return `Use these filters for ${iamCollections[collection].label}: ${keys.join(", ")}.`;
	const status = filters.status?.trim().toLowerCase();
	if (status && status !== "all" && !statuses[collection]?.includes(status))
		return `Choose a status from ${statuses[collection]?.join(", ")} or all.`;
}

type Assignment = { namespace: string; role: string };
type Element = { name: string; namespace: string | null; methods?: string[] | null; pathRegex?: string | null };
type Coverage = "complete" | "partial" | "unavailable";
export type IamRow = {
	name: string;
	[key: string]: string | number | boolean | null | string[] | Assignment[] | Element[];
};
type Fields = Record<string, unknown>;
export type IamAccountAnalysisField = "created" | "otpEnabled";

export interface IamReadResult {
	status: number;
	body?: unknown;
	requestId: string;
	failure?: "invalid-response" | "timeout" | "network";
}

export type IamRead = (path: string, signal?: AbortSignal) => Promise<IamReadResult>;
export type IamScope = { tenant: string | null; contextName: string | null };
export interface IamReport {
	schemaVersion: 1;
	action: IamQuery["action"];
	scope: IamScope;
	collection?: IamCollection;
	name?: string;
	filters: IamFilters;
	rows: IamRow[];
	availability?: { collection: IamCollection; count: number | null; completeness: Coverage }[];
	completeness: Coverage;
	counts: { inventory: number | null; matched: number | null; returned: number };
	/** Saved reports from before complete lists can still contain paging metadata. */
	page?: { number: number; size: number; next: number | null };
	lookup?: "found" | "not-found" | "ambiguous" | "unavailable";
	publishedCatalog?: true;
	warnings: string[];
	requests: { source: string; requestId: string; status: number }[];
}

export type IamToolReport = IamReport & { consoleLinks: ConsoleLink[]; binding?: string; reused?: true };

export function isIamToolReport(value: unknown): value is IamToolReport {
	if (!value || typeof value !== "object") return false;
	const report = value as Partial<IamToolReport>;
	return (
		report.schemaVersion === 1 &&
		!!report.scope &&
		!!report.counts &&
		(report.collection === undefined || Object.hasOwn(iamCollections, report.collection)) &&
		Array.isArray(report.rows) &&
		Array.isArray(report.warnings) &&
		Array.isArray(report.consoleLinks)
	);
}

function fields(value: unknown): Fields | undefined {
	if (value && typeof value === "object" && !Array.isArray(value)) return value as Fields;
}

function text(value: unknown): string | null {
	if (typeof value !== "string") return null;
	return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim() || null;
}

function description(value: unknown): string | null {
	return value === "" ? "" : text(value);
}

function array<T>(value: unknown, parse: (item: unknown) => T | null): T[] | null {
	if (!Array.isArray(value)) return null;
	const mapped = value.map(parse);
	return mapped.every(item => item !== null) ? (mapped as T[]) : null;
}

function ref(value: unknown): string | null {
	return text(typeof value === "string" ? value : fields(value)?.name);
}

function assignments(value: unknown): Assignment[] | null {
	return array(value, item => {
		const namespace = text(fields(item)?.namespace);
		const role = text(fields(item)?.role);
		return namespace && role ? { namespace, role } : null;
	});
}

function credentialAssignments(value: unknown): Assignment[] | null {
	const map = fields(fields(value)?.namespace_role_map);
	if (!map) return null;
	const entries = Object.entries(map).map(([namespace, value]) => {
		const roles = array(fields(value)?.names, text);
		const ns = text(namespace);
		return roles && ns ? roles.map(role => ({ namespace: ns, role })) : null;
	});
	return entries.every(entry => entry !== null) ? entries.flatMap(entry => entry ?? []) : null;
}

function namespaces(roles: Assignment[] | null): string[] | null {
	return roles && [...new Set(roles.map(({ namespace }) => namespace))];
}

function date(value: unknown): string | null {
	const dateText = text(value);
	return dateText && /^\d{4}-\d{2}-\d{2}T/.test(dateText) && Number.isFinite(Date.parse(dateText)) ? dateText : null;
}

function login(value: unknown): string | null {
	if (value === "" || value === null) return "Never";
	const timestamp = date(value);
	return timestamp?.startsWith("0001-01-01T00:00:00") ? "Never" : timestamp;
}

function elementRef(value: unknown): Element | null {
	const record = fields(value);
	const name = ref(value);
	return name ? { name, namespace: text(record?.namespace) } : null;
}

export function isPublishedIamCatalogItem(value: unknown): boolean {
	const raw = fields(value);
	const metadata = fields(raw?.metadata);
	const system = fields(raw?.system_metadata);
	const tenants = [raw?.tenant, metadata?.tenant, system?.tenant].filter(value => value != null && value !== "");
	const namespaces = [raw?.namespace, metadata?.namespace, system?.namespace].filter(
		value => value != null && value !== "",
	);
	return (
		tenants.length > 0 &&
		tenants.every(value => value === "ves-io") &&
		namespaces.length > 0 &&
		namespaces.every(value => value === "shared")
	);
}

function canonicalName(listItem: Fields): string | null {
	return text(listItem.name) ?? text(fields(listItem.metadata)?.name);
}

function normalize(collection: IamCollection, raw: Fields, name: string, now: number): IamRow {
	switch (collection) {
		case "users": {
			const configured = assignments(raw.namespace_roles);
			return {
				name,
				email: text(raw.email),
				type: text(raw.type),
				userName: [text(raw.first_name), text(raw.last_name)].filter(Boolean).join(" ") || null,
				idmType: text(raw.idm_type),
				namespaces: namespaces(configured),
				groups: array(raw.group_names, text),
				lastLogin: login(raw.last_login_timestamp),
				status: typeof raw.disabled === "boolean" ? (raw.disabled ? "Disabled" : "Active") : null,
				tenantOwner: typeof raw.domain_owner === "boolean" ? raw.domain_owner : null,
				assignments: configured,
			};
		}
		case "groups": {
			const configured = assignments(raw.namespace_roles);
			const members = array(raw.usernames, text);
			return {
				name,
				displayName: text(raw.display_name),
				description: description(raw.description),
				type: text(raw.sync_mode),
				users: members?.length ?? null,
				members,
				namespaces: namespaces(configured),
				assignments: configured,
			};
		}
		case "roles":
			return { name, apiGroups: array(raw.api_groups, ref), directUsers: null, groups: null, namespaces: null };
		case "tenantAccess": {
			const spec = fields(raw.spec) ?? fields(raw.get_spec);
			return {
				name,
				tenantId: text(spec?.tenant_id),
				description: description(fields(raw.metadata)?.description ?? raw.description),
				groups: array(spec?.allowed_groups, ref),
				status: text(spec?.status),
			};
		}
		case "apiGroups": {
			const spec = fields(raw.spec) ?? fields(raw.get_spec);
			const elements = array(spec?.elements, elementRef);
			return { name, elements: elements?.length ?? null, elementRefs: elements };
		}
		case "serviceCredentials": {
			const configured = credentialAssignments(raw.namespace_access);
			const expiry = date(raw.expiry_timestamp);
			const expired = expiry !== null && Date.parse(expiry) <= now;
			return {
				name,
				email: text(raw.user_email),
				type: text(raw.type),
				namespaces: namespaces(configured),
				groups: array(raw.user_group_names, text),
				created: date(raw.create_timestamp),
				expiry,
				status: expired
					? "Expired"
					: raw.active === false
						? "Inactive"
						: expiry && raw.active === true
							? "Active"
							: null,
				assignments: configured,
			};
		}
	}
}

const requiredFields: Record<IamCollection, readonly string[]> = {
	users: ["type", "userName", "namespaces", "groups", "lastLogin", "status", "tenantOwner"],
	groups: ["description", "type", "users", "namespaces"],
	roles: ["apiGroups", "directUsers", "groups"],
	tenantAccess: ["tenantId", "description", "groups", "status"],
	apiGroups: ["elements"],
	serviceCredentials: ["email", "type", "namespaces", "groups", "created", "expiry", "status"],
};

function missing(row: IamRow, keys: readonly string[]): string[] {
	return keys.filter(key => row[key] == null);
}

interface Inventory {
	rows: IamRow[];
	completeness: Coverage;
}

const compare = (value: string) => value.trim().toLowerCase();
const exact = (expected: string, actual: unknown) =>
	typeof actual === "string" && compare(actual) === compare(expected);
const contains = (expected: string, actual: unknown) =>
	typeof actual === "string" && compare(actual).includes(compare(expected));
const has = (expected: string, values: unknown) =>
	Array.isArray(values) && values.some(value => exact(expected, value));
const configuredRole = (role: string, namespace: string | undefined, value: unknown) =>
	Array.isArray(value) &&
	value.some(item => exact(role, item.role) && (!namespace || exact(namespace, item.namespace)));

function matches(row: IamRow, filters: IamFilters): boolean {
	const { search, status, namespace, group, role, apiGroup, tenantOwner } = filters;
	return (
		(!search ||
			[row.name, row.userName, row.displayName, row.email, row.description, row.tenantId].some(value =>
				contains(search, value),
			)) &&
		(!status || exact("all", status) || exact(status, row.status)) &&
		(!namespace || has(namespace, row.namespaces)) &&
		(!group || has(group, row.groups)) &&
		(!role || configuredRole(role, namespace, row.assignments)) &&
		(!apiGroup || has(apiGroup, row.apiGroups)) &&
		(tenantOwner === undefined || row.tenantOwner === tenantOwner)
	);
}

function lookupRows(rows: IamRow[], name: string): IamRow[] {
	const canonical = rows.filter(row => row.name === name);
	if (canonical.length) return canonical;
	const equivalent = rows.filter(row => exact(name, row.name));
	return equivalent.length
		? equivalent
		: rows.filter(row => [row.userName, row.displayName, row.email, row.tenantId].some(value => exact(name, value)));
}

function iamFilterFields(filters: IamFilters): string[] {
	return Object.entries(filters).flatMap(([key, value]) => {
		if (key === "search" || (key === "status" && exact("all", value))) return [];
		const rowFields: Record<string, string> = {
			group: "groups",
			apiGroup: "apiGroups",
			role: "assignments",
			namespace: "namespaces",
		};
		return [rowFields[key] ?? key];
	});
}

export function reuseIamList(report: IamToolReport, query: IamQuery): IamToolReport | undefined {
	if (
		query.action !== "list" ||
		report.action !== "list" ||
		report.collection !== query.collection ||
		report.completeness !== "complete" ||
		Object.keys(report.filters).length ||
		report.rows.length !== report.counts.inventory
	)
		return;
	const filters = query.filters ?? {};
	if (!Object.keys(filters).length) return;
	if (report.rows.some(row => missing(row, iamFilterFields(filters)).length)) return;
	const rows = report.rows.filter(row => matches(row, filters));
	const { page: _page, ...source } = report;
	return {
		...source,
		filters,
		rows,
		counts: { inventory: report.counts.inventory, matched: rows.length, returned: rows.length },
		reused: true,
	};
}

function availabilityWarning(status: number, failure?: IamReadResult["failure"]): string {
	if (status === 401) return "authentication required (HTTP 401)";
	if (status === 403) return "access denied (HTTP 403)";
	if (failure === "invalid-response") return "unexpected JSON response";
	if (failure === "timeout") return "request timed out";
	return status ? `HTTP ${status}` : "request failed";
}

function projectIamInventory<Row>(
	collection: IamCollection,
	value: unknown,
	project: (item: Fields, name: string) => Row,
): { rows: Row[]; completeness: Coverage } {
	const collectionRows = fields(value)?.[collection === "groups" ? "user_groups" : "items"];
	if (!Array.isArray(collectionRows)) return { rows: [], completeness: "unavailable" };
	const rows = collectionRows.flatMap(item => {
		const object = fields(item);
		const name = object && canonicalName(object);
		return name ? [project(object, name)] : [];
	});
	const errors = fields(value)?.errors;
	const incomplete =
		rows.length !== collectionRows.length || (errors != null && (!Array.isArray(errors) || errors.length > 0));
	return { rows, completeness: incomplete ? "partial" : "complete" };
}

export function parseIamInventory(
	collection: IamCollection,
	value: unknown,
	now = Date.now(),
	accountField?: IamAccountAnalysisField,
): Inventory {
	return projectIamInventory(collection, value, (item, name) => {
		const row = normalize(collection, item, name, now);
		if (collection === "users" && accountField === "created") row.created = date(item.creation_timestamp);
		if (collection === "users" && accountField === "otpEnabled")
			row.otpEnabled = typeof item.otp_enabled === "boolean" ? item.otp_enabled : null;
		return row;
	});
}

export function parseIamUserAccounts(value: unknown) {
	return projectIamInventory("users", value, (item, name) => ({
		name,
		email: text(item.email),
		uid: text(item.uid) ?? text(fields(item.metadata)?.uid),
	}));
}

export async function readIamReport(
	query: IamQuery,
	scope: IamScope,
	read: IamRead,
	signal?: AbortSignal,
	now = Date.now(),
	{ exactName = false, accountField }: { exactName?: boolean; accountField?: IamAccountAnalysisField } = {},
): Promise<IamReport> {
	const report: IamReport = {
		schemaVersion: 1,
		action: query.action,
		scope,
		filters: query.filters ?? {},
		rows: [],
		completeness: "complete",
		counts: { inventory: null, matched: null, returned: 0 },
		warnings: [],
		requests: [],
	};
	const warn = (message: string) => {
		if (!report.warnings.includes(message)) report.warnings.push(message);
	};
	const request = async (source: string, path: string): Promise<Fields | undefined> => {
		signal?.throwIfAborted();
		const result = await read(path, signal);
		signal?.throwIfAborted();
		report.requests.push({ source, requestId: result.requestId, status: result.status });
		const value = fields(result.body);
		if (result.status >= 200 && result.status < 300 && value && !result.failure) return value;
		warn(
			`${source}: ${availabilityWarning(result.status, result.failure ?? (result.status === 200 ? "invalid-response" : undefined))}.`,
		);
	};
	const catalog = new Set<string>();
	const inventory = async (collection: IamCollection, inventoryOnly = false): Promise<Inventory> => {
		const label = iamCollections[collection].label;
		const value = await request(label, iamListPath(collection, inventoryOnly));
		const result = parseIamInventory(collection, value, now, accountField);
		if (exactName && collection === query.collection && (collection === "apiGroups" || collection === "roles")) {
			const entries = value?.items;
			if (Array.isArray(entries))
				for (const entry of entries) {
					const row = fields(entry);
					const name = row && canonicalName(row);
					if (name && isPublishedIamCatalogItem(row)) catalog.add(name);
				}
		}
		if (value && result.completeness === "unavailable")
			warn(`${label}: inventory did not contain an array of records.`);
		if (result.completeness === "partial") warn(`${label}: some inventory records are missing or invalid.`);
		return result;
	};

	if (query.action === "overview") {
		report.availability = await Promise.all(
			iamCollectionNames.map(async collection => {
				const result = await inventory(collection, true);
				return {
					collection,
					completeness: result.completeness,
					count: result.completeness === "unavailable" ? null : result.rows.length,
				};
			}),
		);
		report.completeness = report.availability.every(row => row.completeness === "complete")
			? "complete"
			: report.availability.every(row => row.completeness === "unavailable")
				? "unavailable"
				: "partial";
		report.counts.returned = report.availability.length;
		return report;
	}

	const collection = query.collection!;
	const label = iamCollections[collection].label;
	report.collection = collection;
	const result = await inventory(collection);
	report.completeness = result.completeness;
	if (result.completeness === "unavailable") {
		if (query.action === "show") report.lookup = "unavailable";
		return report;
	}
	report.counts.inventory = result.rows.length;
	const named = query.action === "show";
	const name = named ? query.name!.trim() : undefined;
	if (name !== undefined) report.name = name;
	let rows =
		name === undefined
			? result.rows
			: exactName
				? result.rows.filter(row => row.name === name)
				: lookupRows(result.rows, name);
	if (named) {
		report.lookup =
			rows.length > 1
				? "ambiguous"
				: rows.length === 1
					? "found"
					: result.completeness === "complete"
						? "not-found"
						: "unavailable";
		if (rows.length > 1) warn("That name matches multiple records. Use the exact user ID or object name.");
	}

	// Fetch projected metadata for all rows before filtering only when a filter needs it.
	const filterFields = iamFilterFields(report.filters);
	const detailKeys = collection === "roles" ? ["apiGroups"] : requiredFields[collection];
	const attempted = new Set<IamRow>();
	if (exactName && report.lookup === "found" && catalog.has(rows[0]!.name)) {
		report.publishedCatalog = true;
		attempted.add(rows[0]!);
	}
	if (exactName && report.lookup === "found" && collection !== "users" && !report.publishedCatalog) {
		const row = rows[0]!;
		const path = iamNamedPath(collection, row.name);
		if (!path) {
			report.lookup = "unavailable";
			return report;
		}
		const detail = await request(`${label} detail`, path);
		const object = fields(detail?.object) ?? detail;
		if (!object || canonicalName(object) !== row.name) {
			report.lookup = report.requests.at(-1)?.status === 404 ? "not-found" : "unavailable";
			report.completeness = "partial";
			if (object) warn(`${label} detail did not match its inventory record.`);
			return report;
		}
		const enriched = normalize(collection, object, row.name, now);
		for (const [key, value] of Object.entries(enriched)) if (value !== null) row[key] = value;
		attempted.add(row);
	}
	const mergeDetail = async (row: IamRow, keys: readonly string[]) => {
		if (attempted.has(row) || !missing(row, keys).length) return;
		const path = iamNamedPath(collection, row.name);
		if (!path) return;
		attempted.add(row);
		const detail = await request(`${label} detail`, path);
		if (!detail || canonicalName(fields(detail.object) ?? detail) !== row.name) {
			if (detail) warn(`${label} detail did not match its inventory record.`);
			return;
		}
		const enriched = normalize(collection, detail, row.name, now);
		for (const [key, value] of Object.entries(enriched)) {
			if (row[key] == null && value !== null) row[key] = value;
		}
	};
	const enrich = async (targets: IamRow[], keys: readonly string[]) => {
		const required = targets.filter(row => missing(row, keys).length);
		for (let index = 0; index < required.length; index += 6)
			await Promise.all(required.slice(index, index + 6).map(row => mergeDetail(row, keys)));
	};

	if (collection === "users" && !accountField && rows.some(row => row.lastLogin === null)) {
		const response = await request("Users last login", iamLastLoginPath);
		const map = fields(response?.last_login_map);
		if (map) {
			for (const row of rows) {
				const key = [row.name, row.email].find(item => typeof item === "string" && Object.hasOwn(map, item));
				if (row.lastLogin === null && typeof key === "string") row.lastLogin = login(map[key]);
			}
		}
	}
	if (collection === "roles" && rows.length && report.lookup !== "ambiguous") {
		const [users, groups] = await Promise.all([inventory("users"), inventory("groups")]);
		const userCoverage = users.completeness === "complete" && users.rows.every(row => row.assignments != null);
		const groupCoverage = groups.completeness === "complete" && groups.rows.every(row => row.assignments != null);
		if (!userCoverage || !groupCoverage) warn("Some configured role assignments could not be verified.");
		for (const row of rows) {
			const assignedUsers = users.rows.filter(user => configuredRole(row.name, undefined, user.assignments));
			const assignedGroups = groups.rows.filter(group => configuredRole(row.name, undefined, group.assignments));
			row.directUsers = userCoverage ? assignedUsers.length : null;
			row.groups = groupCoverage ? assignedGroups.map(group => group.name).sort() : null;
			row.namespaces =
				userCoverage && groupCoverage
					? [
							...new Set(
								[...assignedUsers, ...assignedGroups].flatMap(item =>
									(item.assignments as Assignment[])
										.filter(assignment => exact(row.name, assignment.role))
										.map(assignment => assignment.namespace),
								),
							),
						].sort()
					: null;
		}
	}
	if (!named) {
		if (collection !== "users")
			await enrich(
				rows,
				filterFields.filter(key => collection !== "roles" || key === "apiGroups"),
			);
		if (rows.some(row => missing(row, filterFields).length))
			warn("Some records could not be evaluated against the requested filters.");
		rows = rows.filter(row => matches(row, report.filters));
	}
	rows.sort((a, b) => a.name.localeCompare(b.name, "en-US"));
	report.counts.matched = rows.length;
	if (collection !== "users" && report.lookup !== "ambiguous") await enrich(rows, detailKeys);
	if (collection === "apiGroups" && report.lookup === "found") {
		const row = rows[0]!;
		const references = row.elementRefs as Element[] | null;
		if (references?.length) {
			const response = await request("API group element details", iamElementsPath);
			const items = Array.isArray(response?.items) ? response.items : [];
			const key = (element: Element) => JSON.stringify([element.namespace, element.name]);
			const definitions = new Map<string, Pick<Element, "methods" | "pathRegex">>();
			for (const item of items) {
				const raw = fields(item);
				if (!raw) continue;
				const element = elementRef(raw);
				const spec = fields(raw.get_spec);
				if (element && spec) {
					definitions.set(key(element), {
						methods: array(spec.methods, text),
						pathRegex: text(spec.path_regex),
					});
				}
			}
			row.elementRefs = references.map(element => ({
				...element,
				methods: null,
				pathRegex: null,
				...definitions.get(key(element)),
			}));
			if ((row.elementRefs as Element[]).some(element => element.methods == null || element.pathRegex == null))
				warn("Some API group element details are unavailable.");
		}
	}

	const coverageFields = collection === "users" && accountField ? [accountField] : requiredFields[collection];
	const unavailable = new Set(rows.flatMap(row => missing(row, coverageFields)));
	if (unavailable.size && report.lookup !== "ambiguous")
		warn(`${label}: some values are unavailable (${[...unavailable].join(", ")}).`);
	// List rows use the inventory fields. Named reports include membership and element definitions.
	report.rows = rows.map(row => {
		if (report.lookup === "found") return row;
		const { members: _members, elementRefs: _elements, ...summary } = row;
		return summary;
	});
	report.counts.returned = report.rows.length;
	if (
		report.warnings.length &&
		report.completeness === "complete" &&
		(report.lookup !== "ambiguous" || report.warnings.length > 1)
	)
		report.completeness = "partial";
	return report;
}
