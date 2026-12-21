import { describe, expect, test } from "bun:test";
import { ResourceClient } from "../src/resource-client";
import type { HttpTransport, HttpTransportRequest, HttpTransportResponse } from "../src/types";

class MockTransport implements HttpTransport {
	readonly calls: HttpTransportRequest[] = [];
	response: HttpTransportResponse = { httpStatus: 200, body: {} };
	responses: HttpTransportResponse[] = [];

	async request(req: HttpTransportRequest): Promise<HttpTransportResponse> {
		this.calls.push(req);
		return this.responses.shift() ?? this.response;
	}
}

const dummyResolvedKind = {
	kind: "http_loadbalancer",
	domain: "networking",
	resource: { name: "http_loadbalancer", description: "HTTP LB", apiPaths: [] },
	paths: {
		list: "/api/config/namespaces/{namespace}/http_loadbalancers",
		get: "/api/config/namespaces/{namespace}/http_loadbalancers/{name}",
		create: "/api/config/namespaces/{namespace}/http_loadbalancers",
		update: "/api/config/namespaces/{namespace}/http_loadbalancers/{name}",
		delete: "/api/config/namespaces/{namespace}/http_loadbalancers/{name}",
	},
};

describe("ResourceClient with custom transport", () => {
	test("uses injected transport for GET requests", async () => {
		const transport = new MockTransport();
		transport.response = {
			httpStatus: 200,
			body: { items: [{ metadata: { name: "lb-1" }, spec: {} }] },
		};

		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});

		const result = await client.get(dummyResolvedKind);
		expect(result.items).toHaveLength(1);
		expect(transport.calls).toHaveLength(1);
		expect(transport.calls[0].method).toBe("GET");
		expect(transport.calls[0].url).toContain("/http_loadbalancers");
	});

	test("uses injected transport for exportOne", async () => {
		const transport = new MockTransport();
		transport.response = {
			httpStatus: 200,
			body: {
				metadata: { name: "my-lb", namespace: "default" },
				spec: { domains: ["example.com"] },
			},
		};

		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});

		const result = await client.exportOne("http_loadbalancer", dummyResolvedKind, "my-lb");
		expect(result.manifest).toBeDefined();
		expect(result.manifest!.kind).toBe("http_loadbalancer");
		expect(result.manifest!.metadata.name).toBe("my-lb");
		expect(transport.calls).toHaveLength(1);
		expect(transport.calls[0].url).toContain("my-lb");
	});

	test("handles 404 from transport", async () => {
		const transport = new MockTransport();
		transport.response = { httpStatus: 404, body: { message: "Not found" } };

		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});

		const result = await client.exportOne("http_loadbalancer", dummyResolvedKind, "nonexistent");
		expect(result.error).toBeDefined();
		expect(result.error!.kind).toBe("not_found");
	});

	test("handles auth error from transport", async () => {
		const transport = new MockTransport();
		transport.response = { httpStatus: 401, body: { message: "Unauthorized" } };

		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "bad-token",
			namespace: "default",
			transport,
		});

		const result = await client.get(dummyResolvedKind, "my-lb");
		expect(result.error).toBeDefined();
		expect(result.error!.kind).toBe("auth");
	});

	test("passes POST body through transport for create", async () => {
		const transport = new MockTransport();
		transport.responses = [
			{ httpStatus: 404 },
			{ httpStatus: 201 },
			{
				httpStatus: 200,
				body: { metadata: { name: "new-lb", namespace: "default" }, spec: { domains: ["new.example.com"] } },
			},
		];

		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});

		const manifest = {
			kind: "http_loadbalancer",
			metadata: { name: "new-lb" },
			spec: { domains: ["new.example.com"] },
			rawObject: {
				kind: "http_loadbalancer",
				metadata: { name: "new-lb" },
				spec: { domains: ["new.example.com"] },
			},
		};

		const result = await client.create(manifest, dummyResolvedKind);
		expect(result.status).toBe("created");
		expect(transport.calls.map(call => call.method)).toEqual(["GET", "POST", "GET"]);
		expect(transport.calls[1]?.body).toBeDefined();
	});

	test.each([
		["omitted kind", { name: "http-check", namespace: "default" }, "created"],
		["explicit conflicting kind", { name: "http-check", namespace: "default", kind: "origin_pool" }, "error"],
		["different namespace", { name: "http-check", namespace: "other" }, "error"],
		["missing reference", undefined, "error"],
	] as const)(
		"create verifies typed health-check references with %s",
		async (_case, reference, status) => {
			const transport = new MockTransport();
			transport.responses = [{ httpStatus: 404 }, { httpStatus: 200 }];
			const metadata = { name: "new-pool", namespace: "default" };
			transport.response = {
				httpStatus: 200,
				body: { metadata, spec: { healthcheck: reference ? [reference] : [] } },
			};
			const client = new ResourceClient({
				apiUrl: "https://test.xcsh.com/api",
				apiToken: "test-token",
				namespace: "default",
				transport,
			});
			const kind = "origin_pool";
			const spec = { healthcheck: [{ name: "http-check", namespace: "default", kind: "healthcheck" }] };
			const manifest = { kind, metadata, spec, rawObject: { kind, metadata, spec } };
			const paths = Object.fromEntries(
				Object.entries(dummyResolvedKind.paths).map(([key, path]) => [
					key,
					path.replace("http_loadbalancers", "origin_pools"),
				]),
			) as typeof dummyResolvedKind.paths;
			const result = await client.create(manifest, { ...dummyResolvedKind, kind, paths });
			expect(result.status).toBe(status);
			if (result.status === "created") expect(result.resource.spec).toEqual({ healthcheck: [reference] });
			const writes = transport.calls.filter(call => call.method === "POST");
			expect(writes).toHaveLength(1);
			expect(writes[0]?.body?.spec).toEqual(spec);
		},
		12_000,
	);

	test("create preserves a 409 conflict instead of updating", async () => {
		const transport = new MockTransport();
		transport.responses = [
			{ httpStatus: 404 },
			{ httpStatus: 409, body: { message: "Already exists" } },
			{ httpStatus: 404 },
		];
		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});
		const manifest = {
			kind: "http_loadbalancer",
			metadata: { name: "existing-lb" },
			spec: {},
			rawObject: { kind: "http_loadbalancer", metadata: { name: "existing-lb" }, spec: {} },
		};

		const result = await client.create(manifest, dummyResolvedKind);

		expect(result.status).toBe("error");
		expect(result.status === "error" ? result.error.kind : undefined).toBe("conflict");
		expect(transport.calls.map(call => call.method)).toEqual(["GET", "POST", "GET"]);
	});

	test("strict update fails when the resource does not exist", async () => {
		const transport = new MockTransport();
		transport.response = { httpStatus: 404, body: { message: "Not found" } };
		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});
		const manifest = {
			kind: "http_loadbalancer",
			metadata: { name: "missing-lb" },
			spec: {},
			rawObject: { kind: "http_loadbalancer", metadata: { name: "missing-lb" }, spec: {} },
		};

		const result = await client.update(manifest, dummyResolvedKind);

		expect(result.status).toBe("error");
		expect(result.status === "error" ? result.error.kind : undefined).toBe("not_found");
		expect(transport.calls.map(call => call.method)).toEqual(["GET"]);
	});

	test("strict update compares the live resource before sending PUT", async () => {
		const transport = new MockTransport();
		let callCount = 0;
		transport.request = async req => {
			transport.calls.push(req);
			callCount++;
			if (callCount === 1) {
				return {
					httpStatus: 200,
					body: {
						metadata: { name: "existing-lb", namespace: "default" },
						system_metadata: { uid: "original" },
						spec: { domains: ["old.example.com"] },
					},
				};
			}
			return {
				httpStatus: 200,
				body: {
					metadata: { name: "existing-lb", namespace: "default" },
					system_metadata: { uid: "original" },
					spec: { domains: ["new.example.com"] },
				},
			};
		};
		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});
		const manifest = {
			kind: "http_loadbalancer",
			metadata: { name: "existing-lb" },
			spec: { domains: ["new.example.com"] },
			rawObject: {
				kind: "http_loadbalancer",
				metadata: { name: "existing-lb" },
				spec: { domains: ["new.example.com"] },
			},
		};

		const result = await client.update(manifest, dummyResolvedKind);

		expect(result.status).toBe("updated");
		expect(transport.calls.map(call => call.method)).toEqual(["GET", "PUT", "GET"]);
	});

	test("delete client dry-run does not call the transport", async () => {
		const transport = new MockTransport();
		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});

		const result = await client.delete("http_loadbalancer", "example-lb", dummyResolvedKind, undefined, "client");

		expect(result).toEqual({ status: "dry-run", action: "delete" });
		expect(transport.calls).toHaveLength(0);
	});

	test("falls back to FetchTransport when no transport provided", () => {
		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
		});
		// Just verify it constructs without error — actual fetch would hit network
		expect(client).toBeDefined();
	});

	test("apply detects resource as new when GET returns 404", async () => {
		const transport = new MockTransport();
		transport.responses = [
			{ httpStatus: 404 },
			{ httpStatus: 201 },
			{ httpStatus: 200, body: { metadata: { name: "new-lb", namespace: "default" }, spec: {} } },
		];

		const client = new ResourceClient({
			apiUrl: "https://test.xcsh.com/api",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});

		const manifest = {
			kind: "http_loadbalancer",
			metadata: { name: "new-lb" },
			spec: {},
			rawObject: { kind: "http_loadbalancer", metadata: { name: "new-lb" }, spec: {} },
		};

		const result = await client.apply(manifest, dummyResolvedKind);
		expect(result.status).toBe("created");
	});
});

