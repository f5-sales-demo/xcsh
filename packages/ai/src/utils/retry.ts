type ErrorLike = {
	message?: string;
	name?: string;
	code?: string;
	status?: number;
	statusCode?: number;
	response?: { status?: number };
	cause?: unknown;
};

const TRANSIENT_MESSAGE_PATTERN =
	/anthropic stream envelope error:|litellm\.MidStreamFallbackError|network.?error|overloaded|rate.?limit|too many requests|service.?unavailable|server error|internal error|connection.?error|unable to connect|fetch failed|stream stall/i;

const VALIDATION_MESSAGE_PATTERN =
	/invalid|validation|bad request|unsupported|schema|missing required|not found|unauthorized|forbidden/i;

const BUN_SOCKET_CLOSE_MESSAGE =
	"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";

/** Recognize transport closures without interpreting arbitrary provider failure text as replay-safe. */
export function isTransportClosureError(error: unknown, depth = 0): boolean {
	if (!error || typeof error !== "object" || depth > 2) return false;
	const info = error as ErrorLike;
	const message = info.message ?? "";
	const status = extractHttpStatusFromError(error);
	if (
		info.name === "AbortError" ||
		/aborted|cancelled|canceled/i.test(message) ||
		VALIDATION_MESSAGE_PATTERN.test(message) ||
		(status !== undefined && status >= 400 && status < 500)
	)
		return false;
	return (
		message === BUN_SOCKET_CLOSE_MESSAGE ||
		info.code === "ECONNRESET" ||
		info.code === "ERR_STREAM_PREMATURE_CLOSE" ||
		/\b(?:ECONNRESET|ERR_STREAM_PREMATURE_CLOSE)\b/.test(message) ||
		isTransportClosureError(info.cause, depth + 1)
	);
}

/**
 * Identify errors that should be retried (timeouts, 5xx, 408, 429, transient network failures).
 */
export function isRetryableError(error: unknown): boolean {
	const info = error as ErrorLike | null;
	const message = info?.message ?? "";
	const name = info?.name ?? "";
	if (name === "AbortError" || /timeout|timed out|aborted/i.test(message)) return true;

	const status = extractHttpStatusFromError(error);
	if (status !== undefined) {
		if (status >= 500) return true;
		if (status === 408 || status === 429) return true;
		if (status >= 400 && status < 500) return false;
	}

	if (VALIDATION_MESSAGE_PATTERN.test(message)) return false;

	return isTransportClosureError(error) || TRANSIENT_MESSAGE_PATTERN.test(message);
}

export function extractHttpStatusFromError(error: unknown): number | undefined {
	return extractHttpStatusFromErrorInternal(error, 0);
}

function extractHttpStatusFromErrorInternal(error: unknown, depth: number): number | undefined {
	if (!error || typeof error !== "object" || depth > 2) return undefined;
	const info = error as ErrorLike;
	const rawStatus =
		info.status ??
		info.statusCode ??
		(info.response && typeof info.response === "object" ? info.response.status : undefined);

	let status: number | undefined;
	if (typeof rawStatus === "number" && Number.isFinite(rawStatus)) {
		status = rawStatus;
	} else if (typeof rawStatus === "string") {
		const parsed = Number(rawStatus);
		if (Number.isFinite(parsed)) {
			status = parsed;
		}
	}

	if (status !== undefined && status >= 100 && status <= 599) {
		return status;
	}

	if (info.message) {
		const extracted = extractStatusFromMessage(info.message);
		if (extracted !== undefined) return extracted;
	}

	if (info.cause) {
		return extractHttpStatusFromErrorInternal(info.cause, depth + 1);
	}

	return undefined;
}

function extractStatusFromMessage(message: string): number | undefined {
	const patterns = [
		/unexpected server response\s*:?\s*(\d{3})/i,
		/error\s*\((\d{3})\)/i,
		/status\s*[:=]?\s*(\d{3})/i,
		/\bhttp\s*(\d{3})\b/i,
		/\b(\d{3})\s*(?:status|error)\b/i,
	];

	for (const pattern of patterns) {
		const match = pattern.exec(message);
		if (!match) continue;
		const value = Number(match[1]);
		if (Number.isFinite(value) && value >= 100 && value <= 599) {
			return value;
		}
	}

	return undefined;
}
