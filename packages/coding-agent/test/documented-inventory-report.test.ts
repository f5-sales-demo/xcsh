import { expect, test } from "bun:test";
import { documentedReportFixture } from "../scripts/documented-inventory-fixture";
import { API_SPEC_DATA } from "../src/internal-urls/api-spec-index.generated";
import { resolveSchemaRef } from "../src/internal-urls/api-spec-resolve";
import type { OpenAPISpec } from "../src/internal-urls/api-spec-types";
import { lookupConsole } from "../src/internal-urls/console-links";
import { consoleInventoryLink, consoleInventoryRoute, inventoryObjectPath } from "../src/services/console-inventory";
import {
	type DocumentedInventoryField,
	documentedInventoryFields,
	documentedInventoryReportContract,
	documentedInventoryRoutes,
} from "../src/services/documented-inventory-contract";
import { inventoryResourceDocument } from "../src/services/inventory-resource-document";
import { hasInventoryResourceReader, readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { XCSHApiClient } from "../src/services/xcsh-api-client";
import { apiFields } from "../src/tools/xcsh-api-presentation";

const entries = Object.entries(documentedInventoryRoutes);
const origin = "https://example-corp.console.ves.volterra.io";
const subject = "qualified-object";
const mcnAlertPoliciesRoute = "route-3ff9e3db0433a2e3d49e";
const secret = "fixture-private-token";
const modes = ["direct", "managed_support"] as const;

const requalifiedListCases = [
	[
		"route-a427fd78edca6eb6cc32",
		"direct",
		"/web/workspaces/multi-cloud-app-connect/namespaces/{ns}/security/shared_objects/rate_limiters",
	],
	[
		"route-2514be06324748b0f0c0",
		"managed_support",
		"/web/workspaces/multi-cloud-app-connect/namespaces/{ns}/manage/certificate_management/tls_certificate",
	],
	[
		"route-3ff9e3db0433a2e3d49e",
		"managed_support",
		"/web/workspaces/multi-cloud-network-connect/manage/alert_config/alert_policies",
	],
	[
		"route-729fe605277276b36cc9",
		"managed_support",
		"/web/workspaces/multi-cloud-network-connect/manage/firewall/policers",
	],
	["route-fe44833974320759563b", "managed_support", "/web/workspaces/multi-cloud-network-connect/manage/nfv_services"],
	[
		"route-5d0585ccbc9457fe6666",
		"managed_support",
		"/web/workspaces/web-app-and-api-protection/namespaces/{ns}/manage/certificate_management/intermediate_certificate_chains",
	],
] as const;

test.each(requalifiedListCases)("links the requalified list %s in %s at the pinned path", (id, mode, template) => {
	const route = consoleInventoryRoute(id)!;
	const namespace = route.scope.kind === "fixed" ? route.scope.namespace : "test-app";
	expect(route.consoleLinks[mode]).toBe(`xcsh-7107/${id}/${mode}`);
	for (const access of modes) {
		const base = access === "direct" ? origin : `${origin}/managed_tenant/example-corp`;
		expect(consoleInventoryLink({ base, mode: access, namespace }, route, namespace)?.url).toBe(
			base + template.replace("{ns}", namespace),
		);
	}
});

const monitorDashboardCases = [
	{
		label: "DNS Monitors",
		route: "route-1e703bbadefbd82617cb",
		dashboard: "route-7cd2d491392644985b7a",
		segment: "dns-monitors",
		collection: "v1_dns_monitors",
		spec: {
			domain: "monitor.example.test",
			protocol: "UDP",
			record_type: "AAAA",
			lookup_timeout: 5000,
			note: secret,
		},
		markers: [
			"| Monitored DNS domain | monitor.example.test |",
			"| DNS transport | UDP |",
			"| DNS record type | AAAA |",
			"| Lookup timeout | 5000 |",
		],
		facts: ["DNS transport · UDP", "DNS record type · AAAA", "Lookup timeout · 5000"],
	},
	{
		label: "HTTP Monitors",
		route: "route-eca3a51a40e460a9cea3",
		dashboard: "route-5b45f9e2333ee464fcb0",
		segment: "http-monitors",
		collection: "v1_http_monitors",
		spec: {
			get: {},
			response_timeout: 3200,
			response_codes: [200, 204],
			follow_redirects: false,
			url: `https://unlisted.example.test/check?token=${secret}`,
			request_headers: [{ name: "Authorization", value: secret }],
		},
		markers: [
			"| GET probe | Configured |",
			"| Response timeout | 3200 |",
			"| Expected response codes | 2 |",
			"| Follow redirects | No |",
		],
		facts: ["Response timeout · 3200", "Expected response codes · 2", "Follow redirects · No"],
	},
] as const;

test.each(monitorDashboardCases.flatMap(entry => modes.map(mode => [entry.label, mode, entry] as const)))(
	"links the qualified %s dashboard and report in %s",
	async (_label, mode, fixture) => {
		const namespace = "monitor-demo";
		const route = consoleInventoryRoute(fixture.route)!;
		const base =
			mode === "direct" ? origin : "https://example-support.console.ves.volterra.io/managed_tenant/example-corp";
		const console = { base, mode, namespace };
		const target = `${base}/web/workspaces/observability/namespaces/${namespace}/synthetic-monitors/${fixture.segment}/dashboard`;
		const collection = `/api/observability/synthetic_monitor/namespaces/${namespace}/${fixture.collection}`;
		const objectPath = `${collection}/${subject}`;
		const scope = { namespace, tenant: "example-corp", tenantId: "tenant-id", secrets: [secret] };
		const signal = new AbortController().signal;
		const calls: string[] = [];
		let status = 200;
		const client = new XCSHApiClient({
			apiUrl: base,
			apiToken: secret,
			...(mode === "managed_support" && { delegatedTenant: { routeName: scope.tenant, tenantId: scope.tenantId } }),
			fetch: async (input, init) => {
				expect(init?.method).toBe("GET");
				calls.push(String(input));
				return Response.json(
					{ metadata: { name: subject, namespace }, tenant: scope.tenant, spec: fixture.spec },
					{ status },
				);
			},
		});

		expect(route.consoleLinks[mode]).toBe(`${fixture.dashboard}/${mode}`);
		expect(consoleInventoryLink(console, route, namespace)).toMatchObject({
			routeId: fixture.dashboard,
			url: target,
		});
		expect(consoleInventoryLink(console, route, "invalid/namespace")).toBeUndefined();
		expect(inventoryObjectPath(route.id, namespace, mode, subject)).toBe(objectPath);
		const read = () =>
			readInventoryResourceDocument(client, route, subject, scope, new Map(), () => {}, signal, {
				console,
				analyze: async analysis => {
					expect(JSON.stringify(analysis.prepare())).not.toContain(secret);
					expect(JSON.stringify(analysis.prepare())).not.toContain("unlisted.example.test");
					return analysis.render('{"order":["setting1","setting2","setting3"]}');
				},
			});
		const report = await read();
		expect(report?.markdown).toContain(`(<${target}>)`);
		expect(report?.consoleLinks).toEqual(new Set([target]));
		for (const marker of fixture.markers) expect(report?.markdown).toContain(marker);
		expect(report?.markdown).not.toContain(secret);
		expect(report?.markdown).not.toContain("unlisted.example.test");
		const summary = await report?.analyze?.(signal);
		for (const fact of fixture.facts) expect(summary).toContain(fact);

		status = 404;
		const unavailable = await read();
		expect(unavailable?.markdown).toContain("XC could not find this resource.");
		expect(unavailable?.markdown).not.toContain(target);
		expect(unavailable?.markdown).not.toContain(secret);
		expect(unavailable?.consoleLinks?.size ?? 0).toBe(0);
		expect(unavailable?.analyze).toBeUndefined();
		expect(calls).toEqual([base + objectPath, base + objectPath]);
	},
);

const endpointPolicyCases = [
	[
		"route-9415192e8d16153754a6",
		"route-200c4beaa12c95d32c32",
		"/web/workspaces/bot-defense/namespaces/test-app/manage/bot-policies/endpoint-policy",
	],
	[
		"route-58ad5864fe91cdf1fc5a",
		"route-151cfe862bc7fc3fadf3",
		"/web/workspaces/web-app-and-api-protection/namespaces/test-app/manage/bot-defense-management/bot-policies/endpoint-policy",
	],
] as const;

test.each(endpointPolicyCases)(
	"links Endpoint Policy and its parent %s to the exact scoped collection",
	(parent, child, path) => {
		for (const mode of modes) {
			const base = mode === "direct" ? origin : `${origin}/managed_tenant/example-corp`;
			const context = { base, mode, namespace: "default" };
			for (const id of [parent, child]) {
				const route = consoleInventoryRoute(id)!;
				expect(route.reader).toMatchObject({
					kind: "collection",
					path: "/api/shape/bot/namespaces/{namespace}/bot_endpoint_policys",
					operation: "ves.io.schema.shape.bot_defense.bot_endpoint_policy.API.List",
					modes,
				});
				expect(consoleInventoryLink(context, route, "test-app")).toMatchObject({
					url: base + path,
					routeId: child,
					mode,
					type: "list",
					evidence: `xcsh-7135/${child}/${mode}`,
				});
			}
		}
	},
);

const infraProtectCases = [
	["route-c0b27e132125d99b3510", "firewall_rules/infraprotect_firewall_rule", "infraprotect_firewall_rules"],
	[
		"route-693ae50e8304c2fb2069",
		"firewall_rules/infraprotect_firewall_rule_group",
		"infraprotect_firewall_rule_groups",
	],
	["route-9bdab2c6b0b2446dc63a", "firewall_rules/infraprotect_firewall_ruleset", "infraprotect_firewall_rulesets"],
	["route-3e4fbcbb7796f5748336", "infraprotect_asn", "infraprotect_asns"],
	["route-00c3c4d005cd389a7262", "infraprotect_deny_list_rule", "infraprotect_deny_list_rules"],
	["route-c427d107f92262ae4f18", "infraprotect_tunnel", "infraprotect_tunnels"],
] as const;

test.each(infraProtectCases)("links the verified system InfraProtect collection %s", (id, page, collection) => {
	const route = consoleInventoryRoute(id)!;
	expect(route.scope).toEqual({ kind: "fixed", namespace: "system" });
	expect(route.reader).toMatchObject({
		kind: "collection",
		path: `/api/infraprotect/namespaces/{namespace}/${collection}`,
		modes,
	});
	for (const mode of modes) {
		const base = mode === "direct" ? origin : `${origin}/managed_tenant/example-corp`;
		expect(consoleInventoryLink({ base, mode, namespace: "default" }, route, "default")).toMatchObject({
			url: `${base}/web/workspaces/ddos-and-transit-services/manage/${page}`,
			routeId: id,
			mode,
			type: "list",
			evidence: `xcsh-7140/${id}/${mode}`,
		});
	}
});

test("preserves the pending ASN Prefix Console coverage in both modes", () => {
	const route = consoleInventoryRoute("route-52a706f1ebde3ba25148")!;
	expect(route.consoleLinks).toEqual({ direct: null, managed_support: null });
});

const zeroTrustInventoryLinkCases = [
	["route-40ec5721f60f2b50f04b", "route-a7579d8ae73a890c71a7", "alert_config/alert_policies"],
	["route-8c54f9130f59d3bbabcf", "route-454501161d1f8c57b181", "alert_config/alert_receivers"],
	[
		"route-765c6dd17314499b2f6a",
		"route-5d0585ccbc9457fe6666",
		"certificate_management/intermediate_certificate_chains",
	],
	["route-7440c6c016b0f49ea3f1", "route-43310be5cba7b62eb272", "certificate_management/root_ca_certificate"],
] as const;

test.each(zeroTrustInventoryLinkCases)(
	"binds the scoped Zero Trust inventory alias %s to its verified collection",
	(id, targetId, page) => {
		const route = consoleInventoryRoute(id)!;
		const target = consoleInventoryRoute(targetId)!;
		expect(route.scope).toEqual({ kind: "namespace" });
		expect(route.reader).toEqual(target.reader);
		for (const mode of modes) {
			const base = mode === "direct" ? origin : `${origin}/managed_tenant/example-corp`;
			const context = { base, mode, namespace: "default" };
			const path = `/web/workspaces/web-app-and-api-protection/namespaces/test-app/manage/${page}`;
			expect(consoleInventoryLink(context, route, "test-app")).toMatchObject({
				url: base + path,
				routeId: targetId,
				workspace: "web-app-and-api-protection",
				mode,
				type: "list",
				evidence: target.consoleLinks[mode],
			});
			expect(
				lookupConsole(context, { action: "link", query: id, workspace: "zero-trust-access", namespace: "test-app" })
					.links,
			).toEqual([]);
			expect(lookupConsole(context, { action: "link", query: id, namespace: "test-app" }).links).toEqual([]);
		}
	},
);

test.each(["route-211e9585eae89aba2455", "route-59525ff97a087e00f57e", "route-e90c49c974da1ee539f8"])(
	"preserves pending scoped Console coverage for %s",
	id => {
		const route = consoleInventoryRoute(id)!;
		expect(route.consoleLinks).toEqual({ direct: null, managed_support: null });
		expect(route.consoleListRoute).toBeUndefined();
	},
);

function safeSchema(schema: Record<string, unknown>) {
	return (
		!schema.writeOnly &&
		!schema["x-f5xc-sensitive"] &&
		!schema["x-f5xc-pii"] &&
		!["binary", "byte", "password"].includes(String(schema.format))
	);
}

function declaredField(schema: Record<string, unknown>, field: DocumentedInventoryField, api: OpenAPISpec) {
	let current: Record<string, unknown> | undefined = schema;
	for (const node of field.path.split(".")) {
		const raw = apiFields(apiFields(current?.properties)?.[node]);
		if (!raw || !safeSchema(raw)) return;
		current = resolveSchemaRef(raw, api);
		if (!safeSchema(current)) return;
	}
	return current;
}

const refShape = (schema: Record<string, unknown>) => apiFields(apiFields(schema.properties)?.name)?.type === "string";

function matchesFormat(schema: Record<string, unknown>, field: DocumentedInventoryField, api: OpenAPISpec) {
	switch (field.format) {
		case "number":
			return schema.type === "number" || schema.type === "integer";
		case "boolean":
			return schema.type === "boolean";
		case "enum":
			return (
				schema.type === "string" &&
				Array.isArray(schema.enum) &&
				field.values.length > 0 &&
				field.values.every(value => (schema.enum as unknown[]).includes(value))
			);
		case "count":
			return schema.type === "array";
		case "map-count":
			return (
				schema.type === "object" &&
				(schema.additionalProperties === true ||
					!!apiFields(schema.additionalProperties) ||
					apiFields(schema["x-f5xc-constraints"])?.constraintType === "map")
			);
		case "presence":
			return schema.type === "object" || !!schema.properties;
		case "reference":
			return refShape(schema);
		case "references": {
			const items = apiFields(schema.items);
			return schema.type === "array" && !!items && refShape(resolveSchemaRef(items, api));
		}
		default:
			return schema.type === "string";
	}
}

test("binds all reviewed report routes to the public named GET and verifies their field shapes", () => {
	expect(entries).toHaveLength(169);
	const apis = Object.values(API_SPEC_DATA) as OpenAPISpec[];
	for (const [id, entry] of entries) {
		const route = consoleInventoryRoute(id);
		const contract = documentedInventoryReportContract(route);
		expect(contract, id).toBeDefined();
		if (!contract) continue;
		const api = apis.find(spec => spec.paths[entry.path]?.get?.operationId === entry.operation);
		expect(api, id).toBeDefined();
		if (!api) continue;
		const get = api.paths[entry.path]!.get!;
		expect(
			get.parameters?.filter(
				parameter =>
					parameter.required &&
					parameter.in !== "header" &&
					!["namespace", "name"].includes(String(parameter.name)),
			) ?? [],
			id,
		).toEqual([]);
		const endpoint = apiFields(apiFields(get.responses?.["200"])?.content);
		const raw = apiFields(apiFields(endpoint?.["application/json"])?.schema);
		expect(raw, id).toBeDefined();
		if (!raw) continue;
		const schema = resolveSchemaRef(raw, api);
		expect(contract.fields.length, id).toBeGreaterThan(0);
		expect(new Set(contract.fields.map(field => field.label)).size, id).toBe(contract.fields.length);
		const priorities = contract.fields.flatMap(field => field.summaryPriority ?? []);
		expect(
			priorities.every(value => Number.isInteger(value) && value > 0),
			id,
		).toBe(true);
		expect(new Set(priorities).size, id).toBe(priorities.length);
		for (const field of contract.fields) {
			const label = `${entry.operation} ${field.path} ${field.format}`;
			expect(field.label, label).toMatch(/^[^|\n]{1,100}$/);
			expect(field.path, label).toMatch(/^(?:spec|status)(?:\.[a-zA-Z][a-zA-Z0-9_]*)*$/);
			expect(field.path, label).not.toMatch(
				/(?:^|\.)(?:password|passwd|api_key|access_token|private_key|clear_secret_info)(?:\.|$)/,
			);
			const declared = declaredField(schema, field, api);
			expect(!!declared && matchesFormat(declared, field, api), label).toBe(true);
			if (field.required) {
				const parent = declaredField(schema, { ...field, path: field.path.split(".").slice(0, -1).join(".") }, api);
				const property = apiFields(apiFields(parent?.properties)?.[field.path.split(".").at(-1)!]);
				expect(
					property?.["x-ves-required"] === "true" ||
						property?.["x-ves-required"] === true ||
						(Array.isArray(parent?.required) && parent.required.includes(field.path.split(".").at(-1))),
					label,
				).toBe(true);
			}
		}
	}
	expect(new Set(Object.values(documentedInventoryRoutes).map(entry => entry.operation)).size).toBe(
		Object.keys(documentedInventoryFields).length,
	);
});

// These schema fields describe a configured value rather than a resource identifier.
const displayFieldCases = [
	{
		id: "route-09656449b9200f9f909e",
		path: "/api/config/namespaces/system/sites",
		property: "operating_system_version",
		label: "Operating system version",
		value: "9.2024.6",
		overlong: `9.${"2".repeat(180)}`,
	},
	{
		id: "route-15aff6db3933cc817b44",
		path: "/api/config/namespaces/system/fleets",
		property: "operating_system_version",
		label: "Operating system version",
		value: "9.2024.6",
		overlong: `9.${"2".repeat(180)}`,
	},
	{
		id: "route-693ae50e8304c2fb2069",
		path: "/api/infraprotect/namespaces/system/infraprotect_firewall_rule_groups",
		property: "firewall_rule_group_name",
		label: "Rule group name",
		value: "Example Group",
		overlong: "A".repeat(181),
	},
] as const;

test.each(displayFieldCases.flatMap(fixture => modes.map(mode => [fixture, mode] as const)))(
	"renders each documented display field from the scoped named GET (%s, %s)",
	async ({ id, path, property, label, value, overlong }, mode) => {
		const route = consoleInventoryRoute(id)!;
		const scope = { namespace: "system", tenant: "example-corp", tenantId: "tenant-id" };
		const prefix = mode === "managed_support" ? `/managed_tenant/${scope.tenant}` : "";
		let returned: unknown = value;
		const client = new XCSHApiClient({
			apiUrl: origin + prefix,
			apiToken: secret,
			...(mode === "managed_support" && {
				delegatedTenant: { routeName: scope.tenant, tenantId: scope.tenantId },
			}),
			fetch: async (input, init) => {
				expect(init?.method).toBe("GET");
				expect(new URL(String(input)).pathname).toBe(`${prefix}${path}/${subject}`);
				return Response.json({
					metadata: { namespace: scope.namespace, name: subject },
					tenant: scope.tenant,
					spec: { [property]: returned },
				});
			},
		});
		const read = () =>
			readInventoryResourceDocument(client, route, subject, scope, new Map(), () => {}, AbortSignal.timeout(1000));
		expect((await read())?.markdown).toContain(`| ${label} | ${value} |`);
		for (const invalid of ["", "  ", "title\nOther row", "value\u001b[31m", "other|field", overlong, 27]) {
			returned = invalid;
			expect((await read())?.markdown).toContain(`| ${label} | Unavailable |`);
		}
	},
);

test.each(entries.flatMap(([id, entry]) => modes.map(mode => [id, entry, mode] as const)))(
	"renders documented route %s from its scoped named object",
	async (id, entry, mode) => {
		const route = consoleInventoryRoute(id)!;
		const reader = route.reader!;
		const contract = documentedInventoryReportContract(route)!;
		const namespace = route.scope.kind === "fixed" ? route.scope.namespace : "test-app";
		const scope = { namespace, tenant: "example-corp", tenantId: "tenant-id", secrets: [secret] };
		const fixture = documentedReportFixture(contract.operation, namespace, scope.tenant, secret);
		const path = entry.path.replace("{namespace}", namespace).replace("{name}", subject);
		const requests: string[] = [];
		const client = new XCSHApiClient({
			apiUrl: mode === "managed_support" ? `${origin}/managed_tenant/${scope.tenant}` : origin,
			apiToken: secret,
			...(mode === "managed_support" && {
				delegatedTenant: { routeName: scope.tenant, tenantId: scope.tenantId },
			}),
			fetch: async (input, init) => {
				expect(init?.method).toBe("GET");
				requests.push(new URL(String(input)).pathname);
				return Response.json({
					metadata: { name: subject, namespace },
					tenant: scope.tenant,
					...fixture.object,
				});
			},
		});
		const signal = new AbortController().signal;
		if (!reader.modes.includes(mode)) {
			expect(inventoryObjectPath(id, namespace, mode, subject)).toBeUndefined();
			expect(requests).toEqual([]);
			return;
		}
		expect(hasInventoryResourceReader(reader.kind === "collection" ? reader.path : undefined, route)).toBe(true);
		expect(inventoryObjectPath(id, namespace, mode, subject)).toBe(path);
		const console = {
			base: mode === "managed_support" ? `${origin}/managed_tenant/${scope.tenant}` : origin,
			mode,
			namespace,
		};
		const document = await readInventoryResourceDocument(client, route, subject, scope, new Map(), () => {}, signal, {
			console,
			analyze: async analysis => {
				expect(JSON.stringify(analysis.prepare())).not.toContain(secret);
				expect(JSON.stringify(analysis.prepare())).not.toContain("/reference-");
				return analysis.fallback?.();
			},
		});
		expect(requests).toEqual([mode === "managed_support" ? `/managed_tenant/${scope.tenant}${path}` : path]);
		expect(document?.markdown).toContain("Resource configuration");
		const { text } = inventoryResourceDocument([]);
		for (const { label, marker } of fixture.markers)
			expect(document?.markdown, label).toContain(`| ${label} | ${text(marker)} |`);
		expect(document?.markdown).not.toContain(secret);
		expect(document?.markdown).not.toContain("foreign-reference");
		if (id === mcnAlertPoliciesRoute) {
			const collection = `${console.base}/web/workspaces/multi-cloud-network-connect/manage/alert_config/alert_policies`;
			const destination =
				mode === "managed_support"
					? `${collection}(overlay:object-editor;mode=view;name=${subject};namespace=system;objectType=alert_policy)`
					: collection;
			expect([...(document?.consoleLinks ?? [])]).toEqual([destination]);
			expect(document?.markdown).toContain(`(<${destination}>)`);
		} else if (!route.detailRoute && !contract.consoleDetailRoutes?.[mode]) {
			const destination = consoleInventoryLink(console, route, namespace)?.url;
			expect([...(document?.consoleLinks ?? [])]).toEqual(destination ? [destination] : []);
		}
		expect(await document?.analyze?.(signal)).toBeTruthy();
	},
);

const qualifiedDrawerCases = [
	{
		id: "route-4a36a4b482435da124e5",
		namespace: "system",
		name: "qualified-interface",
		kind: "network_interface",
		collection:
			"/web/workspaces/multi-cloud-network-connect/manage/networking/legacy_network_configuration/network_interfaces",
		drawerModes: ["direct"],
	},
	{
		id: "route-b0956d1e2591934eea7e",
		namespace: "test-app",
		name: `policy-${"r".repeat(86)}`,
		kind: "service_policy_rule",
		collection: "/web/workspaces/distributed-apps/namespaces/test-app/manage/service_policies/service_policy_rules",
		drawerModes: ["direct"],
	},
	{
		id: "route-eb8a297769ed6a77e0ff",
		namespace: "test-app",
		name: subject,
		kind: "app_setting",
		collection: "/web/workspaces/distributed-apps/namespaces/test-app/manage/ai_ml/app_settings",
		drawerModes: modes,
	},
	{
		id: "route-decb55567bb856bfadc3",
		namespace: "test-app",
		name: subject,
		kind: "app_setting",
		collection: "/web/workspaces/multi-cloud-app-connect/namespaces/test-app/security/ai_ml/app_settings",
		drawerModes: modes,
	},
	{
		id: "route-df1e6c0a39dbd3fc989d",
		namespace: "test-app",
		name: subject,
		kind: "app_setting",
		collection: "/web/workspaces/web-app-and-api-protection/namespaces/test-app/manage/ai_ml/app_settings",
		drawerModes: modes,
	},
	{
		id: "route-8b7e0328ef2ffd464954",
		namespace: "test-app",
		name: subject,
		kind: "endpoint",
		collection: "/web/workspaces/multi-cloud-app-connect/namespaces/test-app/manage/virtual_host/endpoints",
		drawerModes: modes,
	},
	{
		id: "route-77850cf9b23cb0791135",
		namespace: "test-app",
		name: subject,
		kind: "advertise_policy",
		collection: "/web/workspaces/multi-cloud-app-connect/namespaces/test-app/manage/virtual_host/advertise_policies",
		drawerModes: ["direct"],
	},
	{
		id: "route-15aff6db3933cc817b44",
		namespace: "system",
		name: subject,
		kind: "fleet",
		collection: "/web/workspaces/multi-cloud-network-connect/manage/site_management/legacy_configs/fleets",
		drawerModes: ["direct"],
	},
] as const;

test.each(qualifiedDrawerCases.flatMap(fixture => modes.map(mode => [fixture, mode] as const)))(
	"links the verified documented drawer or collection for %s in %s",
	async ({ id, namespace, name, kind, collection, drawerModes }, mode) => {
		const route = consoleInventoryRoute(id)!;
		const contract = documentedInventoryReportContract(route)!;
		const scope = { namespace, tenant: "example-corp", tenantId: "tenant-id" };
		const prefix = mode === "managed_support" ? `/managed_tenant/${scope.tenant}` : "";
		const base = mode === "managed_support" ? `https://example-support.console.ves.volterra.io${prefix}` : origin;
		const path = `${prefix}/api/config/namespaces/${namespace}/${kind}s/${name}`;
		const { object } = documentedReportFixture(contract.operation, namespace, scope.tenant, secret);
		const read = (metadata: object, tenant = scope.tenant) => {
			const client = new XCSHApiClient({
				apiUrl: base,
				apiToken: secret,
				...(mode === "managed_support" && {
					delegatedTenant: { routeName: scope.tenant, tenantId: scope.tenantId },
				}),
				fetch: async (input, init) => {
					expect(init?.method).toBe("GET");
					expect(new URL(String(input)).pathname).toBe(path);
					return Response.json({ metadata, tenant, ...object });
				},
			});
			return readInventoryResourceDocument(
				client,
				route,
				name,
				scope,
				new Map(),
				() => {},
				new AbortController().signal,
				{
					console: { base, mode, namespace },
				},
			);
		};
		const target = drawerModes.some(qualifiedMode => qualifiedMode === mode)
			? `${base}${collection}(overlay:object-editor;mode=view;name=${name};namespace=${namespace};objectType=${kind})`
			: base + collection;
		const report = await read({ name, namespace, kind });
		expect(report?.consoleLinks).toEqual(new Set([target]));
		expect(report?.markdown).toContain(`## [${namespace}/${name}](<${target}>)`);
		expect(report?.markdown?.includes("Console destination · Collection")).toBe(target === base + collection);
		const alternateKind = await read({ name, namespace, kind: "unqualified-kind" });
		expect(alternateKind?.consoleLinks).toEqual(new Set([base + collection]));
		for (const mismatched of [
			{ name: "foreign-name", namespace, kind },
			{ name, namespace: "foreign-namespace", kind },
		]) {
			await expect(read(mismatched)).rejects.toThrow("mismatched named inventory object");
		}
		await expect(read({ name, namespace, kind }, "foreign-tenant")).rejects.toThrow(
			"mismatched named inventory object",
		);
	},
);

test("uses the verified managed Alert Policies collection when the drawer link contains redacted text", async () => {
	const route = consoleInventoryRoute(mcnAlertPoliciesRoute)!;
	const namespace = "system";
	const scope = { namespace, tenant: "example-corp", tenantId: "tenant-id", secrets: [subject] };
	const fixture = documentedReportFixture(
		documentedInventoryReportContract(route)!.operation,
		namespace,
		scope.tenant,
		secret,
	);
	const base = `${origin}/managed_tenant/${scope.tenant}`;
	const client = new XCSHApiClient({
		apiUrl: base,
		apiToken: secret,
		delegatedTenant: { routeName: scope.tenant, tenantId: scope.tenantId },
		fetch: async () =>
			Response.json({
				metadata: { name: subject, namespace },
				tenant: scope.tenant,
				...fixture.object,
			}),
	});
	const doc = await readInventoryResourceDocument(
		client,
		route,
		subject,
		scope,
		new Map(),
		() => {},
		new AbortController().signal,
		{ console: { base, mode: "managed_support", namespace } },
	);
	const collection = `${base}/web/workspaces/multi-cloud-network-connect/manage/alert_config/alert_policies`;
	expect([...(doc?.consoleLinks ?? [])]).toEqual([collection]);
	expect(doc?.markdown).toContain(`(<${collection}>)`);
	expect(doc?.markdown).not.toContain(subject);
});

test.each(modes)("rejects unverified Alert Policies identities and scope in %s access", async mode => {
	const id = mcnAlertPoliciesRoute;
	const route = consoleInventoryRoute(id)!;
	expect(route.scope.kind).toBe("fixed");
	if (route.scope.kind !== "fixed") return;
	const namespace = route.scope.namespace;
	const scope = { namespace, tenant: "example-corp", tenantId: "tenant-id", secrets: [secret] };
	const base = mode === "managed_support" ? `${origin}/managed_tenant/${scope.tenant}` : origin;
	const console = { base, mode, namespace };
	let calls = 0;
	const read = (payload: unknown, status = 200, signal = new AbortController().signal) =>
		readInventoryResourceDocument(
			new XCSHApiClient({
				apiUrl: base,
				apiToken: secret,
				...(mode === "managed_support" && {
					delegatedTenant: { routeName: scope.tenant, tenantId: scope.tenantId },
				}),
				fetch: async () => {
					calls++;
					return Response.json(payload, { status });
				},
			}),
			route,
			subject,
			scope,
			new Map(),
			() => {},
			signal,
			{ console },
		);
	expect(() => inventoryObjectPath(id, "incorrect-scope", mode, subject)).toThrow();
	expect(inventoryObjectPath(id, namespace, mode, "../different")).toBeUndefined();
	await expect(read({}, 200, AbortSignal.abort())).rejects.toThrow();
	expect(calls).toBe(0);
	for (const body of [
		{ metadata: { name: "different-object", namespace }, spec: {} },
		{ metadata: { name: subject, namespace: "wrong-scope" }, spec: {} },
		{ metadata: { name: subject, namespace }, tenant: "wrong-tenant", spec: {} },
		{ metadata: { name: subject, namespace } },
	])
		await expect(read(body)).rejects.toThrow("mismatched named inventory object");
	await expect(read({}, 403)).rejects.toThrow("denied");
	const missing = await read({}, 404);
	expect(missing?.markdown).toContain("could not find this resource");
	expect(missing?.consoleLinks).toBeUndefined();

	const mismatchedKind = await read({ metadata: { name: subject, namespace, kind: "policer" }, spec: {} });
	const collection = consoleInventoryLink(console, route, namespace)?.url;
	expect([...(mismatchedKind?.consoleLinks ?? [])]).toEqual(collection ? [collection] : []);
});

const documentedNameCases = [
	["route-b0956d1e2591934eea7e", "service_policy_rules", `service-policy-rule-${"extended-name-".repeat(5)}example`],
	["route-99c4e318b07177bda9cc", "ip_prefix_sets", `ip-prefix-set-${"extended-name-".repeat(4)}example`],
	["route-82bc97f394cea13c050a", "dns_zones", "demo.123.example.test"],
] as const;

test.each(documentedNameCases.flatMap(entry => modes.map(mode => [entry, mode] as const)))(
	"reads the exact long or dotted documented object for %s in %s",
	async ([id, collection, name], mode) => {
		const route = consoleInventoryRoute(id)!;
		const namespace = route.scope.kind === "fixed" ? route.scope.namespace : "test-app";
		const scope = { namespace, tenant: "example-corp", tenantId: "tenant-id" };
		const prefix = mode === "managed_support" ? `/managed_tenant/${scope.tenant}` : "";
		const path = `/api/config/${collection === "dns_zones" ? "dns/" : ""}namespaces/${namespace}/${collection}/${name}`;
		const calls: string[] = [];
		const client = new XCSHApiClient({
			apiUrl: origin + prefix,
			apiToken: secret,
			...(mode === "managed_support" && {
				delegatedTenant: { routeName: scope.tenant, tenantId: scope.tenantId },
			}),
			fetch: async (input, init) => {
				expect(init?.method).toBe("GET");
				calls.push(new URL(String(input)).pathname);
				const fixture = documentedReportFixture(
					documentedInventoryReportContract(route)!.operation,
					namespace,
					scope.tenant,
					secret,
				);
				return Response.json({ metadata: { name, namespace }, tenant: scope.tenant, ...fixture.object });
			},
		});
		const signal = new AbortController().signal;
		for (const invalid of [
			"",
			".",
			"..",
			"a..b",
			".a",
			"a.",
			"a/b",
			"a\\b",
			"a%2fb",
			"a%2eb",
			"a?b",
			"a#b",
			"a\n",
			" a",
			"a".repeat(254),
		]) {
			expect(inventoryObjectPath(id, namespace, mode, invalid)).toBeUndefined();
			await expect(client.readConsoleInventoryObject(id, namespace, invalid, signal)).rejects.toThrow(
				"no verified named reader",
			);
		}
		expect(calls).toEqual([]);
		expect(inventoryObjectPath(id, namespace, mode, name)).toBe(path);
		const report = await readInventoryResourceDocument(client, route, name, scope, new Map(), () => {}, signal, {
			analyze: async analysis => analysis.fallback?.(),
		});
		expect(calls).toEqual([prefix + path]);
		expect(report?.markdown).toContain(name);
		expect(report?.markdown).toContain("Resource configuration");
		expect(await report?.analyze?.(signal)).toBeTruthy();
	},
);

test.each(modes)("distinguishes missing required settings and invalid values in %s access", async mode => {
	const route = consoleInventoryRoute("route-5300cfe72c58843c8c41")!;
	const scope = { namespace: "system", tenant: "example-corp", tenantId: "tenant-id", secrets: [secret] };
	const prefix = mode === "managed_support" ? `/managed_tenant/${scope.tenant}` : "";
	const client = new XCSHApiClient({
		apiUrl: origin + prefix,
		apiToken: secret,
		...(mode === "managed_support" && {
			delegatedTenant: { routeName: scope.tenant, tenantId: scope.tenantId },
		}),
		fetch: async () =>
			Response.json({
				metadata: { name: subject, namespace: scope.namespace },
				tenant: scope.tenant,
				spec: {
					site_state: "FAILED",
					validation_state: "VALIDATION_FAILED",
					tunnel_type: "TUNNEL_IPSEC",
					aws_parameters: { total_nodes: 0 },
					direct_connect_enabled: null,
					vpc_attachments: { vpc_list: [] },
					site_errors: [secret],
					log_receiver: { name: "fixture-log-receiver" },
				},
			}),
	});
	let fallback: string | undefined;
	let invalidSummary: string | undefined;
	let tooManyFacts: string | undefined;
	let prompt: Record<string, string> = {};
	const signal = AbortSignal.timeout(1000);
	const document = await readInventoryResourceDocument(client, route, subject, scope, new Map(), () => {}, signal, {
		analyze: async analysis => {
			prompt = JSON.parse(analysis.prepare().messages[0]!.content as string) as Record<string, string>;
			fallback = analysis.fallback?.();
			invalidSummary = analysis.render('{"order":["unknown"]}');
			tooManyFacts = analysis.render(JSON.stringify({ order: Object.keys(prompt).slice(0, 4) }));
			const laterFact = Object.keys(prompt).find(key => prompt[key] === "Log Receiver · 1 verified reference");
			return analysis.render(JSON.stringify({ order: [laterFact] }));
		},
	});
	expect(document?.markdown).toContain("| AWS region | Unavailable |");
	expect(document?.markdown).toContain("| Direct Connect enabled | Unavailable |");
	expect(document?.markdown).toContain("| Configured nodes | 0 |");
	expect(document?.markdown).toContain("| VPC attachments | 0 |");
	expect(document?.markdown).toContain("Some configured settings are missing or invalid.");
	expect(document?.markdown).not.toContain(secret);
	const summary = await document?.analyze?.(signal);
	expect(Object.values(prompt).slice(0, 3)).toEqual([
		"Reported errors · 1",
		"Site state · FAILED",
		"Validation state · VALIDATION\\_FAILED",
	]);
	expect(Object.values(prompt)).toContain("Log Receiver · 1 verified reference");
	expect(Object.values(prompt)).toContain("VPC attachments · 0");
	expect(Object.values(prompt)).toContain("Configured nodes · 0");
	expect(JSON.stringify(prompt)).not.toContain("fixture-log-receiver");
	expect(JSON.stringify(prompt)).not.toContain(secret);
	expect(invalidSummary).toBe(fallback);
	expect(tooManyFacts).toBe(fallback);
	expect(summary).toContain("Log Receiver · 1 verified reference");
	expect(summary).toContain("Some configured settings are missing or invalid.");
	expect(fallback?.match(/^- /gm)).toHaveLength(3);
});

test("reports optional omissions and distinguishes incomplete references from the display limit", async () => {
	const route = consoleInventoryRoute(mcnAlertPoliciesRoute)!;
	const scope = { namespace: "system", tenant: "example-corp", tenantId: "tenant-id", secrets: [secret] };
	let receivers: unknown;
	const client = new XCSHApiClient({
		apiUrl: origin,
		apiToken: secret,
		fetch: async () =>
			Response.json({
				metadata: { name: subject, namespace: scope.namespace },
				tenant: scope.tenant,
				spec: { routes: [], receivers },
			}),
	});
	const read = () =>
		readInventoryResourceDocument(client, route, subject, scope, new Map(), () => {}, AbortSignal.timeout(1000));
	expect((await read())?.markdown).toContain("| Notification receivers | Unavailable |");
	expect((await read())?.markdown).not.toContain("Group notification interval");
	receivers = [];
	expect((await read())?.markdown).toContain("| Notification receivers | None |");
	expect((await read())?.markdown).not.toContain("display limit");
	receivers = Array.from({ length: 7 }, (_, index) => ({ name: `receiver-${index}` }));
	const truncated = await read();
	expect(truncated?.markdown).toContain("Some configured references exceed the display limit.");
	expect(truncated?.markdown).not.toContain("receiver-6");
	expect(truncated?.markdown).not.toContain("Some configured references are unavailable.");
	receivers = [{ name: "valid" }, { name: secret }, { name: "wrong-scope", tenant: "foreign" }];
	const partial = await read();
	expect(partial?.markdown).toContain("system/valid");
	expect(partial?.markdown).toContain("Some configured references are unavailable.");
	expect(partial?.markdown).not.toContain("wrong-scope");
	expect(partial?.markdown).not.toContain("display limit");
	expect(partial?.markdown).not.toContain("Redacted");
});
