import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { consoleContext, lookupConsole, resolveConsoleApiRead } from "../../src/internal-urls/console-links";

const env = { XCSH_API_URL: "https://example.console.ves.volterra.io", XCSH_NAMESPACE: "apps" };
const direct = consoleContext({ authority: "context", sensitiveKeys: [], environment: env });
const managed = consoleContext({
	authority: "context",
	sensitiveKeys: [],
	environment: { ...env, XCSH_API_URL: `${env.XCSH_API_URL}/managed_tenant/target` },
	delegatedTenant: { routeName: "target", tenantId: "immutable-target" },
});

describe("Console catalog links", () => {
	test("preserves managed scope and separate page and object bindings", () => {
		const result = lookupConsole(managed, {
			action: "link",
			query: "route-3b23ae11599a32886224",
			name: "my-pool",
			namespace: "apps",
			objectNamespace: "backend",
		});
		expect(result.links[0]?.url).toBe(
			"https://example.console.ves.volterra.io/managed_tenant/target/web/workspaces/multi-cloud-app-connect/namespaces/apps/manage/load_balancers/origin_pools(overlay:object-editor;mode=view;name=my-pool;namespace=backend;objectType=origin_pool)",
		);
	});

	test("rejects a namespace or name mismatch and binds the API response to its exact operation", () => {
		const path = "/api/config/namespaces/apps/origin_pools/my-pool";
		expect(
			resolveConsoleApiRead(direct, path, { metadata: { name: "my-pool", namespace: "other" } }),
		).toBeUndefined();
		expect(resolveConsoleApiRead(direct, path, { metadata: { name: "other", namespace: "apps" } })).toBeUndefined();
		expect(resolveConsoleApiRead(direct, path, { metadata: { name: "my-pool", namespace: "apps" } })?.url).toContain(
			"objectType=origin_pool",
		);
	});

	test("sends namespace inventory to the observed Namespaces list", () => {
		expect(resolveConsoleApiRead(direct, "/api/web/namespaces", { items: [] })?.url).toEndWith(
			"/administration/personal-management/namespaces",
		);
	});

	test("retains distinct candidate destinations for exact kind lookup", () => {
		const result = lookupConsole(direct, { action: "link", query: "origin_pool", name: "same-name" });
		expect(result.links).toHaveLength(0);
		expect(result.message).toContain("Multiple");
	});

	test("never uses the legacy shared primary page to cross-bind receiver kinds", () => {
		const object = { metadata: { name: "receiver", namespace: "system" } };
		const global = resolveConsoleApiRead(
			direct,
			"/api/config/namespaces/system/global_log_receivers/receiver",
			object,
		);
		const local = resolveConsoleApiRead(direct, "/api/config/namespaces/system/log_receivers/receiver", object);
		expect(global?.url).toContain("/global_log_receiver");
		expect(local?.url).toContain("/log_receivers");
		expect(local?.url).not.toBe(global?.url);
	});
});

test("requires a saved HTTPS tenant and rejects prefix or route mismatches", () => {
	for (const url of [
		"http://example.console.ves.volterra.io",
		"https://example.console.ves.volterra.io.evil.test",
		"https://example.console.ves.volterra.io:8443",
		"https://example.console.ves.volterra.io/managed_tenant/other",
		"https://example.console.ves.volterra.io/?return=foo",
	]) {
		expect(
			consoleContext({ authority: "context", sensitiveKeys: [], environment: { XCSH_API_URL: url } }),
		).toBeUndefined();
	}
});

test("respects mode-specific verification and fixed object scope", () => {
	const query = { action: "link" as const, query: "route-794ef1d84b9db89ef701", name: "same-name" };
	expect(lookupConsole(direct, query).links[0]?.type).toBe("list");
	expect(lookupConsole(managed, query).links[0]?.url).toContain("namespace=system;objectType=log_receiver");
	expect(
		lookupConsole(managed, { ...query, objectNamespace: "wrong" }).links.every(link => link.type === "list"),
	).toBe(true);
});

test("search supports exact same-page controls and opt-in API bindings", () => {
	const samePage = lookupConsole(direct, { action: "search", query: "tab-ea0aaa911f83575350b2" });
	expect(samePage.matches[0]).toMatchObject({ id: "tab-ea0aaa911f83575350b2", label: "Active", destination: null });
	expect(samePage.matches[0]?.parent).toBeTruthy();
	const match = lookupConsole(direct, { action: "search", query: "spec.app_firewall", collection: "api-fields" });
	expect(match.matches[0]?.label).toBe("spec.app_firewall");
	const defaultSearch = lookupConsole(direct, { action: "search", query: "spec.app_firewall" });
	expect(defaultSearch.matches.every(entry => entry.category !== "api-fields")).toBe(true);
});

test("resolves verified Console redirects to the canonical destination of the selected mode", () => {
	const aliases = [
		["/web/workspaces/", "/web/home"],
		[
			"/web/workspaces/multi-cloud-app-connect/namespaces/",
			"/web/workspaces/multi-cloud-app-connect/namespaces/default/overview/applications/dashboard",
		],
	];
	for (const [alias, destination] of aliases) {
		const id = `route-${createHash("sha256")
			.update(JSON.stringify([alias]))
			.digest("hex")
			.slice(0, 20)}`;
		expect(lookupConsole(direct, { action: "link", query: id }).links[0]?.url).toBe(env.XCSH_API_URL + destination);
		expect(lookupConsole(managed, { action: "link", query: id }).links[0]?.url).toBe(
			`${env.XCSH_API_URL}/managed_tenant/target${destination}`,
		);
		expect(lookupConsole(direct, { action: "link", query: id, name: "wrong-subject" }).links).toHaveLength(0);
	}
	const id = `route-${createHash("sha256")
		.update(JSON.stringify([aliases[1]![0]]))
		.digest("hex")
		.slice(0, 20)}`;
	expect(lookupConsole(managed, { action: "link", query: id, namespace: "other" }).links).toHaveLength(0);
});
