import { type Component, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { t } from "@f5-sales-demo/pi-utils";
import {
	type ContextChoiceListing,
	type ContextService,
	type ContextStatus,
	profileDirectoryWarnings,
} from "../../services/xcsh-context";
import { theme } from "../theme/theme";
import { cleanProfileText, contextProfileRows } from "./context-profile-display";

export function listContextProfiles(service: ContextService): ContextProfileList {
	return new ContextProfileList(service.inspectChoices(), service.getStatus());
}

export class ContextProfileList implements Component {
	readonly #lines: string[];

	constructor(listing: ContextChoiceListing, status: ContextStatus) {
		const active = status.activeContextName ? { name: status.activeContextName } : null;
		const tenant = status.activeContextBinding?.tenant;
		const managed =
			tenant?.kind === "managed" && status.activeManagedTenant
				? { ...tenant, routeName: status.activeManagedTenant }
				: undefined;
		const choices = listing.choices.map(choice =>
			managed && choice.target.name === active?.name ? { ...choice, scope: managed } : choice,
		);
		const rows = contextProfileRows(choices, active, managed?.tenantId);
		this.#lines = [
			...(rows.length ? ["Saved profiles"] : []),
			...rows.map(row => (row.available ? row.summary : [row.summary, ...row.details].join(" · "))),
			...profileDirectoryWarnings(listing).map(cleanProfileText),
		];
		if (!this.#lines.length)
			this.#lines.push(
				status.credentialSource === "environment"
					? "Using environment credentials."
					: t("loginProfile.list.noneFound"),
			);
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (width < 1) return [];
		const indent = width > 8 ? " " : "";
		return this.#lines.flatMap((line, index) =>
			wrapTextWithAnsi(
				index === 0 && line === "Saved profiles" ? theme.bold(line) : line,
				width - indent.length,
			).map(row => indent + row),
		);
	}
}
