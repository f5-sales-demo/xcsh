import { type IncomingHttpHeaders, request } from "node:http";
import { finished } from "node:stream/promises";
import parser, { type Token } from "stream-json/parser.js";
import { atiSurveyResponseBytes } from "./ati-survey";
import { type ConsoleProxy, consoleBoundaryHeader } from "./proxy";
import { consolePageLink, SESSION_COOKIE, surveyConsoleRequest } from "./routes";
import { digest, retryAfterMs, type SurveyCatalog, type SurveyResult } from "./survey-queue";
import { SurveySessionExpired } from "./survey-session";

type Document = { status: number; headers: IncomingHttpHeaders; body?: Buffer };
type Reference = { template: string; scoped: boolean; catalogued: boolean };
type ReferenceScope = {
	source: URL;
	prefix: string;
	catalog: SurveyCatalog;
};
export const surveyResponseLimit = 6 * 1024 * 1024;
const referencePrefixes = ["http://", "https://", "/web/", "/managed_tenant/"];
const maxReferenceBytes = 16 * 1024;
const maxReferences = 4096;
const fileExtension = /\.(?:css|html|ico|jpe?g|m?js|json|map|pdf|png|svg|webp|woff2?)$/i;

function readDocument(proxy: ConsoleProxy, path: string, signal: AbortSignal): Promise<Document | undefined> {
	const loopback = new URL(proxy.origin);
	return new Promise(resolve => {
		const req = request(
			{
				hostname: "127.0.0.1",
				port: loopback.port,
				path,
				method: "GET",
				signal,
				headers: {
					host: loopback.host,
					cookie: `${SESSION_COOKIE}=${proxy.cookie}`,
					accept: "text/html, application/json",
				},
			},
			response => {
				const chunks: Buffer[] = [];
				let length = 0;
				response.on("data", (chunk: Buffer) => {
					length += chunk.length;
					if (length <= surveyResponseLimit) chunks.push(chunk);
				});
				response.on("end", () =>
					resolve({
						status: response.statusCode ?? 502,
						headers: response.headers,
						body: length <= surveyResponseLimit ? Buffer.concat(chunks) : undefined,
					}),
				);
				response.on("error", () => resolve(undefined));
			},
		);
		req.setTimeout(20_000, () => req.destroy());
		req.on("error", () => resolve(undefined));
		req.end();
	});
}

export function isSurveyJson(contentType: string): boolean {
	return /^application\/(?:[\w.-]+\+)?json$/.test(contentType);
}

export function inspectSurveyJson(source: URL) {
	const tokens = parser.asStream({
		packValues: false,
		streamKeys: false,
		streamStrings: true,
		streamNumbers: true,
	});
	const complete = finished(tokens, { cleanup: true }).then(
		() => true,
		() => false,
	);
	const references = new Set<string>();
	let seen = false;
	let limited = false;
	let value: string | undefined;
	let bytes = 0;
	tokens.on("data", (token: Token) => {
		seen = true;
		if (token.name === "startString") value = "";
		if (token.name === "stringChunk" && value !== undefined) {
			const candidate = value + token.value;
			value = candidate;
			if (!referencePrefixes.some(prefix => candidate.startsWith(prefix) || prefix.startsWith(candidate))) {
				value = undefined;
			} else if (Buffer.byteLength(value) > maxReferenceBytes) {
				limited = true;
				value = undefined;
			}
		}
		if (token.name === "endString" && value) {
			const candidate = value;
			const url =
				referencePrefixes.some(prefix => candidate.startsWith(prefix)) && URL.canParse(candidate, source.href)
					? new URL(candidate, source)
					: undefined;
			if (url?.origin === source.origin && !url.username && !url.password && !references.has(value)) {
				bytes += Buffer.byteLength(value);
				if (bytes > surveyResponseLimit || references.size >= maxReferences) limited = true;
				else references.add(value);
			}
			value = undefined;
		}
	});
	return {
		write(chunk: Uint8Array): Promise<void> {
			if (tokens.destroyed) return Promise.resolve();
			return new Promise(resolve => tokens.write(chunk, () => resolve()));
		},
		async finish() {
			if (!tokens.destroyed) tokens.end();
			if (!(await complete) || !seen) return { gap: "parse-failed" as const };
			if (limited) return { gap: "truncated" as const };
			return { jsonReferences: [...references] };
		},
		close() {
			tokens.destroy();
		},
	};
}

// The ATI API wraps the report JSON in a byte string. Discover links in the
// report itself and require a successful downstream response before counting it.
export async function inspectAtiSurveyJson(source: URL, contents: Uint8Array) {
	const bytes = atiSurveyResponseBytes(contents);
	if (!bytes) return { gap: "parse-failed" as const };
	const json = inspectSurveyJson(source);
	try {
		await json.write(bytes);
		return await json.finish();
	} finally {
		json.close();
	}
}

