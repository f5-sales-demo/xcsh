import { execFileSync } from "node:child_process";

/** Build-time transport only. Provenance and byte validation stay in the caller. */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 4;
const GITHUB_WAIT_BUDGET_MS = 180_000;
const GITHUB_SECONDARY_WAIT_MS = 60_000;
let cliToken: string | null | undefined;

function readGitHubCliToken(): string | undefined {
	if (cliToken === undefined) {
		try {
			cliToken =
				execFileSync("gh", ["auth", "token", "--hostname", "github.com"], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
					timeout: 5_000,
				}).trim() || null;
		} catch {
			cliToken = null;
		}
	}
	return cliToken ?? undefined;
}

export function resolveCorpusGitHubToken(
	env: NodeJS.ProcessEnv = process.env,
	readCliToken = readGitHubCliToken,
): string | undefined {
	return env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || readCliToken();
}

function isGitHubApi(url: string): boolean {
	try {
		return new URL(url).origin === "https://api.github.com";
	} catch {
		return false;
	}
}

function retryAfterMs(value: string | null, nowMs: number): number | undefined {
	if (!value) return undefined;
	if (/^\d+$/.test(value.trim())) {
		const seconds = Number(value.trim());
		return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined;
	}
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? Math.max(0, timestamp - nowMs) : undefined;
}

async function githubThrottleWaitMs(response: Response, url: string, nowMs: number): Promise<number | undefined> {
	if (response.status !== 403 || !isGitHubApi(url)) return undefined;
	const retryAfter = retryAfterMs(response.headers.get("retry-after"), nowMs);
	if (retryAfter !== undefined) return retryAfter;
	if (response.headers.get("x-ratelimit-remaining") === "0") {
		const reset = Number(response.headers.get("x-ratelimit-reset"));
		return Number.isSafeInteger(reset) && reset > 0
			? Math.max(0, reset * 1000 - nowMs) + 5000
			: GITHUB_SECONDARY_WAIT_MS;
	}
	if (!response.headers.get("content-type")?.toLowerCase().includes("json")) return undefined;
	try {
		const body = (await response.clone().json()) as { message?: unknown };
		if (
			typeof body.message === "string" &&
			/secondary rate limit|abuse detection|api rate limit exceeded|primary rate limit/i.test(body.message)
		)
			return GITHUB_SECONDARY_WAIT_MS;
	} catch {
		// An unreadable error body is not proof of throttling.
	}
	return undefined;
}

export async function fetchTerraformSnapshot(
	url: string,
	init?: RequestInit,
	transport: {
		fetch: (url: string, init?: RequestInit) => Promise<Response>;
		sleep: (ms: number) => Promise<void>;
		now?: () => number;
		githubToken?: () => string | undefined;
	} = {
		fetch: (url, init) => fetch(url, init),
		sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
	},
): Promise<Response> {
	if (isGitHubApi(url)) {
		const headers = new Headers(init?.headers);
		if (!headers.has("Authorization")) {
			const token = (transport.githubToken ?? resolveCorpusGitHubToken)();
			if (token) {
				headers.set("Authorization", `Bearer ${token}`);
				init = { ...init, headers };
			}
		}
	}

	let waitedMs = 0;
	for (let attempt = 0; ; attempt++) {
		let delayMs: number;
		try {
			const response = await transport.fetch(url, init);
			const throttleWait = await githubThrottleWaitMs(response, url, transport.now?.() ?? Date.now());
			if (throttleWait !== undefined) {
				await response.body?.cancel();
				if (attempt >= MAX_ATTEMPTS - 1)
					throw new Error(`GitHub corpus API throttling persisted after ${MAX_ATTEMPTS} attempts`);
				if (!Number.isFinite(throttleWait) || waitedMs + throttleWait > GITHUB_WAIT_BUDGET_MS)
					throw new Error("GitHub corpus API cooldown exceeds the 180s retry budget");
				delayMs = throttleWait;
			} else {
				if (attempt >= MAX_ATTEMPTS - 1 || !RETRYABLE_STATUS.has(response.status)) return response;
				await response.body?.cancel();
				delayMs = 500 * 2 ** attempt;
			}
		} catch (error) {
			if (attempt >= MAX_ATTEMPTS - 1 || !(error instanceof TypeError)) throw error;
			delayMs = 500 * 2 ** attempt;
		}
		await transport.sleep(delayMs);
		waitedMs += delayMs;
	}
}
