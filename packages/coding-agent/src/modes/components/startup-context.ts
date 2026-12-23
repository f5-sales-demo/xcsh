import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { type Component, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import type { ContextService, ContextStatus, EnvironmentCredentialState } from "../../services/xcsh-context";
import type { namespaceGuidance } from "../controllers/namespace-controller";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";

const LOGIN_COMMAND = "/login";
const MODEL_COMMAND = "/model";
const CONTEXT_COMMAND = "/context";

type StartupHint = { description: string; compact: string; command?: string; blocked?: string };

function renderHint(width: number, { description, compact, command }: StartupHint): string[] {
	const indent = width > Math.max(visibleWidth(compact), command ? visibleWidth(command) : 0) ? " " : "";
	const label = visibleWidth(description) <= width - indent.length ? description : compact;
	const lines = wrapTextWithAnsi(theme.fg("muted", label), width - indent.length).map(line => indent + line);
	if (command) lines.push(indent + theme.fg("contentAccent", command));
	return lines;
}

export type StartupModelState =
	| {
			state: "ready";
			model: { id: string; name?: string };
			thinkingLevel?: ThinkingLevel;
			fastMode: boolean;
			familyLabel?: string;
	  }
	| { state: "choose" | "discovering" | "connect" };

const MODEL_HINTS: Record<Exclude<StartupModelState["state"], "ready">, StartupHint> = {
	choose: {
		description: "Choose a model",
		compact: "Choose",
		command: MODEL_COMMAND,
		blocked: "Choose a model with /model, then submit again.",
	},
	discovering: {
		description: "Checking for available models…",
		compact: "Wait…",
		blocked: "Checking for available models. Submit again when discovery finishes.",
	},
	connect: {
		description: "Connect a model provider",
		compact: "Log in",
		command: LOGIN_COMMAND,
		blocked: "Connect a model provider with /login, then submit again.",
	},
};

export function modelPromptBlock(state: StartupModelState): string | undefined {
	return state.state === "ready" ? undefined : MODEL_HINTS[state.state].blocked;
}

const NAMESPACE_HINTS: Record<NonNullable<ReturnType<typeof namespaceGuidance>>, StartupHint> = {
	select: { description: "Choose an application namespace", compact: "Choose namespace", command: "/namespace" },
	create: {
		description: "Create an application namespace if your key has permission",
		compact: "Create if permitted",
		command: "/namespace create NAME",
	},
	retry: {
		description: "Namespace inventory unavailable. Open the picker to retry.",
		compact: "Retry namespace inventory",
		command: "/namespace",
	},
};

export class StartupGuidance implements Component {
	#namespaceHint?: StartupHint;
	#namespaceHintFrozen = false;

	constructor(
		private readonly modelState: () => StartupModelState | undefined,
		private context?: StartupContextGuidance,
		private readonly getNamespaceHint?: () => ReturnType<typeof namespaceGuidance>,
	) {}

	invalidate(): void {}

	setContext(context: StartupContextGuidance | undefined): void {
		this.context = context;
	}

	retireContext(): void {
		this.context?.retire();
	}

	finishStartup(): void {
		this.retireContext();
		this.#namespaceHintFrozen = true;
	}

	render(width: number): string[] {
		if (this.#namespaceHintFrozen && this.#namespaceHint)
			return this.#renderNamespaceHint(width, this.#namespaceHint);
		const state = this.modelState();
		if (!state || width < visibleWidth(MODEL_COMMAND)) return [];
		if (!this.#namespaceHintFrozen) {
			const namespace = state.state === "ready" ? this.getNamespaceHint?.() : undefined;
			this.#namespaceHint =
				namespace && width >= visibleWidth("/namespace") ? NAMESPACE_HINTS[namespace] : undefined;
		}
		if (state.state !== "ready") return renderHint(width, MODEL_HINTS[state.state]);
		if (this.#namespaceHint) return this.#renderNamespaceHint(width, this.#namespaceHint);
		return this.context?.render(width) ?? [];
	}

	#renderNamespaceHint(width: number, hint: StartupHint): string[] {
		if (width < visibleWidth("/namespace")) return [];
		return renderHint(width, visibleWidth(hint.command ?? "") <= width ? hint : { ...hint, command: "/namespace" });
	}
}

export class StartupModelBanner implements Component {
	constructor(private readonly modelState: () => StartupModelState | undefined) {}

	invalidate(): void {}

	render(width: number): string[] {
		if (width < visibleWidth(MODEL_COMMAND)) return [];
		const state = this.modelState();
		if (state?.state !== "ready") return [];
		const indent = width > visibleWidth(MODEL_COMMAND) ? " " : "";
		const { name, suffix } = this.#formatModel(state);
		let label = theme.fg("text", name);
		if (suffix) label += theme.fg("muted", suffix);
		return wrapTextWithAnsi(label, width - indent.length).map(line => indent + line);
	}

	#formatModel({ model, thinkingLevel, fastMode, familyLabel }: Extract<StartupModelState, { state: "ready" }>) {
		if (familyLabel) return { name: sanitizeStatusText(familyLabel), suffix: "" };
		const name = sanitizeStatusText(model.name ?? "") || sanitizeStatusText(model.id);
		const displayName = name.replace(
			/^gpt-(\d+(?:\.\d+)?)[ -](astra|luna|sol|terra)$/i,
			(_, version: string, tier: string) =>
				`GPT-${version}-${tier.charAt(0).toUpperCase()}${tier.slice(1).toLowerCase()}`,
		);
		const reasoning = thinkingLevel && thinkingLevel !== ThinkingLevel.Off && thinkingLevel !== ThinkingLevel.Inherit;
		const suffix = (reasoning ? ` ${thinkingLevel}` : "") + (fastMode ? " fast" : "");
		return { name: displayName, suffix };
	}
}

type ContextGuidanceOptions = {
	unavailable?: boolean;
	unavailableProfile?: string;
};

const ENVIRONMENT_DIAGNOSTICS: Record<Exclude<EnvironmentCredentialState, "none" | "usable">, string> = {
	"url-only": "Set XCSH_API_TOKEN to use the configured tenant URL.",
	"token-only": "Set XCSH_API_URL to use the configured token.",
	"invalid-url": "Set XCSH_API_URL to a valid tenant API URL.",
	"invalid-token": "Set XCSH_API_TOKEN to a valid API token.",
	rejected: "The tenant rejected XCSH_API_TOKEN. Check the token and its permissions for XCSH_API_URL.",
};

export class StartupContextGuidance implements Component {
	#retired = false;

	static create(service: ContextService, options: ContextGuidanceOptions): StartupContextGuidance | undefined {
		const status = service.getStatus();
		if (status.activeContextName) return undefined;
		return new StartupContextGuidance(
			() => service.getStatus(),
			status.activationGeneration,
			options,
			() => service.getEnvironmentCredentialState(),
		);
	}

	constructor(
		private readonly getStatus: () => ContextStatus,
		private readonly generation: number | undefined,
		private readonly options: ContextGuidanceOptions,
		private readonly getEnvironment: () => EnvironmentCredentialState = () => "none",
	) {}

	invalidate(): void {}

	retire(): void {
		this.#retired = true;
	}

	render(width: number): string[] {
		const status = this.getStatus();
		if (
			status.activeContextName ||
			status.activationGeneration !== this.generation ||
			width < visibleWidth(CONTEXT_COMMAND)
		)
			return [];

		const environment = this.getEnvironment();
		const name = this.options.unavailableProfile;
		const diagnostic = this.options.unavailable
			? name
				? `Saved profile “${sanitizeStatusText(name)}” is unavailable. Choose another profile.`
				: "Could not restore the saved selection. Choose a profile."
			: environment === "none" || environment === "usable"
				? undefined
				: ENVIRONMENT_DIAGNOSTICS[environment];
		if (this.#retired && !diagnostic) return [];

		const indent = width > visibleWidth(CONTEXT_COMMAND) ? " " : "";
		const shortcut = `${theme.fg("muted", "Optional F5 XC setup ·")} ${theme.fg("contentAccent", CONTEXT_COMMAND)}`;
		return [...(diagnostic ? [theme.fg("warning", diagnostic)] : []), shortcut].flatMap(line =>
			wrapTextWithAnsi(line, width - indent.length).map(row => indent + row),
		);
	}
}
