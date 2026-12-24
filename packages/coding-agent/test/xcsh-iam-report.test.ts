import { expect, it } from "bun:test";
import { type IamQuery, type IamRead, readIamReport, validateIamQuery } from "../src/services/xcsh-iam";
import {
	iamCollections,
	iamElementsPath,
	iamLastLoginPath,
	iamListPath,
	iamNamedPath,
	isIamReadPath,
} from "../src/services/xcsh-iam-paths";

const scope = { tenant: "synthetic", contextName: "synthetic-profile" };
const recent = "2026-12-20T12:30:00Z";
const future = "2027-12-20T12:30:00Z";
const now = Date.parse("2026-12-24T12:30:00Z");
const assignment = { namespace: "sandbox", role: "report-reader" };
const user = {
	name: "sam@example.test",
	email: "sam@example.test",
	first_name: "Sam",
	last_name: "Tester",
	type: "USER",
	idm_type: "SSO",
	disabled: false,
	domain_owner: true,
	group_names: ["reporters"],
	namespace_roles: [assignment],
	last_login_timestamp: recent,
};

function fixture(data: Record<string, unknown>, statuses: Record<string, number> = {}) {
	const paths: string[] = [];
	const read: IamRead = async path => {
		expect(isIamReadPath(path)).toBe(true);
		paths.push(path);
		return { status: statuses[path] ?? 200, body: data[path], requestId: String(paths.length) };
	};
	return { paths, report: (query: IamQuery) => readIamReport(query, scope, read, undefined, now) };
}

it("filters users by configured access, tenant ownership and status, then pages the matches", async () => {
	const rows = Array.from({ length: 23 }, (_, index) => ({
		...user,
		name: `account-${String(index).padStart(2, "0")}@example.test`,
		disabled: index > 16,
	}));
	const iam = fixture({ [iamCollections.users.path]: { items: rows } });
	const result = await iam.report({
		action: "list",
		collection: "users",
		filters: { status: "active", group: "reporters", namespace: "sandbox", role: "report-reader", tenantOwner: true },
		page: 2,
	});
	expect(result.counts).toEqual({ inventory: 23, matched: 17, returned: 7 });
	expect(result.page).toEqual({ number: 2, size: 10, next: null });
	expect(result.rows[0]?.name).toBe("account-10@example.test");
	expect(result.rows[0]?.lastLogin).toBe(recent);
	expect(result.scope).toEqual(scope);
	expect(result.completeness).toBe("complete");
	expect(iam.paths).toEqual([iamCollections.users.path]);
});

it("resolves canonical users, keeps duplicate display names ambiguous, and fills missing last login", async () => {
	const iam = fixture({
		[iamCollections.users.path]: {
			items: [
				{ ...user, last_login_timestamp: undefined },
				{ ...user, name: "sam2@example.test" },
			],
		},
		[iamLastLoginPath]: { last_login_map: { [user.name]: null } },
	});
	const named = await iam.report({ action: "show", collection: "users", name: user.name });
	expect(named.lookup).toBe("found");
	expect(named.rows[0]?.lastLogin).toBe("Never");
	expect(iam.paths).toEqual([iamCollections.users.path, iamLastLoginPath]);
	const ambiguous = await iam.report({ action: "show", collection: "users", name: "Sam Tester" });
	expect(ambiguous.lookup).toBe("ambiguous");
	expect(ambiguous.rows.map(row => row.name)).toEqual([user.name, "sam2@example.test"]);
	const missing = await iam.report({ action: "show", collection: "users", name: "missing@example.test" });
	expect(missing.lookup).toBe("not-found");
});

