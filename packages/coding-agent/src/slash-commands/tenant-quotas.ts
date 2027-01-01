import { QUOTA_CATEGORIES, type QuotaCategory } from "@f5-sales-demo/xcsh-f5-core";
import { exportTenantQuotaReport } from "../export/tenant-quota";
import { BorderedLoader } from "../modes/components/bordered-loader";
import { ConnectionChoiceComponent } from "../modes/components/selector-frame";
import { type TenantQuotaReportAction, TenantQuotaReportComponent } from "../modes/components/tenant-quota-report";
import { TenantQuotaTable, type TenantQuotaTableAction } from "../modes/components/tenant-quota-table";
import type { InteractiveModeContext } from "../modes/types";
import {
	type ContextExecutionSnapshot,
	captureNextContextExecution,
	consoleContextChangeSignal,
	isUnchangedConsoleExecution,
} from "../services/context-execution";
import type { QuotaExportFormat } from "../services/tenant-quota-report";
import {
	endpointStatus,
	latestTenantQuotaReport,
	parseTenantQuotaArgs,
	queryTenantQuotas,
	rememberSlashQuotaReport,
	type TenantQuotaQuery,
	type TenantQuotaReport,
} from "../services/tenant-quotas";

import { deriveTenantFromUrl, XCSH_API_URL, XCSH_LOGIN_PROFILE } from "../services/xcsh-env";

async function collectReport(
	query: TenantQuotaQuery,
	ctx: InteractiveModeContext,
	snapshot: ContextExecutionSnapshot,
	current: () => boolean,
): Promise<TenantQuotaReport | undefined> {
	const result = await ctx.showHookCustom<Awaited<ReturnType<typeof queryTenantQuotas>> | undefined>(
		(ui, theme, _keys, done) => {
			const loader = new BorderedLoader(ui, theme, "Reading tenant quotas");
			const signal = AbortSignal.any([loader.signal, consoleContextChangeSignal(ctx.settings)]);
			void queryTenantQuotas(snapshot, query, undefined, signal, current).then(
				report => done(report),
				() => {
					if (!signal.aborted && current()) ctx.showError("Tenant quota report failed.");
					done(undefined);
				},
			);
			return loader;
		},
	);
	if (!result || !current()) return;
	if ("clarification" in result) {
		ctx.showStatus(result.clarification);
		return;
	}
	return result.report;
}

function categoryReport(report: TenantQuotaReport, category: QuotaCategory): TenantQuotaReport {
	const rows = report.rows.filter(row => row.category === category);
	const missingCategories = report.missingCategories?.filter(item => item === category);
	const partial =
		missingCategories?.length ||
		rows.some(row =>
			category === "apis"
				? row.rate == null || row.burst == null || row.unit == null
				: row.used == null || row.maximum == null,
		);
	return {
		...report,
		rows,
		category,
		missingCategories,
		completeness:
			report.usage.status !== 200
				? report.completeness
				: partial
					? "Partial quota data"
					: "Complete for the returned counters",
	};
}

async function chooseExport(
	ctx: InteractiveModeContext,
	report: TenantQuotaReport,
	current: () => boolean,
): Promise<string | undefined> {
	const format = await ctx.showHookCustom<QuotaExportFormat | undefined>(
		(ui, _theme, _keys, done) =>
			new ConnectionChoiceComponent(
				"Export quota report",
				`Tenant ${report.tenant} · ${report.rows.length} captured counters`,
				[
					{ label: "CSV", description: "Counter rows for spreadsheets" },
					{ label: "JSON", description: "Counters, scope, and endpoint evidence" },
				],
				index => done(index === 0 ? "csv" : "json"),
				() => done(undefined),
				() => ui.terminal.rows,
				{ confirm: "choose format", cancel: "quota report" },
			),
		{ overlay: true, fullscreen: true },
	);
	if (!format || !current()) return;
	const path = (
		await ctx.showHookInput(`Save quota report as ${format.toUpperCase()}`, `tenant-quotas.${format}`)
	)?.trim();
	if (!path || !current()) return;
	return exportTenantQuotaReport(ctx, report, format, path, current);
}