describe("ResourceClient apiUrl normalization", () => {
	test("a trailing-slash apiUrl does not produce a double slash in the request URL", async () => {
		const transport = new MockTransport();
		transport.response = {
			httpStatus: 200,
			body: { metadata: { name: "lb-1" }, spec: {} },
		};

		const client = new ResourceClient({
			// Note the trailing slash: previously this yielded `.../api//api/...`.
			apiUrl: "https://host.example.com/api/",
			apiToken: "test-token",
			namespace: "default",
			transport,
		});

		await client.exportOne("http_loadbalancer", dummyResolvedKind, "lb-1", "default");

		const url = transport.calls[0].url;
		// The regression: a trailing slash must not introduce a `//` (which a consumer's
		// `new URL()` would read as a protocol-relative authority, collapsing the host).
		expect(url.slice("https://".length).includes("//")).toBe(false);
		// With the trailing slash normalized away, the URL matches the non-trailing-slash
		// form exactly (the leading `/api` is the path template; apiUrl supplies the rest).
		expect(url).toBe("https://host.example.com/api/api/config/namespaces/default/http_loadbalancers/lb-1");
	});

	test("a trailing-slash apiUrl produces the same URL as one without", async () => {
		async function urlFor(apiUrl: string): Promise<string> {
			const transport = new MockTransport();
			transport.response = { httpStatus: 200, body: { metadata: { name: "lb-1" }, spec: {} } };
			const client = new ResourceClient({ apiUrl, apiToken: "test-token", namespace: "default", transport });
			await client.exportOne("http_loadbalancer", dummyResolvedKind, "lb-1", "default");
			return transport.calls[0].url;
		}

		expect(await urlFor("https://host.example.com/api/")).toBe(await urlFor("https://host.example.com/api"));
	});
});

