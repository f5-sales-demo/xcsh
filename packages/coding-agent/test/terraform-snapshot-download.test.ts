import { expect, test } from "bun:test";
import { fetchTerraformSnapshot, resolveCorpusGitHubToken } from "../scripts/terraform-snapshot-download";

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

test("corpus authentication prefers configured tokens and falls back to the GitHub CLI", () => {
	let cliLookups = 0;
	const readCliToken = () => {
		cliLookups++;
		return "cli-token";
	};
	expect(resolveCorpusGitHubToken({ GH_TOKEN: " gh-token ", GITHUB_TOKEN: "github-token" }, readCliToken)).toBe(
		"gh-token",
	);
	expect(resolveCorpusGitHubToken({ GH_TOKEN: " ", GITHUB_TOKEN: " github-token " }, readCliToken)).toBe(
		"github-token",
	);
	expect(cliLookups).toBe(0);
	expect(resolveCorpusGitHubToken({}, readCliToken)).toBe("cli-token");
	expect(cliLookups).toBe(1);
	expect(resolveCorpusGitHubToken({}, () => undefined)).toBeUndefined();
});

test("corpus transport attaches authentication only to GitHub API requests that need it", async () => {
	const api = "https://api.github.com/repos/example/repo/releases";
	let tokenLookups = 0;
	const requests: Headers[] = [];
	const transport = {
		fetch: async (_url: string, init?: RequestInit) => {
			requests.push(new Headers(init?.headers));
			return new Response();
		},
		sleep: async () => {},
		githubToken: () => {
			tokenLookups++;
			return "corpus-token";
		},
	};
	const headers = new Headers({ Accept: "application/vnd.github+json" });
	await fetchTerraformSnapshot(api, { headers }, transport);
	await fetchTerraformSnapshot(api, { headers: { Authorization: "Bearer caller-token" } }, transport);
	await fetchTerraformSnapshot("https://api.github.com.example.test/releases", undefined, transport);
	await fetchTerraformSnapshot("https://github.com/example/repo/releases/download/v1/file", undefined, transport);
	await fetchTerraformSnapshot(api, undefined, { ...transport, githubToken: () => undefined });

	expect(requests.map(request => request.get("Authorization"))).toEqual([
		"Bearer corpus-token",
		"Bearer caller-token",
		null,
		null,
		null,
	]);
	expect(requests[0]?.get("Accept")).toBe("application/vnd.github+json");
	expect(headers.has("Authorization")).toBe(false);
	expect(tokenLookups).toBe(1);
});

test("GitHub secondary 403 honors Retry-After before recovering", async () => {
	const delays: number[] = [];
	let calls = 0;
	const response = await fetchTerraformSnapshot(
		"https://api.github.com/repos/example/repo/releases/tags/v1",
		undefined,
		{
			fetch: async () => {
				calls++;
				return calls === 1
					? Response.json({ message: "secondary rate limit" }, { status: 403, headers: { "retry-after": "2" } })
					: Response.json({ tag_name: "v1" });
			},
			sleep: async ms => {
				delays.push(ms);
			},
		},
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ tag_name: "v1" });
	expect(calls).toBe(2);
	expect(delays).toEqual([2000]);
});

test("GitHub secondary 403 without Retry-After uses bounded backoff", async () => {
	const delays: number[] = [];
	let calls = 0;
	const response = await fetchTerraformSnapshot(
		"https://api.github.com/repos/example/repo/releases/tags/v1",
		undefined,
		{
			fetch: async () => {
				calls++;
				return calls === 1
					? Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403 })
					: Response.json({ tag_name: "v1" });
			},
			sleep: async ms => {
				delays.push(ms);
			},
		},
	);
	expect(response.status).toBe(200);
	expect(calls).toBe(2);
	expect(delays).toEqual([60_000]);
});

test("GitHub primary 403 honors a nearby reset and rejects excessive cooldown", async () => {
	const url = "https://api.github.com/repos/example/repo/releases/tags/v1";
	let calls = 0;
	const delays: number[] = [];
	const throttled = (reset: string) =>
		Response.json(
			{ message: "API rate limit exceeded" },
			{
				status: 403,
				headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset },
			},
		);
	const response = await fetchTerraformSnapshot(url, undefined, {
		fetch: async () => (++calls === 1 ? throttled("1010") : Response.json({ tag_name: "v1" })),
		sleep: async ms => {
			delays.push(ms);
		},
		now: () => 1_000_000,
	});
	expect(response.status).toBe(200);
	expect(delays).toEqual([15_000]);
	expect(calls).toBe(2);
	let blockedCalls = 0;
	await expect(
		fetchTerraformSnapshot(url, undefined, {
			fetch: async () => {
				blockedCalls++;
				return throttled("1500");
			},
			sleep: async () => {
				throw new Error("unexpected wait");
			},
			now: () => 1_000_000,
		}),
	).rejects.toThrow(/cooldown exceeds.*budget/i);
	expect(blockedCalls).toBe(1);
});

test("permission and non-GitHub 403 responses remain terminal", async () => {
	for (const [url, message] of [
		["https://api.github.com/repos/example/repo", "Resource not accessible by integration"],
		["https://example.test/asset", "secondary rate limit"],
	]) {
		let calls = 0;
		const response = await fetchTerraformSnapshot(url!, undefined, {
			fetch: async () => {
				calls++;
				return Response.json({ message }, { status: 403 });
			},
			sleep: async () => {
				throw new Error("unexpected retry");
			},
		});
		expect(response.status).toBe(403);
		expect(calls).toBe(1);
	}
});

test("malformed GitHub 403 evidence does not become a retry", async () => {
	let calls = 0;
	const response = await fetchTerraformSnapshot("https://api.github.com/repos/example/repo", undefined, {
		fetch: async () => {
			calls++;
			return new Response("{", { status: 403, headers: { "content-type": "application/json" } });
		},
		sleep: async () => {
			throw new Error("unexpected retry");
		},
	});
	expect(response.status).toBe(403);
	expect(calls).toBe(1);
});

test("exhausts repeated GitHub throttling after a bounded total wait", async () => {
	let calls = 0;
	const delays: number[] = [];
	await expect(
		fetchTerraformSnapshot("https://api.github.com/repos/example/repo/releases/tags/v1", undefined, {
			fetch: async () => {
				calls++;
				return Response.json({ message: "secondary rate limit" }, { status: 403 });
			},
			sleep: async ms => {
				delays.push(ms);
			},
		}),
	).rejects.toThrow(/throttling persisted after 4 attempts/i);
	expect(calls).toBe(4);
	expect(delays).toEqual([60_000, 60_000, 60_000]);
});
