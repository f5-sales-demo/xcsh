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
