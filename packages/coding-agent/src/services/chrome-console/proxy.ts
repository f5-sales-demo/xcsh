import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import {
	ACCESS_LOG_NAMESPACE,
	accessLogQueryPaths,
	consolePageLink,
	consoleRequest,
	SESSION_COOKIE,
	siteMapGraphPaths,
	surveyConsoleRequest,
} from "./routes";
import { inspectSurveyJson, isSurveyJson, surveyResponseLimit } from "./survey-response";

const MAX_BODY = 1024 * 1024;
const ttlSeconds = 60 * 60;
const isolatedPolicy =
	"connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'";
interface ProxyOptions {
	upstream: string;
	prefix: string;
	token: string;
	signal: AbortSignal;
	readOnly?: true;
	bootstrapReads?: true;
	siteMapNamespace?: string;
	accessLogReportReads?: true;
	fetch?: typeof globalThis.fetch;
}

export type ConsoleReadResponse = {
	status: number;
	contentType: string;
	gap?: "truncated" | "stream-failed" | "parse-failed";
	body?: Buffer;
	jsonReferences?: string[];
	location?: string;
};

type ResponseObserver = (source: URL, method: string) => ((response: ConsoleReadResponse) => void) | undefined;

export interface ConsoleProxy {
	origin: string;
	cookie: string;
	expires: number;
	observeResponses?(observer: ResponseObserver): () => void;
	close(): void;
}

