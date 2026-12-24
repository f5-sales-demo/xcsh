import { Container, Input, isKeyRepeat, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { ProviderAccessState } from "../../config/model-registry";
import { theme } from "../../modes/theme/theme";
import { matchesSelectCancel } from "../../modes/utils/keybinding-matchers";
import type { AuthStorage } from "../../session/auth-storage";
import { getLoginOptions, type LoginOption } from "../controllers/login-options";
import { providerPresentation } from "../controllers/provider-presentation";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	SelectorGroupSelection,
	selectorFrame,
	selectorFrameContentWidth,
	selectorProse,
	selectorRow,
} from "./selector-frame";

const actionLabels = { add: "Add provider…", edit: "Edit connection", reconnect: "Reconnect" } as const;
type ProviderAction = keyof typeof actionLabels;

/** Component that renders an OAuth provider selector. */
export class OAuthSelectorComponent extends Container {
	#selection: SelectorGroupSelection<string, ProviderAction>;
	#details = new SelectorDetailPager();
	#dispatching = false;

	#rows: () => number = () => process.stdout.rows || 24;
	#canChooseModel?: (provider: string) => boolean;
	#onChooseModel?: (provider: string) => void;
	#directCatalog = false;
	#allProviders: LoginOption[] = [];
	#filteredProviders: LoginOption[] = [];
	#managementProviders: LoginOption[] = [];
	#catalogProviders: LoginOption[] = [];
	#catalogMode = false;
	#searchInput: Input;
	#mode: "login" | "logout";
	#authStorage: AuthStorage;
	#onSelectCallback: (providerId: string) => void;
	#onCancelCallback: () => void;
	#statusMessage: string | undefined;
	#validateAuthCallback?: (providerId: string) => Promise<boolean>;
	#getDiscoveryState?: (provider: string) => { status: string; models: string[] } | undefined;
	#getAccessState?: (providerId: string) => ProviderAccessState;
	#validateAccess?: (providerId: string) => Promise<ProviderAccessState>;
	#isExcluded?: (providerId: string) => boolean;
	#requestRenderCallback?: () => void;
	#authState: Map<string, "checking" | "valid" | "invalid"> = new Map();
	#spinnerFrame: number = 0;
	#spinnerInterval?: NodeJS.Timeout;
	#validationGeneration: number = 0;
	constructor(
		mode: "login" | "logout",
		authStorage: AuthStorage,
		onSelect: (providerId: string) => void,
		onCancel: () => void,
		options?: {
			rows?: () => number;
			initialCatalog?: boolean;
			initialProvider?: string;
			status?: string;
			canChooseModel?: (provider: string) => boolean;
			onChooseModel?: (provider: string) => void;
			providers?: LoginOption[];
			catalogProviders?: LoginOption[];
			validateAuth?: (providerId: string) => Promise<boolean>;
			getDiscoveryState?: (provider: string) => { status: string; models: string[] } | undefined;
			getAccessState?: (providerId: string) => ProviderAccessState;
			validateAccess?: (providerId: string) => Promise<ProviderAccessState>;
			isExcluded?: (providerId: string) => boolean;
			requestRender?: () => void;
		},
	) {
		super();
		this.#mode = mode;
		this.#authStorage = authStorage;
		this.#onSelectCallback = onSelect;
		this.#onCancelCallback = onCancel;
		this.#validateAuthCallback = options?.validateAuth;
		this.#getAccessState = options?.getAccessState;
		this.#getDiscoveryState = options?.getDiscoveryState;
		this.#validateAccess = options?.validateAccess;
		this.#isExcluded = options?.isExcluded;
		this.#requestRenderCallback = options?.requestRender;
		this.#loadProviders(options?.providers, options?.catalogProviders);
		this.#searchInput = new Input();
		this.#rows = options?.rows ?? this.#rows;
		this.#canChooseModel = options?.canChooseModel;
		this.#onChooseModel = options?.onChooseModel;
		if (mode === "login" && (options?.initialCatalog || !options?.providers || this.#allProviders.length === 0)) {
			this.#directCatalog = true;
			this.#catalogMode = true;
			this.#allProviders = this.#catalogProviders;
			this.#filteredProviders = this.#allProviders;
		}

		this.#statusMessage = options?.status;
		this.#selection = new SelectorGroupSelection({ group: "results", result: options?.initialProvider });
		this.#startValidation();
	}

	stopValidation(): void {
		this.#validationGeneration += 1;
		this.#stopSpinner();
		for (const [id, state] of this.#authState) {
			if (state === "checking") this.#authState.delete(id);
		}
	}
	resumeValidation(): void {
		this.#dispatching = false;
		this.#startValidation();
	}
	#loadProviders(providers?: LoginOption[], catalogProviders?: LoginOption[]): void {
		const defaultProviders =
			this.#mode === "login"
				? getLoginOptions()
				: getLoginOptions().filter(provider => !provider.loginOnly && provider.id !== "google-vertex");
		this.#managementProviders = [...(providers ?? defaultProviders)].sort(
			(a, b) =>
				Number(b.action === "add-provider") - Number(a.action === "add-provider") ||
				(a.loginOrder ?? 0) - (b.loginOrder ?? 0),
		);
		this.#catalogProviders = [...(catalogProviders ?? getLoginOptions())].sort(
			(a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.id.localeCompare(b.id),
		);
		this.#allProviders = this.#managementProviders.filter(provider => provider.action !== "add-provider");
		this.#filteredProviders = this.#allProviders;
	}

	#providerIds(provider: LoginOption): string[] {
		return provider.providerIds ?? [provider.id];
	}

	#canManage(provider: LoginOption): boolean {
		return (
			this.#mode === "login" &&
			provider.action !== "add-provider" &&
			(provider.action === "manage-only" ||
				this.#providerIds(provider).some(
					id => this.#authStorage.hasAuth(id) || this.#getAccessState?.(id)?.configured,
				))
		);
	}

	#filterProviders(query: string): void {
		const normalizedQuery = query.trim().toLowerCase();
		this.#filteredProviders = this.#allProviders;
		if (normalizedQuery) {
			const ranked = this.#allProviders.flatMap(provider => {
				const names = [provider.name.toLowerCase(), provider.id.toLowerCase()];
				if (names.includes(normalizedQuery)) return [{ provider, rank: 0 }];
				if (names.some(name => name.startsWith(normalizedQuery))) return [{ provider, rank: 1 }];
				const { access, description } = providerPresentation(provider.id);
				const text = [...names, provider.description, access, description].join(" ").toLowerCase();
				return text.includes(normalizedQuery) ? [{ provider, rank: 2 }] : [];
			});
			if (this.#catalogMode) ranked.sort((a, b) => a.rank - b.rank);
			this.#filteredProviders = ranked.map(({ provider }) => provider);
		}
		this.#selection = new SelectorGroupSelection({ group: "results" });
		this.#statusMessage = undefined;
		this.#updateList();
	}

	#startValidation(): void {
		if (!this.#validateAuthCallback && !this.#validateAccess) return;
		const generation = this.#validationGeneration + 1;
		this.#validationGeneration = generation;

		let pending = 0;
		for (const provider of this.#allProviders) {
			for (const providerId of this.#providerIds(provider)) {
				const access = this.#getAccessState?.(providerId);
				if (!this.#authStorage.hasAuth(providerId) && access?.credentialSource !== "keyless") {
					this.#authState.delete(providerId);
					continue;
				}
				this.#authState.set(providerId, "checking");
				pending += 1;
				void this.#validateProvider(providerId, generation);
			}
		}

		if (pending > 0) {
			this.#startSpinner();
			this.#updateList();
			this.#requestRenderCallback?.();
		}
	}

	async #validateProvider(providerId: string, generation: number): Promise<void> {
		if (!this.#validateAuthCallback && !this.#validateAccess) return;
		let result: "valid" | "invalid" | undefined;
		try {
			if (this.#validateAccess) {
				const access = await this.#validateAccess(providerId);
				if (access.status === "connected") result = "valid";
				else if (access.status === "reauth-required") result = "invalid";
			} else {
				result = (await this.#validateAuthCallback!(providerId)) ? "valid" : "invalid";
			}
		} catch {
			result = undefined;
		}

		if (generation !== this.#validationGeneration) return;
		if (result) this.#authState.set(providerId, result);
		else this.#authState.delete(providerId);
		if (![...this.#authState.values()].includes("checking")) {
			this.#stopSpinner();
		}
		this.#updateList();
		this.#requestRenderCallback?.();
	}

	#startSpinner(): void {
		if (this.#spinnerInterval) return;
		this.#spinnerInterval = setInterval(() => {
			const frameCount = theme.spinnerFrames.length;
			if (frameCount > 0) {
				this.#spinnerFrame = (this.#spinnerFrame + 1) % frameCount;
			}
			this.#updateList();
			this.#requestRenderCallback?.();
		}, 80);
	}

	#stopSpinner(): void {
		if (this.#spinnerInterval) {
			clearInterval(this.#spinnerInterval);
			this.#spinnerInterval = undefined;
		}
	}

	#getCombinedAccess(provider: LoginOption): ProviderAccessState | undefined {
		const states = this.#providerIds(provider).flatMap(providerId => {
			const access = this.#getAccessState?.(providerId);
			return access ? [access] : [];
		});
		if (states.length === 0) return undefined;
		const rank: Record<ProviderAccessState["status"], number> = {
			checking: 6,
			"reauth-required": 5,
			unreachable: 4,
			connected: 3,
			"configured-unverified": 2,
			unconfigured: 1,
		};
		return [...states].sort((a, b) => rank[b.status] - rank[a.status])[0];
	}

	#getStatusText(provider: LoginOption): string {
		if (provider.action === "add-provider") return "";
		const providerIds = this.#providerIds(provider);
		const state = providerIds.map(providerId => this.#authState.get(providerId));
		if (state.includes("checking")) {
			const frameCount = theme.spinnerFrames.length;
			const spinner = frameCount > 0 ? `${theme.spinnerFrames[this.#spinnerFrame % frameCount]} ` : "";
			return `${spinner}Checking…`;
		}
		const access = this.#getCombinedAccess(provider);
		if (state.includes("invalid") || access?.status === "reauth-required") {
			return "Sign-in required";
		}
		if (access?.status === "unreachable") return "Unreachable";
		if (
			providerIds.every(id => {
				const state = this.#getDiscoveryState?.(id);
				return state?.status === "ok" && state.models.length === 0;
			})
		)
			return "No models returned";
		if (access?.status === "connected") {
			return "Ready";
		}
		if (state.includes("valid")) return "Ready";
		if (access?.status === "configured-unverified") return "Credentials saved";
		if (providerIds.some(providerId => this.#authStorage.hasAuth(providerId))) return "Credentials saved";
		return "Set up";
	}

	get focused(): boolean {
		return this.#searchInput.focused;
	}

	set focused(value: boolean) {
		this.#searchInput.focused = value;
	}

	#canOpenModels(provider: LoginOption): boolean {
		return this.#canManage(provider) && !!this.#onChooseModel && !!this.#canChooseModel?.(provider.id);
	}

	#requiresReconnect(provider: LoginOption): boolean {
		return (
			this.#mode === "login" &&
			(this.#getCombinedAccess(provider)?.status === "reauth-required" ||
				this.#providerIds(provider).some(id => this.#authState.get(id) === "invalid"))
		);
	}

	#view() {
		const ids = this.#filteredProviders.map(provider => provider.id);
		const id = this.#selection.result(ids);
		const provider = this.#filteredProviders.find(option => option.id === id);
		const actions: ProviderAction[] = [];
		if (this.#mode === "login" && !this.#catalogMode) actions.push("add");
		if (
			provider?.available &&
			provider.action !== "manage-only" &&
			this.#canManage(provider) &&
			!this.#requiresReconnect(provider)
		) {
			const subscription = providerPresentation(provider.id).access === "Subscription";
			actions.push(subscription ? "reconnect" : "edit");
		}
		if (!ids.length && actions.length) this.#selection.focusActions();
		return { ids, provider, actions };
	}

	#updateList(): void {
		this.invalidate();
	}

	override render(width: number): string[] {
		const { ids, provider, actions } = this.#view();
		const rows = this.#rows();
		const inner = selectorFrameContentWidth(width);
		const inResults = this.#selection.state.group === "results";
		const action = this.#selection.action(actions);
		const presentation = provider && providerPresentation(provider.id);
		const canReconnect =
			provider?.available && provider.action !== "manage-only" && this.#requiresReconnect(provider);
		const canOpen = provider && !canReconnect && this.#canOpenModels(provider);
		const canConnect = provider?.available && provider.action !== "manage-only" && !this.#canManage(provider);
		const wide = inner >= 70;
		const title =
			this.#mode === "logout"
				? "Disconnect a provider"
				: this.#catalogMode
					? "Connect a provider"
					: "Your providers";
		const primary =
			!inResults && action
				? "select"
				: this.#mode === "logout" && provider
					? "disconnect"
					: canReconnect
						? "reconnect"
						: canOpen
							? "choose family"
							: canConnect
								? "connect"
								: undefined;
		const details = [
			...(this.#statusMessage ? [this.#statusMessage] : []),
			...(provider
				? [
						visibleWidth(provider.name) > (wide ? inner - 42 : inner - 20)
							? `${provider.name} · ${presentation?.access}`
							: undefined,
						!wide && this.#getStatusText(provider),
						this.#getCombinedAccess(provider)?.failureReason,
						...(canOpen ? ["Choose a model family for this provider."] : []),
						provider.description ?? presentation?.description,
						...(this.#providerIds(provider).every(id => this.#isExcluded?.(id))
							? ["Models hidden by the configured provider filter."]
							: []),
					]
				: []),
		].filter((value): value is string => !!value);
		const body = this.#filteredProviders.map(option => {
			const access = providerPresentation(option.id).access;
			return selectorRow(
				wide ? [option.name, access, this.#getStatusText(option)] : [option.name, access],
				wide ? [inner - 42, 16, 20] : [Math.max(1, inner - 20), 16],
				inResults && option === provider,
			);
		});
		return selectorFrame(
			width,
			rows,
			title,
			"",
			this.#searchInput.render(inner, "Search providers: "),
			body.length ? body : [selectorProse("No matching providers.", "muted")],
			details,
			[],
			{
				selectedBodyIndex: provider ? ids.indexOf(provider.id) : undefined,
				detailPager: this.#details,
				selectedDetail: "provided",
				pickerLayout: {
					actionRows: this.#mode === "logout" ? 0 : this.#catalogMode ? 1 : 2,
					selectedActionIndex: action === undefined ? undefined : actions.indexOf(action),
					confirm: primary,
					confirmLabels: ["select", "disconnect", "reconnect", "choose family", "connect"],
					cancel: this.#searchInput.getValue()
						? "clear search"
						: this.#catalogMode && !this.#directCatalog
							? "back"
							: "close",
				},
				actions: actions.map(value =>
					selectorRow([actionLabels[value]], [inner - 2], !inResults && value === action),
				),
			},
		);
	}

	handleInput(data: string): void {
		if (this.#dispatching) return;
		const { ids, provider, actions } = this.#view();
		if (matchesSelectCancel(data)) {
			if (this.#searchInput.getValue()) {
				this.#searchInput.setValue("");
				this.#filterProviders("");
			} else if (this.#catalogMode && !this.#directCatalog) {
				this.stopValidation();
				this.#catalogMode = false;
				this.#allProviders = this.#managementProviders.filter(option => option.action !== "add-provider");
				this.#filterProviders("");
				this.#startValidation();
			} else {
				this.#dispatching = true;
				this.stopValidation();
				this.#onCancelCallback();
			}
		} else if (this.#details.handleInput(data)) {
			this.#updateList();
		} else if (this.#selection.handleInput(data, ids, actions)) {
			this.#statusMessage = undefined;
			this.#updateList();
		} else if (matchesSelectorKey(data, "confirm")) {
			if (isKeyRepeat(data)) return;
			const action = this.#selection.state.group === "actions" ? this.#selection.action(actions) : undefined;
			if (action === "add") {
				this.stopValidation();
				this.#catalogMode = true;
				this.#allProviders = this.#catalogProviders;
				this.#filterProviders(this.#searchInput.getValue());
				this.#startValidation();
			} else if (provider && !action && !this.#requiresReconnect(provider) && this.#canOpenModels(provider)) {
				this.#dispatching = true;
				this.stopValidation();
				this.#onChooseModel?.(provider.id);
			} else if (
				provider?.available &&
				provider.action !== "manage-only" &&
				(action || this.#mode === "logout" || this.#requiresReconnect(provider) || !this.#canManage(provider))
			) {
				this.#dispatching = true;
				this.stopValidation();
				this.#onSelectCallback(provider.id);
			} else if (provider && !provider.available) {
				this.#statusMessage = "Provider unavailable in this environment.";
				this.#updateList();
			}
		} else {
			const previous = this.#searchInput.getValue();
			this.#searchInput.handleInput(data);
			if (this.#searchInput.getValue() !== previous) this.#filterProviders(this.#searchInput.getValue());
		}
	}
}
