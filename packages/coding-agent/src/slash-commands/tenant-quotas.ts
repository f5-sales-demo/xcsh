import { BorderedLoader } from "../modes/components/bordered-loader";
import { matchesSelectorKey, ReportDetailsComponent, selectorKeys } from "../modes/components/selector-frame";
import type { InteractiveModeContext } from "../modes/types";
import { captureContextExecution } from "../services/context-execution";
import {
	formatTenantQuotaDetails,
	formatTenantQuotaSummary,
	parseTenantQuotaArgs,
	queryTenantQuotas,
	type TenantQuotaQuery,
} from "../services/tenant-quotas";

export async function handleTenantQuotas(args: string, ctx: InteractiveModeContext): Promise<void> {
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

	const { report } = result;
	const expand = await ctx.showHookCustom<boolean>(
		(ui, _theme, _keys, done) => {
			class QuotaSummary extends ReportDetailsComponent {
				override handleInput(data: string): void {
					if (matchesSelectorKey(data, "confirm")) done(true);
					else super.handleInput(data);
				}
			}
			return new QuotaSummary(
				"Tenant quotas",
				"",
				`${formatTenantQuotaSummary(report)}\n\n${selectorKeys("confirm")} to open quota details`,
				() => done(false),
				() => ui.terminal.rows,
			);
		},
		{ overlay: true, fullscreen: true },
	);
	if (expand)
		await ctx.showHookCustom<void>(
			(ui, _theme, _keys, done) =>
				new ReportDetailsComponent(
					"Tenant quota details",
					`Tenant ${report.tenant} · observed ${report.observedAt}`,
					formatTenantQuotaDetails(report),
					() => done(),
					() => ui.terminal.rows,
				),
			{ overlay: true, fullscreen: true },
		);
}
