import { type Component, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import {
	type ContextChoiceListing,
	type ContextService,
	type ContextStatus,
	type ContextTarget,
	contextDirectoryLabel,
	type TokenValidationResult,
} from "../../services/xcsh-context";
import { XCSH_API_TOKEN, XCSH_API_URL } from "../../services/xcsh-env";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";

const LOGIN_COMMAND = "/login";
const MODEL_COMMAND = "/model";
const CONTEXT_COMMAND = "/context";
const WIZARD_COMMAND = "/context wizard";

type StartupHint = { description: string; command?: string };

function renderHint(width: number, { description, command }: StartupHint): string[] {
	const indent = width > (command ? visibleWidth(command) : 1) ? " " : "";
	const lines = [`${indent}${theme.fg("muted", truncateToWidth(description, width - indent.length))}`];
	if (command) lines.push(`${indent}${theme.fg("contentAccent", command)}`);
	return lines;
}

export type StartupModelState = "ready" | "choose" | "discovering" | "connect";

const MODEL_HINTS: Record<Exclude<StartupModelState, "ready">, StartupHint> = {
	choose: { description: "Choose a model to use AI features", command: MODEL_COMMAND },
	discovering: { description: "Checking for available models…" },
	connect: { description: "Connect a model provider to use AI features", command: LOGIN_COMMAND },
};

export class StartupGuidance implements Component {
	constructor(
		private readonly modelState: () => StartupModelState | undefined,
		private readonly context?: StartupContextGuidance,
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		const state = this.modelState();
		if (state === "ready") return this.context?.render(width) ?? [];
		if (!state || width < visibleWidth(MODEL_COMMAND)) return [];
		return renderHint(width, MODEL_HINTS[state]);
	}
}

type ContextGuidanceOptions = {
	unavailable?: boolean;
	environment?: "complete" | "partial";
	validation?: Promise<TokenValidationResult>;
};

export class StartupContextGuidance implements Component {
	#validationPending: boolean;
	#validationResult?: TokenValidationResult;

	static create(
		service: ContextService,
		cwd: string,
		options: Pick<ContextGuidanceOptions, "unavailable" | "validation"> & { kind?: "fresh" | "restore" },
	): StartupContextGuidance | undefined {
		const status = service.getStatus();
		if (!options.kind || (options.kind === "restore" && !status.activeContextName && !options.unavailable))
			return undefined;
		const hasUrl = Boolean(process.env[XCSH_API_URL]);
		const hasToken = Boolean(process.env[XCSH_API_TOKEN]);
		const environment = hasUrl && hasToken ? "complete" : hasUrl || hasToken ? "partial" : undefined;
		return new StartupContextGuidance(
			() => service.getStatus(),
			status.activationGeneration,
			service.inspectChoices(cwd),
			{
				...options,
				environment,
			},
		);
	}

	constructor(
		private readonly getStatus: () => ContextStatus,
		private readonly generation: number | undefined,
		private readonly listing: ContextChoiceListing,
		private readonly options: ContextGuidanceOptions,
	) {
		this.#validationPending = options.validation !== undefined;
		void options.validation?.then(result => {
			this.#validationResult = result;
			this.#validationPending = false;
		});
	}

	invalidate(): void {}

	render(width: number): string[] {
		const status = this.getStatus();
		if (status.activationGeneration !== this.generation || width < visibleWidth(CONTEXT_COMMAND)) return [];
		const hint = this.#guidance(status);
		if (hint.command === WIZARD_COMMAND && width < visibleWidth(WIZARD_COMMAND)) hint.command = CONTEXT_COMMAND;
		return renderHint(width, hint);
	}

	#connectionLabel(status: ContextStatus): string {
		if (this.#validationPending) return "checking";
		const authStatus =
			status.authCheckedAt === undefined ? (this.#validationResult?.status ?? status.authStatus) : status.authStatus;
		switch (authStatus) {
			case "connected":
				return "connected";
			case "unknown":
				return status.authCheckedAt === undefined ? "not checked" : "validation failed";
			case "auth_error":
				return "credentials rejected";
			case "offline":
				return "validation failed";
		}
	}

	#guidance(status: ContextStatus): StartupHint {
		const activeName = status.activeContextName;
		const activeSource = status.activeContextSource ?? "global";
		const choices = this.listing.choices
			.filter(choice => choice.context && !choice.error)
			.map(choice => choice.target);
		const nameCounts = new Map<string, number>();
		for (const { name } of choices) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
		const label = ({ name, source }: ContextTarget) => {
			const text = sanitizeStatusText(name);
			return (nameCounts.get(name) ?? 0) > 1 ? `${text} (${source})` : text;
		};
		const alternatives = choices
			.filter(({ name, source }) => name !== activeName || source !== activeSource)
			.map(label)
			.join(", ");

		const parts: string[] = [];
		const environment = this.options.environment;
		if (activeName) {
			parts.push(`${label({ name: activeName, source: activeSource })} selected (${this.#connectionLabel(status)})`);
		} else {
			if (this.options.unavailable) parts.push("Saved selection unavailable");
			if (environment) {
				parts.push(`F5 XC environment credentials ${environment === "complete" ? "configured" : "incomplete"}`);
			}
		}

		let command: string | undefined;
		if (this.listing.unreadable.length > 0) {
			parts.unshift(`Cannot read ${contextDirectoryLabel(this.listing.unreadable)}`, "Check directory access");
		} else if (alternatives) {
			const action =
				activeName || environment === "complete"
					? "Switch to"
					: parts.length > 0
						? "Choose"
						: "For F5 XC, choose a saved context ·";
			parts.push(`${action} ${alternatives}`);
			command = CONTEXT_COMMAND;
		} else if (activeName) {
			command = CONTEXT_COMMAND;
		} else if (environment !== "complete") {
			parts.push(parts.length > 0 ? "Set up an API token" : "For F5 XC, set up an API token");
			command = WIZARD_COMMAND;
		}
		return { description: parts.join(" · "), command };
	}
}