it("reads group membership and reports roles' direct and group assignments independently", async () => {
	const group = {
		name: "reporters",
		display_name: "Reporters",
		description: "",
		sync_mode: "SELF",
		namespace_roles: [assignment],
		usernames: [user.name],
	};
	const iam = fixture({
		[iamCollections.groups.path]: { user_groups: [group, { ...group, name: "empty", usernames: [] }] },
		[iamCollections.roles.path]: {
			items: [
				{ name: "report-reader", api_groups: ["inventory-api"] },
				{ name: "unused", api_groups: [] },
			],
		},
		[iamCollections.users.path]: { items: [user, { ...user, name: "second@example.test", namespace_roles: [] }] },
	});
	const named = await iam.report({ action: "show", collection: "groups", name: "Reporters" });
	expect(named.rows[0]).toMatchObject({
		users: 1,
		members: [user.name],
		namespaces: ["sandbox"],
		assignments: [assignment],
	});
	const roles = await iam.report({ action: "list", collection: "roles" });
	expect(roles.rows).toEqual([
		{
			name: "report-reader",
			apiGroups: ["inventory-api"],
			directUsers: 1,
			groups: ["empty", "reporters"],
			namespaces: ["sandbox"],
		},
		{ name: "unused", apiGroups: [], directUsers: 0, groups: [], namespaces: [] },
	]);
	const related = await iam.report({
		action: "list",
		collection: "roles",
		filters: { group: "reporters", apiGroup: "inventory-api" },
	});
	expect(related.counts.matched).toBe(1);
});

it("does not present a failed role join as zero assignments", async () => {
	const iam = fixture(
		{
			[iamCollections.roles.path]: { items: [{ name: "report-reader", api_groups: [] }] },
			[iamCollections.groups.path]: { user_groups: [] },
		},
		{ [iamCollections.users.path]: 403 },
	);
	const result = await iam.report({ action: "list", collection: "roles" });
	expect(result.rows[0]).toMatchObject({ directUsers: null, groups: [] });
	expect(result.completeness).toBe("partial");
	expect(result.warnings.join(" ")).toContain("access denied (HTTP 403)");
});

it("uses projected tenant access fields and enriches missing status before applying filters", async () => {
	const iam = fixture({
		[iamListPath("tenantAccess", false)]: {
			items: [
				{ name: "external", description: "External demo" },
				{
					name: "internal",
					description: "",
					get_spec: { tenant_id: "fixture-1", status: "ACTIVE", allowed_groups: [] },
				},
			],
		},
		[iamNamedPath("tenantAccess", "external")!]: {
			metadata: { name: "external", description: "External demo" },
			spec: { tenant_id: "fixture-2", status: "PENDING", allowed_groups: [{ name: "reporters" }] },
		},
	});
	const result = await iam.report({
		action: "list",
		collection: "tenantAccess",
		filters: { status: "pending", group: "reporters" },
	});
	expect(result.rows).toEqual([
		{
			name: "external",
			description: "External demo",
			tenantId: "fixture-2",
			status: "PENDING",
			groups: ["reporters"],
		},
	]);
	expect(result.completeness).toBe("complete");
	expect(result.counts).toEqual({ inventory: 2, matched: 1, returned: 1 });
});

it("counts API group elements in lists and joins named elements by namespace and name", async () => {
	const name = "inventory-api";
	const group = {
		name,
		get_spec: {
			elements: [
				{ name: "read-item", namespace: "shared" },
				{ name: "unavailable-item", namespace: "shared" },
			],
		},
	};
	const iam = fixture({
		[iamListPath("apiGroups", false)]: { items: [group, { name: "empty-api", get_spec: { elements: [] } }] },
		[iamElementsPath]: {
			items: [
				{ name: "read-item", namespace: "shared", get_spec: { methods: ["GET"], path_regex: "^/api/items$" } },
				{ name: "read-item", namespace: "system", get_spec: { methods: ["GET"], path_regex: "^/different$" } },
			],
		},
	});
	const list = await iam.report({ action: "list", collection: "apiGroups" });
	expect(list.rows).toEqual([
		{ name: "empty-api", elements: 0 },
		{ name, elements: 2 },
	]);
	expect(iam.paths).toEqual([iamListPath("apiGroups", false)]);
	const show = await iam.report({ action: "show", collection: "apiGroups", name });
	expect(show.rows[0]?.elementRefs).toEqual([
		{ name: "read-item", namespace: "shared", methods: ["GET"], pathRegex: "^/api/items$" },
		{ name: "unavailable-item", namespace: "shared", methods: null, pathRegex: null },
	]);
	expect(show.completeness).toBe("partial");
});

