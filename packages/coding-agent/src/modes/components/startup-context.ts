import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import {
	type ContextChoiceListing,
	type ContextService,
	type ContextStatus,
	type ContextTarget,
	profileDirectoryWarnings,
	profileLocation,
} from "../../services/xcsh-context";
import { sessionKeyFromUrl, XCSH_API_TOKEN, XCSH_API_URL } from "../../services/xcsh-env";
import { padToWidth } from "../../tui/utils";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";

const LOGIN_COMMAND = "/login";
const MODEL_COMMAND = "/model";
const CONTEXT_COMMAND = "/context";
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

type SavedRow = { name: string; source: ContextTarget["source"]; tenant: string };

function savedTable(rows: SavedRow[], width: number): string[] {
	const gap = "  ";
	const columnsWidth = width - "Saved in".length - gap.length;
	if (columnsWidth < 8) {
		const count = `${rows.length} saved`;
		const full = `${count} profile${rows.length === 1 ? "" : "s"}`;
		return [visibleWidth(full) <= width ? full : truncateToWidth(count, width)];
	}

	const nameLabel = columnsWidth >= "Saved profile".length ? "Saved profile" : "Profile";
	// Keep the location intact and leave room for a useful slice of both variable columns.
	const fullWidth = columnsWidth - gap.length;
	const withTenant = fullWidth >= nameLabel.length + 12;
	let nameWidth = nameLabel.length;
	let tenantWidth = "Tenant".length;
	for (const row of rows) {
		nameWidth = Math.max(nameWidth, visibleWidth(row.name));
		tenantWidth = Math.max(tenantWidth, visibleWidth(row.tenant));
	}
	if (withTenant) {
		nameWidth = Math.min(nameWidth, Math.max(nameLabel.length, Math.floor(fullWidth / 2), fullWidth - tenantWidth));
		tenantWidth = Math.min(tenantWidth, fullWidth - nameWidth);
	} else {
		nameWidth = Math.min(nameWidth, columnsWidth);
	}
	const format = (name: string, tenant: string, location: string) => {
		const cells = [padToWidth(truncateToWidth(name, nameWidth), nameWidth)];
		if (withTenant) cells.push(padToWidth(truncateToWidth(tenant, tenantWidth), tenantWidth));
		cells.push(location);
		return cells.join(gap);
	};
	return [
		theme.fg("muted", format(nameLabel, "Tenant", "Saved in")),
		...rows.map(row =>
			theme.fg("text", format(sanitizeStatusText(row.name), row.tenant, profileLocation(row.source))),
		),
	];
}

function actionLines(width: number, command: string, compact: string, ...descriptions: string[]): string[] {
	const description = descriptions.find(label => visibleWidth(label) <= width) ?? compact;
	const hint = visibleWidth(command) <= width ? command : CONTEXT_COMMAND;
	return [description, theme.bold(theme.fg("chromeAccent", hint))];
}

export class StartupContextGuidance implements Component {
	readonly #rows: SavedRow[];
	readonly #directoryWarnings: string[];
	readonly #invalid: ContextTarget[];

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
			service.inspectChoices(cwd),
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
		listing: ContextChoiceListing,
		private readonly options: ContextGuidanceOptions,
	) {
		this.#directoryWarnings = profileDirectoryWarnings(listing);
		this.#invalid = listing.choices.filter(choice => choice.error || !choice.context).map(choice => choice.target);
		this.#rows = listing.choices.flatMap(({ target, context, error }) =>
			context && !error ? [{ ...target, tenant: sessionKeyFromUrl(context.apiUrl)?.tenant ?? "—" }] : [],
		);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const status = this.getStatus();
		if (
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
		for (const message of this.#directoryWarnings) notice(message);
		for (const target of this.#invalid)
			notice(`Could not read ${profileLocation(target.source).toLowerCase()} profile “${target.name}”.`);

		const lines: string[] = [];
		if (this.#rows.length) {
			lines.push(...savedTable(this.#rows, available), "");
			const action =
				environment === "complete"
					? actionLines(available, CONTEXT_COMMAND, "Switch", "Switch profiles")
					: actionLines(available, CONTEXT_COMMAND, "Choose", "Choose a saved profile");
			lines.push(...action);
		} else if (this.#invalid.length) {
			lines.push(...actionLines(available, CONTEXT_COMMAND, "Inspect", "Inspect saved profiles"));
		} else if (!this.#directoryWarnings.length && environment !== "complete") {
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
		if (notices.length && lines.length) notices.push("");
		return [...notices, ...lines].map(line => (line ? indent + line : ""));
	}
}
