import { Container, Input, Spacer, Text } from "@f5-sales-demo/pi-tui";
import { newContextId, SAVED_CONNECTION_VERSION } from "@f5-sales-demo/pi-utils";
import { normalizeXcshCredentialInput } from "@f5-sales-demo/pi-utils/xcsh-auth";
import { canRetainConnectionToken, verifyConnectionCredentials } from "../../services/context-operations";
import { savedContextOrigin } from "../../services/saved-context-schema";
import {
	ContextError,
	type ContextTarget,
	contextSelector,
	DuplicateContextError,
	type TokenValidationResult,
	type XCSHContext,
} from "../../services/xcsh-context";
import { XCSH_API_TOKEN, XCSH_API_URL, type XCSH_CONSOLE_PASSWORD, type XCSH_USERNAME } from "../../services/xcsh-env";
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
	selectorNavigationHint,
	selectorProse,
	selectorRow,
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
	return savedContextOrigin(normalized) ?? null;
}

export function validateWizardUrl(url: string): string | null {
	if (!url.trim()) return "URL is required";
	return savedContextOrigin(url) ? null : "Enter a valid HTTPS endpoint without embedded credentials.";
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

type WizardStep = "url" | "token" | "validating" | "saving";

interface WizardState {
	url: string;
	token: string;
	name: string;
	delegatedAccess?: true;
}

export function buildWizardContext(state: WizardState): XCSHContext {
	return {
		name: state.name,
		apiUrl: state.url,
		apiToken: state.token,
		kind: "connection",
		delegatedAccess: state.delegatedAccess,
		defaultNamespace: "default",
		version: SAVED_CONNECTION_VERSION,
	};
}

export class ContextAddWizard extends Container {
	#currentStep: WizardStep = "url";
	#state: WizardState = { url: "", token: "", name: newContextId() };
	#contentContainer: Container;
	#inputField: Input | null = null;
	#selectedIndex = 0;
	#validationError: string | null = null;
	#validationFailed = false;
	#validation?: AbortController;
	#validationDetails: string | null = null;
	#showDetails = false;
	#pageOffset = 0;
	#pageCapacity = 1;
	#bodyLength = 0;
	#manualPaging = false;
	#onCompleteCallback: (context: XCSHContext, activate: boolean) => void | Promise<void>;
	#saving = false;
	#saveError = "";
	#closed = false;
	#initial?: XCSHContext;
	#activate: boolean;
	#deferDiscovery: boolean;
	#scope = "Saved profile";
	#duplicates?: DuplicateContextError["profiles"];
	#onExisting?: (target: ContextTarget) => void;
	#onCancelCallback: () => void;
	#onRenderCallback: () => void;
	#focused = false;

	get focused(): boolean {
		return this.#focused;
	}

	set focused(focused: boolean) {
		this.#focused = focused;
		if (this.#inputField) this.#inputField.focused = focused;
	}

	constructor(
		onComplete: (context: XCSHContext, activate: boolean) => void | Promise<void>,
		onCancel: () => void,
		onRender: () => void,
		options?: {
			initial?: XCSHContext;
			scope?: string;
			activate?: boolean;
			deferDiscovery?: boolean;
			onExisting?: (target: ContextTarget) => void;
		},
	) {
		super();
		this.#onCompleteCallback = onComplete;
		this.#onCancelCallback = onCancel;
		this.#onRenderCallback = onRender;
		this.#initial = options?.initial;
		this.#onExisting = options?.onExisting;
		this.#activate = options?.activate ?? !this.#initial;
		this.#deferDiscovery = options?.deferDiscovery === true;
		this.#scope = options?.scope ?? this.#scope;
		if (this.#initial)
			this.#state = {
				url: this.#initial.apiUrl,
				token: this.#initial.apiToken,
				name: this.#initial.name,
				delegatedAccess: this.#initial.delegatedAccess,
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
		const recovering = this.#currentStep === "validating" && this.#validationFailed;
		const recoveries = recovering && !this.#duplicates ? this.#recoveryLabels() : [];
		const actions: SelectorFrameLine[] = recoveries.map((label, index) =>
			selectorRow([label], [inner - 2], index === this.#selectedIndex),
		);
		this.#pageCapacity = Math.max(1, rows - 10 - actions.length);
		this.#bodyLength = body.length;
		if (!this.#manualPaging && selected >= 0)
			this.#pageOffset = Math.max(0, Math.min(selected, body.length - this.#pageCapacity));
		this.#pageOffset = Math.max(0, Math.min(this.#pageOffset, Math.max(0, body.length - this.#pageCapacity)));
		const visibleBody = body.slice(this.#pageOffset, this.#pageOffset + this.#pageCapacity);
		const footer = this.#saving ? [] : [selectorCancelHint("cancel setup")];
		if (this.#inputField) {
			const action = this.#currentStep === "url" ? "continue" : this.#activate ? "connect" : "save";
			actions.push(selectorProse(`${selectorKeys("confirm")}: ${action}`));
		} else if (this.#saveError) {
			actions.push(selectorProse(`${selectorKeys("confirm")}: retry`));
		} else if (recovering) {
			footer.unshift(selectorNavigationHint());
		}
		if (!this.#saving && body.length > this.#pageCapacity)
			footer.push(`${selectorKeys("pageUp")}/${selectorKeys("pageDown")}: wizard details`);
		return selectorFrame(
			width,
			rows,
			this.#initial ? "Edit profile" : "Create profile",
			this.#scope,
			[],
			visibleBody,
			[this.#saveError || (this.#inputField ? (this.#validationError ?? "") : "")],
			footer,
			{
				selectedBodyIndex: selected >= 0 ? selected - this.#pageOffset : undefined,
				bodyHeading: recovering && this.#duplicates ? "Recovery" : undefined,
				detailHeading: "Details",
				actions,
			},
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
			case "saving":
				if (this.#saving) this.#contentContainer.addChild(new Text("Saving profile…", 0, 0));
				break;
		}
	}

	#renderField(label: string, value: string, hint?: string, masked = false): void {
		this.#contentContainer.addChild(new Text(theme.fg("contentAccent", label)));
		if (hint) this.#contentContainer.addChild(new Text(hint, 0, 0));
		this.#inputField = new Input();
		this.#inputField.focused = this.#focused;
		this.#inputField.setMasked(masked);
		prefill(this.#inputField, value);
		this.#protectCredentialPaste();
		this.#contentContainer.addChild(this.#inputField);
	}

	#protectCredentialPaste(): void {
		if (this.#inputField && this.#currentStep === "url") {
			const value = this.#inputField.getValue();
			this.#inputField.setMasked(/(?:XCSH_(?:API_TOKEN|CONSOLE_PASSWORD)\s*=|:\/\/[^/\s]*@)/i.test(value));
		}
	}

	#renderUrlStep(): void {
		this.#renderField("Operating tenant API URL", this.#state.url);
	}

	#canKeepSavedToken(): boolean {
		return !!this.#initial && canRetainConnectionToken(this.#initial.apiUrl, this.#state.url);
	}

	#renderTokenStep(): void {
		this.#renderField(
			"API token",
			this.#initial && this.#state.token === this.#initial.apiToken ? "" : this.#state.token,
			this.#canKeepSavedToken() ? "Leave blank to keep the saved token." : undefined,
			true,
		);
	}

	#recoveryLabels(): string[] {
		return this.#duplicates
			? [...this.#duplicates.map(profile => `Open ${contextSelector(profile)}`), "Return to draft"]
			: ["Retry", "Edit URL", "Edit token", this.#showDetails ? "Hide details" : "Show details"];
	}

	#renderValidatingStep(): void {
		if (this.#validationFailed) {
			this.#contentContainer.addChild(
				new Text(theme.fg("error", `✗ ${this.#validationError ?? "Validation failed"}`), 0, 0),
			);
			this.#contentContainer.addChild(new Spacer(1));
			if (this.#showDetails && this.#validationDetails)
				this.#contentContainer.addChild(new Text(this.#validationDetails, 0, 0));
			if (this.#duplicates) {
				for (const [index, label] of this.#recoveryLabels().entries()) {
					const prefix = index === this.#selectedIndex ? `${theme.nav.cursor} ` : "  ";
					this.#contentContainer.addChild(new Text(prefix + label, 0, 0));
				}
			}
			return;
		}
		this.#contentContainer.addChild(
			new Text(
				theme.fg(
					"contentAccent",
					this.#deferDiscovery ? "Checking credentials" : "Checking credentials and delegated access",
				),
			),
		);
		this.#contentContainer.addChild(new Spacer(1));

		if (!this.#validation) void this.#runValidation();
	}

	async #runValidation(): Promise<void> {
		if (this.#validation || this.#closed) return;
		const validation = new AbortController();
		this.#validation = validation;
		try {
			const { ContextService } = await import("../../services/xcsh-context");
			const service = await ContextService.getOrInit();
			const { url, token } = this.#state;
			if (this.#closed) return;
			if (this.#initial && url !== this.#initial.apiUrl && token === this.#initial.apiToken)
				throw new ContextError("Provide a new API token when changing the tenant endpoint.");
			const duplicate = service.checkConnectionCredentials(url, token, this.#initial?.name);
			if (duplicate.length) throw new DuplicateContextError(duplicate);
			const { validation: result, delegatedAccess } = await verifyConnectionCredentials(
				url,
				token,
				validation.signal,
				{ deferDiscovery: this.#deferDiscovery },
			);
			if (this.#closed) return;
			if (result.status === "connected") {
				this.#state.delegatedAccess =
					this.#deferDiscovery && this.#initial?.apiUrl === url ? this.#initial.delegatedAccess : delegatedAccess;
				await this.#save();
				return;
			}
			this.#validationFailed = true;
			this.#selectedIndex = 0;
			this.#validationError = validationFailureMessage(result.failureReason);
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
			if (this.#closed) return;
			this.#validationFailed = true;
			this.#selectedIndex = 0;
			this.#duplicates =
				!this.#initial && this.#onExisting && error instanceof DuplicateContextError ? error.profiles : undefined;
			this.#validationError = error instanceof Error ? error.message : "Validation request failed";
			this.#validationDetails = `Endpoint: ${this.#state.url}/api/web/namespaces`;
			this.#renderStep();
			this.#requestRender();
		} finally {
			this.#validation = undefined;
		}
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

		if (matchesSelectorKey(keyData, "cancel")) {
			this.#closed = true;
			this.#validation?.abort();
			this.#onCancelCallback();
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
				if (normalizedUrl !== this.#state.url) this.#state.token = "";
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
				const token = normalizedToken || (this.#canKeepSavedToken() ? this.#initial?.apiToken : undefined);
				if (!token) {
					this.#validationError = "API token is required";
					this.#requestRender();
					return;
				}
				this.#validationError = null;
				this.#state.token = token;
				this.#currentStep = "validating";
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
				if (this.#duplicates) {
					const selected = this.#duplicates[this.#selectedIndex];
					this.#duplicates = undefined;
					if (selected) {
						this.#closed = true;
						this.#onExisting?.({ name: selected.name });
					} else {
						this.#validationFailed = false;
						this.#validationError = null;
						this.#currentStep = "token";
						this.#renderStep();
						this.#requestRender();
					}
					return;
				}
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
			case "saving":
				void this.#save();
				return;
		}
	}

	async #save(): Promise<void> {
		if (this.#saving || this.#closed) return;
		this.#currentStep = "saving";
		this.#saving = true;
		this.#saveError = "";
		this.#renderStep();
		this.#requestRender();
		const next = { ...this.#initial, ...buildWizardContext(this.#state) };
		try {
			await this.#onCompleteCallback(next, this.#activate);
			this.#closed = true;
		} catch (error) {
			if (error instanceof DuplicateContextError) {
				this.#currentStep = "validating";
				this.#validationFailed = true;
				this.#selectedIndex = 0;
				this.#validationError = error.message;
				this.#duplicates = !this.#initial && this.#onExisting ? error.profiles : undefined;
			} else {
				this.#saveError =
					error instanceof ContextError ? error.message : "Save failed; check file permissions and retry";
			}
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
		return this.#currentStep === "validating" ? (this.#duplicates?.length ?? 3) : 0;
	}
}
