import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { loginLiteLLM, type OAuthLoginCallbacks, type OAuthPrompt } from "@f5-sales-demo/pi-ai";
import { readConfiguredGcloudProject } from "@f5-sales-demo/pi-ai/providers/google-vertex";
import { canonicalizeOAuthProviderId } from "@f5-sales-demo/pi-ai/utils/oauth/types";
import { isEnoent } from "@f5-sales-demo/pi-utils";
import {
	generateModelsYml,
	hasLiteLLMEnv,
	inspectLiteLLMConnection,
	OBSOLETE_LITELLM_CONFIG_GUIDANCE,
	probeLiteLLMConnection,
	readLiteLLMConfig,
	removeLiteLLMConnection,
	updateLiteLLMConnection,
} from "../config/auto-config";
import { withFileLock } from "../config/file-lock";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import {
	completeFamilyReview,
	getModelFamilyDefinition,
	MODEL_FAMILIES,
	MODEL_FAMILY_PROVIDERS,
	type ModelFamilyId,
	type ModelFamilyReview,
	modelFamilyProvider,
	reviewModelFamily,
	validateModelFamily,
} from "./model-families";
import {
	MODEL_PROVIDER_GROUPS,
	MODEL_PROVIDER_IDS,
	type ModelProviderId,
	type ModelProviderLoginOptions,
} from "./model-provider-command";
import { type LoginRecoveryAction, runProviderConnectionFlow } from "./provider-connection-flow";

export class ModelProviderCancelled extends Error {
	constructor() {
		super("Provider operation cancelled.");
	}
}

type LoginOptions = ModelProviderLoginOptions & { apiKey?: string };
type LoginInteraction = {
	prompt: (prompt: OAuthPrompt) => Promise<string>;
	oauth?: OAuthLoginCallbacks;
	current?: () => boolean;
	recover?: (request: { stage: "commit"; error: string; canEdit: boolean }) => Promise<LoginRecoveryAction>;
	onVertexCheck?: () => void;
};

export function modelProviderLabel(id: ModelProviderId): string {
	return MODEL_FAMILY_PROVIDERS.find(group => group.id === MODEL_PROVIDER_GROUPS[id])!.label;
}

export function modelProviderInputKey(options: ModelProviderLoginOptions): string | undefined {
	if (!options.apiKeyEnv) return;
	const key = process.env[options.apiKeyEnv]?.trim();
	if (!key) throw new Error(`Environment variable ${options.apiKeyEnv} is empty or unset.`);
	return key;
}

export class ModelProviderOperations {
	readonly #modelsPath: string;

	constructor(
		private readonly registry: ModelRegistry,
		private readonly settings: Settings,
	) {
		this.#modelsPath = path.join(settings.getAgentDir(), "models.yml");
	}

