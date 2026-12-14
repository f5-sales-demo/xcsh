import { type Component, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import type { ContextService, ContextStatus, EnvironmentCredentialState } from "../../services/xcsh-context";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";
import { type ContextProfileList, listContextProfiles } from "./context-profile-list";

const LOGIN_COMMAND = "/login";
const MODEL_COMMAND = "/model";
const CONTEXT_COMMAND = "/context";
const PROFILE_COMMAND = "/context <context-name>";
const WIZARD_COMMAND = "/context wizard";

type StartupHint = { description: string; compact: string; command?: string };

function renderHint(width: number, { description, compact, command }: StartupHint): string[] {
	const indent = width > Math.max(visibleWidth(compact), command ? visibleWidth(command) : 0) ? " " : "";
	const label = visibleWidth(description) <= width - indent.length ? description : compact;
	const lines = wrapTextWithAnsi(theme.fg("muted", label), width - indent.length).map(line => indent + line);
	if (command) lines.push(indent + theme.fg("contentAccent", command));
	return lines;
}

export type StartupModelState =
	| { state: "ready"; model: { provider: string; id: string } }
	| { state: "choose" | "discovering" | "connect" };

const MODEL_HINTS: Record<Exclude<StartupModelState["state"], "ready">, StartupHint> = {
	choose: { description: "Choose a model", compact: "Choose", command: MODEL_COMMAND },
	discovering: { description: "Checking for available models…", compact: "Wait…" },
	connect: { description: "Connect a model provider", compact: "Log in", command: LOGIN_COMMAND },
};

export class StartupGuidance implements Component {
	constructor(
		private readonly modelState: () => StartupModelState | undefined,
		private context?: StartupContextGuidance,
	) {}

	invalidate(): void {}

	setContext(context: StartupContextGuidance | undefined): void {
		this.context = context;
	}

	retireContext(): void {
		this.context?.retire();
	}

	render(width: number): string[] {
		const model = this.modelState();
		if (!model || width < visibleWidth(MODEL_COMMAND)) return [];
		if (model.state !== "ready") return renderHint(width, MODEL_HINTS[model.state]);
		const indent = width > visibleWidth(MODEL_COMMAND) ? " " : "";
		const identity = sanitizeStatusText(`${model.model.provider}/${model.model.id}`);
		const label = theme.fg("muted", "Active model · ") + theme.fg("text", identity);
		const lines = wrapTextWithAnsi(label, width - indent.length).map(line => indent + line);
		lines.push(...renderHint(width, { description: "Change model", compact: "Change", command: MODEL_COMMAND }));
		const context = this.context?.render(width) ?? [];
		return context.length ? [...lines, "", ...context] : lines;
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

	static create(
		service: ContextService,
		cwd: string,
		options: ContextGuidanceOptions,
	): StartupContextGuidance | undefined {
		const status = service.getStatus();
		if (status.activeContextName) return undefined;
		return new StartupContextGuidance(
			() => service.getStatus(),
			status.activationGeneration,
			() => listContextProfiles(service, cwd),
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
		if (environment === "usable") return [];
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
			notice(
				name ? `Saved profile “${name}” is unavailable.` : "The saved profile selection could not be restored.",
			);
		}
		if (environment !== "none") notice(ENVIRONMENT_DIAGNOSTICS[environment]);
		if (this.#retired) return notices;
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
						"Apply or create a new authentication profile",
						"Apply or create a profile",
					)
				: actionLines(
						width,
						WIZARD_COMMAND,
						width >= visibleWidth(WIZARD_COMMAND) ? "Create" : "Profiles",
						"Create an XC tenant authentication profile",
						"Create an XC auth profile",
						"Create profile",
					);
		const table = profiles.hasProfiles || profiles.hasReadErrors ? profiles.render(width) : [];
		return [...notices, ...(notices.length ? [""] : []), ...action, ...table];
	}
}
