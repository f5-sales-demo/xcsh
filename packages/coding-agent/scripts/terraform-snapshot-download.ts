/** Only GitHub API rate-limit denials qualify for a bounded 403 retry. */
async function githubRateLimitDelay(url: string, response: Response): Promise<number | null> {
	if (!url.startsWith("https://api.github.com/") || response.status !== 403) return null;
	const retryAfter = response.headers.get("retry-after");
	const remaining = response.headers.get("x-ratelimit-remaining");
	const message = (await response.clone().text()).slice(0, 2048);
	if (!retryAfter && remaining !== "0" && !/rate limit|abuse detection/i.test(message)) return null;
	const parsed = retryAfter === null ? Number.NaN : Number(retryAfter);
	return Number.isFinite(parsed) ? Math.min(300_000, Math.max(1_000, parsed * 1_000)) : 60_000;
}

/** Build-time transport only. Provenance and byte validation stay in the caller. */
export async function fetchTerraformSnapshot(
	url: string,
	init?: RequestInit,
	transport: {
		fetch: (url: string, init?: RequestInit) => Promise<Response>;
		sleep: (ms: number) => Promise<void>;
	} = {
		fetch: (url, init) => fetch(url, init),
		sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
	},
): Promise<Response> {
	for (let attempt = 0; ; attempt++) {
		let delay = 500 * 2 ** attempt;
		try {
			const response = await transport.fetch(url, init);
			const rateLimitDelay = await githubRateLimitDelay(url, response);
			if (attempt >= 3 || (rateLimitDelay === null && ![408, 429, 500, 502, 503, 504].includes(response.status)))
				return response;
			await response.body?.cancel();
			if (rateLimitDelay !== null) delay = rateLimitDelay;
		} catch (error) {
			if (attempt >= 3 || !(error instanceof TypeError)) throw error;
		}
		await transport.sleep(delay);
	}
}
