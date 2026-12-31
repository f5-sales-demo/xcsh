import type { ProfileCollection } from "../person-profile/service";

export type IntegrationState = "ready" | "setup_required" | "unavailable" | "degraded" | "rate_limited" | "error";

export type IntegrationReason =
	| "cli_missing"
	| "not_authenticated"
	| "expired"
	| "permission_denied"
	| "dependency_missing"
	| "network"
	| "rate_limited"
	| "invalid_response"
	| "invalid_configuration"
	| "unsupported_host";

export interface IntegrationProbeResult<T> {
	readonly state: IntegrationState;
	readonly reason?: IntegrationReason;
	readonly value?: T;
	/** Public setup or readiness guidance. Keep provider responses and personal data out. */
	readonly guidance?: string;
	/** Provider supplied cooldown. It is never persisted as provider response data. */
	readonly retryAfterMs?: number;
}

export interface ArchiveInstall {
	readonly version: string;
	readonly url: string;
	readonly sha256: string;
	readonly destination: string;
	readonly link: string;
	readonly baseDir: string;
	readonly executable: string;
	readonly versionArgs: readonly string[];
}

export interface IntegrationSetupStep {
	/** Recheck a prerequisite after earlier steps may have changed the host. */
	readonly isSatisfied?: (signal?: AbortSignal) => Promise<boolean>;
	readonly archive?: ArchiveInstall;
	readonly kind: "install" | "login" | "archive-install";
	readonly argv: readonly string[];
	readonly timeoutMs: number;
	/** Environment variable names inherited by this step. Values are never part of the plan. */
	readonly environment?: readonly string[];
	readonly stdin?: "inherit";
}

export interface IntegrationVerificationStep {
	readonly argv: readonly string[];
	readonly timeoutMs: number;
}

export interface IntegrationGuidedSetupAction {
	readonly kind: "context_wizard";
}

export interface IntegrationSetupPlan {
	readonly pluginDependencies: readonly string[];
	readonly requiredEnvironment: readonly string[];
	readonly profileFields: readonly string[];
	readonly steps: readonly IntegrationSetupStep[];
	readonly verification: readonly IntegrationVerificationStep[];
	readonly guidedAction?: IntegrationGuidedSetupAction;
	readonly notes?: readonly string[];
	readonly validate?: (signal?: AbortSignal) => Promise<void>;
}

/** Discovered private settings, reviewed only by an explicit setup surface. */
export interface IntegrationConfigurationQuestion {
	readonly id: string;
	readonly prompt: string;
	readonly defaultValue?: string;
	readonly options?: readonly string[];
}

export type IntegrationConfigurationAnswers = Readonly<Record<string, string>>;
export interface IntegrationConfigurationPlan {
	readonly title: string;
	readonly summary: readonly string[];
	readonly questions: readonly IntegrationConfigurationQuestion[];
	readonly validate: (answers: IntegrationConfigurationAnswers, signal?: AbortSignal) => Promise<void>;
	readonly apply: (answers: IntegrationConfigurationAnswers, signal?: AbortSignal) => Promise<void>;
}

export interface IntegrationSetupOptions {
	readonly force?: boolean;
}

export interface IntegrationDefinition<T> {
	readonly id: string;
	readonly name: string;
	readonly plugin?: string;
	readonly kind: "local" | "network" | "on_demand";
	readonly dependencies?: readonly string[];
	readonly successTtlMs?: number;
	readonly setup?: IntegrationSetupPlan;
	readonly prepareSetup?: (signal?: AbortSignal, options?: IntegrationSetupOptions) => Promise<IntegrationSetupPlan>;
	readonly prepareConfiguration?: (signal?: AbortSignal) => Promise<IntegrationConfigurationPlan>;
	readonly probe: (signal?: AbortSignal) => Promise<IntegrationProbeResult<T>>;
	/** Optional private profile projection. The registry never persists `value` itself. */
	readonly profile?: (value: T) => ProfileCollection;
}

export interface IntegrationSnapshot<T = unknown> {
	readonly id: string;
	readonly name: string;
	readonly plugin?: string;
	readonly state: IntegrationState;
	readonly reason?: IntegrationReason;
	readonly value?: T;
	readonly guidance?: string;
	readonly checkedAt: number;
	readonly retryAt?: number;
	readonly durationMs: number;
}

export interface IntegrationHandle<T> {
	readonly id: string;
	readonly name: string;
	readonly plugin?: string;
	readonly setupPlan?: IntegrationSetupPlan;
	prepareSetup?(signal?: AbortSignal, options?: IntegrationSetupOptions): Promise<IntegrationSetupPlan>;
	prepareConfiguration?(signal?: AbortSignal): Promise<IntegrationConfigurationPlan>;
	get(signal?: AbortSignal): Promise<IntegrationSnapshot<T>>;
	invalidate(): void;
	verifyAfterSetup(reviewedPlan: IntegrationSetupPlan, signal?: AbortSignal): Promise<IntegrationSnapshot<T>>;
}

export interface IntegrationStatus {
	readonly guidance?: string;
	readonly id: string;
	readonly name: string;
	readonly plugin?: string;
	readonly state: IntegrationState;
	readonly reason?: IntegrationReason;
	readonly checkedAt: number;
	readonly retryAt?: number;
	readonly durationMs: number;
}
