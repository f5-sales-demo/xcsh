import { type Component, renderTable, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { t } from "@f5-sales-demo/pi-utils";
import {
	type ContextChoiceListing,
	type ContextService,
	type ContextStatus,
	contextSelectionCommands,
	profileDirectoryWarnings,
} from "../../services/xcsh-context";
import { F5_TOOL_BORDER_COLOR } from "../../tui/output-block";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";

const HEADERS = ["Connection", "API URL"];

export function listContextProfiles(service: ContextService): ContextProfileList {
	return new ContextProfileList(service.inspectChoices(), service.getStatus());
}

export class ContextProfileList implements Component {
	readonly #rows: string[][] = [];
	readonly #warnings: string[];
	readonly #profileColumnWidth: number;
	readonly #urlColumnWidth: number;
	readonly hasInvalidProfiles: boolean;
	readonly #emptyMessage: string;

	constructor(listing: ContextChoiceListing, status: ContextStatus) {
		const readable = listing.choices.filter(choice => choice.context && !choice.error);
		this.#warnings = profileDirectoryWarnings(listing);
		this.hasInvalidProfiles = readable.length !== listing.choices.length;
		const commands = new Map(contextSelectionCommands(listing).map(entry => [entry.target.name, entry]));
		for (const { target, context, error, file, duplicates } of listing.choices) {
			if (!context || error) {
				this.#warnings.push(`${file ?? target.name} · ${error ?? "Invalid profile."}`);
				continue;
			}
			const command = commands.get(target.name)!;
			const name = command.needsId ? `${command.scope} · ${command.idPrefix}` : command.scope;
			this.#rows.push([sanitizeStatusText(name), context.apiUrl]);
			if (duplicates?.length)
				this.#warnings.push(`Duplicate credentials for ${command.exactValue} and ${duplicates.join(", ")}.`);
		}
		this.#profileColumnWidth = Math.min(
			24,
			this.#rows.reduce((width, [name]) => Math.max(width, visibleWidth(name)), HEADERS[0].length),
		);
		this.#urlColumnWidth = this.#rows.reduce(
			(width, [, url]) => Math.max(width, visibleWidth(url)),
			HEADERS[1].length,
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
		const columnWidths = [this.#profileColumnWidth, HEADERS[1].length];
		const cellWidth = available - 7;
		const wrapColumns = cellWidth >= 16 && cellWidth < this.#profileColumnWidth + this.#urlColumnWidth;
		const profileWidth = Math.min(this.#profileColumnWidth, cellWidth - HEADERS[1].length);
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
					["left", "left"],
					wrapColumns
						? [profileWidth, cellWidth - profileWidth].map(size => ({ minWidth: size, maxWidth: size }))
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
