import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	ContextResolver,
	getLocalXCSHActiveContextPath,
	getProjectDir,
	getXCSHConfigDir,
	isContextId,
	isPointerContext,
	isSavedXcConnection,
	logger,
	newContextId,
	SAVED_CONNECTION_VERSION,
	type SavedXcConnection,
	xcshContextPaths,
} from "@f5-sales-demo/pi-utils";
import {
	normalizeXcshCredentialInput,
	validateXcshApiCredentials,
	type XcshAuthValidationFailure,
} from "@f5-sales-demo/pi-utils/xcsh-auth";
import { Settings } from "../config/settings";
import { SECRET_ENV_PATTERNS } from "../secrets/index";
import {
	captureNextContextExecution,
	currentContextExecution,
	refreshConnectedAccount,
	runWithContextExecution,
	setContextExecutionDelegatedTenant,
	setContextExecutionScimBinding,
} from "./context-execution";
import { contextEnvironment, isF5ContextEnvKey, resolveF5Environment } from "./effective-f5-config";
import {
	createTenantSessionBinding,
	sameTenantSessionBinding,
	type TenantSessionBinding,
	type XcTenantScope,
} from "./tenant-session-binding";
import { XCSHApiClient } from "./xcsh-api-client";
import {
	type DelegatedTenant,
	delegatedApiBase,
	delegatedRestoreIdentity,
	isDelegatedTenant,
	validateDelegatedNamespaces,
} from "./xcsh-delegated-access";
import {
	contextScope,
	deriveTenantFromUrl,
	normalizeApiUrl,
	RESERVED_ENV_KEYS,
	RESERVED_ENV_MESSAGES,
	XCSH_API_TOKEN,
	XCSH_API_URL,
	XCSH_NAMESPACE,
	XCSH_TENANT,
} from "./xcsh-env";
import {
	fetchScim,
	httpsOrigin,
	isScimToken,
	SCIM_VALIDATION_PATH,
	type ScimBinding,
	ScimCredentialStore,
	scimBinding,
} from "./xcsh-scim";

export interface ContextTarget {
	/** Immutable saved ID. Session records use the field name contextName. */
	name: string;
	source: "local" | "global";
}
export interface ContextChoice {
	target: ContextTarget;
	context?: XCSHContext;
	error?: string;
	file?: string;
}

export interface ContextChoiceListing {
	choices: ContextChoice[];
	unreadable: ContextTarget["source"][];
	unreadablePaths?: Partial<Record<ContextTarget["source"], string>>;
}

export function profileLocation(source: ContextTarget["source"]): string {
	return source === "local" ? "Project" : "Global";
}

export function profileDirectoryWarnings(listing: ContextChoiceListing): string[] {
	return listing.unreadable.map(source => {
		const directory = listing.unreadablePaths?.[source];
		const scope = profileLocation(source).toLowerCase();
		return directory
			? `Check read access to the ${scope} profile directory: ${directory}`
			: `Check read access to the ${scope} profile directory.`;
	});
}

export function contextDirectoryLabel(unreadable: readonly ContextTarget["source"][]): string {
	if (unreadable.length > 1) return "saved contexts";
	return unreadable[0] === "local" ? "project contexts" : "global contexts";
}

export const CURRENT_SCHEMA_VERSION = SAVED_CONNECTION_VERSION;

export const CURRENT_EXPORT_VERSION = 2;

export interface ExportBundle {
	/** Export format version — distinct from per-context XCSHContext.version (schema version). */
	version: number;
	exportedAt: string;
	/** When true, importContexts rejects this bundle. */
	tokensMasked: boolean;
	/** Same shape as on-disk context JSON. Tokens masked iff tokensMasked=true. */
	contexts: ReturnType<typeof savedProfile>[];
}

export interface ImportResult {
	imported: string[];
	overwritten: string[];
	skipped: string[];
}

export interface KnowledgeSource {
	url: string;
	label?: string;
	type?: "llms-txt" | "skill-dir" | "docs-site";
}

