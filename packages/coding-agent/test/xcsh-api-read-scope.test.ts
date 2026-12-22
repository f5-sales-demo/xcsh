import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowsFixtureMutation, allowsScopedRead, XcApiReadScope } from "../src/tools/xcsh-api-read-scope";

const origin = "https://fixture.invalid";
const namespace = "fixture-lab";
const check = `/api/config/namespaces/${namespace}/healthchecks`;
const access = `/api/data/namespaces/${namespace}/access_logs`;

test("admits scoped configuration and documented telemetry reads", () => {
	expect(allowsScopedRead("GET", new URL(check, origin), undefined, namespace)).toBe(true);
	expect(allowsScopedRead("POST", new URL(access, origin), { query: "{}", namespace }, namespace)).toBe(true);
	expect(allowsScopedRead("POST", new URL(`${access}/unknown`, origin), {}, namespace)).toBe(false);
	for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
		expect(allowsScopedRead(method, new URL(check, origin), { namespace }, namespace)).toBe(false);
	}
});

test("rejects mismatched namespace routes, selectors, and nested filters", () => {
	expect(allowsScopedRead("GET", new URL("/api/web/namespaces", origin), undefined, namespace)).toBe(false);
	expect(allowsScopedRead("GET", new URL(check.replace(namespace, "another"), origin), undefined, namespace)).toBe(
		false,
	);
	expect(allowsScopedRead("GET", new URL(`${check}?namespace=another`, origin), undefined, namespace)).toBe(false);
	expect(allowsScopedRead("POST", new URL(access, origin), { query: '{namespace="another"}' }, namespace)).toBe(false);
	expect(allowsScopedRead("POST", new URL(access, origin), { nested: { namespace: "another" } }, namespace)).toBe(
		false,
	);
});

test("requires a private scope policy and rejects changed credentials before dispatch", async () => {
	const directory = mkdtempSync(join(tmpdir(), "xcsh-read-scope-"));
	const before = process.env.XCSH_LIVE_QA_POLICY;
	try {
		const file = join(directory, "policy.json");
		process.env.XCSH_LIVE_QA_POLICY = file;
		const profileId = "fixture-profile";
		const credential = createHash("sha256").update("APIToken fixture").digest("hex");
		writeFileSync(file, JSON.stringify({ origin, namespace, profileId, credential }), { mode: 0o600 });
		chmodSync(file, 0o644);
		expect(() => XcApiReadScope.load()).toThrow("owner-private");
		chmodSync(file, 0o600);
		const scope = XcApiReadScope.load()!;
		expect(scope.matches(origin, profileId, namespace, "fixture")).toBe(true);
		expect(scope.matches(origin, profileId, "another", "fixture")).toBe(false);
		const denied = await scope.fetch(origin + check, { headers: { Authorization: "APIToken another" } });
		expect(denied.status).toBe(403);
		expect(JSON.parse(readFileSync(join(directory, "wire"), "utf8"))).toEqual({ blocked: true });
	} finally {
		if (before === undefined) delete process.env.XCSH_LIVE_QA_POLICY;
		else process.env.XCSH_LIVE_QA_POLICY = before;
		rmSync(directory, { force: true, recursive: true });
	}
});

test("installed mutation fixture permits only the owned health check and read-only quota probes", () => {
	const ns = "xcsh-qa-mut-aabbccddeeff";
	const own = "xcsh-qa-healthcheck";
	const root = "https://example.invalid/api/config/namespaces/" + ns + "/healthchecks";
	const permits = (method: string, url: string, body?: object) =>
		allowsFixtureMutation(method, new URL(url), body, ns, own);
	const payload = { metadata: { name: own, namespace: ns }, spec: { interval: 17 } };
	expect(permits("POST", root, payload)).toBe(true);
	expect(permits("PUT", root + "/" + own, payload)).toBe(true);
	expect(permits("DELETE", root + "/" + own)).toBe(true);
	expect(permits("GET", "https://example.invalid/api/web/namespaces/system/quota/usage")).toBe(true);
	expect(permits("POST", root, { ...payload, metadata: { name: own, namespace: "outside" } })).toBe(false);
	expect(permits("DELETE", root + "/other")).toBe(false);
	expect(permits("GET", root)).toBe(false);
	expect(permits("PATCH", root + "/" + own, payload)).toBe(false);
	expect(permits("DELETE", root + "/" + own + "?force=true")).toBe(false);
});

