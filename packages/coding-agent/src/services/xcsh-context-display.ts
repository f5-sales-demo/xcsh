import { sliceByColumn, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { ContextStatus } from "./xcsh-context";

export function formatContextLabel(status: ContextStatus): string {
	const left = status.activeContextTenant ?? status.activeContextName ?? "env";
	const right = status.activeContextNamespace ?? "default";
	const base = `${left}:${right}`;
	if (status.tokenHealth === "expiring" || status.tokenHealth === "expired") return `${base} ⚠`;
	return base;
}

export function truncateContextLabel(status: ContextStatus, maxWidth: number): string | null {
	if (!status.isConfigured) return null;

	const left = status.activeContextTenant ?? status.activeContextName ?? "env";
	const right = status.activeContextNamespace ?? "default";
	const hasWarning = status.tokenHealth === "expiring" || status.tokenHealth === "expired";
	const warningSuffix = hasWarning ? " ⚠" : "";
	const available = maxWidth - visibleWidth(warningSuffix);

	if (available < 4) return null;

	const full = `${left}:${right}`;
	if (visibleWidth(full) <= available) return `${full}${warningSuffix}`;

	// Tier 1: Truncate right side, keep full left
	const leftWidth = visibleWidth(left);
	if (available >= leftWidth + 3) {
		const rightBudget = available - leftWidth - 2;
		return `${left}:${sliceByColumn(right, 0, rightBudget, true)}…${warningSuffix}`;
	}

	// Tier 2: Abbreviate both sides
	if (available >= 6) {
		const contentBudget = available - 2;
		const leftBudget = Math.max(2, Math.ceil(contentBudget / 2));
		const rightBudget = contentBudget - leftBudget;
		const abbrLeft = sliceByColumn(left, 0, leftBudget, true);
		const abbrRight = sliceByColumn(right, 0, rightBudget, true);
		return `${abbrLeft}:${abbrRight}…${warningSuffix}`;
	}

	// Tier 3: Tenant abbreviation only
	const leftBudget = available - 2;
	return `${sliceByColumn(left, 0, leftBudget, true)}:…${warningSuffix}`;
}
