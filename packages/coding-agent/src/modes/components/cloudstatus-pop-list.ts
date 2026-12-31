import { matchesKey, type SgrMouseEvent, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { CloudstatusReport } from "../../services/cloudstatus/briefing";
import { regionalEdgeLocation } from "../../services/regional-edges";
import { theme } from "../theme/theme";
import type { ArtifactPanel } from "./artifact-reader";
import { statusColor, statusGlyph } from "./service-status-symbols";
import { safeToolText } from "./tool-evidence";

const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export class CloudstatusPopList implements ArtifactPanel {
	footer(): string {
		return "↑/↓ scroll · Esc close";
	}
	readonly hasMouseCapture = false;
	#offset = 0;
	#limit = 0;
	#height = 1;

	constructor(private readonly report: () => CloudstatusReport) {}

	render(width: number, height: number): string[] {
		const { briefing, enrichment } = this.report();
		const rows = (briefing?.groups ?? [])
			.filter(group => group.regional)
			.toSorted((a, b) => order.compare(a.name, b.name))
			.flatMap(group => [
				theme.bold(truncateToWidth(safeToolText(group.name.replace(/\s+PoPs$/i, "")), width)),
				...group.members.map(member => {
					const site = enrichment?.matched[member.id];
					const { networkOnly } = regionalEdgeLocation(member.name);
					const glyph = statusGlyph(member.status);
					const badge = width >= 10 ? theme.fg(statusColor(member.status), glyph) : "";
					const label = truncateToWidth(
						safeToolText(`  ${member.name}${site ? ` · ${site.name}` : ""}`),
						Math.max(0, width - visibleWidth(badge) - 1),
					);
					return theme.fg(networkOnly ? "muted" : "text", label) + (badge ? ` ${badge}` : "");
				}),
			]);
		this.#height = height;
		this.#limit = Math.max(0, rows.length - height);
		this.#scroll(0);
		return rows.slice(this.#offset, this.#offset + height);
	}

	#scroll(delta: number): void {
		this.#offset = Math.max(0, Math.min(this.#offset + delta, this.#limit));
	}

	handleInput(data: string): void {
		if (matchesKey(data, "up")) this.#scroll(-1);
		else if (matchesKey(data, "down")) this.#scroll(1);
		else if (matchesKey(data, "pageUp")) this.#scroll(-this.#height);
		else if (matchesKey(data, "pageDown")) this.#scroll(this.#height);
	}

	routeMouse(event: SgrMouseEvent): void {
		if (event.wheel !== null) this.#scroll(event.wheel * 3);
	}

	leaveMouse(): void {}
	suspend(): void {}
}
