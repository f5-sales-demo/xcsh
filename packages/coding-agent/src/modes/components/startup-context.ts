import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { type Component, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import type { ContextService, ContextStatus, EnvironmentCredentialState } from "../../services/xcsh-context";
import type { namespaceGuidance } from "../controllers/namespace-controller";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";
import { type ContextProfileList, listContextProfiles } from "./context-profile-list";

const LOGIN_COMMAND = "/login";
const MODEL_COMMAND = "/model";
const CONTEXT_COMMAND = "/context";
const PROFILE_COMMAND = "/context activate <selector>";
const WIZARD_COMMAND = "/context wizard";

type StartupHint = { description: string; compact: string; command?: string; blocked?: string };

function renderHint(width: number, { description, compact, command }: StartupHint): string[] {
	const indent = width > Math.max(visibleWidth(compact), command ? visibleWidth(command) : 0) ? " " : "";
	const label = visibleWidth(description) <= width - indent.length ? description : compact;
	const lines = wrapTextWithAnsi(theme.fg("muted", label), width - indent.length).map(line => indent + line);
	if (command) lines.push(indent + theme.fg("contentAccent", command));
	return lines;
}

export type StartupModelState =
	| { state: "ready"; model: { id: string; name?: string }; thinkingLevel?: ThinkingLevel; fastMode: boolean }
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
	constructor(
		private readonly modelState: () => StartupModelState | undefined,
		private context?: StartupContextGuidance,
		private readonly getNamespaceHint?: () => ReturnType<typeof namespaceGuidance>,
	) {}

	invalidate(): void {}

	setContext(context: StartupContextGuidance | undefined): void {
		this.context = context;
	}

	showProfileListInTranscript(): void {
		this.context?.showProfileListInTranscript();
	}

	retireContext(): void {
		this.context?.retire();
	}

	render(width: number): string[] {
		const state = this.modelState();
		if (!state || width < visibleWidth(MODEL_COMMAND)) return [];
		if (state.state !== "ready") return renderHint(width, MODEL_HINTS[state.state]);
		const namespace = this.getNamespaceHint?.();
		if (namespace && width >= visibleWidth("/namespace")) {
			const hint = NAMESPACE_HINTS[namespace];
			return renderHint(
				width,
				visibleWidth(hint.command ?? "") <= width ? hint : { ...hint, command: "/namespace" },
			);
		}
		return this.context?.render(width) ?? [];
	}
}

export class StartupModelBanner implements Component {
	#summary?: { name: string; suffix: string };

	constructor(private readonly modelState: () => StartupModelState | undefined) {}

	invalidate(): void {}

	render(width: number): string[] {
		if (width < visibleWidth(MODEL_COMMAND)) return [];
		if (!this.#summary) {
			const state = this.modelState();
			if (state?.state !== "ready") return [];
			this.#summary = this.#formatModel(state);
		}
		const indent = width > visibleWidth(MODEL_COMMAND) ? " " : "";
		const { name, suffix } = this.#summary;
		let label = theme.fg("text", name);
		if (suffix) label += theme.fg("muted", suffix);
		return wrapTextWithAnsi(label, width - indent.length).map(line => indent + line);
	}

	#formatModel({ model, thinkingLevel, fastMode }: Extract<StartupModelState, { state: "ready" }>) {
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

function actionLines(width: number, command: string, compact: string, ...descriptions: string[]): string[] {
	// Prefer the full command over a decorative inset at its exact width.
	const hint = visibleWidth(command) <= width ? command : CONTEXT_COMMAND;
	const inset = visibleWidth(hint) < width ? 1 : 0;
	const description = descriptions.find(label => visibleWidth(label) <= width - inset) ?? compact;
	return renderHint(width, { description, compact, command: hint });
}

export class StartupContextGuidance implements Component {
	#retired = false;
	#profiles?: ContextProfileList;
	#listInTranscript = false;

	static create(service: ContextService, options: ContextGuidanceOptions): StartupContextGuidance | undefined {
		const status = service.getStatus();
		if (status.activeContextName) return undefined;
		return new StartupContextGuidance(
			() => service.getStatus(),
			status.activationGeneration,
			() => listContextProfiles(service),
			options,
			() => service.getEnvironmentCredentialState(),
		);
	}

	constructor(
		private readonly getStatus: () => ContextStatus,
		private readonly generation: number | undefined,
		private readonly listProfiles: () => ContextProfileList,
		private readonly options: ContextGuidanceOptions,
		private readonly getEnvironment: () => EnvironmentCredentialState = () => "none",
	) {}

	invalidate(): void {}

	showProfileListInTranscript(): void {
		this.#listInTranscript = true;
	}

	retire(): void {
		this.#retired = true;
		this.#profiles = undefined;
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
		const indent = width > visibleWidth(CONTEXT_COMMAND) ? " " : "";
		const notices: string[] = [];
		const notice = (message: string) =>
			notices.push(
				...wrapTextWithAnsi(theme.fg("warning", sanitizeStatusText(message)), width - indent.length).map(
					line => indent + line,
				),
			);
		if (this.options.unavailable) {
			const name = this.options.unavailableProfile;
			const reason = name
				? `Saved profile “${name}” is unavailable.`
				: "The saved profile selection could not be restored.";
			notice(`${reason} Choose a profile to continue with F5 XC.`);
			return [...notices, ...actionLines(width, CONTEXT_COMMAND, "Choose", "Recover F5 XC access")];
		}
		if (environment !== "none" && environment !== "usable") notice(ENVIRONMENT_DIAGNOSTICS[environment]);
		if (this.#retired) return notices;
		if (environment === "usable")
			return actionLines(width, CONTEXT_COMMAND, "Save profile", "Optional: save F5 XC access as a profile");
		this.#profiles ??= this.listProfiles();
		const profiles = this.#profiles;

		const action = profiles.hasReadErrors
			? actionLines(
					width,
					CONTEXT_COMMAND,
					"Inspect",
					profiles.hasProfiles ? "Inspect or choose a saved profile" : "Inspect saved profiles",
				)
			: profiles.hasProfiles
				? actionLines(
						width,
						PROFILE_COMMAND,
						"Choose",
						"Optional: apply or create an F5 XC authentication profile",
						"Apply or create a profile",
					)
				: actionLines(
						width,
						WIZARD_COMMAND,
						width >= visibleWidth(WIZARD_COMMAND) ? "Create" : "Profiles",
						"Optional: create an F5 XC tenant authentication profile",
						"Create an XC auth profile",
						"Create profile",
					);
		const table =
			!this.#listInTranscript && (profiles.hasProfiles || profiles.hasReadErrors) ? profiles.render(width) : [];
		return [...notices, ...(notices.length ? [""] : []), ...action, ...table];
	}
}