	#storedIds(provider: ModelProviderId): string[] {
		const group = MODEL_PROVIDER_GROUPS[provider];
		return this.registry.authStorage
			.listPersistedProviderIds()
			.filter(id => canonicalizeOAuthProviderId(id) === group);
	}

	connectionRoutes(provider: ModelProviderId): string[] {
		const group = MODEL_PROVIDER_GROUPS[provider];
		const messages = provider === "litellm" ? this.registry.getLiteLLMAnthropicMessagesRoute()?.provider : undefined;
		return messages && messages !== group ? [group, messages] : [group];
	}

	#disabled(provider: ModelProviderId): boolean {
		const disabled = this.settings.get("disabledProviders");
		return disabled.includes(provider) || disabled.includes(MODEL_PROVIDER_GROUPS[provider]);
	}

	async #mutate<T>(operation: () => Promise<T>): Promise<T> {
		const dir = this.settings.getAgentDir();
		await mkdir(dir, { recursive: true, mode: 0o700 });
		return withFileLock(path.join(dir, "model-providers"), operation);
	}

	list() {
		const savedFamily = this.settings.inspectScopes("routing.defaultModelFamily").userValue;
		const connections = MODEL_PROVIDER_IDS.map(id => {
			const group = MODEL_PROVIDER_GROUPS[id];
			const access = this.connectionRoutes(id).map(route => this.registry.getProviderAccessState(route));
			const preferred =
				access.find(state => state.status === "connected") ?? access.find(state => state.configured) ?? access[0];
			let gateway: ReturnType<typeof inspectLiteLLMConnection> | undefined;
			let unreadable = false;
			if (id === "litellm") {
				try {
					gateway = inspectLiteLLMConnection(this.#modelsPath);
				} catch {
					unreadable = true;
				}
			}
			const saved = this.#storedIds(id).length > 0 || !!gateway?.managed;
			const configured =
				saved ||
				unreadable ||
				!!gateway?.obsolete ||
				access.some(state => state.configured) ||
				!!gateway?.preserved.length;
			const enabled = !this.#disabled(id);
			const families = MODEL_FAMILY_PROVIDERS.find(entry => entry.id === group)!.families;
			return {
				guidance: gateway?.obsolete ? OBSOLETE_LITELLM_CONFIG_GUIDANCE : undefined,
				id,
				label: modelProviderLabel(id),
				saved,
				configured,
				enabled,
				status: !enabled
					? "disabled"
					: unreadable
						? "configuration-unreadable"
						: configured && preferred.status === "unconfigured"
							? "configured-unverified"
							: preferred.status,
				families,
				removable: saved || unreadable || !!gateway?.preserved.length || this.#ownsDefault(id, savedFamily),
			};
		});
		return { savedFamily, connections };
	}

	#ownsDefault(provider: ModelProviderId, family: ModelFamilyId | "none" | undefined): boolean {
		return !!family && family !== "none" && MODEL_FAMILIES[family]?.group.id === MODEL_PROVIDER_GROUPS[provider];
	}

	async login(
		provider: ModelProviderId,
		sessionId: string,
		options: LoginOptions,
		interaction: LoginInteraction,
	): Promise<void> {
		const assertCurrent = () => {
			interaction.oauth?.signal?.throwIfAborted();
			if (interaction.current?.() === false) throw new ModelProviderCancelled();
		};
		assertCurrent();
		if (this.#disabled(provider)) throw new Error(`${modelProviderLabel(provider)} is disabled in this profile.`);
		if (provider === "litellm") {
			const readModels = () => {
				try {
					return readFileSync(this.#modelsPath, "utf8");
				} catch (error) {
					if (!isEnoent(error)) throw error;
					return undefined;
				}
			};
			const before = readModels();
			const existing = readLiteLLMConfig(this.#modelsPath);
			let defaults = existing;
			const result = await runProviderConnectionFlow({
				collectCredentials: async () => {
					const credentials = await loginLiteLLM({
						defaults,
						onPrompt: prompt => {
							assertCurrent();
							const value = prompt.secret ? options.apiKey : options.baseUrl;
							return value === undefined ? interaction.prompt(prompt) : Promise.resolve(value);
						},
					});
					assertCurrent();
					defaults = credentials;
					return credentials;
				},
				probe: credentials => {
					const url = URL.parse(credentials.baseUrl);
					if (
						!url ||
						!["https:", "http:"].includes(url.protocol) ||
						url.username ||
						url.password ||
						url.search ||
						url.hash
					)
						throw new Error("Enter an HTTP(S) gateway URL without credentials, query, or fragment.");
					return probeLiteLLMConnection(credentials.baseUrl, credentials.apiKey, {
						signal: interaction.oauth?.signal,
					});
				},
				commit: async ({ credentials, probe }) => {
					if (!probe?.reachable)
						throw new Error("Could not reach the LiteLLM catalog. Check the gateway URL and API key.");
					await this.#mutate(async () => {
						if (before !== readModels())
							throw new Error("The saved LiteLLM connection changed during sign-in. Start sign-in again.");
						await updateLiteLLMConnection(
							this.#modelsPath,
							generateModelsYml(credentials.baseUrl, {
								apiBasePath: probe.apiBasePath,
								apiKeyLiteral: credentials.apiKey,
							}),
							assertCurrent,
						);
					});
				},
				recover: async request => {
					assertCurrent();
					if (interaction.recover) return interaction.recover(request);
					throw new Error(request.error);
				},
			});
			if (result.status === "cancelled") throw new ModelProviderCancelled();
			return;
		}

		const callbacks = interaction.oauth;
		if (!callbacks) throw new Error("Provider sign-in requires authorization callbacks.");
		const { authStorage, vertexFamilyAccess } = this.registry;
		let project = options.project?.trim();
		if (provider === "google-vertex" && !project) {
			const suggested =
				authStorage.getVertexOAuthSelection(sessionId)?.project ??
				this.settings.inspectScopes("providers.vertexProject").userValue ??
				(process.env.GOOGLE_CLOUD_PROJECT?.trim() || process.env.GCLOUD_PROJECT?.trim()) ??
				(await readConfiguredGcloudProject().catch(() => undefined));
			assertCurrent();
			const entered = await interaction.prompt({
				message: suggested
					? `Confirm Vertex AI project ${suggested} in global, or enter another project ID.`
					: "Enter the Vertex AI project ID for global.",
				placeholder: suggested,
				allowEmpty: !!suggested,
			});
			project = entered.trim() || suggested;
		}
		assertCurrent();
		if (provider === "google-vertex" && (!project || !/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]+)$/.test(project)))
			throw new Error("Enter a valid Google Cloud project ID or project number.");
		let bindVertexAccess: ((id: string) => void) | undefined;
		await authStorage.login(MODEL_PROVIDER_GROUPS[provider], {
			...callbacks,
			method: options.method,
			onAuth: info => {
				assertCurrent();
				if (provider !== "abliteration" || options.apiKey === undefined) callbacks.onAuth(info);
			},
			onPrompt: prompt => {
				assertCurrent();
				return prompt.secret && options.apiKey !== undefined
					? Promise.resolve(options.apiKey)
					: callbacks.onPrompt(prompt);
			},
			commitCredential: commit =>
				this.#mutate(async () => {
					assertCurrent();
					if (this.#disabled(provider))
						throw new Error(`${modelProviderLabel(provider)} is disabled in this profile.`);
					await commit();
				}),
			confirmVertexProject: project
				? async (token, loginId) => {
						assertCurrent();
						interaction.onVertexCheck?.();
						bindVertexAccess = await vertexFamilyAccess.qualifyConnection(
							project,
							token,
							loginId,
							callbacks.signal ?? new AbortController().signal,
						);
						assertCurrent();
						return project;
					}
				: undefined,
		});
		assertCurrent();
		bindVertexAccess?.(sessionId);
	}

	async refresh(provider: ModelProviderId, sessionId: string): Promise<void> {
		if (this.#disabled(provider)) throw new Error(`${modelProviderLabel(provider)} is disabled in this profile.`);
		if (provider === "google-vertex") {
			const result = await this.registry.vertexFamilyAccess.review(sessionId, true);
			if (result.error) throw new Error(result.error);
			return;
		}
		if (provider === "litellm") await this.registry.refresh("offline");
		const routes = this.connectionRoutes(provider);
		if (routes.length === 1) await this.registry.refreshProvider(routes[0], "online");
		else await this.registry.refreshProviders(routes, "online");
		const access = routes.map(route => this.registry.getProviderAccessState(route));
		if (!access.some(state => state.configured)) throw new Error(`Connect ${modelProviderLabel(provider)} first.`);
		const failure = access.find(state => state.status === "unreachable" || state.status === "reauth-required");
		if (failure) throw new Error(failure.failureReason ?? `Check the ${modelProviderLabel(provider)} connection.`);
	}

	#assertFamilyEnabled(family: ModelFamilyId): void {
		const route = modelFamilyProvider(this.registry, family);
		const disabled = this.settings.get("disabledProviders");
		const allowed = this.settings.get("modelProviderAllowlist");
		const group = MODEL_FAMILIES[family].group.id;
		const id = MODEL_PROVIDER_IDS.find(provider => MODEL_PROVIDER_GROUPS[provider] === group);
		if (
			(id && this.#disabled(id)) ||
			(route && disabled.includes(route)) ||
			(allowed.length &&
				!allowed.includes(group) &&
				(!route || !allowed.includes(route)) &&
				!(family === "litellm/anthropic" && allowed.includes("anthropic")))
		)
			throw new Error("This model family is disabled or unavailable in this profile.");
	}

	reviewFamily(family: ModelFamilyId, sessionId: string, refresh = true): Promise<ModelFamilyReview> {
		this.#assertFamilyEnabled(family);
		return reviewModelFamily(this.registry, sessionId, family, refresh);
	}

	async applyFamily(
		family: ModelFamilyId,
		sessionId: string,
		review: ModelFamilyReview,
		commit?: () => Promise<void>,
	): Promise<void> {
		if (!completeFamilyReview(review)) throw new Error(review.error ?? "The model family is unavailable.");
		await this.#mutate(async () => {
			this.#assertFamilyEnabled(family);
			if (commit) return commit();
			await validateModelFamily(
				this.registry,
				sessionId,
				family,
				review,
				!getModelFamilyDefinition(family).explicitSetup,
			);
			this.settings.set("routing.defaultModelFamily", family);
			await this.settings.flush({ throwOnError: true });
		});
	}

	async remove(provider: ModelProviderId, onConnectionRemoved?: () => Promise<void>) {
		const issues: string[] = [];
		const notes: string[] = [];
		let connectionRemoved = false;
		let defaultCleared = false;
		await this.#mutate(async () => {
			if (provider === "litellm") {
				try {
					const prior = inspectLiteLLMConnection(this.#modelsPath);
					if (prior.obsolete) {
						issues.push(OBSOLETE_LITELLM_CONFIG_GUIDANCE);
					} else {
						const preserved = await removeLiteLLMConnection(this.#modelsPath);
						connectionRemoved = prior.managed;
						if (preserved.length)
							issues.push(
								`Preserved manually configured or ambiguous routes in models.yml (${preserved.join(", ")}).`,
							);
					}
				} catch {
					issues.push("Could not verify removal of the LiteLLM routes from models.yml.");
				}
			}
			try {
				const stored = this.#storedIds(provider);
				for (const id of stored) {
					try {
						await this.registry.authStorage.logout(id);
					} catch {
						// Verify all rows after attempting to remove each alias.
					}
				}
				const remaining = this.#storedIds(provider);
				connectionRemoved ||= stored.some(id => !remaining.includes(id));
				if (remaining.length) issues.push("Could not verify removal from the credential store.");
			} catch {
				issues.push("Could not verify removal from the credential store.");
			}
			try {
				if (connectionRemoved || !issues.length)
					defaultCleared = await this.settings.clearDefaultModelFamily(family =>
						this.#ownsDefault(provider, family),
					);
			} catch {
				issues.push("Could not clear the saved model family.");
			}
			if ((connectionRemoved || defaultCleared) && onConnectionRemoved) {
				try {
					await onConnectionRemoved();
				} catch {
					issues.push("Could not persist the conversation's model change.");
				}
			}
		});
		try {
			await this.registry.refresh("offline");
		} catch {
			notes.push("Could not refresh local provider status.");
		}
		if (
			(provider === "litellm" && hasLiteLLMEnv()) ||
			this.connectionRoutes(provider).some(
				route => this.registry.getProviderAccessState(route).credentialSource === "environment",
			)
		)
			notes.push("Environment credentials are still available for this provider.");
		return { removed: connectionRemoved || defaultCleared, issues, notes };
	}
}

export function formatModelProviderList(list: ReturnType<ModelProviderOperations["list"]>): string {
	return [
		...list.connections.flatMap(row => [
			`${row.id}  ${row.status}  ${row.families.join(", ")}`,
			...(row.guidance ? [row.guidance] : []),
		]),
		`Saved default: ${list.savedFamily ?? "none"}`,
	].join("\n");
}

export function formatModelProviderRemoval(
	provider: ModelProviderId,
	result: Awaited<ReturnType<ModelProviderOperations["remove"]>>,
): string {
	const label = modelProviderLabel(provider);
	const summary = result.issues.length
		? `Removal for ${label} ${result.removed ? "was partial" : "needs attention"}.`
		: result.removed
			? `Removed the saved ${label} connection.`
			: `There is no saved ${label} connection to remove.`;
	return [summary, ...result.issues, ...result.notes].join(" ");
}