export async function handleTenantQuotas(args: string, ctx: InteractiveModeContext): Promise<void> {
	const text = args.trim();
	let query: TenantQuotaQuery | undefined;
	if (text && text !== "--last") {
		try {
			query = parseTenantQuotaArgs(text);
		} catch (error) {
			ctx.showError((error as Error).message);
			return;
		}
	}
	const snapshot = captureNextContextExecution(ctx.settings);
	const owner = ctx.sessionManager;
	const id = owner.getSessionId();
	const leaf = owner.getLeafId();
	const current = () =>
		ctx.sessionManager === owner &&
		owner.getSessionId() === id &&
		(!leaf || owner.getBranch().some(entry => entry.id === leaf)) &&
		isUnchangedConsoleExecution(ctx.settings, snapshot);
	if (text === "--last") {
		const report = latestTenantQuotaReport(snapshot, owner, true);
		if (!report) ctx.showStatus("This conversation has no captured quota report for the active XC login profile.");
		else await showReport(ctx, report, current);
		return;
	}
	if (
		!query ||
		(query.category && QUOTA_CATEGORIES.includes(query.category) && !query.key && query.count === undefined)
	) {
		const selected = await browseTables(ctx, snapshot, current, query?.category ?? "objects");
		if (selected && current()) rememberSlashQuotaReport(owner, selected);
		return;
	}
	const report = await collectReport(query, ctx, snapshot, current);
	if (report && current()) {
		rememberSlashQuotaReport(owner, report);
		await showReport(ctx, report, current);
	}
}

async function browseTables(
	ctx: InteractiveModeContext,
	snapshot: ContextExecutionSnapshot,
	current: () => boolean,
	category: QuotaCategory,
): Promise<TenantQuotaReport | undefined> {
	const closed = new AbortController();
	const signal = AbortSignal.any([closed.signal, consoleContextChangeSignal(ctx.settings)]);
	const env = snapshot.environment;
	const tenant =
		snapshot.delegatedTenant?.tenantId ??
		deriveTenantFromUrl(env[XCSH_API_URL] ?? "") ??
		env[XCSH_LOGIN_PROFILE] ??
		"no active tenant";
	let complete: (action?: TenantQuotaTableAction) => void;
	let requestRender: () => void;
	let height = () => 24;
	const table = new TenantQuotaTable(
		category,
		tenant,
		action => complete(action),
		() => void refresh(),
		() => height(),
	);
	const active = () => !signal.aborted && current();
	async function refresh(): Promise<void> {
		if (table.refreshing || !active()) return;
		table.refreshing = true;
		table.notice = "";
		const fail = (message: string) => {
			table.refreshError = `${table.report ? "Refresh failed" : "Usage unavailable"} · ${message}`;
		};
		try {
			const result = await queryTenantQuotas(snapshot, {}, undefined, signal, active);
			if (!active()) return;
			if ("clarification" in result) fail(result.clarification);
			else if (result.report.usage.status !== 200) fail(endpointStatus(result.report.usage));
			else if (result.report.missingCategories?.length === QUOTA_CATEGORIES.length)
				fail("No quota categories in the response");
			else {
				table.update(result.report);
				table.refreshError = "";
			}
		} catch {
			if (active()) fail("request failed");
		} finally {
			table.refreshing = false;
			if (active()) requestRender();
			else complete();
		}
	}

	try {
		let start = true;
		while (active()) {
			const close = () => complete();
			const action = await ctx
				.showHookCustom<TenantQuotaTableAction | undefined>(
					(ui, _theme, _keys, done) => {
						complete = done;
						height = () => ui.terminal.rows;
						requestRender = () => ui.requestRender();
						if (!active()) done(undefined);
						else {
							signal.addEventListener("abort", close, { once: true });
							if (start) {
								start = false;
								void refresh();
							}
						}
						return table;
					},
					{ overlay: true, fullscreen: true },
				)
				.finally(() => signal.removeEventListener("abort", close));
			if (!active() || !table.report) return;
			if (!action) return categoryReport(table.report, table.category);
			if (action === "pressure") await showReport(ctx, table.report, active);
			else {
				try {
					const path = await chooseExport(ctx, categoryReport(table.report, table.category), active);
					table.notice = path ? `Quota report saved · ${path}` : "";
				} catch (error) {
					table.notice = error instanceof Error ? error.message : String(error);
				}
			}
		}
	} finally {
		closed.abort();
	}
}

async function showReport(
	ctx: InteractiveModeContext,
	report: TenantQuotaReport,
	current: () => boolean,
): Promise<void> {
	let complete: (action?: TenantQuotaReportAction) => void;
	let rows = () => 24;
	const component = new TenantQuotaReportComponent(
		report,
		action => complete(action),
		() => rows(),
	);
	while (current()) {
		const action = await ctx.showHookCustom<TenantQuotaReportAction | undefined>(
			(ui, _theme, _keys, done) => {
				complete = done;
				rows = () => ui.terminal.rows;
				return component;
			},
			{ overlay: true, fullscreen: true },
		);
		if (!action || !current()) return;
		try {
			const path = await chooseExport(ctx, report, current);
			component.notice = path ? `Quota report saved · ${path}` : "";
		} catch (error) {
			component.notice = error instanceof Error ? error.message : String(error);
		}
	}
}