export interface XCSHContext {
	kind?: "connection";
	delegatedAccess?: true;
	name: string;
	apiUrl: string;
	apiToken: string;
	defaultNamespace: string;
	delegatedTenant?: DelegatedTenant;
	env?: Record<string, string>;
	/** Env var names from `env` whose values should be masked in output (e.g. ["XCSH_USERNAME"]). */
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

export { contextScope } from "./xcsh-env";

export function contextProfileScope(context: XCSHContext): string {
	return contextScope({ apiUrl: context.apiUrl });
}

export function contextSelector(context: XCSHContext): string {
	return `${contextProfileScope(context)}@${context.name}`;
}

function contextMatchesSelector(context: XCSHContext, selector: string): boolean {
	return (
		selector === context.apiUrl || selector === contextProfileScope(context) || selector === contextSelector(context)
	);
}

/** Use the shortest command selector that still identifies the selected connection. */
export function contextSelectionCommands({ choices, unreadable }: ContextChoiceListing) {
	const counts = new Map<string, { local: number; global: number }>();
	const available = choices.flatMap(({ context, target }) => {
		if (!context) return [];
		const scope = contextProfileScope(context);
		const count = counts.get(scope) ?? { local: 0, global: 0 };
		count[target.source]++;
		counts.set(scope, count);
		return [{ context, target, scope }];
	});
	return available.map(({ context, target, scope }) => {
		const count = counts.get(scope)!;
		const source = (count.local && count.global) || unreadable.length ? ` --source ${target.source}` : "";
		const needsId = count[target.source] > 1;
		const exactValue = `${contextSelector(context)}${source}`;
		return {
			context,
			target,
			scope,
			value: needsId ? exactValue : `${scope}${source}`,
			exactValue,
			needsId,
		};
	});
}

function savedProfile(context: XCSHContext): SavedXcConnection {
	const { name: id, kind: _kind, delegatedTenant: _scope, defaultNamespace: _namespace, ...fields } = context;
	return { ...fields, id, kind: "connection", version: SAVED_CONNECTION_VERSION };
}

function tenantScope(context: XCSHContext): XcTenantScope {
	return context.delegatedTenant ? { kind: "managed", ...context.delegatedTenant } : { kind: "operating" };
}

interface RestoreContextOptions {
	expectedOrigin?: string;
	expectedBinding?: TenantSessionBinding;
	scope?: XcTenantScope;
	restore?: { namespace?: string | null };
}

type ContextActivationOptions = { revision: string; beforeCommit: () => void } | RestoreContextOptions;

interface PreparedTenantContext {
	readonly binding: TenantSessionBinding;
	readonly delegated: boolean;
	readonly label: string;
	commit(options?: { namespace?: string; restore?: boolean }): XCSHContext;
}

export function contextRestoreIdentity(context: XCSHContext): string {
	return context.delegatedTenant
		? delegatedRestoreIdentity(context.apiUrl, context.delegatedTenant)
		: normalizeApiUrl(context.apiUrl);
}

export type AuthStatus = "connected" | "auth_error" | "offline" | "unknown";

export type EnvironmentCredentialState =
	| "none"
	| "url-only"
	| "token-only"
	| "invalid-url"
	| "invalid-token"
	| "usable"
	| "rejected";

function isEnvironmentApiUrl(value: string): boolean {
	if (!/^https?:\/\//i.test(value) || /\s|[\p{Cc}]/u.test(value)) return false;
	const url = URL.parse(value);
	return Boolean(url?.hostname && !url.username && !url.password);
}

function isEnvironmentApiToken(value: string): boolean {
	return /^[!-~]+$/.test(value) && normalizeXcshCredentialInput(value, XCSH_API_TOKEN) === value;
}

function environmentCredentialFingerprint(url: string, token: string): string {
	return createHash("sha256")
		.update(JSON.stringify([url, token]))
		.digest("hex");
}

function readContextSelection(file: string): string | null {
	try {
		return fs.readFileSync(file, "utf8").trim();
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
}

/** Safe, actionable classification of a failed token validation request. */
export type ValidationFailureReason = XcshAuthValidationFailure;

export interface TokenValidationResult {
	status: AuthStatus;
	latencyMs?: number;
	/** HTTP status, when a response was received. */
	httpStatus?: number;
	/** Safe failure category. No response body or credential data is included. */
	failureReason?: ValidationFailureReason;
	namespaces?: string[];
	/** @deprecated Use failureReason. Retained for existing callers. */
	errorClass?: "network" | "credential" | "url_not_found";
}

export type TokenHealth = "ok" | "expiring" | "expired";

export interface ContextStatus {
	activeContextBinding?: TenantSessionBinding;
	activeContextName: string | null;
	activeContextSelector?: string;
	activeContextScope?: string;
	activeContextSource?: "local" | "global";
	activationGeneration?: number;
	/** Advances when the active profile or runtime namespace is reapplied. */
	contextRevision?: number;
	activeContextUrl: string | null;
	activeContextTenant: string | null;
	activeManagedTenant?: string;
	activeContextRestoreIdentity?: string;
	activeContextNamespace: string | null;
	credentialSource: "context" | "environment" | "mixed" | "none";
	authStatus: AuthStatus;
	isConfigured: boolean;
	/** Milliseconds measured by the most recent validateToken() call. Absent if validateToken has not run. */
	authLatencyMs?: number;
	/** Epoch ms of the most recent validateToken() call. Absent if validateToken has not run. */
	authCheckedAt?: number;
	tokenHealth?: TokenHealth;
}

/**
 * Result of validating credentials for a named context without activating it.
 * Returned by `ContextService.validateContextByName()`. Callers get the full
 * context back rather than correlating by name so rendering code can use a
 * single object (tenant, URL, masked token, status) without a second lookup.
 *
 * Auth failure is carried here as `status: "auth_error" | "offline"` with
 * optional `errorClass` — not thrown. The method throws only for missing /
 * invalid-name / incompatible-version cases.
 */
export interface ValidationResult {
	context: XCSHContext;
	status: AuthStatus;
	latencyMs?: number;
	errorClass?: "network" | "credential" | "url_not_found";
}

export class ContextError extends Error {
	constructor(
		message: string,
		readonly contextName?: string,
	) {
		super(message);
		this.name = "ContextError";
	}
}

export class ContextService {
	static #instance: ContextService | null = null;
	static #onContextChangeListeners: Array<(context: XCSHContext | undefined, restored?: boolean) => void> = [];
	static #onAuthStatusChangeListeners: Array<(prev: AuthStatus, current: AuthStatus) => void> = [];
	static #onTokenHealthChangeListeners: Array<(prev: TokenHealth, current: TokenHealth) => void> = [];

	/** Register a callback invoked after a context is activated or its settings applied. */
	static onContextChange(cb: (context: XCSHContext | undefined, restored?: boolean) => void): void {
		ContextService.#onContextChangeListeners.push(cb);
	}

	/**
	 * Remove a previously-registered context-change callback. No-op if the callback isn't registered.
	 * Call on session disposal to prevent leaked listeners from mutating dead session state.
	 */
	static offContextChange(cb: (context: XCSHContext | undefined, restored?: boolean) => void): void {
		const idx = ContextService.#onContextChangeListeners.indexOf(cb);
		if (idx >= 0) ContextService.#onContextChangeListeners.splice(idx, 1);
	}

	static onAuthStatusChange(cb: (prev: AuthStatus, current: AuthStatus) => void): void {
		ContextService.#onAuthStatusChangeListeners.push(cb);
	}

	static offAuthStatusChange(cb: (prev: AuthStatus, current: AuthStatus) => void): void {
		const idx = ContextService.#onAuthStatusChangeListeners.indexOf(cb);
		if (idx >= 0) ContextService.#onAuthStatusChangeListeners.splice(idx, 1);
	}

	static onTokenHealthChange(cb: (prev: TokenHealth, current: TokenHealth) => void): void {
		ContextService.#onTokenHealthChangeListeners.push(cb);
	}

	static offTokenHealthChange(cb: (prev: TokenHealth, current: TokenHealth) => void): void {
		const idx = ContextService.#onTokenHealthChangeListeners.indexOf(cb);
		if (idx >= 0) ContextService.#onTokenHealthChangeListeners.splice(idx, 1);
	}

	#configDir: string;
	#activeContextSelector?: string;
	#activeContext: XCSHContext | null = null;
	#activeTarget: ContextTarget | null = null;
	#activeContextCwd?: string;
	#activeContextBinding?: TenantSessionBinding;
	#activeScimBinding?: string;
	#previousTarget: ContextTarget | null = null;
	#previousScope?: XcTenantScope;
	#authStatus: AuthStatus = "unknown";
	#contextsCache: XCSHContext[] = [];
	#contextsListed = false;
	#namespacesCache: string[] = [];
	/** Incremented on every `activate()`. Fire-and-forget namespace body-parses snapshot
	 * this at fetch time and discard the result if it has advanced — prevents a stale
	 * in-flight response from overwriting the cache after the active context changed. */
	#activationEpoch = 0;
	#contextRevision = 0;
	#lastAuthLatencyMs: number | undefined;
	#lastAuthCheckedAt: number | undefined;
	#rejectedEnvironmentCredentials?: string;
	#apiClient: XCSHApiClient | null = null;
	#cacheClient: XCSHApiClient | null = null;
	#revalidationTimer: NodeJS.Timeout | null = null;
	#lastTokenHealth: TokenHealth = "ok";
	#previousContextName: string | null = null;
	#requiresContextSelection = false;

	private constructor(configDir: string) {
		this.#configDir = configDir;
	}

	#refreshApiClient(context: XCSHContext): void {
		const { delegatedTenant } = context;
		const apiUrl = delegatedApiBase(context.apiUrl, delegatedTenant);
		const apiToken = contextEnvironment(context)[XCSH_API_TOKEN];
		this.#apiClient = new XCSHApiClient({ apiUrl, apiToken, delegatedTenant });
		// Best-effort background namespace-cache fill uses a non-retrying client.
		// The cache is revalidated every 5 minutes (startRevalidation) and its
		// errors are swallowed, so retries add no value here — and a multi-second
		// backoff loop would float fire-and-forget well past the call that spawned
		// it (in tests that share a global fetch mock, a late retry reads another
		// test's mock and corrupts its count). One attempt keeps it bounded.
		this.#cacheClient = new XCSHApiClient({ apiUrl, apiToken, delegatedTenant, maxRetries: 0 });
		this.#populateNamespaceCache();
		this.startRevalidation();
		this.#lastTokenHealth = "ok";
	}

	getApiClient(): XCSHApiClient | null {
		const execution = currentContextExecution();
		if (execution)
			return execution.environment[XCSH_API_URL] && execution.environment[XCSH_API_TOKEN]
				? new XCSHApiClient({
						apiUrl: execution.environment[XCSH_API_URL],
						apiToken: execution.environment[XCSH_API_TOKEN],
						delegatedTenant: execution.delegatedTenant,
					})
				: null;
		if (this.#activeContext) return this.#apiClient;
		const environment = this.#effectiveEnvironment();
		return environment[XCSH_API_URL] && environment[XCSH_API_TOKEN]
			? new XCSHApiClient({ apiUrl: environment[XCSH_API_URL], apiToken: environment[XCSH_API_TOKEN] })
			: null;
	}

	/** Fresh client bound only to the current active profile, never an ambient execution override. */
	getActiveApiClient(): XCSHApiClient | null {
		const context = this.#activeContext;
		if (!context) return null;
		const token = contextEnvironment(context)[XCSH_API_TOKEN];
		const { delegatedTenant } = context;
		const apiUrl = delegatedApiBase(context.apiUrl, delegatedTenant);
		return token ? new XCSHApiClient({ apiUrl, apiToken: token, delegatedTenant, maxRetries: 0 }) : null;
	}

	startRevalidation(intervalMs = 300_000): void {
		this.stopRevalidation();
		const tick = async () => {
			const timer = this.#revalidationTimer;
			const previousStatus = this.#authStatus;
			await this.validateToken();
			if (timer !== this.#revalidationTimer) return;
			if (this.#authStatus !== previousStatus) {
				for (const cb of ContextService.#onAuthStatusChangeListeners) {
					try {
						cb(previousStatus, this.#authStatus);
					} catch {}
				}
			}
			if (this.#authStatus === "connected" && this.#namespacesCache.length === 0) {
				this.#populateNamespaceCache();
			}
			const prevHealth = this.#lastTokenHealth;
			const currentHealth = this.#computeTokenHealth();
			if (currentHealth !== prevHealth) {
				this.#lastTokenHealth = currentHealth;
				for (const cb of ContextService.#onTokenHealthChangeListeners) {
					try {
						cb(prevHealth, currentHealth);
					} catch {}
				}
			}
			if (this.#revalidationTimer !== null) {
				this.#revalidationTimer = setTimeout(tick, intervalMs);
				this.#revalidationTimer.unref?.();
			}
		};
		this.#revalidationTimer = setTimeout(tick, intervalMs);
		this.#revalidationTimer.unref?.();
	}

	stopRevalidation(): void {
		if (this.#revalidationTimer) {
			clearTimeout(this.#revalidationTimer);
			this.#revalidationTimer = null;
		}
	}

	#computeTokenHealth(): TokenHealth {
		const expiresAt = this.#activeContext?.metadata?.expiresAt;
		if (!expiresAt) return "ok";
		const diffMs = new Date(expiresAt).getTime() - Date.now();
		if (diffMs <= 0) return "expired";
		if (diffMs <= 7 * 86_400_000) return "expiring";
		return "ok";
	}

	#populateNamespaceCache(): void {
		const epochAtFetch = this.#activationEpoch;
		const client = this.#cacheClient;
		if (!client) return;
		client
			.listNamespaces()
			.then(namespaces => {
				if (this.#activationEpoch !== epochAtFetch) return;
				this.#namespacesCache = namespaces.map(n => n.name).sort((a, b) => a.localeCompare(b));
			})
			.catch(err => {
				logger.debug("xcsh namespace cache population failed", { error: String(err) });
			});
	}

	static init(configDir: string): ContextService {
		ContextService.#instance = new ContextService(configDir);
		return ContextService.#instance;
	}

	/**
	 * Return the existing instance, or bootstrap one using the provided
	 * configDir (or `getXCSHConfigDir()` if omitted) and run loadActive()
	 * before returning.
	 *
	 * Primary patterns used in-tree:
	 *   - main.ts: CLI startup initializes the service before the SDK binds the session context.
	 *   - SDK/embedder paths and slash-command handlers call
	 *     `ContextService.getOrInit()` — returns existing or bootstraps.
	 *   - Synchronous render paths (e.g. status-line segments) call `.instance`
	 *     inside try/catch and silently hide if uninitialized — they MUST NOT
	 *     trigger bootstrapping as a side effect of rendering.
	 *   - welcome-checks.ts reads `.instance` directly after startup has already
	 *     populated the singleton via init().
	 *
	 * No race exists: `init()` is synchronous, so a concurrent caller always
	 * observes the populated singleton before re-entering the null branch.
	 *
	 * @param configDir — seed directory when bootstrapping; ignored when an
	 *   instance already exists.
	 * @param cwd — working directory for local context resolution; passed to
	 *   loadActive(). Ignored when an instance already exists.
	 */
	static async getOrInit(configDir?: string, cwd?: string): Promise<ContextService> {
		if (ContextService.#instance) return ContextService.#instance;
		const dir = configDir ?? getXCSHConfigDir();
		const service = ContextService.init(dir);
		await service.loadActive(cwd);
		return service;
	}

	/**
	 * Return the values of env vars marked as sensitive in the active context.
	 * Safe to call before init — returns empty array if no context is loaded.
	 */
	static getSensitiveContextValues(): string[] {
		const instance = ContextService.#instance;
		if (!instance) return [];
		const context = instance.#activeContext;
		if (!context?.sensitiveKeys?.length || !context.env) return [];
		const values: string[] = [];
		for (const key of context.sensitiveKeys) {
			const value = context.env[key];
			if (value) values.push(value);
		}
		return values;
	}

	static get instance(): ContextService {
		if (!ContextService.#instance) {
			throw new Error("ContextService not initialized. Call ContextService.init() first.");
		}
		return ContextService.#instance;
	}

	static get initialized(): boolean {
		return ContextService.#instance !== null;
	}

	static _resetForTest(): void {
		if (ContextService.#instance) {
			ContextService.#instance.#apiClient = null;
			ContextService.#instance.#cacheClient = null;
			ContextService.#instance.#lastTokenHealth = "ok";
			ContextService.#instance.stopRevalidation();
			ContextService.#instance.#previousContextName = null;
		}
		ContextService.#instance = null;
		// Clear listeners to prevent cross-test contamination. Each createAgentSession() call
		// registers a listener closed over that session's sessionManager; without this reset,
		// listeners from a disposed session persist into the next test and fire on activate().
		ContextService.#onContextChangeListeners = [];
		ContextService.#onAuthStatusChangeListeners = [];
		ContextService.#onTokenHealthChangeListeners = [];
	}

	get previousContextName(): string | null {
		return this.#previousContextName;
	}

	get activeTarget(): ContextTarget | null {
		return this.#activeTarget ? { ...this.#activeTarget } : null;
	}

	restoreSavedTarget(
		binding: { name: string; source?: ContextTarget["source"]; owner?: TenantSessionBinding; route?: string },
		cwd: string,
	): { target: ContextTarget } & RestoreContextOptions {
		const { name, source, owner, route } = binding;
		if (!owner) throw new ContextError("This session has no verified XC tenant binding.");
		const target = { name, source: source ?? "global" } as const;
		this.resolveTarget(target, cwd);
		const managed = owner.tenant?.kind === "managed" && { routeName: route, tenantId: owner.tenant.tenantId };
		const scope = isDelegatedTenant(managed) ? { kind: "managed" as const, ...managed } : undefined;
		return { target, expectedBinding: owner, scope };
	}

	#resolver(): ContextResolver {
		return new ContextResolver({
			paths: {
				...xcshContextPaths,
				getContextsDir: () => this.contextsDir,
				getContextPath: name => path.join(this.contextsDir, `${name}.json`),
				getActiveContextPath: () => this.activeContextPath,
			},
		});
	}

	#resolveSavedTarget(target: ContextTarget, cwd: string) {
		this.#validateContextName(target.name);
		const resolved = this.#resolver().resolveTarget(target, cwd);
		if (!resolved)
			throw new ContextError(
				`Context '${target.name}' not found or invalid (${target.source}). Run /context list to inspect available contexts.`,
			);
		try {
			const url = new URL(resolved.context.apiUrl);
			if (url.protocol !== "https:" || url.username || url.password) throw new Error();
		} catch {
			throw new ContextError("Tenant endpoint is invalid; edit its HTTPS URL before activation.");
		}
		const context = this.#validateContextShape(resolved.context, target.name);
		if (!context) throw new ContextError(`Context '${target.name}' (${target.source}) has invalid configuration.`);
		return {
			context,
			file: resolved.credentialPath ?? resolved.sourcePath,
			profileId: resolved.profileId ?? target.name,
		};
	}

	resolveTarget(target: ContextTarget, cwd = getProjectDir()): XCSHContext {
		return this.#resolveSavedTarget(target, cwd).context;
	}

	#getScimBinding(target: ContextTarget, cwd: string, expected?: { apiUrl: string; apiToken: string }): ScimBinding {
		const { context, file } = this.#resolveSavedTarget(target, cwd);
		if (context.delegatedTenant) throw new ContextError("SCIM is unavailable in managed tenant contexts.");
		const origin = httpsOrigin(context.apiUrl);
		const binding = origin && scimBinding(file, origin);
		if (!binding || (expected && (origin !== httpsOrigin(expected.apiUrl) || context.apiToken !== expected.apiToken)))
			throw new ContextError("SCIM requires the admitted saved context and its HTTPS tenant.");
		return binding;
	}

	#inlineScimBinding(file: string, raw?: string): ScimBinding | undefined {
		try {
			const parsed = JSON.parse(raw ?? fs.readFileSync(file, "utf8"));
			const origin = httpsOrigin(parsed.apiUrl);
			return origin ? scimBinding(file, origin) : undefined;
		} catch {
			return undefined;
		}
	}

	#retireScimBinding(binding: ScimBinding | undefined): void {
		if (binding) new ScimCredentialStore(this.#configDir).remove(binding);
	}

	unlinkSavedTarget(target: ContextTarget, cwd = getProjectDir()): void {
		const file = this.targetPath(target, cwd);
		this.#retireScimBinding(this.#inlineScimBinding(file));
		fs.unlinkSync(file);
	}

	getScimCredential(
		target: ContextTarget,
		cwd: string,
		expected: { apiUrl: string; apiToken: string },
	): { origin: string; token: string } {
		const binding = this.#getScimBinding(target, cwd, expected);
		const execution = currentContextExecution();
		const admittedRevision = execution ? execution.scimBinding : this.#activeScimBinding;
		if (binding.revision !== admittedRevision)
			throw new ContextError("Saved context changed. Select it again before using SCIM.");
		const token = new ScimCredentialStore(this.#configDir).read(binding);
		if (!token)
			throw new ContextError(
				"No SCIM credential for this context. Use `xcsh context scim SELECTOR set --token-stdin`.",
			);
		return { origin: binding.origin, token };
	}

	async manageScim(
		target: ContextTarget,
		action: "set" | "validate" | "remove",
		cwd: string,
		token?: string,
	): Promise<unknown> {
		const binding = this.#getScimBinding(target, cwd);
		const store = new ScimCredentialStore(this.#configDir);
		switch (action) {
			case "set":
				if (!isScimToken(token)) throw new ContextError("Token stdin must contain one valid SCIM Bearer token.");
				store.write(binding, token);
				return { target, saved: true };
			case "remove":
				store.remove(binding);
				return { target, removed: true };
			case "validate": {
				const savedToken = store.read(binding);
				if (!savedToken) throw new ContextError("No SCIM credential for this context. Set it with --token-stdin.");
				try {
					const response = await fetchScim(
						new URL(SCIM_VALIDATION_PATH, binding.origin),
						savedToken,
						AbortSignal.timeout(5000),
					);
					await response.body?.cancel().catch(() => {});
					return {
						status: response.ok ? "connected" : "error",
						httpStatus: response.status,
					};
				} catch {
					return { status: "offline" };
				}
			}
		}
	}

	async listChoices(cwd = getProjectDir(), sources?: readonly ContextTarget["source"][]): Promise<ContextChoice[]> {
		const { choices, unreadable } = this.inspectChoices(cwd, sources);
		if (unreadable.length > 0) {
			throw new ContextError(`Cannot read ${contextDirectoryLabel(unreadable)}.`);
		}
		return choices;
	}

	inspectChoices(
		cwd = getProjectDir(),
		sources: readonly ContextTarget["source"][] = ["local", "global"],
	): ContextChoiceListing {
		const choices: ContextChoice[] = [];
		const unreadable: ContextTarget["source"][] = [];
		const unreadablePaths: Partial<Record<ContextTarget["source"], string>> = {};
		for (const source of sources) {
			const dir = source === "local" ? xcshContextPaths.getLocalContextsDir(cwd) : this.contextsDir;
			let files: string[];
			try {
				files = fs.readdirSync(dir);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					unreadable.push(source);
					unreadablePaths[source] = dir;
				}
				continue;
			}
			for (const file of files.filter(file => file.endsWith(".json")).sort()) {
				const target = { name: file.slice(0, -5), source };
				if (!isContextId(target.name)) {
					choices.push({
						target,
						error: "Invalid connection filename. Create a connection with /context.",
						file: path.join(dir, file),
					});
					continue;
				}
				try {
					choices.push({ target, context: this.resolveTarget(target, cwd) });
				} catch (error) {
					choices.push({
						target,
						error: error instanceof ContextError ? error.message : "Unreadable profile file",
						file: path.join(dir, file),
					});
				}
			}
		}
		return { choices, unreadable, ...(unreadable.length ? { unreadablePaths } : {}) };
	}

	/** Resolves a user-facing selector using only saved metadata in this project. */
	selectTarget(selector: string, cwd = getProjectDir(), source?: ContextTarget["source"]): ContextTarget {
		const listing = this.inspectChoices(cwd, source ? [source] : undefined);
		if (listing.unreadable.length)
			throw new ContextError(`Cannot read ${contextDirectoryLabel(listing.unreadable)}.`);
		const matches = listing.choices.filter(({ context }) => context && contextMatchesSelector(context, selector));
		if (matches.length > 1) {
			const commands = contextSelectionCommands(source ? this.inspectChoices(cwd) : listing).filter(
				({ context, target }) => (!source || target.source === source) && contextMatchesSelector(context, selector),
			);
			throw new ContextError(
				`Ambiguous context '${selector}'. Choose ${commands
					.map(
						({ target, value, exactValue }) =>
							`${selector.includes("@") ? exactValue : value} (${profileLocation(target.source)})`,
					)
					.join(", ")}.`,
			);
		}
		if (!matches[0])
			throw new ContextError(`Context '${selector}' not found. Run /context list to inspect available contexts.`);
		return matches[0].target;
	}

	readProjectActive(cwd = getProjectDir()): string | null {
		return readContextSelection(getLocalXCSHActiveContextPath(cwd));
	}

	/** Standalone authenticated commands honor an explicit saved selection. */
	async activateSavedSelection(cwd = getProjectDir()): Promise<void> {
		const local = this.readProjectActive(cwd);
		const name = local ?? readContextSelection(this.activeContextPath);
		if (name === null) return;
		try {
			await this.activate({ name, source: local === null ? "global" : "local" }, undefined, cwd);
		} catch (error) {
			this.clearRestoredContext(true);
			throw error;
		}
	}

	writeProjectActive(name: string, cwd = getProjectDir()): void {
		this.#validateContextName(name);
		const file = getLocalXCSHActiveContextPath(cwd);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			fs.writeFileSync(tmp, name, { mode: 0o600, flag: "wx" });
			fs.renameSync(tmp, file);
			fs.chmodSync(file, 0o600);
		} finally {
			if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
		}
	}
	clearProjectActive(name: string, cwd = getProjectDir()): void {
		const file = getLocalXCSHActiveContextPath(cwd);
		if (fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() === name) fs.unlinkSync(file);
	}

	async writePointer(
		target: ContextTarget,
		pointer: unknown,
		expected: string | null,
		cwd = getProjectDir(),
	): Promise<void> {
		if (target.source !== "local" || !isPointerContext(pointer) || pointer.id !== target.name)
			throw new ContextError("Invalid project link identity.");
		this.resolveTarget({ name: pointer.profileId, source: "global" }, cwd);
		const file = this.targetPath(target, cwd);
		if ((fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null) !== expected)
			throw new ContextError("Project pointer changed. Review it again.");
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			fs.writeFileSync(tmp, JSON.stringify(pointer, null, 2), { mode: 0o600, flag: "wx" });
			fs.renameSync(tmp, file);
			fs.chmodSync(file, 0o600);
		} finally {
			if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
		}
	}

	/** Save an already validated draft after comparing its original raw file. */
	async saveTarget(
		target: ContextTarget,
		context: XCSHContext,
		expected: string | null,
		cwd = getProjectDir(),
	): Promise<void> {
		this.#validateContextName(target.name);
		try {
			const url = new URL(context.apiUrl);
			if (url.protocol !== "https:" || url.username || url.password) throw new Error();
		} catch {
			throw new ContextError("Tenant URL must be HTTPS without embedded credentials.");
		}
		const file = this.targetPath(target, cwd);
		const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
		if (current !== expected)
			throw new ContextError("Saved context changed. Reopen the editor to review the current values.");
		if (context.name !== target.name) throw new ContextError("Saved profile ID cannot change.");

		const payload = savedProfile({ ...context, apiUrl: normalizeApiUrl(context.apiUrl) });
		if (!this.#validateContextShape(payload, target.name)) throw new ContextError("Invalid context configuration.");
		const previousScimBinding = current === null ? undefined : this.#inlineScimBinding(file, current);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600, flag: "wx" });
			fs.renameSync(tmp, file);
			fs.chmodSync(file, 0o600);
			this.#retireScimBinding(previousScimBinding);
		} finally {
			if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
		}
		await this.listContexts();
	}

	targetPath(target: ContextTarget, cwd = getProjectDir()): string {
		this.#validateContextName(target.name);
		return target.source === "local"
			? xcshContextPaths.getLocalContextPath(target.name, cwd)
			: path.join(this.contextsDir, `${target.name}.json`);
	}

	get contextsDir(): string {
		return path.join(this.#configDir, "contexts");
	}

	get activeContextPath(): string {
		return path.join(this.#configDir, "active_context");
	}

	/** Active context's API/console base URL, or null when no context is active. */
	get activeApiUrl(): string | null {
		return currentContextExecution()
			? (currentContextExecution()!.environment[XCSH_API_URL] ?? null)
			: (this.#effectiveEnvironment()[XCSH_API_URL] ?? null);
	}

	/** Active context's default namespace, or null when no context is active. */
	get activeNamespace(): string | null {
		return currentContextExecution()
			? (currentContextExecution()!.environment[XCSH_NAMESPACE] ?? null)
			: (this.#effectiveEnvironment()[XCSH_NAMESPACE] ?? null);
	}

	/** The project-local (`.xcsh/`) context NAME for `cwd`, or null. No activation,
	 * no settings mutation — a pure lookup used by the session bootstrap. */
	async resolveFolderContextName(cwd: string): Promise<string | null> {
		try {
			const resolver = this.#resolver();
			const local = await resolver.resolve(cwd);
			if (local && local.source === "local") return path.basename(local.sourcePath, ".json");
		} catch {
			/* no local context */
		}
		return null;
	}

	async loadActive(cwd = getProjectDir()): Promise<XCSHContext | null> {
		await this.listContexts();
		const local = this.readProjectActive(cwd);
		const name = local ?? this.#readActiveContextName();
		if (!name) return null;
		const target = { name, source: local === null ? "global" : "local" } as const;
		try {
			const context = await this.activate(target, undefined, cwd);
			const file = this.#resolveSavedTarget(target, cwd).file;
			if (local !== null && (await this.#resolver().checkGitTracking(file))) {
				logger.warn("Saved XC credentials are tracked by Git", { file });
			}
			return context;
		} catch {
			this.clearRestoredContext(true);
			return null;
		}
	}

	async #verifyDelegatedActivation(context: XCSHContext): Promise<void> {
		const tenant = context.delegatedTenant;
		if (!tenant) return;
		const result = await validateDelegatedNamespaces(context.apiUrl, context.apiToken, tenant, { timeoutMs: 5000 });
		if (result.status !== "connected")
			throw new ContextError(
				"Unable to verify the saved managed tenant. Select the profile and recheck its Delegated Access.",
			);
	}

	/** In-memory approval fingerprint. Never expose this credential-derived digest to tools or logs. */
	#activationRevision(context: XCSHContext, credentialFile: string): string {
		return createHash("sha256")
			.update(
				JSON.stringify({
					context,
					credentialFile,
					epoch: this.#activationEpoch,
					active: this.#activeContext,
					env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("XCSH_"))),
				}),
			)
			.digest("hex");
	}

	prepareActivation(
		selector: string,
		cwd = getProjectDir(),
		source?: ContextTarget["source"],
	): {
		target: ContextTarget;
		name: string;
		apiUrl: string;
		namespace: string;
		managedTenant?: string;
		revision: string;
	} {
		const target = this.selectTarget(selector, cwd, source);
		const { context, file } = this.#resolveSavedTarget(target, cwd);
		return {
			target,
			name: contextSelector(context),
			apiUrl: context.apiUrl,
			namespace: contextEnvironment(context)[XCSH_NAMESPACE],
			managedTenant: context.delegatedTenant?.routeName,
			revision: this.#activationRevision(context, file),
		};
	}

	async activate(
		nameOrTarget: string | ContextTarget,
		options?: ContextActivationOptions,
		cwd = getProjectDir(),
	): Promise<XCSHContext> {
		const prepared = await this.#prepareContextActivation(nameOrTarget, options, cwd);
		return prepared.commit();
	}

	/** Verify the destination without applying it to the active session. */
	async prepareTenantContext(
		target: ContextTarget,
		scope: XcTenantScope,
		cwd: string,
	): Promise<PreparedTenantContext> {
		return this.#prepareContextActivation(target, { scope }, cwd, true);
	}

	async #prepareContextActivation(
		nameOrTarget: string | ContextTarget,
		options: ContextActivationOptions | undefined,
		cwd: string,
		verifyOperating = false,
	): Promise<PreparedTenantContext> {
		const target: ContextTarget =
			typeof nameOrTarget === "string" ? this.selectTarget(nameOrTarget, cwd) : nameOrTarget;
		const name = target.name;
		// Self-heal: activate called before loadActive ever ran. Populate cache.
		if (this.#contextsCache.length === 0) {
			await this.listContexts();
		}

		this.#validateContextName(name);
		const saved = this.#resolveSavedTarget(target, cwd);
		let { context } = saved;
		const selection = options && !("revision" in options) ? options : undefined;
		if (selection?.scope) {
			const scope = selection.scope;
			if (scope.kind === "managed" && (!context.delegatedAccess || !isDelegatedTenant(scope)))
				throw new ContextError("Managed tenant selection requires a connection with Delegated Access.");
			context = {
				...context,
				delegatedTenant:
					scope.kind === "managed" ? { routeName: scope.routeName, tenantId: scope.tenantId } : undefined,
			};
		}
		const binding = createTenantSessionBinding(cwd, saved.profileId, context.apiUrl, tenantScope(context));

		// Check the saved target before probing it, then repeat the guard at commit
		// if the delegated identity required an asynchronous verification.
		if (options && "revision" in options) {
			options.beforeCommit();
			if (options.revision !== this.#activationRevision(context, saved.file)) {
				throw new ContextError("Context selection changed during approval. Inspect and retry the selection.");
			}
		} else if (
			selection?.expectedBinding
				? !sameTenantSessionBinding(binding, selection.expectedBinding)
				: selection?.expectedOrigin && binding.origin !== selection.expectedOrigin
		) {
			throw new ContextError("Saved connection no longer matches this tenant session. Select a connection.");
		}

		const revision = this.#activationRevision(saved.context, saved.file);
		if (context.delegatedTenant) {
			await this.#verifyDelegatedActivation(context);
		} else if (verifyOperating) {
			const result = await this.validateToken({
				apiUrl: context.apiUrl,
				apiToken: context.apiToken,
				timeoutMs: 5000,
			});
			if (result.status !== "connected") throw new ContextError("Unable to verify the operating tenant.");
		}

		const verifyCurrentSelection = () => {
			const latest = this.#resolveSavedTarget(target, cwd);
			if (latest.profileId !== saved.profileId || this.#activationRevision(latest.context, latest.file) !== revision)
				throw new ContextError("Context selection changed during verification. Inspect and retry the selection.");
		};
		verifyCurrentSelection();
		const restore = selection?.restore;
		const verified = context;
		return {
			binding,
			delegated: verified.delegatedAccess === true,
			label:
				verified.delegatedTenant?.routeName ??
				deriveTenantFromUrl(verified.apiUrl) ??
				new URL(verified.apiUrl).hostname,
			commit: adoption => {
				verifyCurrentSelection();
				if ((verified.delegatedTenant || verifyOperating) && options && "revision" in options)
					options.beforeCommit();
				const namespace = adoption?.namespace ?? restore?.namespace;
				const selected = namespace == null ? verified : { ...verified, defaultNamespace: namespace };
				if (
					this.#activeContext &&
					(this.#activeContext.name !== name ||
						this.#activeTarget?.source !== target.source ||
						!sameTenantSessionBinding(binding, this.#activeContextBinding))
				) {
					this.#rememberPreviousContext();
				}
				this.#activeContext = selected;
				this.#activeContextSelector = contextSelector(selected);
				this.#activeTarget = target;
				this.#activeContextCwd = cwd;
				this.#activeContextBinding = binding;
				this.#resetActivation();
				this.#refreshApiClient(selected);
				this.#applyToSettings(selected, true, adoption?.restore ?? Boolean(restore));
				return selected;
			},
		};
	}

	/** Keep a rollback for the terminal transition until its new runtime is ready. */
	checkpointTenantContext(): () => void {
		const context = this.#activeContext;
		const selector = this.#activeContextSelector;
		const target = this.#activeTarget;
		const cwd = this.#activeContextCwd;
		const binding = this.#activeContextBinding;
		const previousTarget = this.#previousTarget;
		const previousName = this.#previousContextName;
		const previousScope = this.#previousScope;
		const unavailable = this.#requiresContextSelection;
		return () => {
			this.#activeContext = context;
			this.#activeContextSelector = selector;
			this.#activeTarget = target;
			this.#activeContextCwd = cwd;
			this.#activeContextBinding = binding;
			this.#previousTarget = previousTarget;
			this.#previousContextName = previousName;
			this.#previousScope = previousScope;
			this.#requiresContextSelection = unavailable;
			this.#resetActivation();
			if (context) {
				this.#refreshApiClient(context);
			} else {
				this.#apiClient = null;
				this.#cacheClient = null;
				this.#lastTokenHealth = "ok";
				this.stopRevalidation();
			}
			this.#applyToSettings(context ?? undefined, true, true);
		};
	}

	previousTenantSelection(): { target: ContextTarget; scope: XcTenantScope } | undefined {
		if (this.#previousTarget && this.#previousScope) {
			return { target: { ...this.#previousTarget }, scope: { ...this.#previousScope } };
		}
		return undefined;
	}

	get requiresContextSelection(): boolean {
		return this.#requiresContextSelection;
	}

	/** A failed selection requires explicit recovery before F5 credentials can be used. */
	clearRestoredContext(selectionUnavailable = false): void {
		if (!this.#activeContext && this.#requiresContextSelection === selectionUnavailable) return;
		this.#rememberPreviousContext();
		this.#requiresContextSelection = selectionUnavailable;
		this.#activeContext = null;
		this.#activeContextSelector = undefined;
		this.#activeTarget = null;
		this.#activeContextCwd = undefined;
		this.#activeContextBinding = undefined;
		this.#apiClient = null;
		this.#cacheClient = null;
		this.#lastTokenHealth = "ok";
		this.#resetActivation();
		if (selectionUnavailable) this.stopRevalidation();
		else this.startRevalidation();
		this.#applyToSettings(undefined, true, true);
	}

	#resetActivation(): void {
		this.#namespacesCache = [];
		this.#activationEpoch += 1;
		this.#authStatus = "unknown";
		this.#lastAuthLatencyMs = undefined;
		this.#lastAuthCheckedAt = undefined;
		this.#rejectedEnvironmentCredentials = undefined;
	}

	#rememberPreviousContext(): void {
		if (!this.#activeContext) return;
		this.#previousContextName = this.#activeContext.name;
		this.#previousTarget = this.#activeTarget;
		this.#previousScope = tenantScope(this.#activeContext);
	}

	async activatePrevious(cwd = getProjectDir()): Promise<XCSHContext> {
		if (!this.#previousContextName) {
			throw new ContextError("No previous context. Switch contexts first with /context activate SELECTOR.");
		}
		return this.activate(
			this.#previousTarget ?? { name: this.#previousContextName, source: "global" },
			this.#previousScope ? { scope: this.#previousScope } : undefined,
			cwd,
		);
	}

	async listContexts(): Promise<XCSHContext[]> {
		this.#refreshContextsCache();
		return [...this.#contextsCache];
	}

	#refreshContextsCache(): void {
		const files = this.#listContextFiles();
		const contexts: XCSHContext[] = [];
		for (const file of files) {
			const name = file.replace(/\.json$/, "");
			// Skip files whose basename doesn't satisfy the context-name contract —
			// they cannot be activated (#validateContextName would reject), so
			// surfacing them in /context list or /context activate <tab> just
			// offers users a selection that the handler will immediately refuse.
			if (!this.#isValidContextName(name)) {
				logger.warn("xcsh context file has invalid name, skipping", { name });
				continue;
			}
			const context = this.#readContext(name);
			if (context) {
				contexts.push(context);
			}
		}
		this.#contextsCache = contexts.sort((a, b) => a.name.localeCompare(b.name));
		this.#contextsListed = true;
	}

	async createContext(
		context: Omit<XCSHContext, "metadata" | "version" | "name">,
		source: ContextTarget["source"] = "global",
		cwd = getProjectDir(),
	): Promise<XCSHContext> {
		const name = newContextId();
		const target = { name, source };
		await this.saveTarget(target, { ...context, name, metadata: { createdAt: new Date().toISOString() } }, null, cwd);
		return this.resolveTarget(target, cwd);
	}

	async deleteContext(name: string): Promise<void> {
		this.#validateContextName(name);
		const contextPath = path.join(this.contextsDir, `${name}.json`);
		if (!fs.existsSync(contextPath)) {
			throw new ContextError(`Context '${name}' not found.`, name);
		}
		this.unlinkSavedTarget({ name, source: "global" });
		this.#contextsCache = this.#contextsCache.filter(p => p.name !== name);
		if (this.#previousContextName === name) {
			this.#previousContextName = null;
			this.#previousTarget = null;
		}
	}

	/**
	 * Export one or more contexts as an ExportBundle. Contexts are deep-cloned
	 * before any masking to guarantee the in-memory cache (#contextsCache and
	 * #activeContext, which may share references) is never mutated.
	 *
	 * When includeToken is false, apiToken and every env value whose key is in
	 * sensitiveKeys is replaced with the masked form. The envelope's
	 * tokensMasked flag reflects this so importContexts can refuse masked
	 * bundles.
	 *
	 * Throws ContextError when a requested name does not exist on disk.
	 */
	async exportContexts(opts: { names?: string[]; includeToken: boolean }): Promise<ExportBundle> {
		const all = await this.listContexts();
		let selected: XCSHContext[];
		if (opts.names && opts.names.length > 0) {
			const byName = new Map(all.map(p => [p.name, p]));
			selected = [];
			const missing: string[] = [];
			for (const n of opts.names) {
				const p = byName.get(n);
				if (!p) missing.push(n);
				else selected.push(p);
			}
			if (missing.length > 0) {
				throw new ContextError(`Context(s) not found: ${missing.join(", ")}.`, missing[0]);
			}
		} else {
			selected = all;
		}

		// Deep-clone BEFORE masking. maskToken is destructive; mutating cache
		// entries would break subsequent activate/validate/show operations.
		const cloned = selected.map(p => structuredClone(p));

		if (!opts.includeToken) {
			for (const p of cloned) {
				p.apiToken = this.maskToken(p.apiToken);
				if (p.env) {
					// Mask env values whose key is either in sensitiveKeys OR
					// matches SECRET_ENV_PATTERNS. Mirrors the show() handler's
					// masking contract: `setEnvVars` auto-populates sensitiveKeys
					// from the pattern, but contexts edited directly on disk or
					// imported from older formats may have secret-looking keys
					// (e.g. XCSH_CONSOLE_PASSWORD, *_TOKEN, *_SECRET) without
					// `sensitiveKeys` entries. Export must match show() to avoid
					// leaking credentials that show() already masks.
					const sensitive = new Set(p.sensitiveKeys ?? []);
					for (const [k, v] of Object.entries(p.env)) {
						if (sensitive.has(k) || SECRET_ENV_PATTERNS.test(k)) {
							p.env[k] = this.maskToken(v);
						}
					}
				}
			}
		}

		return {
			version: CURRENT_EXPORT_VERSION,
			exportedAt: new Date().toISOString(),
			tokensMasked: !opts.includeToken,
			contexts: cloned.map(context => savedProfile(context)),
		};
	}

	/**
	 * Import contexts from a bundle. Validation order is load-bearing:
	 *   1. Envelope schema (object with version/tokensMasked/contexts).
	 *   2. Version match.
	 *   3. tokensMasked: true is rejected — masked tokens would pass write but
	 *      fail runtime auth with a misleading error.
	 *   4. Per-context field-shape via #validateContextShape — any failure
	 *      rejects the whole import; no writes occur.
	 *   5. Conflict detection against a fresh listContexts() read — not the
	 *      in-memory cache, which can miss concurrent-session edits.
	 *   6. Atomic per-file write loop with rollback snapshots. If the Nth of M
	 *      writes fails, every earlier destination is restored (or removed when
	 *      newly created) before the error is returned. A rollback failure is
	 *      reported explicitly instead of implying the import was atomic.
	 *   7. Cache refresh.
	 */
	async importContexts(bundle: unknown, opts: { overwrite: boolean }): Promise<ImportResult> {
		// 1. Envelope schema
		if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
			throw new ContextError("Import bundle missing required fields: bundle must be an object.");
		}
		const b = bundle as Record<string, unknown>;
		if (typeof b.version !== "number" || typeof b.tokensMasked !== "boolean" || !Array.isArray(b.contexts)) {
			throw new ContextError(
				"Import bundle missing required fields: expected { version: number, tokensMasked: boolean, contexts: array }.",
			);
		}

		// 2. Version
		if (b.version !== CURRENT_EXPORT_VERSION) {
			throw new ContextError(
				`Import bundle uses export version ${b.version}, but this version of xcsh only supports ${CURRENT_EXPORT_VERSION}.`,
			);
		}

		// 3. Masked-token gate
		if (b.tokensMasked === true) {
			throw new ContextError(
				"Bundle contains masked tokens. Re-export with --include-token to produce an importable bundle.",
			);
		}

		// 4. Per-context field-shape
		const rawContexts = b.contexts as unknown[];
		const normalized: XCSHContext[] = [];
		const badNames: string[] = [];
		for (let i = 0; i < rawContexts.length; i++) {
			const raw = rawContexts[i];
			const rawObj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
			const id = rawObj.id;
			const shape = isContextId(id) ? this.#validateContextShape(raw, id) : null;
			if (!shape) {
				badNames.push(`<entry ${i}> (invalid profile)`);
				continue;
			}
			normalized.push(shape);
		}
		if (badNames.length > 0) {
			throw new ContextError(`Import bundle has ${badNames.length} invalid context(s): ${badNames.join(", ")}.`);
		}

		// Reject repeated IDs before any writes.
		const seen = new Set<string>();
		const intraDuplicates = new Set<string>();
		for (const p of normalized) {
			if (seen.has(p.name)) intraDuplicates.add(p.name);
			else seen.add(p.name);
		}
		if (intraDuplicates.size > 0) {
			throw new ContextError(
				`Import bundle contains duplicate profile ID(s): ${[...intraDuplicates].join(", ")}. Each ID must appear at most once.`,
			);
		}

		// 5. Conflict detection — fresh disk read, NOT listContextNamesCached
		const existing = await this.listContexts();
		const existingNames = new Set(existing.map(p => p.name));
		const conflicts = normalized.filter(p => existingNames.has(p.name)).map(p => p.name);
		if (conflicts.length > 0 && !opts.overwrite) {
			throw new ContextError(
				`${conflicts.length} context(s) conflict: ${conflicts.join(", ")}. Re-run with --overwrite to replace, or delete conflicts first.`,
			);
		}

		// 6. Write loop — atomic per-file, transactional across the bundle by
		// restoring exact pre-import destination bytes on any later failure.
		fs.mkdirSync(this.contextsDir, { recursive: true, mode: 0o700 });
		const imported: string[] = [];
		const overwritten: string[] = [];
		const snapshots = new Map<string, string | undefined>();
		const replacedScimBindings: ScimBinding[] = [];
		for (const context of normalized) {
			const filePath = path.join(this.contextsDir, `${context.name}.json`);
			snapshots.set(
				filePath,
				fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? fs.readFileSync(filePath, "utf8") : undefined,
			);
		}
		try {
			for (const context of normalized) {
				const filePath = path.join(this.contextsDir, `${context.name}.json`);
				const wasExisting = existingNames.has(context.name);
				const oldBinding = wasExisting ? this.#inlineScimBinding(filePath) : undefined;
				const payload: XCSHContext = {
					...context,
					metadata: context.metadata ?? { createdAt: new Date().toISOString() },
				};
				this.#atomicWrite(filePath, JSON.stringify(savedProfile(payload), null, 2));
				if (oldBinding) replacedScimBindings.push(oldBinding);
				imported.push(context.name);
				if (wasExisting) overwritten.push(context.name);
			}
		} catch (error) {
			const rollbackFailures: string[] = [];
			for (const name of [...imported].reverse()) {
				const filePath = path.join(this.contextsDir, `${name}.json`);
				try {
					const snapshot = snapshots.get(filePath);
					if (snapshot === undefined) {
						if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
					} else {
						this.#atomicWrite(filePath, snapshot);
					}
				} catch {
					rollbackFailures.push(name);
				}
			}
			await this.listContexts();
			const reason = error instanceof Error ? error.message : String(error);
			if (rollbackFailures.length > 0) {
				throw new ContextError(
					`Context import failed (${reason}). Rollback was incomplete for: ${rollbackFailures.join(", ")}. Inspect those context files before retrying.`,
				);
			}
			throw new ContextError(`Context import failed (${reason}). No context changes were kept.`);
		}

		// 7. Cache refresh
		for (const binding of replacedScimBindings) this.#retireScimBinding(binding);
		await this.listContexts();

		// 8. Refresh active-context state if its backing file was overwritten.
		// importContexts's write loop replaces the on-disk JSON, but #activeContext,
		// Settings.bash.environment (apiUrl/apiToken/namespace), and the cached
		// auth metadata all hold a snapshot from the prior activate() call. Without
		// this step, a successful `/context import --overwrite` that touches the
		// active context leaves the session talking to the wrong tenant with the
		// wrong token until the user restarts or re-activates manually.
		const activeName = this.#activeContext?.name;
		if (activeName && this.#activeTarget?.source !== "local" && overwritten.includes(activeName)) {
			const scope = this.#activeContext && tenantScope(this.#activeContext);
			await this.activate(
				{ name: activeName, source: "global" },
				scope ? { scope } : undefined,
				this.#activeContextCwd,
			);
		}

		return { imported, overwritten, skipped: [] };
	}

	async setEnvVars(name: string, vars: Record<string, string>): Promise<{ sensitive: string[] }> {
		this.#validateContextName(name);
		const context = this.#readContext(name);
		if (!context) throw new ContextError(`Context '${name}' not found.`, name);

		const reservedViolations = Object.keys(vars).filter(k => RESERVED_ENV_KEYS.has(k));
		if (reservedViolations.length > 0) {
			const messages = reservedViolations.map(k => RESERVED_ENV_MESSAGES[k]).join("\n");
			throw new ContextError(messages, name);
		}

		const env = { ...(context.env ?? {}), ...vars };
		const sensitiveSet = new Set(context.sensitiveKeys ?? []);
		const newSensitive: string[] = [];
		for (const key of Object.keys(vars)) {
			if (SECRET_ENV_PATTERNS.test(key) && !sensitiveSet.has(key)) {
				sensitiveSet.add(key);
				newSensitive.push(key);
			}
		}
		// Remove sensitiveKeys entries for keys no longer in env
		const sensitiveKeys = [...sensitiveSet].filter(k => k in env);

		const updated: XCSHContext = {
			...context,
			env,
			sensitiveKeys: sensitiveKeys.length > 0 ? sensitiveKeys : undefined,
		};
		const contextPath = path.join(this.contextsDir, `${name}.json`);
		const previousScimBinding = this.#inlineScimBinding(contextPath);
		this.#atomicWrite(contextPath, JSON.stringify(savedProfile(updated), null, 2));
		this.#retireScimBinding(previousScimBinding);
		this.#contextsCache = this.#contextsCache.map(p => (p.name === name ? updated : p));

		if (this.#activeContext?.name === name && this.#activeTarget?.source === "global") {
			this.#activeContext = { ...this.#activeContext, env: updated.env, sensitiveKeys: updated.sensitiveKeys };
			this.#applyToSettings(this.#activeContext);
		}
		return { sensitive: newSensitive };
	}

	/** Remove environment variables from a context. Also removes them from sensitiveKeys. */
	async unsetEnvVars(name: string, keys: string[]): Promise<{ removed: string[] }> {
		this.#validateContextName(name);
		const context = this.#readContext(name);
		if (!context) throw new ContextError(`Context '${name}' not found.`, name);

		const env = { ...(context.env ?? {}) };
		const removed: string[] = [];
		for (const key of keys) {
			if (key in env) {
				delete env[key];
				removed.push(key);
			}
		}
		if (removed.length === 0) return { removed: [] };

		const keySet = new Set(keys);
		const sensitiveKeys = (context.sensitiveKeys ?? []).filter(k => !keySet.has(k) && k in env);
		const envOrUndefined = Object.keys(env).length > 0 ? env : undefined;

		const updated: XCSHContext = {
			...context,
			env: envOrUndefined,
			sensitiveKeys: sensitiveKeys.length > 0 ? sensitiveKeys : undefined,
		};
		const contextPath = path.join(this.contextsDir, `${name}.json`);
		const previousScimBinding = this.#inlineScimBinding(contextPath);
		this.#atomicWrite(contextPath, JSON.stringify(savedProfile(updated), null, 2));
		this.#retireScimBinding(previousScimBinding);
		this.#contextsCache = this.#contextsCache.map(p => (p.name === name ? updated : p));

		if (this.#activeContext?.name === name && this.#activeTarget?.source === "global") {
			this.#activeContext = { ...this.#activeContext, env: updated.env, sensitiveKeys: updated.sensitiveKeys };
			this.#applyToSettings(this.#activeContext);
		}
		return { removed };
	}

	/** Check the exact saved profile and return public scope without changing runtime selection. */
	async validateSavedContext(selector: string, source: ContextTarget["source"], cwd: string, signal?: AbortSignal) {
		const review = this.prepareActivation(selector, cwd, source);
		if (review.name !== selector) throw new ContextError("Validation requires an exact selector from context list");
		const context = this.resolveTarget(review.target, cwd);
		const validation = await this.validateToken({
			apiUrl: context.apiUrl,
			apiToken: context.apiToken,
			delegatedTenant: context.delegatedTenant,
			timeoutMs: 5000,
			signal,
			updateCache: false,
		});
		if (signal?.aborted) throw new ContextError("Context validation cancelled");
		if (this.prepareActivation(selector, cwd, source).revision !== review.revision)
			throw new ContextError("Saved context changed during validation; retry against the intended profile");
		return {
			selector,
			source,
			apiUrl: review.apiUrl,
			namespace: review.namespace,
			managedTenant: review.managedTenant,
			authStatus: validation.status,
			latencyMs: validation.latencyMs,
		};
	}

	async validateToken(options?: {
		timeoutMs?: number;
		apiUrl?: string;
		apiToken?: string;
		delegatedTenant?: DelegatedTenant;
		signal?: AbortSignal;
		updateCache?: boolean;
	}): Promise<TokenValidationResult> {
		// Readiness belongs to the selected context; API work validates its own admitted credentials.
		const environment = this.#effectiveEnvironment();
		const tenant =
			options && (options.apiUrl !== undefined || options.apiToken !== undefined)
				? options.delegatedTenant
				: this.#activeContext?.delegatedTenant;
		const operatingUrl = options?.apiUrl ?? this.#activeContext?.apiUrl ?? environment[XCSH_API_URL];
		const effectiveUrl = operatingUrl && delegatedApiBase(operatingUrl, tenant);
		const effectiveToken = options?.apiToken ?? environment[XCSH_API_TOKEN];
		if (!effectiveUrl || !effectiveToken) return { status: "unknown" };
		if (
			!this.#activeContext &&
			options?.apiUrl === undefined &&
			options?.apiToken === undefined &&
			(!isEnvironmentApiUrl(effectiveUrl) || !isEnvironmentApiToken(effectiveToken))
		)
			return { status: "unknown" };

		// Ad-hoc mode: caller is validating credentials that DIFFER from the active/effective
		// ones — e.g., `/context show <other>` passes a non-active context's apiUrl/apiToken.
		// In that case, do NOT touch the cached auth state — getStatus() would otherwise report
		// the active context's identity with some other context's latency/status.
		//
		// `/context show` on the ACTIVE context (and `/context show` with no name, which resolves
		// to the active name) also passes explicit creds via handleShow, but those creds match
		// the active/effective ones, so we DO want to refresh the cache — a user running
		// /context show on the active context is explicitly requesting a fresh validation.
		const selected = this.#effectiveEnvironment();
		const activeUrl = selected[XCSH_API_URL];
		const activeToken = selected[XCSH_API_TOKEN];
		const adHoc =
			(options?.apiUrl !== undefined && effectiveUrl !== activeUrl) ||
			(options?.apiToken !== undefined && options.apiToken !== activeToken) ||
			tenant?.tenantId !== this.#activeContext?.delegatedTenant?.tenantId;

		const checkedAt = Date.now();
		const epoch = this.#activationEpoch;
		const shared =
			tenant && operatingUrl
				? await validateDelegatedNamespaces(operatingUrl, effectiveToken, tenant, options)
				: await validateXcshApiCredentials({
						apiUrl: effectiveUrl,
						apiToken: effectiveToken,
						timeoutMs: options?.timeoutMs,
						signal: options?.signal,
						fetch,
					});
		const errorClass: TokenValidationResult["errorClass"] =
			shared.failureReason === "unauthorized" ||
			shared.failureReason === "forbidden" ||
			shared.failureReason === "tenant_mismatch"
				? "credential"
				: shared.failureReason === "redirect" || shared.failureReason === "non_json"
					? "url_not_found"
					: shared.failureReason
						? "network"
						: undefined;
		const result: TokenValidationResult = { ...shared, ...(errorClass ? { errorClass } : {}) };
		const current = this.#effectiveEnvironment();
		if (
			options?.updateCache !== false &&
			!adHoc &&
			epoch === this.#activationEpoch &&
			current[XCSH_API_URL] === effectiveUrl &&
			current[XCSH_API_TOKEN] === effectiveToken &&
			(this.#lastAuthCheckedAt === undefined || checkedAt >= this.#lastAuthCheckedAt)
		) {
			this.#lastAuthLatencyMs = shared.latencyMs;
			this.#lastAuthCheckedAt = checkedAt;
			this.#authStatus = shared.status;
			if (!this.#activeContext && shared.status !== "offline") {
				this.#rejectedEnvironmentCredentials =
					shared.status === "auth_error"
						? environmentCredentialFingerprint(effectiveUrl, effectiveToken)
						: undefined;
			}
		}
		logger.debug("xcsh token validation", {
			status: result.status,
			httpStatus: result.httpStatus,
			latencyMs: result.latencyMs,
			failureReason: result.failureReason,
		});
		return result;
	}

	/**
	 * Validate credentials for a named context without switching the active one.
	 * Uses validateToken's ad-hoc branch (explicit apiUrl + apiToken), so no
	 * cached auth state, namespace cache, or active context is mutated.
	 *
	 * Throws ContextError when the name is invalid, the context is missing, or
	 * the context's schema version is incompatible. Auth failure is not thrown:
	 * it is returned as ValidationResult.status = "auth_error" / "offline".
	 */
	async validateContextByName(name: string): Promise<ValidationResult> {
		this.#validateContextName(name);
		const context = this.#readContext(name);
		if (!context) {
			throw new ContextError(`Context '${name}' not found.`, name);
		}
		const { status, latencyMs, errorClass } = await this.validateToken({
			apiUrl: context.apiUrl,
			apiToken: context.apiToken,
			delegatedTenant: context.delegatedTenant,
		});
		return { context, status, latencyMs, errorClass };
	}

	setNamespace(namespace: string, options?: { restored?: boolean }): void {
		if (!this.#activeContext) {
			throw new ContextError("No active context. Run `/context activate SELECTOR` to select one.");
		}
		if (this.#activeContext.defaultNamespace === namespace) return;
		this.#activeContext = { ...this.#activeContext, defaultNamespace: namespace };
		this.#applyToSettings(this.#activeContext, false, options?.restored);
	}

	#effectiveEnvironment(): Record<string, string> {
		if (this.#activeContext) return contextEnvironment(this.#activeContext);
		return resolveF5Environment({}, this.#requiresContextSelection ? "context" : "environment");
	}

	getEnvironmentCredentialState(): EnvironmentCredentialState {
		if (this.#activeContext) return "none";
		const environment = this.#effectiveEnvironment();
		const url = environment[XCSH_API_URL];
		const token = environment[XCSH_API_TOKEN];
		if (url && !isEnvironmentApiUrl(url)) return "invalid-url";
		if (token && !isEnvironmentApiToken(token)) return "invalid-token";
		if (!url) return token ? "token-only" : "none";
		if (!token) return "url-only";
		return this.#rejectedEnvironmentCredentials &&
			this.#rejectedEnvironmentCredentials === environmentCredentialFingerprint(url, token)
			? "rejected"
			: "usable";
	}

	getStatus(): ContextStatus {
		const environment = this.#effectiveEnvironment();
		const effectiveUrl = environment[XCSH_API_URL];
		const url = effectiveUrl && (this.#activeContext || isEnvironmentApiUrl(effectiveUrl)) ? effectiveUrl : null;
		const credentialSource = this.#activeContext ? "context" : url ? "environment" : "none";
		const tenant = environment[XCSH_TENANT] || (url ? deriveTenantFromUrl(url) : null);
		return {
			activeContextBinding: this.#activeContextBinding,
			activeContextName: this.#activeContext?.name ?? null,
			activeContextSource: this.#activeTarget?.source ?? "global",
			activationGeneration: this.#activationEpoch,
			contextRevision: this.#contextRevision,
			activeContextUrl: this.#activeContext?.apiUrl ?? url,
			activeContextTenant: tenant,
			activeContextSelector: this.#activeContextSelector,
			activeContextScope: this.#activeContext
				? contextScope({
						...this.#activeContext,
						defaultNamespace: environment[XCSH_NAMESPACE] ?? this.#activeContext.defaultNamespace,
					})
				: undefined,
			activeManagedTenant: this.#activeContext?.delegatedTenant?.routeName,
			activeContextRestoreIdentity: this.#activeContext ? contextRestoreIdentity(this.#activeContext) : undefined,
			activeContextNamespace: environment[XCSH_NAMESPACE] ?? null,
			credentialSource,
			authStatus: this.#authStatus,
			isConfigured: credentialSource !== "none",
			authLatencyMs: this.#lastAuthLatencyMs,
			authCheckedAt: this.#lastAuthCheckedAt,
			tokenHealth: this.#computeTokenHealth(),
		};
	}

	/** Sync list of env var keys on the active context, sorted. [] if no active context. */
	getActiveEnvKeys(): string[] {
		return Object.keys(this.#activeContext?.env ?? {}).sort();
	}

	/** Sync set of sensitive env var keys on the active context. Empty set if none. */
	getActiveSensitiveKeys(): ReadonlySet<string> {
		return new Set(this.#activeContext?.sensitiveKeys ?? []);
	}

	/** Sync list of known context names, sorted. [] before the first listContexts()/loadActive(). */
	listContextNamesCached(): string[] {
		return this.#contextsCache.map(p => p.name);
	}

	/** A contextless interactive launch can reach completion before any global profiles have been listed. */
	listContextNamesForCompletion(): string[] {
		if (!this.#contextsListed) this.#refreshContextsCache();
		return this.listContextNamesCached();
	}

	/**
	 * Sync hint for a context name. Used by the `/context activate` completion
	 * to display the tenant URL and a schema-incompatibility badge.
	 * Returns null if the name is not in the cache.
	 * `incompatible` is always set; `schemaVersion` is set only when incompatible.
	 */
	getContextHint(name: string): { apiUrl?: string; incompatible: boolean; schemaVersion?: number } | null {
		const context = this.#contextsCache.find(p => p.name === name);
		if (!context) return null;
		const version = context.version;
		const incompatible = version !== undefined && version !== SAVED_CONNECTION_VERSION;
		return {
			apiUrl: context.apiUrl,
			incompatible,
			...(incompatible ? { schemaVersion: version } : {}),
		};
	}

	/** Sync namespace names from the most recent successful validateToken response, sorted. */
	getCachedNamespaces(): string[] {
		return [...this.#namespacesCache];
	}

	getActiveContextSkillConfig(): { skillDirs: string[]; includeSkills: string[]; excludeSkills: string[] } {
		const ctx = this.#activeContext;
		return {
			skillDirs: ctx?.knowledgeSources?.filter(s => s.type === "skill-dir").map(s => s.url) ?? [],
			includeSkills: ctx?.includeSkills ?? [],
			excludeSkills: ctx?.excludeSkills ?? [],
		};
	}

	maskToken(token: string): string {
		if (token.length <= 4) return "****";
		return `...${token.slice(-4)}`;
	}

	// --- Private helpers ---

	#atomicWrite(filePath: string, content: string): void {
		const tmpPath = `${filePath}.tmp`;
		// Force 0o600 on the tmp file so the atomic rename produces a
		// destination with credential-file permissions. Without this, the
		// tmp inherits process umask (typically 0644), fs.renameSync carries
		// those permissions onto the destination, and any context JSON
		// updated through this helper (setEnvVars, unsetEnvVars, import
		// overwrite) ends up world-readable even though createContext
		// explicitly writes at 0o600. active_context pointer is also
		// tightened — it names the context but carries no credentials, so
		// 0o600 is strictly no worse.
		try {
			fs.writeFileSync(tmpPath, content, { mode: 0o600 });
			fs.renameSync(tmpPath, filePath);
		} finally {
			try {
				if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).isFile()) fs.unlinkSync(tmpPath);
			} catch {
				// The primary write/rename error is more useful than temp cleanup failure.
			}
		}
	}

	#isValidContextName(name: string): boolean {
		return isContextId(name);
	}

	#validateContextName(name: string): void {
		if (!this.#isValidContextName(name)) {
			throw new ContextError(
				`Invalid saved context ID. Run the offline context converter for older profiles.`,
				name,
			);
		}
	}

	#readActiveContextName(): string | null {
		try {
			if (!fs.existsSync(this.activeContextPath)) return null;
			const name = fs.readFileSync(this.activeContextPath, "utf-8").trim();
			if (!name) return null;
			// Validate to prevent path traversal from crafted active_context files
			if (!isContextId(name)) {
				logger.warn("xcsh active_context contains invalid name", { name });
				return null;
			}
			return name;
		} catch {
			return null;
		}
	}

	/**
	 * Field-shape check for a parsed context object. Returns a normalized
	 * XCSHContext when obj passes the same rules #readContext enforces on disk
	 * reads, or null when a required field is missing/wrong-typed.
	 *
	 * Used by #readContext (canonical name = filename) and by importContexts
	 * (canonical name = obj.name, which the caller must already have validated
	 * via #isValidContextName).
	 *
	 * Side effect: logger.warn on failure, matching #readContext's original
	 * behavior so existing log-assertion tests continue to pass.
	 */
	#validateContextShape(obj: unknown, canonicalName: string): XCSHContext | null {
		if (!obj || typeof obj !== "object") {
			logger.warn("xcsh context is not an object", { name: canonicalName });
			return null;
		}
		const parsed = obj as Record<string, unknown>;
		if (parsed.id !== canonicalName || !isSavedXcConnection(parsed)) return null;

		if (
			!parsed.apiUrl ||
			typeof parsed.apiUrl !== "string" ||
			!parsed.apiToken ||
			typeof parsed.apiToken !== "string"
		) {
			logger.warn("xcsh context missing or invalid required fields", { name: canonicalName });
			return null;
		}
		if (!httpsOrigin(parsed.apiUrl)) return null;

		let env: Record<string, string> | undefined;
		if (parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)) {
			env = {};
			for (const [k, v] of Object.entries(parsed.env)) {
				if (typeof v !== "string") continue;
				if (RESERVED_ENV_KEYS.has(k)) {
					// Resolve the corresponding top-level field to detect value mismatches
					let topLevelValue: string | undefined;
					switch (k) {
						case XCSH_NAMESPACE:
							topLevelValue = typeof parsed.defaultNamespace === "string" ? parsed.defaultNamespace : undefined;
							break;
						case XCSH_API_URL:
							topLevelValue = typeof parsed.apiUrl === "string" ? parsed.apiUrl : undefined;
							break;
						case XCSH_API_TOKEN:
							topLevelValue = typeof parsed.apiToken === "string" ? parsed.apiToken : undefined;
							break;
						default:
							topLevelValue = undefined;
							break; // XCSH_TENANT: derived, no stored top-level field
					}
					// Warn on mismatch OR when there is no top-level field to compare (XCSH_TENANT)
					if (topLevelValue === undefined || v !== topLevelValue) {
						logger.warn("xcsh context env contains reserved key — stripping", {
							name: canonicalName,
							key: k,
							envValue: SECRET_ENV_PATTERNS.test(k) ? "[redacted]" : v,
							topLevelValue: SECRET_ENV_PATTERNS.test(k) ? "[redacted]" : (topLevelValue ?? "(derived)"),
						});
					}
					continue;
				}
				env[k] = v;
			}
			if (Object.keys(env).length === 0) env = undefined;
		}

		let sensitiveKeys: string[] | undefined;
		if (Array.isArray(parsed.sensitiveKeys) && env) {
			const filtered = parsed.sensitiveKeys.filter((k: unknown): k is string => typeof k === "string" && k in env);
			sensitiveKeys = filtered.length > 0 ? filtered : undefined;
		}

		let knowledgeSources: KnowledgeSource[] | undefined;
		if (Array.isArray(parsed.knowledgeSources)) {
			const validTypes = new Set(["llms-txt", "skill-dir", "docs-site"]);
			const filtered = (parsed.knowledgeSources as unknown[]).filter((s): s is KnowledgeSource => {
				if (!s || typeof s !== "object") return false;
				const entry = s as Record<string, unknown>;
				if (typeof entry.url !== "string") return false;
				if ("type" in entry && !validTypes.has(entry.type as string)) return false;
				return true;
			});
			knowledgeSources = filtered.length > 0 ? filtered : undefined;
		}

		let includeSkills: string[] | undefined;
		if (Array.isArray(parsed.includeSkills)) {
			const filtered = (parsed.includeSkills as unknown[]).filter((s): s is string => typeof s === "string");
			includeSkills = filtered.length > 0 ? filtered : undefined;
		}

		let excludeSkills: string[] | undefined;
		if (Array.isArray(parsed.excludeSkills)) {
			const filtered = (parsed.excludeSkills as unknown[]).filter((s): s is string => typeof s === "string");
			excludeSkills = filtered.length > 0 ? filtered : undefined;
		}

		return {
			name: canonicalName,
			kind: "connection",
			...(parsed.delegatedAccess === true ? { delegatedAccess: true as const } : {}),
			apiUrl: parsed.apiUrl,
			apiToken: parsed.apiToken,
			defaultNamespace: "default",
			env,
			sensitiveKeys,
			knowledgeSources,
			includeSkills,
			excludeSkills,
			version: typeof parsed.version === "number" ? parsed.version : undefined,
			metadata:
				parsed.metadata && typeof parsed.metadata === "object" && !Array.isArray(parsed.metadata)
					? (parsed.metadata as XCSHContext["metadata"])
					: undefined,
		};
	}

	#readContext(name: string): XCSHContext | null {
		const filePath = path.join(this.contextsDir, `${name}.json`);
		try {
			if (!fs.existsSync(filePath)) {
				logger.warn("xcsh context file not found", { name, path: filePath });
				return null;
			}
			const content = fs.readFileSync(filePath, "utf-8");
			const parsed = JSON.parse(content);
			const context = parsed?.id === name ? this.#validateContextShape(parsed, name) : null;
			// Heal pre-existing files whose apiUrl carries a path/query/trailing slash.
			if (context && typeof context.apiUrl === "string") {
				return { ...context, apiUrl: normalizeApiUrl(context.apiUrl) };
			}
			return context;
		} catch (err) {
			logger.warn("xcsh context read error", { name, error: String(err) });
			return null;
		}
	}

	#listContextFiles(): string[] {
		try {
			if (!fs.existsSync(this.contextsDir)) return [];
			return fs.readdirSync(this.contextsDir).filter(f => f.endsWith(".json"));
		} catch {
			return [];
		}
	}

	#applyToSettings(context: XCSHContext | undefined, reapplied = false, restored = false): void {
		this.#contextRevision += 1;
		if (context) this.#requiresContextSelection = false;
		// Applied context owns F5 configuration; preserve unrelated runtime settings.
		const existing = (Settings.instance.get("bash.environment") ?? {}) as Record<string, string>;
		// Preserve runtime settings (HTTP_PROXY, PATH, locale, etc.) and clear
		// previous F5 values before applying the new context.
		const merged: Record<string, string> = {};
		for (const [key, value] of Object.entries(existing)) {
			if (!isF5ContextEnvKey(key)) merged[key] = value;
		}
		const authority = context || this.#requiresContextSelection ? "context" : "environment";
		Object.assign(merged, resolveF5Environment(context ? contextEnvironment(context) : {}, "context"));

		Settings.instance.override("bash.environment", merged);
		Settings.instance.override("xcsh.sensitiveKeys", context?.sensitiveKeys ?? []);
		Settings.instance.override("xcsh.contextSource", this.#activeTarget?.source ?? "global");
		Settings.instance.override("xcsh.contextAuthority", authority);
		try {
			this.#activeScimBinding =
				context && this.#activeTarget
					? this.#getScimBinding(this.#activeTarget, this.#activeContextCwd ?? getProjectDir(), context).revision
					: undefined;
		} catch {
			this.#activeScimBinding = undefined;
		}
		setContextExecutionScimBinding(Settings.instance, this.#activeScimBinding);
		setContextExecutionDelegatedTenant(Settings.instance, merged[XCSH_API_URL], context?.delegatedTenant);
		refreshConnectedAccount(Settings.instance, merged, this.#activeTarget?.source ?? "global", reapplied);

		// Notify listeners (e.g. obfuscator refresh) about the context change.
		const next = captureNextContextExecution(Settings.instance);
		runWithContextExecution(next, () => {
			for (const cb of ContextService.#onContextChangeListeners) cb(context, restored);
		});
	}
}
