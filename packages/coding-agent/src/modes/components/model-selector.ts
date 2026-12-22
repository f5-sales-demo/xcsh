import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import {
	ABLITERATION_DEFAULT_MODEL,
	ABLITERATION_ROUTE_IDS,
	type AbliterationRoute,
	type CodexContextTier,
	getSupportedReasoningEfforts,
	isAbliterationRoute,
	isRetiredAbliterationModel,
	type Model,
	modelsAreEqual,
	ReasoningEffort,
} from "@f5-sales-demo/pi-ai";
import {
	Container,
	getKeybindings,
	Input,
	matchesKey,
	type Tab,
	TabBar,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@f5-sales-demo/pi-tui";
import { filterCurrentBrowserModels } from "../../config/model-catalog";
import type {
	ModelRegistry,
	ProviderAccessState,
	ProviderDiscoveryState,
	ProviderDiscoveryStatus,
	ProviderPickerMetadata,
} from "../../config/model-registry";

export { filterCurrentBrowserModels } from "../../config/model-catalog";

import { getKnownRoleIds, getRoleInfo, MODEL_ROLE_IDS } from "../../config/model-registry";
import { isRetiredAbliterationSelector, parseModelString, resolveModelRoleValue } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import { type ThemeColor, theme } from "../../modes/theme/theme";

import {
	LITELLM_FAMILY_IDS,
	LITELLM_FAMILY_TIERS,
	LITELLM_MODEL_FAMILIES,
	type LiteLLMFamilyId,
	type LiteLLMFamilyModels,
	type LiteLLMFamilyPreview,
} from "../../routing/litellm-family";
import { isLiteLLMFamily, MODEL_FAMILIES, type ModelFamilyId } from "../../routing/model-families";
import type { AgentSession } from "../../session/agent-session";
import { fuzzyFilter } from "../../utils/fuzzy";
import { getProviderDisplayName } from "../controllers/provider-presentation";
import { getTabBarTheme } from "../shared";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	type SelectorFrameLine,
	selectorCancelHint,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorNavigationHint,
	selectorProse,
	selectorRow,
} from "./selector-frame";
import { hasActiveLlmProvider } from "./welcome-checks";

export { getProviderDisplayName } from "../controllers/provider-presentation";

export function reasoningLabel(level: ThinkingLevel, model?: Model): string {
	if (level === ThinkingLevel.Off && model?.id === ABLITERATION_DEFAULT_MODEL && isAbliterationRoute(model.provider))
		return "Low · hide trace";
	return (
		{
			inherit: "Provider default",
			off: "Off",
			minimal: "Minimal",
			low: "Low",
			medium: "Medium",
			high: "High",
			xhigh: "Extra high",
			max: "Maximum",
			ultra: "Ultra",
		}[level] ?? level
	);
}

function formatContextSize(tokens: number): string {
	return `${Math.round(tokens / 1_000)}K`;
}
export interface ModelNavigationContext {
	initialSearchInput?: string;
	initialSearchCursor?: number;
	initialProvider?: string;
	initialSelector?: string;
}

function normalizeSearchText(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

function compactSearchText(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function getAlphaSearchTokens(query: string): string[] {
	return [...normalizeSearchText(query).matchAll(/[a-z]+/g)].map(match => match[0]).filter(token => token.length > 0);
}

export interface ModelItem {
	kind: "provider";
	provider: string;
	id: string;
	model: Model;
	selector: string;
	disabled?: boolean;
	sectionLabel?: string;
	groupId?: string;
	connections?: AbliterationModelItem[];
}

type AbliterationModelItem = ModelItem & { provider: AbliterationRoute };

const ABLITERATION_MODEL_USES = new Map([
	[ABLITERATION_DEFAULT_MODEL, "Coding and long text"],
	["abliterated-model-large-flash", "Screenshots and long text-and-image inputs"],
	["abliterated-model", "Text and images, with a smaller context window and finer reasoning controls"],
]);
const ABLITERATION_MODEL_IDS = [...ABLITERATION_MODEL_USES.keys()];

const ABLITERATION_CONNECTIONS: Record<AbliterationRoute, { label: string; description: string }> = {
	abliteration: { label: "Standard · Chat Completions", description: "" },
	"abliteration-responses": { label: "Responses", description: "OpenAI Responses compatibility" },
	"abliteration-messages": { label: "Messages", description: "Native URL fetch and input-token counting" },
};

function abliterationModelRank(id: string): number {
	const rank = ABLITERATION_MODEL_IDS.indexOf(id);
	return rank === -1 ? ABLITERATION_MODEL_IDS.length : rank;
}

function modelMatches(item: ModelItem | CanonicalModelItem, model: Model | undefined): boolean {
	return item.kind === "provider" && item.connections
		? item.connections.some(route => modelsAreEqual(model, route.model))
		: modelsAreEqual(model, item.model);
}

const abliterationPrice = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 0,
	maximumFractionDigits: 12,
});

function abliterationCatalogDetails(model: Model): string[] {
	const use = ABLITERATION_MODEL_USES.get(model.id);
	const tokens = model.contextWindow;
	const inputs = model.input?.map(type => (type === "image" ? "images" : type)).join(", ");
	const { cost } = model;
	return [
		...(use ? [use] : []),
		...(tokens > 0 ? [`Context: ${tokens.toLocaleString("en-US")} tokens`] : []),
		...(inputs ? [`Inputs: ${inputs[0].toUpperCase()}${inputs.slice(1)}`] : []),
		...(cost?.pricingKnown
			? [
					`USD per 1M tokens: ${abliterationPrice.format(cost.input)} input · ${abliterationPrice.format(cost.output)} output · ${abliterationPrice.format(cost.cacheRead)} cached input`,
				]
			: []),
	];
}

interface CanonicalModelItem {
	kind: "canonical";
	id: string;
	model: Model;
	selector: string;
	variantCount: number;
	searchText: string;
	normalizedSearchText: string;
	compactSearchText: string;
}

interface ScopedModelItem {
	model: Model;
	thinkingLevel?: string;
}

export interface DefaultPickerModelPresentation {
	model: Model;
	displaySelector: string;
	selector: string;
}

/** Present every service selector exactly; access tiers are not interchangeable aliases. */
export function presentModelsForDefaultPicker(
	models: readonly Model[],
	_explicitlyScoped = false,
): DefaultPickerModelPresentation[] {
	return models
		.filter(model => model.visibility !== "hide" && !isRetiredAbliterationModel(model))
		.map(model => {
			const selector = `${model.provider}/${model.id}`;
			return { model, displaySelector: selector, selector };
		});
}

export function getModelSearchText(item: DefaultPickerModelPresentation): string {
	const { model, selector } = item;
	return [
		model.provider,
		model.publisher,
		model.family,
		model.tier,
		model.name,
		model.description,
		isAbliterationRoute(model.provider) ? ABLITERATION_MODEL_USES.get(model.id) : undefined,
		selector,
	]
		.filter(Boolean)
		.join(" ");
}

function getModelDisplayName(model: Model): string {
	if (model.litellmAudit?.capability === "chat") return `${model.name} · Chat only`;
	const tieredName = [model.family, model.tier].filter(Boolean).join(" ");
	if (tieredName && compactSearchText(tieredName) === compactSearchText(model.name)) return tieredName;
	return /^gpt-\d/i.test(model.name)
		? model.name
				.replace(/^gpt/i, "GPT")
				.replace(/-(sol|terra|luna|astra)$/i, (_, tier: string) => ` ${tier[0].toUpperCase()}${tier.slice(1)}`)
		: model.name;
}

function getModelPublisher(model: Model): string {
	if (model.publisher) return model.publisher;
	if (model.provider.startsWith("google-")) return "Google";
	if (model.provider === "openai" || model.provider === "openai-codex") return "OpenAI";
	if (model.provider === "anthropic") return "Anthropic";
	return getProviderDisplayName(model.provider);
}

function getModelFamily(model: Model): string {
	if (model.family) return model.family;
	if (model.provider === "anthropic" && /^claude-(?:haiku|sonnet|opus)-/i.test(model.id)) return "Claude";
	return (
		model.name.match(/^(?:Gemini\s+\d+(?:\.\d+)?|GPT-\d+(?:\.\d+)?|Claude\s+\S+(?:\s+\d+(?:\.\d+)?)?)/i)?.[0] ??
		model.name
	);
}

function modelHierarchyKey(item: ModelItem, includeProvider: boolean): string {
	return [
		includeProvider ? (item.connections ? "Abliteration" : getProviderDisplayName(item.provider)) : "",
		item.connections ? "Abliteration" : (item.sectionLabel ?? getModelPublisher(item.model)),
		getModelFamily(item.model),
	]
		.join("\0")
		.toLocaleLowerCase();
}

function sortModelsByHierarchy(items: ModelItem[], includeProvider: boolean): void {
	items.sort((left, right) => {
		if (left.connections && right.connections) {
			const rank = abliterationModelRank(left.id) - abliterationModelRank(right.id);
			if (rank !== 0) return rank;
		}
		return modelHierarchyKey(left, includeProvider).localeCompare(modelHierarchyKey(right, includeProvider));
	});
}

const LOCAL_PROVIDER_IDS = new Set(["ollama", "vllm", "lm-studio", "llama.cpp"]);
const LOCAL_PROVIDERS_TAB = "local-providers";

export interface ProviderModelGroup {
	id: string;
	label: string;
	classification: "authenticated" | "local";
	discoveryStatus: ProviderDiscoveryStatus;
	stale: boolean;
	models: ModelItem[];
	providers: string[];
}

function modelItems(
	models: readonly Model[],
	currentOnly = true,
	getPickerMetadata: (provider: string) => ProviderPickerMetadata | undefined = () => undefined,
	getAccessState: (provider: string) => ProviderAccessState | undefined = () => undefined,
): ModelItem[] {
	return presentModelsForDefaultPicker(currentOnly ? filterCurrentBrowserModels(models) : models).map(item => ({
		kind: "provider",
		provider: item.model.provider,
		id: item.displaySelector.slice(item.displaySelector.indexOf("/") + 1),
		model: item.model,
		selector: item.selector,
		disabled: getAccessState(item.model.provider)?.selectable === false,
		sectionLabel: getPickerMetadata(item.model.provider)?.sectionLabel,
		groupId: getPickerMetadata(item.model.provider)?.groupId,
	}));
}

function pickerProviderFilter(allowlist: readonly string[]): (provider: string) => boolean {
	const allowed = new Set(allowlist);
	return provider => allowed.size === 0 || allowed.has(provider);
}

function listPickerModels(registry: ModelRegistry, providerVisible: (provider: string) => boolean): Model[] {
	const available = registry.getAvailable().filter(model => providerVisible(model.provider));
	for (const model of registry.getAll()) {
		if (!providerVisible(model.provider)) continue;
		const discovery = registry.getProviderDiscoveryState?.(model.provider);
		if (
			discovery?.stale &&
			discovery.models.includes(model.id) &&
			registry.getProviderAccessState?.(model.provider)?.status !== "unconfigured" &&
			!available.some(candidate => modelsAreEqual(candidate, model))
		) {
			available.push(model);
		}
	}
	return available;
}

