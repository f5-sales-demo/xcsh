import { exportTenantQuotaReport } from "../export/tenant-quota";
import { BorderedLoader } from "../modes/components/bordered-loader";
import { ConnectionChoiceComponent } from "../modes/components/selector-frame";
import { type TenantQuotaReportAction, TenantQuotaReportComponent } from "../modes/components/tenant-quota-report";
import type { InteractiveModeContext } from "../modes/types";
import { captureContextExecution } from "../services/context-execution";
import type { QuotaExportFormat } from "../services/tenant-quota-report";
import {
	parseTenantQuotaArgs,
	queryTenantQuotas,
	type TenantQuotaQuery,
	type TenantQuotaReport,
} from "../services/tenant-quotas";

async function collectReport(args: string, ctx: InteractiveModeContext): Promise<TenantQuotaReport | undefined> {
	let query: TenantQuotaQuery;
	try {
		query = parseTenantQuotaArgs(args);
	} catch (error) {
		ctx.showError((error as Error).message);
		return;
	}
	const snapshot = captureContextExecution(ctx.settings);
	const owner = ctx.sessionManager;
	const sessionId = owner.getSessionId();
	const result = await ctx.showHookCustom<Awaited<ReturnType<typeof queryTenantQuotas>> | undefined>(
		(ui, theme, _keys, done) => {
			const loader = new BorderedLoader(ui, theme, "Reading tenant quotas");
			void queryTenantQuotas(snapshot, query, owner, loader.signal).then(
				report => done(report),
				() => {
					if (!loader.signal.aborted) ctx.showError("Tenant quota report failed.");
					done(undefined);
				},
			);
			return loader;
		},
	);
	if (!result || ctx.sessionManager !== owner || owner.getSessionId() !== sessionId) return;
	if ("clarification" in result) {
		ctx.showStatus(result.clarification);
		return;
	}
	return result.report;
}

function lastChatReport(ctx: InteractiveModeContext): TenantQuotaReport | undefined {
	for (const entry of ctx.sessionManager.getBranch().toReversed()) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (
			message.role === "toolResult" &&
			message.toolName === "xcsh_tenant_quotas" &&
			!message.isError &&
			message.details
		)
			return message.details as TenantQuotaReport;
	}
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
			),
		{ overlay: true, fullscreen: true },
	);
	if (!format || !current()) return;
	const path = (
		await ctx.showHookInput(`Save quota report as ${format.toUpperCase()}`, `tenant-quotas.${format}`)
	)?.trim();
	if (!path || !current()) return;
	return exportTenantQuotaReport(ctx, report, format, path);
}

export async function handleTenantQuotas(args: string, ctx: InteractiveModeContext): Promise<void> {
	const fromChat = args.trim() === "--last";
	const report = fromChat ? lastChatReport(ctx) : await collectReport(args, ctx);
	if (!report) {
		if (fromChat) ctx.showStatus("This conversation has no captured quota report.");
		return;
	}
	const owner = ctx.sessionManager;
	const id = owner.getSessionId();
	const current = () => ctx.sessionManager === owner && owner.getSessionId() === id;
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
