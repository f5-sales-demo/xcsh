import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	getProjectDir,
	getXCSHConfigDir,
	getXCSHDefaultContextPath,
	isContextId,
	logger,
	newContextId,
	SAVED_CONNECTION_VERSION,
	type SavedXcConnection,
} from "@f5-sales-demo/pi-utils";
import { validateXcshApiCredentials, type XcshAuthValidationFailure } from "@f5-sales-demo/pi-utils/xcsh-auth";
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
import { isSavedContextToken, savedContextOrigin, validateSavedContextRecord } from "./saved-context-schema";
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
	isSensitiveEnvKey,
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
	/** Saved profile UUID. */
	name: string;
}
export interface ContextChoice {
	target: ContextTarget;
	context?: XCSHContext;
	error?: string;
	file?: string;
	duplicates?: string[];
}

export interface ContextChoiceListing {
	choices: ContextChoice[];
	unreadable?: string;
}

export function profileDirectoryWarnings(listing: ContextChoiceListing): string[] {
	return listing.unreadable ? [`Check read access to the profile directory ${listing.unreadable}.`] : [];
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

export function contextProfileScope(context: Pick<XCSHContext, "apiUrl">): string {
	return contextScope({ apiUrl: context.apiUrl });
}

export function contextSelector(context: Pick<XCSHContext, "apiUrl" | "name">): string {
	return `${contextProfileScope(context)}@${context.name}`;
}

function contextMatchesSelector(context: XCSHContext, selector: string): boolean {
	return (
		selector === context.name ||
		selector === context.apiUrl ||
		selector === contextProfileScope(context) ||
		selector === contextSelector(context)
	);
}

/** Use a short tenant selector when it identifies exactly one profile. */
export function contextSelectionCommands({ choices }: ContextChoiceListing) {
	const counts = new Map<string, number>();
	const available = choices.flatMap(({ context, target }) => {
		if (!context) return [];
		const scope = contextProfileScope(context);
		counts.set(scope, (counts.get(scope) ?? 0) + 1);
		return [{ context, target, scope }];
	});
	return available.map(({ context, target, scope }) => {
		const needsId = counts.get(scope)! > 1;
		const exactValue = contextSelector(context);
		const peers = available.filter(peer => peer.scope === scope && peer.target.name !== target.name);
		let prefixLength = 8;
		while (peers.some(peer => peer.target.name.startsWith(target.name.slice(0, prefixLength)))) prefixLength++;
		return {
			context,
			target,
			scope,
			value: needsId ? exactValue : scope,
			exactValue,
			needsId,
			idPrefix: target.name.slice(0, prefixLength),
		};
	});
}

function savedProfile(context: XCSHContext): SavedXcConnection {
	const {
		name: id,
		kind: _kind,
		delegatedTenant: _scope,
		defaultNamespace: _namespace,
		version: _version,
		...fields
	} = context;
	return { ...fields, id, kind: "connection", version: SAVED_CONNECTION_VERSION };
}

function sameSavedProfile(a: XCSHContext, b: XCSHContext): boolean {
	return isDeepStrictEqual(JSON.parse(JSON.stringify(savedProfile(a))), JSON.parse(JSON.stringify(savedProfile(b))));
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

function environmentCredentialFingerprint(url: string, token: string): string {
	return createHash("sha256")
		.update(JSON.stringify([url, token]))
		.digest("hex");
}

function readSavedFile(file: string): string | null {
	let descriptor: number;
	try {
		descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		if (!fs.fstatSync(descriptor).isFile()) throw new Error("Expected a regular file.");
		return fs.readFileSync(descriptor, "utf8");
	} finally {
		fs.closeSync(descriptor);
	}
}

function credentialPair(context: Pick<XCSHContext, "apiUrl" | "apiToken">): string {
	return JSON.stringify([context.apiUrl, context.apiToken]);
}

function profilesByCredential(contexts: Iterable<XCSHContext>): Map<string, XCSHContext[]> {
	const pairs = new Map<string, XCSHContext[]>();
	for (const context of contexts) {
		const key = credentialPair(context);
		const group = pairs.get(key) ?? [];
		group.push(context);
		pairs.set(key, group);
	}
	return pairs;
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

export class DuplicateContextError extends ContextError {
	readonly profiles: readonly Pick<XCSHContext, "apiUrl" | "name">[];

	constructor(profiles: readonly XCSHContext[]) {
		super(`Duplicate credentials. Existing profiles: ${profiles.map(contextSelector).join(", ")}.`);
		this.profiles = profiles.map(({ name, apiUrl }) => ({ name, apiUrl }));
	}
}

export class ContextService {
	static #instance: ContextService | null = null;
	#onContextChangeListeners = new Set<(context: XCSHContext | undefined, restored?: boolean) => void>();
	#onAuthStatusChangeListeners = new Set<(prev: AuthStatus, current: AuthStatus) => void>();
	#onTokenHealthChangeListeners = new Set<(prev: TokenHealth, current: TokenHealth) => void>();

	static onContextChange(cb: Parameters<ContextService["onContextChange"]>[0]): void {
		ContextService.instance.onContextChange(cb);
	}
	static offContextChange(cb: Parameters<ContextService["offContextChange"]>[0]): void {
		ContextService.instance.offContextChange(cb);
	}
	static onAuthStatusChange(cb: Parameters<ContextService["onAuthStatusChange"]>[0]): void {
		ContextService.instance.onAuthStatusChange(cb);
	}
	static offAuthStatusChange(cb: Parameters<ContextService["offAuthStatusChange"]>[0]): void {
		ContextService.instance.offAuthStatusChange(cb);
	}
	static onTokenHealthChange(cb: Parameters<ContextService["onTokenHealthChange"]>[0]): void {
		ContextService.instance.onTokenHealthChange(cb);
	}
	static offTokenHealthChange(cb: Parameters<ContextService["offTokenHealthChange"]>[0]): void {
		ContextService.instance.offTokenHealthChange(cb);
	}

	onContextChange(cb: (context: XCSHContext | undefined, restored?: boolean) => void): void {
		this.#onContextChangeListeners.add(cb);
	}
	offContextChange(cb: (context: XCSHContext | undefined, restored?: boolean) => void): void {
		this.#onContextChangeListeners.delete(cb);
	}
	onAuthStatusChange(cb: (prev: AuthStatus, current: AuthStatus) => void): void {
		this.#onAuthStatusChangeListeners.add(cb);
	}
	offAuthStatusChange(cb: (prev: AuthStatus, current: AuthStatus) => void): void {
		this.#onAuthStatusChangeListeners.delete(cb);
	}
	onTokenHealthChange(cb: (prev: TokenHealth, current: TokenHealth) => void): void {
		this.#onTokenHealthChangeListeners.add(cb);
	}
	offTokenHealthChange(cb: (prev: TokenHealth, current: TokenHealth) => void): void {
		this.#onTokenHealthChangeListeners.delete(cb);
	}

	#configDir: string;
	#activeContextSelector?: string;
	#activeContext: XCSHContext | null = null;
	#activeTarget: ContextTarget | null = null;
	#activeContextBinding?: TenantSessionBinding;
	#activeScimBinding?: string;
	#previousTarget: ContextTarget | null = null;
	#previousScope?: XcTenantScope;
	#previousOrigin?: string;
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

	private constructor(
		configDir: string,
		private readonly sessionSettings?: Settings,
	) {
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
				for (const cb of this.#onAuthStatusChangeListeners) {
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
				for (const cb of this.#onTokenHealthChangeListeners) {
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

	static forSettings(settings: Settings, configDir = getXCSHConfigDir()): ContextService {
		return new ContextService(configDir, settings);
	}

	/** Initialize profile inventory without selecting or probing a tenant. */
	static async getOrInit(configDir?: string): Promise<ContextService> {
		if (ContextService.#instance) return ContextService.#instance;
		const service = ContextService.init(configDir ?? getXCSHConfigDir());
		await service.listContexts();
		return service;
	}

	/**
	 * Return the values of env vars marked as sensitive in the active context.
	 * Safe to call before init — returns empty array if no context is loaded.
	 */
	getSensitiveContextValues(): string[] {
		const context = this.#activeContext;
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
	}

	get previousContextName(): string | null {
		return this.#previousContextName;
	}

	get activeTarget(): ContextTarget | null {
		return this.#activeTarget ? { ...this.#activeTarget } : null;
	}

	/** The operating credentials of the applied profile, independent of managed route. */
	get appliedDelegatedConnection(): Pick<XCSHContext, "name" | "apiUrl" | "apiToken"> | undefined {
		if (!this.#activeTarget || !this.#activeContext?.delegatedAccess) return undefined;
		const { name, apiUrl, apiToken } = this.#activeContext;
		return { name, apiUrl, apiToken };
	}

	restoreSavedTarget(binding: {
		name: string;
		owner?: TenantSessionBinding;
		route?: string;
	}): { target: ContextTarget } & RestoreContextOptions {
		const { name, owner, route } = binding;
		if (!owner || owner.profileId !== name) throw new ContextError("This session has no verified XC tenant binding.");
		const managed = owner.tenant?.kind === "managed" && { routeName: route, tenantId: owner.tenant.tenantId };
		if (owner.tenant?.kind === "managed" && !isDelegatedTenant(managed))
			throw new ContextError("This session has no verified managed tenant route.");
		const scope = isDelegatedTenant(managed) ? { kind: "managed" as const, ...managed } : undefined;
		return { target: { name }, expectedBinding: owner, scope };
	}

	#resolveSavedTarget(target: ContextTarget) {
		const file = this.targetPath(target);
		try {
			const raw = readSavedFile(file);
			const context = raw === null ? undefined : this.#validateContextShape(JSON.parse(raw), target.name);
			if (context && raw !== null) return { context, file, raw };
		} catch {
			// JSON parser and file errors can contain untrusted profile data.
		}
		throw new ContextError(`Profile '${target.name}' was not found or is invalid. Run /context list.`);
	}

	resolveTarget(target: ContextTarget): XCSHContext {
		return this.#resolveSavedTarget(target).context;
	}

	reviewTarget(target: ContextTarget): { context: XCSHContext; raw: string } {
		return this.#resolveSavedTarget(target);
	}

	#getScimBinding(target: ContextTarget, expected?: { apiUrl: string; apiToken: string }): ScimBinding {
		const { context, file } = this.#resolveSavedTarget(target);
		const origin = context.apiUrl;
		const binding = scimBinding(file, origin);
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
		if (!binding) return;
		try {
			new ScimCredentialStore(this.#configDir).remove(binding);
		} catch {
			logger.warn("Could not remove the SCIM credential for a replaced profile revision.");
		}
	}

	getScimCredential(
		target: ContextTarget,
		expected: { apiUrl: string; apiToken: string },
	): { origin: string; token: string } {
		const binding = this.#getScimBinding(target, expected);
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

	async manageScim(target: ContextTarget, action: "set" | "validate" | "remove", token?: string): Promise<unknown> {
		const store = new ScimCredentialStore(this.#configDir);
		switch (action) {
			case "set":
				if (!isScimToken(token)) throw new ContextError("Token stdin must contain one valid SCIM Bearer token.");
				this.#withProfileLock(() => store.write(this.#getScimBinding(target), token));
				return { target, saved: true };
			case "remove":
				this.#withProfileLock(() => store.remove(this.#getScimBinding(target)));
				return { target, removed: true };
			case "validate": {
				const binding = this.#getScimBinding(target);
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

	async listChoices(): Promise<ContextChoice[]> {
		const listing = this.inspectChoices();
		if (listing.unreadable) throw new ContextError("Cannot read the saved profile directory.");
		return listing.choices;
	}

	inspectChoices(): ContextChoiceListing {
		const choices: ContextChoice[] = [];
		let files: string[];
		try {
			files = fs.readdirSync(this.contextsDir);
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT"
				? { choices }
				: { choices, unreadable: this.contextsDir };
		}
		for (const file of files.filter(file => file.endsWith(".json")).sort()) {
			const name = file.slice(0, -5);
			// Escape control characters in filenames displayed by the CLI or TUI.
			const target = { name: isContextId(name) ? name : JSON.stringify(name).slice(1, -1) };
			if (!isContextId(name)) {
				choices.push({ target, error: "Invalid profile filename. Expected a UUID.", file: JSON.stringify(file) });
				continue;
			}
			try {
				choices.push({ target, context: this.resolveTarget(target) });
			} catch {
				choices.push({ target, error: "Unreadable or invalid v4 profile.", file });
			}
		}
		const pairs = profilesByCredential(choices.flatMap(({ context }) => (context ? [context] : [])));
		for (const choice of choices) {
			if (!choice.context) continue;
			const duplicates = pairs.get(credentialPair(choice.context))!;
			if (duplicates.length > 1)
				choice.duplicates = duplicates.filter(peer => peer.name !== choice.target.name).map(contextSelector);
		}
		return { choices };
	}

	selectTarget(selector: string): ContextTarget {
		return { name: this.selectProfile(selector).name };
	}

	selectProfile(selector: string): XCSHContext {
		const listing = this.inspectChoices();
		if (listing.unreadable) throw new ContextError("Cannot read the saved profile directory.");
		const matches = listing.choices.filter(({ context }) => context && contextMatchesSelector(context, selector));
		if (matches.length > 1)
			throw new ContextError(
				`Ambiguous context. Choose ${matches.map(choice => contextSelector(choice.context!)).join(", ")}.`,
			);
		if (!matches[0]) throw new ContextError("Context not found or invalid. Run /context list.");
		return matches[0].context!;
	}

	#readDefault(): { id: string; origin: string } | null {
		try {
			const raw = readSavedFile(this.defaultContextPath);
			if (raw === null) return null;
			const record = JSON.parse(raw);
			if (
				isContextId(record?.id) &&
				typeof record.origin === "string" &&
				savedContextOrigin(record.origin) === record.origin
			)
				return record;
		} catch {
			// Treat malformed and unreadable selections as unavailable.
		}
		throw new ContextError("Saved default is invalid. Use xcsh context default SELECTOR or --clear.");
	}

	getDefault(): { id: string; selector: string; origin: string } | null {
		const record = this.#readDefault();
		if (!record) return null;
		const context = this.resolveTarget({ name: record.id });
		if (context.apiUrl !== record.origin)
			throw new ContextError("The default profile endpoint changed. Set the default again or clear it.");
		return { id: record.id, selector: contextSelector(context), origin: record.origin };
	}

	setDefault(selector: string | null): ReturnType<ContextService["getDefault"]> {
		return this.#withProfileLock(() => {
			if (selector === null) {
				fs.rmSync(this.defaultContextPath, { force: true });
				return null;
			}
			const profile = this.selectProfile(selector);
			this.#commitFiles(
				new Map([[this.defaultContextPath, JSON.stringify({ id: profile.name, origin: profile.apiUrl })]]),
			);
			return { id: profile.name, selector: contextSelector(profile), origin: profile.apiUrl };
		});
	}

	/** A standalone command uses an explicit selector, the default, or the process environment. */
	async activateSavedSelection(cwd = getProjectDir(), selector?: string): Promise<XCSHContext | null> {
		try {
			if (selector !== undefined) return await this.activate(selector, undefined, cwd);
			const record = this.#readDefault();
			return record ? await this.activate({ name: record.id }, { expectedOrigin: record.origin }, cwd) : null;
		} catch (error) {
			this.clearRestoredContext(true);
			throw error;
		}
	}

	/** Shared preflight for CLI and interactive drafts, repeated when a write commits. */
	checkConnectionCredentials(apiUrl: string, apiToken: string, except?: string): XCSHContext[] {
		const origin = savedContextOrigin(apiUrl);
		if (!origin) throw new ContextError("Tenant URL must be HTTPS without embedded credentials.");
		if (!isSavedContextToken(apiToken)) throw new ContextError("Enter a valid raw API token.");
		return this.#inventory().filter(
			profile => profile.name !== except && profile.apiUrl === origin && profile.apiToken === apiToken,
		);
	}

	/** Save a draft against the exact bytes read before verifying credentials. */
	async saveTarget(target: ContextTarget, context: XCSHContext, expected: string | null): Promise<void> {
		this.#validateContextName(target.name);
		if (context.name !== target.name) throw new ContextError("Saved profile ID cannot change.");
		const payload = this.#validateContextShape(savedProfile(context), target.name);
		if (!payload) throw new ContextError("Invalid v4 profile configuration.");
		this.#withProfileLock(() => {
			const file = this.targetPath(target);
			const current = readSavedFile(file);
			if (current !== expected)
				throw new ContextError("Saved context changed. Reopen the editor to review the current values.");
			const prior = current === null ? undefined : this.resolveTarget(target);
			if (prior && prior.apiUrl !== payload.apiUrl && prior.apiToken === payload.apiToken)
				throw new ContextError("Provide a new API token when changing the tenant endpoint.");
			const duplicate = this.checkConnectionCredentials(payload.apiUrl, payload.apiToken, target.name);
			if (duplicate.length && (!prior || credentialPair(prior) !== credentialPair(payload)))
				throw new DuplicateContextError(duplicate);
			if (prior && sameSavedProfile(prior, payload)) return;
			const oldBinding = current === null ? undefined : this.#inlineScimBinding(file, current);
			this.#commitFiles(new Map([[file, JSON.stringify(savedProfile(payload), null, 2)]]));
			this.#retireScimBinding(oldBinding);
		});
		await this.listContexts();
	}

	targetPath(target: ContextTarget): string {
		this.#validateContextName(target.name);
		return path.join(this.contextsDir, `${target.name}.json`);
	}

	get contextsDir(): string {
		return path.join(this.#configDir, "contexts");
	}

	get defaultContextPath(): string {
		return getXCSHDefaultContextPath(this.#configDir);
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

	prepareActivation(selector: string): {
		target: ContextTarget;
		name: string;
		apiUrl: string;
		namespace: string;
		managedTenant?: string;
		revision: string;
	} {
		const context = this.selectProfile(selector);
		const target = { name: context.name };
		const file = this.targetPath(target);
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
		expectedOrigin?: string,
	): Promise<PreparedTenantContext> {
		return this.#prepareContextActivation(target, { scope, expectedOrigin }, cwd, true);
	}

	async #prepareContextActivation(
		nameOrTarget: string | ContextTarget,
		options: ContextActivationOptions | undefined,
		cwd: string,
		verifyOperating = false,
	): Promise<PreparedTenantContext> {
		const selected = typeof nameOrTarget === "string" ? this.selectProfile(nameOrTarget) : undefined;
		const target = typeof nameOrTarget === "string" ? { name: selected!.name } : nameOrTarget;
		const name = target.name;
		// Self-heal: activate called before listing the saved profiles. Populate cache.
		if (this.#contextsCache.length === 0) {
			await this.listContexts();
		}

		this.#validateContextName(name);
		const saved = this.#resolveSavedTarget(target);
		let { context } = saved;
		if (selected && context.apiUrl !== selected.apiUrl)
			throw new ContextError("Saved profile endpoint changed. Select the intended profile again.");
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
		const binding = createTenantSessionBinding(cwd, target.name, context.apiUrl, tenantScope(context));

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
			const latest = this.#resolveSavedTarget(target);
			if (this.#activationRevision(latest.context, latest.file) !== revision)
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
					(this.#activeContext.name !== name || !sameTenantSessionBinding(binding, this.#activeContextBinding))
				) {
					this.#rememberPreviousContext();
				}
				this.#activeContext = selected;
				this.#activeContextSelector = contextSelector(selected);
				this.#activeTarget = target;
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
		const binding = this.#activeContextBinding;
		const previousTarget = this.#previousTarget;
		const previousName = this.#previousContextName;
		const previousScope = this.#previousScope;
		const previousOrigin = this.#previousOrigin;
		const unavailable = this.#requiresContextSelection;
		return () => {
			this.#activeContext = context;
			this.#activeContextSelector = selector;
			this.#activeTarget = target;
			this.#activeContextBinding = binding;
			this.#previousTarget = previousTarget;
			this.#previousContextName = previousName;
			this.#previousScope = previousScope;
			this.#previousOrigin = previousOrigin;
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

	previousTenantSelection(): { target: ContextTarget; scope: XcTenantScope; expectedOrigin?: string } | undefined {
		if (this.#previousTarget && this.#previousScope) {
			return {
				target: { ...this.#previousTarget },
				scope: { ...this.#previousScope },
				expectedOrigin: this.#previousOrigin,
			};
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
		this.#previousOrigin = this.#activeContext.apiUrl;
	}

	async activatePrevious(cwd = getProjectDir()): Promise<XCSHContext> {
		if (!this.#previousContextName) {
			throw new ContextError("No previous context. Switch contexts first with /context activate SELECTOR.");
		}
		return this.activate(
			this.#previousTarget ?? { name: this.#previousContextName },
			{ scope: this.#previousScope, expectedOrigin: this.#previousOrigin },
			cwd,
		);
	}

	async listContexts(): Promise<XCSHContext[]> {
		this.#refreshContextsCache();
		return [...this.#contextsCache];
	}

	#inventory(): XCSHContext[] {
		const listing = this.inspectChoices();
		if (listing.unreadable) throw new ContextError("Cannot read the saved profile directory.");
		return listing.choices.flatMap(({ context }) => (context ? [context] : []));
	}

	#refreshContextsCache(): void {
		this.#contextsCache = this.#inventory();
		this.#contextsListed = true;
	}

	async createContext(
		context: Omit<XCSHContext, "metadata" | "version" | "name">,
		name = newContextId(),
	): Promise<XCSHContext> {
		const target = { name };
		await this.saveTarget(target, { ...context, name, metadata: { createdAt: new Date().toISOString() } }, null);
		return this.resolveTarget(target);
	}

	async deleteContext(name: string): Promise<void> {
		const file = this.targetPath({ name });
		this.#withProfileLock(() => {
			const original = readSavedFile(file);
			if (original === null) throw new ContextError(`Profile '${name}' was not found.`);
			const binding = this.#inlineScimBinding(file, original);
			fs.unlinkSync(file);
			this.#retireScimBinding(binding);
		});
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
				p.apiToken = "••••";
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
					for (const k of Object.keys(p.env)) {
						if (sensitive.has(k) || SECRET_ENV_PATTERNS.test(k)) {
							p.env[k] = "••••";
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

	async importContexts(bundle: unknown, opts: { overwrite: boolean }): Promise<ImportResult> {
		if (!bundle || typeof bundle !== "object" || Array.isArray(bundle))
			throw new ContextError("Import bundle must be a JSON object.");
		const { version, tokensMasked, contexts } = bundle as Record<string, unknown>;
		if (version !== CURRENT_EXPORT_VERSION || typeof tokensMasked !== "boolean" || !Array.isArray(contexts))
			throw new ContextError(
				`Invalid import bundle. Expected version ${CURRENT_EXPORT_VERSION}, tokensMasked, and contexts.`,
			);
		if (tokensMasked) throw new ContextError("Bundle contains masked tokens. Re-export with --include-token.");

		const proposed = new Map<string, XCSHContext>();
		for (const [index, raw] of contexts.entries()) {
			const id = raw?.id;
			const profile = isContextId(id) && this.#validateContextShape(raw, id);
			if (!profile)
				throw new ContextError(`Import entry ${index + 1} is an invalid profile. Expected a v4 connection.`);
			if (proposed.has(id)) throw new ContextError(`Import bundle contains duplicate profile ID ${id}.`);
			proposed.set(id, profile);
		}
		const result = this.#withProfileLock(() => {
			const inventory = new Map(this.#inventory().map(profile => [profile.name, profile]));
			const next = new Map(inventory);
			const changes = new Map<string, string>();
			const oldBindings: ScimBinding[] = [];
			const result: ImportResult = { imported: [], overwritten: [], skipped: [] };
			for (const [id, profile] of proposed) {
				const file = this.targetPath({ name: id });
				const raw = readSavedFile(file);
				const prior = inventory.get(id);
				if (prior && sameSavedProfile(prior, profile)) {
					result.skipped.push(id);
					continue;
				}
				if (raw !== null && !opts.overwrite)
					throw new ContextError(`Profile '${id}' exists. Use --overwrite to replace it.`);
				if (prior && prior.apiUrl !== profile.apiUrl && prior.apiToken === profile.apiToken)
					throw new ContextError(`Profile '${id}' requires a new API token when changing its endpoint.`);
				const binding = raw === null ? undefined : this.#inlineScimBinding(file, raw);
				if (binding) oldBindings.push(binding);
				next.set(id, profile);
				changes.set(file, JSON.stringify(savedProfile(profile), null, 2));
				(raw === null ? result.imported : result.overwritten).push(id);
			}

			// An unrelated import can proceed while the user corrects existing duplicates.
			for (const group of profilesByCredential(next.values()).values()) {
				if (
					group.length > 1 &&
					group.some(profile => {
						const prior = inventory.get(profile.name);
						return !prior || credentialPair(prior) !== credentialPair(profile);
					})
				)
					throw new DuplicateContextError(group);
			}
			this.#commitFiles(changes);
			for (const binding of oldBindings) this.#retireScimBinding(binding);
			return result;
		});
		await this.listContexts();
		return result;
	}

	async setEnvVars(
		nameOrTarget: string | ContextTarget,
		vars: Record<string, string>,
	): Promise<{ sensitive: string[] }> {
		const { sensitive } = await this.updateEnvironment(
			typeof nameOrTarget === "string" ? { name: nameOrTarget } : nameOrTarget,
			vars,
			[],
		);
		return { sensitive };
	}

	async unsetEnvVars(nameOrTarget: string | ContextTarget, keys: string[]): Promise<{ removed: string[] }> {
		const { removed } = await this.updateEnvironment(
			typeof nameOrTarget === "string" ? { name: nameOrTarget } : nameOrTarget,
			{},
			keys,
		);
		return { removed };
	}

	async updateEnvironment(target: ContextTarget, vars: Record<string, string>, keys: string[]) {
		const violations = Object.keys(vars).filter(key => RESERVED_ENV_KEYS.has(key));
		if (violations.length) throw new ContextError(violations.map(key => RESERVED_ENV_MESSAGES[key]).join("\n"));
		const { context, raw } = this.reviewTarget(target);
		const sensitive = Object.keys(vars).filter(
			key => isSensitiveEnvKey(key) && !context.sensitiveKeys?.includes(key),
		);
		const removed = keys.filter(key => Object.hasOwn(context.env ?? {}, key));
		if (Object.keys(vars).length || removed.length)
			await this.#saveTargetEnvironment(target, context, vars, removed, raw);
		return { sensitive, removed };
	}

	async #saveTargetEnvironment(
		target: ContextTarget,
		context: XCSHContext,
		vars: Record<string, string>,
		unset: string[],
		original: string,
	): Promise<void> {
		const env = { ...context.env, ...vars };
		for (const key of unset) delete env[key];
		const sensitiveKeys = [
			...new Set([...(context.sensitiveKeys ?? []), ...Object.keys(vars).filter(isSensitiveEnvKey)]),
		].filter(key => Object.hasOwn(env, key));
		await this.saveTarget(
			target,
			{
				...context,
				env: Object.keys(env).length ? env : undefined,
				sensitiveKeys: sensitiveKeys.length ? sensitiveKeys : undefined,
			},
			original,
		);
		if (
			this.#activeContext?.name === target.name &&
			this.#activeContext.apiUrl === context.apiUrl &&
			this.#activeContext.apiToken === context.apiToken
		) {
			this.#activeContext = { ...this.#activeContext, env, sensitiveKeys };
			this.#applyToSettings(this.#activeContext);
		}
	}

	/** Check the exact saved profile and return public scope without changing runtime selection. */
	async validateSavedContext(selector: string, signal?: AbortSignal) {
		const review = this.prepareActivation(selector);
		if (review.name !== selector && review.target.name !== selector)
			throw new ContextError("Validation requires an exact selector from context list");
		const context = this.resolveTarget(review.target);
		const validation = await this.validateToken({
			apiUrl: context.apiUrl,
			apiToken: context.apiToken,
			delegatedTenant: context.delegatedTenant,
			timeoutMs: 5000,
			signal,
			updateCache: false,
		});
		if (signal?.aborted) throw new ContextError("Context validation cancelled");
		if (this.prepareActivation(selector).revision !== review.revision)
			throw new ContextError("Saved context changed during validation; retry against the intended profile");
		return {
			selector,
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
			(!isEnvironmentApiUrl(effectiveUrl) || !isSavedContextToken(effectiveToken))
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
		const context = this.resolveTarget({ name });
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
		if (token && !isSavedContextToken(token)) return "invalid-token";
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

	/** Sync list of known context names, sorted. [] before the first listContexts(). */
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

	/** SQLite's writer lock is process-owned and released by the OS if the process exits. */
	#withProfileLock<T>(operation: () => T): T {
		fs.mkdirSync(this.#configDir, { recursive: true, mode: 0o700 });
		const lock = new Database(path.join(this.#configDir, ".profiles.lock"));
		try {
			lock.exec("PRAGMA busy_timeout = 5000");
			return lock.transaction(operation).immediate();
		} finally {
			lock.close();
		}
	}

	/** Stage every write before the first replacement. Keep the old inodes for rollback. */
	#commitFiles(changes: ReadonlyMap<string, string>): void {
		if (!changes.size) return;
		const directory = path.dirname(changes.keys().next().value!);
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const scratch = fs.mkdtempSync(path.join(directory, ".profile-write-"));
		const staged: { destination: string; temporary: string; backup?: string }[] = [];
		const applied: typeof staged = [];
		let preserve = false;
		try {
			for (const [destination, content] of changes) {
				const temporary = path.join(scratch, String(staged.length));
				fs.writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
				let backup: string | undefined;
				if (changes.size > 1 && readSavedFile(destination) !== null) {
					backup = `${temporary}.previous`;
					fs.linkSync(destination, backup);
				}
				staged.push({ destination, temporary, backup });
			}
			for (const entry of staged) {
				fs.renameSync(entry.temporary, entry.destination);
				applied.push(entry);
			}
		} catch {
			for (const { backup, destination } of applied.reverse()) {
				try {
					if (backup) fs.renameSync(backup, destination);
					else fs.unlinkSync(destination);
				} catch {
					preserve = true;
				}
			}
			throw new ContextError(
				preserve
					? `Profile write failed. Rollback files are in ${scratch}.`
					: "Profile write failed. Check filesystem permissions and retry.",
			);
		} finally {
			if (!preserve) {
				try {
					fs.rmSync(scratch, { recursive: true, force: true });
				} catch {
					logger.warn("Could not remove profile staging files", { directory: scratch });
				}
			}
		}
	}

	#validateContextName(name: string): void {
		if (!isContextId(name)) throw new ContextError("Invalid saved profile UUID.");
	}

	#validateContextShape(value: unknown, id: string): XCSHContext | undefined {
		const profile = validateSavedContextRecord(value, id);
		if (!profile) return;
		const { id: name, $schema: _schema, ...fields } = profile;
		return { ...fields, name, defaultNamespace: "default" };
	}

	#applyToSettings(context: XCSHContext | undefined, reapplied = false, restored = false): void {
		this.#contextRevision += 1;
		if (context) this.#requiresContextSelection = false;
		// Applied context owns F5 configuration; preserve unrelated runtime settings.
		const settings = this.sessionSettings ?? Settings.instance;
		const existing = (settings.get("bash.environment") ?? {}) as Record<string, string>;
		// Preserve runtime settings (HTTP_PROXY, PATH, locale, etc.) and clear
		// previous F5 values before applying the new context.
		const merged: Record<string, string> = {};
		for (const [key, value] of Object.entries(existing)) {
			if (!isF5ContextEnvKey(key)) merged[key] = value;
		}
		const authority = context || this.#requiresContextSelection ? "context" : "environment";
		Object.assign(merged, resolveF5Environment(context ? contextEnvironment(context) : {}, "context"));

		settings.override("bash.environment", merged);
		settings.override("xcsh.sensitiveKeys", context?.sensitiveKeys ?? []);
		settings.override("xcsh.contextAuthority", authority);
		try {
			this.#activeScimBinding =
				context && this.#activeTarget ? this.#getScimBinding(this.#activeTarget, context).revision : undefined;
		} catch {
			this.#activeScimBinding = undefined;
		}
		setContextExecutionScimBinding(settings, this.#activeScimBinding);
		setContextExecutionDelegatedTenant(settings, merged[XCSH_API_URL], context?.delegatedTenant);
		refreshConnectedAccount(settings, merged, reapplied);

		// Notify listeners (e.g. obfuscator refresh) about the context change.
		const next = captureNextContextExecution(settings);
		runWithContextExecution(next, () => {
			for (const cb of this.#onContextChangeListeners) cb(context, restored);
		});
	}
}
