import { randomUUID } from "node:crypto";

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504, 618]);
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"]);

class ReleaseAssetError extends Error {
	constructor(readonly status: number) {
		super(`Release asset download failed: HTTP ${status}`);
	}
}

function retryable(error: unknown): boolean {
	if (error instanceof ReleaseAssetError) return TRANSIENT_STATUSES.has(error.status);
	if (!(error instanceof Error)) return false;
	if (error instanceof TypeError || error.name === "TimeoutError" || error.name === "AbortError") return true;
	return "code" in error && typeof error.code === "string" && NETWORK_CODES.has(error.code);
}

/** Retry the same pinned asset; downstream archive digest verification remains mandatory. */
export async function fetchReleaseAsset(
	url: string,
	fetcher: (input: string, init: RequestInit) => Promise<Response> = fetch,
	pause: (milliseconds: number) => Promise<unknown> = milliseconds => Bun.sleep(milliseconds),
): Promise<Response> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const target = new URL(url);
		if (attempt > 0) target.searchParams.set("xcsh_retry", randomUUID());
		try {
			const response = await fetcher(target.toString(), {
				redirect: "follow",
				signal: AbortSignal.timeout(5 * 60_000),
			});
			if (response.ok) return response;
			await response.body?.cancel();
			throw new ReleaseAssetError(response.status);
		} catch (error) {
			if (attempt === 2 || !retryable(error)) throw error;
			await pause(1000 * 2 ** attempt);
		}
	}
	throw new Error("Release asset attempts exhausted");
}
