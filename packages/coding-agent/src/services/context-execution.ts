import { AsyncLocalStorage } from "node:async_hooks";
import { resolveF5Environment } from "./effective-f5-config";
import { type ConnectedAccountLookup, discoverConnectedAccount } from "./xcsh-connected-account";
import type { DelegatedTenant } from "./xcsh-delegated-access";
import { contextScope, XCSH_API_TOKEN, XCSH_API_URL, XCSH_LOGIN_PROFILE, XCSH_NAMESPACE } from "./xcsh-env";

export interface ContextExecutionSnapshot {
	readonly environment: Readonly<Record<string, string>>;
	readonly sensitiveKeys: readonly string[];
	readonly authority: "context" | "environment";
	readonly scimBinding?: string;
	readonly delegatedTenant?: DelegatedTenant;
	readonly delegatedAccess?: true;
}

export function contextExecutionScope(snapshot: ContextExecutionSnapshot | undefined): string | undefined {
	if (snapshot?.authority !== "context") return undefined;
	const env = snapshot.environment;
	const apiUrl = env[XCSH_API_URL];
	const defaultNamespace = env[XCSH_NAMESPACE];
	if (!env[XCSH_LOGIN_PROFILE] || !apiUrl || !URL.canParse(apiUrl) || defaultNamespace === undefined) return undefined;
	return contextScope({ apiUrl, defaultNamespace, delegatedTenant: snapshot.delegatedTenant });
}

const execution = new AsyncLocalStorage<ContextExecutionSnapshot>();
const contextRevisions = new WeakMap<object, number>();
const consoleContextChanges = new WeakMap<object, AbortController>();
const snapshotRevisions = new WeakMap<ContextExecutionSnapshot, number>();
const conversationChecks = new WeakMap<ContextExecutionSnapshot, () => void>();
const settingsAliases = new WeakMap<object, object>();
const scimBindings = new WeakMap<object, string>();
const delegatedTenants = new WeakMap<object, { tenant: DelegatedTenant; apiBase: string }>();
const delegatedConnections = new WeakSet<object>();
const activeAccounts = new WeakMap<object, ConnectedAccountLookup>();
const admittedAccounts = new WeakMap<ContextExecutionSnapshot, ConnectedAccountLookup>();
const conversationalSelections = new WeakMap<
	ContextExecutionSnapshot,
	{ settings: object; snapshot: ContextExecutionSnapshot }
>();

/** The SDK tool settings proxy shares its owner's runtime context bindings. */
export function registerContextExecutionSettingsAlias(alias: object, settings: object): void {
	settingsAliases.set(alias, settings);
}

function contextSettingsOwner(settings: object): object {
	return settingsAliases.get(settings) ?? settings;
}

export function refreshConnectedAccount(
	settings: object,
	environment: Record<string, string>,
	reapplied: boolean,
): void {
	const apiBase = environment[XCSH_API_URL]?.replace(/\/+$/, "");
	const apiToken = environment[XCSH_API_TOKEN];
	const contextName = environment[XCSH_LOGIN_PROFILE];
	const previous = activeAccounts.get(settings);
	if (
		!reapplied &&
		previous?.apiBase === apiBase &&
		previous?.apiToken === apiToken &&
		previous?.contextName === contextName
	)
		return;
	previous?.controller.abort();
	activeAccounts.delete(settings);
	if (!apiBase || !apiToken || !contextName || delegatedTenants.has(settings)) return;
	const controller = new AbortController();
	activeAccounts.set(settings, {
		apiBase,
		apiToken,
		contextName,
		controller,
		identifiers: discoverConnectedAccount(apiBase, apiToken, controller.signal),
	});
}

export function connectedAccountForExecution(
	settings: Parameters<typeof captureContextExecution>[0],
): ConnectedAccountLookup | undefined {
	const admitted = admittedAccounts.get(captureContextExecution(settings));
	return admitted === activeAccounts.get(contextSettingsOwner(settings)) ? admitted : undefined;
}

let settingsProvider: (() => Parameters<typeof captureContextExecution>[0] | undefined) | undefined;

export function setContextExecutionDelegatedTenant(
	settings: object,
	apiBase: string,
	tenant?: DelegatedTenant,
	delegatedAccess?: true,
): void {
	if (delegatedAccess) delegatedConnections.add(settings);
	else delegatedConnections.delete(settings);
	contextRevisions.set(settings, (contextRevisions.get(settings) ?? 0) + 1);
	if (tenant) delegatedTenants.set(settings, { tenant: Object.freeze({ ...tenant }), apiBase });
	else delegatedTenants.delete(settings);
	const previous = consoleContextChanges.get(settings);
	consoleContextChanges.delete(settings);
	previous?.abort();
}

export function setContextExecutionScimBinding(settings: object, revision: string | undefined): void {
	if (revision) scimBindings.set(settings, revision);
	else scimBindings.delete(settings);
}

/** Settings registers itself; low-level execution must not load the settings runtime. */
export function setContextExecutionSettingsProvider(
	provider: () => Parameters<typeof captureContextExecution>[0] | undefined,
): void {
	settingsProvider = provider;
}

/** Private runtime data only. Never serialize this credential-bearing snapshot. */
export function currentContextExecution(): ContextExecutionSnapshot | undefined {
	return execution.getStore();
}

