import { Container, Input, Spacer, Text } from "@f5-sales-demo/pi-tui";
import { newContextId, SAVED_CONTEXT_VERSION } from "@f5-sales-demo/pi-utils";
import { normalizeXcshCredentialInput } from "@f5-sales-demo/pi-utils/xcsh-auth";
import { contextScope, type TokenValidationResult, type XCSHContext } from "../../services/xcsh-context";
import {
	type DelegatedTenant,
	discoverManagedTenants,
	type ManagedTenantPage,
	validateDelegatedNamespaces,
} from "../../services/xcsh-delegated-access";
import {
	isSensitiveEnvKey,
	XCSH_API_TOKEN,
	XCSH_API_URL,
	XCSH_CONSOLE_PASSWORD,
	XCSH_USERNAME,
} from "../../services/xcsh-env";
import { theme } from "../theme/theme";
import { matchesAppInterrupt } from "../utils/keybinding-matchers";
import {
	matchesSelectorKey,
	type SelectorFrameLine,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
} from "./selector-frame";

type WizardCredentialKey =
	| typeof XCSH_API_URL
	| typeof XCSH_API_TOKEN
	| typeof XCSH_USERNAME
	| typeof XCSH_CONSOLE_PASSWORD;

/**
 * Normalize a credential pasted from a shell or dotenv file without ever
 * interpreting arbitrary assignments. Raw values remain valid, including
 * tokens that contain or end with `=`.
 */
export function normalizeWizardCredential(value: string, expectedKey: WizardCredentialKey): string | null {
	return normalizeXcshCredentialInput(value, expectedKey);
}

export function normalizeWizardUrl(value: string): string | null {
	const normalized = normalizeWizardCredential(value, XCSH_API_URL);
	if (normalized === null || validateWizardUrl(normalized)) return null;
	return new URL(normalized).origin;
}

export function validateWizardUrl(url: string): string | null {
	if (!url.trim()) return "URL is required";
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:") return "URL must use HTTPS";
		if (parsed.username || parsed.password) return "URL must not include credentials";
		const labels = parsed.hostname.replace(/\.$/, "").split(".");
		if (labels.length < 2 || labels.some(l => l.length === 0)) {
			return "URL must include a full domain (e.g., tenant.console.ves.volterra.io)";
		}
		return null;
	} catch {
		return "Invalid URL format";
	}
}

function prefill(input: Input, value: string): void {
	input.setValue(value);
	input.setCursorToEnd();
}

export function validationFailureMessage(reason: TokenValidationResult["failureReason"]): string {
	switch (reason) {
		case "tenant_mismatch":
			return "The response did not match the selected managed tenant.";
		case "unauthorized":
			return "Authentication failed (HTTP 401) — check your token";
		case "forbidden":
			return "Access forbidden (HTTP 403) — check token permissions";
		case "redirect":
			return "The tenant redirected this request — check the tenant URL";
		case "non_json":
			return "The tenant returned a non-JSON response — check the tenant URL";
		case "rate_limited":
			return "The tenant rate-limited validation — retry shortly";
		case "server":
			return "The tenant server failed validation — retry shortly";
		case "timeout":
			return "Validation timed out — check network access and the tenant URL";
		case "network":
			return "Could not reach the tenant. Check the URL and network.";
		default:
			return "Could not verify the credentials. Retry validation.";
	}
}

type WizardStep =
	| "url"
	| "token"
	| "validating"
	| "discovering"
	| "tenantScope"
	| "confirmDirect"
	| "managedTenant"
	| "namespace"
	| "username"
	| "password"
	| "confirm";

interface WizardState {
	url: string;
	token: string;
	name: string;
	namespace: string;
	delegatedTenant?: DelegatedTenant;
	/** Web-console login username (optional) — stored as the XCSH_USERNAME env var. */
	username: string;
	/** Web-console login password (optional) — stored as the XCSH_CONSOLE_PASSWORD env var. */
	password: string;
}

/**
 * Build the XCSHContext the wizard will persist from its collected state.
 *
 * The optional web-console credentials become generic env vars (XCSH_USERNAME /
 * XCSH_CONSOLE_PASSWORD); any secret-looking key (the password) is auto-marked
 * sensitive so it is masked in `/context show` and redacted on export. Exported
 * so the persistence shape is unit-testable without driving the TUI.
 */
