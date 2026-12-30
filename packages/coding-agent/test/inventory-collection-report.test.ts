import { expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import { consoleInventoryRoute, newConsoleInventoryQuery } from "../src/services/console-inventory";
import { readConsoleInventoryRoute } from "../src/services/console-inventory-read";
import { captureNextContextExecution } from "../src/services/context-execution";
import { readInventoryCollectionReport } from "../src/services/inventory-collection-report";
import { XCSHApiClient } from "../src/services/xcsh-api-client";
import { iamCollections, iamElementsPath, iamNamedPath } from "../src/services/xcsh-iam-paths";

const origin = "https://example-tenant.console.ves.volterra.io";
const settings = Settings.isolated();
const execution = captureNextContextExecution(settings);
const subject = {
	tenant: "example-tenant",
	tenantId: "verified-tenant-id",
	namespace: "",
	secrets: ["secret-fixture"],
};
const signal = new AbortController().signal;
const common = {
	settings,
	execution,
	subject,
	signal,
	checkCurrent: () => {},
	console: { base: origin, mode: "direct" as const },
};
const groupRoute = consoleInventoryRoute(iamCollections.groups.route)!;
const group = { name: "example-group", tenant: subject.tenantId, namespace: "system" };

function transport(reply: (path: string) => Response) {
	const paths: string[] = [];
	const client = new XCSHApiClient({
		apiUrl: origin,
		apiToken: "secret-fixture",
		fetch: (async input => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			paths.push(url.pathname + url.search);
			return reply(url.pathname + url.search);
		}) as typeof fetch,
	});
	return { client, paths };
}

test("uses exact names for scoped IAM detail and keeps private member and assignment details out of model input", async () => {
	const path = iamNamedPath("groups", group.name)!;
	const { client, paths } = transport(request =>
		Response.json(
			request === path
				? {
						...group,
						display_name: "New display",
						description: "Live description",
						sync_mode: "LOCAL",
						usernames: ["private-member@example.test"],
						namespace_roles: [{ namespace: "app", role: "private-role" }],
					}
				: {
						user_groups: [
							{ ...group, display_name: "Old display" },
							{ ...group, name: "other-group", display_name: group.name },
						],
					},
		),
	);
	const doc = await readInventoryCollectionReport({
		...common,
		client,
		route: groupRoute,
		name: group.name,
		analyze: async analysis => {
			const evidence = JSON.stringify(analysis.prepare());
			expect(evidence).toContain("Users: 1");
			expect(evidence).not.toMatch(/private-member|private-role|Live description|example-group/);
			return analysis.render('{"order":["users"]}');
		},
	});
	expect(paths).toEqual([iamCollections.groups.path, path]);
	expect(doc?.markdown).toContain("New display");
	expect(doc?.markdown).toContain("private-member@example.test");
	expect(doc?.markdown).toContain("private-role");
	expect(doc?.markdown).not.toMatch(/Old display|secret-fixture/);
	expect(doc?.consoleLinks?.size).toBe(1);
	expect(await doc?.analyze?.(signal)).toContain("Users: 1.");
});

test("role detail uses the public object namespace and validates the system tenant", async () => {
	const collection = iamCollections.roles;
	const route = consoleInventoryRoute(collection.route)!;
	const name = "tenant-role";
	const { client } = transport(path => {
		if (path === collection.path)
			return Response.json({
				items: [{ name, namespace: "system", tenant: subject.tenantId, api_groups: ["role-api"] }],
			});
		if (path === iamNamedPath("roles", name))
			return Response.json({
				object: {
					metadata: { name, namespace: "system" },
					system_metadata: { tenant: subject.tenantId, namespace: "internal-routing" },
					spec: { gc_spec: {} },
				},
			});
		return Response.json({ items: [], user_groups: [] });
	});
	const doc = await readInventoryCollectionReport({ ...common, client, route, name });
	expect(doc?.markdown).toContain("role-api");
	expect(doc?.markdown).toContain("Direct users");
});

test.each([
	["wrong tenant", { ...group, tenant: "different-tenant" }, 200, "outside the verified scope"],
	["wrong namespace", { ...group, namespace: "shared" }, 200, "outside the verified scope"],
	["denied read", undefined, 403, "could not verify the exact"],
] as const)("rejects an IAM member's %s", async (_label, body, status, error) => {
	const { client } = transport(path =>
		path === iamCollections.groups.path
			? Response.json({ user_groups: [group] })
			: Response.json(body ?? {}, { status }),
	);
	await expect(
		readInventoryCollectionReport({ ...common, client, route: groupRoute, name: group.name }),
	).rejects.toThrow(error);
});

test("a missing named record leaves a clear result, and cancellation stops requests", async () => {
	const { client, paths } = transport(path =>
		path === iamCollections.groups.path
			? Response.json({ user_groups: [group] })
			: Response.json({}, { status: 404 }),
	);
	const options = { ...common, client, route: groupRoute, name: group.name };
	expect((await readInventoryCollectionReport(options))?.markdown).toContain("could not find this resource");
	const count = paths.length;
	await expect(readInventoryCollectionReport({ ...options, signal: AbortSignal.abort() })).rejects.toThrow();
	expect(paths.length).toBe(count);
});

test("the published IAM API Groups catalog reads scoped elements and avoids an unsupported tenant GET", async () => {
	const catalog = { tenant: "ves-io", namespace: "shared" };
	const route = consoleInventoryRoute(iamCollections.apiGroups.route)!;
	const { client, paths } = transport(path =>
		Response.json({
			items:
				path === iamElementsPath
					? [
							{ ...catalog, name: "public-element", get_spec: { methods: ["GET"], path_regex: "/verified" } },
							{
								...catalog,
								tenant: "different-tenant",
								name: "foreign-element",
								get_spec: { methods: ["POST"], path_regex: "/foreign" },
							},
						]
					: [
							{
								...catalog,
								name: "public-group",
								get_spec: { elements: [{ ...catalog, name: "public-element" }] },
							},
						],
		}),
	);
	const doc = await readInventoryCollectionReport({ ...common, client, route, name: "public-group" });
	expect(paths).toEqual([`${iamCollections.apiGroups.path}?report_fields=elements`, iamElementsPath]);
	expect(doc?.markdown).toContain("published Shared IAM catalog");
	expect(doc?.markdown).toContain("/verified");
	expect(doc?.markdown).not.toContain("/foreign");
});

test("known label sidebars resolve the exact key and value even when their display names collide", async () => {
	const route = consoleInventoryRoute("route-387eb88061f50061fb4d")!;
	const scopedSubject = { ...subject, namespace: "shared" };
	const { client } = transport(() =>
		Response.json({
			label: [
				{ key: "env=prod", value: "us", description: "First entry" },
				{ key: "env", value: "prod=us", description: "Second entry" },
			],
		}),
	);
	const result = await readConsoleInventoryRoute(
		route,
		newConsoleInventoryQuery(route, "shared"),
		client,
		scopedSubject,
		settings,
		execution,
		signal,
	);
	expect(result.rowNames).toEqual(["env=prod=us", "env=prod=us"]);
	expect(result.rowKeys).toEqual(['["env=prod","us"]', '["env","prod=us"]']);
	const doc = await readInventoryCollectionReport({
		...common,
		client,
		route,
		name: "env=prod=us",
		rowKey: result.rowKeys?.[1],
		subject: scopedSubject,
	});
	expect(doc?.markdown).toContain("Second entry");
	expect(doc?.markdown).not.toContain("First entry");
});
