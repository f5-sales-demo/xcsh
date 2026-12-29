/**
 * OpenAI Codex (ChatGPT OAuth) flow.
 */
import { abortableSleep } from "@f5-sales-demo/pi-utils";
import { isRecord } from "../../utils";
import { OAuthCallbackFlow, type OAuthCallbackFlowOptions } from "./callback-server";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials } from "./types";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const CALLBACK_FALLBACK_PORT = 1457;
const SCOPE = "openid profile email offline_access api.connectors.read api.connectors.invoke";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;

function tokenRequestSignal(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
const DEVICE_USER_CODE_URL = "https://auth.openai.com/api/accounts/deviceauth/usercode";
const DEVICE_TOKEN_URL = "https://auth.openai.com/api/accounts/deviceauth/token";
const DEVICE_AUTH_URL = "https://auth.openai.com/codex/device";
const DEVICE_REDIRECT_URI = "https://auth.openai.com/deviceauth/callback";
const DEVICE_FLOW_TIMEOUT_MS = 15 * 60 * 1000;

/** Prefer callback-free authentication when xcsh is running in a remote terminal. */
export function shouldUseOpenAICodexDeviceFlow(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	isInteractive = Boolean(process.stdin.isTTY),
): boolean {
	if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return true;
	return platform === "linux" && isInteractive && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

export type OpenAICodexLoginMethod = "auto" | "browser" | "device";

export function resolveOpenAICodexLoginMethod(
	method: OpenAICodexLoginMethod = "auto",
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	isInteractive = Boolean(process.stdin.isTTY),
): Exclude<OpenAICodexLoginMethod, "auto"> {
	if (method !== "auto") return method;
	return shouldUseOpenAICodexDeviceFlow(env, platform, isInteractive) ? "device" : "browser";
}

/** Browser-first locally; device-code-first when a remote/headless terminal is detected. */
export function getOpenAICodexLoginMethods(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	isInteractive = Boolean(process.stdin.isTTY),
): readonly ["browser" | "device", "browser" | "device"] {
	return resolveOpenAICodexLoginMethod("auto", env, platform, isInteractive) === "device"
		? ["device", "browser"]
		: ["browser", "device"];
}

type JwtPayload = {
	[JWT_CLAIM_PATH]?: {
		chatgpt_account_id?: string;
	};
	[key: string]: unknown;
};

function decodeJwt(token: string): JwtPayload | null {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const payload = parts[1] ?? "";
		const decoded = Buffer.from(payload, "base64").toString("utf-8");
		return JSON.parse(decoded) as JwtPayload;
	} catch {
		return null;
	}
}

function getTokenProfile(accessToken: string): { accountId?: string } {
	const payload = decodeJwt(accessToken);
	const auth = payload?.[JWT_CLAIM_PATH];
	const accountId = auth?.chatgpt_account_id;
	return {
		accountId: typeof accountId === "string" && accountId.length > 0 ? accountId : undefined,
	};
}

interface PKCE {
	verifier: string;
	challenge: string;
}

function describeTokenEndpointValue(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (!isRecord(value)) return undefined;

	const code = describeTokenEndpointValue(value.code ?? value.error);
	const message = describeTokenEndpointValue(value.message ?? value.error_description ?? value.description);
	if (code && message && code !== message) return `${code}: ${message}`;
	return code ?? message;
}

function parseOAuthErrorCode(bodyText: string): string | undefined {
	try {
		const body: unknown = JSON.parse(bodyText);
		if (!isRecord(body)) return undefined;
		const value = body.error;
		return typeof value === "string" ? value.trim().toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

function redactTokenEndpointDetail(detail: string): string {
	return detail
		.replace(/(https?:\/\/[^\s?]+)\?[^\s)]+/gi, "$1?[REDACTED]")
		.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
		.replace(
			/\b(access_token|refresh_token|id_token|authorization_code|code_verifier|device_auth_id|user_code|code|token|state)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
			"$1$2[REDACTED]",
		)
		.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
		.slice(0, 500);
}

/** Format useful OAuth token endpoint failures without echoing credentials or callback query strings. */
export function formatOpenAICodexTokenEndpointError(status: number, bodyText: string): string {
	const trimmed = bodyText.trim();
	if (trimmed.length === 0) return `${status}`;

	let detail: string | undefined;
	try {
		const body: unknown = JSON.parse(trimmed);
		if (isRecord(body)) {
			const error = describeTokenEndpointValue(body.error);
			const description = describeTokenEndpointValue(body.error_description);
			const message = describeTokenEndpointValue(body.message);
			detail =
				error && description && error !== description
					? `${error}: ${description}`
					: (error ?? description ?? message);
		} else {
			detail = describeTokenEndpointValue(body);
		}
	} catch {
		detail = trimmed;
	}

	return detail ? `${status} ${redactTokenEndpointDetail(detail)}` : `${status}`;
}

/** Build the browser OAuth URL; exported for regression coverage. */
export function createOpenAICodexAuthorizationUrl(args: {
	state: string;
	redirectUri: string;
	challenge: string;
	originator?: string;
}): string {
	const searchParams = new URLSearchParams({
		response_type: "code",
		client_id: CLIENT_ID,
		redirect_uri: args.redirectUri,
		scope: SCOPE,
		code_challenge: args.challenge,
		code_challenge_method: "S256",
		state: args.state,
		id_token_add_organizations: "true",
		codex_cli_simplified_flow: "true",
		originator: args.originator?.trim() || "pi",
	});

	return `${AUTHORIZE_URL}?${searchParams.toString()}`;
}

class OpenAICodexOAuthFlow extends OAuthCallbackFlow {
	constructor(
		ctrl: OAuthController,
		private readonly pkce: PKCE,
		private readonly originator: string,
	) {
		super(ctrl, {
			preferredPort: CALLBACK_PORT,
			callbackPath: CALLBACK_PATH,
			fallbackPorts: [CALLBACK_FALLBACK_PORT],
			allowRandomPortFallback: false,
		} satisfies OAuthCallbackFlowOptions);
	}

	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string; instructions?: string }> {
		return {
			url: createOpenAICodexAuthorizationUrl({
				state,
				redirectUri,
				challenge: this.pkce.challenge,
				originator: this.originator,
			}),
			instructions: "A browser window should open. Complete login to finish.",
		};
	}

	async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
		return exchangeCodeForToken(code, this.pkce.verifier, redirectUri, this.ctrl.signal);
	}
}

