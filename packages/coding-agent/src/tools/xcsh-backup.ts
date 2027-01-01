import type { AgentTool } from "@f5-sales-demo/pi-agent-core";
import type { Static } from "@sinclair/typebox";
import { bindBackup } from "../backup/binding";
import { backupReport } from "../backup/presentation";
import { backupRequestSchema, checkBackupRequest } from "../backup/request";
import { type BackupSummary, runBackup } from "../backup/service";
import type { ToolSession } from "./index";

export class XcshBackupTool implements AgentTool<typeof backupRequestSchema, BackupSummary> {
	readonly name = "xcsh_backup";
	readonly label = "Tenant backup";
	readonly description = "Capture an F5 XC configuration backup or verify a backup directory. Returns only a summary.";
	readonly parameters = backupRequestSchema;

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, input: Static<typeof backupRequestSchema>, signal?: AbortSignal) {
		const request = checkBackupRequest(input);
		const session = this.session;
		if (session.getPlanModeState?.()?.enabled && request.mode !== "verify" && !request.dryRun)
			throw new Error("Use a dry run in plan mode.");
		const context = request.mode === "verify" ? undefined : await session.getContextService?.();
		const manager = session.getSessionManager?.();
		const sessionId = session.getSessionId?.();
		const getWorkspace = () => (session.getSessionId?.() === sessionId ? (manager?.getCwd() ?? session.cwd) : "");
		const details = await runBackup(request, {
			cwd: getWorkspace(),
			signal: signal ?? new AbortController().signal,
			bind: () => {
				if (!context) throw new Error("Select a saved F5 XC login profile before running backup.");
				return bindBackup(session.settings, () => context.getStatus(), getWorkspace);
			},
		});
		return { content: [{ type: "text" as const, text: backupReport(details) }], details };
	}
}
