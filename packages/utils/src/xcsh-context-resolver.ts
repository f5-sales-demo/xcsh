import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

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

export interface ContextOverrides {
	unsetEnv?: string[];
	env?: Record<string, string>;
	sensitiveKeys?: string[];
	knowledgeSources?: KnowledgeSource[];
	includeSkills?: string[];
	excludeSkills?: string[];
}

export interface PointerContext {
	id: string;
	profileId: string;
	overrides?: ContextOverrides;
}

export type ContextSource = "env" | "local" | "global";

export interface ResolvedContext {
	context: XCSHContextData;
	source: ContextSource;
	sourcePath: string;
	/** For a project pointer, the saved context supplying its credentials. */
	credentialPath?: string;
	/** The ID of the credential record, even when selected through a project link. */
	profileId?: string;
}

/**
 * Host-supplied path helpers. xcsh injects the `dirs.ts` family; the VS Code
 * extension injects its `contextPaths.ts` family. Keeping the resolver free of a
 * direct `dirs.ts` import keeps this module runtime-agnostic (no Bun globals, no
 * JSON imports) so it bundles cleanly into the VS Code extension via webpack.
 */
export interface ContextPathProvider {
	getContextsDir(): string;
	getActiveContextPath(): string;
	getContextPath(name: string): string;
	getLocalContextsDir(cwd: string): string;
	getLocalActiveContextPath(cwd: string): string;
	getLocalContextPath(name: string, cwd: string): string;
}

export type GitTracker = (filePath: string) => Promise<boolean>;

export interface ResolverDeps {
	paths: ContextPathProvider;
	/** Optional override; defaults to a `node:child_process` implementation that runs under both Bun and Node. */
	gitTracker?: GitTracker;
}

export function isPointerContext(data: unknown): data is PointerContext {
	if (data === null || data === undefined || typeof data !== "object") return false;
	const obj = data as Record<string, unknown>;
	const overrides = obj.overrides;
	return (
		isContextId(obj.id) &&
		isContextId(obj.profileId) &&
		!("apiUrl" in obj) &&
		obj.version === undefined &&
		(overrides === undefined ||
			(typeof overrides === "object" &&
				overrides !== null &&
				!Array.isArray(overrides) &&
				!("defaultNamespace" in overrides)))
	);
}

export function isInlineContext(data: unknown): boolean {
	if (data === null || data === undefined || typeof data !== "object") return false;
	const obj = data as Record<string, unknown>;
	return typeof obj.apiUrl === "string";
}

export function validateLocalContextFile(data: unknown): { valid: boolean; error?: string } {
	if (data === null || data === undefined || typeof data !== "object") {
		return { valid: false, error: "Context file must be a JSON object" };
	}
	const obj = data as Record<string, unknown>;
	const hasContext = isContextId(obj.profileId);
	const hasApiUrl = typeof obj.apiUrl === "string";

	if (hasContext && hasApiUrl) {
		return { valid: false, error: "Context file cannot have both 'profileId' (link) and 'apiUrl' (inline) fields" };
	}
	if (!hasContext && !hasApiUrl) {
		return { valid: false, error: "Context file must have either 'profileId' (link) or 'apiUrl' (inline) field" };
	}
	return { valid: true };
}

export function mergePointerOverrides(base: XCSHContextData, overrides: ContextOverrides): XCSHContextData {
	const merged = { ...base };

	if (overrides.sensitiveKeys !== undefined) {
		merged.sensitiveKeys = overrides.sensitiveKeys;
	}
	if (overrides.knowledgeSources !== undefined) {
		merged.knowledgeSources = overrides.knowledgeSources;
	}
	if (overrides.includeSkills !== undefined) {
		merged.includeSkills = overrides.includeSkills;
	}
	if (overrides.excludeSkills !== undefined) {
		merged.excludeSkills = overrides.excludeSkills;
	}
	if (overrides.env !== undefined) {
		merged.env = { ...base.env, ...overrides.env };
	}

	if (overrides.unsetEnv) {
		merged.env = { ...merged.env };
		for (const key of overrides.unsetEnv) if (typeof key === "string") delete merged.env[key];
	}
	return merged;
}

export const SAVED_CONNECTION_VERSION = 4;

export interface SavedXcConnection
	extends Omit<XCSHContextData, "name" | "defaultNamespace" | "id" | "kind" | "version"> {
	kind: "connection";
	version: typeof SAVED_CONNECTION_VERSION;
	id: string;
}

export function isSavedXcConnection(data: Record<string, unknown>): boolean {
	return (
		data.version === SAVED_CONNECTION_VERSION &&
		data.kind === "connection" &&
		data.delegatedTenant === undefined &&
		data.defaultNamespace === undefined &&
		(data.delegatedAccess === undefined || data.delegatedAccess === true)
	);
}

export function newContextId(): string {
	return randomUUID();
}

export function isContextId(value: unknown): value is string {
	return (
		typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
	);
}

