import { randomUUID } from "node:crypto";
import type { CDPEvents } from "puppeteer-core";

export const requestLimit = 1000;
const eventLimit = 100;
const unknown = -1;
const methods = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/;
const control = /[\p{Cc}\p{Cf}]/gu;

export function safeUrl(value: string): string | undefined {
	if (value.length > 8192 || !URL.canParse(value)) return;
	const url = new URL(value);
	if (url.protocol !== "http:" && url.protocol !== "https:") return;
	const path = url.pathname
		.split("/")
		.map(part =>
			/^[a-zA-Z0-9._~-]{0,80}$/.test(part) && !/[a-f0-9]{16,}|[a-z0-9_-]{32,}|^\d{7,}$/i.test(part)
				? part
				: "[redacted]",
		)
		.join("/");
	return (url.origin + path).slice(0, 768);
}

export type SafeHeader = { name: string; value: string };

const headerValues: Record<string, RegExp> = {
	"cache-control":
		/^(?:(?:no-cache|no-store|must-revalidate|proxy-revalidate|immutable|public|private|no-transform|(?:max-age|s-maxage|stale-while-revalidate|stale-if-error)=\d+)(?:\s*,\s*|$))+$/i,
	"content-type":
		/^(?:text\/(?:html|css|plain|javascript)|application\/(?:javascript|json|xml|wasm|octet-stream)|image\/(?:png|jpeg|webp|svg\+xml|gif)|font\/woff2?)(?:;\s*charset=(?:utf-8|us-ascii))?$/i,
	"content-encoding": /^(gzip|br|deflate|zstd|identity)$/i,
	"content-length": /^\d{1,12}$/,
	"x-content-type-options": /^nosniff$/i,
	"x-frame-options": /^(deny|sameorigin)$/i,
	"referrer-policy":
		/^(no-referrer|no-referrer-when-downgrade|origin|origin-when-cross-origin|same-origin|strict-origin|strict-origin-when-cross-origin|unsafe-url)$/i,
	"strict-transport-security": /^max-age=\d+(?:;\s*(?:includesubdomains|preload))*;?$/i,
};
const presenceHeaders = new Set([
	"content-security-policy",
	"content-security-policy-report-only",
	"permissions-policy",
	"access-control-allow-origin",
	"access-control-allow-credentials",
	"cross-origin-resource-policy",
	"cross-origin-opener-policy",
	"cross-origin-embedder-policy",
	"integrity",
]);

export function safeHeaders(input: Record<string, unknown>, fixture = false): SafeHeader[] {
	const result: SafeHeader[] = [];
	for (const [key, value] of Object.entries(input)) {
		const name = key.toLowerCase();
		if (typeof value !== "string" || value.length > 512) continue;
		const pattern = Object.hasOwn(headerValues, name) ? headerValues[name] : undefined;
		if (pattern?.test(value) || (fixture && name === "x-xcsh-diagnostic" && value === "variant")) {
			result.push({ name, value: value.toLowerCase() });
		} else if (presenceHeaders.has(name)) {
			result.push({ name, value: "[present]" });
		}
	}
	return result.sort((a, b) => a.name.localeCompare(b.name));
}

const finite = (value: number | undefined) => (typeof value === "number" && Number.isFinite(value) ? value : unknown);
const elapsed = (start: number, end: number) => Math.max(0, Math.round((end - start) * 1000));
const protocol = (value: string | undefined) =>
	value && /^(?:h2|h3|http\/\d(?:\.\d)?|quic)$/i.test(value) ? value : "";
const failure = (value: string) => (/^net::ERR_[A-Z0-9_]{1,80}$/.test(value) ? value : "Network failure");

export type CaptureState = "recording" | "complete" | "interrupted" | "truncated";

