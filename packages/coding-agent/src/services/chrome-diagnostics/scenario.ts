import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { safeUrl } from "./evidence";

const countMetrics = [
	"documentStatus",
	"redirectCount",
	"requestCount",
	"failedRequests",
	"cacheHits",
	"durationMs",
	"consoleErrors",
	"browserIssues",
	"scriptCount",
	"domCount",
	"axCount",
	"localStorageCount",
	"sessionStorageCount",
	"cacheStorageCount",
] as const;
const flagMetrics = ["securityHeader", "scriptPresent", "csd"] as const;
const textMetrics = ["finalPath", "tlsProtocol"] as const;
const metrics = [...countMetrics, ...flagMetrics, ...textMetrics] as const;

function literals<const T extends readonly string[]>(choices: T) {
	return Type.Union(choices.map(choice => Type.Literal(choice as T[number])));
}

const key = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$" });
const string = Type.String({ minLength: 1, maxLength: 512 });
const path = Type.String({ minLength: 1, maxLength: 512 });
const checkSchema = Type.Object(
	{
		id: key,
		metric: literals(metrics),
		target: Type.Optional(string),
		required: Type.Boolean(),
		expect: Type.Union([
			Type.Object(
				{ equals: Type.Union([Type.Boolean(), Type.Integer({ minimum: 0 }), string]) },
				{ additionalProperties: false },
			),
			Type.Object({ atMost: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
			Type.Object({ baseline: Type.Literal("same") }, { additionalProperties: false }),
		]),
	},
	{ additionalProperties: false },
);

const schema = Type.Object(
	{
		version: Type.Literal(1),
		phase: literals(["baseline", "candidate", "restoration"]),
		origin: string,
		paths: Type.Array(
			Type.Object(
				{
					path,
					checks: Type.Array(checkSchema, { minItems: 1, maxItems: 64 }),
				},
				{ additionalProperties: false },
			),
			{ minItems: 1, maxItems: 8 },
		),
		baseline: Type.Optional(string),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 60_000 })),
		settleMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000 })),
		exportHar: Type.Optional(Type.Boolean()),
		xc: Type.Optional(Type.Object({ context: key, namespace: key }, { additionalProperties: false })),
	},
	{ additionalProperties: false },
);

export type DeploymentScenario = Static<typeof schema>;
export type DeploymentCheck = Static<typeof checkSchema>;

export const domTags = ["main", "h1", "h2", "a", "button", "form", "input", "iframe", "script"] as const;
const securityHeaders = [
	"content-security-policy",
	"content-security-policy-report-only",
	"strict-transport-security",
	"x-content-type-options",
	"x-frame-options",
	"referrer-policy",
	"permissions-policy",
	"cross-origin-resource-policy",
	"cross-origin-opener-policy",
	"cross-origin-embedder-policy",
];

function scenarioPath(value: string, origin: string): boolean {
	if (!value.startsWith("/") || value.startsWith("//") || /[\s\\?#]/u.test(value)) return false;
	const absolute = origin + value;
	return safeUrl(absolute) === absolute && new URL(absolute).pathname === value;
}

export function parseDeploymentScenario(input: unknown): DeploymentScenario {
	if (!Value.Check(schema, input)) throw new Error("Invalid Chrome deployment scenario schema.");
	const origin = URL.canParse(input.origin) ? new URL(input.origin) : undefined;
	if (
		!origin ||
		input.origin !== origin.origin ||
		(origin.protocol !== "https:" && !(origin.protocol === "http:" && origin.hostname === "127.0.0.1"))
	)
		throw new Error("Choose one canonical HTTPS origin or an HTTP fixture on 127.0.0.1.");

	const ids = new Set<string>();
	const paths = new Set<string>();
	for (const entry of input.paths) {
		if (paths.has(entry.path) || !scenarioPath(entry.path, origin.origin))
			throw new Error("Choose unique, canonical same-origin paths without queries or fragments.");
		paths.add(entry.path);
		for (const check of entry.checks) {
			if (ids.has(check.id)) throw new Error("Chrome deployment check IDs must be unique.");
			ids.add(check.id);
			const { target, metric, expect } = check;
			switch (metric) {
				case "securityHeader":
					if (!target || !securityHeaders.includes(target)) throw new Error("Choose a supported security header.");
					break;
				case "scriptPresent":
					if (!target || !scenarioPath(target, origin.origin))
						throw new Error("Choose a canonical same-origin script path.");
					break;
				case "domCount":
					if (!target || !(domTags as readonly string[]).includes(target))
						throw new Error("Choose a supported DOM tag.");
					break;
				case "axCount":
					if (!target || !/^[a-zA-Z][a-zA-Z0-9 ]{0,44}$/.test(target))
						throw new Error("Choose an accessibility role.");
					break;
				default:
					if (target !== undefined) throw new Error("This Chrome deployment metric accepts no target.");
			}
			if ("atMost" in expect && !(countMetrics as readonly string[]).includes(metric))
				throw new Error("Only numerical observations support atMost.");
			if ("equals" in expect) {
				const value = expect.equals;
				if (
					((countMetrics as readonly string[]).includes(metric) && typeof value !== "number") ||
					((flagMetrics as readonly string[]).includes(metric) && typeof value !== "boolean") ||
					(metric === "finalPath" && !(typeof value === "string" && scenarioPath(value, origin.origin))) ||
					(metric === "tlsProtocol" && !(typeof value === "string" && /^TLS [0-9]+\.[0-9]+$/.test(value))) ||
					(metric === "csd" && value !== true)
				)
					throw new Error("The expected value does not match the Chrome deployment metric.");
			}
			if (metric === "csd" && (!input.xc || origin.protocol !== "https:" || !("equals" in expect)))
				throw new Error(
					"Client-Side Defense requires an HTTPS origin, an XC login profile and namespace, and equals true.",
				);
			if ("baseline" in expect && !input.baseline && input.phase !== "baseline")
				throw new Error("This Chrome deployment check requires a baseline report.");
		}
	}
	return input;
}

export function checkFingerprint(origin: string, path: string, check: DeploymentCheck, scenario: DeploymentScenario) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				origin,
				path,
				check.metric,
				check.target,
				scenario.settleMs ?? 250,
				check.metric === "csd" ? scenario.xc : undefined,
			]),
		)
		.digest("hex");
}

export async function readDeploymentJson(filename: string, signal: AbortSignal): Promise<unknown> {
	const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		const { size } = info;
		if (size > 2 * 1024 * 1024 || !info.isFile())
			throw new Error("Chrome deployment input must be a regular JSON file up to 2 MiB.");
		const bytes = Buffer.alloc(size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			signal.throwIfAborted();
			const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== size) throw new Error("Chrome deployment input changed while reading.");
		try {
			return JSON.parse(bytes.subarray(0, offset).toString("utf8"));
		} catch {
			throw new Error("Invalid Chrome deployment JSON.");
		}
	} finally {
		await file.close();
	}
}