export async function collectConsoleResponseReferences(
	contents: string,
	contentType: string,
	{ source, prefix, catalog }: ReferenceScope,
	location?: string,
	jsonReferences?: readonly string[],
) {
	const found = new Map<string, Reference>();
	const jobs = new Map<string, { template: string; path: string }>();
	const references = new Set(jsonReferences);
	let base = source;
	if (location) references.add(location);
	if (contentType === "text/html" && contents) {
		const rewriter = new HTMLRewriter();
		rewriter.on("base[href]", {
			element(el) {
				const raw = el.getAttribute("href");
				if (raw && URL.canParse(raw, source.href)) base = new URL(raw, source);
			},
		});
		for (const selector of ["a[href]", "area[href]", 'link[rel="canonical"][href]']) {
			rewriter.on(selector, {
				element(el) {
					const raw = el.getAttribute("href");
					if (raw) references.add(raw);
				},
			});
		}
		await rewriter.transform(new Response(contents)).arrayBuffer();
	}
	if (isSurveyJson(contentType) && contents) {
		const pending: unknown[] = [JSON.parse(contents)];
		while (pending.length) {
			const value = pending.pop();
			if (typeof value === "string") {
				if (referencePrefixes.some(prefix => value.startsWith(prefix))) references.add(value);
			} else if (value && typeof value === "object") {
				for (const child of Object.values(value)) pending.push(child);
			}
		}
	}
	for (const reference of references) {
		if (reference.startsWith("#") || !URL.canParse(reference, (reference === location ? source : base).href))
			continue;
		const url = new URL(reference, reference === location ? source : base);
		if (url.origin !== source.origin || url.username || url.password) continue;
		const scoped = consolePageLink(url.href, source.origin, prefix, "survey");
		const path = scoped ? url.pathname.slice(prefix.length) : url.pathname;
		if (!path.startsWith("/web/")) continue;
		const template = catalog.normalize(path);
		const catalogued = catalog.routes.has(template);
		if (!catalogued && fileExtension.test(path)) continue;
		found.set(JSON.stringify([template, Boolean(scoped)]), { template, scoped: Boolean(scoped), catalogued });
		if (scoped) jobs.set(template, { template, path });
	}
	return { references: [...found.values()], discovered: [...jobs.values()] };
}

export async function visitSurveyResponse({
	proxy,
	path,
	prefix,
	upstream,
	catalog,
	signal,
}: {
	proxy: ConsoleProxy;
	path: string;
	prefix: string;
	upstream: string;
	catalog: SurveyCatalog;
	signal: AbortSignal;
}) {
	const target = prefix + path;
	const finish = (
		result: SurveyResult,
		response?: { status: number; contentType: string; boundary?: string | string[] },
		bodyDigest?: string,
	) => ({
		result,
		response,
		bodyDigest,
		references: [] as Reference[],
		discovered: [] as { template: string; path: string }[],
	});
	if (surveyConsoleRequest("GET", target, prefix, true)?.kind !== "page") return finish({ outcome: "policy-blocked" });
	const document = await readDocument(proxy, target, signal);
	signal.throwIfAborted();
	const boundary = document?.headers[consoleBoundaryHeader];
	if (boundary === "session-expired" || (!document && Date.now() >= proxy.expires * 1000))
		throw new SurveySessionExpired();
	if (!document) return finish({ outcome: "inconclusive" });
	const { status } = document;
	const contentType = (document.headers["content-type"] ?? "").split(";", 1)[0]!.toLowerCase();
	const response = { status, contentType, boundary };
	if (boundary === "scope-refused") return finish({ outcome: "policy-blocked" }, response);
	if (status === 429) {
		return finish(
			{ outcome: "rate-limited", retryAfterMs: retryAfterMs(document.headers["retry-after"], 0) },
			response,
		);
	}
	if (status === 401 || status === 403) return finish({ outcome: "access-denied" }, response);
	if (status === 404 || status === 410) return finish({ outcome: "unavailable" }, response);
	if (status >= 400 || document.body === undefined) return finish({ outcome: "inconclusive" }, response);
	try {
		const evidence = await collectConsoleResponseReferences(
			document.body.toString("utf8"),
			contentType,
			{ source: new URL(target, upstream), prefix, catalog },
			document.headers.location,
		);
		const landing = document.headers.location ? evidence.discovered[0]?.template : undefined;
		return {
			...finish(
				landing ? { outcome: "redirect", landing } : { outcome: "response-inspected" },
				response,
				digest(document.body),
			),
			...evidence,
		};
	} catch {
		return finish({ outcome: "inconclusive" }, response);
	}
}