export function buildWizardContext(state: WizardState): XCSHContext {
	const context: XCSHContext = {
		name: state.name,
		apiUrl: state.url,
		apiToken: state.token,
		defaultNamespace: state.namespace,
		version: SAVED_CONTEXT_VERSION,
		delegatedTenant: state.delegatedTenant,
	};
	const env: Record<string, string> = {};
	if (state.username) env[XCSH_USERNAME] = state.username;
	if (state.password) env[XCSH_CONSOLE_PASSWORD] = state.password;
	if (Object.keys(env).length > 0) {
		context.env = env;
		const sensitiveKeys = Object.keys(env).filter(isSensitiveEnvKey);
		if (sensitiveKeys.length > 0) context.sensitiveKeys = sensitiveKeys;
	}
	return context;
}

export class ContextAddWizard extends Container {
	#currentStep: WizardStep = "url";
	#state: WizardState = { url: "", token: "", name: newContextId(), namespace: "default", username: "", password: "" };
	#contentContainer: Container;
	#inputField: Input | null = null;
	#selectedIndex = 0;
	#validationError: string | null = null;
	#validationFailed = false;
	#validationInFlight = false;
	#validationDetails: string | null = null;
	#showDetails = false;
	#drafts: Partial<Record<WizardStep, string>> = {};
	#managedSearch = new Input();
	#managedLoad?: AbortController;
	#managedTimer?: ReturnType<typeof setTimeout>;
	#managedPage?: ManagedTenantPage;
	#firstManagedPage?: Extract<ManagedTenantPage, { kind: "available" }>;
	#managedCursors: (string | undefined)[] = [undefined];
	#managedError = "";
	#discoveryNotice?: string;
	#verifyingManaged = false;
	#directNamespaces: string[] = [];
	#namespaces: string[] = [];
	#pageOffset = 0;
	#pageCapacity = 1;
	#bodyLength = 0;
	#manualPaging = false;
	#onCompleteCallback: (context: XCSHContext, activate: boolean) => void | Promise<void>;
	#saving = false;
	#saveError = "";
	#closed = false;
	#initial?: XCSHContext;
	#scope = "Global saved configuration";
	#onCancelCallback: () => void;
	#onRenderCallback: () => void;

	constructor(
		onComplete: (context: XCSHContext, activate: boolean) => void | Promise<void>,
		onCancel: () => void,
		onRender: () => void,
		options?: { initial?: XCSHContext; scope?: string },
	) {
		super();
		this.#onCompleteCallback = onComplete;
		this.#onCancelCallback = onCancel;
		this.#onRenderCallback = onRender;
		this.#initial = options?.initial;
		this.#scope = options?.scope ?? this.#scope;
		if (this.#initial)
			this.#state = {
				url: this.#initial.apiUrl,
				token: this.#initial.apiToken,
				name: this.#initial.name,
				namespace: this.#initial.defaultNamespace,
				delegatedTenant: this.#initial.delegatedTenant,
				username: this.#initial.env?.[XCSH_USERNAME] ?? "",
				password: this.#initial.env?.[XCSH_CONSOLE_PASSWORD] ?? "",
			};

		this.#contentContainer = new Container();
		this.#renderStep();
	}

