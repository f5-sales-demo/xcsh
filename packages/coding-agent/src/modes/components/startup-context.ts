import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import {
	type ContextChoiceListing,
	type ContextService,
	type ContextStatus,
	type ContextTarget,
	contextDirectoryLabel,
} from "../../services/xcsh-context";
import { sessionKeyFromUrl, XCSH_API_TOKEN, XCSH_API_URL } from "../../services/xcsh-env";
import { padToWidth } from "../../tui/utils";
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
};

type SavedRow = { name: string; source: ContextTarget["source"]; tenant: string };

function locationLabel(source: ContextTarget["source"]): string {
	return source === "local" ? "Project" : "Global";
}

function savedTable(rows: SavedRow[], width: number): string[] {
	const gap = "  ";
	const columnsWidth = width - "Saved in".length - gap.length;
	if (columnsWidth < 8) {
		const count = `${rows.length} saved`;
		const full = `${count} context${rows.length === 1 ? "" : "s"}`;
		return [visibleWidth(full) <= width ? full : truncateToWidth(count, width)];
	}

	const nameLabel = columnsWidth >= "Saved context".length ? "Saved context" : "Context";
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
		...rows.map(row => theme.fg("text", format(sanitizeStatusText(row.name), row.tenant, locationLabel(row.source)))),
	];
}

function actionLine(width: number, command: string, explanation: string, short: string): string {
	const hint = visibleWidth(command) > width ? CONTEXT_COMMAND : command;
	const action = theme.bold(theme.fg("chromeAccent", hint));
	for (const suffix of [explanation, short, ""]) {
		if (visibleWidth(`Type ${hint}${suffix}`) <= width) return `Type ${action}${suffix}`;
	}
	return action;
}

export class StartupContextGuidance implements Component {
	readonly #rows: SavedRow[];
	readonly #unreadable: ContextChoiceListing["unreadable"];

	static create(
		service: ContextService,
		cwd: string,
		options: { kind?: "fresh" | "restore"; unavailable?: boolean },
	): StartupContextGuidance | undefined {
		const status = service.getStatus();
		if (status.activeContextName || !options.kind || (options.kind === "restore" && !options.unavailable))
			return undefined;
		const hasUrl = Boolean(process.env[XCSH_API_URL]);
		const hasToken = Boolean(process.env[XCSH_API_TOKEN]);
		const environment = hasUrl && hasToken ? "complete" : hasUrl || hasToken ? "partial" : undefined;
		return new StartupContextGuidance(
			() => service.getStatus(),
			status.activationGeneration,
			service.inspectChoices(cwd),
			{
				unavailable: options.unavailable,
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
		this.#unreadable = listing.unreadable;
		this.#rows = listing.choices.flatMap(({ target, context, error }) =>
			context && !error ? [{ ...target, tenant: sessionKeyFromUrl(context.apiUrl)?.tenant ?? "Unknown" }] : [],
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
		if (this.options.unavailable)
			notices.push(...wrapTextWithAnsi(theme.fg("warning", "Saved selection unavailable"), available));
		if (environment) {
			const complete = environment === "complete";
			const message = `F5 XC environment credentials ${complete ? "configured" : "incomplete"}`;
			notices.push(...wrapTextWithAnsi(complete ? message : theme.fg("warning", message), available));
		}

		const lines: string[] = [];
		if (this.#unreadable.length) {
			const location =
				this.#unreadable.length > 1 ? "project and global contexts" : contextDirectoryLabel(this.#unreadable);
			lines.push(
				...wrapTextWithAnsi(theme.fg("error", `Cannot read ${location}`), available),
				...wrapTextWithAnsi("Check directory access.", available),
			);
		} else if (this.#rows.length) {
			lines.push(...savedTable(this.#rows, available), "");
			lines.push(
				environment === "complete"
					? actionLine(available, CONTEXT_COMMAND, " to switch connections.", " to switch.")
					: actionLine(
							available,
							CONTEXT_COMMAND,
							" to choose the tenant and credentials xcsh will use.",
							" to choose.",
						),
			);
		} else if (environment !== "complete") {
			lines.push(actionLine(available, WIZARD_COMMAND, " to set up your first connection.", " to set up."));
		}
		if (notices.length && lines.length) notices.push("");
		return [...notices, ...lines].map(line => (line ? indent + line : ""));
	}
}
