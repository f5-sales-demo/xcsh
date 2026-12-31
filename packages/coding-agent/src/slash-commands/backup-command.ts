import { bindBackup } from "../backup/binding";
import { backupReport } from "../backup/presentation";
import { backupSubcommands, parseBackupCommand } from "../backup/request";
import { type BackupSummary, runBackup } from "../backup/service";
import { BorderedLoader } from "../modes/components/bordered-loader";
import { ReportDetailsComponent } from "../modes/components/selector-frame";
import type { InteractiveModeContext } from "../modes/types";
import { ContextService } from "../services/xcsh-context";

export async function handleBackupCommand(
	command: { args: string; text: string },
	ctx: InteractiveModeContext,
	historyCwd?: string,
): Promise<void> {
	const session = ctx.session;
	const sessionId = session.sessionId;
	const cwd = session.sessionManager.getCwd();
	const getWorkspace = () =>
		ctx.session === session && session.sessionId === sessionId ? session.sessionManager.getCwd() : "";
	ctx.editor.addToHistory(command.text, historyCwd);
	ctx.editor.setText("");
	try {
		if (["", "help", "--help", "-h"].includes(command.args.trim())) {
			await ctx.showHookCustom<void>(
				(ui, _theme, _keys, done) =>
					new ReportDetailsComponent(
						"Tenant backup",
						"Usage",
						backupSubcommands
							.filter(item => item.name === "verify" || session.hasAuthenticatedXcContext())
							.map(item => `/backup ${item.name} ${item.usage}`)
							.join("\n"),
						() => done(),
						() => ui.terminal.rows,
					),
				{ overlay: true, fullscreen: true },
			);
			return;
		}
		const request = parseBackupCommand(command.args);
		if (ctx.planModeEnabled && request.mode !== "verify" && !request.dryRun)
			throw new Error("Use --dry-run in plan mode.");
		const result = await ctx.showHookCustom<{ report?: BackupSummary; error?: string }>(
			(ui, theme, _keys, done) => {
				const loader = new BorderedLoader(
					ui,
					theme,
					request.mode === "verify" ? "Verifying backup…" : "Capturing tenant configuration…",
				);
				void runBackup(request, {
					cwd,
					signal: loader.signal,
					bind: () => bindBackup(ctx.settings, () => ContextService.instance.getStatus(), getWorkspace),
				}).then(
					report => done({ report }),
					error =>
						done({
							error: loader.signal.aborted
								? "Backup cancelled."
								: error instanceof Error
									? error.message
									: "Backup failed.",
						}),
				);
				return loader;
			},
			{ overlay: true },
		);
		if (getWorkspace() !== cwd || !result) return;
		if (!result.report) {
			ctx.showError(result.error ?? "Backup failed.");
			return;
		}
		const report = result.report;
		await ctx.showHookCustom<void>(
			(ui, _theme, _keys, done) =>
				new ReportDetailsComponent(
					"Tenant backup",
					`Tenant ${report.tenant} · ${report.status === "verified" ? "Offline verification" : `${report.selection.mode} capture`} · ${report.status}`,
					backupReport(report),
					() => done(),
					() => ui.terminal.rows,
				),
			{ overlay: true, fullscreen: true },
		);
	} catch (error) {
		if (getWorkspace() === cwd) ctx.showError(error instanceof Error ? error.message : "Backup failed.");
	}
}
