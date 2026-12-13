import { type Component, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import type { ContextService, ContextStatus } from "../../services/xcsh-context";
import { XCSH_API_TOKEN, XCSH_API_URL } from "../../services/xcsh-env";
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
	const lines = [indent + theme.fg("muted", label)];
	if (command) lines.push(indent + theme.fg("contentAccent", command));
	return lines;
}

export type StartupModelState = "ready" | "choose" | "discovering" | "connect";

const MODEL_HINTS: Record<Exclude<StartupModelState, "ready">, StartupHint> = {
	choose: { description: "Choose a model", compact: "Choose", command: MODEL_COMMAND },
	discovering: { description: "Checking for available models…", compact: "Wait…" },
	connect: { description: "Connect a model provider", compact: "Log in", command: LOGIN_COMMAND },
};

export class StartupGuidance implements Component {
	constructor(
		private readonly modelState: () => StartupModelState | undefined,
		private readonly context?: StartupContextGuidance,
	) {}

	invalidate(): void {}

	retireContext(): void {
		this.context?.retire();
	}

	render(width: number): string[] {
		const state = this.modelState();
		if (state === "ready") return this.context?.render(width) ?? [];
		if (!state || width < visibleWidth(MODEL_COMMAND)) return [];
		return renderHint(width, MODEL_HINTS[state]);
	}
}

type ContextGuidanceOptions = {
	unavailable?: boolean;
	unavailableProfile?: string;
	environment?: "complete" | "url-only" | "token-only";
};

function actionLines(width: number, command: string, compact: string, ...descriptions: string[]): string[] {
	const description = descriptions.find(label => visibleWidth(label) <= width) ?? compact;
	const hint = visibleWidth(command) <= width ? command : CONTEXT_COMMAND;
	return [description, theme.bold(theme.fg("chromeAccent", hint))];
}

export class StartupContextGuidance implements Component {
	#retired = false;

	static create(
		service: ContextService,
		cwd: string,
		options: { kind?: "fresh" | "restore"; unavailable?: boolean; unavailableProfile?: string },
	): StartupContextGuidance | undefined {
		const status = service.getStatus();
		if (status.activeContextName || !options.kind || (options.kind === "restore" && !options.unavailable))
			return undefined;
		const hasUrl = Boolean(process.env[XCSH_API_URL]);
		const hasToken = Boolean(process.env[XCSH_API_TOKEN]);
		const environment = hasUrl && hasToken ? "complete" : hasUrl ? "url-only" : hasToken ? "token-only" : undefined;
		return new StartupContextGuidance(
			() => service.getStatus(),
			status.activationGeneration,
			listContextProfiles(service, cwd),
			{
				unavailable: options.unavailable,
				unavailableProfile: options.unavailableProfile,
				environment,
			},
		);
	}

	constructor(
		private readonly getStatus: () => ContextStatus,
		private readonly generation: number | undefined,
		private readonly profiles: ContextProfileList,
		private readonly options: ContextGuidanceOptions,
	) {}

	invalidate(): void {}

	retire(): void {
		this.#retired = true;
	}

	render(width: number): string[] {
		const status = this.getStatus();
		if (
			this.#retired ||
			status.activeContextName ||
			status.activationGeneration !== this.generation ||
			width < visibleWidth(CONTEXT_COMMAND)
		)
			return [];

		const indent = width === visibleWidth(CONTEXT_COMMAND) || width === visibleWidth(WIZARD_COMMAND) ? "" : " ";
		const available = width - indent.length;
		const environment = this.options.environment;
		const notices: string[] = [];
		const notice = (message: string) =>
			notices.push(...wrapTextWithAnsi(theme.fg("warning", sanitizeStatusText(message)), available));
		if (this.options.unavailable) {
			const name = this.options.unavailableProfile;
			notice(
				name ? `Saved profile “${name}” is unavailable.` : "The saved profile selection could not be restored.",
			);
		}
		if (environment === "url-only") notice("Set XCSH_API_TOKEN to use the configured tenant URL.");
		if (environment === "token-only") notice("Set XCSH_API_URL to use the configured token.");
		if (environment === "complete") notices.push(...wrapTextWithAnsi("Using environment credentials", available));
		const inset = (lines: string[]) => lines.map(line => (line ? indent + line : ""));
		if (this.profiles.hasProfiles) {
			const hint = actionLines(
				available,
				PROFILE_COMMAND,
				"Choose",
				"Apply or create a new authentication profile",
				"Apply or create a profile",
			);
			return [...inset([...notices, ...(notices.length ? [""] : []), ...hint]), ...this.profiles.render(width)];
		}

		const lines: string[] = [];
		if (this.profiles.hasInvalidProfiles) {
			lines.push(...actionLines(available, CONTEXT_COMMAND, "Inspect", "Inspect saved profiles"));
		} else if (!this.profiles.hasReadErrors && environment !== "complete") {
			lines.push(
				...actionLines(
					available,
					available >= visibleWidth(WIZARD_COMMAND) ? WIZARD_COMMAND : CONTEXT_COMMAND,
					available >= visibleWidth(WIZARD_COMMAND) ? "Create" : "Profiles",
					"Create an XC tenant authentication profile",
					"Create an XC auth profile",
					"Create profile",
				),
			);
		}
		const diagnostics = [...inset(notices), ...(this.profiles.hasReadErrors ? this.profiles.render(width) : [])];
		return [...diagnostics, ...(diagnostics.length && lines.length ? [""] : []), ...inset(lines)];
	}
}