function isPickerModelDisabled(registry: ModelRegistry, model: Model, scoped: boolean): boolean {
	const { provider } = model;
	if (isAbliterationRoute(provider)) {
		return (
			registry.getProviderAccessState?.(provider)?.selectable === false ||
			registry.authStorage?.hasAuth?.(provider) === false ||
			!registry.getAll().some(candidate => candidate.visibility !== "hide" && modelsAreEqual(candidate, model))
		);
	}
	return !scoped && registry.getProviderAccessState?.(provider)?.selectable === false;
}

export function hasUsablePickerModel(
	registry: ModelRegistry,
	allowlist: readonly string[],
	scope: readonly ScopedModelItem[],
): boolean {
	const scoped = scope.length > 0;
	const models = scoped
		? scope.map(entry => entry.model)
		: filterCurrentBrowserModels(listPickerModels(registry, pickerProviderFilter(allowlist)));
	return presentModelsForDefaultPicker(models).some(
		({ model }) =>
			!isPickerModelDisabled(registry, model, scoped) && hasActiveLlmProvider(model, registry.authStorage, registry),
	);
}

/** Provider identity is independent of catalog discovery success. */
export function buildProviderModelGroups(
	models: readonly Model[],
	getDiscoveryState: (provider: string) => ProviderDiscoveryState | undefined,
	configuredProviderOrder: readonly string[] = [],
	currentProvider?: string,
	hasAuth: (provider: string) => boolean = () => true,
	currentOnly = true,
	inventory: readonly string[] = [],
	getPickerMetadata: (provider: string) => ProviderPickerMetadata | undefined = () => undefined,
	getAccessState: (provider: string) => ProviderAccessState | undefined = () => undefined,
): ProviderModelGroup[] {
	const items = modelItems(models, currentOnly, getPickerMetadata, getAccessState);
	const byProvider = new Map<string, ModelItem[]>();
	for (const item of items) {
		const providerItems = byProvider.get(item.groupId ?? item.provider) ?? [];
		providerItems.push(item);
		byProvider.set(item.groupId ?? item.provider, providerItems);
	}

	for (const provider of inventory) {
		const groupId = getPickerMetadata(provider)?.groupId ?? provider;
		if (!byProvider.has(groupId)) byProvider.set(groupId, []);
	}
	const authenticated: ProviderModelGroup[] = [];
	const localProviders: string[] = [];
	const localItems: ModelItem[] = [];
	let localStale = false;
	for (const [groupId, providerItems] of byProvider) {
		const providers = [
			...new Set([
				...providerItems.map(item => item.provider),
				...inventory.filter(provider => (getPickerMetadata(provider)?.groupId ?? provider) === groupId),
			]),
		];
		const discovery = providers.map(provider => getDiscoveryState(provider)).find(Boolean);
		if (providers.length > 0 && providers.every(provider => LOCAL_PROVIDER_IDS.has(provider))) {
			localProviders.push(...providers);
			localStale ||= discovery?.status !== "ok" || discovery.stale;
			localItems.push(...providerItems);
			continue;
		}
		if (!providers.some(provider => hasAuth(provider) || inventory.includes(provider))) continue;
		sortModelsByHierarchy(providerItems, false);
		const accessStates = providers.map(provider => getAccessState(provider)).filter(state => state !== undefined);
		const statuses = accessStates.map(state => state.status);
		const groupMetadata = providers.map(getPickerMetadata).find(metadata => metadata?.groupLabel);
		authenticated.push({
			id: groupId,
			label: groupMetadata?.groupLabel ?? getProviderDisplayName(groupId),
			classification: "authenticated",
			discoveryStatus: statuses.includes("reauth-required")
				? "unauthenticated"
				: providers.some(provider => getDiscoveryState(provider)?.status === "unavailable")
					? "unavailable"
					: (discovery?.status ?? "idle"),
			stale:
				accessStates.length > 0
					? accessStates.some(state => state.catalogFreshness === "stale")
					: providers.some(provider => getDiscoveryState(provider)?.stale ?? true),
			providers,
			models: providerItems,
		});
	}

	const configuredRank = new Map<string, number>();
	for (const provider of configuredProviderOrder) {
		const normalized = provider.trim().toLowerCase();
		if (normalized && !configuredRank.has(normalized)) configuredRank.set(normalized, configuredRank.size);
	}
	authenticated.sort((left, right) => {
		if (left.providers.includes(currentProvider ?? "") && !right.providers.includes(currentProvider ?? "")) return -1;
		if (right.providers.includes(currentProvider ?? "") && !left.providers.includes(currentProvider ?? "")) return 1;
		const leftRank = configuredRank.get(left.id.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
		const rightRank = configuredRank.get(right.id.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
		if (leftRank !== rightRank) return leftRank - rightRank;
		return left.label.localeCompare(right.label);
	});

	if (localProviders.length > 0) {
		sortModelsByHierarchy(localItems, true);
		const localGroup: ProviderModelGroup = {
			id: LOCAL_PROVIDERS_TAB,
			label: "Local Providers",
			classification: "local",
			discoveryStatus: localStale ? "cached" : "ok",
			stale: localStale,
			models: localItems,
			providers: localProviders,
		};
		if (currentProvider && LOCAL_PROVIDER_IDS.has(currentProvider)) authenticated.unshift(localGroup);
		else authenticated.push(localGroup);
	}
	return authenticated;
}

interface RoleAssignment {
	model: Model;
	thinkingLevel: ThinkingLevel;
}

export interface ModelSelection {
	thinkingDisplay?: "summarized" | "omitted";
	scope: "conversation" | "default" | "role";
	model: Model;
	selector: string;
	thinkingLevel: ThinkingLevel;
	/** Provider-wide context policy, present only for supported OpenAI routes. */
	contextTier?: CodexContextTier;
	role?: string;
	reviewedDefaultFamily?: ModelFamilyId | "none";
}
type FamilyPreview = { family: LiteLLMFamilyId; loading: boolean; result?: LiteLLMFamilyPreview; error?: string };

interface ModelFamilyPicker {
	getStatus(): ReturnType<AgentSession["getModelPickerStatus"]>;
	isConfigured(family: LiteLLMFamilyId): boolean;
	prepare(family: LiteLLMFamilyId): Promise<LiteLLMFamilyPreview>;
	apply(family: LiteLLMFamilyId, models: LiteLLMFamilyModels): Promise<void>;
}

const FAMILY_CHOICES = [...LITELLM_FAMILY_IDS, "catalog"] as const;
const ROUTING_MODE_LABELS = { auto: "Auto", shadow: "Shadow", off: "Routing off" } as const;
const FAMILY_TIER_JOBS = {
	"litellm/anthropic": {
		utility: "Classify intent when needed",
		balanced: "Answer ordinary requests",
		frontier: "Handle complex turns",
	},
	"litellm/openai": {
		utility: "Handle quick requests",
		balanced: "Handle routine tasks",
		frontier: "Handle complex turns",
	},
} as const;

type RoleSelectCallback = (selection: ModelSelection) => boolean | undefined | Promise<boolean | undefined>;
type CancelCallback = () => void;
interface MenuRoleAction {
	label: string;
	role: string; // now accepts custom role strings
}

/**
 * Component that renders a model selector with provider tabs and context menu.
 * - Tab/Arrow Left/Right: Switch between provider tabs
 * - Arrow Up/Down: Navigate model list
 * - Enter: Open context menu to select action
 * - Escape: Close menu or selector
 */
export class ModelSelectorComponent extends Container {
	#searchInput: Input;
	#tabBar: TabBar | null = null;
	#allModels: ModelItem[] = [];
	#filteredModels: ModelItem[] = [];
	#canonicalModels: CanonicalModelItem[] = [];
	#filteredCanonicalModels: CanonicalModelItem[] = [];
	#selectedIndex: number = 0;
	#roles = {} as Record<string, RoleAssignment | undefined>;
	#settings = null as unknown as Settings;
	#modelRegistry = null as unknown as ModelRegistry;
	#onSelectCallback = (() => {}) as RoleSelectCallback;
	#onCancelCallback = (() => {}) as CancelCallback;
	#errorMessage?: unknown;
	#roleWarnings = new Map<string, Set<string>>();
	#tui: TUI;
	#scopedModels: ReadonlyArray<ScopedModelItem>;
	#temporaryOnly: boolean;
	#currentModel: Model | undefined;
	#providerGroups: ProviderModelGroup[] = [];
	#refreshingProvider?: string;
	#spinnerFrame = 0;
	#spinnerTimer?: ReturnType<typeof setInterval>;
	#pendingRefreshes = 0;
	#detailOffset = 0;
	#detailCapacity = 1;
	#detailLength = 0;
	#detailWidth = 0;
	#menuDetails = new SelectorDetailPager();

	#disposed = false;
	#initialProvider?: string;
	#initialSelector?: string;
	#openInitialSelection = false;
	getNavigationContext(): ModelNavigationContext {
		return {
			initialSearchInput: this.#searchInput.getValue(),
			initialSearchCursor: this.#searchInput.getCursorPosition(),
			initialProvider: this.#getActiveProvider(),
			initialSelector: this.#getSelectedItem()?.selector,
		};
	}
	override render(width: number): string[] {
		const height = this.#tui.terminal?.rows ?? 24;
		if (this.#familyPreview) return this.#renderFamilyPreview(width, height, this.#familyPreview);
		if (this.#familyIndex !== undefined) return this.#renderFamilyChoices(width, height, this.#familyIndex);
		if (this.#defaultReview && this.#menuItem) return this.#renderDefaultReview(width, height, this.#menuItem);
		const inner = selectorFrameContentWidth(width);
		const selected = this.#menuItem ?? this.#getSelectedItem();
		const wide = width >= 80;
		const searching = Boolean(this.#searchInput.getValue());
		let body: SelectorFrameLine[] = [];
		let selectedBodyIndex: number | undefined;
		let stickyBodyRows = 0;
		let minimumDetailRows = 0;
		let bodyHeading = "";
		let actions: SelectorFrameLine[] = [];
		const details: string[] = [];
		let navigation: string[] = [];
		let title = "Choose a model";
		let purpose = "";
		let footer = [
			selectorNavigationHint("choose"),
			[
				this.#providerGroups.length > 1 ? "Tab: provider" : "",
				selectorCancelHint(searching ? "clear search" : "back"),
			]
				.filter(Boolean)
				.join(" · "),
		];
		if (this.#isMenuOpen && selected) {
			const connection = isAbliterationRoute(selected.model.provider)
				? ABLITERATION_CONNECTIONS[selected.model.provider]
				: undefined;
			if (this.#menuStep !== "connection") details.push(selected.selector);
			title =
				this.#menuStep === "thinking"
					? "Reasoning"
					: this.#menuStep === "context"
						? "Context window"
						: this.#menuStep === "connection"
							? "Advanced connection options"
							: getModelDisplayName(selected.model);
			const labels = this.#menuLabels(selected.model);
			purpose =
				this.#menuStep === "thinking"
					? connection
						? `Connection: ${connection.label}`
						: "Choose reasoning for this model."
					: this.#menuStep === "connection"
						? this.#isItemDisabled(selected)
							? "Selected connection unavailable. Choose again."
							: getModelDisplayName(selected.model)
						: this.#menuStep === "context"
							? "This provider-wide setting controls the usable context window. Scope controls only the model and reasoning assignment."
							: this.#menuStep === "scope"
								? "Choose where this model applies."
								: "Choose a role.";
			bodyHeading = this.#menuStep === "scope" ? "Scope" : this.#menuStep === "role" ? "Roles" : "";
			body = labels.map((label, i) => selectorRow([label], [inner - 2], i === this.#menuSelectedIndex));
			selectedBodyIndex = this.#menuSelectedIndex;
			if (this.#menuStep === "scope")
				details.push(
					[
						"Future conversations keep their saved default.",
						"Also switches the active conversation.",
						"Applies when routing uses that role.",
					][this.#menuSelectedIndex],
				);
			else if (this.#menuStep === "thinking") {
				const effort = this.#getThinkingLevelsForModel(selected.model)[this.#menuSelectedIndex];
				if (effort === ThinkingLevel.High) details.unshift("Starting point for multi-step work.");
				else if (effort === ThinkingLevel.Max)
					details.unshift("For difficult work where response time matters less.");
				else if (effort === undefined && connection)
					details.unshift("Choose which protocol sends requests to this model.");
				if (selected.model.api === "anthropic-messages") {
					details.push(`Thinking text: ${this.#menuThinkingDisplay === "omitted" ? "Omitted" : "Summarized"}`);
					actions.push(selectorProse("Ctrl+T: change thinking text"));
				}
			} else if (this.#menuStep === "connection") {
				const route = this.#menuConnections[this.#menuSelectedIndex];
				const description = route && ABLITERATION_CONNECTIONS[route.provider].description;
				if (route && this.#isItemDisabled(route)) details.push("Reconnect or refresh to use this connection.");
				else if (description) details.push(description);
				details.push("Project policy governs web tools.");
			} else if (this.#menuStep === "context") {
				const context = this.#contextActions(selected.model)[this.#menuSelectedIndex];
				if (context) {
					details.push(`Usable window: ${formatContextSize(context.effectiveContextWindow)}.`);
					details.push(`Automatic compaction begins at ${formatContextSize(context.autoCompactTokenLimit)}.`);
				}
			}
			if (this.#errorMessage)
				details.push(`Could not apply: ${String(this.#errorMessage)}. ${selectorKeys("confirm")} to retry.`);
			footer = [
				selectorNavigationHint(
					this.#menuStep === "role" || (this.#menuStep === "scope" && this.#menuSelectedIndex !== 2)
						? "apply"
						: "continue",
				),
				selectorCancelHint(),
			];
		} else {
			const group = this.#providerGroups[this.#activeTabIndex];
			const refreshing = this.#refreshingProvider === group?.id && group !== undefined;
			const isUnavailable = (item: ModelItem | CanonicalModelItem) =>
				this.#isItemDisabled(item) && !(refreshing && group.providers.includes(item.model.provider));
			const tabLines = this.#tabBar?.render(inner, false) ?? [];
			const activeTabRow = group ? tabLines.findIndex(line => Bun.stripANSI(line).includes(group.label)) : -1;
			const visibleTabs = activeTabRow > 1 ? [tabLines[0], tabLines[activeTabRow]] : tabLines.slice(0, 2);
			navigation = [...visibleTabs, ...this.#searchInput.render(inner, "Search all providers: ")];
			bodyHeading = wide ? "" : "Models";
			actions = [
				selectorProse(`Ctrl+R: refresh${this.#onLogin ? " · Ctrl+L: add provider" : ""}`),
				...(this.#familyPicker && !this.#scopedModels.length ? [selectorProse("Ctrl+F: Model families")] : []),
			];
			const showProvider = wide && searching;
			const widths = showProvider ? [inner - 42, 18, 18] : wide ? [inner - 24, 20] : [inner - 2];
			if (this.#scopedModels.length) purpose = "Showing models from --models scope";
			if (selected) {
				const name = getModelDisplayName(selected.model);
				const provider = this.#rowProviderLabel(selected);
				const tabRepresentsProvider = group && (group.id === selected.model.provider || group.label === provider);
				const tabShowsProvider = tabRepresentsProvider && activeTabRow >= 0;
				const showProviderDetail = searching
					? !showProvider || visibleWidth(provider) > widths[1]
					: !tabShowsProvider;
				const hasConnections = selected.kind === "provider" && selected.connections;
				const hasExactSelector =
					this.#searchInput.getValue().includes("/") ||
					(!hasConnections && (name !== selected.model.id || (!searching && !tabRepresentsProvider)));
				const unavailable = isUnavailable(selected);
				const [transientStatus = "", ...providerStatuses] = this.#renderProviderStatus();
				const detailValues = [
					...(isAbliterationRoute(selected.model.provider) ? abliterationCatalogDetails(selected.model) : []),
					...(visibleWidth(name) > Math.max(0, widths[0]) ? [`Model: ${name}`] : []),
					...(showProviderDetail
						? [`Provider: ${!searching && tabRepresentsProvider ? group.label : provider}`]
						: []),
					...(selected.model.description ? [`Description: ${selected.model.description}`] : []),
					...(hasExactSelector ? [`Selector: ${selected.selector}`] : []),
					...this.#assignmentDetails(selected, wide && !unavailable),
					...(this.#roleWarnings.get(selected.model.provider) ?? []),
					...(unavailable
						? [wide ? "Reconnect or refresh this provider." : "Unavailable · reconnect or refresh this provider."]
						: []),
					...[transientStatus, ...providerStatuses].filter(line => line.trim()),
					...(this.#errorMessage ? [`Error: ${String(this.#errorMessage)}`] : []),
				];
				const wrappedDetails = detailValues.flatMap(value => wrapTextWithAnsi(value, inner));
				if (this.#detailWidth !== inner) this.#detailOffset = 0;
				this.#detailWidth = inner;
				// Frame, section headings, and one selected result.
				const chromeRows =
					8 +
					navigation.length +
					Math.min(2, purpose ? wrapTextWithAnsi(purpose, inner).length : 0) +
					actions.reduce((rows, action) => rows + wrapTextWithAnsi(action.content, inner).length, 0) +
					footer.filter(Boolean).reduce((rows, hint) => rows + wrapTextWithAnsi(hint, inner).length, 0);
				this.#detailLength = wrappedDetails.length;
				const available = height - chromeRows;
				const statusRows = transientStatus.trim() ? wrapTextWithAnsi(transientStatus, inner).length : 0;
				const reservedStatusRows = Math.max(
					2,
					group ? wrapTextWithAnsi(`  ⠋ Refreshing ${group.label} model list…`, inner).length : 0,
				);
				const detailRows = this.#detailLength + Math.max(0, reservedStatusRows - statusRows);
				// A remapped key hint can wrap. Budget for the longest page range before slicing.
				const pagingHintRows = wrapTextWithAnsi(
					this.#detailPagingHint(this.#detailLength, this.#detailLength),
					inner,
				).length;
				this.#detailCapacity = Math.max(1, available - pagingHintRows);
				const lastPageOffset =
					Math.max(0, Math.ceil(this.#detailLength / this.#detailCapacity) - 1) * this.#detailCapacity;
				this.#detailOffset = Math.min(this.#detailOffset, lastPageOffset);
				details.push(...wrappedDetails.slice(this.#detailOffset, this.#detailOffset + this.#detailCapacity));
				// Keep space for the spinner at this width while the catalog is idle.
				minimumDetailRows = Math.min(this.#detailCapacity, detailRows);
			} else {
				this.#detailLength = 0;
			}
			if (this.#detailLength > this.#detailCapacity) {
				const first = this.#detailOffset + 1;
				const last = Math.min(this.#detailLength, this.#detailOffset + this.#detailCapacity);
				footer.push(this.#detailPagingHint(first, last));
			}
			if (wide) {
				body.push(
					selectorRow(
						showProvider ? ["Model", "Provider", "Assignment"] : ["Model", "Assignment"],
						widths,
						false,
						"muted",
					),
				);
				stickyBodyRows = 1;
			}
			for (let i = 0; i < this.#filteredModels.length; i++) {
				const item = this.#filteredModels[i];
				if (i === this.#selectedIndex) selectedBodyIndex = body.length;
				const cells = [getModelDisplayName(item.model)];
				if (showProvider) cells.push(this.#rowProviderLabel(item));
				if (wide) cells.push(isUnavailable(item) ? "Unavailable" : this.#assignmentLabel(item));
				body.push(selectorRow(cells, widths, i === this.#selectedIndex));
			}
			if (!this.#filteredModels.length)
				body.push(selectorProse(this.#getProviderEmptyStateMessage() ?? "No matching models"));
		}
		const visibleDetails = this.#isMenuOpen
			? this.#menuDetails.render(details.filter(Boolean), inner, Math.max(1, Math.floor(height / 4)))
			: details;
		if (this.#isMenuOpen) footer.push(...this.#menuDetails.hint);
		return selectorFrame(width, height, title, purpose, navigation, body, visibleDetails, footer, {
			minimumDetailRows,
			bodyHeading,
			detailHeading: "Details",
			actions,
			selectedBodyIndex,
			selectedDetail: this.#isMenuOpen ? "automatic" : "provided",
			stickyBodyRows,
		});
	}

	#detailPagingHint(first: number, last: number): string {
		return `${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: details ${first}–${last} of ${this.#detailLength}`;
	}

	#rowProviderLabel(item: ModelItem | CanonicalModelItem): string {
		return item.kind === "provider" && item.connections
			? "Abliteration"
			: getProviderDisplayName(item.model.provider);
	}

	#assignedRoles(item: ModelItem | CanonicalModelItem) {
		return Object.entries(this.#roles).flatMap(([role, assignment]) =>
			assignment && modelMatches(item, assignment.model)
				? [{ name: getRoleInfo(role, this.#settings).name, assignment }]
				: [],
		);
	}

	#assignmentLabel(item: ModelItem | CanonicalModelItem): string {
		return (
			[
				...(modelMatches(item, this.#currentModel) ? ["Active"] : []),
				...this.#assignedRoles(item).map(({ name }) => name),
			].join(", ") || "Unassigned"
		);
	}

	#assignmentDetails(item: ModelItem | CanonicalModelItem, statusInRow: boolean): string[] {
		const active = modelMatches(item, this.#currentModel);
		const roles = this.#assignedRoles(item);
		const values = [
			...(active && !statusInRow ? ["Active"] : []),
			...roles.map(
				({ name, assignment }) => `${name} (${reasoningLabel(assignment.thinkingLevel, assignment.model)})`,
			),
			...(!active && roles.length === 0 && !statusInRow ? ["Unassigned"] : []),
		];
		return values.length ? [`Assignments: ${values.join(", ")}`] : [];
	}

	#stopSpinner(): void {
		if (this.#spinnerTimer) clearInterval(this.#spinnerTimer);
		this.#spinnerTimer = undefined;
	}

	dispose(): void {
		this.#disposed = true;
		this.#stopSpinner();
	}

	#renderProviderStatus(): string[] {
		if (this.#isMenuOpen) return [];
		const group = this.#providerGroups[this.#activeTabIndex];
		// Reserve the same status area for every provider. Updating status never moves the catalog.
		const rows = Array<string>(1 + Math.max(1, ...this.#providerGroups.map(group => group.providers.length))).fill(
			"",
		);
		if (!group || this.#searchInput.getValue().trim()) return rows;
		const refreshing = this.#refreshingProvider === group.id;
		if (refreshing) {
			const frames = theme.spinnerFrames.length ? theme.spinnerFrames : ["⠋", "⠙", "⠹", "⠸"];
			rows[0] = theme.fg(
				"muted",
				`  ${frames[this.#spinnerFrame % frames.length]} Refreshing ${group.label} model list…`,
			);
		} else if (
			group.providers.some(
				provider => this.#modelRegistry.getProviderDiscoveryState?.(provider)?.status === "cached",
			)
		) {
			const state = this.#modelRegistry.getProviderDiscoveryState?.(group.id);
			const age = this.#formatDiscoveryAge(state?.fetchedAt);
			rows[0] = theme.fg("muted", `  Cached model list${age ? ` from ${age}` : ""}. Ctrl+R to refresh.`);
		}
		for (const [index, provider] of group.providers.entries()) {
			const state = this.#modelRegistry.getProviderDiscoveryState?.(provider);
			const access = this.#modelRegistry.getProviderAccessState?.(provider);
			const label = group.providers.length > 1 ? `${getProviderDisplayName(provider)}: ` : "";
			let message = "";
			let color: ThemeColor = "muted";
			if (state?.error) {
				message = `${label}${state.error} · Ctrl+R: retry`;
				color = "warning";
			} else if (state?.status === "unauthenticated" || group.discoveryStatus === "unauthenticated") {
				message = `${label}Authentication required · Ctrl+L: login`;
				color = "warning";
			} else if (!state || state.status === "idle") {
				if (access?.status === "connected") {
					message = `${label}${access.credentialSource === "keyless" ? "Available" : "Connected"}`;
				} else if (access?.status === "configured-unverified") {
					message = `${label}Configured`;
				} else {
					message = `${label}Availability unverified · Ctrl+R: refresh`;
				}
			} else if (state.status === "ok" && state.models.length === 0)
				message = `${label}Empty catalog · Ctrl+R: refresh`;
			rows[index + 1] = theme.fg(color, message);
		}
		return rows;
	}

	#resetDetailPage(): void {
		this.#detailOffset = 0;
	}

	#menuRoleActions: MenuRoleAction[] = [];

	// Tab state
	#providers: string[] = [];
	#activeTabIndex: number = 0;

	// Context menu state
	#isMenuOpen: boolean = false;
	#menuSelectedIndex: number = 0;
	#menuStep: "thinking" | "connection" | "context" | "scope" | "role" = "thinking";
	#menuScope: ModelSelection["scope"] = "conversation";
	#menuItem?: ModelItem | CanonicalModelItem;
	#menuConnections: AbliterationModelItem[] = [];
	#applying = false;
	#familyPicker?: ModelFamilyPicker;
	#familyIndex?: number;
	#familyPreview?: FamilyPreview;
	#familyDetails = new SelectorDetailPager();
	#catalogEntry?: "direct" | "from-families";
	#catalogOpened = false;
	#defaultReview?: ModelFamilyId;
	#onLogin?: () => void;
	#currentThinkingLevel: ThinkingLevel = ThinkingLevel.Inherit;
	#menuSelectedRole: string | null = null;
	#menuThinkingLevel: ThinkingLevel = ThinkingLevel.Inherit;
	#menuThinkingDisplay: "summarized" | "omitted" = "summarized";
	#menuContextTier?: CodexContextTier;

	constructor(
		tui: TUI,
		_currentModel: Model | undefined,
		settings: Settings,
		modelRegistry: ModelRegistry,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		onSelect: RoleSelectCallback,
		onCancel: () => void,
		options?: {
			temporaryOnly?: boolean;
			initialSearchInput?: string;
			initialSearchCursor?: number;
			initialProvider?: string;
			initialSelector?: string;
			openInitialSelection?: boolean;
			catalogEntry?: "direct" | "from-families";
			currentThinkingLevel?: ThinkingLevel;
			onLogin?: () => void;
			familyPicker?: ModelFamilyPicker;
		},
	) {
		super();

		this.#tui = tui;
		this.#settings = settings;
		this.#modelRegistry = modelRegistry;
		this.#scopedModels = scopedModels;
		this.#onSelectCallback = onSelect;
		this.#onCancelCallback = onCancel;
		this.#temporaryOnly = options?.temporaryOnly ?? false;
		this.#onLogin = options?.onLogin;
		this.#familyPicker = this.#temporaryOnly ? undefined : options?.familyPicker;
		this.#catalogEntry = options?.catalogEntry;
		this.#initialProvider = options?.initialProvider;
		this.#initialSelector = options?.initialSelector;
		this.#openInitialSelection = options?.openInitialSelection ?? false;
		this.#currentModel = _currentModel;
		this.#currentThinkingLevel = options?.currentThinkingLevel ?? ThinkingLevel.Inherit;
		const initialSearchInput = options?.initialSearchInput;

		// Initialize menu role actions (built-in + custom from settings)
		this.#buildMenuRoleActions();

		// Load current role assignments from settings
		this.#loadRoleModels();

		// Create search input
		this.#searchInput = new Input();
		if (initialSearchInput) {
			this.#searchInput.setValue(initialSearchInput);
			this.#searchInput.setCursorPosition(options?.initialSearchCursor ?? initialSearchInput.length);
		}
		this.#searchInput.onSubmit = () => {
			// Enter on search input opens menu if we have a selection
			if (this.#filteredModels[this.#selectedIndex]) {
				this.#openMenu();
			}
		};
		if (this.#familyPicker && !this.#catalogEntry) this.#familyIndex = this.#initialFamilyIndex();
		else this.#openCatalog();
	}

	#openCatalog(): void {
		this.#familyIndex = undefined;
		if (this.#catalogOpened) return;
		this.#catalogOpened = true;
		this.#loadModels().then(() => {
			if (this.#disposed) return;
			this.#buildProviderTabs();
			this.#updateTabBar();
			// Always apply the current search query — the user may have typed
			// while models were loading asynchronously.
			const currentQuery = this.#searchInput.getValue();
			if (currentQuery) {
				this.#filterModels(currentQuery);
			} else {
				this.#applyTabFilter();
			}
			const initial =
				this.#initialSelector ??
				(this.#currentModel ? `${this.#currentModel.provider}/${this.#currentModel.id}` : undefined);
			const initialIndex = this.#filteredModels.findIndex(
				item => item.selector === initial || item.connections?.some(route => route.selector === initial),
			);
			if (initialIndex >= 0) this.#selectedIndex = initialIndex;
			if (this.#openInitialSelection && initialIndex >= 0) this.#openMenu(this.#initialSelector);
			// Request re-render after models are loaded
			this.#tui.requestRender();
			void this.#refreshVisibleProviders().catch(error => {
				this.#errorMessage = String(error);
				this.#updateList();
				this.#tui.requestRender();
			});
		});
	}

	#buildMenuRoleActions(): void {
		this.#menuRoleActions = getKnownRoleIds(this.#settings).map(role => {
			const roleInfo = getRoleInfo(role, this.#settings);
			const roleLabel = roleInfo.tag ? `${roleInfo.tag} (${roleInfo.name})` : roleInfo.name;
			return {
				label: `Set as ${roleLabel}`,
				role,
			};
		});
	}

	#loadRoleModels(): void {
		const allModels = this.#modelRegistry.getAll();
		const matchPreferences = { usageOrder: this.#settings.getStorage()?.getModelUsageOrder() };
		for (const role of getKnownRoleIds(this.#settings)) {
			const roleValue = this.#settings.getModelRole(role);
			if (!roleValue) continue;

			const resolved = resolveModelRoleValue(roleValue, allModels, {
				settings: this.#settings,
				matchPreferences,
				modelRegistry: this.#modelRegistry,
			});
			const provider = resolved.model?.provider ?? parseModelString(roleValue)?.provider;
			if (resolved.warning && provider) {
				const warnings = this.#roleWarnings.get(provider) ?? new Set<string>();
				warnings.add(resolved.warning);
				this.#roleWarnings.set(provider, warnings);
			}
			if (resolved.model) {
				this.#roles[role] = {
					model: resolved.model,
					thinkingLevel:
						resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined
							? resolved.thinkingLevel
							: ThinkingLevel.Inherit,
				};
			}
		}
	}

	#sortModels(models: ModelItem[]): void {
		// Sort: tagged models (default/smol/slow/plan) first, then MRU, then alphabetical
		const mruOrder = this.#settings.getStorage()?.getModelUsageOrder() ?? [];
		const mruIndex = new Map(mruOrder.map((key, i) => [key, i]));

		const modelRank = (model: ModelItem) => {
			let i = 0;
			while (i < MODEL_ROLE_IDS.length) {
				const role = MODEL_ROLE_IDS[i];
				const assigned = this.#roles[role];
				if (assigned && modelsAreEqual(assigned.model, model.model)) {
					break;
				}
				i++;
			}
			return i;
		};

		const dateRe = /-(\d{8})$/;
		const latestRe = /-latest$/;

		models.sort((a, b) => {
			const aKey = a.selector;
			const bKey = b.selector;

			const aRank = modelRank(a);
			const bRank = modelRank(b);
			if (aRank !== bRank) return aRank - bRank;

			// Then MRU order (models in mruIndex come before those not in it)
			const aMru = mruIndex.get(aKey) ?? Number.MAX_SAFE_INTEGER;
			const bMru = mruIndex.get(bKey) ?? Number.MAX_SAFE_INTEGER;
			if (aMru !== bMru) return aMru - bMru;

			// By provider, then recency within provider
			const providerCmp = a.provider.localeCompare(b.provider);
			if (providerCmp !== 0) return providerCmp;

			// Priority field (lower = better, e.g. Codex priority values)
			const aPri = a.model.priority ?? Number.MAX_SAFE_INTEGER;
			const bPri = b.model.priority ?? Number.MAX_SAFE_INTEGER;
			if (aPri !== bPri) return aPri - bPri;

			// Version number descending (higher version = better model)
			const aVer = extractVersionNumber(a.id);
			const bVer = extractVersionNumber(b.id);
			if (aVer !== bVer) return bVer - aVer;

			const aIsLatest = latestRe.test(a.id);
			const bIsLatest = latestRe.test(b.id);
			const aDate = a.id.match(dateRe)?.[1] ?? "";
			const bDate = b.id.match(dateRe)?.[1] ?? "";

			// Both have dates or latest tags — sort by recency
			const aHasRecency = aIsLatest || aDate !== "";
			const bHasRecency = bIsLatest || bDate !== "";

			// Models with recency info come before those without
			if (aHasRecency !== bHasRecency) return aHasRecency ? -1 : 1;

			// If neither has recency info, fall back to alphabetical
			if (!aHasRecency) return a.id.localeCompare(b.id);

			// -latest always sorts first within recency group
			if (aIsLatest !== bIsLatest) return aIsLatest ? -1 : 1;

			// Both have dates — descending (newest first)
			if (aDate && bDate) return bDate.localeCompare(aDate);

			// One has date, other is latest — latest first
			return aIsLatest ? -1 : bIsLatest ? 1 : a.id.localeCompare(b.id);
		});
	}

	#sortCanonicalModels(models: CanonicalModelItem[]): void {
		const mruOrder = this.#settings.getStorage()?.getModelUsageOrder() ?? [];
		const mruIndex = new Map(mruOrder.map((key, i) => [key, i]));

		const modelRank = (model: CanonicalModelItem) => {
			let i = 0;
			while (i < MODEL_ROLE_IDS.length) {
				const role = MODEL_ROLE_IDS[i];
				const assigned = this.#roles[role];
				if (assigned && modelsAreEqual(assigned.model, model.model)) {
					break;
				}
				i++;
			}
			return i;
		};

		models.sort((a, b) => {
			const aRank = modelRank(a);
			const bRank = modelRank(b);
			if (aRank !== bRank) return aRank - bRank;

			const aMru = mruIndex.get(`${a.model.provider}/${a.model.id}`) ?? Number.MAX_SAFE_INTEGER;
			const bMru = mruIndex.get(`${b.model.provider}/${b.model.id}`) ?? Number.MAX_SAFE_INTEGER;
			if (aMru !== bMru) return aMru - bMru;

			const providerCmp = a.model.provider.localeCompare(b.model.provider);
			if (providerCmp !== 0) return providerCmp;

			return a.id.localeCompare(b.id);
		});
	}

	async #loadModels(): Promise<void> {
		let models: ModelItem[];

		// Use scoped models if provided via --models flag
		if (this.#scopedModels.length > 0) {
			models = presentModelsForDefaultPicker(
				this.#scopedModels.map(scoped => scoped.model),
				true,
			).map(item => ({
				kind: "provider",
				provider: item.model.provider,
				id: item.displaySelector.slice(item.displaySelector.indexOf("/") + 1),
				model: item.model,
				selector: item.selector,
			}));
		} else {
			// Render the current inventory immediately; the selected-provider refresh
			// joins the registry queue without blocking navigation on startup discovery.

			// Check for models.json errors
			const loadError = this.#modelRegistry.getError();
			if (loadError) {
				this.#errorMessage = loadError;
			} else if (!this.#errorMessage) {
				this.#errorMessage = undefined;
			}

			// Load available models (built-in models still work even if models.json failed)
			try {
				models = this.#availableItems();
			} catch (error) {
				this.#allModels = [];
				this.#filteredModels = [];
				this.#canonicalModels = [];
				this.#filteredCanonicalModels = [];
				this.#errorMessage = error instanceof Error ? error.message : String(error);
				return;
			}
		}

		this.#sortModels(models);

		this.#allModels = models;
		this.#canonicalModels = [];
		this.#filteredCanonicalModels = [];
		this.#selectedIndex = Math.min(this.#selectedIndex, Math.max(0, models.length - 1));
	}

	#availableItems(): ModelItem[] {
		const providerVisible = pickerProviderFilter(this.#settings.get("modelProviderAllowlist"));
		const available = listPickerModels(this.#modelRegistry, providerVisible);
		const retained = [this.#currentModel, ...Object.values(this.#roles).map(role => role?.model)].filter(
			(model): model is Model => Boolean(model),
		);
		const items = modelItems(
			available,
			true,
			provider => this.#modelRegistry.getProviderPickerMetadata?.(provider),
			provider => this.#modelRegistry.getProviderAccessState?.(provider),
		);
		for (const model of retained) {
			if (
				!providerVisible(model.provider) ||
				(isAbliterationRoute(model.provider) && !available.some(candidate => modelsAreEqual(candidate, model))) ||
				(this.#modelRegistry.getProviderInventory &&
					!this.#modelRegistry.getProviderInventory().includes(model.provider))
			)
				continue;
			if (!items.some(item => modelsAreEqual(item.model, model))) {
				items.push(
					...modelItems(
						[model],
						false,
						provider => this.#modelRegistry.getProviderPickerMetadata?.(provider),
						provider => this.#modelRegistry.getProviderAccessState?.(provider),
					),
				);
			}
		}
		return items;
	}

	#buildProviderTabs(): void {
		const previousProvider = this.#getActiveProvider() || this.#initialProvider || "";
		const discoveryState = (provider: string): ProviderDiscoveryState | undefined => {
			if (this.#scopedModels.length > 0 || typeof this.#modelRegistry.getProviderDiscoveryState !== "function") {
				return { provider, status: "ok", optional: false, stale: false, models: [] };
			}
			return this.#modelRegistry.getProviderDiscoveryState(provider);
		};
		const configuredOrder = this.#settings.get("modelProviderOrder");
		this.#providerGroups = buildProviderModelGroups(
			this.#allModels.map(item => item.model),
			discoveryState,
			configuredOrder,
			this.#currentModel?.provider,
			provider =>
				this.#scopedModels.length > 0 ||
				typeof this.#modelRegistry.authStorage?.hasAuth !== "function" ||
				this.#modelRegistry.isProviderKeyless?.(provider) ||
				this.#modelRegistry.authStorage.hasAuth(provider),
			false,
			this.#scopedModels.length > 0
				? []
				: (this.#modelRegistry.getProviderInventory?.() ?? []).filter(provider => {
						const allowlist = this.#settings.get("modelProviderAllowlist");
						return allowlist.length === 0 || allowlist.includes(provider);
					}),
			provider => this.#modelRegistry.getProviderPickerMetadata?.(provider),
			provider => this.#modelRegistry.getProviderAccessState?.(provider),
		);
		this.#providers = this.#providerGroups.map(group => group.id);
		const previousIndex = this.#providerGroups.findIndex(
			group => group.id === previousProvider || group.providers.includes(previousProvider),
		);
		this.#activeTabIndex = Math.max(previousIndex, 0);
	}

	async #refreshSelectedProvider(): Promise<void> {
		const activeGroup = this.#providerGroups[this.#activeTabIndex];
		if (!activeGroup || typeof this.#modelRegistry.refreshProvider !== "function" || this.#scopedModels.length > 0)
			return;
		this.#refreshingProvider = activeGroup.id;
		this.#pendingRefreshes++;
		if (!this.#spinnerTimer) {
			this.#spinnerTimer = setInterval(() => {
				this.#spinnerFrame++;
				this.#tui.requestRender();
			}, 80);
			this.#spinnerTimer.unref();
		}
		this.#updateList();
		this.#tui.requestRender();
		const providers = new Set(activeGroup.providers);
		// Keep probing optional local runtimes without advertising absent installations.
		if (activeGroup.classification === "local") {
			for (const provider of this.#modelRegistry.getDiscoverableProviders?.() ?? []) {
				if (LOCAL_PROVIDER_IDS.has(provider)) providers.add(provider);
			}
		}
		try {
			await this.#refreshProviders([...providers]);
			if (this.#disposed) return;
			const models = this.#availableItems();
			this.#sortModels(models);
			this.#allModels = models;
			this.#buildProviderTabs();
			this.#updateTabBar();
			this.#applyTabFilter();
		} finally {
			if (--this.#pendingRefreshes === 0) this.#stopSpinner();
			if (this.#refreshingProvider === activeGroup.id) this.#refreshingProvider = undefined;
			this.#updateList();
			this.#tui.requestRender();
		}
	}

	async #refreshProviders(providers: readonly string[]): Promise<void> {
		if (typeof this.#modelRegistry.refreshProviders === "function") {
			await this.#modelRegistry.refreshProviders(providers, "online");
			return;
		}
		await Promise.all(providers.map(provider => this.#modelRegistry.refreshProvider(provider, "online")));
	}

	async #refreshVisibleProviders(): Promise<void> {
		const activeGroup = this.#providerGroups[this.#activeTabIndex];
		if (!activeGroup || this.#scopedModels.length > 0 || typeof this.#modelRegistry.refreshProvider !== "function")
			return;
		const providers = [...new Set(this.#providerGroups.flatMap(group => group.providers))];
		this.#refreshingProvider = activeGroup.id;
		this.#pendingRefreshes++;
		if (!this.#spinnerTimer) {
			this.#spinnerTimer = setInterval(() => {
				this.#spinnerFrame++;
				this.#tui.requestRender();
			}, 80);
			this.#spinnerTimer.unref();
		}
		this.#updateList();
		try {
			await this.#refreshProviders(providers);
			if (this.#disposed) return;
			const models = this.#availableItems();
			this.#sortModels(models);
			this.#allModels = models;
			this.#buildProviderTabs();
			this.#updateTabBar();
			this.#applyTabFilter();
		} finally {
			if (--this.#pendingRefreshes === 0) this.#stopSpinner();
			if (this.#refreshingProvider === activeGroup.id) this.#refreshingProvider = undefined;
			this.#updateList();
			this.#tui.requestRender();
		}
	}

	#updateTabBar(): void {
		const tabs: Tab[] = this.#providerGroups.map(group => ({
			id: group.id,
			label: group.label,
		}));
		const tabBar = new TabBar("Models", tabs, getTabBarTheme(), this.#activeTabIndex);
		tabBar.onTabChange = (_tab, index) => {
			this.#activeTabIndex = index;
			if (!this.#searchInput.getValue()) this.#selectedIndex = 0;
			this.#applyTabFilter();
			void this.#refreshSelectedProvider().catch(error => {
				this.#errorMessage = error instanceof Error ? error.message : String(error);
				this.#updateList();
				this.#tui.requestRender();
			});
		};
		this.#tabBar = tabBar;
	}

	#getActiveProvider(): string {
		return this.#providers[this.#activeTabIndex] ?? "";
	}

	#isCanonicalTab(): boolean {
		return false;
	}

	#filterModels(query: string): void {
		const previous = this.#getSelectedItem();
		const isCanonicalTab = false;
		const activeGroup = this.#providerGroups[this.#activeTabIndex];

		// Search is a temporary global grouped view; the active provider tab remains unchanged.
		const baseModels = query.trim()
			? this.#providerGroups.flatMap(group => group.models)
			: (activeGroup?.models ?? []);
		const baseCanonicalModels = this.#canonicalModels;

		// Apply fuzzy filter if query is present
		if (query.trim()) {
			if (isCanonicalTab) {
				const alphaTokens = getAlphaSearchTokens(query);
				const alphaFiltered =
					alphaTokens.length === 0
						? baseCanonicalModels
						: baseCanonicalModels.filter(item =>
								alphaTokens.every(token => item.normalizedSearchText.includes(token)),
							);
				const compactQuery = compactSearchText(query);
				const substringFiltered =
					compactQuery.length === 0
						? alphaFiltered
						: alphaFiltered.filter(item => item.compactSearchText.includes(compactQuery));
				const fuzzySource =
					substringFiltered.length > 0
						? substringFiltered
						: alphaFiltered.length > 0
							? alphaFiltered
							: baseCanonicalModels;
				const fuzzyMatches = fuzzyFilter(fuzzySource, query, ({ searchText }) => searchText);
				this.#sortCanonicalModels(fuzzyMatches);
				this.#filteredCanonicalModels = fuzzyMatches;
			} else {
				const selectorQuery = query.trim().toLowerCase();
				const exactRoute = selectorQuery.includes("/") && isAbliterationRoute(selectorQuery.split("/")[0]);
				const exact = exactRoute
					? baseModels.find(item => item.selector.toLowerCase() === selectorQuery)
					: undefined;
				const selectorMatches = isRetiredAbliterationSelector(selectorQuery)
					? []
					: exact
						? [exact]
						: selectorQuery.includes("/")
							? baseModels.filter(item => item.selector.toLowerCase().includes(selectorQuery))
							: undefined;
				const alphaTokens = getAlphaSearchTokens(query);
				const alphaFiltered = (selectorMatches ?? baseModels).filter(item => {
					const searchText = normalizeSearchText(
						getModelSearchText({ model: item.model, selector: item.selector, displaySelector: item.selector }),
					);
					return alphaTokens.every(token => searchText.includes(token));
				});
				const fuzzyMatches = fuzzyFilter(
					selectorMatches ?? (alphaFiltered.length > 0 ? alphaFiltered : baseModels),
					query,
					({ model, selector }) => getModelSearchText({ model, selector, displaySelector: selector }),
				);
				this.#sortModels(fuzzyMatches);
				this.#filteredModels = this.#groupAbliterationModels(fuzzyMatches, baseModels, exactRoute);
				sortModelsByHierarchy(this.#filteredModels, true);
			}
		} else {
			this.#filteredModels = this.#groupAbliterationModels(baseModels, baseModels);
			if (activeGroup?.id === "abliteration") sortModelsByHierarchy(this.#filteredModels, false);
			this.#filteredCanonicalModels = baseCanonicalModels;
		}

		const visibleCount = isCanonicalTab ? this.#filteredCanonicalModels.length : this.#filteredModels.length;
		const retainedIndex = this.#filteredModels.findIndex(
			item =>
				item.selector === previous?.selector ||
				(previous?.kind === "provider" && previous.connections && item.connections && item.id === previous.id),
		);
		this.#selectedIndex =
			retainedIndex >= 0 ? retainedIndex : Math.min(this.#selectedIndex, Math.max(0, visibleCount - 1));
		this.#resetDetailPage();
		this.#updateList();
	}

	#groupAbliterationModels(matches: ModelItem[], inventory: ModelItem[], exactRoute = false): ModelItem[] {
		const seen = new Set<string>();
		return matches.flatMap(item => {
			if (!isAbliterationRoute(item.provider)) return [item];
			if (seen.has(item.id)) return [];
			seen.add(item.id);
			const connections = ABLITERATION_ROUTE_IDS.flatMap(provider => {
				const route = inventory.find(
					(candidate): candidate is AbliterationModelItem =>
						candidate.provider === provider && candidate.id === item.id,
				);
				return route ? [route] : [];
			});
			const available = connections.filter(route => !this.#isItemDisabled(route));
			const preferred = exactRoute
				? item
				: (available.find(route => modelsAreEqual(this.#currentModel, route.model)) ??
					available.find(route => modelsAreEqual(this.#roles.default?.model, route.model)) ??
					available[0] ??
					item);
			return [{ ...preferred, connections }];
		});
	}

	#applyTabFilter(): void {
		const query = this.#searchInput.getValue();
		this.#filterModels(query);
	}

	#formatDiscoveryAge(fetchedAt: number | undefined): string | undefined {
		if (!fetchedAt) {
			return undefined;
		}
		const ageMs = Math.max(0, Date.now() - fetchedAt);
		if (ageMs < 60_000) {
			return "less than a minute ago";
		}
		const ageMinutes = Math.round(ageMs / 60_000);
		return `${ageMinutes}m ago`;
	}

	#getProviderEmptyStateMessage(): string | undefined {
		const activeGroup = this.#providerGroups[this.#activeTabIndex];
		if (!activeGroup || activeGroup.classification === "local" || this.#searchInput.getValue().trim()) {
			return undefined;
		}
		const state = this.#modelRegistry.getProviderDiscoveryState(activeGroup.id);
		if (!state) {
			return undefined;
		}
		const age = this.#formatDiscoveryAge(state.fetchedAt);
		switch (state.status) {
			case "cached":
				return age
					? `  Using cached model list from ${age}. Live refresh is still pending.`
					: "  Using cached model list. Live refresh is still pending.";
			case "unavailable":
				return age ? `  Provider unavailable. Using cached model list from ${age}.` : "  Provider unavailable.";
			case "unauthenticated":
				return "  Provider requires authentication before models can be discovered.";
			case "idle":
				return "  Provider has not been refreshed yet.";
			case "checking":
				return "  Checking provider availability…";
			case "ok":
				return "  Provider reported no models.";
		}
	}

	#updateList(): void {
		this.invalidate();
	}

	#getThinkingLevelsForModel(model: Model): ReadonlyArray<ThinkingLevel> {
		return [
			ThinkingLevel.Inherit,
			...getSupportedReasoningEfforts(model).map(level =>
				level === ReasoningEffort.None ? ThinkingLevel.Off : (level as ThinkingLevel),
			),
		];
	}

	#getCurrentRoleThinkingLevel(role: string): ThinkingLevel {
		return this.#roles[role]?.thinkingLevel ?? ThinkingLevel.Inherit;
	}

	#getThinkingPreselectIndex(role: string, model: Model): number {
		const options = this.#getThinkingLevelsForModel(model);
		if (isAbliterationRoute(model.provider)) {
			const active = this.#currentModel;
			const saved = this.#roles.default;
			const sameModel = (candidate: Model | undefined) =>
				candidate?.id === model.id && isAbliterationRoute(candidate.provider);
			const levels = [
				modelsAreEqual(active, model) ? this.#currentThinkingLevel : undefined,
				modelsAreEqual(saved?.model, model) ? saved?.thinkingLevel : undefined,
				sameModel(active) ? this.#currentThinkingLevel : undefined,
				sameModel(saved?.model) ? saved?.thinkingLevel : undefined,
				ThinkingLevel.High,
			];
			const level = levels.find(candidate => candidate !== undefined && options.includes(candidate));
			return options.indexOf(level ?? ThinkingLevel.Inherit);
		}
		const currentLevel =
			this.#menuScope === "conversation" ? this.#currentThinkingLevel : this.#getCurrentRoleThinkingLevel(role);
		const foundIndex = options.indexOf(currentLevel);
		return Math.max(foundIndex, 0);
	}

	#contextSettingFor(model: Model): "providers.openaiContextTier" | "providers.litellmContextTier" | undefined {
		if (model.provider === "openai-codex") return "providers.openaiContextTier";
		if (model.provider === "litellm") return "providers.litellmContextTier";
		return undefined;
	}

	#contextActions(model: Model): Array<{
		tier: CodexContextTier;
		label: string;
		effectiveContextWindow: number;
		autoCompactTokenLimit: number;
	}> {
		const setting = this.#contextSettingFor(model);
		if (!setting || !model.maxContextWindow) return [];
		// The registry has already clamped this to the safe advertised provider limit.
		const providerMaximum = model.providerContextWindow ?? model.maxContextWindow;
		const standard = Math.min(272_000, providerMaximum);
		const codexMaximum = Math.min(model.maxContextWindow, providerMaximum);
		const effectivePercent = model.effectiveContextWindowPercent ?? 95;
		const compactPercent = model.autoCompactThresholdPercent ?? 90;
		const current = this.#settings.get(setting) as CodexContextTier;
		return [
			["standard", "Standard", standard],
			["codex-max", "Codex maximum", codexMaximum],
			["provider-max", "Provider maximum", providerMaximum],
		].map(([tier, label, size]) => ({
			tier: tier as CodexContextTier,
			label: `${label} — ${formatContextSize(size as number)}${tier === current ? " (current/default)" : ""}`,
			effectiveContextWindow: Math.floor(((size as number) * effectivePercent) / 100),
			autoCompactTokenLimit: Math.floor(((size as number) * compactPercent) / 100),
		}));
	}

	#contextPreselectIndex(model: Model): number {
		const setting = this.#contextSettingFor(model);
		if (!setting) return 0;
		const current = this.#settings.get(setting) as CodexContextTier;
		const index = this.#contextActions(model).findIndex(action => action.tier === current);
		return Math.max(index, 0);
	}

	#getSelectedItem(): ModelItem | CanonicalModelItem | undefined {
		return this.#isCanonicalTab()
			? this.#filteredCanonicalModels[this.#selectedIndex]
			: this.#filteredModels[this.#selectedIndex];
	}

	#isItemDisabled(item: ModelItem | CanonicalModelItem): boolean {
		if (item.kind === "canonical") return false;
		return isPickerModelDisabled(this.#modelRegistry, item.model, this.#scopedModels.length > 0);
	}

	#openMenu(exactSelector?: string): void {
		this.#resetDetailPage();
		const item = this.#getSelectedItem();
		if (!item) return;
		const connections = item.kind === "provider" ? (item.connections ?? []) : [];
		const selected = connections.find(route => route.selector === (exactSelector ?? item.selector)) ?? item;
		const disabled = this.#isItemDisabled(selected);
		if (disabled && !connections.some(route => !this.#isItemDisabled(route))) return;
		this.#menuItem = selected;
		this.#menuConnections = connections;
		this.#isMenuOpen = true;
		this.#menuScope = "conversation";
		this.#menuSelectedRole = null;
		this.#menuThinkingDisplay = this.#settings.get("anthropic.thinkingDisplay");
		this.#menuContextTier = undefined;
		this.#menuStep = "thinking";
		this.#menuSelectedIndex = this.#getThinkingPreselectIndex("default", this.#menuItem.model);
		this.#menuThinkingLevel = this.#getThinkingLevelsForModel(this.#menuItem.model)[this.#menuSelectedIndex];
		if (disabled) this.#openConnections();
		this.#updateMenu();
	}

	#openConnections(): void {
		this.#menuStep = "connection";
		this.#menuSelectedIndex = Math.max(
			0,
			this.#menuConnections.findIndex(route => route.selector === this.#menuItem?.selector),
		);
		this.#updateMenu();
	}

	#menuLabels(model: Model): string[] {
		switch (this.#menuStep) {
			case "connection":
				return this.#menuConnections.map(route => {
					const { label } = ABLITERATION_CONNECTIONS[route.provider];
					return this.#isItemDisabled(route) ? `${label} · Unavailable` : label;
				});
			case "context":
				return this.#contextActions(model).map(action => action.label);
			case "scope":
				return this.#scopeActions();
			case "role":
				return this.#menuRoleActions.map(action => action.label);
			case "thinking": {
				const labels = this.#getThinkingLevelsForModel(model).map(level => reasoningLabel(level, model));
				if (!isAbliterationRoute(model.provider)) return labels;
				const defaultEffort = model.thinking?.defaultLevel;
				if (model.id === "abliterated-model") labels[0] += " · Native depth";
				else if (defaultEffort && defaultEffort !== ReasoningEffort.None)
					labels[0] += ` · ${reasoningLabel(defaultEffort as ThinkingLevel, model)}`;
				if (this.#menuConnections.length) labels.push("Advanced connection options…");
				return labels;
			}
		}
	}

	#openScopeMenu(): void {
		const selected = this.#menuItem ?? this.#getSelectedItem();
		if (!selected) return;
		this.#menuItem = selected;
		this.#isMenuOpen = true;
		this.#menuStep = "scope";
		this.#menuSelectedIndex = 0;
		this.#updateMenu();
	}

	#closeMenu(): void {
		this.#resetDetailPage();
		this.#isMenuOpen = false;
		this.#menuDetails.reset();
		this.#menuStep = "thinking";
		this.#menuSelectedRole = null;
		this.#menuItem = undefined;
		this.#menuConnections = [];
		this.#menuContextTier = undefined;
		this.#defaultReview = undefined;
		this.#updateList();
	}

	#updateMenu(): void {
		this.invalidate();
	}

	#initialFamilyIndex(): number {
		const picker = this.#familyPicker!;
		const { family, manualPin } = picker.getStatus();
		if (manualPin || this.#scopedModels.length) return LITELLM_FAMILY_IDS.length;
		if (family && isLiteLLMFamily(family)) return LITELLM_FAMILY_IDS.indexOf(family);
		const configured = LITELLM_FAMILY_IDS.findIndex(candidate => picker.isConfigured(candidate));
		return configured < 0 ? LITELLM_FAMILY_IDS.length : configured;
	}

	#renderFamilyChoices(width: number, height: number, selected: number): string[] {
		const inner = selectorFrameContentWidth(width);
		const { family, manualPin, launchModel, mode, model, pending, savedFamily, savedModel } =
			this.#familyPicker!.getStatus();
		const modelId = model ? `${model.provider}/${model.id}` : "No model";
		const scoped = this.#scopedModels.length > 0;
		const conversation = scoped
			? `--models scope · ${modelId}`
			: manualPin
				? `Pinned · ${modelId}`
				: launchModel
					? `--model launch · ${modelId}`
					: family
						? `${MODEL_FAMILIES[family].label} · ${ROUTING_MODE_LABELS[mode]}`
						: modelId;
		const saved = savedFamily === "none" ? (savedModel ?? "Automatic selection") : MODEL_FAMILIES[savedFamily].label;
		const summary = [`This conversation · ${conversation}`, `Saved for new conversations · ${saved}`];
		if (pending) summary.push("Model selection pending");
		const wrapped = summary.flatMap(line => wrapTextWithAnsi(line, inner));
		const summaryRows = Math.max(0, height - (height >= 12 ? 8 : 6));
		const navigation = (wrapped.length <= summaryRows ? wrapped : summary).slice(0, summaryRows);
		const rows = FAMILY_CHOICES.map((choice, index) => {
			const label =
				choice === "catalog"
					? "Browse individual models…"
					: `${LITELLM_MODEL_FAMILIES[choice].label}${scoped ? " · Unavailable (--models)" : ""}`;
			return selectorRow([label], [inner - 2], index === selected);
		});
		return selectorFrame(
			width,
			height,
			"Choose a model",
			"",
			navigation,
			rows,
			[],
			height >= 6 ? [selectorCancelHint(this.#catalogEntry === "direct" ? "back" : "close")] : [],
			{ selectedBodyIndex: selected },
		);
	}

	#renderFamilyPreview(width: number, height: number, preview: FamilyPreview): string[] {
		const { family, result, loading } = preview;
		const info = LITELLM_MODEL_FAMILIES[family];
		const mode = ROUTING_MODE_LABELS[this.#settings.get(info.mode)];
		const inner = selectorFrameContentWidth(width);
		const error = preview.error ?? result?.error;
		const action = loading
			? ""
			: `${selectorKeys("confirm")}: ${error ? "Check routes again" : "Apply to this conversation and save as default"}`;
		const footer = [action, selectorCancelHint()].filter(Boolean);
		const details = loading
			? ["Checking the live LiteLLM catalog…"]
			: LITELLM_FAMILY_TIERS.flatMap(tier => {
					const model = result?.models[tier];
					const unavailable = result?.unavailable?.includes(tier) || !model;
					return [
						`${info.tiers[tier]} · ${FAMILY_TIER_JOBS[family][tier]}`,
						model
							? `${model.provider}/${model.id} · ${model.api}${unavailable ? " · Unqualified" : ""}`
							: "No qualified route",
					];
				});
		if (error) details.unshift(error);
		const reserved = 5 + footer.flatMap(line => wrapTextWithAnsi(line, inner)).length;
		const page = this.#familyDetails.render(details, inner, height - reserved - 1);
		if (height > reserved + 1) footer.unshift(...this.#familyDetails.hint);
		return selectorFrame(
			width,
			height,
			info.label,
			`Routing mode · ${mode}`,
			[],
			page.map(line => selectorProse(line)),
			[],
			footer,
		);
	}

	#renderDefaultReview(width: number, height: number, item: ModelItem | CanonicalModelItem): string[] {
		const family = MODEL_FAMILIES[this.#defaultReview!].label;
		return selectorFrame(
			width,
			height,
			"Replace the saved model family?",
			`${family} is saved for new conversations.`,
			[],
			[selectorProse(`Save ${item.selector} as the fixed default and pin it for this conversation.`)],
			this.#errorMessage ? [String(this.#errorMessage)] : [],
			[`${selectorKeys("confirm")}: Replace saved family`, selectorCancelHint()],
		);
	}

	async #prepareFamily(family: LiteLLMFamilyId): Promise<void> {
		const picker = this.#familyPicker;
		if (!picker) return;
		const preview: FamilyPreview = { family, loading: true };
		this.#familyPreview = preview;
		this.#familyDetails.reset();
		this.#tui.requestRender();
		try {
			preview.result = await picker.prepare(family);
		} catch (error) {
			preview.error = error instanceof Error ? error.message : String(error);
		} finally {
			preview.loading = false;
			if (!this.#disposed && this.#familyPreview === preview) this.#tui.requestRender();
		}
	}

	async #applyFamily(models: LiteLLMFamilyModels): Promise<void> {
		const preview = this.#familyPreview;
		if (!preview || !this.#familyPicker) return;
		this.#applying = true;
		this.#tui.requestRender();
		try {
			await this.#familyPicker.apply(preview.family, models);
		} catch (error) {
			preview.error = error instanceof Error ? error.message : String(error);
			if (!this.#disposed) this.#tui.requestRender();
		} finally {
			this.#applying = false;
		}
	}

	handleInput(keyData: string): void {
		if (this.#applying) return;
		if (this.#familyPreview) {
			if (getKeybindings().matches(keyData, "tui.select.cancel")) {
				this.#familyPreview = undefined;
				this.#tui.requestRender();
			} else if (!this.#familyPreview.loading && matchesSelectorKey(keyData, "confirm")) {
				const { family, result, error } = this.#familyPreview;
				if (result && result.error === undefined && !error) void this.#applyFamily(result.models);
				else void this.#prepareFamily(family);
			} else if (matchesSelectorKey(keyData, "pageUp") || matchesSelectorKey(keyData, "pageDown")) {
				this.#familyDetails.page(matchesSelectorKey(keyData, "pageUp") ? -1 : 1);
				this.#tui.requestRender();
			}
			return;
		}
		if (this.#familyIndex !== undefined) {
			if (getKeybindings().matches(keyData, "tui.select.cancel")) {
				if (this.#catalogEntry === "direct") this.#openCatalog();
				else this.#onCancelCallback();
			} else if (matchesSelectorKey(keyData, "confirm")) {
				const choice = FAMILY_CHOICES[this.#familyIndex];
				if (choice === "catalog") this.#openCatalog();
				else if (!this.#scopedModels.length) void this.#prepareFamily(choice);
			} else if (matchesSelectorKey(keyData, "up") || matchesSelectorKey(keyData, "down")) {
				const step = matchesSelectorKey(keyData, "up") ? -1 : 1;
				this.#familyIndex = (this.#familyIndex + step + FAMILY_CHOICES.length) % FAMILY_CHOICES.length;
			}
			this.#tui.requestRender();
			return;
		}
		if (this.#familyPicker && !this.#scopedModels.length && !this.#isMenuOpen && matchesKey(keyData, "ctrl+f")) {
			this.#familyIndex = this.#initialFamilyIndex();
			this.#tui.requestRender();
			return;
		}
		if (this.#isMenuOpen) {
			this.#handleMenuInput(keyData);
			return;
		}

		// Tab always changes providers. Left and Right edit a non-empty search.
		if (
			(!this.#searchInput.getValue() || matchesKey(keyData, "tab") || matchesKey(keyData, "shift+tab")) &&
			this.#tabBar?.handleInput(keyData)
		) {
			return;
		}

		if (matchesKey(keyData, "ctrl+l") && this.#onLogin) {
			this.#stopSpinner();
			this.#onLogin();
			return;
		}

		if (matchesKey(keyData, "ctrl+r")) {
			this.#resetDetailPage();
			void this.#refreshSelectedProvider().catch(error => {
				this.#errorMessage = error instanceof Error ? error.message : String(error);
				this.#updateList();
				this.#tui.requestRender();
			});
			return;
		}

		if (matchesSelectorKey(keyData, "pageDown")) {
			const lastPageOffset =
				Math.max(0, Math.ceil(this.#detailLength / this.#detailCapacity) - 1) * this.#detailCapacity;
			this.#detailOffset = Math.min(lastPageOffset, this.#detailOffset + this.#detailCapacity);
			this.#updateList();
			return;
		}

		if (matchesSelectorKey(keyData, "pageUp")) {
			this.#detailOffset = Math.max(0, this.#detailOffset - this.#detailCapacity);
			this.#updateList();
			return;
		}

		// Up arrow - navigate list (wrap to bottom when at top)
		if (matchesSelectorKey(keyData, "up")) {
			const itemCount = this.#isCanonicalTab() ? this.#filteredCanonicalModels.length : this.#filteredModels.length;
			if (itemCount === 0) return;
			this.#selectedIndex = this.#selectedIndex === 0 ? itemCount - 1 : this.#selectedIndex - 1;
			this.#resetDetailPage();
			this.#updateList();
			return;
		}

		// Down arrow - navigate list (wrap to top when at bottom)
		if (matchesSelectorKey(keyData, "down")) {
			const itemCount = this.#isCanonicalTab() ? this.#filteredCanonicalModels.length : this.#filteredModels.length;
			if (itemCount === 0) return;
			this.#selectedIndex = this.#selectedIndex === itemCount - 1 ? 0 : this.#selectedIndex + 1;
			this.#resetDetailPage();
			this.#updateList();
			return;
		}

		// Enter selects the model and opens its exact reasoning picker.
		if (matchesSelectorKey(keyData, "confirm")) {
			const selectedItem = this.#getSelectedItem();
			if (selectedItem) {
				this.#openMenu();
			}
			return;
		}

		// Escape or Ctrl+C - close selector
		if (getKeybindings().matches(keyData, "tui.select.cancel")) {
			if (this.#familyPicker && this.#catalogEntry !== "direct") {
				this.#familyIndex = FAMILY_CHOICES.length - 1;
				this.#tui.requestRender();
				return;
			}
			if (this.#searchInput.getValue()) {
				this.#searchInput.setValue("");
				this.#applyTabFilter();
				return;
			}
			this.#stopSpinner();
			this.#onCancelCallback();
			return;
		}

		// Pass everything else to search input
		const previousQuery = this.#searchInput.getValue();
		this.#searchInput.handleInput(keyData);
		if (previousQuery !== this.#searchInput.getValue()) this.#filterModels(this.#searchInput.getValue());
	}
	#handleMenuInput(keyData: string): void {
		const selectedItem = this.#menuItem;
		if (!selectedItem) return;
		if (this.#defaultReview) {
			if (matchesSelectorKey(keyData, "confirm")) void this.#handleSelect(selectedItem, this.#menuThinkingLevel);
			else if (matchesSelectorKey(keyData, "cancel")) {
				this.#defaultReview = undefined;
				this.#errorMessage = undefined;
				this.#updateMenu();
			}
			return;
		}
		if (
			this.#menuStep === "thinking" &&
			selectedItem.model.api === "anthropic-messages" &&
			matchesKey(keyData, "ctrl+t")
		) {
			this.#menuThinkingDisplay = this.#menuThinkingDisplay === "omitted" ? "summarized" : "omitted";
			this.#updateMenu();
			return;
		}

		const optionCount = this.#menuLabels(selectedItem.model).length;
		if (optionCount === 0) return;

		const pageUp = matchesSelectorKey(keyData, "pageUp");
		if (pageUp || matchesSelectorKey(keyData, "pageDown")) {
			this.#menuDetails.page(pageUp ? -1 : 1);
			this.#updateMenu();
			return;
		}

		if (matchesSelectorKey(keyData, "up")) {
			this.#menuSelectedIndex = (this.#menuSelectedIndex - 1 + optionCount) % optionCount;
			this.#errorMessage = undefined;
			this.#updateMenu();
			return;
		}

		if (matchesSelectorKey(keyData, "down")) {
			this.#menuSelectedIndex = (this.#menuSelectedIndex + 1) % optionCount;
			this.#errorMessage = undefined;
			this.#updateMenu();
			return;
		}

		if (matchesSelectorKey(keyData, "confirm")) {
			if (this.#menuStep === "connection") {
				const route = this.#menuConnections[this.#menuSelectedIndex];
				if (!route || this.#isItemDisabled(route)) {
					this.#updateMenu();
					return;
				}
				this.#menuItem = route;
				this.#menuStep = "thinking";
				this.#errorMessage = undefined;
				const levels = this.#getThinkingLevelsForModel(route.model);
				const currentIndex = levels.indexOf(this.#menuThinkingLevel);
				this.#menuSelectedIndex =
					currentIndex >= 0 ? currentIndex : this.#getThinkingPreselectIndex("default", route.model);
				this.#menuThinkingLevel = levels[this.#menuSelectedIndex];
				this.#updateMenu();
				return;
			}
			if (this.#menuStep === "thinking") {
				const thinking = this.#getThinkingLevelsForModel(selectedItem.model)[this.#menuSelectedIndex];
				if (!thinking) {
					if (this.#menuConnections.length) this.#openConnections();
					return;
				}
				this.#menuThinkingLevel = thinking;
				if (this.#contextActions(selectedItem.model).length > 0) {
					this.#menuStep = "context";
					this.#menuSelectedIndex = this.#contextPreselectIndex(selectedItem.model);
					this.#updateMenu();
				} else this.#openScopeMenu();
				return;
			}
			if (this.#menuStep === "context") {
				const context = this.#contextActions(selectedItem.model)[this.#menuSelectedIndex];
				if (!context) return;
				this.#menuContextTier = context.tier;
				this.#openScopeMenu();
				return;
			}
			if (this.#menuStep === "scope") {
				this.#menuScope = (["conversation", "default", "role"] as const)[this.#menuSelectedIndex];
				if (this.#menuScope === "role") {
					this.#menuStep = "role";
					this.#menuSelectedIndex = 0;
					this.#updateMenu();
				} else this.#reviewOrSelect(selectedItem);
				return;
			}
			if (this.#menuStep === "role") {
				this.#menuScope = "role";
				const action = this.#menuRoleActions[this.#menuSelectedIndex];
				if (!action) return;
				this.#menuSelectedRole = action.role;
				this.#reviewOrSelect(selectedItem);
				return;
			}
		}

		if (getKeybindings().matches(keyData, "tui.select.cancel")) {
			this.#errorMessage = undefined;
			if (this.#menuStep === "connection" && !this.#isItemDisabled(selectedItem)) {
				this.#menuStep = "thinking";
				this.#menuSelectedIndex = this.#getThinkingLevelsForModel(selectedItem.model).indexOf(
					this.#menuThinkingLevel,
				);
				this.#updateMenu();
				return;
			}
			if (this.#menuStep === "role") {
				this.#menuStep = "scope";
				this.#menuSelectedRole = null;
				this.#menuSelectedIndex = 2;
				this.#updateMenu();
				return;
			}
			if (this.#menuStep === "scope") {
				if (this.#contextActions(selectedItem.model).length > 0) {
					this.#menuStep = "context";
					this.#menuSelectedIndex = this.#contextActions(selectedItem.model).findIndex(
						action => action.tier === this.#menuContextTier,
					);
					if (this.#menuSelectedIndex < 0)
						this.#menuSelectedIndex = this.#contextPreselectIndex(selectedItem.model);
				} else {
					this.#menuStep = "thinking";
					this.#menuSelectedIndex = this.#getThinkingLevelsForModel(selectedItem.model).indexOf(
						this.#menuThinkingLevel,
					);
				}
				this.#updateMenu();
				return;
			}
			if (this.#menuStep === "context") {
				this.#menuStep = "thinking";
				this.#menuSelectedIndex = this.#getThinkingLevelsForModel(selectedItem.model).indexOf(
					this.#menuThinkingLevel,
				);
				this.#updateMenu();
				return;
			}
			this.#closeMenu();
			return;
		}
	}

	#scopeActions(): string[] {
		const pin = "Pin this model for this conversation";
		return this.#temporaryOnly ? [pin] : [pin, "Save as default", "Assign to role…"];
	}

	#isChoosingDefault(): boolean {
		return this.#menuScope === "default" || (this.#menuScope === "role" && this.#menuSelectedRole === "default");
	}

	#reviewOrSelect(item: ModelItem | CanonicalModelItem): void {
		if (this.#isChoosingDefault()) {
			const family = this.#settings.inspectScopes("routing.defaultModelFamily").userValue;
			if (family !== "none") {
				this.#defaultReview = family;
				this.#errorMessage = undefined;
				this.#updateMenu();
				return;
			}
		}
		void this.#handleSelect(item, this.#menuThinkingLevel);
	}

	#recoverUnavailableConnection(item: ModelItem | CanonicalModelItem): boolean {
		if (!this.#menuConnections.length || !this.#isItemDisabled(item)) return false;
		this.#errorMessage = "Selected connection is no longer available";
		this.#openConnections();
		return true;
	}

	async #handleSelect(item: ModelItem | CanonicalModelItem, thinkingLevel: ThinkingLevel): Promise<void> {
		if (this.#recoverUnavailableConnection(item)) return;
		if (this.#menuScope !== "conversation" && item.model.litellmAudit?.capability === "chat") {
			this.#errorMessage = "Chat only models can't be assigned to agent roles.";
			this.#updateMenu();
			this.#tui.requestRender();
			return;
		}
		const selection: ModelSelection = {
			scope: this.#isChoosingDefault() ? "default" : this.#menuScope,
			model: item.model,
			selector: item.selector,
			thinkingLevel,
			...(item.model.api === "anthropic-messages" ? { thinkingDisplay: this.#menuThinkingDisplay } : {}),
			...(this.#menuContextTier ? { contextTier: this.#menuContextTier } : {}),
			...(this.#menuScope === "role" ? { role: this.#menuSelectedRole! } : {}),
			...(this.#isChoosingDefault() ? { reviewedDefaultFamily: this.#defaultReview ?? "none" } : {}),
		};
		this.#applying = true;
		try {
			const applied = await this.#onSelectCallback(selection);
			if (applied === false && this.#recoverUnavailableConnection(item)) return;
			if (applied !== false && selection.scope !== "conversation") {
				const role = selection.scope === "default" ? "default" : selection.role!;
				this.#roles[role] = { model: item.model, thinkingLevel };
			}
			this.#errorMessage = undefined;
			this.#closeMenu();
		} catch (error) {
			if (this.#recoverUnavailableConnection(item)) return;
			this.#errorMessage = error instanceof Error ? error.message : String(error);
			this.#updateMenu();
		} finally {
			this.#applying = false;
			this.#tui.requestRender();
		}
	}

	getSearchInput(): Input {
		return this.#searchInput;
	}
}

/** Extract the first version number from a model ID (e.g. "gemini-2.5-pro" → 2.5, "claude-sonnet-4-6" → 4.6). */
function extractVersionNumber(id: string): number {
	// Dot-separated version: "gemini-2.5-pro" → 2.5
	const dotMatch = id.match(/(?:^|[-_])(\d+\.\d+)/);
	if (dotMatch) return Number.parseFloat(dotMatch[1]);
	// Dash-separated short segments: "claude-sonnet-4-6" → 4.6, "llama-3-1-8b" → 3.1
	const dashMatch = id.match(/(?:^|[-_])(\d{1,2})-(\d{1,2})(?=-|$)/);
	if (dashMatch) return Number.parseFloat(`${dashMatch[1]}.${dashMatch[2]}`);
	// Single number after separator: "gpt-4o" → 4
	const singleMatch = id.match(/(?:^|[-_])(\d+)/);
	if (singleMatch) return Number.parseFloat(singleMatch[1]);
	return 0;
}
