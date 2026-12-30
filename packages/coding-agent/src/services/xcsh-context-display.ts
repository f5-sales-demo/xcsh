import { sliceByColumn, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { ContextStatus } from "./xcsh-context";

function contextStatusLabel(status: ContextStatus): string {
	if (status.tokenHealth === "expiring") return "Auth expiring";
	if (status.tokenHealth === "expired") return "Auth expired";
	return status.authStatus === "offline" ? "XC offline" : "";
}

export function formatContextLabel(status: ContextStatus): string {
	const left = status.activeContextTenant ?? status.activeContextName ?? "env";
	const right = status.activeContextNamespace ?? "default";
	const scope = status.activeContextScope ?? `${left}:${right}`;
	const warning = contextStatusLabel(status);
	return warning ? `${scope} · ${warning}` : scope;
}

export function truncateContextLabel(status: ContextStatus, maxWidth: number): string | null {
	if (!status.isConfigured) return null;

	const left = status.activeContextTenant ?? status.activeContextName ?? "env";
	const right = status.activeContextNamespace ?? "default";
	const full = formatContextLabel(status);
	if (visibleWidth(full) <= maxWidth) return full;

	const warning = contextStatusLabel(status);
	const warningSuffix = warning ? ` · ${warning}` : "";
	const available = maxWidth - visibleWidth(warningSuffix);
	if (available < 4) return warning && visibleWidth(warning) <= maxWidth ? warning : null;
	const managed = status.activeManagedTenant;
	if (managed) {
		const scoped = `${managed}:${right}`;
		if (visibleWidth(scoped) <= available) return `${scoped}${warningSuffix}`;
		const tenantWidth = visibleWidth(managed);
		if (tenantWidth + 2 <= available)
			return `${managed}:${sliceByColumn(right, 0, available - tenantWidth - 2, true)}…${warningSuffix}`;
		if (tenantWidth <= available) return `${managed}${warningSuffix}`;
		return `${sliceByColumn(managed, 0, available - 1, true)}…${warningSuffix}`;
	}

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
