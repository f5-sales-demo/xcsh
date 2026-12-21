import { expect, test } from "bun:test";
import { catalogMutationContract } from "../src/mutation-contract";
import { bindMutationCompletion } from "../src/mutation-outcome";
import { FetchTransport, ResourceClient } from "../src/resource-client";
import type { HttpTransportRequest, ResolvedKind } from "../src/types";

const namespace = "fixture";
const name = "hc";
const apiBase = "http://fixture.invalid";
const list = "/api/config/namespaces/{namespace}/healthchecks";
const get = list + "/{name}";
const scoped = "/api/config/namespaces/fixture/healthchecks/hc";
const statusPath = "/api/config/namespaces/fixture/operations/op-1";
const resolved: ResolvedKind = {
	kind: "healthcheck",
	domain: "test",
	resource: { name: "healthcheck", description: "Fixture" },
	paths: { list, get, create: list, update: get, delete: get },
};
const present = { metadata: { name, namespace }, spec: { timeout: 3 }, system_metadata: { uid: "uid" } };

test.each(["PUT", "DELETE"] as const)(
	"default transport sends %s once per dispatch on an ambiguous response",
	async method => {
		const calls: string[] = [];
		using server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req) {
				calls.push(req.method);
				return new Response(null, { status: 503 });
			},
		});
		expect((await new FetchTransport("fixture").request({ method, url: server.url.href })).httpStatus).toBe(503);
		expect(calls).toEqual([method]);
	},
);

test.each([statusPath, "https://foreign.invalid" + statusPath, statusPath.replace("fixture", "other")])(
	"202 polls only its documented operation route: %s",
	async location => {
		const calls: string[] = [];
		let wrote = false;
		const client = new ResourceClient({
			apiUrl: apiBase,
			apiToken: "fixture",
			namespace,
			transport: {
				request: async request => {
					const path = new URL(request.url).pathname;
					calls.push(request.method + " " + path);
					if (request.method === "DELETE") {
						wrote = true;
						return { httpStatus: 202, location };
					}
					if (path === statusPath) return { httpStatus: 200, body: { state: "done" } };
					return wrote ? { httpStatus: 404 } : { httpStatus: 200, body: present };
				},
			},
		});
		const result = await client.delete(resolved.kind, name, {
			...resolved,
			mutationContract: () => ({
				notFound: true,
				completion: ({ apiBase }, read) =>
					bindMutationCompletion({
						apiBase,
						read,
						matchesPath: path => path === statusPath,
						classify: response => (response.body?.state === "done" ? "succeeded" : "pending"),
					}),
			}),
		});
		expect(result.mutationOutcome?.outcome).toBe(location === statusPath ? "verified" : "pending");
		expect(calls).toEqual([
			"GET " + scoped,
			"DELETE " + scoped,
			...(location === statusPath ? ["GET " + statusPath, "GET " + scoped] : []),
		]);
	},
);

test("a documented strong ETag sends If-Match and a stale precondition blocks readback", async () => {
	const calls: HttpTransportRequest[] = [];
	const client = new ResourceClient({
		apiUrl: apiBase,
		apiToken: "fixture",
		namespace,
		transport: {
			request: async request => {
				calls.push(request);
				return request.method === "GET"
					? { httpStatus: 200, body: present, etag: '"revision-1"' }
					: { httpStatus: 412 };
			},
		},
	});
	const result = await client.delete(resolved.kind, name, {
		...resolved,
		mutationContract: () => ({ notFound: true, ifMatch: true }),
	});
	expect(calls.map(call => call.method)).toEqual(["GET", "DELETE"]);
	expect(calls[1]?.headers?.["If-Match"]).toBe('"revision-1"');
	expect(result.mutationOutcome).toMatchObject({ outcome: "rejected", reason: "conflict", dispatch: { status: 412 } });
});

test.each(["30", new Date(Date.now() + 60_000).toUTCString()])(
	"Retry-After outside the budget ends readback: %s",
	async retryAfter => {
		let count = 0;
		const client = new ResourceClient({
			apiUrl: apiBase,
			apiToken: "fixture",
			namespace,
			transport: {
				request: async () =>
					[{ httpStatus: 200, body: present }, { httpStatus: 200 }, { httpStatus: 429, retryAfter }][count++]!,
			},
		});
		const result = await client.delete(resolved.kind, name, resolved);
		expect(result.mutationOutcome).toMatchObject({
			outcome: "unverified",
			verification: { attempts: 1, status: 429 },
		});
		expect(count).toBe(3);
	},
);

test("a mutation redirect is rejected with no follow or readback", async () => {
	const requests: string[] = [];
	using server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const path = new URL(request.url).pathname;
			requests.push(request.method + " " + path);
			if (request.method === "GET") return Response.json(present);
			return new Response(null, { status: 307, headers: { Location: "/another-namespace" } });
		},
	});
	const client = new ResourceClient({ apiUrl: server.url.href, apiToken: "fixture", namespace });
	const result = await client.delete(resolved.kind, name, resolved);
	expect(result.mutationOutcome).toMatchObject({ outcome: "unverified", dispatch: { status: 307 } });
	expect(requests).toEqual(["GET " + scoped, "DELETE " + scoped]);
});

test("scope change after dispatch stops verification before another request", async () => {
	const calls: string[] = [];
	let current = true;
	const client = new ResourceClient({
		apiUrl: apiBase,
		apiToken: "fixture",
		namespace,
		assertCurrent() {
			if (!current) throw new Error("context changed");
		},
		transport: {
			request: async request => {
				calls.push(request.method);
				if (request.method === "GET") return { httpStatus: 200, body: present };
				current = false;
				return { httpStatus: 200 };
			},
		},
	});
	expect((await client.delete(resolved.kind, name, resolved)).mutationOutcome).toMatchObject({
		outcome: "unverified",
		dispatch: { status: 200 },
	});
	expect(calls).toEqual(["GET", "DELETE"]);
});

test("catalog comparison preserves the identity implied by a typed origin-pool reference", () => {
	const schema = {
		properties: {
			spec: {
				properties: {
					healthcheck: {
						items: {
							properties: {
								name: { type: "string" },
								namespace: { type: "string" },
								kind: { readOnly: true },
							},
						},
					},
				},
			},
		},
	};
	const spec = { info: { title: "fixture", version: "1" }, paths: {} };
	const post = { requestBody: { content: { "application/json": { schema } } } };
	const read = { responses: { "404": {} } };
	const contract = catalogMutationContract(spec, read, post, "origin_pool");
	const reference = { name: "check", namespace: "fixture" };
	const compare = contract.compare!({ spec: { healthcheck: [{ ...reference, kind: "healthcheck" }] } });
	expect(compare({ spec: { healthcheck: [reference] } })).toBeUndefined();
	expect(compare({ spec: { healthcheck: [{ ...reference, kind: "origin_pool" }] } })).toBe(
		"configuration.spec.healthcheck[0].kind",
	);
	expect(compare({ spec: { healthcheck: [{ ...reference, namespace: "another" }] } })).toBe(
		"configuration.spec.healthcheck[0].namespace",
	);
});