async function exchangeCodeForToken(
	code: string,
	verifier: string,
	redirectUri: string,
	signal?: AbortSignal,
	fetchImpl: typeof fetch = fetch,
): Promise<OAuthCredentials> {
	signal?.throwIfAborted();
	const tokenResponse = await fetchImpl(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: CLIENT_ID,
			code,
			code_verifier: verifier,
			redirect_uri: redirectUri,
		}),
		signal: tokenRequestSignal(signal),
	});

	signal?.throwIfAborted();
	if (!tokenResponse.ok) {
		const bodyText = await tokenResponse.text();
		signal?.throwIfAborted();
		throw new Error(`Token exchange failed: ${formatOpenAICodexTokenEndpointError(tokenResponse.status, bodyText)}`);
	}

	const tokenData = (await tokenResponse.json()) as {
		access_token?: string;
		refresh_token?: string;
		expires_in?: number;
	};

	signal?.throwIfAborted();
	if (!tokenData.access_token || !tokenData.refresh_token || typeof tokenData.expires_in !== "number") {
		throw new Error("Token response missing required fields");
	}

	const { accountId } = getTokenProfile(tokenData.access_token);
	if (!accountId) {
		throw new Error("Failed to extract accountId from token");
	}

	return {
		access: tokenData.access_token,
		refresh: tokenData.refresh_token,
		expires: Date.now() + tokenData.expires_in * 1000,
		accountId,
	};
}