function refuse(res: ServerResponse, status: number, message: string): void {
	res.writeHead(status, {
		"Content-Type": "text/plain; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	res.end(message);
}

async function readBody(req: IncomingMessage, signal: AbortSignal): Promise<Uint8Array | undefined> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		signal.throwIfAborted();
		size += chunk.length;
		if (size > MAX_BODY) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

const graphFieldTypes = {
	field_selector: "object",
	start_time: "string",
	end_time: "string",
	step: "string",
	group_by: "array",
	label_filter: "array",
	namespace: "string",
} as const;

function validSiteMapQuery(value: Record<string, unknown>, namespace: string): boolean {
	if (value.namespace !== undefined && value.namespace !== namespace) return false;
	for (const [key, field] of Object.entries(value)) {
		if (!Object.hasOwn(graphFieldTypes, key) || field === null) return false;
		const actual = Array.isArray(field) ? "array" : typeof field;
		if (actual !== graphFieldTypes[key as keyof typeof graphFieldTypes]) return false;
	}
	return Object.hasOwn(value, "field_selector");
}

function validAccessLogQuery(value: Record<string, unknown>): boolean {
	const { namespace, query, aggs, start_time: start, end_time: end } = value;
	if (
		Object.keys(value).length !== 5 ||
		namespace !== ACCESS_LOG_NAMESPACE ||
		typeof query !== "string" ||
		!aggs ||
		typeof aggs !== "object" ||
		Array.isArray(aggs) ||
		typeof start !== "string" ||
		typeof end !== "string"
	) {
		return false;
	}
	// The observed report requests an explicit one-hour window.
	const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
	return (
		timestamp.test(start) &&
		timestamp.test(end) &&
		Date.parse(end) - Date.parse(start) === 3_600_000 &&
		Date.parse(end) <= Date.now() + 120_000
	);
}

async function forward(
	req: IncomingMessage,
	res: ServerResponse,
	origin: string,
	cookie: string,
	expires: number,
	options: ProxyOptions,
	observer?: ResponseObserver,
): Promise<void> {
	if (options.signal.aborted || Date.now() >= expires * 1000)
		return refuse(res, 403, "Console session expired. Reopen with /chrome-console.");
	if (
		req.headers.host !== new URL(origin).host ||
		req.headers.cookie
			?.split(/;\s*/)
			.filter(value => value.startsWith(`${SESSION_COOKIE}=`))
			.join() !== `${SESSION_COOKIE}=${cookie}`
	) {
		return refuse(res, 403, "Console browser session required.");
	}
	const method = req.method ?? "";
	const safeMethod = method === "GET" || method === "HEAD";
	// The XC OpenAPI operations EvaluateAPIAccess and pbac.catalog.List
	// read permission and catalogue data. Bind their method and complete path.
	const target = req.url ?? "";
	const graphNamespace = options.siteMapNamespace;
	const graphRead =
		method === "POST" &&
		graphNamespace !== undefined &&
		siteMapGraphPaths(options.prefix, graphNamespace).includes(target);
	const accessLogRead =
		method === "POST" && options.accessLogReportReads && accessLogQueryPaths(options.prefix).includes(target);
	const bootstrapRead =
		options.readOnly &&
		options.bootstrapReads &&
		(graphRead ||
			accessLogRead ||
			(method === "POST" && target === `${options.prefix}/api/web/namespaces/system/evaluate-api-access`) ||
			(method === "PUT" && target === `${options.prefix}/api/web/namespaces/system/catalogs`));
	if (options.readOnly && !safeMethod && !bootstrapRead)
		return refuse(res, 405, "Console survey request method refused.");
	if (
		(req.headers.origin !== undefined && req.headers.origin !== origin) ||
		(!safeMethod && req.headers.origin !== origin) ||
		(req.headers["sec-fetch-site"] !== undefined && !["same-origin", "none"].includes(req.headers["sec-fetch-site"]))
	)
		return refuse(res, 403, "Console request origin refused.");
	const resolveRequest = options.readOnly && !bootstrapRead ? surveyConsoleRequest : consoleRequest;
	const request = resolveRequest(method, target, options.prefix, req.headers.accept?.includes("text/html") ?? false);
	if (!request || (bootstrapRead && request.kind !== "api"))
		return refuse(res, 403, "Outside the active Console context.");
	const disconnect = new AbortController();
	const signal = AbortSignal.any([options.signal, disconnect.signal, AbortSignal.timeout(30_000)]);
	res.on("close", () => {
		if (!res.writableFinished) disconnect.abort();
	});
	const headers = new Headers({ Authorization: `APIToken ${options.token}` });
	for (const header of ["accept", "if-match", "if-none-match"] as const) {
		if (req.headers[header]) headers.set(header, req.headers[header]);
	}
	let body: Uint8Array | undefined;
	if (!safeMethod) {
		if (Number(req.headers["content-length"]) > MAX_BODY)
			return refuse(res, 413, "Console API request exceeds the size limit.");
		const bytes = await readBody(req, signal);
		if (!bytes) return refuse(res, 413, "Console API request exceeds the size limit.");
		const type = req.headers["content-type"];
		if (options.readOnly && graphRead && !bytes.length)
			return refuse(res, 400, "Site Map graph reads require a JSON object.");
		if (options.readOnly && accessLogRead && !bytes.length)
			return refuse(res, 400, "Access Logs reads require a JSON query.");
		if (bootstrapRead && bytes.length) {
			if (type?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
				return refuse(res, 415, "Console startup reads require JSON.");
			try {
				const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
				if (!value || typeof value !== "object" || Array.isArray(value))
					return refuse(res, 400, "Console startup reads require a JSON object.");
				if (graphRead && !validSiteMapQuery(value as Record<string, unknown>, graphNamespace))
					return refuse(res, 400, "Site Map graph read does not match the selected namespace or query shape.");
				if (accessLogRead && !validAccessLogQuery(value as Record<string, unknown>))
					return refuse(
						res,
						400,
						"Access Logs read does not match the selected namespace or one-hour query shape.",
					);
			} catch {
				return refuse(res, 400, "Console startup reads require a JSON object.");
			}
		}
		if (bytes.length) {
			if (!type) return refuse(res, 415, "Console API request body requires a content type.");
			body = bytes;
			headers.set("Content-Type", type);
		}
	}
	signal.throwIfAborted();
	const url = new URL(options.upstream + request.path + request.query);
	// Bind the observation to the action that issued the browser request.
	const capture = observer?.(new URL(target, options.upstream), method);
	const upstream = await (options.fetch ?? fetch)(url.href, { method, headers, body, redirect: "manual", signal });
	try {
		signal.throwIfAborted();
		if ([401, 403].includes(upstream.status)) {
			return refuse(
				res,
				upstream.status,
				"XC refused this Console request. Check the active /context and its API token permissions.",
			);
		}
		if ([301, 302, 303, 307, 308].includes(upstream.status)) {
			const location = upstream.headers.get("location");
			const next = location && URL.canParse(location, url.href) ? new URL(location, url) : undefined;
			if (!safeMethod || !next || !consolePageLink(next.href, options.upstream, options.prefix, options.readOnly)) {
				return refuse(res, 502, "XC Console redirect outside the active context.");
			}
			res.writeHead(upstream.status, {
				Location: next.pathname + next.search + next.hash,
				"Cache-Control": "no-store",
			});
			capture?.({ status: upstream.status, contentType: "", location: next.pathname + next.search + next.hash });
			res.end();
			return;
		}
		const type = upstream.headers.get("content-type") ?? "application/octet-stream";
		if (request.kind !== "page" && /(?:html|svg)/i.test(type) && request.kind !== "asset") {
			return refuse(res, 502, "Unexpected Console API response.");
		}
		if (request.kind === "asset" && /^text\/html(?:;|$)/i.test(type)) {
			return refuse(res, 502, "Unexpected Console asset response.");
		}
		const policy = upstream.headers
			.get("content-security-policy")
			?.replace(/(?:^|;)\s*upgrade-insecure-requests\s*(?=;|$)/gi, "");
		res.setHeader("Content-Security-Policy", policy?.trim() ? [policy, isolatedPolicy] : isolatedPolicy);
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Content-Type", type);
		const retryAfter = upstream.headers.get("retry-after");
		if (options.readOnly && upstream.status === 429 && retryAfter) res.setHeader("Retry-After", retryAfter);
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		const etag = upstream.headers.get("etag");
		if (etag) res.setHeader("ETag", etag);
		res.statusCode = upstream.status;
		const contentType = type.split(";", 1)[0]!.trim().toLowerCase();
		if (!upstream.body) res.end();
		else if (capture && upstream.ok && (contentType === "text/html" || isSurveyJson(contentType))) {
			// Inspect the same decoded bytes Chrome receives. JSON needs only the
			// validated reference strings, while HTML keeps its bounded body capture.
			const json = isSurveyJson(contentType) ? inspectSurveyJson(url) : undefined;
			const chunks: Buffer[] = [];
			let size = 0;
			const tap = new TransformStream<Uint8Array, Uint8Array>({
				async transform(chunk, controller) {
					if (json) await json.write(chunk);
					else {
						size += chunk.byteLength;
						if (size <= surveyResponseLimit) chunks.push(Buffer.from(chunk));
						else chunks.length = 0;
					}
					controller.enqueue(chunk);
				},
			});
			try {
				await pipeline(upstream.body.pipeThrough(tap), res, { signal });
				const evidence = json
					? await json.finish()
					: size <= surveyResponseLimit
						? { body: Buffer.concat(chunks) }
						: { gap: "truncated" as const };
				capture({ status: upstream.status, contentType, ...evidence });
			} catch (error) {
				capture({ status: upstream.status, contentType, gap: "stream-failed" });
				throw error;
			} finally {
				json?.close();
			}
		} else await pipeline(upstream.body, res, { signal });
	} finally {
		if (!upstream.bodyUsed) await upstream.body?.cancel().catch(() => {});
	}
}

export async function startConsoleProxy(options: ProxyOptions): Promise<ConsoleProxy> {
	options.signal.throwIfAborted();
	const cookie = randomBytes(32).toString("base64url");
	const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
	let origin = "";
	let observer: ResponseObserver | undefined;
	const server = createServer(
		{ requestTimeout: 30_000, headersTimeout: 10_000, maxHeaderSize: 16_384 },
		(req, res) => {
			void forward(req, res, origin, cookie, expires, options, observer).catch(() => {
				if (res.destroyed) return;
				if (res.headersSent || options.signal.aborted) res.destroy();
				else refuse(res, 502, "XC Console request failed.");
			});
		},
	);
	const close = () => {
		clearTimeout(expiry);
		options.signal.removeEventListener("abort", close);
		server.close();
		server.closeAllConnections();
	};
	const expiry = setTimeout(close, ttlSeconds * 1000);
	expiry.unref();
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});
		options.signal.throwIfAborted();
		const bound = server.address();
		if (!bound || typeof bound === "string") throw new Error("Console loopback listener unavailable.");
		origin = `http://xcsh-${randomBytes(16).toString("hex")}.localhost:${bound.port}`;
		options.signal.addEventListener("abort", close, { once: true });
		return {
			origin,
			cookie,
			expires,
			close,
			...(options.readOnly && {
				observeResponses(listener: ResponseObserver) {
					if (observer) throw new Error("A Console response observer is already active.");
					observer = listener;
					return () => {
						if (observer === listener) observer = undefined;
					};
				},
			}),
		};
	} catch (error) {
		close();
		throw error;
	}
}