describe("ResourceClient mutation evidence", () => {
	const name = "example-lb";
	const before = {
		httpStatus: 200,
		body: { metadata: { name, namespace: "default" }, system_metadata: { uid: "original" } },
	};
	const absent = { httpStatus: 404 };
	const clientFor = (transport: HttpTransport) =>
		new ResourceClient({
			apiUrl: "https://test.xcsh.com",
			apiToken: "fixture-token",
			namespace: "default",
			transport,
		});

	test("delete verifies absence and a repeat delete sends no write", async () => {
		const transport = new MockTransport();
		transport.responses = [before, { httpStatus: 200 }, absent, absent];
		const client = clientFor(transport);
		expect(await client.delete(dummyResolvedKind.kind, name, dummyResolvedKind)).toMatchObject({
			status: "deleted",
			mutationOutcome: {
				outcome: "verified",
				dispatch: { disposition: "acknowledged" },
				verification: { status: 404 },
			},
		});
		expect(await client.delete(dummyResolvedKind.kind, name, dummyResolvedKind)).toMatchObject({
			status: "unchanged",
			mutationOutcome: { outcome: "unchanged", dispatch: { disposition: "skipped" }, preflight: { status: 404 } },
		});
		expect(transport.calls.map(call => call.method)).toEqual(["GET", "DELETE", "GET", "GET"]);
		expect(new Set(transport.calls.map(call => call.url))).toEqual(
			new Set(["https://test.xcsh.com/api/config/namespaces/default/http_loadbalancers/example-lb"]),
		);
		expect(transport.calls[2]?.headers?.["Cache-Control"]).toBe("no-cache");
	});

	test("observed absence reconciles an ambiguous delete without replay", async () => {
		const transport = new MockTransport();
		transport.responses = [before, { httpStatus: 503 }, absent];
		expect(await clientFor(transport).delete(dummyResolvedKind.kind, name, dummyResolvedKind)).toMatchObject({
			status: "deleted",
			mutationOutcome: { outcome: "verified", dispatch: { disposition: "ambiguous", status: 503 } },
		});
		expect(transport.calls.map(call => call.method)).toEqual(["GET", "DELETE", "GET"]);
	});

	test("a different UID at the same name is a concurrent change", async () => {
		const transport = new MockTransport();
		transport.responses = [
			before,
			{ httpStatus: 200 },
			{
				...before,
				body: { ...before.body, system_metadata: { uid: "replacement" } },
			},
		];
		expect(await clientFor(transport).delete(dummyResolvedKind.kind, name, dummyResolvedKind)).toMatchObject({
			status: "error",
			mutationOutcome: { outcome: "unverified", verification: { outcome: "concurrent", attempts: 1 } },
		});
		expect(transport.calls.map(call => call.method)).toEqual(["GET", "DELETE", "GET"]);
	});

	test("HTTP 202 without a completion contract stays pending", async () => {
		const transport = new MockTransport();
		transport.responses = [before, { httpStatus: 202 }, absent];
		expect(await clientFor(transport).delete(dummyResolvedKind.kind, name, dummyResolvedKind)).toMatchObject({
			status: "error",
			mutationOutcome: { outcome: "pending", dispatch: { disposition: "accepted", status: 202 } },
		});
		expect(transport.calls.map(call => call.method)).toEqual(["GET", "DELETE"]);
	});
});
