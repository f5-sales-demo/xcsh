import { randomUUID } from "node:crypto";

export interface XCSHContextData {
	kind?: "connection";
	delegatedAccess?: true;
	id?: string;
	name: string;
	apiUrl: string;
	apiToken: string;
	defaultNamespace?: string;
	env?: Record<string, string>;
	sensitiveKeys?: string[];
	knowledgeSources?: KnowledgeSource[];
	includeSkills?: string[];
	excludeSkills?: string[];
	version?: number;
	metadata?: {
		createdAt?: string;
		expiresAt?: string;
		lastRotatedAt?: string;
		rotateAfterDays?: number;
	};
}

export interface KnowledgeSource {
	url: string;
	label?: string;
	type?: "llms-txt" | "skill-dir" | "docs-site";
}

export const SAVED_CONNECTION_VERSION = 4;

export interface SavedXcConnection
	extends Omit<XCSHContextData, "name" | "defaultNamespace" | "id" | "kind" | "version"> {
	$schema?: string;
	kind: "connection";
	version: typeof SAVED_CONNECTION_VERSION;
	id: string;
}

export function newContextId(): string {
	return randomUUID();
}

export function isContextId(value: unknown): value is string {
	return (
		typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
	);
}

/**
 * Normalize an API URL to its origin (`https://host[:port]`) — the canonical
 * stored form for a context endpoint, shared verbatim by the xcsh shell and the
 * VS Code extension.
 *
 * The stored value must be the bare origin only: no path, query, fragment, or
 * trailing slash. Callers append `/api/...` themselves, so the endpoint stays a
 * single consistent value. This also defuses the protocol-relative host
 * collapse: the shared resource library joins URLs by raw concatenation
 * (`${apiUrl}${path}`), and a leftover path or trailing slash would produce a
 * `//` that `new URL()` parses as an authority — collapsing the host to a bare
 * label and breaking TLS altname verification.
 */
export function normalizeApiUrl(apiUrl: string): string {
	if (typeof apiUrl !== "string") return apiUrl;
	const trimmed = apiUrl.trim();
	try {
		return new URL(trimmed).origin;
	} catch {
		// Not a parseable absolute URL (input validation should prevent this);
		// fall back to stripping trailing slashes so we never worsen a bad value.
		return trimmed.replace(/\/+$/, "");
	}
}
