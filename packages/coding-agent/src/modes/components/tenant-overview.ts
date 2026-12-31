import { type Component, Image, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { getImageDimensions, TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import {
	formatConfiguredPublicIpCount,
	type OverviewField,
	type OverviewStatus,
	type OverviewUpdate,
	type TenantOverview,
} from "../../services/tenant-overview";
import { tenantOverviewFields } from "../../services/tenant-overview-fields";
import { verifiedWebHyperlink } from "../../tui/hyperlink";
import { theme } from "../theme/theme";

type Section = Exclude<OverviewUpdate["section"], "logo" | "publicIps">;
type Field = readonly [label: string, value: string | undefined, link?: string];
type Block = { title?: string; rows: Field[]; status?: OverviewStatus };
type BlockGroup = { title: string; blocks: Block[] };

const hasValue = (value: string | undefined): value is string => Boolean(value?.trim());
const statusColor = (status: OverviewStatus) => theme.fg(status === "Access denied" ? "warning" : "muted", status);

function renderLink(text: string, link?: string): string {
	return link ? verifiedWebHyperlink(link, theme.link(text)) : text;
}

function renderHeading(title: string, width: number, link?: string): string[] {
	return wrapTextWithAnsi(title, width).map(line => theme.bold(renderLink(line, link)));
}

function renderBlock(block: Block | BlockGroup, width: number, minimumValueWidth = 12): string[] {
	if ("blocks" in block) {
		const indent = width > 2 ? "  " : "";
		const children = renderStack(block.blocks, width - indent.length);
		if (!children.length) return [];
		return [...renderHeading(block.title, width), ...children.map(line => (line ? indent + line : ""))];
	}
	const rows = block.rows.filter((row): row is readonly [string, string, string?] => hasValue(row[1]));
	if (!rows.length && !block.status) return [];
	const wrap = (line: string) => wrapTextWithAnsi(line, width);
	const lines = block.title ? renderHeading(block.title, width) : [];
	if (block.status) lines.push(...wrap(statusColor(block.status)));
	const labels = rows.map(([label]) => visibleWidth(label));
	const labelWidth = Math.max(0, ...labels);
	const gap = 2;
	const aligned = width >= labelWidth + gap + minimumValueWidth;
	for (const [label, value, link] of rows) {
		const display = (line: string) => (link ? renderLink(line, link) : theme.fg("text", line));
		if (!aligned) {
			lines.push(...wrap(theme.fg("muted", label)), ...wrap(value).map(display));
			continue;
		}
		const prefix = theme.fg("muted", label) + " ".repeat(labelWidth + gap - visibleWidth(label));
		const values = wrapTextWithAnsi(value, width - labelWidth - gap);
		lines.push(...values.map((line, i) => (i ? " ".repeat(labelWidth + gap) : prefix) + display(line)));
	}
	return lines;
}

function renderStack(blocks: readonly (Block | BlockGroup)[], width: number): string[] {
	return blocks
		.map(block => renderBlock(block, width))
		.filter(lines => lines.length > 0)
		.flatMap((lines, i) => [...(i ? [""] : []), ...lines]);
}

function renderColumns(
	left: readonly (Block | BlockGroup)[],
	right: readonly (Block | BlockGroup)[],
	width: number,
): string[] {
	const gutter = 5;
	const leftWidth = Math.floor((width - gutter) / 2);
	const a = renderStack(left, leftWidth);
	const b = renderStack(right, width - leftWidth - gutter);
	return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => {
		const first = a[i] ?? "";
		const second = b[i];
		return second === undefined ? first : first + " ".repeat(leftWidth + gutter - visibleWidth(first)) + second;
	});
}

export class TenantOverviewComponent implements Component {
	tenantId?: string;
	identityLoading = true;
	#sections = new Map<Section, OverviewField[] | OverviewStatus>();
	#logoStatus: OverviewStatus | "Custom logo configured" = "Loading";
	#logo?: Image;
	#publicIpStatus = "Loading";

	constructor(
		private readonly overview: TenantOverview,
		private readonly showImages: () => boolean,
		private readonly supportProfile?: string,
	) {}

	update({ section, result }: OverviewUpdate): void {
		if (section === "publicIps") {
			this.#publicIpStatus =
				"status" in result
					? result.status
					: formatConfiguredPublicIpCount(result.value.card.matched, result.value.card.incomplete);
			return;
		}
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
				maxWidthCells: 36,
				maxHeightCells: 4,
				trimTransparentColumns: true,
				filename: "Tenant logo",
				disabled: () => !this.showImages(),
			},
			size,
		);
	}

	#field(section: Section, label: string): string | undefined {
		const fields = this.#sections.get(section);
		return Array.isArray(fields) ? fields.find(([key]) => key === label)?.[1] : undefined;
	}

	#block(
		title: string,
		section: Section,
		labels: ReadonlyArray<string | readonly [source: string, label: string]>,
	): Block {
		const fields = this.#sections.get(section);
		if (!Array.isArray(fields)) return { title, rows: [], status: fields ?? "Loading" };
		return {
			title,
			rows: labels.map(entry => {
				const [source, label] = typeof entry === "string" ? [entry, entry] : entry;
				return [label, this.#field(section, source)];
			}),
		};
	}

	render(width: number): string[] {
		const { consoleLinks, consoleUrl, scope, tenant } = this.overview;
		const lines = ["", ...renderHeading(`Tenant Overview · ${tenant}`, width, consoleLinks.overview)];
		const profile = scope === "Managed" && this.supportProfile ? ` · ${this.supportProfile}` : "";
		lines.push(...wrapTextWithAnsi(theme.fg("muted", `Scope · ${scope}${profile}`), width));
		const vip = tenantOverviewFields.ipv4.label;
		const summary = this.#sections.get("summary");
		lines.push(
			...renderBlock(
				{
					rows: [
						[
							vip,
							Array.isArray(summary)
								? (this.#field("summary", vip) ?? "No data returned")
								: (summary ?? "Loading"),
						],
						[tenantOverviewFields.publicIps.label, this.#publicIpStatus, consoleLinks.publicIps],
					],
				},
				width,
				32,
			),
		);
		if (this.#logo && this.showImages() && TERMINAL.imageProtocol) {
			lines.push(...this.#logo.render(width));
		} else if (this.#logoStatus !== "No data returned") {
			lines.push(...wrapTextWithAnsi(theme.fg("muted", `Logo · ${this.#logoStatus}`), width));
		}
		const name = this.#field("idm", "Display name") ?? this.#field("settings", "Display name");
		const identity: Block = {
			rows: [
				["Tenant ID", this.tenantId ?? (this.identityLoading ? "Loading" : undefined)],
				["Display name", name === tenant ? undefined : name],
				["Company", this.#field("settings", "Company")],
				["Console", consoleUrl, consoleLinks.home],
			],
		};
		const network = this.#block("Network & storage", "summary", [
			["Default public IPv6 VIP", "Default IPv6 VIP"],
			["Persistent log storage region", "Log storage region"],
		]);
		const login = this.#block("Login options", "settings", ["SSO", "SCIM", "OTP"]);
		const credentials = this.#block("Credentials Expiry Policy", "settings", [
			["Max API certificate expiry (days)", "API certificate max (days)"],
			["Max kubeconfig expiry (days)", "Kubeconfig max (days)"],
			["Max API token expiry (days)", "API token max (days)"],
			["Expired credentials auto-deletion period", "Auto-delete after expiry"],
		]);
		const session = this.#block("User Session Expiration", "idm", [
			["Absolute session timeout", "Absolute timeout"],
			["Idle session timeout", "Idle timeout"],
		]);
		const bruteForce = this.#block("Brute Force Detection", "idm", [["Max login failures", "Max login failures"]]);
		const password = this.#block("Password Policy", "idm", [
			["Password minimum length", "Minimum length"],
			["Password expiry (days)", "Expiry (days)"],
			["Password history size", "History size"],
		]);
		if (!password.status) {
			const minimums = (first: OverviewField, second: OverviewField): OverviewField[] => {
				const [a, av] = first;
				const [b, bv] = second;
				return hasValue(av) && hasValue(bv)
					? [[`Min. ${a} / ${b}`, `${av} / ${bv}`]]
					: [
							[`Min. ${a}`, av],
							[`Min. ${b}`, bv],
						];
			};
			password.rows.splice(
				2,
				0,
				...minimums(
					["lowercase", this.#field("idm", "Minimum lowercase")],
					["uppercase", this.#field("idm", "Minimum uppercase")],
				),
				...minimums(
					["digits", this.#field("idm", "Minimum digits")],
					["symbols", this.#field("idm", "Minimum special characters")],
				),
			);
			const username = this.#field("idm", "Disallow username as password");
			password.rows.push([
				"Username as password",
				username === "Enabled" ? "Disallowed" : username === "Disabled" ? "Allowed" : undefined,
			]);
		}
		const policies = session.status
			? { title: "Tenant Policies", rows: [], status: session.status }
			: { title: "Tenant Policies", blocks: [session, bruteForce, password] };
		if (credentials.status) login.title = "Login & credential limits";
		const flow = this.#block("Flow analysis", "flow", [
			["Flow collection", "Collection"],
			["Flow anomaly detection", "Anomaly detection"],
		]);
		const support = this.#block("Support access", "support", [["Support access", "Permission"]]);
		lines.push(...renderBlock(identity, width));
		lines.push("");
		if (width >= 96) {
			lines.push(
				...renderColumns(
					[network, login, ...(!credentials.status ? [credentials] : []), support],
					[policies, flow],
					Math.min(width, 106),
				),
			);
		} else {
			lines.push(
				...renderStack(
					[policies, network, login, ...(!credentials.status ? [credentials] : []), support, flow],
					width,
				),
			);
		}
		return lines;
	}

	invalidate(): void {
		this.#logo?.invalidate();
	}

	dispose(): void {
		this.#logo?.dispose();
	}
}
