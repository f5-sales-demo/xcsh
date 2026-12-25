import { type Component, Image, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { getImageDimensions, TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import type { OverviewField, OverviewStatus, OverviewUpdate, TenantOverview } from "../../services/tenant-overview";
import { consoleLinkForeground, theme } from "../theme/theme";

const sectionLabels = {
	settings: "Tenant settings",
	summary: "Tenant summary",
	idm: "Identity management settings",
	support: "Support access",
	flow: "Flow analysis",
} as const;

export class TenantOverviewComponent implements Component {
	tenantId?: string;
	identityLoading = true;
	#sections = new Map<keyof typeof sectionLabels, OverviewField[] | OverviewStatus>();
	#logoStatus: OverviewStatus | "Custom logo configured" = "Loading";
	#logo?: Image;

	constructor(
		private readonly overview: TenantOverview,
		private readonly showImages: () => boolean,
	) {}

	update({ section, result }: Exclude<OverviewUpdate, { section: "publicIps" }>): void {
		if (section !== "logo") {
			this.#sections.set(section, "value" in result ? result.value : result.status);
			return;
		}
		if ("status" in result) {
			this.#logoStatus = result.status;
			return;
		}
		const { data, mime } = result.value;
		const size = getImageDimensions(data, mime);
		if (!size || size.widthPx <= 0 || size.heightPx <= 0 || size.widthPx * size.heightPx > 8_000_000) {
			this.#logoStatus = "Unavailable";
			return;
		}
		this.#logoStatus = "Custom logo configured";
		this.#logo = new Image(
			data,
			mime,
			{ fallbackColor: text => theme.fg("muted", text) },
			{
				maxWidthCells: 30,
				maxHeightCells: 4,
				filename: "Tenant logo",
				disabled: () => !this.showImages(),
			},
			size,
		);
	}

	render(width: number): string[] {
		const lines = [""];
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		wrap(theme.bold(`Tenant Overview · ${this.overview.tenant}`));
		wrap(`Tenant ID: ${this.tenantId ?? (this.identityLoading ? "Loading" : "Unavailable")}`);
		wrap(`Console URL: ${this.overview.consoleUrl}`);

		const settings = this.#sections.get("settings");
		const idm = this.#sections.get("idm");
		const settingName = Array.isArray(settings)
			? settings.find(([label]) => label === "Display name")?.[1]
			: undefined;
		const idmName = Array.isArray(idm) ? idm.find(([label]) => label === "Display name")?.[1] : undefined;
		const name = settingName ?? idmName;
		wrap(`Display name: ${name ?? (settings === undefined || idm === undefined ? "Loading" : "Unavailable")}`);

		for (const [key, title] of Object.entries(sectionLabels)) {
			const fields = this.#sections.get(key as keyof typeof sectionLabels);
			if (!Array.isArray(fields)) {
				wrap(`${title}: ${fields ?? "Loading"}`);
				continue;
			}
			const values = fields.filter(([label]) => label !== "Display name");
			for (const [label, value] of values) wrap(`${label}: ${value ?? "No data returned"}`);
		}
		if (this.overview.loginOptionsUrl) {
			wrap(
				`\x1b]8;;${this.overview.loginOptionsUrl}\x07${consoleLinkForeground()}Login Options in Console\x1b[39m\x1b]8;;\x07`,
			);
		}
		if (this.#logo && this.showImages() && TERMINAL.imageProtocol) lines.push(...this.#logo.render(width));
		else wrap(`Logo: ${this.#logoStatus}`);
		return lines;
	}

	invalidate(): void {
		this.#logo?.invalidate();
	}

	dispose(): void {
		this.#logo?.dispose();
	}
}
