import { describe, expect, test } from "bun:test";
import { fetchReleaseAsset } from "../../scripts/release-asset-fetch";

const url = "https://github.com/fixture/repository/releases/download/v1.2.3/archive.tar.gz";
const pause = async () => {};

describe("immutable release asset transport", () => {
	test("retries a transient release failure without changing the asset identity", async () => {
		const calls: string[] = [];
		const fetcher = async (input: string) => {
			calls.push(String(input));
			return calls.length === 1 ? new Response("temporary", { status: 500 }) : new Response("verified bytes");
		};
		const response = await fetchReleaseAsset(url, fetcher, pause);
		expect(await response.text()).toBe("verified bytes");
		expect(calls).toHaveLength(2);
		expect(new URL(calls[0]!).pathname).toBe(new URL(calls[1]!).pathname);
		expect(new URL(calls[1]!).searchParams.has("xcsh_retry")).toBe(true);
	});

	test("does not retry a permanent failure", async () => {
		let calls = 0;
		const fetcher = async () => {
			calls++;
			return new Response("missing", { status: 404 });
		};
		await expect(fetchReleaseAsset(url, fetcher, pause)).rejects.toThrow("HTTP 404");
		expect(calls).toBe(1);
	});

	test("caps transient attempts", async () => {
		let calls = 0;
		const fetcher = async () => {
			calls++;
			return new Response("unavailable", { status: 503 });
		};
		await expect(fetchReleaseAsset(url, fetcher, pause)).rejects.toThrow("HTTP 503");
		expect(calls).toBe(3);
	});

	test("retries transport failures with a fresh redirect request", async () => {
		let calls = 0;
		const fetcher = async () => {
			calls++;
			if (calls === 1) throw new TypeError("network failure");
			return new Response("complete");
		};
		expect(await (await fetchReleaseAsset(url, fetcher, pause)).text()).toBe("complete");
		expect(calls).toBe(2);
	});
});