test("multi-resource acceptance dispatch binds exact operations and ownership", async () => {
	const directory = mkdtempSync(join(tmpdir(), "xcsh-mutation-scope-"));
	const before = process.env.XCSH_LIVE_QA_POLICY;
	const originalFetch = globalThis.fetch;
	const authorization = "APIToken fixture";
	const healthcheck = "xcsh-qa-healthcheck-0123456789ab";
	const pool = "xcsh-qa-pool-0123456789ab";
	const owner = (name: string) => "xcsh mutation acceptance " + name;
	const root = `${origin}/api/config/namespaces/${namespace}`;
	const requests: string[] = [];
	try {
		const file = join(directory, "policy.json");
		process.env.XCSH_LIVE_QA_POLICY = file;
		writeFileSync(
			file,
			JSON.stringify({
				origin,
				namespace,
				profileId: "fixture-profile",
				credential: createHash("sha256").update(authorization).digest("hex"),
				fixtures: [
					{ collection: "healthchecks", name: healthcheck, methods: ["POST", "PUT"] },
					{ collection: "origin_pools", name: pool, methods: ["POST"], healthcheck },
				],
			}),
			{ mode: 0o600 },
		);
		const scope = XcApiReadScope.load()!;
		globalThis.fetch = (async (url, init) => {
			requests.push(`${init?.method} ${url}`);
			return Response.json({});
		}) as typeof fetch;
		const send = (method: string, url: string, body?: object) =>
			scope.fetch(url, {
				method,
				headers: { Authorization: authorization },
				...(body && { body: JSON.stringify(body) }),
			});
		const owned = (name: string) => ({ name, namespace, description: owner(name) });
		const checkBody = { metadata: owned(healthcheck), spec: { interval: 17 } };
		const poolBody = {
			metadata: owned(pool),
			spec: { healthcheck: [{ name: healthcheck, namespace }] },
		};
		expect(scope.allowsMethod("PUT")).toBe(true);
		expect(scope.allowsMethod("DELETE")).toBe(false);
		expect(
			(
				await send("POST", root + "/healthchecks", {
					...checkBody,
					metadata: { ...owned(healthcheck), description: "other" },
				})
			).status,
		).toBe(403);
		expect((await send("POST", root + "/healthchecks", checkBody)).status).toBe(200);
		expect((await send("POST", root + "/healthchecks", checkBody)).status).toBe(403);
		expect(
			(
				await send("POST", root + "/origin_pools", {
					...poolBody,
					spec: { healthcheck: [{ name: healthcheck, namespace: "outside" }] },
				})
			).status,
		).toBe(403);
		expect((await send("POST", root + "/origin_pools", poolBody)).status).toBe(200);
		expect((await send("PUT", root + "/origin_pools/" + pool, poolBody)).status).toBe(403);
		expect((await send("GET", root + "/origin_pools/other")).status).toBe(403);
		expect((await send("GET", root + "/origin_pools/" + pool)).status).toBe(200);
		expect((await send("PUT", root + "/healthchecks/" + healthcheck, checkBody)).status).toBe(200);
		expect((await send("DELETE", root + "/healthchecks/" + healthcheck)).status).toBe(403);
		expect(requests).toEqual([
			"POST " + root + "/healthchecks",
			"POST " + root + "/origin_pools",
			"GET " + root + "/origin_pools/" + pool,
			"PUT " + root + "/healthchecks/" + healthcheck,
		]);
	} finally {
		globalThis.fetch = originalFetch;
		if (before === undefined) delete process.env.XCSH_LIVE_QA_POLICY;
		else process.env.XCSH_LIVE_QA_POLICY = before;
		rmSync(directory, { force: true, recursive: true });
	}
});

test("automatic certificate acceptance binds the exact disposable frontend and hostname", async () => {
	const directory = mkdtempSync(join(tmpdir(), "xcsh-auto-cert-scope-"));
	const before = process.env.XCSH_LIVE_QA_POLICY;
	const originalFetch = globalThis.fetch;
	const authorization = "APIToken fixture";
	const ns = "xcsh-qa-mut-aabbccddeeff";
	const name = "xcsh-qa-lb-aabbccddeeff";
	const domain = `${name}.example.test`;
	const collection = `${origin}/api/config/namespaces/${ns}/http_loadbalancers`;
	const named = `${collection}/${name}`;
	const config = {
		origin,
		namespace: ns,
		profileId: "fixture",
		credential: createHash("sha256").update(authorization).digest("hex"),
		fixtures: [{ collection: "http_loadbalancers", name, domain, methods: ["POST", "DELETE"] }],
	};
	const payload = {
		metadata: { name, namespace: ns, description: `xcsh mutation acceptance ${name}` },
		spec: { domains: [domain], https_auto_cert: {}, advertise_on_public_default_vip: {} },
	};
	try {
		const file = join(directory, "policy.json");
		process.env.XCSH_LIVE_QA_POLICY = file;
		writeFileSync(file, JSON.stringify({ ...config, namespace: "shared" }), { mode: 0o600 });
		expect(() => XcApiReadScope.load()).toThrow("Invalid XC API read scope policy");
		writeFileSync(file, JSON.stringify(config));
		const scope = XcApiReadScope.load()!;
		globalThis.fetch = Object.assign(async () => Response.json({}), { preconnect: () => {} });
		const send = (method: string, url: string, body?: object) =>
			scope.fetch(url, { method, headers: { Authorization: authorization }, body: JSON.stringify(body) });
		expect(
			(await send("POST", collection, { ...payload, spec: { ...payload.spec, domains: ["outside.test"] } })).status,
		).toBe(403);
		expect(
			(await send("POST", collection, { ...payload, spec: { ...payload.spec, default_route_pools: [] } })).status,
		).toBe(403);
		expect((await send("GET", collection)).status).toBe(403);
		expect((await send("DELETE", collection + "/another")).status).toBe(403);
		expect((await send("POST", collection, payload)).status).toBe(200);
		expect((await send("POST", collection, payload)).status).toBe(403);
		expect((await send("GET", named)).status).toBe(200);
		expect((await send("DELETE", named)).status).toBe(200);
	} finally {
		globalThis.fetch = originalFetch;
		if (before === undefined) delete process.env.XCSH_LIVE_QA_POLICY;
		else process.env.XCSH_LIVE_QA_POLICY = before;
		rmSync(directory, { force: true, recursive: true });
	}
});