	override render(width: number): string[] {
		const rows = process.stdout.rows || 24;
		const inner = selectorFrameContentWidth(width);
		const body: SelectorFrameLine[] = [];
		for (const line of this.#contentContainer.render(inner)) {
			const plain = Bun.stripANSI(line);
			body.push(selectorCompactRow(line, plain.trimStart().startsWith(theme.nav.cursor), plain));
		}
		const selected = body.findIndex(line => line.kind === "compact-row" && line.selected);
		this.#pageCapacity = Math.max(1, rows - 10);
		this.#bodyLength = body.length;
		if (!this.#manualPaging && selected >= 0)
			this.#pageOffset = Math.max(0, Math.min(selected, body.length - this.#pageCapacity));
		this.#pageOffset = Math.max(0, Math.min(this.#pageOffset, Math.max(0, body.length - this.#pageCapacity)));
		const visibleBody = body.slice(this.#pageOffset, this.#pageOffset + this.#pageCapacity);
		const managed = this.#currentStep === "managedTenant";
		const pending =
			this.#saving ||
			(this.#currentStep === "validating" && !this.#validationFailed) ||
			(this.#currentStep === "discovering" && !this.#managedPage);
		const footer = pending
			? []
			: [
					this.#inputField
						? `${selectorKeys("confirm")}: continue`
						: `${selectorKeys("up")}/${selectorKeys("down")}: navigate · ${selectorKeys("confirm")}: select`,
					selectorCancelHint(this.#currentStep === "url" ? "cancel wizard" : "back"),
				];
		if (!this.#saving && body.length > this.#pageCapacity)
			footer.push(`${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: wizard details`);
		return selectorFrame(
			width,
			rows,
			managed
				? "Select managed tenant"
				: this.#currentStep === "confirm"
					? "Review profile"
					: this.#initial
						? "Edit profile"
						: "Create profile",
			this.#scope,
			managed ? this.#managedSearch.render(inner).map(line => `Search ${line}`) : [],
			visibleBody,
			[this.#saveError || this.#managedError || (this.#inputField ? (this.#validationError ?? "") : "")],
			footer,
			{ selectedBodyIndex: selected >= 0 ? selected - this.#pageOffset : undefined },
		);
	}

	#requestRender(): void {
		this.#onRenderCallback();
	}

	#renderStep(): void {
		this.#manualPaging = false;
		this.#pageOffset = 0;
		this.#contentContainer.clear();
		this.#inputField = null;

		switch (this.#currentStep) {
			case "url":
				this.#renderUrlStep();
				break;
			case "token":
				this.#renderTokenStep();
				break;
			case "validating":
				this.#renderValidatingStep();
				break;
			case "discovering":
			case "managedTenant":
				this.#renderManagedStep();
				break;
			case "tenantScope":
				this.#contentContainer.addChild(new Text("Choose profile tenant", 0, 0));
				this.#renderOptions(["Use operating tenant", "Choose managed tenant"]);
				break;
			case "confirmDirect":
				if (this.#discoveryNotice) this.#contentContainer.addChild(new Text(this.#discoveryNotice, 0, 0));
				this.#contentContainer.addChild(new Text("Switch this saved profile to the operating tenant?", 0, 0));
				this.#renderOptions(["Keep editing credentials", "Use operating tenant"]);
				break;
			case "namespace":
				this.#renderNamespaceStep();
				break;
			case "username":
				this.#renderUsernameStep();
				break;
			case "password":
				this.#renderPasswordStep();
				break;
			case "confirm":
				this.#renderConfirmStep();
				break;
		}
	}

	#renderField(label: string, value: string, hint?: string, masked = false): void {
		this.#contentContainer.addChild(new Text(theme.fg("contentAccent", label)));
		if (hint) this.#contentContainer.addChild(new Text(hint, 0, 0));
		this.#inputField = new Input();
		this.#inputField.setMasked(masked);
		prefill(this.#inputField, this.#drafts[this.#currentStep] ?? value);
		this.#protectCredentialPaste();
		this.#contentContainer.addChild(this.#inputField);
	}

	#protectCredentialPaste(): void {
		if (this.#inputField && (this.#currentStep === "url" || this.#currentStep === "username")) {
			const value = this.#inputField.getValue();
			this.#inputField.setMasked(/(?:XCSH_(?:API_TOKEN|CONSOLE_PASSWORD)\s*=|:\/\/[^/\s]*@)/i.test(value));
		}
	}

	#renderUrlStep(): void {
		this.#renderField("Operating tenant API URL", this.#state.url);
	}

	#renderTokenStep(): void {
		this.#renderField(
			"API token",
			this.#initial && this.#state.token === this.#initial.apiToken ? "" : this.#state.token,
			this.#initial ? "Leave blank to keep the saved token." : undefined,
			true,
		);
	}

	#renderValidatingStep(): void {
		if (this.#validationFailed) {
			this.#contentContainer.addChild(
				new Text(theme.fg("error", `✗ ${this.#validationError ?? "Validation failed"}`), 0, 0),
			);
			this.#contentContainer.addChild(new Spacer(1));
			if (this.#showDetails && this.#validationDetails)
				this.#contentContainer.addChild(new Text(this.#validationDetails, 0, 0));
			const options = ["Retry", "Edit URL", "Edit token", this.#showDetails ? "Hide details" : "Show details"];
			for (let i = 0; i < options.length; i++) {
				const isSelected = i === this.#selectedIndex;
				const prefix = isSelected ? theme.fg("chromeAccent", `${theme.nav.cursor} `) : "  ";
				const text = isSelected ? theme.fg("contentAccent", options[i]) : options[i];
				this.#contentContainer.addChild(new Text(prefix + text, 0, 0));
			}
			this.#contentContainer.addChild(new Spacer(1));
			return;
		}
		this.#contentContainer.addChild(new Text(theme.fg("contentAccent", "Checking credentials")));
		this.#contentContainer.addChild(new Spacer(1));

		if (!this.#validationInFlight) void this.#runValidation();
	}

	async #runValidation(): Promise<void> {
		if (this.#validationInFlight || this.#closed) return;
		this.#validationInFlight = true;
		this.#managedPage = undefined;
		this.#firstManagedPage = undefined;
		this.#discoveryNotice = undefined;
		try {
			const { ContextService } = await import("../../services/xcsh-context");
			const service = await ContextService.getOrInit();
			const unchanged =
				this.#initial && this.#state.url === this.#initial.apiUrl && this.#state.token === this.#initial.apiToken;
			const retained = unchanged ? this.#initial?.delegatedTenant : undefined;
			const result = await service.validateToken({
				apiUrl: this.#state.url,
				apiToken: this.#state.token,
				delegatedTenant: retained,
				timeoutMs: 5000,
			});

			if (this.#closed) return;
			if (result.status === "connected" && (!retained || result.namespaces?.length)) {
				if (retained) {
					this.#showNamespaces(result.namespaces ?? [], retained);
				} else {
					this.#directNamespaces = result.namespaces ?? [];
					this.#managedSearch.setValue("");
					this.#managedCursors = [undefined];
					this.#currentStep = "discovering";
					void this.#loadManagedPage();
				}
				return;
			}

			// Failure — show error with Retry/Edit options.
			this.#validationFailed = true;
			this.#selectedIndex = 0;
			this.#validationError =
				result.status === "connected"
					? "The saved managed tenant returned no namespaces."
					: validationFailureMessage(result.failureReason);
			this.#validationDetails = [
				`Endpoint: ${this.#state.url}/api/web/namespaces`,
				result.httpStatus && `HTTP ${result.httpStatus}`,
				result.latencyMs !== undefined && `${result.latencyMs} ms`,
			]
				.filter(Boolean)
				.join(" · ");
			this.#renderStep();
			this.#requestRender();
		} catch (error) {
			this.#validationFailed = true;
			this.#selectedIndex = 0;
			this.#validationError = error instanceof Error ? error.message : "Validation request failed";
			this.#validationDetails = `Endpoint: ${this.#state.url}/api/web/namespaces`;
			this.#renderStep();
			this.#requestRender();
		} finally {
			this.#validationInFlight = false;
		}
	}

	#stopManagedRequest(): void {
		clearTimeout(this.#managedTimer);
		this.#managedLoad?.abort();
		this.#managedLoad = undefined;
		this.#verifyingManaged = false;
	}

	#openManagedPicker(): void {
		this.#currentStep = "managedTenant";
		this.#managedSearch.setValue("");
		this.#managedCursors = [undefined];
		void this.#loadManagedPage();
	}

	async #loadManagedPage(): Promise<void> {
		this.#stopManagedRequest();
		const search = this.#managedSearch.getValue().trim();
		const cursor = this.#managedCursors.at(-1);
		this.#managedError = "";
		this.#selectedIndex = 0;
		if (!search && !cursor && this.#firstManagedPage) {
			this.#managedPage = this.#firstManagedPage;
			this.#renderStep();
			this.#requestRender();
			return;
		}

		const controller = new AbortController();
		this.#managedLoad = controller;
		this.#managedPage = undefined;
		this.#renderStep();
		this.#requestRender();
		const discovering = this.#currentStep === "discovering";
		const signal = discovering ? AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) : controller.signal;
		const seen = new Set<string>();
		let pageCursor = cursor;
		let result: ManagedTenantPage;
		for (;;) {
			result = await discoverManagedTenants(this.#state.url, this.#state.token, search, pageCursor, signal);
			if (this.#managedLoad !== controller || this.#closed) return;
			if (!discovering || result.kind !== "available" || !result.next) break;
			if (seen.has(result.next)) {
				result = { kind: "error", message: "Managed tenant discovery repeated a page cursor." };
				break;
			}
			if (result.tenants.length) break;
			seen.add(result.next);
			pageCursor = result.next;
		}
		this.#managedPage = result;
		if (discovering && result.kind !== "error") {
			if (result.kind === "available" && result.tenants.length) {
				this.#firstManagedPage = result;
				this.#currentStep = "tenantScope";
				// Keep a saved managed profile managed unless the user selects the operating tenant.
				this.#selectedIndex = this.#initial?.delegatedTenant ? 1 : 0;
			} else {
				if (result.kind === "unavailable")
					this.#discoveryNotice = "Delegated Access could not be listed for these credentials.";
				if (this.#initial?.delegatedTenant) {
					this.#currentStep = "confirmDirect";
				} else {
					this.#showNamespaces(this.#directNamespaces);
					return;
				}
			}
		}
		this.#renderStep();
		this.#requestRender();
	}

	#managedOptions(): { label: string; select: () => void }[] {
		const page = this.#managedPage;
		if (!page || this.#verifyingManaged) return [];
		if (page.kind !== "available")
			return [
				{ label: "Retry discovery", select: () => void this.#loadManagedPage() },
				{ label: "Edit URL", select: () => this.#editDiscoveryCredentials("url") },
				{ label: "Edit token", select: () => this.#editDiscoveryCredentials("token") },
			];
		const options = page.tenants.map(tenant => ({
			label: tenant.routeName,
			select: () => void this.#verifyManagedTenant(tenant),
		}));
		const next = page.next;
		if (next && !this.#managedCursors.includes(next))
			options.push({
				label: "Next page",
				select: () => {
					this.#managedCursors.push(next);
					void this.#loadManagedPage();
				},
			});
		if (this.#managedCursors.length > 1)
			options.push({
				label: "Previous page",
				select: () => {
					this.#managedCursors.pop();
					void this.#loadManagedPage();
				},
			});
		return options;
	}

	#editDiscoveryCredentials(step: "url" | "token"): void {
		this.#stopManagedRequest();
		this.#managedError = "";
		this.#currentStep = step;
		this.#renderStep();
		this.#requestRender();
	}

	#renderOptions(labels: string[]): void {
		for (const [index, label] of labels.entries()) {
			const selected = index === this.#selectedIndex;
			const prefix = selected ? theme.fg("chromeAccent", `${theme.nav.cursor} `) : "  ";
			this.#contentContainer.addChild(
				new Text(prefix + (selected ? theme.fg("contentAccent", label) : label), 0, 0),
			);
		}
	}

	#renderManagedStep(): void {
		const page = this.#managedPage;
		const message = this.#verifyingManaged
			? "Verifying managed tenant and loading namespaces…"
			: !page
				? "Loading managed tenants…"
				: page.kind === "error"
					? page.message
					: page.kind === "unavailable"
						? "Delegated Access could not be listed for these credentials."
						: !page.tenants.length
							? "No managed tenants match this search."
							: undefined;
		if (message) this.#contentContainer.addChild(new Text(message, 0, 0));
		this.#renderOptions(this.#managedOptions().map(option => option.label));
	}

	async #verifyManagedTenant(tenant: DelegatedTenant): Promise<void> {
		this.#stopManagedRequest();
		const controller = new AbortController();
		this.#managedLoad = controller;
		this.#verifyingManaged = true;
		this.#managedError = "";
		this.#renderStep();
		this.#requestRender();
		const result = await validateDelegatedNamespaces(this.#state.url, this.#state.token, tenant, {
			signal: controller.signal,
			timeoutMs: 5000,
		});
		if (this.#managedLoad !== controller || this.#closed) return;
		this.#verifyingManaged = false;
		if (result.status === "connected" && result.namespaces?.length) {
			this.#showNamespaces(result.namespaces, tenant);
			return;
		}
		this.#managedError =
			result.status === "connected"
				? "The selected managed tenant returned no namespaces."
				: validationFailureMessage(result.failureReason);
		this.#renderStep();
		this.#requestRender();
	}

	#showNamespaces(namespaces: string[], tenant?: DelegatedTenant): void {
		this.#stopManagedRequest();
		this.#managedError = "";
		const initial = this.#initial;
		this.#state.namespace =
			initial?.apiUrl === this.#state.url &&
			initial.delegatedTenant?.routeName === tenant?.routeName &&
			initial.delegatedTenant?.tenantId === tenant?.tenantId
				? initial.defaultNamespace
				: "default";
		delete this.#drafts.namespace;
		this.#state.delegatedTenant = tenant;
		this.#namespaces = namespaces.filter(name => !/[\p{Cc}]/u.test(name));
		this.#selectedIndex = Math.max(0, this.#namespaces.indexOf(this.#state.namespace));
		this.#currentStep = "namespace";
		this.#renderStep();
		this.#requestRender();
	}

	#renderNamespaceStep(): void {
		if (this.#discoveryNotice) this.#contentContainer.addChild(new Text(this.#discoveryNotice, 0, 0));
		if (!this.#namespaces.length) {
			this.#renderField("Default namespace", this.#state.namespace);
			return;
		}
		const label = this.#state.delegatedTenant?.routeName;
		this.#contentContainer.addChild(new Text(label ? `Namespace in ${label}` : "Default namespace", 0, 0));
		this.#renderOptions(this.#namespaces);
	}

	#renderUsernameStep(): void {
		this.#renderField("Console username", this.#state.username, "Leave blank to skip.");
	}

	#renderPasswordStep(): void {
		this.#renderField("Console password", this.#state.password, "Leave blank to skip.", true);
	}