export type OpenAICodexLoginOptions = OAuthController & {
	/** Optional originator value. The default matches xcsh Codex request headers. */
	originator?: string;
	/** Automatic uses device authorization in SSH/headless terminals and browser PKCE locally. */
	method?: OpenAICodexLoginMethod;
};

export type OpenAICodexLoginDependencies = {
	deviceLogin?: (options: OAuthController) => Promise<OAuthCredentials>;
	browserLogin?: (options: OAuthController & { originator?: string }) => Promise<OAuthCredentials>;
};

export class OpenAICodexDeviceUnavailableError extends Error {
	constructor() {
		super(
			"Device-code login is not enabled for this ChatGPT account or workspace. Enable it in ChatGPT security or workspace settings, or continue with browser/manual redirect login.",
		);
		this.name = "OpenAICodexDeviceUnavailableError";
	}
}

function isDeviceAuthorizationUnavailable(error: unknown): boolean {
	return error instanceof OpenAICodexDeviceUnavailableError;
}

async function loginOpenAICodexBrowser(options: OAuthController & { originator?: string }): Promise<OAuthCredentials> {
	options.signal?.throwIfAborted();
	const pkce = await generatePKCE();
	options.signal?.throwIfAborted();
	const originator = options.originator?.trim() || "pi";
	const flow = new OpenAICodexOAuthFlow(options, pkce, originator);
	return flow.login();
}

export async function loginOpenAICodex(
	options: OpenAICodexLoginOptions,
	dependencies: OpenAICodexLoginDependencies = {},
): Promise<OAuthCredentials> {
	const browserLogin = dependencies.browserLogin ?? loginOpenAICodexBrowser;
	if (resolveOpenAICodexLoginMethod(options.method) !== "device") {
		return browserLogin(options);
	}

	try {
		return await (dependencies.deviceLogin ?? loginOpenAICodexDevice)(options);
	} catch (error) {
		options.signal?.throwIfAborted();
		if (!isDeviceAuthorizationUnavailable(error) || !options.onPrompt) throw error;
		const response = await options.onPrompt({
			message: "ChatGPT device authorization is unavailable. Continue with browser/manual redirect login? [Y/n]",
			placeholder: "Press Enter to continue, or type no to cancel",
			allowEmpty: true,
		});
		options.signal?.throwIfAborted();
		if (/^(?:n|no)$/i.test(response.trim())) throw new Error("ChatGPT login cancelled");
		options.onProgress?.("Continuing with browser/manual redirect authentication…");
		return browserLogin(options);
	}
}

export type OpenAICodexDeviceFlowDependencies = {
	fetch?: typeof fetch;
	sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
	now?: () => number;
};

