import { QUOTA_CATEGORIES, type QuotaCategory } from "@f5-sales-demo/xcsh-f5-core";
import { exportTenantQuotaReport } from "../export/tenant-quota";
import { BorderedLoader } from "../modes/components/bordered-loader";
import { ConnectionChoiceComponent } from "../modes/components/selector-frame";
import { type TenantQuotaReportAction, TenantQuotaReportComponent } from "../modes/components/tenant-quota-report";
import type { InteractiveModeContext } from "../modes/types";
import {
	type ContextExecutionSnapshot,
	captureNextContextExecution,
	isUnchangedConsoleExecution,
} from "../services/context-execution";
import type { QuotaExportFormat } from "../services/tenant-quota-report";
import {
	latestTenantQuotaReport,
	parseTenantQuotaArgs,
	queryTenantQuotas,
	rememberSlashQuotaReport,
	type TenantQuotaQuery,
	type TenantQuotaReport,
} from "../services/tenant-quotas";

async function collectReport(
	query: TenantQuotaQuery,
	ctx: InteractiveModeContext,
	snapshot: ContextExecutionSnapshot,
	current: () => boolean,
): Promise<TenantQuotaReport | undefined> {
	const result = await ctx.showHookCustom<Awaited<ReturnType<typeof queryTenantQuotas>> | undefined>(
		(ui, theme, _keys, done) => {
			const loader = new BorderedLoader(ui, theme, "Reading tenant quotas");
			void queryTenantQuotas(snapshot, query, undefined, loader.signal, current).then(
				report => done(report),
				() => {
					if (!loader.signal.aborted && current()) ctx.showError("Tenant quota report failed.");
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

const categories = [
	{ label: "All", description: "Overview across categories" },
	{ label: "Objects", description: "Object counts and remaining capacity", category: QUOTA_CATEGORIES[0] },
	{ label: "Resources", description: "Resource consumption and ceilings", category: QUOTA_CATEGORIES[1] },
	{ label: "API Limits", description: "Request rates and bursts", category: QUOTA_CATEGORIES[2] },
];

function chooseCategory(ctx: InteractiveModeContext, selected: number): Promise<number | undefined> {
	return ctx.showHookCustom<number | undefined>(
		(ui, _theme, _keys, done) =>
			new ConnectionChoiceComponent(
				"Quota categories",
				"Browse tenant-wide counters",
				categories,
				index => done(index),
				() => done(undefined),
				() => ui.terminal.rows,
				{ selected, confirm: "open category", cancel: "close" },
			),
		{ overlay: true, fullscreen: true },
	);
}

function categoryReport(report: TenantQuotaReport, category?: QuotaCategory): TenantQuotaReport {
	if (!category) return report;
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
		if (!report) ctx.showStatus("This conversation has no captured quota report for the active XC context.");
		else await showReport(ctx, report, current);
		return;
	}
	if (query) {
		const report = await collectReport(query, ctx, snapshot, current);
		if (report && current()) {
			rememberSlashQuotaReport(owner, report);
			await showReport(ctx, report, current);
		}
		return;
	}
	let captured: TenantQuotaReport | undefined;
	let selectedReport: TenantQuotaReport | undefined;
	let selection = 0;
	while (current()) {
		const selected = await chooseCategory(ctx, selection);
		if (!current()) return;
		if (selected === undefined) {
			if (selectedReport) rememberSlashQuotaReport(owner, selectedReport);
			return;
		}
		captured ??= await collectReport({}, ctx, snapshot, current);
		if (!captured || !current()) return;
		selection = selected;
		selectedReport = categoryReport(captured, categories[selected].category);
		await showReport(ctx, selectedReport, current, true);
	}
}

async function showReport(
	ctx: InteractiveModeContext,
	report: TenantQuotaReport,
	current: () => boolean,
	returnToPicker = false,
): Promise<void> {
	let complete: (action?: TenantQuotaReportAction) => void;
	let rows = () => 24;
	const component = new TenantQuotaReportComponent(
		report,
		action => complete(action),
		() => rows(),
		returnToPicker,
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
