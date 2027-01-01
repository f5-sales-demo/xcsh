import { createHash } from "node:crypto";
import { getProjectDir, getXCSHConfigDir, logger } from "@f5-sales-demo/pi-utils";
import { validateXcshApiCredentials, type XcshAuthValidationFailure } from "@f5-sales-demo/pi-utils/xcsh-auth";
import {
	ContextError,
	type ContextTarget,
	CURRENT_SCHEMA_VERSION,
	contextSelector,
	ProfileStore,
	type XCSHContext,
} from "@f5-sales-demo/xcsh-f5-core/login";
import { withBunProfileLock } from "@f5-sales-demo/xcsh-f5-core/login-bun";
import { Settings } from "../config/settings";
import {
	captureNextContextExecution,
	currentContextExecution,
	refreshConnectedAccount,
	runWithContextExecution,
	setContextExecutionDelegatedTenant,
	setContextExecutionScimBinding,
} from "./context-execution";
import { contextEnvironment, isF5ContextEnvKey, resolveF5Environment } from "./effective-f5-config";
import { isSavedContextToken } from "./saved-context-schema";
import {
	createTenantSessionBinding,
	sameTenantSessionBinding,
	type TenantSessionBinding,
	type XcTenantScope,
} from "./tenant-session-binding";
import { XCSHApiClient } from "./xcsh-api-client";
import {
	checkDelegatedAccess,
	type DelegatedTenant,
	delegatedApiBase,
	delegatedRestoreIdentity,
	isDelegatedTenant,
	validateDelegatedNamespaces,
	verifyManagedTenantRoute,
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

export {
	type ContextChoice,
	type ContextChoiceListing,
	ContextError,
	type ContextTarget,
	CURRENT_EXPORT_VERSION,
	CURRENT_SCHEMA_VERSION,
	contextProfileScope,
	contextScope,
	contextSelectionCommands,
	contextSelector,
	DuplicateContextError,
	type ExportBundle,
	type ImportResult,
	type KnowledgeSource,
	profileDirectoryWarnings,
	type XCSHContext,
} from "@f5-sales-demo/xcsh-f5-core/login";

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
	activeOperatingTenant?: string;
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

export class ContextService extends ProfileStore {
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
	 * in-flight response from overwriting the cache after the active login profile changed. */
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
		super(configDir, withBunProfileLock, message => logger.warn(message));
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
	 * Return the values of env vars marked as sensitive in the active login profile.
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
	get appliedOperatingConnection(): Pick<XCSHContext, "name" | "apiUrl" | "apiToken"> | undefined {
		if (!this.#activeTarget || !this.#activeContext) return undefined;
		const { name, apiUrl, apiToken } = this.#activeContext;
		return { name, apiUrl, apiToken };
	}

	async discoverActiveManagedTenants(signal?: AbortSignal) {
		const applied = this.appliedOperatingConnection;
		if (!applied) return;
		const revision = this.#contextRevision;
		const availability = await checkDelegatedAccess(applied.apiUrl, applied.apiToken, signal);
		if (revision !== this.#contextRevision || signal?.aborted) return;
		if (availability.kind === "available") return availability.page;
		if (availability.kind === "empty") return { kind: "available" as const, tenants: [] };
		return { kind: "error" as const, message: availability.message };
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

	getScimCredential(
		target: ContextTarget,
		expected: { apiUrl: string; apiToken: string },
	): { origin: string; token: string } {
		const execution = currentContextExecution();
		return this.readScimCredential(target, expected, execution ? execution.scimBinding : this.#activeScimBinding);
	}

	/** A standalone command uses an explicit selector, the default, or the process environment. */
	async activateSavedSelection(cwd = getProjectDir(), selector?: string): Promise<XCSHContext | null> {
		try {
			if (selector !== undefined) return await this.activate(selector, undefined, cwd);
			const record = this.readDefault();
			return record ? await this.activate({ name: record.id }, { expectedOrigin: record.origin }, cwd) : null;
		} catch (error) {
			this.clearRestoredContext(true);
			throw error;
		}
	}

	/** Active login profile's API/console base URL, or null when no context is active. */
	get activeApiUrl(): string | null {
		return currentContextExecution()
			? (currentContextExecution()!.environment[XCSH_API_URL] ?? null)
			: (this.#effectiveEnvironment()[XCSH_API_URL] ?? null);
	}

	/** Active login profile's default namespace, or null when no context is active. */
	get activeNamespace(): string | null {
		return currentContextExecution()
			? (currentContextExecution()!.environment[XCSH_NAMESPACE] ?? null)
			: (this.#effectiveEnvironment()[XCSH_NAMESPACE] ?? null);
	}

	async #verifyDelegatedActivation(context: XCSHContext, tenant: DelegatedTenant): Promise<TokenValidationResult> {
		const verified = await verifyManagedTenantRoute(
			context.apiUrl,
			context.apiToken,
			tenant.tenantId,
			tenant.routeName,
		);
		const result = await validateDelegatedNamespaces(context.apiUrl, context.apiToken, verified, { timeoutMs: 5000 });
		if (result.status !== "connected")
			throw new ContextError(
				"Unable to verify the saved managed tenant. Select the profile and recheck its Delegated Access.",
			);
		return result;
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

		this.validateContextName(name);
		const saved = this.resolveSavedTarget(target);
		let { context } = saved;
		if (selected && context.apiUrl !== selected.apiUrl)
			throw new ContextError("Saved profile endpoint changed. Select the intended profile again.");
		const selection = options && !("revision" in options) ? options : undefined;
		if (selection?.scope) {
			const scope = selection.scope;
			if (scope.kind === "managed" && !isDelegatedTenant(scope))
				throw new ContextError("The managed tenant selection has an invalid route or tenant ID.");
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
		const checkedAt = Date.now();
		let validation: TokenValidationResult | undefined;
		if (context.delegatedTenant) {
			validation = await this.#verifyDelegatedActivation(context, context.delegatedTenant);
			context = { ...context, delegatedAccess: true };
		} else if (verifyOperating) {
			const result = await this.validateToken({
				apiUrl: context.apiUrl,
				apiToken: context.apiToken,
				timeoutMs: 5000,
			});
			if (result.status !== "connected") {
				const status = result.httpStatus ? ` (HTTP ${result.httpStatus})` : "";
				throw new ContextError(
					`Unable to verify the operating tenant${status}. Check the saved profile and retry.`,
				);
			}
			validation = result;
		}

		const verifyCurrentSelection = () => {
			const latest = this.resolveSavedTarget(target);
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
				// The prepared verification was for this exact saved credential and route.
				if (validation) this.#recordAuthValidation(validation, checkedAt);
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
			throw new ContextError(
				"No previous login profile. Switch login profiles first with /login activate SELECTOR.",
			);
		}
		return this.activate(
			this.#previousTarget ?? { name: this.#previousContextName },
			{ scope: this.#previousScope, expectedOrigin: this.#previousOrigin },
			cwd,
		);
	}

	override async listContexts(): Promise<XCSHContext[]> {
		this.#refreshContextsCache();
		return [...this.#contextsCache];
	}

	#refreshContextsCache(): void {
		this.#contextsCache = this.inventory();
		this.#contextsListed = true;
	}

	override async deleteContext(name: string, expected?: string): Promise<void> {
		await super.deleteContext(name, expected);
		this.#contextsCache = this.#contextsCache.filter(p => p.name !== name);
		if (this.#previousContextName === name) {
			this.#previousContextName = null;
			this.#previousTarget = null;
		}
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
			throw new ContextError("Saved login profile changed during validation; retry against the intended profile");
		return {
			selector,
			apiUrl: review.apiUrl,
			namespace: review.namespace,
			managedTenant: review.managedTenant,
			authStatus: validation.status,
			latencyMs: validation.latencyMs,
		};
	}

	#recordAuthValidation(result: TokenValidationResult, checkedAt: number): void {
		this.#lastAuthLatencyMs = result.latencyMs;
		this.#lastAuthCheckedAt = checkedAt;
		this.#authStatus = result.status;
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
		// ones — e.g., `/login show <other>` passes a non-active login profile's apiUrl/apiToken.
		// In that case, do NOT touch the cached auth state — getStatus() would otherwise report
		// the active login profile's identity with some other context's latency/status.
		//
		// `/login show` on the ACTIVE context (and `/login show` with no name, which resolves
		// to the active name) also passes explicit creds via handleShow, but those creds match
		// the active/effective ones, so we DO want to refresh the cache — a user running
		// /login show on the active login profile is explicitly requesting a fresh validation.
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
			this.#recordAuthValidation(shared, checkedAt);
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
	 * cached auth state, namespace cache, or active login profile is mutated.
	 *
	 * Throws ContextError when the name is invalid, the context is missing, or
	 * the context's schema version is incompatible. Auth failure is not thrown:
	 * it is returned as ValidationResult.status = "auth_error" / "offline".
	 */
	async validateContextByName(name: string): Promise<ValidationResult> {
		this.validateContextName(name);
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
			throw new ContextError("No active login profile. Run `/login activate SELECTOR` to select one.");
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
			activeOperatingTenant: this.#activeContext
				? (deriveTenantFromUrl(this.#activeContext.apiUrl) ?? undefined)
				: undefined,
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

	/** Sync list of env var keys on the active login profile, sorted. [] if no active login profile. */
	getActiveEnvKeys(): string[] {
		return Object.keys(this.#activeContext?.env ?? {}).sort();
	}

	/** Sync set of sensitive env var keys on the active login profile. Empty set if none. */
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
	 * Sync hint for a context name. Used by the `/login activate` completion
	 * to display the tenant URL and a schema-incompatibility badge.
	 * Returns null if the name is not in the cache.
	 * `incompatible` is always set; `schemaVersion` is set only when incompatible.
	 */
	getContextHint(name: string): { apiUrl?: string; incompatible: boolean; schemaVersion?: number } | null {
		const context = this.#contextsCache.find(p => p.name === name);
		if (!context) return null;
		const version = context.version;
		const incompatible = version !== undefined && version !== CURRENT_SCHEMA_VERSION;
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
		settings.override("xcsh.loginAuthority", authority === "context" ? "profile" : "environment");
		try {
			this.#activeScimBinding =
				context && this.#activeTarget ? this.getScimBinding(this.#activeTarget, context).revision : undefined;
		} catch {
			this.#activeScimBinding = undefined;
		}
		setContextExecutionScimBinding(settings, this.#activeScimBinding);
		setContextExecutionDelegatedTenant(
			settings,
			merged[XCSH_API_URL],
			context?.delegatedTenant,
			context?.delegatedAccess,
		);
		refreshConnectedAccount(settings, merged, reapplied);

		// Notify listeners (e.g. obfuscator refresh) about the context change.
		const next = captureNextContextExecution(settings);
		runWithContextExecution(next, () => {
			for (const cb of this.#onContextChangeListeners) cb(context, restored);
		});
	}
}
