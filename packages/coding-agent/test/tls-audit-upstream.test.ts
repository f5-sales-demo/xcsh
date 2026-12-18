import { expect, test } from "bun:test";
import { resolveAuditRoute, validAuditRoutePath } from "../src/services/tls-audit";
import { correlateOriginEvent } from "../src/services/tls-audit-upstream";

test("binds exact and default paths to authenticated same-tenant pool references", () => {
	const spec = {
		default_route_pools: [{ pool: { name: "default", tenant: "example" } }],
		routes: [
			{
				simple_route: {
					path: { path: "/checkout" },
					host_rewrite: "checkout.example.test",
					origin_pools: [{ pool: { name: "cart", namespace: "shared", tenant: "example" } }],
				},
			},
		],
	};
	expect(resolveAuditRoute(spec, "demo", "/checkout", "example")).toMatchObject({
		selection: "explicit",
		pool: "shared/cart",
		hostRewrite: "checkout.example.test",
	});
	expect(resolveAuditRoute(spec, "demo", "/default", "example")).toMatchObject({
		selection: "default",
		pool: "demo/default",
	});
	expect(resolveAuditRoute(spec, "demo", "/checkout", "different").gap).toBeDefined();
	expect(validAuditRoutePath("//other.example.test")).toBe(false);
	expect(validAuditRoutePath("/checkout?access_token=secret")).toBe(false);
	expect(validAuditRoutePath("/checkout/../other")).toBe(false);
});

test("surfaces ambiguous or unsupported routing instead of choosing a pool", () => {
	const simple_route = { path: { prefix: "/checkout" }, origin_pools: [{ pool: { name: "cart" } }] };
	expect(resolveAuditRoute({ routes: [{ simple_route }, { simple_route }] }, "demo", "/checkout").gap).toContain(
		"Multiple routes",
	);
	expect(
		resolveAuditRoute(
			{ routes: [{ simple_route: { ...simple_route, headers: [{ name: "x-fixture" }] } }] },
			"demo",
			"/checkout",
		).gap,
	).toContain("route matching evidence");
});

test("requires a unique independent origin event for the same request, path and pool", () => {
	const expected = { requestId: "nonce", path: "/checkout", pool: "demo/cart" };
	const event = {
		...expected,
		transport: "tls",
		protocol: "TLSv1.3",
		group: "X25519MLKEM768",
		resumed: false,
		privateKey: "SECRET",
	};
	expect(correlateOriginEvent([event, { ...event, requestId: "different" }], expected)).toMatchObject({
		source: "Operator-provided origin log",
		protocol: "TLSv1.3",
		group: "X25519MLKEM768",
		resumed: false,
	});
	expect(JSON.stringify(correlateOriginEvent([event], expected))).not.toContain("SECRET");
	expect(correlateOriginEvent([event, event], expected)).toBeUndefined();
	expect(correlateOriginEvent([{ ...event, pool: "demo/other" }], expected)).toBeUndefined();
	expect(correlateOriginEvent([{ ...event, protocol: undefined }], expected)).toBeUndefined();
	expect(correlateOriginEvent([{ ...event, transport: "cleartext" }], expected)).toEqual({
		source: "Operator-provided origin log",
		transport: "cleartext",
	});
});