interface RequestEvidence {
	url: string;
	requestId?: string;
	origin: string;
	method: string;
	type: string;
	frame?: string;
	initiator: { type: string; url?: string; line?: number };
	startedAt: string;
	start: number;
	duration: number;
	requestHeaders: SafeHeader[];
	responseHeaders: SafeHeader[];
	status: number;
	protocol: string;
	transferSize: number;
	mime: string;
	cache?: boolean;
	serviceWorker?: boolean;
	finished?: boolean;
	failure?: string;
	blockedReason?: string;
	corsReason?: string;
	redirect?: string;
	timing?: { send: number; wait: number; receive: number; dns: number; connect: number; ssl: number };
	security?: { state: string; protocol?: string };
}

export type EventEvidence = {
	source: "console" | "exception" | "issue" | "worker";
	code: string;
	url?: string;
	line?: number;
	column?: number;
	frame?: string;
	request?: string;
};

export interface NetworkFilter {
	origin?: string;
	type?: string;
	method?: string;
	status?: number;
	failed?: boolean;
}

export class NetworkCapture {
	readonly id = randomUUID();
	startedAt = new Date().toISOString();
	endedAt?: string;
	state: CaptureState = "recording";
	readonly entries: RequestEvidence[] = [];
	readonly events: EventEvidence[] = [];
	readonly omissions = new Set<string>();
	verificationScope?: { outsideOrigin: number; restrictedMethod: number };
	#requests = new Map<string, RequestEvidence>();

	constructor(
		readonly origin: string,
		readonly browser: string,
		private readonly fixture = false,
	) {}

	request(event: CDPEvents["Network.requestWillBeSent"], include = true): void {
		if (this.state !== "recording") return;
		const url = safeUrl(event.request.url);
		const previous = this.#requests.get(event.requestId);
		if (previous && event.redirectResponse) {
			this.#response(previous, event.redirectResponse);
			previous.redirect = include ? url : undefined;
			previous.duration = elapsed(previous.start, event.timestamp);
			previous.finished = true;
			this.#requests.delete(event.requestId);
		}
		if (!url || !include) return;
		if (this.entries.length >= requestLimit) {
			this.omissions.add("Request limit reached");
			this.stop("truncated");
			return;
		}
		const frame = event.initiator.stack?.callFrames[0];
		const startedAt = previous
			? new Date(Date.parse(previous.startedAt) + elapsed(previous.start, event.timestamp)).toISOString()
			: new Date(event.wallTime * 1000).toISOString();
		const row: RequestEvidence = {
			url,
			requestId: event.requestId,
			origin: new URL(url).origin,
			type: event.type ?? "Other",
			frame: event.frameId,
			initiator: {
				type: event.initiator.type,
				url: safeUrl(frame?.url ?? event.initiator.url ?? ""),
				line: frame?.lineNumber,
			},
			method: methods.test(event.request.method) ? event.request.method : "OTHER",
			startedAt,
			start: event.timestamp,
			duration: unknown,
			requestHeaders: safeHeaders(event.request.headers, this.fixture),
			responseHeaders: [],
			status: 0,
			protocol: "",
			transferSize: unknown,
			mime: "",
		};
		this.entries.push(row);
		this.#requests.set(event.requestId, row);
	}