/** Authenticate ChatGPT without opening a local callback listener. */
export async function loginOpenAICodexDevice(
	options: OAuthController,
	dependencies: OpenAICodexDeviceFlowDependencies = {},
): Promise<OAuthCredentials> {
	const fetchImpl = dependencies.fetch ?? fetch;
	const sleep = dependencies.sleep ?? abortableSleep;
	const now = dependencies.now ?? Date.now;
	if (options.signal?.aborted) throw new Error("Device authorization cancelled");
	options.onProgress?.("Requesting a ChatGPT device code…");

	const initResponse = await fetchImpl(DEVICE_USER_CODE_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ client_id: CLIENT_ID }),
		signal: tokenRequestSignal(options.signal),
	});
	options.signal?.throwIfAborted();
	if (!initResponse.ok) {
		if (initResponse.status === 404) {
			throw new OpenAICodexDeviceUnavailableError();
		}
		const bodyText = await initResponse.text();
		options.signal?.throwIfAborted();
		const detail = formatOpenAICodexTokenEndpointError(initResponse.status, bodyText);
		throw new Error(`Device authorization initiation failed: ${detail}`);
	}

	const initData = (await initResponse.json()) as {
		device_auth_id?: string;
		user_code?: string;
		interval?: string | number;
	};
	options.signal?.throwIfAborted();
	if (!initData.device_auth_id || !initData.user_code) {
		throw new Error("Device authorization response missing required fields");
	}

	const parsedInterval = Number.parseInt(String(initData.interval ?? "5"), 10);
	let pollIntervalMs = Math.max(1_000, (Number.isFinite(parsedInterval) ? parsedInterval : 5) * 1_000);
	const deadline = now() + DEVICE_FLOW_TIMEOUT_MS;
	options.onAuth?.({
		url: DEVICE_AUTH_URL,
		instructions: "Enter this one-time code in the browser. Never share it with anyone.",
		kind: "device",
		userCode: initData.user_code,
		expiresInSeconds: DEVICE_FLOW_TIMEOUT_MS / 1000,
	});
	if (options.onPrompt && options.waitForDeviceCodePrompt !== false) {
		await options.onPrompt({
			message: "Press Enter after opening the verification page, or type c to copy the one-time code.",
			placeholder: "Enter to continue; c to copy",
			allowEmpty: true,
			copyText: initData.user_code,
		});
	}
	options.signal?.throwIfAborted();
	options.onProgress?.("Waiting for approval in your browser…");

	while (now() < deadline) {
		options.signal?.throwIfAborted();
		const pollResponse = await fetchImpl(DEVICE_TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ device_auth_id: initData.device_auth_id, user_code: initData.user_code }),
			signal: tokenRequestSignal(options.signal),
		});

		options.signal?.throwIfAborted();
		if (!pollResponse.ok) {
			const bodyText = await pollResponse.text();
			options.signal?.throwIfAborted();
			const errorCode = parseOAuthErrorCode(bodyText);
			const detail = formatOpenAICodexTokenEndpointError(pollResponse.status, bodyText);
			if (errorCode === "authorization_declined" || errorCode === "access_denied") {
				throw new Error(`Device authorization denied: ${detail}`);
			}
			if (errorCode === "expired_token" || errorCode === "authorization_expired") {
				throw new Error(`Device authorization expired: ${detail}`);
			}
			if (errorCode === "slow_down") {
				pollIntervalMs += 5_000;
				await sleep(pollIntervalMs, options.signal);
				continue;
			}
			if (errorCode === "authorization_pending" || pollResponse.status === 403 || pollResponse.status === 404) {
				await sleep(pollIntervalMs, options.signal);
				continue;
			}
			throw new Error(`Device token polling failed: ${detail}`);
		}

		const pollData = (await pollResponse.json()) as {
			authorization_code?: string;
			code_verifier?: string;
		};
		options.signal?.throwIfAborted();
		if (!pollData.authorization_code || !pollData.code_verifier) {
			throw new Error("Device token response missing authorization code or verifier");
		}
		options.onProgress?.("Completing ChatGPT authentication…");
		return exchangeCodeForToken(
			pollData.authorization_code,
			pollData.code_verifier,
			DEVICE_REDIRECT_URI,
			options.signal,
			fetchImpl,
		);
	}

	throw new Error("Device authorization expired after 15 minutes");
}

export async function refreshOpenAICodexToken(refreshToken: string, signal: AbortSignal): Promise<OAuthCredentials> {
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: CLIENT_ID,
		}),
		signal: tokenRequestSignal(signal),
	});

	if (!response.ok) {
		const bodyText = await response.text();
		throw new Error(
			`OpenAI Codex token refresh failed: ${formatOpenAICodexTokenEndpointError(response.status, bodyText)}`,
		);
	}

	const tokenData = (await response.json()) as {
		access_token?: string;
		refresh_token?: string;
		expires_in?: number;
	};

	if (!tokenData.access_token || typeof tokenData.expires_in !== "number") {
		throw new Error("Token response missing required fields");
	}

	const { accountId } = getTokenProfile(tokenData.access_token);
	return {
		access: tokenData.access_token,
		refresh: tokenData.refresh_token || refreshToken,
		expires: Date.now() + tokenData.expires_in * 1000,
		accountId,
	};
}