it("selects active and expired credential metadata without returning supplied secret fields", async () => {
	const credential = {
		name: "lab-token",
		user_email: "lab-token@example.test",
		type: "SERVICE_API_TOKEN",
		active: true,
		create_timestamp: recent,
		expiry_timestamp: future,
		namespace_access: { namespace_role_map: { sandbox: { names: ["report-reader"], token: "nested-secret" } } },
		user_group_names: [],
		api_token: "unintended-secret",
		private_key: "unintended-key",
	};
	const iam = fixture({
		[iamCollections.serviceCredentials.path]: {
			items: [credential, { ...credential, name: "expired", expiry_timestamp: recent }],
		},
	});
	const active = await iam.report({
		action: "list",
		collection: "serviceCredentials",
		filters: { status: "active", role: "report-reader", namespace: "sandbox" },
	});
	expect(active.rows[0]).toMatchObject({
		name: credential.name,
		email: credential.user_email,
		status: "Active",
		groups: [],
		namespaces: ["sandbox"],
		assignments: [assignment],
	});
	const expired = await iam.report({
		action: "list",
		collection: "serviceCredentials",
		filters: { status: "expired" },
	});
	expect(expired.rows.map(row => row.name)).toEqual(["expired"]);
	expect(JSON.stringify([active, expired])).not.toMatch(/unintended-|nested-secret|private_key|api_token/);
});

it("distinguishes empty inventories, invalid records, and authentication or permission failures", async () => {
	const iam = fixture(
		{
			[iamCollections.users.path]: { items: [] },
			[iamCollections.groups.path]: { user_groups: [null] },
			[iamCollections.roles.path]: { items: [] },
			[iamCollections.apiGroups.path]: { items: [] },
			[iamCollections.serviceCredentials.path]: { items: {} },
		},
		{ [iamCollections.tenantAccess.path]: 403, [iamCollections.roles.path]: 401 },
	);
	const result = await iam.report({ action: "overview" });
	expect(result.availability).toEqual([
		{ collection: "users", completeness: "complete", count: 0 },
		{ collection: "groups", completeness: "partial", count: 0 },
		{ collection: "roles", completeness: "unavailable", count: null },
		{ collection: "tenantAccess", completeness: "unavailable", count: null },
		{ collection: "apiGroups", completeness: "complete", count: 0 },
		{ collection: "serviceCredentials", completeness: "unavailable", count: null },
	]);
	expect(result.requests).toHaveLength(6);
	expect(result.completeness).toBe("partial");
	expect(result.warnings.join(" ")).toContain("authentication required (HTTP 401)");
});

it("discards a cancelled report before any additional read", async () => {
	const controller = new AbortController();
	let calls = 0;
	const promise = readIamReport(
		{ action: "list", collection: "users" },
		scope,
		async () => {
			calls++;
			controller.abort();
			return { status: 200, body: { items: [] }, requestId: "fixture" };
		},
		controller.signal,
	);
	await expect(promise).rejects.toThrow();
	expect(calls).toBe(1);
});

it("admits only exact IAM projection paths and compatible filters", () => {
	const base = iamCollections.groups.path;
	for (const path of [
		`${base}/../users`,
		`${base}/%2e%2e`,
		`${base}?name=unexpected`,
		`${base}/record/extra`,
		`https://example.test${base}`,
	])
		expect(isIamReadPath(path)).toBe(false);
	expect(iamNamedPath("users", user.name)).toBeUndefined();
	expect(validateIamQuery({ action: "list", collection: "apiGroups", filters: { status: "all" } })).toBeDefined();
	expect(
		validateIamQuery({ action: "list", collection: "serviceCredentials", filters: { status: "all" } }),
	).toBeUndefined();
});

it("returns a continuation after 100 API groups and reads the next page only on a separate call", async () => {
	const items = Array.from({ length: 230 }, (_, index) => ({
		name: `synthetic-api-${String(index).padStart(3, "0")}`,
		get_spec: { elements: [] },
	}));
	const path = iamListPath("apiGroups", false);
	const iam = fixture({ [path]: { items } });
	const first = await iam.report({ action: "list", collection: "apiGroups", pageSize: 100 });
	expect(first.counts).toEqual({ inventory: 230, matched: 230, returned: 100 });
	expect(first.page).toEqual({ number: 1, size: 100, next: 2 });
	expect(iam.paths).toEqual([path]);
	const next = await iam.report({ action: "list", collection: "apiGroups", pageSize: 100, page: first.page!.next! });
	expect(next.rows[0]?.name).toBe("synthetic-api-100");
	expect(next.page?.next).toBe(3);
	expect(iam.paths).toEqual([path, path]);
});