	#response(row: RequestEvidence, response: CDPEvents["Network.responseReceived"]["response"]): void {
		row.status = response.status;
		row.protocol = protocol(response.protocol);
		row.responseHeaders = safeHeaders(response.headers, this.fixture);
		row.mime = row.responseHeaders.find(header => header.name === "content-type")?.value.split(";")[0] ?? "";
		row.cache ||= response.fromDiskCache || response.fromPrefetchCache;
		row.serviceWorker = response.fromServiceWorker;
		row.transferSize = finite(response.encodedDataLength);
		if (response.securityState) {
			const tls = response.securityDetails?.protocol;
			row.security = {
				state: response.securityState,
				protocol: tls && /^(?:TLS|QUIC)[ .0-9v]*$/.test(tls) ? tls : undefined,
			};
		}
		const t = response.timing;
		if (t) {
			const span = (start: number, end: number) => (start < 0 || end < start ? unknown : Math.round(end - start));
			row.timing = {
				send: span(t.sendStart, t.sendEnd),
				wait: span(t.sendEnd, t.receiveHeadersEnd),
				receive: unknown,
				dns: span(t.dnsStart, t.dnsEnd),
				connect: span(t.connectStart, t.connectEnd),
				ssl: span(t.sslStart, t.sslEnd),
			};
		}
	}

	response(event: CDPEvents["Network.responseReceived"]): void {
		const row = this.#requests.get(event.requestId);
		if (row) {
			row.type = event.type;
			this.#response(row, event.response);
		}
	}

	cache(requestId: string): void {
		const row = this.#requests.get(requestId);
		if (row) row.cache = true;
	}

	finish(event: CDPEvents["Network.loadingFinished"]): void {
		const row = this.#requests.get(event.requestId);
		if (!row) return;
		this.#requests.delete(event.requestId);
		row.finished = true;
		row.duration = elapsed(row.start, event.timestamp);
		row.transferSize = finite(event.encodedDataLength);
	}

	fail(event: CDPEvents["Network.loadingFailed"]): void {
		const row = this.#requests.get(event.requestId);
		if (!row) return;
		this.#requests.delete(event.requestId);
		row.finished = true;
		row.duration = elapsed(row.start, event.timestamp);
		row.failure = failure(event.errorText);
		row.blockedReason = event.blockedReason;
		row.corsReason = event.corsErrorStatus?.corsError;
	}

	event(value: EventEvidence): void {
		if (this.state !== "recording") return;
		if (this.events.length === eventLimit) {
			this.omissions.add("Console and browser issue limit reached");
			return;
		}
		this.events.push(value);
	}

	stop(state: Exclude<CaptureState, "recording">): void {
		if (this.state !== "recording") return;
		if (this.#requests.size) this.omissions.add("Some requests did not finish during capture");
		this.#requests.clear();
		this.state = state;
		this.endedAt = new Date().toISOString();
	}

	summary() {
		return {
			captureId: this.id,
			effectiveOrigin: this.origin,
			state: this.state,
			startedAt: this.startedAt,
			endedAt: this.endedAt,
			requests: this.entries.length,
			events: this.events.length,
			omissions: [...this.omissions],
			scope: this.verificationScope,
		};
	}

	inspect(filter: NetworkFilter = {}) {
		const selected = this.entries.filter(
			row =>
				(!filter.origin || row.origin === filter.origin) &&
				(!filter.type || row.type.toLowerCase() === filter.type.toLowerCase()) &&
				(!filter.method || row.method === filter.method.toUpperCase()) &&
				(filter.status === undefined || row.status === filter.status) &&
				(filter.failed === undefined || Boolean(row.failure) === filter.failed),
		);
		return {
			matchingRequests: selected.length,
			requests: selected.slice(0, 30).map(({ start: _start, ...row }) => row),
		};
	}
}

export const harRedactions = [
	"URL credentials, query strings, fragments, and opaque path segments",
	"Cookies, authorization headers, and other headers outside the allowlist",
	"Request and response bodies, free-form browser messages, and form values",
];