export function captureContextExecution(settings: {
	get(key: "bash.environment"): unknown;
	get(key: "xcsh.sensitiveKeys"): unknown;
	get(key: "xcsh.loginAuthority"): unknown;
}): ContextExecutionSnapshot {
	const inherited = execution.getStore();
	if (inherited) return inherited;
	const owner = contextSettingsOwner(settings);
	const authority = settings.get("xcsh.loginAuthority") === "profile" ? "context" : "environment";
	const environment = resolveF5Environment(
		(settings.get("bash.environment") ?? {}) as Record<string, string>,
		authority,
	);
	const delegated = authority === "context" ? delegatedTenants.get(owner) : undefined;
	if (delegated) environment[XCSH_API_URL] = delegated.apiBase;
	const snapshot: ContextExecutionSnapshot = Object.freeze({
		authority,
		...(delegated ? { delegatedTenant: delegated.tenant } : {}),
		...(authority === "context" && delegatedConnections.has(owner) ? { delegatedAccess: true as const } : {}),
		environment: Object.freeze(environment),
		sensitiveKeys: Object.freeze([...((settings.get("xcsh.sensitiveKeys") as string[]) ?? [])]),
		...(authority === "context" && scimBindings.has(owner) ? { scimBinding: scimBindings.get(owner) } : {}),
	});
	snapshotRevisions.set(snapshot, contextRevisions.get(owner) ?? 0);
	const account = activeAccounts.get(owner);
	if (
		authority === "context" &&
		account?.apiBase === environment[XCSH_API_URL]?.replace(/\/+$/, "") &&
		account?.apiToken === environment[XCSH_API_TOKEN] &&
		account?.contextName === environment[XCSH_LOGIN_PROFILE]
	)
		admittedAccounts.set(snapshot, account);
	return snapshot;
}

/** Register the saved-scope check for requests made during an admitted conversation. */
export function bindConversationContext(snapshot: ContextExecutionSnapshot, check: () => void): void {
	conversationChecks.set(snapshot, check);
}

/** Explicit CLI and SDK calls have no conversation binding and use their own credential contract. */
export function assertCurrentConversationContext(): void {
	const admitted = currentContextExecution();
	if (admitted) conversationChecks.get(admitted)?.();
}

export function runWithContextExecution<T>(snapshot: ContextExecutionSnapshot, action: () => T): T {
	return execution.run(snapshot, action);
}

export function resolveContextExecution(): ContextExecutionSnapshot | undefined {
	const settings = settingsProvider?.();
	return execution.getStore() ?? (settings ? captureContextExecution(settings) : undefined);
}

/** Credentials resolve from the admitted turn when present, including absent values. */
export function executionEnvironmentValue(key: string): string | undefined {
	const snapshot = resolveContextExecution();
	return snapshot ? snapshot.environment[key] : process.env[key];
}

export function captureNextContextExecution(
	settings: Parameters<typeof captureContextExecution>[0],
): ContextExecutionSnapshot {
	return execution.exit(() => captureContextExecution(settings));
}

/** Compare the current credentials and scope to an admitted snapshot without using its async-local state. */
export function isCurrentXcshExecution(
	settings: Parameters<typeof captureContextExecution>[0],
	admitted: ContextExecutionSnapshot,
): boolean {
	const current = captureNextContextExecution(settings);
	return (
		current.authority === admitted.authority &&
		current.delegatedTenant?.tenantId === admitted.delegatedTenant?.tenantId &&
		[XCSH_API_URL, XCSH_API_TOKEN, XCSH_LOGIN_PROFILE, XCSH_NAMESPACE].every(
			key => current.environment[key] === admitted.environment[key],
		)
	);
}

/** Revokes long-lived Console operations as soon as the applied context changes. */
export function consoleContextChangeSignal(settings: object): AbortSignal {
	const owner = contextSettingsOwner(settings);
	let controller = consoleContextChanges.get(owner);
	if (!controller) {
		controller = new AbortController();
		consoleContextChanges.set(owner, controller);
	}
	return controller.signal;
}

/** Includes activation events even when a user switches away and back during a read. */
export function isUnchangedConsoleExecution(
	settings: Parameters<typeof captureContextExecution>[0],
	admitted: ContextExecutionSnapshot,
): boolean {
	return (
		snapshotRevisions.get(admitted) === (contextRevisions.get(contextSettingsOwner(settings)) ?? 0) &&
		isCurrentXcshExecution(settings, admitted)
	);
}

/** A validated conversational selection applies to tools admitted after selection. */
export function recordConversationalContextSelection(settings: Parameters<typeof captureContextExecution>[0]): void {
	const turn = execution.getStore();
	if (turn)
		conversationalSelections.set(turn, {
			settings: contextSettingsOwner(settings),
			snapshot: captureNextContextExecution(settings),
		});
}

export function captureXcshToolExecution(
	settings: Parameters<typeof captureContextExecution>[0],
): ContextExecutionSnapshot {
	const turn = execution.getStore();
	const selection = turn && conversationalSelections.get(turn);
	return selection?.settings === contextSettingsOwner(settings)
		? selection.snapshot
		: captureContextExecution(settings);
}
