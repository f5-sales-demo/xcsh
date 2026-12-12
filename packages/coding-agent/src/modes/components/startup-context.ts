import { type Component, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { ContextStatus, ContextTarget } from "../../services/xcsh-context";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";

const CONTEXT_COMMAND = "/context";
const WIZARD_COMMAND = "/context wizard";

function connectionLabel(status: ContextStatus): string {
	switch (status.authStatus) {
		case "connected":
			return "connected";
		case "unknown":
			return status.authCheckedAt ? "unchecked" : "checking";
		case "auth_error":
			return "credentials rejected";
		case "offline":
			return "unreachable";
	}
}

export class StartupContextGuidance implements Component {
	constructor(
		private readonly getStatus: () => ContextStatus,
		private readonly generation: number | undefined,
		private readonly choices: readonly ContextTarget[] | undefined,
		private readonly unavailable: boolean,
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		const status = this.getStatus();
		if (status.activationGeneration !== this.generation || width < visibleWidth(CONTEXT_COMMAND)) return [];

		const { description, command } = this.#guidance(status);
		const hint = visibleWidth(command) <= width ? command : CONTEXT_COMMAND;
		const indent = width > visibleWidth(hint) ? " " : "";
		return [
			`${indent}${theme.fg("muted", truncateToWidth(description, width - indent.length))}`,
			`${indent}${theme.fg("contentAccent", hint)}`,
		];
	}

	#guidance(status: ContextStatus): { description: string; command: string } {
		const activeName = status.activeContextName;
		const activeSource = status.activeContextSource ?? "global";
		const nameCounts = new Map<string, number>();
		for (const { name } of this.choices ?? []) {
			nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
		}
		const label = ({ name, source }: ContextTarget) => {
			const text = sanitizeStatusText(name);
			return (nameCounts.get(name) ?? 0) > 1 ? `${text} (${source})` : text;
		};
		const alternatives = this.choices
			?.filter(({ name, source }) => name !== activeName || source !== activeSource)
			.map(label)
			.join(", ");

		const unknown = "Saved context availability unknown";
		if (activeName) {
			const selected = `${label({ name: activeName, source: activeSource })} selected (${connectionLabel(status)})`;
			const next = alternatives ? `Switch to ${alternatives}` : this.choices === undefined ? unknown : "";
			return { description: next ? `${selected} · ${next}` : selected, command: CONTEXT_COMMAND };
		}
		if (this.choices === undefined) {
			const description = this.unavailable ? `Saved selection unavailable · ${unknown}` : unknown;
			return { description, command: CONTEXT_COMMAND };
		}
		if (alternatives) {
			const description = this.unavailable
				? `Saved selection unavailable · Choose ${alternatives}`
				: `Choose a saved context · ${alternatives}`;
			return { description, command: CONTEXT_COMMAND };
		}
		const description = this.unavailable
			? "Saved selection unavailable · Set up an API token"
			: "Connect with an API token";
		return { description, command: WIZARD_COMMAND };
	}
}