export function captureHar(capture: NetworkCapture) {
	return {
		log: {
			version: "1.2",
			creator: { name: "xcsh Chrome Diagnostics", version: "1" },
			browser: { name: "Chrome", version: capture.browser.replace(control, "").slice(0, 64) },
			entries: capture.entries.map(row => ({
				startedDateTime: row.startedAt,
				time: Math.max(row.duration, 0),
				request: {
					method: row.method,
					url: row.url,
					httpVersion: row.protocol,
					cookies: [],
					headers: row.requestHeaders,
					queryString: [],
					headersSize: unknown,
					bodySize: unknown,
				},
				response: {
					status: row.status,
					statusText: "",
					httpVersion: row.protocol,
					cookies: [],
					headers: row.responseHeaders,
					content: { size: 0, mimeType: row.mime || "application/octet-stream" },
					redirectURL: row.redirect ?? "",
					headersSize: unknown,
					bodySize: unknown,
				},
				cache: {},
				timings: { send: unknown, wait: unknown, receive: unknown, ...row.timing },
				_transferSize: row.transferSize,
				_requestId: row.requestId,
				_resourceType: row.type.toLowerCase(),
				_initiator: row.initiator,
				_frameId: row.frame,
				_fromCache: row.cache,
				_fromServiceWorker: row.serviceWorker,
				_failure: row.failure,
				_blockedReason: row.blockedReason,
				_corsReason: row.corsReason,
				_security: row.security,
				_incomplete: !row.finished,
			})),
			_capture: capture.summary(),
			_events: capture.events,
			_redactions: harRedactions,
		},
	};
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function importHeaders(raw: unknown): SafeHeader[] {
	if (!Array.isArray(raw)) return [];
	const headers = Object.create(null) as Record<string, unknown>;
	for (const item of raw.slice(0, 100)) {
		const header = object(item);
		if (typeof header?.name === "string") headers[header.name] = header.value;
	}
	return safeHeaders(headers);
}

export function parseImportedHar(input: unknown, origin: string): NetworkCapture {
	const log = object(object(input)?.log);
	if (log?.version !== "1.2" || !Array.isArray(log.entries)) throw new Error("Choose a HAR 1.2 file.");
	const capture = new NetworkCapture(origin, "Imported HAR");
	capture.omissions.add(
		"Imported HAR. Browser target ownership, page scope, and interpretation of external requests are unverified.",
	);
	const types =
		/^(document|stylesheet|image|media|font|script|texttrack|xhr|fetch|prefetch|eventsource|websocket|manifest|ping|other)$/i;
	let start = Number.POSITIVE_INFINITY;
	let end = Number.NEGATIVE_INFINITY;
	for (const item of log.entries.slice(0, requestLimit)) {
		const entry = object(item);
		const request = object(entry?.request);
		const response = object(entry?.response);
		const url = typeof request?.url === "string" ? safeUrl(request.url) : undefined;
		const started = typeof entry?.startedDateTime === "string" ? Date.parse(entry.startedDateTime) : NaN;
		if (!url || !Number.isFinite(started) || !response) continue;
		const duration = typeof entry?.time === "number" ? Math.min(3_600_000, finite(entry.time)) : unknown;
		start = Math.min(start, started);
		end = Math.max(end, started + Math.max(duration, 0));
		const kind =
			typeof entry?._resourceType === "string" && types.test(entry._resourceType)
				? entry._resourceType.toLowerCase()
				: "other";
		const redirect =
			typeof response.redirectURL === "string" && response.redirectURL.length <= 8192
				? URL.canParse(response.redirectURL, url) && response.redirectURL
					? safeUrl(new URL(response.redirectURL, url).href)
					: undefined
				: undefined;
		const responseHeaders = importHeaders(response.headers);
		capture.entries.push({
			url,
			origin: new URL(url).origin,
			method: typeof request?.method === "string" && methods.test(request.method) ? request.method : "OTHER",
			type: kind[0]!.toUpperCase() + kind.slice(1),
			initiator: { type: "unknown" },
			start,
			startedAt: new Date(started).toISOString(),
			duration,
			requestHeaders: importHeaders(request?.headers),
			responseHeaders,
			status:
				typeof response.status === "number" &&
				Number.isInteger(response.status) &&
				response.status >= 100 &&
				response.status <= 599
					? response.status
					: 0,
			protocol: protocol(typeof response.httpVersion === "string" ? response.httpVersion : undefined),
			transferSize: typeof entry?._transferSize === "number" ? finite(entry._transferSize) : unknown,
			mime: responseHeaders.find(header => header.name === "content-type")?.value.split(";")[0] ?? "",
			failure: typeof entry?._failure === "string" ? failure(entry._failure) : undefined,
			finished: entry?._incomplete !== true,
			redirect,
		});
	}
	if (!capture.entries.some(row => row.origin === origin))
		throw new Error("The HAR has no HTTP requests for the selected origin.");
	capture.startedAt = new Date(start).toISOString();
	capture.stop(log.entries.length > requestLimit ? "truncated" : "complete");
	capture.endedAt = new Date(end).toISOString();
	return capture;
}
