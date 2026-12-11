import { type Component, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { ContextStatus } from "../../services/xcsh-context";
import { sanitizeStatusText } from "../shared";
import { theme } from "../theme/theme";

export class StartupContextGuidance implements Component {
	constructor(
		private readonly getStatus: () => ContextStatus,
		private readonly generation: number | undefined,
		private readonly hasChoices: boolean,
		private readonly unavailable: boolean,
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		const status = this.getStatus();
		if (status.activationGeneration !== this.generation) return [];
		const name = status.activeContextName && sanitizeStatusText(status.activeContextName);
		const connection =
			status.authStatus === "connected"
				? "connected"
				: status.authStatus === "unknown"
					? status.authCheckedAt
						? "unchecked"
						: "checking"
					: status.authStatus === "auth_error"
						? "credentials rejected"
						: "unreachable";
		const guidance = name
			? `F5 Distributed Cloud · ${name} selected (${connection}) · /context to switch`
			: this.unavailable
				? "F5 Distributed Cloud · Saved selection unavailable. Use /context to choose again"
				: this.hasChoices
					? "F5 Distributed Cloud · /context to choose or create a context"
					: "F5 Distributed Cloud · /context create to set up and activate";
		const short = name
			? `/context · ${name} (${connection})`
			: this.unavailable
				? "/context to choose again"
				: this.hasChoices
					? "/context to choose"
					: "/context create to set up";
		const text = visibleWidth(guidance) <= width - 2 ? guidance : short;
		return [` ${theme.fg("muted", truncateToWidth(text, Math.max(0, width - 2)))}`];
	}
}
