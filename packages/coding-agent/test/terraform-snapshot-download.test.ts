import { expect, test } from "bun:test";
import { fetchTerraformSnapshot } from "../scripts/terraform-snapshot-download";

test("snapshot transport retries transient failures and returns the successful response", async () => {
	const statuses = [500, 503, 200];
	const delays: number[] = [];
	let calls = 0;
	const response = await fetchTerraformSnapshot("https://example.test/asset", undefined, {
		fetch: async () => {
			calls++;
			return new Response("asset", { status: statuses.shift()! });
		},
		sleep: async ms => {
			delays.push(ms);
		},
	});
	expect(calls).toBe(3);
	expect(delays).toEqual([500, 1000]);
	expect(await response.text()).toBe("asset");
});
test("snapshot transport retries network failures but bounds attempts", async () => {
	let calls = 0;
	await expect(
		fetchTerraformSnapshot("https://example.test/asset", undefined, {
			fetch: async () => {
				calls++;
				throw new TypeError("fetch failed");
			},
			sleep: async () => {},
		}),
	).rejects.toThrow("fetch failed");
	expect(calls).toBe(4);
});
test("snapshot transport does not retry permanent HTTP failures", async () => {
	let calls = 0;
	const response = await fetchTerraformSnapshot("https://example.test/asset", undefined, {
		fetch: async () => {
			calls++;
			return new Response("missing", { status: 404 });
		},
		sleep: async () => {
			throw new Error("unexpected retry");
		},
	});
	expect(calls).toBe(1);
	expect(response.status).toBe(404);
});
test("snapshot transport returns the final transient HTTP failure for caller validation", async () => {
	let calls = 0;
	const response = await fetchTerraformSnapshot("https://example.test/asset", undefined, {
		fetch: async () => {
			calls++;
			return new Response("unavailable", { status: 500 });
		},
		sleep: async () => {},
	});
	expect(calls).toBe(4);
	expect(response.status).toBe(500);
});

test("snapshot transport retries GitHub API rate limits but not ordinary permission denials", async () => {
	const url = "https://api.github.com/repos/example/releases/latest";
	const delays: number[] = [];
	const responses = [
		new Response('{"message":"secondary rate limit"}', { status: 403, headers: { "Retry-After": "1" } }),
		new Response("metadata", { status: 200 }),
	];
	const response = await fetchTerraformSnapshot(url, undefined, {
		fetch: async () => responses.shift()!,
		sleep: async ms => {
			delays.push(ms);
		},
	});
	expect(await response.text()).toBe("metadata");
	expect(delays).toEqual([1000]);
	let calls = 0;
	const forbidden = await fetchTerraformSnapshot(url, undefined, {
		fetch: async () => {
			calls++;
			return new Response('{"message":"Resource not accessible by integration"}', { status: 403 });
		},
		sleep: async () => {
			throw new Error("unexpected retry");
		},
	});
	expect(forbidden.status).toBe(403);
	expect(calls).toBe(1);
});

test("snapshot transport recognizes a GitHub secondary limit without retry headers", async () => {
	const responses = [
		new Response('{"message":"API rate limit exceeded for installation"}', { status: 403 }),
		new Response("metadata", { status: 200 }),
	];
	const delays: number[] = [];
	const response = await fetchTerraformSnapshot("https://api.github.com/repos/example/releases/latest", undefined, {
		fetch: async () => responses.shift()!,
		sleep: async ms => {
			delays.push(ms);
		},
	});
	expect(await response.text()).toBe("metadata");
	expect(delays).toEqual([60_000]);
});

test("snapshot transport caps a GitHub retry-after delay", async () => {
	const responses = [
		new Response('{"message":"secondary rate limit"}', { status: 403, headers: { "Retry-After": "600" } }),
		new Response("metadata", { status: 200 }),
	];
	const delays: number[] = [];
	const response = await fetchTerraformSnapshot("https://api.github.com/repos/example/releases/latest", undefined, {
		fetch: async () => responses.shift()!,
		sleep: async ms => {
			delays.push(ms);
		},
	});
	expect(await response.text()).toBe("metadata");
	expect(delays).toEqual([300_000]);
});
