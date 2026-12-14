import { type Component, renderTable, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { t } from "@f5-sales-demo/pi-utils";
import {
	type ContextChoiceListing,
	type ContextService,
	type ContextStatus,
	profileDirectoryWarnings,
	profileLocation,
} from "../../services/xcsh-context";
import { F5_TOOL_BORDER_COLOR } from "../../tui/output-block";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";

const HEADERS = ["Profile", "API URL", "Default namespace"];

export function listContextProfiles(service: ContextService, cwd: string): ContextProfileList {
	return new ContextProfileList(service.inspectChoices(cwd), service.getStatus());
}

export class ContextProfileList implements Component {
	readonly #rows: string[][] = [];
	readonly #warnings: string[];
	readonly #profileColumnWidth: number;
	readonly hasInvalidProfiles: boolean;
	readonly #emptyMessage: string;

	constructor(listing: ContextChoiceListing, status: ContextStatus) {
		const readable = listing.choices.filter(choice => choice.context && !choice.error);
		const projectNames = new Set(
			readable.filter(choice => choice.target.source === "local").map(choice => choice.target.name),
		);
		const collisions = new Set(
			readable
				.filter(choice => choice.target.source === "global" && projectNames.has(choice.target.name))
				.map(choice => choice.target.name),
		);
		this.#warnings = profileDirectoryWarnings(listing);
		this.hasInvalidProfiles = readable.length !== listing.choices.length;
		for (const { target, context, error } of listing.choices) {
			if (!context || error) {
				const scope = profileLocation(target.source).toLowerCase();
				const detail = error && !error.includes("Run /context list") ? ` ${error}` : "";
				this.#warnings.push(`Could not read ${scope} profile “${target.name}”.${detail}`);
				continue;
			}
			const name = collisions.has(target.name) ? `${target.name} (${profileLocation(target.source)})` : target.name;
			this.#rows.push([
				sanitizeStatusText(name),
				context.apiUrl.replace(/[\u0000-\u001f\u007f-\u009f]/g, ""),
				sanitizeStatusText(context.defaultNamespace) || "—",
			]);
		}
		this.#profileColumnWidth = Math.min(
			24,
			this.#rows.reduce((width, [name]) => Math.max(width, visibleWidth(name)), HEADERS[0].length),
		);
		this.#emptyMessage =
			status.credentialSource === "environment" && status.activeContextUrl
				? `Using environment credentials for ${sanitizeStatusText(status.activeContextUrl)}.`
				: t("context.list.noneFound");
	}

	get hasProfiles(): boolean {
		return this.#rows.length > 0;
	}

	get hasReadErrors(): boolean {
		return this.#warnings.length > 0;
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (width < 1) return [];
		const indent = width > 8 ? " " : "";
		const available = width - indent.length;
		const columnWidths = [this.#profileColumnWidth, 7, HEADERS[2].length];
		const cellWidth = available - 10; // Outer borders, two dividers and three cell paddings on each side.
		const wrapColumns = cellWidth >= 23 && cellWidth < columnWidths.reduce((total, value) => total + value, 0);
		const profileWidth = Math.min(this.#profileColumnWidth, cellWidth - 16);
		const lines = this.hasProfiles
			? renderTable(
					HEADERS,
					this.#rows,
					available,
					{
						symbols: theme.boxSharp,
						bold: text => theme.bold(text),
						border: text => theme.fg(F5_TOOL_BORDER_COLOR, text),
					},
					["left", "left", "left"],
					wrapColumns
						? [profileWidth, cellWidth - profileWidth - 9, 9].map(size => ({ minWidth: size, maxWidth: size }))
						: columnWidths.map(size => ({ minWidth: size })),
				)
			: [];
		if (this.hasReadErrors) {
			if (lines.length && lines.at(-1) !== "") lines.push("");
			for (const warning of this.#warnings)
				lines.push(...wrapTextWithAnsi(theme.fg("warning", sanitizeStatusText(warning)), available));
		}
		if (!lines.length) lines.push(...wrapTextWithAnsi(this.#emptyMessage, available));
		return lines.map(line => (line ? indent + line : ""));
	}
}
