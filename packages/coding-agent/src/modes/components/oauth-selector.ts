import { Container, Input, matchesKey } from "@f5-sales-demo/pi-tui";
import type { ProviderAccessState } from "../../config/model-registry";
import { theme } from "../../modes/theme/theme";
import { matchesSelectCancel } from "../../modes/utils/keybinding-matchers";
import type { AuthStorage } from "../../session/auth-storage";
import { getLoginOptions, type LoginOption } from "../controllers/login-options";
import { providerPresentation } from "../controllers/provider-presentation";
import {
	matchesSelectorKey,
	type SelectorFrameLine,
	selectorCancelHint,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
	selectorProse,
	selectorRow,
} from "./selector-frame";
/**
 * Component that renders an OAuth provider selector.
 */
export class OAuthSelectorComponent extends Container {
	#visibleProviderRows = 1;

	#rows: () => number = () => process.stdout.rows || 24;
	#actionIndex = 0;
	#canChooseModel?: (provider: string) => boolean;
	#onChooseModel?: (provider: string) => void;
	#directCatalog = false;
	#allProviders: LoginOption[] = [];
	#filteredProviders: LoginOption[] = [];
	#managementProviders: LoginOption[] = [];
	#catalogProviders: LoginOption[] = [];
	#catalogMode = false;
	#detailsProvider?: LoginOption;
	#searchInput: Input;
	#selectedIndex: number = 0;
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
		if (
			mode === "login" &&
			(options?.initialCatalog ||
				!options?.providers ||
				this.#allProviders.every(provider => provider.action === "add-provider"))
		) {
			this.#directCatalog = true;
			this.#catalogMode = true;
			this.#allProviders = this.#catalogProviders;
			this.#filteredProviders = this.#allProviders;
		}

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
		this.#allProviders = this.#managementProviders;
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
				if (provider.action === "add-provider") return [{ provider, rank: -1 }];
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
		this.#selectedIndex = 0;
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

	#managementActions(): string[] {
		const provider = this.#detailsProvider;
		if (!provider) return [];
		return [
			...(this.#onChooseModel && (this.#canChooseModel?.(provider.id) ?? true) ? ["Choose model family"] : []),
			...(provider.available && provider.action !== "manage-only"
				? [providerPresentation(provider.id).access === "Subscription" ? "Sign in again" : "Edit connection"]
				: []),
		];
	}
	#updateList(): void {
		this.invalidate();
	}
	override render(width: number): string[] {
		const rows = this.#rows();
		const inner = selectorFrameContentWidth(width);
		const wide = width >= 80;
		const canAddProvider = this.#allProviders.some(provider => provider.action === "add-provider");
		const selected = this.#detailsProvider ?? this.#filteredProviders[this.#selectedIndex];
		const presentation = selected ? providerPresentation(selected.id) : undefined;
		const title = this.#detailsProvider
			? `Manage ${selected?.name}`
			: this.#mode === "logout"
				? "Disconnect a provider"
				: this.#catalogMode
					? "Connect a provider"
					: "Your providers";
		const details: string[] =
			selected?.action === "add-provider"
				? [selected.description ?? "Search the full provider catalog"]
				: selected
					? [
							`${selected.id} · ${presentation?.access}`,
							this.#getStatusText(selected),
							...(this.#detailsProvider
								? []
								: [
										this.#mode === "logout"
											? "Disconnect connection"
											: this.#canManage(selected)
												? "Manage connection"
												: "Connect provider",
									]),
							selected.description ?? presentation?.description,
						].filter((value): value is string => Boolean(value))
					: [];
		let body: SelectorFrameLine[] = [];
		let selectedBodyIndex: number | undefined;
		let stickyBodyRows = 0;
		if (this.#detailsProvider) {
			body = this.#managementActions().map((label, i) => selectorRow([label], [inner - 2], i === this.#actionIndex));
			selectedBodyIndex = this.#actionIndex;
			const access = this.#getCombinedAccess(this.#detailsProvider);
			const verification =
				access?.failureReason ??
				(access?.status === "connected"
					? undefined
					: access?.lastCheckedAt
						? "Connection checked; refresh from model selection with Ctrl+R."
						: "Live availability has not been verified.");
			if (verification) details.push(verification);
			if (this.#providerIds(this.#detailsProvider).every(id => this.#isExcluded?.(id)))
				details.push("Models hidden by the configured provider filter.");
		} else {
			if (wide) {
				body.push(selectorRow(["Provider", "Access", "Status"], [inner - 42, 16, 20], false, "muted"));
				stickyBodyRows = 1;
			}
			for (let i = 0; i < this.#filteredProviders.length; i++) {
				const provider = this.#filteredProviders[i];
				const access = provider.action === "add-provider" ? "" : providerPresentation(provider.id).access;
				if (i === this.#selectedIndex) selectedBodyIndex = body.length;
				body.push(
					selectorRow(
						wide ? [provider.name, access, this.#getStatusText(provider)] : [provider.name, access],
						wide ? [inner - 42, 16, 20] : [inner - 20, 16],
						i === this.#selectedIndex,
					),
				);
			}
			if (!this.#filteredProviders.length) body.push(selectorProse("No matching providers"));
		}
		if (this.#statusMessage) details.push(this.#statusMessage);
		const confirm = this.#detailsProvider
			? "select"
			: selected?.action === "add-provider"
				? "open catalog"
				: selected && this.#canManage(selected)
					? "manage"
					: this.#mode === "logout"
						? "disconnect"
						: "connect";
		const cancel = !this.#detailsProvider && this.#searchInput.getValue() ? "clear search" : "back";
		return selectorFrame(
			width,
			rows,
			title,
			this.#detailsProvider
				? "Choose what to do with this connection."
				: canAddProvider
					? "Choose Add provider… to search the full catalog."
					: "",
			this.#detailsProvider
				? []
				: [
						`Search providers (${this.#filteredProviders.length ? this.#selectedIndex + 1 : 0}/${this.#filteredProviders.length}) · type to search`,
						...this.#searchInput.render(inner),
					],
			body,
			details,
			[
				`${selectorKeys("up")}/${selectorKeys("down")}: move · ${selectorKeys("confirm")}: ${confirm} · ${selectorCancelHint(cancel)}`,
			],
			{
				selectedBodyIndex,
				stickyBodyRows,
				onBodyViewport: count => {
					if (!this.#detailsProvider) this.#visibleProviderRows = Math.max(1, count);
				},
				overflowHint: this.#detailsProvider
					? undefined
					: `${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: page`,
			},
		);
	}

	handleInput(keyData: string): void {
		if (this.#detailsProvider) {
			const actions = this.#managementActions();
			if (matchesSelectCancel(keyData) || matchesKey(keyData, "left")) {
				this.#detailsProvider = undefined;
				this.#actionIndex = 0;
			} else if (actions.length && (matchesSelectorKey(keyData, "up") || matchesSelectorKey(keyData, "down"))) {
				this.#actionIndex =
					(this.#actionIndex + (matchesSelectorKey(keyData, "up") ? -1 : 1) + actions.length) % actions.length;
			} else if (matchesSelectorKey(keyData, "confirm")) {
				const provider = this.#detailsProvider;
				this.stopValidation();
				if (actions[this.#actionIndex] === "Choose model family") this.#onChooseModel?.(provider.id);
				else if (actions[this.#actionIndex]) this.#onSelectCallback(provider.id);
			}
			this.#updateList();
			return;
		}

		// Up arrow
		if (matchesSelectorKey(keyData, "up")) {
			if (this.#filteredProviders.length > 0) {
				this.#selectedIndex =
					this.#selectedIndex === 0 ? this.#filteredProviders.length - 1 : this.#selectedIndex - 1;
			}
			this.#statusMessage = undefined;
			this.#updateList();
		}
		// Down arrow
		else if (matchesSelectorKey(keyData, "down")) {
			if (this.#filteredProviders.length > 0) {
				this.#selectedIndex =
					this.#selectedIndex === this.#filteredProviders.length - 1 ? 0 : this.#selectedIndex + 1;
			}
			this.#statusMessage = undefined;
			this.#updateList();
		}
		// Page up
		else if (matchesSelectorKey(keyData, "pageUp")) {
			this.#selectedIndex = Math.max(0, this.#selectedIndex - this.#visibleProviderRows);
			this.#statusMessage = undefined;
			this.#updateList();
		}
		// Page down
		else if (matchesSelectorKey(keyData, "pageDown")) {
			this.#selectedIndex = Math.min(
				Math.max(0, this.#filteredProviders.length - 1),
				this.#selectedIndex + this.#visibleProviderRows,
			);
			this.#statusMessage = undefined;
			this.#updateList();
		}
		// Home
		else if (matchesKey(keyData, "home")) {
			this.#selectedIndex = 0;
			this.#statusMessage = undefined;
			this.#updateList();
		}
		// End
		else if (matchesKey(keyData, "end")) {
			this.#selectedIndex = Math.max(0, this.#filteredProviders.length - 1);
			this.#statusMessage = undefined;
			this.#updateList();
		}
		// Enter
		else if (matchesSelectorKey(keyData, "confirm") || matchesKey(keyData, "right")) {
			const selectedProvider = this.#filteredProviders[this.#selectedIndex];
			if (matchesKey(keyData, "right")) {
				if (selectedProvider && this.#canManage(selectedProvider)) {
					this.#detailsProvider = selectedProvider;
					this.#updateList();
				} else {
					this.#searchInput.handleInput(keyData);
				}
				return;
			}
			if (selectedProvider?.action === "add-provider") {
				this.stopValidation();
				this.#catalogMode = true;
				this.#allProviders = this.#catalogProviders;
				const query = this.#searchInput.getValue();
				if (selectedProvider.name.toLowerCase().includes(query.trim().toLowerCase())) {
					this.#searchInput.setValue("");
				}
				this.#filterProviders(this.#searchInput.getValue());
				this.#startValidation();
			} else if (selectedProvider && this.#canManage(selectedProvider)) {
				this.#detailsProvider = selectedProvider;
				this.#updateList();
			} else if (selectedProvider?.available) {
				this.#statusMessage = undefined;
				this.stopValidation();
				this.#onSelectCallback(selectedProvider.id);
			} else if (selectedProvider) {
				this.#statusMessage = "Provider unavailable in this environment.";
				this.#updateList();
			}
		}
		// Escape or Ctrl+C
		else if (matchesSelectCancel(keyData)) {
			if (this.#searchInput.getValue()) {
				this.#searchInput.setValue("");
				this.#filterProviders("");
				return;
			}
			if (this.#catalogMode && !this.#directCatalog) {
				this.stopValidation();
				this.#catalogMode = false;
				this.#allProviders = this.#managementProviders;
				this.#filteredProviders = this.#allProviders;
				this.#selectedIndex = 0;
				this.#startValidation();
				this.#updateList();
				return;
			}
			this.stopValidation();
			this.#onCancelCallback();
		}
		// Everything else edits the provider filter.
		else {
			const previousQuery = this.#searchInput.getValue();
			this.#searchInput.handleInput(keyData);
			const nextQuery = this.#searchInput.getValue();
			if (nextQuery !== previousQuery) this.#filterProviders(nextQuery);
		}
	}
}
