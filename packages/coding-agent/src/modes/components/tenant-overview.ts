import { type Component, Image, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { getImageDimensions, TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import type { OverviewField, OverviewStatus, OverviewUpdate, TenantOverview } from "../../services/tenant-overview";
import { consoleLinkForeground, theme } from "../theme/theme";

type Section = Exclude<OverviewUpdate["section"], "logo" | "publicIps">;
type Block = { title: string; rows: OverviewField[]; status?: OverviewStatus; link?: string };

const valueColor = (value: string | undefined) => (value ? theme.fg("text", value) : theme.fg("muted", "—"));
const statusColor = (status: OverviewStatus) => theme.fg(status === "Access denied" ? "warning" : "muted", status);

function renderBlock(block: Block, width: number): string[] {
	const wrap = (line: string) => wrapTextWithAnsi(line, width);
	const lines = wrap(theme.bold(block.title));
	if (block.status) lines.push(...wrap(statusColor(block.status)));
	const labels = block.rows.map(([label]) => visibleWidth(label));
	const labelWidth = Math.max(0, ...labels);
	const gap = 2;
	const aligned = width >= labelWidth + gap + 12;
	for (const [label, value] of block.rows) {
		const display = valueColor(value);
		if (!aligned) {
			lines.push(...wrap(theme.fg("muted", label)), ...wrap(display));
			continue;
		}
		const prefix = theme.fg("muted", label) + " ".repeat(labelWidth + gap - visibleWidth(label));
		const values = wrapTextWithAnsi(display, width - labelWidth - gap);
		lines.push(...values.map((line, i) => (i ? " ".repeat(labelWidth + gap) : prefix) + line));
	}
	if (block.link) {
		lines.push(
			...wrap(`\x1b]8;;${block.link}\x07${consoleLinkForeground()}Login Options in Console\x1b[39m\x1b]8;;\x07`),
		);
	}
	return lines;
}

function renderStack(blocks: readonly Block[], width: number): string[] {
	return blocks.flatMap((block, i) => [...(i ? [""] : []), ...renderBlock(block, width)]);
}

function renderColumns(left: readonly Block[], right: readonly Block[], width: number): string[] {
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
				maxWidthCells: 8,
				maxHeightCells: 2,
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
		const lines = ["", ...wrapTextWithAnsi(theme.bold(`Tenant Overview · ${this.overview.tenant}`), width)];
		if (this.#logo && this.showImages() && TERMINAL.imageProtocol) {
			lines.push(...this.#logo.render(Math.min(width, 10)));
		} else {
			const label = this.#logoStatus === "No data returned" ? "No custom logo" : `Logo · ${this.#logoStatus}`;
			lines.push(...wrapTextWithAnsi(theme.fg("muted", label), width));
		}
		const name = this.#field("settings", "Display name") ?? this.#field("idm", "Display name");
		const identity: Block = {
			title: "Tenant identity",
			rows: [
				["Tenant ID", this.tenantId ?? (this.identityLoading ? "Loading" : "Unavailable")],
				["Display name", name],
				["Company", this.#field("settings", "Company")],
			],
		};
		const network = this.#block("Network & storage", "summary", [
			["Default public IPv4 VIP", "Default IPv4 VIP"],
			["Default public IPv6 VIP", "Default IPv6 VIP"],
			["Persistent log storage region", "Log storage region"],
		]);
		const login = {
			...this.#block("Login options", "settings", ["SSO", "SCIM", "OTP"]),
			link: this.overview.loginOptionsUrl,
		};
		const credentials = this.#block("Maximum credential lifetime", "settings", [
			["Max API certificate expiry (days)", "API certificate (days)"],
			["Max API token expiry (days)", "API token (days)"],
			["Max kubeconfig expiry (days)", "Kubeconfig (days)"],
		]);
		const session = this.#block("Session security", "idm", [
			["Absolute session timeout", "Absolute timeout"],
			["Idle session timeout", "Idle timeout"],
			["Brute-force detection · max login failures", "Max login failures"],
		]);
		const password = this.#block("Password policy", "idm", [
			["Password minimum length", "Minimum length"],
			["Password expiry (days)", "Expiry (days)"],
			["Password history size", "History size"],
		]);
		if (!password.status) {
			const minimums = (first: string, second: string) => {
				const a = this.#field("idm", first);
				const b = this.#field("idm", second);
				return a !== undefined || b !== undefined ? `${a ?? "—"} / ${b ?? "—"}` : undefined;
			};
			password.rows.splice(
				2,
				0,
				["Min. lower / uppercase", minimums("Minimum lowercase", "Minimum uppercase")],
				["Min. digits / symbols", minimums("Minimum digits", "Minimum special characters")],
			);
			const username = this.#field("idm", "Disallow username as password");
			password.rows.push([
				"Username as password",
				username === "Enabled" ? "Disallowed" : username === "Disabled" ? "Allowed" : undefined,
			]);
		}
		if (session.status) session.title = "Session & password security";
		if (credentials.status) login.title = "Login & credential limits";
		const flow = this.#block("Flow analysis", "flow", [
			["Flow collection", "Collection"],
			["Flow anomaly detection", "Anomaly detection"],
		]);
		const support = this.#block("Support access", "support", [["Support access", "Permission"]]);
		lines.push(...wrapTextWithAnsi(`${theme.fg("muted", "Console")}  ${this.overview.consoleUrl}`, width));
		lines.push("");
		if (width >= 96) {
			lines.push(
				...renderColumns(
					[identity, login, ...(!credentials.status ? [credentials] : []), support],
					[network, session, ...(!password.status ? [password] : []), flow],
					Math.min(width, 106),
				),
			);
		} else {
			lines.push(
				...renderStack(
					[
						identity,
						network,
						login,
						...(!credentials.status ? [credentials] : []),
						session,
						...(!password.status ? [password] : []),
						support,
						flow,
					],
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