	#renderConfirmStep(): void {
		if (this.#saving) {
			this.#contentContainer.addChild(new Text("Saving profile…", 0, 0));
			return;
		}

		// Summary table
		this.#contentContainer.addChild(
			new Text(`Profile: ${theme.fg("contentAccent", contextScope(buildWizardContext(this.#state)))}`, 0, 0),
		);
		this.#contentContainer.addChild(new Text(`Operating tenant: ${this.#state.url}`, 0, 0));
		if (this.#state.delegatedTenant)
			this.#contentContainer.addChild(new Text(`Managed tenant: ${this.#state.delegatedTenant.routeName}`, 0, 0));
		const masked = "••••";
		this.#contentContainer.addChild(new Text(`Token: ${masked}`, 0, 0));
		this.#contentContainer.addChild(new Text(`Namespace: ${this.#state.namespace}`, 0, 0));
		if (this.#state.username) {
			this.#contentContainer.addChild(new Text(`Username: ${this.#state.username}`, 0, 0));
		}
		if (this.#state.password) {
			this.#contentContainer.addChild(new Text(`Console Password: ${"*".repeat(8)}`, 0, 0));
		}
		this.#contentContainer.addChild(new Spacer(1));

		const options = ["Cancel", "Save and activate", "Save only", "Optional console credentials"];
		for (let i = 0; i < options.length; i++) {
			const isSelected = i === this.#selectedIndex;
			const prefix = isSelected ? theme.fg("chromeAccent", `${theme.nav.cursor} `) : "  ";
			const text = isSelected ? theme.fg("contentAccent", options[i]) : options[i];
			this.#contentContainer.addChild(new Text(prefix + text, 0, 0));
		}

		this.#contentContainer.addChild(new Spacer(1));
	}

	handleInput(keyData: string): void {
		if (this.#saving || this.#closed) return;
		if (matchesAppInterrupt(keyData)) {
			return;
		}
		if (matchesSelectorKey(keyData, "pageUp") || matchesSelectorKey(keyData, "pageDown")) {
			this.#manualPaging = true;
			const delta = matchesSelectorKey(keyData, "pageUp") ? -this.#pageCapacity : this.#pageCapacity;
			this.#pageOffset = Math.max(0, Math.min(this.#bodyLength - this.#pageCapacity, this.#pageOffset + delta));
			this.#requestRender();
			return;
		}

		// Handle the configured selector Back binding.
		if (matchesSelectorKey(keyData, "cancel")) {
			if (this.#currentStep === "url") {
				this.#closed = true;
				this.#onCancelCallback();
				return;
			}
			if (this.#currentStep === "validating" && !this.#validationFailed) {
				return;
			}
			if (this.#currentStep === "validating" && this.#validationFailed) {
				this.#validationFailed = false;
				this.#validationError = null;
				this.#currentStep = "url";
				this.#renderStep();
				this.#requestRender();
				return;
			}
			this.#goBack();
			return;
		}

		if (
			this.#currentStep === "managedTenant" &&
			!matchesSelectorKey(keyData, "confirm") &&
			!matchesSelectorKey(keyData, "up") &&
			!matchesSelectorKey(keyData, "down")
		) {
			const before = this.#managedSearch.getValue();
			this.#managedSearch.handleInput(keyData);
			if (before !== this.#managedSearch.getValue()) {
				this.#stopManagedRequest();
				this.#managedCursors = [undefined];
				this.#managedPage = undefined;
				this.#managedError = "";
				this.#renderStep();
				this.#managedTimer = setTimeout(() => void this.#loadManagedPage(), 250);
				this.#requestRender();
			}
			return;
		}

		// If we have an input field, let it handle the input
		if (this.#inputField) {
			if (matchesSelectorKey(keyData, "confirm")) {
				this.#saveInputAndProceed();
				return;
			}
			const before = this.#inputField.getValue();
			this.#inputField.handleInput(keyData);
			if (before !== this.#inputField.getValue()) {
				this.#validationError = null;
				this.#protectCredentialPaste();
			}
			return;
		}

		if (this.#currentStep === "validating" && !this.#validationFailed) return;

		// Selector steps - handle Enter
		if (matchesSelectorKey(keyData, "confirm")) {
			this.#selectCurrentOption();
			return;
		}

		// Handle up/down arrows for selectors
		if (matchesSelectorKey(keyData, "up")) {
			this.#moveSelection(-1);
			return;
		}
		if (matchesSelectorKey(keyData, "down")) {
			this.#moveSelection(1);
			return;
		}
	}

	#saveInputAndProceed(): void {
		if (!this.#inputField) return;

		const rawValue = this.#inputField.getValue();
		const value = rawValue.trim();
		delete this.#drafts[this.#currentStep];

		switch (this.#currentStep) {
			case "url": {
				const normalizedUrl = normalizeWizardUrl(rawValue);
				if (!normalizedUrl) {
					const url = normalizeWizardCredential(rawValue, XCSH_API_URL);
					this.#validationError =
						url === null ? "Paste the tenant HTTPS URL or its XCSH_API_URL assignment." : validateWizardUrl(url);
					this.#requestRender();
					return;
				}
				this.#validationError = null;
				this.#state.url = normalizedUrl;
				this.#currentStep = "token";
				break;
			}
			case "token": {
				const normalizedToken = normalizeWizardCredential(rawValue, XCSH_API_TOKEN);
				if (normalizedToken === null) {
					this.#validationError = "Token must be a raw value or XCSH_API_TOKEN assignment";
					this.#requestRender();
					return;
				}
				if (!normalizedToken && !this.#initial) {
					this.#validationError = "API token is required";
					this.#requestRender();
					return;
				}
				this.#validationError = null;
				this.#state.token = normalizedToken || this.#state.token || this.#initial?.apiToken || "";
				this.#currentStep = "validating";
				this.#selectedIndex = 0;
				break;
			}
			case "namespace": {
				this.#state.namespace = value || "default";
				this.#currentStep = "confirm";
				this.#selectedIndex = 0;
				break;
			}
			case "username": {
				const username = normalizeWizardCredential(rawValue, XCSH_USERNAME);
				if (username === null) {
					this.#validationError = "Username must be a raw value or XCSH_USERNAME assignment";
					this.#requestRender();
					return;
				}
				this.#state.username = username;
				this.#currentStep = "password";
				break;
			}
			case "password": {
				const password = normalizeWizardCredential(rawValue, XCSH_CONSOLE_PASSWORD);
				if (password === null) {
					this.#validationError = "Password must be a raw value or XCSH_CONSOLE_PASSWORD assignment";
					this.#requestRender();
					return;
				}
				this.#state.password = password;
				this.#currentStep = "confirm";
				this.#selectedIndex = 0;
				break;
			}
		}

		this.#inputField = null;
		this.#renderStep();
	}

	#selectCurrentOption(): void {
		switch (this.#currentStep) {
			case "validating": {
				if (this.#selectedIndex === 3) {
					this.#showDetails = !this.#showDetails;
					this.#renderStep();
					return;
				}
				this.#showDetails = false;
				this.#validationFailed = false;
				if (this.#selectedIndex === 0) {
					// Retry
					this.#validationError = null;
					this.#validationDetails = null;
					this.#renderStep();
				} else {
					// Keep unrelated draft fields while correcting credentials.
					this.#currentStep = this.#selectedIndex === 2 ? "token" : "url";

					this.#validationError = null;
					this.#validationDetails = null;
					this.#selectedIndex = 0;
					this.#renderStep();
				}
				return;
			}
			case "tenantScope":
				if (this.#selectedIndex === 0) this.#showNamespaces(this.#directNamespaces);
				else this.#openManagedPicker();
				return;
			case "confirmDirect":
				if (this.#selectedIndex === 1) this.#showNamespaces(this.#directNamespaces);
				else this.#editDiscoveryCredentials("token");
				return;
			case "discovering":
			case "managedTenant":
				this.#managedOptions()[this.#selectedIndex]?.select();
				return;
			case "namespace":
				this.#state.namespace = this.#namespaces[this.#selectedIndex];
				this.#currentStep = "confirm";
				this.#selectedIndex = 0;
				this.#renderStep();
				return;
			case "confirm": {
				if (this.#selectedIndex === 0) {
					this.#closed = true;
					this.#onCancelCallback();
				} else if (this.#selectedIndex === 3) {
					this.#currentStep = "username";
					this.#renderStep();
				} else void this.#save(this.#selectedIndex === 1);
				return;
			}
		}
	}

	async #save(activate: boolean): Promise<void> {
		if (this.#saving || this.#closed) return;
		this.#saving = true;
		this.#saveError = "";
		this.#renderStep();
		this.#requestRender();
		const draft = buildWizardContext(this.#state);
		const next: XCSHContext = this.#initial
			? {
					...this.#initial,
					...draft,
					env: { ...this.#initial.env, ...draft.env },
					sensitiveKeys: [...new Set([...(this.#initial.sensitiveKeys ?? []), ...(draft.sensitiveKeys ?? [])])],
				}
			: draft;
		try {
			await this.#onCompleteCallback(next, activate);
			this.#closed = true;
		} catch (error) {
			this.#saveError = error instanceof Error ? error.message : "Save failed; check file permissions and retry";
		} finally {
			this.#saving = false;
			this.#renderStep();
			this.#requestRender();
		}
	}

	#moveSelection(delta: number): void {
		const maxIndex = this.#getMaxIndexForCurrentStep();
		this.#selectedIndex = (this.#selectedIndex + delta + maxIndex + 1) % (maxIndex + 1);
		this.#renderStep();
		this.#requestRender();
	}

	#getMaxIndexForCurrentStep(): number {
		switch (this.#currentStep) {
			case "tenantScope":
			case "confirmDirect":
				return 1;
			case "discovering":
			case "managedTenant":
				return Math.max(0, this.#managedOptions().length - 1);
			case "namespace":
				return Math.max(0, this.#namespaces.length - 1);
			case "validating":
				return 3;
			case "confirm":
				return 3;
			default:
				return 0;
		}
	}

	#goBack(): void {
		if (this.#inputField) this.#drafts[this.#currentStep] = this.#inputField.getValue();
		this.#validationError = null;
		this.#selectedIndex = 0;

		switch (this.#currentStep) {
			case "token":
				this.#currentStep = "url";
				break;
			case "discovering":
			case "tenantScope":
			case "confirmDirect":
				this.#stopManagedRequest();
				this.#currentStep = "token";
				break;
			case "managedTenant":
				this.#stopManagedRequest();
				this.#managedError = "";
				if (this.#firstManagedPage) {
					this.#currentStep = "tenantScope";
					this.#selectedIndex = 1;
				} else {
					this.#currentStep = "token";
				}
				break;
			case "namespace":
				if (this.#firstManagedPage) {
					this.#currentStep = "tenantScope";
					this.#selectedIndex = this.#state.delegatedTenant ? 1 : 0;
				} else if (this.#managedPage && this.#initial?.delegatedTenant) {
					this.#currentStep = "confirmDirect";
				} else {
					this.#currentStep = "token";
				}
				break;
			case "username":
				this.#currentStep = "confirm";
				break;
			case "password":
				this.#currentStep = "username";
				break;
			case "confirm":
				this.#currentStep = "namespace";
				this.#selectedIndex = Math.max(0, this.#namespaces.indexOf(this.#state.namespace));
				break;
		}

		this.#renderStep();
	}
}