function isSavedProfile(data: Record<string, unknown>, id: string): boolean {
	if (typeof data.apiUrl !== "string") return false;
	let url: URL;
	try {
		url = new URL(data.apiUrl);
	} catch {
		return false;
	}
	return (
		data.id === id &&
		isSavedXcConnection(data) &&
		url.protocol === "https:" &&
		!url.username &&
		!url.password &&
		typeof data.apiToken === "string" &&
		!!data.apiToken &&
		!("profileId" in data)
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

function defaultGitTracker(filePath: string): Promise<boolean> {
	try {
		const dir = path.dirname(filePath);
		const res = spawnSync("git", ["ls-files", "--error-unmatch", filePath], {
			cwd: dir,
			stdio: "ignore",
		});
		return Promise.resolve(res.status === 0);
	} catch {
		return Promise.resolve(false);
	}
}

export class ContextResolver {
	readonly #paths: ContextPathProvider;
	readonly #gitTracker: GitTracker;

	constructor(deps: ResolverDeps) {
		this.#paths = deps.paths;
		this.#gitTracker = deps.gitTracker ?? defaultGitTracker;
	}

	resolve(cwd: string): Promise<ResolvedContext | null> {
		// Priority 1: local .xcsh/contexts/
		const localDir = this.findLocalContextsDir(cwd);
		if (localDir) {
			const localResult = this.#resolveFromDir("local", cwd);
			if (localResult) return Promise.resolve(localResult);
		}

		// Priority 2: global saved selection.
		const global = this.#resolveGlobal();
		if (global) return Promise.resolve(global);

		// Fallback: environment variables, only when no saved context resolves
		const envUrl = process.env.XCSH_API_URL;
		const envToken = process.env.XCSH_API_TOKEN;
		if (envUrl && envToken) {
			return Promise.resolve(
				this.#finalize(
					{
						name: "(env)",
						apiUrl: envUrl,
						apiToken: envToken,
						defaultNamespace: process.env.XCSH_NAMESPACE ?? "system",
					},
					"env",
					"environment variables",
				),
			);
		}

		return Promise.resolve(null);
	}

	/** Resolve an explicit identity without changing any saved active pointer. */
	resolveTarget(target: { name: string; source: "local" | "global" }, cwd: string): ResolvedContext | null {
		if (!isContextId(target.name)) return null;
		const file =
			target.source === "local"
				? this.#paths.getLocalContextPath(target.name, cwd)
				: this.#paths.getContextPath(target.name);
		const data = this.#readJsonFile(file);
		if (!data || data.id !== target.name) return null;
		const result =
			isPointerContext(data) && target.source === "local"
				? this.#resolvePointer(data, file)
				: isSavedProfile(data, target.name)
					? this.#finalize(data as unknown as XCSHContextData, target.source, file)
					: null;
		if (!result || typeof result.context.apiToken !== "string") return null;
		return { ...result, context: { ...result.context, id: target.name, name: target.name } };
	}

	findLocalContextsDir(cwd: string): string | null {
		const dir = this.#paths.getLocalContextsDir(cwd);
		return fs.existsSync(dir) ? dir : null;
	}

	checkGitTracking(filePath: string): Promise<boolean> {
		return this.#gitTracker(filePath);
	}

	#resolveFromDir(source: "local" | "global", cwd: string): ResolvedContext | null {
		const activePath =
			source === "local" ? this.#paths.getLocalActiveContextPath(cwd) : this.#paths.getActiveContextPath();
		const name = this.#readActivePointer(activePath);
		return name ? this.resolveTarget({ name, source }, cwd) : null;
	}

	#resolveGlobal(): ResolvedContext | null {
		const globalContextsDir = this.#paths.getContextsDir();
		if (!fs.existsSync(globalContextsDir)) return null;
		return this.#resolveFromDir("global", "");
	}

	#resolvePointer(pointer: PointerContext, pointerPath: string): ResolvedContext | null {
		if (!isContextId(pointer.profileId)) return null;
		const globalPath = this.#paths.getContextPath(pointer.profileId);
		const globalData = this.#readJsonFile(globalPath);
		if (!globalData || !isSavedProfile(globalData, pointer.profileId)) return null;

		let resolved = globalData as unknown as XCSHContextData;
		if (pointer.overrides) {
			resolved = mergePointerOverrides(resolved, pointer.overrides);
		}

		// A pointer always resolves through the local tier, so report "local".
		return {
			...this.#finalize(resolved, "local", pointerPath),
			credentialPath: globalPath,
			profileId: pointer.profileId,
		};
	}

	/** Stamp source/path and normalize the resolved apiUrl uniformly across all sources. */
	#finalize(context: XCSHContextData, source: ContextSource, sourcePath: string): ResolvedContext {
		const normalized =
			typeof context.apiUrl === "string" ? { ...context, apiUrl: normalizeApiUrl(context.apiUrl) } : context;
		return { context: normalized, source, sourcePath, profileId: normalized.id };
	}

	#readActivePointer(filePath: string): string | null {
		if (!fs.existsSync(filePath)) return null;
		try {
			const name = fs.readFileSync(filePath, "utf-8").trim();
			return name || null;
		} catch {
			return null;
		}
	}

	#readJsonFile(filePath: string): Record<string, unknown> | null {
		if (!fs.existsSync(filePath)) return null;
		try {
			const raw = fs.readFileSync(filePath, "utf-8");
			const data: unknown = JSON.parse(raw);
			return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
		} catch {
			return null;
		}
	}
}
